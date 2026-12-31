import { fork, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';
import type { TierWHost } from './tier-p-host.js';

export const KNOWN_WASM_HOST_IMPORTS = ['kv_get', 'log_emit', 'fuel_tick', 'kv_put'] as const;

export interface SubprocessTierWHostOptions {
  wasmPath: string;
  runnerDir: string;
  memoryMaxPages?: number;
  allowedHostImports?: string[];
  /** Read-only preloaded key-value snapshot (caller must inject only Policy-permitted non-Vault data). */
  kvSnapshot?: Record<string, string>;
  maxHostCalls?: number;
  defaultTimeoutMs?: number;
}

interface PendingCall {
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: unknown) => void;
  timer: NodeJS.Timeout;
}

/**
 * Subprocess Tier-W host implementing TierWHost (`tier-p-host.ts`): executes real `.wasm` binaries inside a
 * forked child Node process via V8's built-in WebAssembly (zero native npm addons, no node:vm, no WASI fs/net).
 * - Only explicitly declared env/pig function imports from KNOWN_WASM_HOST_IMPORTS are injected (others PIG_FORBIDDEN).
 * - Memory imports capped to memoryMaxPages; all host buffer pointers bounds-checked; per-invocation host call budget enforced.
 * - Wall-clock timeout SIGKILLs child process and auto-restarts a clean instance on subsequent calls.
 */
export class SubprocessTierWHost implements TierWHost {
  readonly sandboxTier = 'W' as const;
  readonly memoryMaxPages: number;
  readonly allowedHostImports: readonly string[];
  readonly wasmPath: string;

  private readonly maxHostCalls: number;
  private readonly defaultTimeoutMs: number;
  private readonly kvSnapshot: Record<string, string>;
  private readonly runnerDir: string;
  private child: ChildProcess | null = null;
  private childPid: number | null = null;
  private exportsCache: string[] = [];
  private stderrTail = '';
  private startPromise: Promise<void> | null = null;
  private readonly pending = new Map<string, PendingCall>();
  private closed = false;

  constructor(opts: SubprocessTierWHostOptions) {
    if (!opts || typeof opts.wasmPath !== 'string' || !fs.existsSync(opts.wasmPath)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `WASM file not found: ${opts?.wasmPath}`, { retryable: false });
    }
    const magic = Buffer.alloc(4);
    const fd = fs.openSync(opts.wasmPath, 'r');
    try { fs.readSync(fd, magic, 0, 4, 0); } finally { fs.closeSync(fd); }
    if (!magic.equals(Buffer.from([0x00, 0x61, 0x73, 0x6d]))) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Entry is not a valid WebAssembly binary (missing wasm magic)', { retryable: false });
    }
    this.wasmPath = opts.wasmPath;
    this.runnerDir = path.resolve(opts.runnerDir);
    const pages = Number(opts.memoryMaxPages);
    this.memoryMaxPages = Number.isFinite(pages) && pages > 0 ? Math.min(64, Math.floor(pages)) : 16;
    this.allowedHostImports = Array.from(new Set((opts.allowedHostImports ?? []).map(String)));
    this.maxHostCalls = Number(opts.maxHostCalls) > 0 ? Math.floor(Number(opts.maxHostCalls)) : 128;
    this.defaultTimeoutMs = Number(opts.defaultTimeoutMs) > 0 ? Number(opts.defaultTimeoutMs) : 10_000;
    this.kvSnapshot = { ...(opts.kvSnapshot ?? {}) };
  }

  get pid(): number | null {
    return this.childPid;
  }

  get exportsList(): string[] {
    return [...this.exportsCache];
  }

  async init(): Promise<{ pid: number; exports: string[] }> {
    await this.ensureStarted();
    return { pid: this.childPid!, exports: this.exportsList };
  }

  private async ensureStarted(): Promise<void> {
    if (this.closed) throw new PigException('PIG_PRECONDITION_FAILED', 'Tier-W WASM host is closed', { retryable: false });
    if (this.child && this.child.exitCode === null && this.childPid) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doSpawn().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doSpawn(): Promise<void> {
    fs.mkdirSync(this.runnerDir, { recursive: true });
    const runnerPath = path.join(this.runnerDir, 'tier-w-child.mjs');
    const tmpRunner = `${runnerPath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmpRunner, TIER_W_CHILD_SOURCE, 'utf8');
    fs.renameSync(tmpRunner, runnerPath);

    const child = fork(runnerPath, [], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'], serialization: 'advanced' });
    this.child = child;
    this.stderrTail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => { this.stderrTail = (this.stderrTail + d).slice(-8192); });

    const wasmBytes = fs.readFileSync(this.wasmPath);
    await new Promise<void>((resolve, reject) => {
      const initId = `init_${crypto.randomBytes(8).toString('hex')}`;
      const timer = setTimeout(() => {
        cleanupListeners();
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new PigException('PIG_TIMEOUT', 'WASM child init timed out', { retryable: true }));
      }, 15_000);

      const onMsg = (msg: any) => {
        if (!msg || msg.initId !== initId) return;
        cleanupListeners();
        clearTimeout(timer);
        if (msg.type === 'ready') {
          this.childPid = child.pid ?? null;
          this.exportsCache = Array.isArray(msg.exports) ? msg.exports.map(String) : [];
          resolve();
        } else {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          this.child = null;
          this.childPid = null;
          reject(new PigException(msg.code === 'PIG_FORBIDDEN' ? 'PIG_FORBIDDEN' : 'PIG_INVALID_ARGUMENT', String(msg.message || 'WASM init failed').slice(0, 400), {
            retryable: false,
            details: { tier: 'W', wasmCode: msg.code, childPid: child.pid },
          }));
        }
      };
      const onExit = (code: number | null) => {
        cleanupListeners();
        clearTimeout(timer);
        this.child = null;
        this.childPid = null;
        reject(new PigException('PIG_UPSTREAM_ERROR', `WASM child exited during init (code=${code}): ${this.stderrTail.slice(-300)}`, { retryable: true }));
      };
      const onError = (err: Error) => {
        cleanupListeners();
        clearTimeout(timer);
        reject(new PigException('PIG_UPSTREAM_ERROR', `WASM child error during init: ${err.message}`, { retryable: true }));
      };
      const cleanupListeners = () => {
        child.off('message', onMsg);
        child.off('exit', onExit);
        child.off('error', onError);
      };

      child.on('message', onMsg);
      child.on('exit', onExit);
      child.on('error', onError);

      child.send({
        type: 'init',
        initId,
        wasmBytes,
        allowedHostImports: [...this.allowedHostImports],
        memoryMaxPages: this.memoryMaxPages,
        maxHostCalls: this.maxHostCalls,
        kvSnapshot: this.kvSnapshot,
      });
    });

    const live = this.child;
    if (!live) throw new PigException('PIG_UPSTREAM_ERROR', 'WASM child exited immediately after init', { retryable: true });
    live.on('message', (msg: any) => {
      if (!msg || typeof msg.id !== 'string') return;
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.ok === true) {
        p.resolve(msg);
      } else {
        const code = msg.code === 'PIG_FORBIDDEN' || msg.code === 'WASM_HOST_BUDGET_EXCEEDED' ? 'PIG_FORBIDDEN'
          : msg.code === 'WASM_EXPORT_NOT_FOUND' ? 'PIG_NOT_FOUND'
            : 'PIG_UPSTREAM_ERROR';
        p.reject(new PigException(code, String(msg.message || 'WASM call failed').slice(0, 300), {
          retryable: code === 'PIG_UPSTREAM_ERROR',
          details: { tier: 'W', wasmCode: msg.code, hostCalls: msg.hostCalls, childPid: msg.childPid },
        }));
      }
    });
    live.on('exit', (code, signal) => {
      if (this.child !== live) return;
      this.child = null;
      this.childPid = null;
      const err = new PigException('PIG_UPSTREAM_ERROR', `WASM child process exited unexpectedly (code=${code}, signal=${signal})`, {
        retryable: true,
        details: { tier: 'W', wasmCode: 'WASM_CHILD_EXIT' },
      });
      for (const [id, p] of this.pending) {
        clearTimeout(p.timer);
        p.reject(err);
        this.pending.delete(id);
      }
    });
  }

  /** Replace read-only preloaded KV snapshot in live child (IPC FIFO ordered before subsequent call messages). */
  async setKvSnapshot(snapshot: Record<string, string>): Promise<void> {
    await this.ensureStarted();
    const child = this.child!;
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(snapshot || {}).slice(0, 64)) {
      if (k.length > 128) continue;
      clean[k] = String(v).slice(0, 2048);
    }
    await new Promise<void>((resolve, reject) => {
      child.send({ type: 'set_kv_snapshot', snapshot: clean }, (err) => {
        if (err) reject(new PigException('PIG_UPSTREAM_ERROR', `Failed to update WASM kvSnapshot: ${err.message}`, { retryable: true }));
        else resolve();
      });
    });
  }

  async callExport(name: string, args: unknown[], opts?: { timeoutMs?: number }): Promise<Record<string, unknown>> {
    await this.ensureStarted();
    const child = this.child!;
    const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : this.defaultTimeoutMs;
    const id = `call_${crypto.randomBytes(10).toString('hex')}`;

    return new Promise<Record<string, unknown>>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        this.child = null;
        this.childPid = null;
        reject(new PigException('PIG_TIMEOUT', `WASM export ${name} exceeded timeout ${timeoutMs}ms (child process killed)`, {
          retryable: true,
          details: { tier: 'W', wasmCode: 'WASM_TIMEOUT', timeoutMs, exportName: name },
        }));
      }, timeoutMs);
      timer.unref?.();

      this.pending.set(id, { resolve, reject, timer });
      try {
        child.send({ type: 'call', id, exportName: name, args: Array.isArray(args) ? args : [] });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new PigException('PIG_UPSTREAM_ERROR', `Failed to send call to WASM child: ${String((err as Error)?.message || err)}`, { retryable: true }));
      }
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.child;
    this.child = null;
    this.childPid = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new PigException('PIG_PRECONDITION_FAILED', 'WASM host closed', { retryable: false }));
    }
    this.pending.clear();
    if (child && child.exitCode === null) {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 2000);
        child.once('exit', () => { clearTimeout(t); resolve(); });
      });
    }
  }
}

export const TIER_W_CHILD_SOURCE = `
const KNOWN_HOST_IMPORTS = new Set(['kv_get', 'log_emit', 'fuel_tick', 'kv_put']);

let rt = null;
let invocationCalls = 0;
let callLogs = [];
let callWrites = [];

function sanitizeKv(input) {
  const out = {};
  if (!input || typeof input !== 'object') return out;
  const keys = Object.keys(input).slice(0, 64);
  for (const k of keys) {
    if (typeof k !== 'string' || k.length === 0 || k.length > 128) continue;
    out[k] = String(input[k]).slice(0, 2048);
  }
  return out;
}

function readStringFromMem(ptr, len, capLen) {
  const mem = (rt && (rt.importedMem || rt.instance?.exports?.memory)) || null;
  if (!mem) return null;
  const p = Number(ptr);
  const n = Math.max(0, Math.min(Number(len) || 0, capLen));
  if (!Number.isFinite(p) || p < 0 || p + n > mem.buffer.byteLength) return null;
  return new TextDecoder().decode(new Uint8Array(mem.buffer, p, n));
}

function makeBridge(name) {
  return (...args) => {
    invocationCalls += 1;
    if (invocationCalls > rt.maxHostCalls) throw new Error('HOST_CALL_BUDGET_EXCEEDED');
    const mem = rt.importedMem || rt.instance?.exports?.memory || null;

    if (name === 'fuel_tick') return invocationCalls;

    if (name === 'log_emit') {
      const ptr = Number(args[0]);
      const len = Math.max(0, Math.min(Number(args[1]) || 0, 512));
      if (!mem || ptr < 0 || ptr + len > mem.buffer.byteLength) return -1;
      if (callLogs.length < 64) callLogs.push(new TextDecoder().decode(new Uint8Array(mem.buffer, ptr, len)));
      return len;
    }

    if (name === 'kv_get') {
      const kp = Number(args[0]);
      const kl = Number(args[1]);
      const op = Number(args[2]);
      const ml = Math.max(0, Math.min(Number(args[3]) || 0, 4096));
      if (!mem || kp < 0 || kl < 0 || kl > 256 || kp + kl > mem.buffer.byteLength) return -2;
      const key = new TextDecoder().decode(new Uint8Array(mem.buffer, kp, kl));
      if (!Object.prototype.hasOwnProperty.call(rt.kvSnapshot, key)) return -1;
      const vb = new TextEncoder().encode(String(rt.kvSnapshot[key]));
      const n = Math.min(vb.length, ml);
      if (op < 0 || op + n > mem.buffer.byteLength) return -2;
      new Uint8Array(mem.buffer, op, n).set(vb.subarray(0, n));
      return n;
    }

    if (name === 'kv_put') {
      // Records write intent ONLY in returned callWrites list; never writes external state directly from sandbox.
      const k = readStringFromMem(args[0], Number(args[1]), 256);
      const v = readStringFromMem(args[2], Number(args[3]), 2048);
      if (k === null || v === null) return -2;
      if (callWrites.length < 32) callWrites.push({ key: k, value: v });
      return 1;
    }
    throw new Error('Unknown host bridge: ' + name);
  };
}

process.on('message', (msg) => {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'set_kv_snapshot') {
    if (rt) rt.kvSnapshot = sanitizeKv(msg.snapshot);
    return;
  }
  if (msg.type === 'init') {
    try {
      const bytes = Buffer.from(msg.wasmBytes);
      const mod = new WebAssembly.Module(bytes);
      const imports = WebAssembly.Module.imports(mod);
      const allowedSet = new Set(Array.isArray(msg.allowedHostImports) ? msg.allowedHostImports.map(String) : []);
      const memoryMaxPages = Number(msg.memoryMaxPages) || 16;
      let importedMem = null;

      const importObj = {};
      for (const imp of imports) {
        if (imp.module !== 'env' && imp.module !== 'pig') {
          const e = new Error('Disallowed WASM import namespace: ' + imp.module + '.' + imp.name);
          e.code = 'PIG_FORBIDDEN';
          throw e;
        }
        if (!importObj[imp.module]) importObj[imp.module] = {};
        if (imp.kind === 'function') {
          const okName = KNOWN_HOST_IMPORTS.has(imp.name);
          const declared = allowedSet.has(imp.name) || allowedSet.has(imp.module + '.' + imp.name);
          if (!okName || !declared) {
            const e = new Error('Undeclared or forbidden WASM host import: ' + imp.module + '.' + imp.name);
            e.code = 'PIG_FORBIDDEN';
            throw e;
          }
          importObj[imp.module][imp.name] = makeBridge(imp.name);
        } else if (imp.kind === 'memory') {
          importedMem = new WebAssembly.Memory({ initial: 1, maximum: memoryMaxPages });
          importObj[imp.module][imp.name] = importedMem;
        } else {
          const e = new Error('Forbidden WASM import kind: ' + imp.kind);
          e.code = 'PIG_FORBIDDEN';
          throw e;
        }
      }

      rt = {
        instance: null,
        importedMem,
        kvSnapshot: sanitizeKv(msg.kvSnapshot),
        maxHostCalls: Number(msg.maxHostCalls) > 0 ? Number(msg.maxHostCalls) : 128,
      };
      const instance = new WebAssembly.Instance(mod, importObj);
      rt.instance = instance;
      process.send({
        type: 'ready',
        initId: msg.initId,
        pid: process.pid,
        exports: Object.keys(instance.exports),
      });
    } catch (err) {
      process.send({
        type: 'init_error',
        initId: msg.initId,
        code: err && err.code ? err.code : 'PIG_INVALID_ARGUMENT',
        message: String((err && err.message) || err).slice(0, 400),
      });
    }
    return;
  }

  if (msg.type === 'call') {
    try {
      if (!rt || !rt.instance) {
        process.send({ type: 'result', id: msg.id, ok: false, code: 'PIG_PRECONDITION_FAILED', message: 'WASM instance not initialized' });
        return;
      }
      const fn = rt.instance.exports[msg.exportName];
      if (typeof fn !== 'function') {
        process.send({ type: 'result', id: msg.id, ok: false, code: 'WASM_EXPORT_NOT_FOUND', message: 'WASM export not found or not a function: ' + msg.exportName });
        return;
      }
      invocationCalls = 0;
      callLogs = [];
      callWrites = [];
      const args = Array.isArray(msg.args) ? msg.args.map((x) => Number(x)) : [];
      const val = fn(...args);
      process.send({
        type: 'result',
        id: msg.id,
        ok: true,
        value: typeof val === 'bigint' ? Number(val) : (val === undefined ? null : val),
        hostCalls: invocationCalls,
        logs: callLogs,
        writes: callWrites,
        childPid: process.pid,
      });
    } catch (err) {
      const m = String((err && err.message) || err);
      process.send({
        type: 'result',
        id: msg.id,
        ok: false,
        code: m.includes('HOST_CALL_BUDGET_EXCEEDED') ? 'WASM_HOST_BUDGET_EXCEEDED' : 'WASM_TRAP',
        message: m.slice(0, 300),
        hostCalls: invocationCalls,
        logs: callLogs,
        childPid: process.pid,
      });
    }
  }
});
`;
