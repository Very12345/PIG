/**
 * PluginSandboxHost — 单插件独立 OS 子进程宿主（P0-3 / P0-4）。
 * - child_process.fork + IPC advanced serialization；白名单 env（不继承 Vault/API 密钥等秘密环境变量）。
 * - 插件脚本/entry/模型只在子进程 import；主进程通过 JSON-RPC `{ requestId, method, params }` 收发。
 * - 子进程主动回调（mainRpc）走宿主白名单回调（services / fetch / getConfig / secret），绝不透传主进程活对象。
 * - 单次调用超时强杀子进程并 reject `PIG_TIMEOUT`；崩溃标记并拒绝在途调用（不盲目重放非幂等副作用），下次调用惰性重启。
 * - 禁用/停机立即拒绝在途请求、发送 shutdown（子进程 dispose 模型/entry.deactivate 后退出），超时 SIGKILL。
 */

import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PigException } from '@pig/contract';
import { validateUnitResourceLimits, planUnitProcessResourceLaunch } from './process-resource-limits.js';
import type { UnitResourceLimits, UnitProcessLaunchPlan } from './process-resource-limits.js';
import { PlatformProfileSchema, buildLocalPlatformProfile, evaluatePlatformProfileMatch, validateUnitPlatformRequirements } from './platform-profile.js';
import type { PlatformProfile, UnitPlatformRequirements } from './platform-profile.js';

export interface PluginHostServiceSurface {
  namespaces: Record<string, string[]>;
  functions: string[];
  /** `ns.method` keys backed by synchronous main-process functions (child bridges them synchronously too). */
  syncMethods?: string[];
}

export interface PluginSandboxHostOptions {
  pluginId: string;
  pluginDir: string;
  manifest: Record<string, any>;
  nodeId: string;
  hasEntry?: boolean;
  entryPath?: string;
  serviceSurface: PluginHostServiceSurface;
  defaultTimeoutMs?: number;
  env?: Record<string, string>;
  /** Optional V8 heap / POSIX rlimit resource limits (default keeps --max-old-space-size=512, no prlimit). */
  resourceLimits?: UnitResourceLimits;
  /** Optional Platform Profile requirements enforced BEFORE child_process.fork (PLAN §12.3 parity with Unit hosts). */
  platformRequirements?: UnitPlatformRequirements;
  /** Explicit measured PlatformProfile override (tests / caller with known vaultProtection); defaults to local fs-only probe. */
  platformProfile?: PlatformProfile;
  onServiceCall: (
    namespace: string,
    method: string,
    args: any[],
    meta: { signal?: AbortSignal },
  ) => Promise<unknown> | unknown;
  onFetch: (
    url: string,
    init: Record<string, any>,
    meta: { allowLoopback?: boolean },
  ) => Promise<unknown> | unknown;
  onGetConfig: () => Record<string, any> | Promise<Record<string, any>>;
  onSetConfig: (patch: Record<string, any>) => Promise<Record<string, any>> | Record<string, any>;
  onPutSecret: (value: unknown, label?: string) => Promise<string> | string;
  onGetSecret: (ref: string) => Promise<unknown> | unknown;
}

interface PendingRpc {
  requestId: string;
  method: string;
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  onAbort?: () => void;
}

const SAFE_ENV_KEYS = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'WINDIR', 'windir',
  'USERPROFILE', 'HOME', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA',
  'TEMP', 'TMP', 'TMPDIR', 'COMSPEC', 'ComSpec', 'OS', 'LANG', 'LC_ALL', 'TZ',
  'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE', 'USERNAME', 'USER', 'SHELL',
];

function buildChildEnv(pluginId: string, pluginDir: string, nodeId: string, extra?: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of SAFE_ENV_KEYS) {
    const v = process.env[k];
    if (typeof v === 'string') env[k] = v;
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      if (k.startsWith('PIG_') || SAFE_ENV_KEYS.includes(k)) env[k] = String(v);
    }
  }
  env.PIG_PLUGIN_ID = pluginId;
  env.PIG_PLUGIN_DIR = pluginDir;
  env.PIG_NODE_ID = nodeId;
  env.NO_COLOR = '1';
  return env;
}

/** Resolve child entry from dist (compiled sibling) or fall back to src during ts/vitest runs. */
export function resolvePluginHostChildScript(): string {
  const own = fileURLToPath(new URL('./plugin-host-child.mjs', import.meta.url));
  if (fs.existsSync(own)) return own;
  const siblingDir = path.dirname(own);
  const fallbacks = [
    path.resolve(siblingDir, '../src/plugin-host-child.mjs'),
    path.resolve(siblingDir, 'plugin-host-child.mjs'),
    path.resolve(process.cwd(), 'packages/runtime/src/plugin-host-child.mjs'),
  ];
  let cur = siblingDir;
  for (let i = 0; i < 8; i++) {
    fallbacks.push(path.join(cur, 'packages/runtime/src/plugin-host-child.mjs'));
    const next = path.dirname(cur);
    if (next === cur) break;
    cur = next;
  }
  for (const f of fallbacks) {
    if (fs.existsSync(f)) return f;
  }
  throw new PigException('PIG_INTERNAL', `plugin-host-child.mjs not found near ${own}`);
}

function isAbortSignalLike(v: unknown): boolean {
  return typeof v === 'object' && v !== null && typeof (v as any).aborted === 'boolean' && typeof (v as any).addEventListener === 'function';
}

export function cleanForIpc(v: unknown, seen = new WeakSet<object>(), depth = 0): any {
  if (v === null || v === undefined) return v;
  const t = typeof v;
  if (t === 'number' || t === 'string' || t === 'boolean' || t === 'bigint') return v;
  if (t === 'function' || t === 'symbol') return undefined;
  if (isAbortSignalLike(v)) return undefined;
  if (Buffer.isBuffer(v)) return v;
  if (v instanceof ArrayBuffer || ArrayBuffer.isView(v) || v instanceof Date) return v;
  if (typeof v === 'object') {
    if (depth > 24 || seen.has(v)) return undefined;
    seen.add(v);
    try {
      if (Array.isArray(v)) return v.map((x) => cleanForIpc(x, seen, depth + 1));
      if (v instanceof Map) {
        const m = new Map();
        for (const [k, val] of v.entries()) m.set(cleanForIpc(k, seen, depth + 1), cleanForIpc(val, seen, depth + 1));
        return m;
      }
      if (v instanceof Set) {
        const s = new Set();
        for (const val of v.values()) s.add(cleanForIpc(val, seen, depth + 1));
        return s;
      }
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        if (k === 'signal' && isAbortSignalLike(val)) continue;
        const cv = cleanForIpc(val, seen, depth + 1);
        if (cv !== undefined || val === undefined) {
          Object.defineProperty(out, k, { value: cv, enumerable: true, configurable: true, writable: true });
        }
      }
      return out;
    } finally {
      seen.delete(v);
    }
  }
  return undefined;
}

function serializeError(err: any): { code: string; message: string; details?: unknown; retryable?: boolean } {
  const code = typeof err?.code === 'string' && err.code ? err.code : 'PIG_UPSTREAM_ERROR';
  return {
    code,
    message: String(err?.message ?? err ?? 'plugin host callback failed').slice(0, 1000),
    ...(err?.details !== undefined ? { details: cleanForIpc(err.details) } : {}),
    ...(typeof err?.retryable === 'boolean' ? { retryable: err.retryable } : {}),
  };
}

function errorFromPayload(p: any): PigException {
  return new PigException(p?.code || 'PIG_UPSTREAM_ERROR', String(p?.message || 'plugin sandbox execution failed'), {
    retryable: typeof p?.retryable === 'boolean' ? p.retryable : undefined,
    details: p?.details !== undefined && typeof p.details === 'object' ? p.details : undefined,
  });
}

const liveChildren = new Set<ChildProcess>();
let exitHookInstalled = false;
function ensureExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.once('exit', () => {
    for (const c of liveChildren) {
      try { c.kill('SIGKILL'); } catch { /* ignore */ }
    }
    liveChildren.clear();
  });
}

export class PluginSandboxHost {
  readonly pluginId: string;
  readonly pluginDir: string;
  readonly manifest: Record<string, any>;
  readonly nodeId: string;
  restartCount = 0;
  lastCrash?: { code: number | null; signal: NodeJS.Signals | null; at: number };

  private readonly opts: PluginSandboxHostOptions;
  private readonly defaultTimeoutMs: number;
  private readonly resourceLimits?: UnitResourceLimits;
  private lastAppliedResourceLaunch?: UnitProcessLaunchPlan['applied'];
  private readonly platformRequirements?: UnitPlatformRequirements;
  private readonly platformProfileOverride?: PlatformProfile;
  private child: ChildProcess | null = null;
  private childGeneration = 0;
  private initializedGeneration = 0;
  private startPromise: Promise<void> | null = null;
  private initPromise: Promise<{ entryError?: string; activateError?: string }> | null = null;
  private ready = false;
  private stopping = false;
  private stopped = false;
  private intentionalExits = new WeakSet<ChildProcess>();
  private pending = new Map<string, PendingRpc>();
  private seq = 0;

  constructor(opts: PluginSandboxHostOptions) {
    this.opts = opts;
    this.pluginId = opts.pluginId;
    this.pluginDir = path.resolve(opts.pluginDir);
    this.manifest = opts.manifest || {};
    this.nodeId = opts.nodeId;
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 120_000;
    this.resourceLimits = validateUnitResourceLimits(opts.resourceLimits);
    this.platformRequirements = validateUnitPlatformRequirements(opts.platformRequirements);
    this.platformProfileOverride = opts.platformProfile ? PlatformProfileSchema.parse(opts.platformProfile) : undefined;
  }

  /** Returns configured resource limits and the launch plan actually applied (never claims unenforced rlimits). */
  getResourceLimitsStatus(): { configured: UnitResourceLimits; applied: UnitProcessLaunchPlan['applied'] | null } {
    return {
      configured: { ...(this.resourceLimits ?? {}) },
      applied: this.lastAppliedResourceLaunch
        ? { ...this.lastAppliedResourceLaunch, posixRlimits: { ...this.lastAppliedResourceLaunch.posixRlimits } }
        : null,
    };
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  isRunning(): boolean {
    const c = this.child;
    return Boolean(c && this.ready && c.exitCode === null && c.signalCode === null && c.connected);
  }

  async initialize(config: Record<string, any>): Promise<{ entryError?: string; activateError?: string }> {
    if (this.stopping || this.stopped) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} host is stopped`);
    }
    if (this.initPromise) return this.initPromise;
    this.initPromise = (async () => {
      await this.ensureStarted();
      if (this.initializedGeneration === this.childGeneration) return {};
      const loadRes: any = await this.sendRpcOnCurrent('load', {
        pluginId: this.pluginId,
        pluginDir: this.pluginDir,
        nodeId: this.nodeId,
        manifest: this.manifest,
        config: cleanForIpc(config),
        serviceSurface: this.opts.serviceSurface,
        hasEntry: Boolean(this.opts.hasEntry),
        entryPath: this.opts.entryPath || '',
      }, 20_000);
      const actRes: any = await this.sendRpcOnCurrent('activate', { config: cleanForIpc(config) }, 15_000);
      this.initializedGeneration = this.childGeneration;
      return { entryError: loadRes?.entryError || actRes?.entryError, activateError: actRes?.activateError };
    })().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  private async ensureReady(): Promise<void> {
    if (this.stopping || this.stopped) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} is disabled or host stopped`);
    }
    if (!this.isRunning()) {
      if (this.initPromise) {
        await this.initPromise;
      } else {
        await this.ensureStarted();
      }
    }
    if (this.initializedGeneration !== this.childGeneration) {
      // Respawn after crash/timeout: re-load + activate before serving new calls.
      await this.initialize((this.opts as any).lastConfig || {});
    }
    if (!this.isRunning()) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} sandbox child is not running`);
    }
  }

  private async ensureStarted(): Promise<void> {
    if (this.isRunning()) return;
    if (this.stopping || this.stopped) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} host is stopping`);
    }
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.spawnAndWaitReady().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private spawnAndWaitReady(): Promise<void> {
    if (this.platformRequirements) {
      const profile = this.platformProfileOverride ?? buildLocalPlatformProfile();
      const match = evaluatePlatformProfileMatch(profile, this.platformRequirements);
      if (!match.ok) {
        return Promise.reject(new PigException('PIG_PLATFORM_UNSUPPORTED', `Plugin ${this.pluginId} rejected before spawn by Platform Profile: ${match.reasons.join('; ')}`, {
          retryable: false,
          details: {
            reason: 'platform_profile_mismatch',
            pluginId: this.pluginId,
            reasons: match.reasons,
            platform: profile.platform,
            libc: profile.libc,
            vaultProtection: profile.vaultProtection,
          },
        }));
      }
    }
    const prlimitPath = '/usr/bin/prlimit';
    let launchPlan: UnitProcessLaunchPlan;
    try {
      launchPlan = planUnitProcessResourceLaunch({
        limits: this.resourceLimits,
        defaultHeapMb: 512,
        platform: process.platform,
        prlimitPath,
        prlimitExists: fs.existsSync(prlimitPath),
        nodeExecPath: process.execPath,
      });
    } catch (err) {
      return Promise.reject(err);
    }
    this.lastAppliedResourceLaunch = launchPlan.applied;
    const script = resolvePluginHostChildScript();
    return new Promise<void>((resolve, reject) => {
      let child: ChildProcess;
      try {
        child = fork(script, [], {
          cwd: process.cwd(),
          stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
          serialization: 'advanced',
          ...(launchPlan.execPathOverride ? { execPath: launchPlan.execPathOverride } : {}),
          execArgv: launchPlan.forkExecArgv,
          env: buildChildEnv(this.pluginId, this.pluginDir, this.nodeId, this.opts.env),
        });
      } catch (err) {
        reject(err);
        return;
      }
      this.child = child;
      this.childGeneration += 1;
      this.initializedGeneration = 0;
      this.ready = false;
      liveChildren.add(child);
      ensureExitHook();

      // Detach background lifetime: child must not by itself keep a stopping CLI/test runner alive.
      try {
        child.unref();
        (child as any).channel?.unref?.();
      } catch { /* ignore */ }

      child.stdout?.on('data', () => {});
      let stderrTail = '';
      child.stderr?.on('data', (d) => {
        stderrTail = (stderrTail + d.toString()).slice(-1200);
      });

      let settled = false;
      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new PigException('PIG_TIMEOUT', `plugin ${this.pluginId} child failed ready handshake within 15s`));
      }, 15_000);
      readyTimer.unref?.();

      child.on('message', (msg: any) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (!settled) {
            settled = true;
            clearTimeout(readyTimer);
            if (this.child === child) this.ready = true;
            resolve();
          }
          return;
        }
        if (msg.type === 'rpcResult') {
          if (this.child !== child) return;
          const p = this.pending.get(msg.requestId);
          if (!p) return;
          this.pending.delete(msg.requestId);
          clearTimeout(p.timer);
          if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(errorFromPayload(msg.error));
          return;
        }
        if (msg.type === 'mainRpc') {
          void this.handleChildMainRpc(child, msg);
        }
      });

      child.on('exit', (code, signal) => {
        liveChildren.delete(child);
        const wasCurrent = this.child === child;
        if (wasCurrent) {
          this.child = null;
          this.ready = false;
          this.initializedGeneration = 0;
        }
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} child exited before ready (code=${code}, signal=${signal})${stderrTail.trim() ? ': ' + stderrTail.trim().slice(-300) : ''}`));
          return;
        }
        if (this.stopping || this.stopped || this.intentionalExits.has(child)) return;
        if (!wasCurrent) return;
        this.restartCount += 1;
        this.lastCrash = { code, signal, at: Date.now() };
        // Do NOT replay in-flight non-idempotent plugin scripts blindly on crash.
        this.rejectAllPending(new PigException('PIG_UPSTREAM_ERROR', `plugin ${this.pluginId} sandbox child crashed (code=${code}, signal=${signal}); in-flight call not replayed`, {
          details: { exitCode: code, signal, restartCount: this.restartCount },
        }));
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} child spawn error: ${err.message}`));
        }
      });
    });
  }

  private async handleChildMainRpc(child: ChildProcess, msg: any): Promise<void> {
    const rpcId = String(msg.rpcId || '');
    const reply = (ok: boolean, result?: unknown, err?: any) => {
      if (this.child !== child || !child.connected) return;
      try {
        child.send({ type: 'mainRpcResult', rpcId, ok, ...(ok ? { result: cleanForIpc(result) } : { error: serializeError(err) }) });
      } catch { /* ignore send race */ }
    };
    try {
      let out: any;
      if (msg.method === 'service') {
        const { namespace, method, args } = msg.params || {};
        out = await this.opts.onServiceCall(String(namespace || ''), String(method || ''), Array.isArray(args) ? args : [], {});
      } else if (msg.method === 'fetch') {
        const { url, init, allowLoopback } = msg.params || {};
        out = await this.opts.onFetch(String(url || ''), (init && typeof init === 'object') ? init : {}, { allowLoopback: Boolean(allowLoopback) });
      } else if (msg.method === 'getConfig') {
        out = await this.opts.onGetConfig();
      } else if (msg.method === 'setConfig') {
        out = await this.opts.onSetConfig(msg.params?.patch || {});
      } else if (msg.method === 'putSecret') {
        out = await this.opts.onPutSecret(msg.params?.value, msg.params?.label !== undefined ? String(msg.params.label) : undefined);
      } else if (msg.method === 'getSecret') {
        out = await this.opts.onGetSecret(String(msg.params?.ref || ''));
      } else {
        throw new PigException('PIG_FORBIDDEN', `disallowed plugin main-RPC method: ${String(msg.method)}`);
      }
      reply(true, out);
    } catch (err) {
      reply(false, undefined, err);
    }
  }

  private sendRpcOnCurrent<T = any>(method: string, params: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
    const child = this.child;
    if (!child || !child.connected || this.stopping) {
      return Promise.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} IPC channel unavailable`));
    }
    const requestId = `${this.pluginId}-${Date.now().toString(36)}-${(++this.seq).toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const ms = Math.max(1, timeoutMs ?? this.defaultTimeoutMs);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(requestId)) return;
        this.pending.delete(requestId);
        reject(new PigException('PIG_TIMEOUT', `plugin ${this.pluginId} ${method} timed out after ${ms}ms`, { retryable: true, details: { timeoutMs: ms, method } }));
        // Kill hung child process to reclaim stuck JS/native state; next call respawns cleanly.
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }, ms);
      timer.unref?.();
      const p: PendingRpc = { requestId, method, resolve, reject, timer };
      if (signal) {
        p.signal = signal;
        p.onAbort = () => {
          if (!this.pending.has(requestId)) return;
          this.pending.delete(requestId);
          clearTimeout(p.timer);
          try { if (child.connected) child.send({ type: 'cancel', requestId }); } catch { /* ignore */ }
          reject(new PigException('PIG_TIMEOUT', `plugin ${this.pluginId} ${method} aborted by caller signal`, { retryable: false }));
        };
        if (signal.aborted) {
          p.onAbort();
          return;
        }
        signal.addEventListener('abort', p.onAbort, { once: true });
      }
      this.pending.set(requestId, p);
      try {
        child.send({ type: 'rpc', requestId, method, params: cleanForIpc(params) }, (err) => {
          if (!err) return;
          const cur = this.pending.get(requestId);
          if (!cur) return;
          this.pending.delete(requestId);
          clearTimeout(cur.timer);
          if (cur.signal && cur.onAbort) cur.signal.removeEventListener('abort', cur.onAbort);
          cur.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} IPC send failed: ${err.message}`));
        });
      } catch (err) {
        this.pending.delete(requestId);
        clearTimeout(timer);
        if (signal && p.onAbort) signal.removeEventListener('abort', p.onAbort);
        reject(err);
      }
    });
  }

  async runCapability(params: {
    capabilityId: string;
    scriptPath: string;
    input: unknown;
    config: Record<string, any>;
    defaultModelRef?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<unknown> {
    (this.opts as any).lastConfig = params.config;
    await this.ensureReady();
    return this.sendRpcOnCurrent('runCapability', {
      capabilityId: params.capabilityId,
      scriptPath: params.scriptPath,
      input: params.input,
      config: params.config,
      defaultModelRef: params.defaultModelRef || '',
    }, params.timeoutMs ?? this.defaultTimeoutMs, params.signal);
  }

  async callModelMethod(ref: string | undefined, method: string, args: unknown[], opts: { config?: Record<string, any>; timeoutMs?: number } = {}): Promise<unknown> {
    const cfg = opts.config || (this.opts as any).lastConfig || {};
    (this.opts as any).lastConfig = cfg;
    await this.ensureReady();
    return this.sendRpcOnCurrent('callModelMethod', {
      ref: ref || '',
      method,
      args: args || [],
      config: cfg,
      pluginDir: this.pluginDir,
    }, opts.timeoutMs ?? this.defaultTimeoutMs);
  }

  pushConfig(config: Record<string, any>): void {
    (this.opts as any).lastConfig = config;
    const child = this.child;
    if (child && child.connected && this.isRunning()) {
      try { child.send({ type: 'configUpdate', config: cleanForIpc(config) }); } catch { /* ignore */ }
    }
  }

  private rejectAllPending(err: unknown): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      try { p.reject(err); } catch { /* ignore */ }
    }
    this.pending.clear();
  }

  /** Immediately terminate child without waiting (used by NodeRuntime.performStop disposeModels hook). */
  killNow(): void {
    this.stopping = true;
    this.stopped = true;
    this.ready = false;
    this.rejectAllPending(new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} sandbox terminated`));
    const proc = this.child;
    if (proc) {
      this.intentionalExits.add(proc);
      this.child = null;
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      try { (proc as any).disconnect?.(); } catch { /* ignore */ }
    }
    if (proc) liveChildren.delete(proc);
  }

  async stop(timeoutMs = 1500): Promise<void> {
    if (this.stopping && this.stopped && !this.child) return;
    this.stopping = true;
    this.ready = false;
    // Abort in-flight calls immediately in main; child shutdown also aborts controllers and disposes models.
    this.rejectAllPending(new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${this.pluginId} disabled; in-flight sandbox call aborted`, { retryable: false }));
    const proc = this.child;
    this.child = null;
    if (proc) {
      this.intentionalExits.add(proc);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        const timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          try { (proc as any).disconnect?.(); } catch { /* ignore */ }
          setTimeout(finish, 50);
        }, timeoutMs);
        proc.once('exit', () => { clearTimeout(timer); finish(); });
        try {
          if (proc.connected) proc.send({ type: 'shutdown' });
          else try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        } catch {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      });
    }
    this.stopped = true;
  }
}

export default PluginSandboxHost;
