/**
 * SubprocessUnitHost — ADR-0042(5) 独立 OS 子进程 Unit 宿主。
 * 崩溃自动恢复、单请求超时/取消隔离（优先 abort，宽限期后才重启子进程）、窗口限频重启、空闲优雅回收、停机 dispose。
 */
import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PigException } from '@pig/contract';
import { buildLocalPlatformProfile, evaluatePlatformProfileMatch, validateUnitPlatformRequirements } from './platform-profile.js';
import type { PlatformProfile, UnitPlatformRequirements } from './platform-profile.js';
import { validateUnitResourceLimits, planUnitProcessResourceLaunch } from './process-resource-limits.js';
import type { UnitResourceLimits, UnitProcessLaunchPlan } from './process-resource-limits.js';

export interface SubprocessUnitHostOptions {
  unitId: string;
  entryPath: string;
  capabilities?: string[];
  modelDir?: string;
  idleTimeoutMs?: number;
  requestTimeoutMs?: number;
  maxRestartsPerWindow?: number;
  restartWindowMs?: number;
  cancelGraceMs?: number;
  env?: Record<string, string>;
  onCrash?: (info: { exitCode?: number | null; signal?: string | null; restartCount: number }) => void;
  onUnitRpc?: (method: string, params: unknown) => Promise<unknown> | unknown;
  /** Optional Unit Platform Profile requirements (PLAN §12.3); enforced BEFORE child_process.fork. Omitted = backward-compatible no constraint. */
  platformRequirements?: UnitPlatformRequirements;
  /** Explicit measured host PlatformProfile override (tests / runtime with known Vault protection); defaults to local fs-only probe. */
  platformProfile?: PlatformProfile;
  /** Optional V8 heap / POSIX rlimit hard resource limits; POSIX limits fail closed (never spawn unenforced) off Linux. */
  resourceLimits?: UnitResourceLimits;
}

export interface SubprocessExecuteOptions {
  timeoutMs?: number;
  signal?: AbortSignal;
  idempotent?: boolean;
  idempotencyKey?: string;
  fencingToken?: unknown;
}

interface PendingRequest {
  requestId: string;
  opId: string;
  input: unknown;
  resolve: (value: unknown) => void;
  reject: (err: unknown) => void;
  timeoutMs: number;
  timer?: NodeJS.Timeout;
  graceTimer?: NodeJS.Timeout;
  retries: number;
  idempotent?: boolean;
  idempotencyKey?: string;
  fencingToken?: unknown;
  onAbort?: () => void;
  signal?: AbortSignal;
  dispatchedOn?: ChildProcess | null;
}

const WINDOWS_OS_ENV_KEYS = [
  'SystemRoot',
  'SystemDrive',
  'ComSpec',
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'LOCALAPPDATA',
  'APPDATA',
  'ProgramData',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
] as const;

const POSIX_OS_ENV_KEYS = ['PATH', 'HOME', 'TMPDIR', 'LANG', 'LC_ALL'] as const;

// Never pass ambient PIG_* variables that look like credentials/secrets to child processes.
const SENSITIVE_PIG_ENV_PATTERN = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL)/i;

export function buildUnitChildEnv(
  explicitEnv: Record<string, string> | undefined,
  fixed: { entryPath: string; unitId: string; modelDir?: string },
): Record<string, string> {
  const isWin = process.platform === 'win32';
  const osKeys = isWin ? WINDOWS_OS_ENV_KEYS : POSIX_OS_ENV_KEYS;
  const out: Record<string, string> = {};

  for (const canonical of osKeys) {
    if (isWin) {
      const foundKey = Object.keys(process.env).find((k) => k.toUpperCase() === canonical.toUpperCase());
      const val = foundKey !== undefined ? process.env[foundKey] : undefined;
      if (val !== undefined) out[canonical] = val;
    } else {
      const val = process.env[canonical];
      if (val !== undefined) out[canonical] = val;
    }
  }

  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    const isPigPrefix = isWin ? key.toUpperCase().startsWith('PIG_') : key.startsWith('PIG_');
    if (!isPigPrefix) continue;
    if (SENSITIVE_PIG_ENV_PATTERN.test(key)) continue;
    out[key] = val;
  }

  // Explicit constructor env overrides whitelist (caller explicitly opted in).
  for (const [key, val] of Object.entries(explicitEnv ?? {})) {
    if (val !== undefined) out[key] = val;
  }

  // Fixed routing/lifecycle bindings cannot be clobbered by ambient env.
  out.PIG_UNIT_ENTRY = fixed.entryPath;
  out.PIG_UNIT_ID = fixed.unitId;
  out.PIG_MODEL_DIR = fixed.modelDir ?? '';
  out.PIG_UNIT_DIR = path.dirname(fixed.entryPath);
  return out;
}

/** 子进程可能从数据目录启动，先在 runtime 包中按 ESM 的 import 条件解析入口。 */
export function resolveUnitEntryUrl(unit: 'embedding' | 'asr'): string | undefined {
  try {
    const url = unit === 'embedding'
      ? import.meta.resolve('@pig/unit-embedding-bge')
      : import.meta.resolve('@pig/unit-asr-paraformer');
    // Node 也会为尚未构建的 exports 目标返回 URL。
    return fs.statSync(new URL(url), { throwIfNoEntry: false })?.isFile() ? url : undefined;
  } catch (err) {
    if (err instanceof Error && 'code' in err && err.code === 'ERR_MODULE_NOT_FOUND') return undefined;
    throw err;
  }
}

function resolveChildScript(): string {
  const scriptPath = fileURLToPath(new URL('./unit-host-child.mjs', import.meta.url));
  if (fs.existsSync(scriptPath)) return scriptPath;
  const fallback = path.resolve(path.dirname(scriptPath), '../src/unit-host-child.mjs');
  if (fs.existsSync(fallback)) return fallback;
  throw new PigException('PIG_INTERNAL', `unit-host-child.mjs not found at ${scriptPath} or ${fallback}`);
}

function createAtMostOnceError(unitId: string, context: { exitCode?: number | null; signal?: string | null; reason?: string }): PigException {
  const err = new PigException(
    'PIG_UPSTREAM_ERROR',
    `unit host ${unitId} interrupted during non-idempotent request; at-most-once pause (exitCode=${context.exitCode ?? null}, signal=${context.signal ?? null}, reason=${context.reason ?? 'crash'})`,
    {
      retryable: false,
      details: {
        atMostOncePause: true,
        uncertainOutcome: true,
        exitCode: context.exitCode ?? null,
        signal: context.signal ?? null,
        reason: context.reason ?? 'crash',
      },
    },
  ) as PigException & { uncertainOutcome?: boolean; atMostOncePause?: boolean };
  err.uncertainOutcome = true;
  err.atMostOncePause = true;
  return err;
}

export class SubprocessUnitHost {
  readonly unitId: string;
  private entryPath: string;
  private modelDir?: string;
  private idleTimeoutMs: number;
  private requestTimeoutMs: number;
  private maxRestartsPerWindow: number;
  private restartWindowMs: number;
  private cancelGraceMs: number;
  private env?: Record<string, string>;
  private onCrashCb?: SubprocessUnitHostOptions['onCrash'];
  private onUnitRpc?: SubprocessUnitHostOptions['onUnitRpc'];

  private child: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private ready = false;
  private stopping = false;
  private stopPromise: Promise<void> | null = null;
  private intentionalExits = new WeakSet<ChildProcess>();
  private idleTimer?: NodeJS.Timeout;
  private readonly platformRequirements?: UnitPlatformRequirements;
  private readonly platformProfileOverride?: PlatformProfile;
  private readonly resourceLimits?: UnitResourceLimits;
  private lastAppliedResourceLaunch?: UnitProcessLaunchPlan['applied'];
  private restartTimestamps: number[] = [];
  private pending = new Map<string, PendingRequest>();
  /** Timed-out / cancelled requests whose caller already rejected; awaiting child ack before grace escalation. */
  private draining = new Map<string, PendingRequest>();
  private seq = 0;

  restartCount = 0;

  constructor(opts: SubprocessUnitHostOptions) {
    this.unitId = opts.unitId;
    this.entryPath = path.resolve(opts.entryPath);
    this.modelDir = opts.modelDir;
    this.idleTimeoutMs = opts.idleTimeoutMs ?? 600_000;
    this.requestTimeoutMs = opts.requestTimeoutMs ?? 60_000;
    this.maxRestartsPerWindow = opts.maxRestartsPerWindow ?? 5;
    this.restartWindowMs = opts.restartWindowMs ?? 60_000;
    this.cancelGraceMs = Math.max(50, opts.cancelGraceMs ?? 500);
    this.env = opts.env;
    this.onCrashCb = opts.onCrash;
    this.onUnitRpc = opts.onUnitRpc;
    this.platformRequirements = validateUnitPlatformRequirements(opts.platformRequirements);
    this.platformProfileOverride = opts.platformProfile;
    this.resourceLimits = validateUnitResourceLimits(opts.resourceLimits);
  }

  /** Returns configured resource limits and the launch plan actually applied (never claims unenforced rlimits). */
  getResourceLimitsStatus(): { configured: UnitResourceLimits; applied: UnitProcessLaunchPlan['applied'] | null } {
    return {
      configured: { ...(this.resourceLimits ?? {}) },
      applied: this.lastAppliedResourceLaunch ? { ...this.lastAppliedResourceLaunch, posixRlimits: { ...this.lastAppliedResourceLaunch.posixRlimits } } : null,
    };
  }

  get pid(): number | undefined {
    return this.child && !this.child.killed ? this.child.pid : this.child?.pid;
  }

  isRunning(): boolean {
    return Boolean(this.child && this.ready && this.child.exitCode === null && this.child.signalCode === null);
  }

  async start(): Promise<void> {
    if (this.stopping) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} is stopping`);
    }
    if (this.isRunning()) return;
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
        return Promise.reject(new PigException('PIG_PLATFORM_UNSUPPORTED', `Unit ${this.unitId} rejected before spawn by Platform Profile: ${match.reasons.join('; ')}`, {
          retryable: false,
          details: { reason: 'platform_profile_mismatch', unitId: this.unitId, reasons: match.reasons, profileLibc: profile.libc, profileVaultProtection: profile.vaultProtection },
        }));
      }
    }
    const prlimitPath = '/usr/bin/prlimit';
    let launchPlan: UnitProcessLaunchPlan;
    try {
      launchPlan = planUnitProcessResourceLaunch({
        limits: this.resourceLimits,
        defaultHeapMb: 1024,
        platform: process.platform,
        prlimitPath,
        prlimitExists: typeof process !== 'undefined' ? fs.existsSync(prlimitPath) : false,
        nodeExecPath: process.execPath,
      });
    } catch (err) {
      return Promise.reject(err);
    }
    this.lastAppliedResourceLaunch = launchPlan.applied;
    const script = resolveChildScript();
    return new Promise<void>((resolve, reject) => {
      const child = fork(script, [], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        serialization: 'advanced',
        ...(launchPlan.execPathOverride ? { execPath: launchPlan.execPathOverride } : {}),
        execArgv: launchPlan.forkExecArgv,
        env: buildUnitChildEnv(this.env, {
          entryPath: this.entryPath,
          unitId: this.unitId,
          modelDir: this.modelDir,
        }),
      });
      this.child = child;
      this.ready = false;
      // Drain stdout/stderr so child never blocks on full pipe buffers.
      child.stdout?.on('data', () => {});
      let stderrTail = '';
      child.stderr?.on('data', (d) => { stderrTail = (stderrTail + d.toString()).slice(-600); });

      let settled = false;
      const readyTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        reject(new PigException('PIG_TIMEOUT', `unit host ${this.unitId} failed to become ready within 15s`));
      }, 15_000);
      readyTimer.unref?.();

      child.on('message', (msg: any) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (this.child !== child || this.stopping) return;
          if (!settled) {
            settled = true;
            clearTimeout(readyTimer);
            this.ready = true;
            this.resetIdleTimer();
            resolve();
          }
          return;
        }
        if (msg.type === 'rpc') {
          this.handleUnitRpc(child, msg);
          return;
        }
        if (msg.type === 'result') {
          const draining = this.draining.get(msg.requestId);
          if (draining) {
            // Child finished/stopped the cancelled request within grace window: no restart needed.
            this.draining.delete(msg.requestId);
            if (draining.graceTimer) clearTimeout(draining.graceTimer);
            this.resetIdleTimer();
            return;
          }
          const p = this.pending.get(msg.requestId);
          if (!p) return;
          this.pending.delete(msg.requestId);
          this.cleanupRequestTimersAndSignal(p);
          this.resetIdleTimer();
          if (msg.ok) {
            p.resolve(msg.output);
          } else {
            const e = msg.error ?? {};
            const err = new PigException(e.code || 'PIG_UPSTREAM_ERROR', e.message || 'unit execution failed', {
              retryable: e.retryable,
              details: e.details && typeof e.details === 'object' ? e.details : undefined,
            });
            p.reject(err);
          }
        }
      });

      child.on('exit', (code, signal) => {
        const wasCurrent = this.child === child;
        if (wasCurrent) {
          this.child = null;
          this.ready = false;
          if (this.idleTimer) {
            clearTimeout(this.idleTimer);
            this.idleTimer = undefined;
          }
        }
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} exited before ready (code=${code}, signal=${signal})${stderrTail.trim() ? ': ' + stderrTail.trim().slice(-300) : ''}`));
        }
        // Clear grace timers for cancelled requests that were bound to this exited process.
        for (const [rid, dp] of this.draining) {
          if (dp.dispatchedOn === child) {
            this.draining.delete(rid);
            if (dp.graceTimer) clearTimeout(dp.graceTimer);
          }
        }
        if (this.stopping || this.intentionalExits.has(child)) return;
        if (!wasCurrent) {
          // Stale process we are no longer tracking; never touch current generation's pending map.
          return;
        }
        this.handleCrash(code, signal, child);
      });
      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(readyTimer);
          reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host spawn error: ${err.message}`));
        }
      });
    });
  }

  private handleUnitRpc(child: ChildProcess, msg: { requestId?: string; method?: string; params?: unknown }): void {
    const rpcId = typeof msg.requestId === 'string' ? msg.requestId : '';
    if (!rpcId) return;
    const reply = (ok: boolean, payload: { result?: unknown; error?: Record<string, unknown> }) => {
      if (!child.connected || child.exitCode !== null || child.signalCode !== null) return;
      try {
        child.send({ type: 'rpcResult', requestId: rpcId, ok, ...payload }, () => { /* ignore send callback errors */ });
      } catch { /* ignore */ }
    };

    if (!this.onUnitRpc) {
      reply(false, {
        error: {
          code: 'PIG_FORBIDDEN',
          message: 'unit host RPC is not authorized: no onUnitRpc handler configured (subprocess must not access host DB directly)',
          retryable: false,
        },
      });
      return;
    }

    Promise.resolve()
      .then(() => this.onUnitRpc!(String(msg.method ?? ''), msg.params))
      .then(
        (result) => reply(true, { result }),
        (err: any) => {
          const code = typeof err?.code === 'string' && err.code.startsWith('PIG_') ? err.code : 'PIG_UPSTREAM_ERROR';
          reply(false, {
            error: {
              code,
              message: String(err?.message || err || 'unit host RPC failed').slice(0, 500),
              retryable: typeof err?.retryable === 'boolean' ? err.retryable : code === 'PIG_UPSTREAM_ERROR',
            },
          });
        },
      );
  }

  private cleanupRequestTimersAndSignal(p: PendingRequest): void {
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = undefined;
    }
    if (p.graceTimer) {
      clearTimeout(p.graceTimer);
      p.graceTimer = undefined;
    }
    if (p.signal && p.onAbort) {
      p.signal.removeEventListener('abort', p.onAbort);
    }
  }

  private handleCrash(exitCode: number | null, signal: string | null, crashedChild: ChildProcess): void {
    if (this.stopping) return;
    const now = Date.now();
    this.restartTimestamps = this.restartTimestamps.filter((t) => now - t < this.restartWindowMs);
    this.restartTimestamps.push(now);
    this.restartCount += 1;
    try {
      this.onCrashCb?.({ exitCode, signal, restartCount: this.restartCount });
    } catch { /* ignore user callback errors */ }

    // Only requests dispatched to the crashed child belong to this generation.
    const pendingList: PendingRequest[] = [];
    for (const [rid, p] of this.pending) {
      if (p.dispatchedOn === crashedChild) {
        this.pending.delete(rid);
        if (p.timer) {
          clearTimeout(p.timer);
          p.timer = undefined;
        }
        pendingList.push(p);
      }
    }

    const exceeded = this.restartTimestamps.length > this.maxRestartsPerWindow;
    if (exceeded) {
      for (const p of pendingList) {
        if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
        p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} exceeded max restarts in window`));
      }
      return;
    }

    for (const p of pendingList) {
      if (p.idempotent === false) {
        // ADR-0009 at-most-once pause: non-idempotent side effect must never be blindly replayed on crash.
        if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
        p.reject(createAtMostOnceError(this.unitId, { exitCode, signal, reason: 'crash' }));
        continue;
      }
      if (p.retries >= 1) {
        if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
        p.reject(new PigException('PIG_UPSTREAM_ERROR', `unit host ${this.unitId} crashed during request (exitCode=${exitCode}, signal=${signal})`));
        continue;
      }
      p.retries += 1;
      void this.redispatch(p);
    }
  }

  private async redispatch(p: PendingRequest): Promise<void> {
    if (this.stopping) {
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} stopped`));
      return;
    }
    if (p.signal?.aborted) {
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new PigException('PIG_CANCELLED', `request ${p.requestId} cancelled by caller`, { retryable: false }));
      return;
    }
    try {
      await this.start();
    } catch (err) {
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(err);
      return;
    }
    if (this.stopping) {
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} stopped`));
      return;
    }
    if (this.pending.has(p.requestId)) return;
    if (p.signal?.aborted) {
      if (p.signal && p.onAbort) p.signal.removeEventListener('abort', p.onAbort);
      p.reject(new PigException('PIG_CANCELLED', `request ${p.requestId} cancelled by caller`, { retryable: false }));
      return;
    }
    this.pending.set(p.requestId, p);
    this.armRequestTimer(p);
    this.sendExecute(p);
  }

  private armRequestTimer(p: PendingRequest): void {
    if (p.timer) clearTimeout(p.timer);
    p.timer = setTimeout(() => {
      if (!this.pending.has(p.requestId)) return;
      this.pending.delete(p.requestId);
      this.cleanupRequestTimersAndSignal(p);
      p.reject(new PigException('PIG_TIMEOUT', `unit ${this.unitId} op ${p.opId} timed out after ${p.timeoutMs}ms`, {
        details: { timeoutMs: p.timeoutMs, opId: p.opId },
      }));
      // Isolate single-request timeout: first ask child to abort only this request, restart only if unresponsive.
      this.beginCancelInChild(p);
    }, p.timeoutMs);
    p.timer.unref?.();
  }

  private beginCancelInChild(p: PendingRequest): void {
    if (this.stopping) return;
    const proc = this.child;
    if (!proc || proc.exitCode !== null || proc.signalCode !== null || !proc.connected) return;
    if (p.dispatchedOn && p.dispatchedOn !== proc) return;

    this.draining.set(p.requestId, p);
    try {
      proc.send({ type: 'cancel', requestId: p.requestId, opId: p.opId });
    } catch { /* ignore */ }

    p.graceTimer = setTimeout(() => {
      this.draining.delete(p.requestId);
      p.graceTimer = undefined;
      if (this.stopping) return;
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      // Child did not stop/finish this request within grace window -> synchronous hang or unresponsive.
      // Kill the hung process; exit handler routes sibling requests via handleCrash (idempotent redispatch,
      // non-idempotent rejected with atMostOncePause/uncertainOutcome — never blindly replayed).
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }, this.cancelGraceMs);
    p.graceTimer.unref?.();
  }

  private sendExecute(p: PendingRequest): void {
    const proc = this.child;
    if (this.stopping || !proc || !proc.connected || proc.exitCode !== null || proc.signalCode !== null) {
      this.pending.delete(p.requestId);
      this.cleanupRequestTimersAndSignal(p);
      p.reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} IPC channel unavailable`));
      return;
    }
    p.dispatchedOn = proc;
    try {
      proc.send({
        type: 'execute',
        requestId: p.requestId,
        opId: p.opId,
        input: p.input,
        modelDir: this.modelDir,
        idempotent: p.idempotent,
        idempotencyKey: p.idempotencyKey,
        fencingToken: p.fencingToken,
      });
    } catch (err) {
      this.pending.delete(p.requestId);
      this.cleanupRequestTimersAndSignal(p);
      p.reject(err);
    }
  }

  async execute(input: unknown, opts?: SubprocessExecuteOptions): Promise<unknown> {
    return this.executeOp('run', input, opts);
  }

  async executeOp(opId: string, input: unknown, opts?: SubprocessExecuteOptions): Promise<unknown> {
    if (opts?.signal?.aborted) {
      throw new PigException('PIG_CANCELLED', `request cancelled by caller before dispatch (op ${opId})`, { retryable: false });
    }
    if (this.stopping) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} is stopping`);
    }
    await this.start();
    if (this.stopping) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} stopped`);
    }
    if (opts?.signal?.aborted) {
      throw new PigException('PIG_CANCELLED', `request cancelled by caller before dispatch (op ${opId})`, { retryable: false });
    }
    const requestId = `${this.unitId}-${Date.now().toString(36)}-${(++this.seq).toString(36)}`;
    return new Promise<unknown>((resolve, reject) => {
      const p: PendingRequest = {
        requestId,
        opId,
        input,
        resolve,
        reject,
        timeoutMs: opts?.timeoutMs ?? this.requestTimeoutMs,
        retries: 0,
        idempotent: opts?.idempotent,
        idempotencyKey: opts?.idempotencyKey,
        fencingToken: opts?.fencingToken,
      };
      if (opts?.signal) {
        p.signal = opts.signal;
        p.onAbort = () => {
          if (!this.pending.has(requestId)) return;
          this.pending.delete(requestId);
          this.cleanupRequestTimersAndSignal(p);
          reject(new PigException('PIG_CANCELLED', `request ${requestId} cancelled by caller`, {
            retryable: false,
            details: { opId: p.opId },
          }));
          this.beginCancelInChild(p);
        };
        opts.signal.addEventListener('abort', p.onAbort, { once: true });
      }
      this.pending.set(requestId, p);
      this.armRequestTimer(p);
      this.sendExecute(p);
    });
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.idleTimeoutMs <= 0 || this.stopping) return;
    if (this.pending.size > 0 || this.draining.size > 0) return;
    this.idleTimer = setTimeout(() => {
      if (this.stopping || this.pending.size > 0 || this.draining.size > 0 || !this.child) return;
      const proc = this.child;
      this.intentionalExits.add(proc);
      this.child = null;
      this.ready = false;
      this.gracefulRecycle(proc);
    }, this.idleTimeoutMs);
    this.idleTimer.unref?.();
  }

  /** Graceful shutdown of an idle child: ask it to dispose/close, SIGKILL only after grace timeout. */
  private gracefulRecycle(proc: ChildProcess): void {
    const forceKill = setTimeout(() => {
      if (proc.exitCode === null && proc.signalCode === null) {
        try { proc.kill('SIGKILL'); } catch { /* ignore */ }
      }
    }, 2000);
    forceKill.unref?.();
    proc.once('exit', () => clearTimeout(forceKill));

    try {
      if (proc.connected) proc.send({ type: 'shutdown' }, (err) => {
        if (err && proc.exitCode === null && proc.signalCode === null) {
          try { proc.kill('SIGTERM'); } catch { /* ignore */ }
        }
      });
      else {
        try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      }
    } catch {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    }
  }

  killChild(signal?: string): void {
    // Intentionally bypasses this.stopping so crash self-healing path is exercised.
    const proc = this.child;
    if (proc) {
      try { proc.kill((signal as NodeJS.Signals) || 'SIGKILL'); } catch { /* ignore */ }
    }
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.stopPromise = this.performStop();
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.stopping = true;
    this.ready = false;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }

    for (const [, dp] of this.draining) {
      if (dp.graceTimer) clearTimeout(dp.graceTimer);
    }
    this.draining.clear();

    const pendingErr = () => new PigException('PIG_CAPABILITY_UNAVAILABLE', `unit host ${this.unitId} stopped`, { retryable: false });
    for (const [, p] of this.pending) {
      this.cleanupRequestTimersAndSignal(p);
      p.reject(pendingErr());
    }
    this.pending.clear();

    const proc = this.child;
    if (proc) {
      this.intentionalExits.add(proc);
      await new Promise<void>((resolve) => {
        let done = false;
        const finish = () => {
          if (!done) {
            done = true;
            clearTimeout(gracefulTimer);
            clearTimeout(termTimer);
            resolve();
          }
        };
        const gracefulTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          }
          // Allow SIGKILL delivery to settle; do not hang stop() on a stuck process.
          setTimeout(finish, 250).unref?.();
        }, 1500);
        const termTimer = setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) {
            try { proc.kill('SIGKILL'); } catch { /* ignore */ }
          }
          finish();
        }, 2200);
        termTimer.unref?.();
        proc.once('exit', finish);
        try {
          if (proc.connected) proc.send({ type: 'shutdown' }, (err) => {
            if (err) {
              try { proc.kill('SIGKILL'); } catch { /* ignore */ }
            }
          });
          else { try { proc.kill('SIGKILL'); } catch { /* ignore */ } }
        } catch {
          try { proc.kill('SIGKILL'); } catch { /* ignore */ }
        }
      });
    }
    this.child = null;
  }
}
