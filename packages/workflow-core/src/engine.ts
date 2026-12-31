import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PigException, newId, toPigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { WORKFLOW_MIGRATIONS } from './migrations.js';
import { interpolateInput, interpolateString, interpolateTemplate, topoSortSteps } from './template.js';
import type { InterpolationScope } from './template.js';
import type {
  CancelTaskOptions,
  CanonicalTaskStatus,
  CreateTaskInput,
  EventBusLike,
  ExecuteTaskOptions,
  LeaseInfo,
  ResumeTaskOptions,
  StreamChunkLike,
  WorkflowEngineOptions,
  WorkflowRunResult,
  WorkflowSpec,
  WorkflowStepSpec,
  WorkflowTriggerSpec,
} from './types.js';

const PAUSED_INPUT_STATES = new Set<string>(['paused_input_required', 'paused_auth_required']);
const AUTH_CODES = new Set<string>(['AUTH_REQUIRED', 'AUTH_EXPIRED', 'PIG_AUTH_REQUIRED', 'PIG_AUTH_EXPIRED']);
const EXTERNAL_SIDE_EFFECT_CLASSES = new Set<string>(['side_effect', 'external_side_effect', 'irreversible']);
const SIDE_EFFECT_CLASSES = new Set<string>(['side_effect', 'external_side_effect', 'irreversible', 'local_write']);
const PURE_LOCAL_CLASSES = new Set<string>(['readonly', 'read_only', 'pure_local']);
const TRANSIENT_CODES = new Set<string>([
  'PIG_TIMEOUT',
  'PIG_NETWORK_ERROR',
  'PIG_UPSTREAM_ERROR',
  'ETIMEDOUT',
  'ECONNRESET',
  'ECONNREFUSED',
  'EPIPE',
  'EAI_AGAIN',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const UNCERTAIN_RECEIPT_CODES = new Set<string>([
  'PIG_TIMEOUT',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'UND_ERR_ABORTED',
]);

export function stepIdempotencyKey(taskId: string, stepIndex: number): string {
  return createHash('sha256').update(`${taskId}:${stepIndex}`).digest('hex');
}

function isAuthCode(code: unknown): boolean {
  return typeof code === 'string' && (AUTH_CODES.has(code) || /^AUTH_(REQUIRED|EXPIRED)\b/.test(code));
}

function detectAuthError(errOrBody: any): { code: string; details?: Record<string, any> } | null {
  if (!errOrBody || typeof errOrBody !== 'object') return null;
  const candidates = [
    errOrBody.code,
    errOrBody.details?.code,
    errOrBody.details?.error?.code,
    errOrBody.error?.code,
    errOrBody.cause?.code,
  ];
  for (const c of candidates) {
    if (isAuthCode(c)) return { code: String(c), details: errOrBody.details ?? errOrBody };
  }
  if (errOrBody.ok === false && isAuthCode(errOrBody.error?.code ?? errOrBody.code)) {
    return { code: String(errOrBody.error?.code ?? errOrBody.code), details: errOrBody.error ?? errOrBody };
  }
  return null;
}

function isUncertainReceiptError(err: any, pig: PigException): boolean {
  const code = getRawCode(err) ?? pig.code;
  if (pig.details && (pig.details as any).timedOut === true) return true;
  if (pig.details && (pig.details as any).notDispatched === true) return false;
  if (UNCERTAIN_RECEIPT_CODES.has(code)) return true;
  const msg = String(err?.message ?? pig.message ?? '');
  return /socket hang up|connection reset|ECONNRESET|fetch failed|network error|timed out/i.test(msg) && code !== 'PIG_FORBIDDEN';
}

function isTransientError(err: any, pig: PigException): boolean {
  const code = getRawCode(err) ?? pig.code;
  return Boolean(pig.retryable) || TRANSIENT_CODES.has(code);
}

function mapStepRiskClass(sideEffectClass: unknown): string {
  const sc = String(sideEffectClass ?? 'readonly');
  if (sc === 'readonly' || sc === 'read_only' || sc === 'pure_local') return 'read_only';
  if (sc === 'local_write') return 'local_write';
  if (sc === 'irreversible') return 'irreversible';
  return 'external_side_effect';
}

function isExternalSideEffectClass(sc: unknown): boolean {
  return EXTERNAL_SIDE_EFFECT_CLASSES.has(String(sc ?? 'readonly'));
}

function isPureLocalClass(sc: unknown): boolean {
  return PURE_LOCAL_CLASSES.has(String(sc ?? 'readonly'));
}

function safeJsonParse<T>(text: unknown, fallback: T): T {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function safeJsonStringify(value: unknown): string {
  try {
    const out = JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
    return out === undefined ? 'null' : out;
  } catch {
    return JSON.stringify(String(value));
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(() => {
      cleanup();
      resolve();
    }, Math.max(0, ms));
    const onAbort = () => {
      cleanup();
      resolve();
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs?: number, signal?: AbortSignal): Promise<T> {
  const innerAc = new AbortController();
  const forwardAbort = () => {
    try {
      innerAc.abort(signal?.reason);
    } catch {
      innerAc.abort();
    }
  };
  if (signal) {
    if (signal.aborted) forwardAbort();
    else signal.addEventListener('abort', forwardAbort, { once: true });
  }
  const cleanup = () => signal?.removeEventListener('abort', forwardAbort);
  if (!timeoutMs || timeoutMs <= 0) {
    return work(innerAc.signal).finally(cleanup);
  }
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanup();
      reject(new PigException('PIG_CANCELLED', 'Operation aborted', { retryable: false }));
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      innerAc.signal.removeEventListener('abort', onAbort);
      cleanup();
      const timeoutErr = new PigException('PIG_TIMEOUT', `Step timed out after ${timeoutMs}ms`, {
        retryable: true,
        details: { timedOut: true, timeoutMs },
      });
      // Abort inner request signal before rejecting so in-flight HTTP/gateway calls are cancelled.
      try {
        innerAc.abort(timeoutErr);
      } catch {
        innerAc.abort();
      }
      reject(timeoutErr);
    }, timeoutMs);
    innerAc.signal.addEventListener('abort', onAbort, { once: true });
    work(innerAc.signal).then(
      (v) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        innerAc.signal.removeEventListener('abort', onAbort);
        cleanup();
        resolve(v);
      },
      (e) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        innerAc.signal.removeEventListener('abort', onAbort);
        cleanup();
        reject(e);
      },
    );
  });
}

function matchCronFieldSimple(field: string, value: number, min: number, max: number): boolean {
  for (const partRaw of String(field || '*').split(',')) {
    const part = partRaw.trim();
    if (!part) continue;
    if (part === '*') return true;
    if (part.startsWith('*/')) {
      const step = Number(part.slice(2));
      if (step > 0 && (value - min) % step === 0) return true;
      continue;
    }
    const m = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (m) {
      const lo = Number(m[1]), hi = Number(m[2]), st = m[3] ? Number(m[3]) : 1;
      if (value >= lo && value <= hi && (value - lo) % st === 0) return true;
      continue;
    }
    if (/^\d+$/.test(part) && Number(part) === value) return true;
  }
  return false;
}

function nextCronMs(expr: string, fromMs: number): number {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) throw new PigException('PIG_INVALID_ARGUMENT', `Invalid 5-field cron expression: ${expr}`);
  const [fMin, fHour, fDom, fMon, fDow] = parts;
  const cur = new Date(fromMs);
  cur.setSeconds(0, 0);
  let t = cur.getTime() + 60_000;
  for (let i = 0; i < 60 * 24 * 366; i++) {
    const d = new Date(t);
    const dow = d.getDay();
    const dowOk = fDow === '*' ? true : (matchCronFieldSimple(fDow, dow, 0, 6) || (dow === 0 && matchCronFieldSimple(fDow, 7, 0, 7)));
    if (
      matchCronFieldSimple(fMin, d.getMinutes(), 0, 59) &&
      matchCronFieldSimple(fHour, d.getHours(), 0, 23) &&
      (fDom === '*' ? true : matchCronFieldSimple(fDom, d.getDate(), 1, 31)) &&
      matchCronFieldSimple(fMon, d.getMonth() + 1, 1, 12) &&
      dowOk
    ) {
      return t;
    }
    t += 60_000;
  }
  throw new PigException('PIG_INVALID_ARGUMENT', `Cron expression has no occurrence within a year: ${expr}`);
}

function getRawCode(err: any): string | undefined {
  if (!err) return undefined;
  if (typeof err.code === 'string') return err.code;
  if (typeof err.toPigError === 'function') {
    try {
      return err.toPigError()?.code;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function isPlainObject(v: any): v is Record<string, any> {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

export class WorkflowEngine {
  readonly db: SqliteDb;
  readonly nodeId: string;
  readonly gateway: any;
  readonly policy?: any;
  readonly events?: any;
  readonly provider?: any;
  readonly dataCore?: any;
  defaultLeaseTtlMs = 90_000;
  defaultStepTimeoutMs = 60_000;
  defaultMaxStepAttempts = 2;
  maxRetryAfterMs = 60_000;
  defaultOfflineRequirement = 'offline_preferred';
  readonly leaseAuthority?: any;
  readonly preflightRunner?: any;

  private readonly ownsDb: boolean;
  private eventBus?: EventBusLike;
  private readonly eventBusUnsubs: Array<() => void> = [];
  private triggerTimer: NodeJS.Timeout | null = null;
  private readonly leaseTimers = new Map<string, NodeJS.Timeout>();
  private readonly handledTriggerEvents = new Map<string, number>();
  private closed = false;
  private readonly maxBufferChunks: number;
  private readonly bufferWindowMs: number;
  private readonly dagCache = new Map<string, WorkflowStepSpec[]>();
  private readonly dagMetaCache = new Map<string, Record<string, any>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly transforms = new Map<string, (input: any, ctx: any) => any>();
  private readonly streamWindows = new Map<string, Array<{ chunk: StreamChunkLike; ts: number }>>();
  private readonly loadedWindows = new Set<string>();
  private readonly streamListeners = new Map<string, Set<(chunk: StreamChunkLike) => void>>();
  private maxStepConcurrency = 4;
  private dynamicConcurrencyCapProvider?: () => number | undefined;

  /** Dynamic per-wave concurrency cap hook (e.g. energy autonomy load-shedding); undefined restores configured cap. */
  setDynamicConcurrencyCapProvider(fn?: (() => number | undefined) | null): void {
    this.dynamicConcurrencyCapProvider = typeof fn === 'function' ? fn : undefined;
  }

  private connectivityStateProvider?: () => { mode: string; wanReachable?: boolean; reachableNodeIds?: string[] } | undefined;

  setConnectivityStateProvider(fn?: (() => { mode: string; wanReachable?: boolean; reachableNodeIds?: string[] } | undefined) | null): void {
    this.connectivityStateProvider = typeof fn === 'function' ? fn : undefined;
  }

  private resolveStepTargetNodeId(step: WorkflowStepSpec, input?: unknown): string | undefined {
    const raw = step.targetNodeId
      ?? (step.params && typeof step.params.targetNodeId === 'string' ? step.params.targetNodeId : undefined)
      ?? (input && typeof input === 'object' && typeof (input as Record<string, unknown>).targetNodeId === 'string' ? (input as Record<string, unknown>).targetNodeId as string : undefined);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : undefined;
  }

  private isStepBlockedByPartition(step: WorkflowStepSpec, input?: unknown): boolean {
    if (!this.connectivityStateProvider) return false;
    const targetNodeId = this.resolveStepTargetNodeId(step, input);
    if (!targetNodeId || targetNodeId === this.nodeId) return false;
    let snap: { mode: string; reachableNodeIds?: string[] } | undefined;
    try { snap = this.connectivityStateProvider(); } catch { return false; }
    if (!snap) return false;
    if (snap.mode === 'reconciling') return true;
    if (snap.mode === 'grid_partition' || snap.mode === 'standalone') {
      const peers = Array.isArray(snap.reachableNodeIds) ? snap.reachableNodeIds : [];
      return !peers.includes(targetNodeId);
    }
    return false;
  }

  constructor(opts: WorkflowEngineOptions) {
    if (opts?.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else if (opts?.dbPath) {
      this.db = new SqliteDb(opts.dbPath);
      this.ownsDb = true;
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-workflow-'));
      this.db = new SqliteDb(path.join(dir, 'workflow.db'));
      this.ownsDb = true;
    }
    this.db.migrate(WORKFLOW_MIGRATIONS);
    this.nodeId = opts?.nodeId ?? 'node_local';
    this.gateway = opts?.gateway ?? {
      invoke: async (capabilityId: string) => {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `No gateway configured for ${capabilityId}`);
      },
    };
    this.policy = opts?.policy;
    this.events = opts?.events;
    this.provider = opts?.provider;
    this.dataCore = opts?.dataCore;
    this.leaseAuthority = opts?.leaseAuthority;
    this.preflightRunner = opts?.preflightRunner;
    if (typeof opts?.defaultStepTimeoutMs === 'number' && Number.isFinite(opts.defaultStepTimeoutMs)) {
      this.defaultStepTimeoutMs = Math.max(0, opts.defaultStepTimeoutMs);
    }
    if (typeof opts?.defaultLeaseTtlMs === 'number' && opts.defaultLeaseTtlMs > 0) this.defaultLeaseTtlMs = opts.defaultLeaseTtlMs;
    if (typeof opts?.defaultOfflineRequirement === 'string' && opts.defaultOfflineRequirement) {
      this.defaultOfflineRequirement = opts.defaultOfflineRequirement;
    }
    if (typeof opts?.maxRetryAfterMs === 'number' && opts.maxRetryAfterMs > 0) this.maxRetryAfterMs = opts.maxRetryAfterMs;
    if (typeof opts?.maxStepConcurrency === 'number' && Number.isFinite(opts.maxStepConcurrency) && opts.maxStepConcurrency >= 1) {
      this.maxStepConcurrency = Math.floor(opts.maxStepConcurrency);
    }
    this.maxBufferChunks = Math.max(1, opts?.maxBufferChunks ?? 200);
    this.bufferWindowMs = Math.max(1, opts?.bufferWindowMs ?? 60_000);
    if (opts?.transforms) {
      for (const [k, fn] of Object.entries(opts.transforms)) this.transforms.set(k, fn);
    }
    if (opts?.eventBus) this.attachEventBus(opts.eventBus);
  }

  registerTransform(name: string, fn: (input: any, ctx: any) => any): void {
    this.transforms.set(name, fn);
  }

  /** Incremental runtime defaults; default values preserve historical behavior. */
  configure(opts: {
    defaultLeaseTtlMs?: number;
    defaultStepTimeoutMs?: number;
    maxStepAttempts?: number;
    maxStepConcurrency?: number;
  } = {}): void {
    if (typeof opts.defaultLeaseTtlMs === 'number' && Number.isFinite(opts.defaultLeaseTtlMs) && opts.defaultLeaseTtlMs > 0) {
      this.defaultLeaseTtlMs = opts.defaultLeaseTtlMs;
    }
    if (typeof opts.defaultStepTimeoutMs === 'number' && Number.isFinite(opts.defaultStepTimeoutMs) && opts.defaultStepTimeoutMs >= 0) {
      this.defaultStepTimeoutMs = opts.defaultStepTimeoutMs;
    }
    if (typeof opts.maxStepAttempts === 'number' && Number.isFinite(opts.maxStepAttempts) && opts.maxStepAttempts >= 1) {
      this.defaultMaxStepAttempts = Math.floor(opts.maxStepAttempts);
    }
    if (typeof opts.maxStepConcurrency === 'number' && Number.isFinite(opts.maxStepConcurrency) && opts.maxStepConcurrency >= 1) {
      this.maxStepConcurrency = Math.floor(opts.maxStepConcurrency);
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.stopTriggerTimer();
    this.detachEventBus();
    for (const timer of this.leaseTimers.values()) clearInterval(timer);
    this.leaseTimers.clear();
    for (const ac of this.controllers.values()) {
      try { ac.abort(); } catch { /* ignore */ }
    }
    if (this.ownsDb) {
      this.db.close();
    }
  }

  // ---------------------------------------------------------------------------
  // Persistence helpers (all synchronous; never call external async code inside tx)
  // ---------------------------------------------------------------------------

  private rawTaskRow(taskId: string): any | undefined {
    return this.db.raw.prepare('SELECT * FROM wf_tasks WHERE task_id = ?').get(taskId) as any;
  }

  private mustTaskRow(taskId: string): any {
    const row = this.rawTaskRow(taskId);
    if (!row) throw new PigException('PIG_NOT_FOUND', `Task not found: ${taskId}`);
    return row;
  }

  private insertOp(taskId: string, kind: string, payload: Record<string, unknown>): void {
    const now = new Date().toISOString();
    this.db.raw
      .prepare(
        'INSERT INTO wf_ops (op_id, task_id, kind, payload_json, hlc, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(newId('op'), taskId, kind, safeJsonStringify(payload), now, now);
  }

  private emitEvent(type: string, taskId: string, data: Record<string, unknown>): void {
    if (!this.events || typeof this.events.publish !== 'function') return;
    try {
      const res = this.events.publish(
        { type, source: `node:${this.nodeId}`, subject: taskId, data: { taskId, ...data } },
        { topic: type },
      );
      if (res && typeof res.then === 'function') {
        Promise.resolve(res).catch(() => {});
      }
    } catch {
      // Event publication is best-effort relative to persisted state.
    }
  }

  private notifyStatusChange(taskId: string, fromStatus: string | null, toStatus: string, extra?: Record<string, unknown>): void {
    this.emitEvent('ai.pig.task.state.changed', taskId, {
      previousStatus: fromStatus,
      status: toStatus,
      ...extra,
    });
  }

  // ---------------------------------------------------------------------------
  // Stream chunks & in-memory bounded window
  // ---------------------------------------------------------------------------

  private pruneWindow(streamId: string, now = Date.now()): Array<{ chunk: StreamChunkLike; ts: number }> {
    const arr = this.streamWindows.get(streamId) ?? [];
    const filtered = arr.filter((e) => now - e.ts <= this.bufferWindowMs);
    const trimmed = filtered.length > this.maxBufferChunks ? filtered.slice(filtered.length - this.maxBufferChunks) : filtered;
    this.streamWindows.set(streamId, trimmed);
    return trimmed;
  }

  private getWindow(streamId: string): Array<{ chunk: StreamChunkLike; ts: number }> {
    if (!this.loadedWindows.has(streamId)) {
      const cutoff = Date.now() - this.bufferWindowMs;
      const rows = this.db.raw
        .prepare(
          'SELECT chunk_json, created_at FROM wf_stream_chunks WHERE stream_id = ? AND created_at >= ? ORDER BY chunk_seq DESC LIMIT ?',
        )
        .all(streamId, cutoff, this.maxBufferChunks) as Array<{ chunk_json: string; created_at: number }>;
      const seen = new Set<number>();
      const entries = rows
        .map((r) => ({ chunk: safeJsonParse<StreamChunkLike | null>(r.chunk_json, null), ts: Number(r.created_at) }))
        .filter((e): e is { chunk: StreamChunkLike; ts: number } => {
          if (!e.chunk) return false;
          if (seen.has(e.chunk.chunkSeq)) return false;
          seen.add(e.chunk.chunkSeq);
          return true;
        })
        .reverse();
      this.streamWindows.set(streamId, entries);
      this.loadedWindows.add(streamId);
    }
    return this.pruneWindow(streamId);
  }

  pushChunk(
    taskId: string,
    type: string,
    payload: unknown,
    extra?: Record<string, unknown>,
  ): StreamChunkLike {
    const row = this.mustTaskRow(taskId);
    const attemptId = String(row.attempt_id);
    const streamId = `${row.task_id}:${attemptId}`;
    const now = Date.now();
    const chunk = this.db.tx(() => {
      const maxRow = this.db.raw
        .prepare('SELECT COALESCE(MAX(chunk_seq), 0) AS m FROM wf_stream_chunks WHERE stream_id = ?')
        .get(streamId) as { m: number };
      const chunkSeq = Number(maxRow.m) + 1;
      const ch: StreamChunkLike = {
        streamId,
        attemptId,
        chunkSeq,
        type,
        payload,
        taskId,
        ...(extra ?? {}),
      };
      this.db.raw
        .prepare(
          'INSERT INTO wf_stream_chunks (stream_id, chunk_seq, chunk_json, created_at) VALUES (?, ?, ?, ?)',
        )
        .run(streamId, chunkSeq, safeJsonStringify(ch), now);
      return ch;
    });

    const win = this.getWindow(streamId);
    if (!win.some((e) => e.chunk.chunkSeq === chunk.chunkSeq)) {
      win.push({ chunk, ts: now });
    }
    this.pruneWindow(streamId, now);

    const listeners = this.streamListeners.get(streamId);
    if (listeners && listeners.size > 0) {
      for (const fn of [...listeners]) {
        try {
          fn(chunk);
        } catch {
          // Ignore faulty subscribers; they can resync from chunkSeq later.
        }
      }
    }
    return chunk;
  }

  private checkResyncWindow(streamId: string, lastSeq: number): StreamChunkLike[] {
    const safeLastSeq = Number.isFinite(lastSeq) ? lastSeq : 0;
    const window = this.getWindow(streamId);
    const maxDbRow = this.db.raw
      .prepare('SELECT COALESCE(MAX(chunk_seq), 0) AS m FROM wf_stream_chunks WHERE stream_id = ?')
      .get(streamId) as { m: number };
    const maxDbSeq = Number(maxDbRow.m);

    if (window.length > 0) {
      const minSeq = window[0].chunk.chunkSeq;
      if (safeLastSeq < minSeq - 1) {
        throw new PigException(
          'PIG_RESYNC_REQUIRED',
          `lastReceivedChunkSeq=${safeLastSeq} is outside buffer window [${minSeq}, ${window[window.length - 1].chunk.chunkSeq}] for stream ${streamId}`,
          { retryable: true, details: { earliestChunkSeq: minSeq, streamId } },
        );
      }
    } else if (maxDbSeq > safeLastSeq) {
      throw new PigException('PIG_RESYNC_REQUIRED', `Stream ${streamId} buffer window expired; resync required`, {
        retryable: true,
      });
    }
    return window.map((e) => e.chunk).filter((c) => c.chunkSeq > safeLastSeq);
  }

  subscribeStream(
    taskId: string,
    lastReceivedChunkSeq: number,
    emit: (chunk: StreamChunkLike) => void,
  ): (() => void) & { unsubscribe: () => void; streamId: string; status: string } {
    const row = this.mustTaskRow(taskId);
    const streamId = `${row.task_id}:${row.attempt_id}`;
    const replay = this.checkResyncWindow(streamId, lastReceivedChunkSeq ?? 0);
    for (const chunk of replay) {
      emit(chunk);
    }

    let set = this.streamListeners.get(streamId);
    if (!set) {
      set = new Set();
      this.streamListeners.set(streamId, set);
    }
    const listener = (chunk: StreamChunkLike) => emit(chunk);
    set.add(listener);

    let active = true;
    const unsubscribe = () => {
      if (!active) return;
      active = false;
      set!.delete(listener);
      if (set!.size === 0) this.streamListeners.delete(streamId);
    };
    const handle = unsubscribe as (() => void) & { unsubscribe: () => void; streamId: string; status: string };
    handle.unsubscribe = unsubscribe;
    handle.streamId = streamId;
    handle.status = String(row.status);
    return handle;
  }

  resumeStream(
    input: { taskId: string; streamId?: string; lastReceivedChunkSeq?: number; emit?: (chunk: StreamChunkLike) => void },
    emitArg?: (chunk: StreamChunkLike) => void,
  ): {
    streamId: string;
    taskId: string;
    status: string;
    chunks: StreamChunkLike[];
    unsubscribe: () => void;
  } {
    const row = this.mustTaskRow(input.taskId);
    const streamId = `${row.task_id}:${row.attempt_id}`;
    const lastSeq = input.lastReceivedChunkSeq ?? 0;
    const emitFn = emitArg ?? input.emit;

    if (emitFn) {
      const sub = this.subscribeStream(input.taskId, lastSeq, emitFn);
      const all = this.checkResyncWindow(streamId, lastSeq);
      return {
        streamId: sub.streamId,
        taskId: input.taskId,
        status: String(row.status),
        chunks: all,
        unsubscribe: sub,
      };
    }

    // No live emitter requested: return persisted/buffered backlog for RPC callers.
    const backlog = this.checkResyncWindow(streamId, lastSeq);
    const outChunks = [...backlog];
    if (row.status === 'succeeded' && !outChunks.some((c) => c.type === 'end')) {
      outChunks.push({
        streamId,
        chunkSeq: outChunks.length > 0 ? outChunks[outChunks.length - 1].chunkSeq : Number(lastSeq) + 1,
        type: 'end',
        taskId: input.taskId,
        status: 'succeeded',
        payload: { taskId: input.taskId, status: 'succeeded' },
      });
    }
    return {
      streamId,
      taskId: input.taskId,
      status: String(row.status),
      chunks: outChunks,
      unsubscribe: () => {},
    };
  }

  // ---------------------------------------------------------------------------
  // Task CRUD & status projection
  // ---------------------------------------------------------------------------

  private normalizeDag(dag: WorkflowSpec | WorkflowStepSpec[]): {
    steps: WorkflowStepSpec[];
    meta: Record<string, any>;
  } {
    const isArr = Array.isArray(dag);
    const rawSteps: WorkflowStepSpec[] = isArr ? dag : (dag?.steps ?? []);
    const edgeConditions: Array<{ from: number; to: number; condition?: string }> = [];
    const meta: Record<string, any> = isArr
      ? { edgeConditions }
      : {
          workflowId: dag?.workflowId,
          name: dag?.name,
          version: dag?.version,
          description: dag?.description,
          requiresLease: Boolean(dag?.requiresLease || (dag as any)?.lease),
          preflight: dag?.preflight,
          ...(typeof dag?.maxConcurrency === 'number' && Number.isFinite(dag.maxConcurrency) && dag.maxConcurrency >= 1
            ? { maxConcurrency: Math.floor(dag.maxConcurrency) }
            : {}),
          edgeConditions,
        };

    const idToIdx = new Map<string, number>();
    rawSteps.forEach((s, i) => {
      if (s?.stepId) idToIdx.set(String(s.stepId), i);
    });
    const toIdx = (v: number | string): number => {
      if (typeof v === 'number') return v;
      if (idToIdx.has(String(v))) return idToIdx.get(String(v))!;
      return Number(v);
    };

    const steps: WorkflowStepSpec[] = rawSteps.map((s, i) => {
      const copy: WorkflowStepSpec = { ...s };
      if (!copy.stepId) copy.stepId = `step_${i}`;
      copy.kind = copy.kind ?? (copy.requiresModel ? 'llm' : 'capability');
      copy.sideEffectClass = copy.sideEffectClass ?? 'readonly';
      copy.dependsOn = Array.isArray(copy.dependsOn)
        ? copy.dependsOn.map(toIdx)
        : i > 0
          ? [i - 1]
          : [];
      return copy;
    });

    if (!isArr && Array.isArray(dag.edges)) {
      for (const edge of dag.edges) {
        const from = toIdx(edge.from);
        const to = toIdx(edge.to);
        if (Number.isInteger(from) && Number.isInteger(to) && steps[to] && from >= 0 && from < steps.length) {
          if (!steps[to].dependsOn!.includes(from)) steps[to].dependsOn!.push(from);
          if (edge.condition !== undefined) edgeConditions.push({ from, to, condition: edge.condition });
        }
      }
    }
    return { steps, meta };
  }

  createTask(input: CreateTaskInput): string {
    if (!input || typeof input.goal !== 'string') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'createTask requires goal string');
    }
    const dagInput: WorkflowSpec | WorkflowStepSpec[] =
      input.dag ?? ((input as unknown as { steps?: WorkflowStepSpec[] }).steps || []);
    const { steps, meta } = this.normalizeDag(dagInput);
    topoSortSteps(steps); // validate acyclic before persisting

    const taskId = input.taskId ?? newId('task');
    const attemptId = 'attempt_1';
    const now = new Date().toISOString();
    const context: Record<string, any> = {
      input: input.input ?? null,
      lastCompletedStepIndex: -1,
      completedStepIndices: [],
      approvedInterrupts: {},
      divergentBranches: [],
      dagMeta: meta,
      inputRefs: input.inputRefs ?? [],
    };
    if (input.preflight !== undefined) context.preflight = input.preflight;
    const originPrincipal =
      input.originPrincipal === undefined
        ? null
        : typeof input.originPrincipal === 'string'
          ? input.originPrincipal
          : safeJsonStringify(input.originPrincipal);

    this.db.tx(() => {
      this.db.raw
        .prepare(
          `INSERT INTO wf_tasks (
            task_id, attempt_id, fencing_token, goal, status, phase, origin_principal,
            priority, deadline, offline_requirement, checkpoint_support, input_refs_json,
            budgets_json, lease_epoch, cancel_requested, dag_json, context_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          taskId,
          attemptId,
          1,
          input.goal,
          'queued',
          'created',
          originPrincipal,
          input.priority ?? 50,
          input.deadline ?? null,
          input.offlineRequirement ?? this.defaultOfflineRequirement,
          input.checkpointSupport ?? 'step',
          safeJsonStringify(input.inputRefs ?? []),
          safeJsonStringify(input.budgets ?? {}),
          1,
          0,
          safeJsonStringify(steps),
          safeJsonStringify(context),
          now,
          now,
        );

      const insertStep = this.db.raw.prepare(
        `INSERT INTO wf_steps (
          task_id, step_index, step_id, title, kind, capability_id, status,
          side_effect_class, idempotency_key, attempt_count
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      );
      steps.forEach((s, idx) => {
        insertStep.run(
          taskId,
          idx,
          s.stepId,
          s.title ?? s.stepId,
          s.kind ?? 'capability',
          s.capabilityId ?? null,
          'queued',
          s.sideEffectClass ?? 'readonly',
          stepIdempotencyKey(taskId, idx),
        );
      });
      this.insertOp(taskId, 'task.created', {
        taskId,
        goal: input.goal,
        fencingToken: 1,
        stepCount: steps.length,
      });
    });

    this.dagCache.set(taskId, steps);
    this.dagMetaCache.set(taskId, meta);
    this.pinInputRefs(taskId, input.inputRefs ?? []);
    this.notifyStatusChange(taskId, null, 'queued', { goal: input.goal });
    this.pushChunk(taskId, 'progress', { status: 'queued', phase: 'created', goal: input.goal }, { status: 'queued' });
    return taskId;
  }

  private specForTask(taskId: string, dagJson: string): { steps: WorkflowStepSpec[]; meta: Record<string, any> } {
    const cached = this.dagCache.get(taskId);
    if (cached) {
      const m = this.dagMetaCache.get(taskId) ?? this.getPersistedContext(taskId).dagMeta ?? {};
      this.dagMetaCache.set(taskId, m);
      return { steps: cached, meta: m };
    }
    const parsed = safeJsonParse<WorkflowStepSpec[]>(dagJson, []);
    const meta = this.dagMetaCache.get(taskId) ?? this.getPersistedContext(taskId).dagMeta ?? {};
    this.dagCache.set(taskId, parsed);
    this.dagMetaCache.set(taskId, meta);
    return { steps: parsed, meta };
  }

  private rowToStep(row: any): Record<string, any> {
    return {
      stepIndex: Number(row.step_index),
      stepId: row.step_id,
      title: row.title ?? undefined,
      kind: row.kind ?? undefined,
      capabilityId: row.capability_id ?? undefined,
      status: row.status,
      input: row.input_json !== null && row.input_json !== undefined ? safeJsonParse(row.input_json, undefined) : undefined,
      output: row.output_json !== null && row.output_json !== undefined ? safeJsonParse(row.output_json, undefined) : undefined,
      outputRef: row.output_ref ?? undefined,
      error: row.error_json ? safeJsonParse(row.error_json, undefined) : undefined,
      attemptCount: Number(row.attempt_count ?? 0),
      sideEffectClass: row.side_effect_class ?? 'readonly',
      idempotencyKey: row.idempotency_key ?? undefined,
      fencingToken: row.fencing_token === null || row.fencing_token === undefined ? undefined : Number(row.fencing_token),
      startedAt: row.started_at ?? undefined,
      finishedAt: row.finished_at ?? undefined,
    };
  }

  getTask(taskId: string): Record<string, any> {
    const row = this.mustTaskRow(taskId);
    const steps = (this.db.raw.prepare('SELECT * FROM wf_steps WHERE task_id = ? ORDER BY step_index ASC').all(taskId) as any[]).map(
      (r) => this.rowToStep(r),
    );
    const leaseRow = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
    const context = safeJsonParse<Record<string, any>>(row.context_json, {});
    const result = row.result_json !== null && row.result_json !== undefined ? safeJsonParse(row.result_json, undefined) : undefined;
    const error = row.error_json ? safeJsonParse(row.error_json, undefined) : undefined;
    let originPrincipal: any = row.origin_principal ?? undefined;
    if (typeof originPrincipal === 'string' && originPrincipal.startsWith('{')) {
      originPrincipal = safeJsonParse(originPrincipal, originPrincipal);
    }
    const leaseEpoch = leaseRow ? Number(leaseRow.lease_epoch) : Number(row.lease_epoch ?? 1);

    return {
      taskId: row.task_id,
      attemptId: row.attempt_id,
      fencingToken: Number(row.fencing_token),
      goal: row.goal,
      status: row.status as CanonicalTaskStatus,
      phase: row.phase ?? undefined,
      originPrincipal,
      assignedAgentId: row.assigned_agent_id ?? undefined,
      assignedNodeId: row.assigned_node_id ?? undefined,
      priority: row.priority === null ? undefined : Number(row.priority),
      deadline: row.deadline ?? undefined,
      latestStartTime: row.latest_start_time ?? undefined,
      offlineRequirement: row.offline_requirement ?? undefined,
      networkDependency: row.network_dependency ?? undefined,
      permitTicketRef: row.permit_ticket_ref ?? undefined,
      checkpointSupport: row.checkpoint_support ?? undefined,
      checkpointRef: row.checkpoint_ref ?? undefined,
      inputRefs: safeJsonParse<string[]>(row.input_refs_json, []),
      budgets: safeJsonParse<Record<string, any>>(row.budgets_json, {}),
      resultRef: row.result_ref ?? undefined,
      result,
      error,
      leaseHolder: row.lease_holder ?? (leaseRow ? leaseRow.holder_node_id : undefined),
      leaseEpoch,
      leaseExpiresAt: row.lease_expires_at === null || row.lease_expires_at === undefined ? undefined : Number(row.lease_expires_at),
      cancelRequested: Number(row.cancel_requested) === 1,
      deferredReason: row.deferred_reason ?? undefined,
      interruptId: context.interruptId ?? undefined,
      permissionRequest: context.pendingInterrupt?.permissionRequest ?? undefined,
      dag: safeJsonParse(row.dag_json, []),
      context,
      input: context.input,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      steps,
    };
  }

  listTasks(filter?: { status?: string }): Array<Record<string, any>> {
    const rows = filter?.status
      ? (this.db.raw.prepare('SELECT task_id FROM wf_tasks WHERE status = ? ORDER BY created_at ASC, rowid ASC').all(filter.status) as any[])
      : (this.db.raw.prepare('SELECT task_id FROM wf_tasks ORDER BY created_at ASC, rowid ASC').all() as any[]);
    return rows.map((r) => this.getTask(String(r.task_id)));
  }

  // ---------------------------------------------------------------------------
  // Leases & fencing
  // ---------------------------------------------------------------------------

  claimLease(taskId: string, holderNodeId: string, ttlMs?: number): LeaseInfo {
    const result = this.db.tx(() => {
      const task = this.mustTaskRow(taskId);
      const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
      const now = Date.now();
      if (lease && Number(lease.expires_at) > now && String(lease.holder_node_id) !== String(holderNodeId)) {
        throw new PigException(
          'PIG_LEASE_LOST',
          `Lease for ${taskId} is held by ${lease.holder_node_id} until ${lease.expires_at}`,
          { details: { holderNodeId: lease.holder_node_id, expiresAt: Number(lease.expires_at) } },
        );
      }
      const leaseEpoch = lease ? Number(lease.lease_epoch) + 1 : Math.max(1, Number(task.lease_epoch ?? 1));
      const baseToken = Math.max(Number(task.fencing_token), lease ? Number(lease.fencing_token) : 0);
      const fencingToken = baseToken + 1;
      const expiresAt = now + (ttlMs ?? this.defaultLeaseTtlMs);

      if (lease) {
        this.db.raw
          .prepare(
            'UPDATE wf_leases SET holder_node_id = ?, lease_epoch = ?, fencing_token = ?, expires_at = ?, updated_at = ? WHERE task_id = ?',
          )
          .run(holderNodeId, leaseEpoch, fencingToken, expiresAt, now, taskId);
      } else {
        this.db.raw
          .prepare(
            'INSERT INTO wf_leases (task_id, holder_node_id, lease_epoch, fencing_token, expires_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(taskId, holderNodeId, leaseEpoch, fencingToken, expiresAt, now);
      }

      this.db.raw
        .prepare(
          'UPDATE wf_tasks SET fencing_token = ?, lease_holder = ?, lease_expires_at = ?, lease_epoch = ?, updated_at = ? WHERE task_id = ?',
        )
        .run(fencingToken, holderNodeId, expiresAt, leaseEpoch, new Date().toISOString(), taskId);

      this.insertOp(taskId, 'lease.claimed', { holderNodeId, leaseEpoch, fencingToken, expiresAt });
      return { fencingToken, leaseEpoch, expiresAt };
    });
    return result;
  }

  renewLease(taskId: string, holderNodeId: string, fencingToken: number, ttlMs?: number): boolean {
    return this.db.tx(() => {
      const task = this.mustTaskRow(taskId);
      const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
      const now = Date.now();
      if (Number(task.fencing_token) !== Number(fencingToken)) {
        throw new PigException('PIG_LEASE_LOST', `Stale fencingToken ${fencingToken} (current ${task.fencing_token})`);
      }
      if (!lease) return false;
      if (Number(lease.fencing_token) !== Number(fencingToken) || String(lease.holder_node_id) !== String(holderNodeId)) {
        throw new PigException('PIG_LEASE_LOST', `Lease fencing mismatch for ${taskId}`);
      }
      if (Number(lease.expires_at) <= now) return false;

      const expiresAt = now + (ttlMs ?? this.defaultLeaseTtlMs);
      this.db.raw
        .prepare('UPDATE wf_leases SET expires_at = ?, updated_at = ? WHERE task_id = ?')
        .run(expiresAt, now, taskId);
      this.db.raw
        .prepare('UPDATE wf_tasks SET lease_expires_at = ?, updated_at = ? WHERE task_id = ?')
        .run(expiresAt, new Date().toISOString(), taskId);
      return true;
    });
  }

  assertFencing(taskId: string, fencingToken: number): void {
    const task = this.mustTaskRow(taskId);
    if (Number(task.fencing_token) !== Number(fencingToken)) {
      throw new PigException(
        'PIG_LEASE_LOST',
        `Fencing token mismatch for task ${taskId}: got ${fencingToken}, current ${task.fencing_token}`,
      );
    }
    const lease = this.db.raw.prepare('SELECT expires_at, fencing_token FROM wf_leases WHERE task_id = ?').get(taskId) as any;
    const now = Date.now();
    if (lease && Number(lease.expires_at) <= now) {
      throw new PigException('PIG_LEASE_LOST', `Lease for task ${taskId} has expired at ${Number(lease.expires_at)}`, {
        details: { reason: 'lease_expired', leaseExpiresAt: Number(lease.expires_at) },
      });
    }
    if (lease && Number(lease.fencing_token) !== Number(fencingToken)) {
      throw new PigException('PIG_LEASE_LOST', `Lease fencing mismatch for task ${taskId}`);
    }
    if (task.lease_expires_at !== null && task.lease_expires_at !== undefined && Number(task.lease_expires_at) <= now) {
      throw new PigException('PIG_LEASE_LOST', `Task lease_expires_at exceeded for ${taskId}`, {
        details: { reason: 'lease_expired', leaseExpiresAt: Number(task.lease_expires_at) },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Cancellation
  // ---------------------------------------------------------------------------

  cancel(
    taskIdOrOpts: string | ({ taskId: string } & CancelTaskOptions),
    opts?: CancelTaskOptions,
  ): Record<string, any> {
    const taskId = typeof taskIdOrOpts === 'string' ? taskIdOrOpts : taskIdOrOpts.taskId;
    const options: CancelTaskOptions =
      typeof taskIdOrOpts === 'string' ? (opts ?? {}) : { ...taskIdOrOpts, ...opts };
    const prevStatus = String(this.mustTaskRow(taskId).status);

    const outcome = this.db.tx(() => {
      const row = this.mustTaskRow(taskId);
      if (options.fencingToken !== undefined && Number(options.fencingToken) !== Number(row.fencing_token)) {
        throw new PigException('PIG_LEASE_LOST', `Cancel rejected: stale fencingToken for ${taskId}`);
      }
      if (options.attemptId !== undefined && options.attemptId !== String(row.attempt_id)) {
        throw new PigException('PIG_PRECONDITION_FAILED', `Cancel attemptId mismatch for ${taskId}`);
      }
      const now = new Date().toISOString();
      const currentStatus = String(row.status);
      if (currentStatus === 'succeeded' || currentStatus === 'failed' || currentStatus === 'cancelled' || currentStatus === 'rejected') {
        return { transitioned: false, status: currentStatus };
      }

      const directCancel = currentStatus === 'queued' || currentStatus.startsWith('paused');
      if (directCancel) {
        this.db.raw
          .prepare(
            "UPDATE wf_tasks SET cancel_requested = 1, status = 'cancelled', phase = 'cancelled', updated_at = ? WHERE task_id = ?",
          )
          .run(now, taskId);
        this.db.raw
          .prepare("UPDATE wf_steps SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status NOT IN ('succeeded', 'skipped', 'failed')")
          .run(now, taskId);
        this.insertOp(taskId, 'task.cancelled', { taskId, from: currentStatus, to: 'cancelled' });
        return { transitioned: true, status: 'cancelled' };
      }

      this.db.raw
        .prepare('UPDATE wf_tasks SET cancel_requested = 1, updated_at = ? WHERE task_id = ?')
        .run(now, taskId);
      this.insertOp(taskId, 'task.cancel.requested', { taskId, from: currentStatus });
      return { transitioned: false, status: currentStatus };
    });

    if (outcome.status === 'cancelled') {
      this.controllers.get(taskId)?.abort();
    } else {
      this.controllers.get(taskId)?.abort();
    }

    if (outcome.transitioned) {
      this.notifyStatusChange(taskId, prevStatus, 'cancelled', { reason: 'cancelled' });
      this.pushChunk(taskId, 'end', { taskId, status: 'cancelled', reason: 'cancelled' }, { status: 'cancelled' });
    }
    return this.getTask(taskId);
  }

  // ---------------------------------------------------------------------------
  // Execution & resume
  // ---------------------------------------------------------------------------

  private updateContextAndStatus(
    taskId: string,
    patch: {
      status?: CanonicalTaskStatus;
      phase?: string;
      deferredReason?: string | null;
      result?: any;
      resultRef?: string | null;
      error?: any;
      checkpointRef?: string;
      cancelRequested?: boolean;
      permitTicketRef?: string | null;
      contextMerge?: Record<string, any>;
      contextDeleteKeys?: string[];
      expectedFencingToken?: number;
      opKind?: string;
      opPayload?: Record<string, any>;
    },
  ): { previousStatus: string; status: string; context: Record<string, any> } {
    const out = this.db.tx(() => {
      const row = this.mustTaskRow(taskId);
      if (patch.expectedFencingToken !== undefined && Number(row.fencing_token) !== patch.expectedFencingToken) {
        throw new PigException('PIG_LEASE_LOST', `Fencing token lost during update on task ${taskId}`);
      }
      const previousStatus = String(row.status);
      const nextStatus = patch.status ?? previousStatus;
      const context = safeJsonParse<Record<string, any>>(row.context_json, {});
      if (patch.contextMerge) Object.assign(context, patch.contextMerge);
      for (const k of patch.contextDeleteKeys ?? []) delete context[k];

      const now = new Date().toISOString();
      const deferred =
        patch.deferredReason !== undefined ? patch.deferredReason : row.deferred_reason;
      const resultJson = patch.result !== undefined ? safeJsonStringify(patch.result) : row.result_json;
      const resultRef = patch.resultRef !== undefined ? patch.resultRef : row.result_ref;
      const errorJson = patch.error !== undefined ? (patch.error === null ? null : safeJsonStringify(patch.error)) : row.error_json;
      const checkpointRef = patch.checkpointRef !== undefined ? patch.checkpointRef : row.checkpoint_ref;
      const permitRef = patch.permitTicketRef !== undefined ? patch.permitTicketRef : row.permit_ticket_ref;

      this.db.raw
        .prepare(
          `UPDATE wf_tasks SET status = ?, phase = ?, deferred_reason = ?, result_json = ?, result_ref = ?,
            error_json = ?, checkpoint_ref = ?, permit_ticket_ref = ?, context_json = ?, updated_at = ?,
            cancel_requested = COALESCE(?, cancel_requested) WHERE task_id = ?`,
        )
        .run(
          nextStatus,
          patch.phase !== undefined ? patch.phase : row.phase,
          deferred,
          resultJson,
          resultRef,
          errorJson,
          checkpointRef,
          permitRef,
          safeJsonStringify(context),
          now,
          patch.cancelRequested === undefined ? null : patch.cancelRequested ? 1 : 0,
          taskId,
        );
      this.insertOp(taskId, patch.opKind ?? 'task.state.changed', {
        taskId,
        from: previousStatus,
        to: nextStatus,
        phase: patch.phase,
        fencingToken: Number(row.fencing_token),
        ...(patch.opPayload ?? {}),
      });
      return { previousStatus, status: nextStatus, context };
    });
    if (patch.status && patch.status !== out.previousStatus) {
      this.notifyStatusChange(taskId, out.previousStatus, patch.status, { deferredReason: patch.deferredReason ?? undefined });
    }
    return out;
  }

  private computePersistedState(taskId: string): {
    outputs: Record<string, any>;
    stepResults: Record<number, any>;
    completedStepIndices: number[];
    lastCompletedStepIndex: number;
    lastOutput: any;
  } {
    const { steps } = this.specForTask(taskId, String(this.mustTaskRow(taskId).dag_json));
    const rows = this.db.raw.prepare('SELECT * FROM wf_steps WHERE task_id = ?').all(taskId) as any[];
    const byIndex = new Map<number, any>();
    for (const r of rows) byIndex.set(Number(r.step_index), r);

    const outputs: Record<string, any> = {};
    const stepResults: Record<number, any> = {};
    const completed: number[] = [];
    let lastCompletedStepIndex = -1;
    for (let i = 0; i < steps.length; i++) {
      const r = byIndex.get(i);
      if (r && r.status === 'succeeded') {
        const out = r.output_json !== null && r.output_json !== undefined ? safeJsonParse(r.output_json, undefined) : undefined;
        stepResults[i] = out;
        outputs[steps[i].stepId] = out;
        outputs[String(i)] = out;
        completed.push(i);
        if (i > lastCompletedStepIndex) lastCompletedStepIndex = i;
      }
    }
    const lastOutput = lastCompletedStepIndex >= 0 ? stepResults[lastCompletedStepIndex] : undefined;
    return { outputs, stepResults, completedStepIndices: completed, lastCompletedStepIndex, lastOutput };
  }

  private buildResult(
    taskId: string,
    status: string,
    extras: Record<string, any> = {},
  ): WorkflowRunResult {
    const row = this.mustTaskRow(taskId);
    const state = this.computePersistedState(taskId);
    const persistedResult = row.result_json !== null && row.result_json !== undefined ? safeJsonParse(row.result_json, undefined) : undefined;
    const result =
      extras.result !== undefined
        ? extras.result
        : status === 'succeeded' && persistedResult !== undefined
          ? persistedResult
          : { outputs: state.outputs, last: state.lastOutput };
    return {
      taskId,
      attemptId: String(row.attempt_id),
      status,
      result,
      outputs: state.outputs,
      resultRef: row.result_ref ?? undefined,
      deferredReason: row.deferred_reason ?? undefined,
      ...(row.error_json ? { error: safeJsonParse(row.error_json, undefined) } : {}),
      ...extras,
    };
  }

  private getPersistedContext(taskId: string): Record<string, any> {
    const row = this.mustTaskRow(taskId);
    return safeJsonParse<Record<string, any>>(row.context_json, {});
  }

  private isDeadlineExceeded(deadline: unknown, nowMs = Date.now()): boolean {
    if (!deadline || typeof deadline !== 'string') return false;
    const ms = Date.parse(deadline);
    return Number.isFinite(ms) && nowMs > ms;
  }

  private claimLocalExecution(taskId: string, fencingToken: number): boolean {
    const now = new Date().toISOString();
    const res = this.db.raw
      .prepare(
        `UPDATE wf_tasks SET status = 'running', phase = 'running', assigned_node_id = ?, updated_at = ?
         WHERE task_id = ? AND fencing_token = ? AND status NOT IN ('running', 'succeeded', 'cancelled')`,
      )
      .run(this.nodeId, now, taskId, fencingToken) as { changes?: number };
    return Number(res.changes ?? 0) === 1;
  }

  private async waitForConcurrentExecution(taskId: string, timeoutMs = 15_000): Promise<WorkflowRunResult> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const r = this.mustTaskRow(taskId);
      if (r.status !== 'running') return this.buildResult(taskId, String(r.status));
      await sleep(25);
    }
    return this.buildResult(taskId, String(this.mustTaskRow(taskId).status));
  }

  private async callLeaseAuthority(op: string, payload: Record<string, any>): Promise<any> {
    const la = this.leaseAuthority;
    if (!la) return undefined;
    if (typeof la === 'function') return la(op, payload);
    const methodNames =
      op === 'acquireLease'
        ? ['acquireLease', 'claimLease', 'requestLease', 'acquire']
        : op === 'renewLease'
          ? ['renewLease', 'renew']
          : ['releaseLease', 'release'];
    for (const m of methodNames) {
      if (typeof la[m] === 'function') return la[m](payload);
    }
    return undefined;
  }

  private async acquireExecutionLease(taskId: string): Promise<number> {
    if (this.leaseAuthority) {
      const raw = await this.callLeaseAuthority('acquireLease', {
        taskId,
        holderNodeId: this.nodeId,
        ttlMs: this.defaultLeaseTtlMs,
      });
      const info = raw?.lease ?? raw;
      if (info && (info.granted === false || info.acquired === false)) {
        throw new PigException('PIG_LEASE_LOST', `Lease Authority denied lease for ${taskId}`, { details: { authorityResult: raw } });
      }
      if (info && (typeof info.fencingToken === 'number' || typeof info.fencingToken === 'string')) {
        const now = Date.now();
        return this.db.tx(() => {
          const task = this.mustTaskRow(taskId);
          const prevLease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
          if (
            prevLease &&
            Number(prevLease.expires_at) > now &&
            String(prevLease.holder_node_id) !== this.nodeId &&
            info.allowShared !== true
          ) {
            // Authority explicitly granted to us; local stale row from previous holder must not override authority,
            // unless local expiry is later and authority epoch is older.
          }
          const leaseEpoch = Math.max(Number(prevLease?.lease_epoch ?? 0) + 1, Number(info.leaseEpoch ?? 1));
          const fencingToken = Math.max(Number(info.fencingToken), Number(task.fencing_token ?? 0));
          const expiresAt = Number(info.expiresAt ?? now + this.defaultLeaseTtlMs);
          this.db.raw
            .prepare(
              `INSERT INTO wf_leases (task_id, holder_node_id, lease_epoch, fencing_token, expires_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(task_id) DO UPDATE SET holder_node_id = excluded.holder_node_id, lease_epoch = excluded.lease_epoch,
                 fencing_token = excluded.fencing_token, expires_at = excluded.expires_at, updated_at = excluded.updated_at`,
            )
            .run(taskId, this.nodeId, leaseEpoch, fencingToken, expiresAt, now);
          this.db.raw
            .prepare('UPDATE wf_tasks SET fencing_token = ?, lease_holder = ?, lease_expires_at = ?, lease_epoch = ?, updated_at = ? WHERE task_id = ?')
            .run(fencingToken, this.nodeId, expiresAt, leaseEpoch, new Date().toISOString(), taskId);
          this.insertOp(taskId, 'lease.claimed.authority', { fencingToken, leaseEpoch, expiresAt });
          return fencingToken;
        });
      }
    }
    return this.claimLease(taskId, this.nodeId, this.defaultLeaseTtlMs).fencingToken;
  }

  private startLeaseRenewal(taskId: string, fencingToken: number): void {
    this.stopLeaseRenewal(taskId);
    const intervalMs = Math.max(200, Math.floor(this.defaultLeaseTtlMs / 3));
    const timer = setInterval(() => {
      void (async () => {
        try {
          const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
          if (!lease || Number(lease.expires_at) <= Date.now() || Number(lease.fencing_token) !== fencingToken) {
            this.stopLeaseRenewal(taskId);
            return;
          }
          if (this.leaseAuthority) {
            const res = await this.callLeaseAuthority('renewLease', {
              taskId,
              holderNodeId: this.nodeId,
              fencingToken,
              ttlMs: this.defaultLeaseTtlMs,
            });
            if (res === false || res?.granted === false || res?.renewed === false) {
              this.stopLeaseRenewal(taskId);
              return;
            }
            const expiresAt = Number(res?.expiresAt ?? Date.now() + this.defaultLeaseTtlMs);
            const now = Date.now();
            this.db.raw.prepare('UPDATE wf_leases SET expires_at = ?, updated_at = ? WHERE task_id = ? AND fencing_token = ?')
              .run(expiresAt, now, taskId, fencingToken);
            this.db.raw.prepare('UPDATE wf_tasks SET lease_expires_at = ?, updated_at = ? WHERE task_id = ? AND fencing_token = ?')
              .run(expiresAt, new Date(now).toISOString(), taskId, fencingToken);
          } else {
            const ok = this.renewLease(taskId, this.nodeId, fencingToken, this.defaultLeaseTtlMs);
            if (!ok) this.stopLeaseRenewal(taskId);
          }
        } catch {
          // Renewal failure leaves expiry check authoritative; assertFencing will block side effects after expiry.
        }
      })();
    }, intervalMs);
    timer.unref?.();
    this.leaseTimers.set(taskId, timer);
  }

  private stopLeaseRenewal(taskId: string): void {
    const timer = this.leaseTimers.get(taskId);
    if (timer) {
      clearInterval(timer);
      this.leaseTimers.delete(taskId);
    }
  }

  private pinInputRefs(taskId: string, inputRefs: string[]): void {
    if (!this.dataCore || typeof this.dataCore.pin !== 'function' || !Array.isArray(inputRefs) || inputRefs.length === 0) return;
    for (const ref of inputRefs) {
      if (typeof ref !== 'string' || !ref) continue;
      try {
        const res = this.dataCore.pin(ref, { holderTaskId: taskId, nodeId: this.nodeId });
        const pinId = res && typeof res === 'object' ? (res as any).pinId : undefined;
        if (pinId) {
          const ctx = this.getPersistedContext(taskId);
          const ids: string[] = Array.isArray(ctx.inputPinIds) ? [...ctx.inputPinIds] : [];
          if (!ids.includes(String(pinId))) ids.push(String(pinId));
          ctx.inputPinIds = ids;
          this.db.raw.prepare('UPDATE wf_tasks SET context_json = ? WHERE task_id = ?').run(safeJsonStringify(ctx), taskId);
        }
        if (res && typeof res.catch === 'function') {
          void res.then((r: any) => {
            const id = r?.pinId;
            if (!id) return;
            const ctx2 = this.getPersistedContext(taskId);
            const ids: string[] = Array.isArray(ctx2.inputPinIds) ? [...ctx2.inputPinIds] : [];
            if (!ids.includes(String(id))) {
              ids.push(String(id));
              ctx2.inputPinIds = ids;
              this.db.raw.prepare('UPDATE wf_tasks SET context_json = ? WHERE task_id = ?').run(safeJsonStringify(ctx2), taskId);
            }
          }).catch(() => {});
        }
      } catch {
        // Pin lease is best-effort for external pins; input_refs_json already persisted.
      }
    }
  }

  private releaseInputPins(taskId: string): void {
    if (!this.dataCore || typeof this.dataCore.unpin !== 'function') return;
    const ctx = this.getPersistedContext(taskId);
    const ids: string[] = Array.isArray(ctx.inputPinIds) ? ctx.inputPinIds : [];
    for (const pinId of ids) {
      try {
        void Promise.resolve(this.dataCore.unpin(pinId)).catch(() => {});
      } catch {
        // ignore
      }
    }
    if (ids.length > 0) {
      try {
        this.updateContextAndStatus(taskId, { contextDeleteKeys: ['inputPinIds'] });
      } catch {
        // ignore
      }
    }
  }

  private async runPreflightIfNeeded(
    taskId: string,
    row: any,
    steps: WorkflowStepSpec[],
    meta: Record<string, any>,
    opts?: ExecuteTaskOptions,
  ): Promise<WorkflowRunResult | null> {
    const context = this.getPersistedContext(taskId);
    const offlineReq = String(row.offline_requirement ?? 'offline_preferred');
    const pfCfg = context.preflight ?? meta?.preflight;
    const needed = offlineReq === 'must_offline' || Boolean(pfCfg) || opts?.preflight === true;
    if (!needed || !this.preflightRunner) return null;

    const cached = context.preflightReport;
    if (cached && cached.overall !== 'fail') {
      const validMs = cached.validUntil ? Date.parse(String(cached.validUntil)) : NaN;
      if (Number.isFinite(validMs) && validMs > Date.now()) return null;
    }

    const spec: Record<string, any> = {
      goal: String(row.goal ?? ''),
      steps: steps.map((s) => ({
        stepId: s.stepId,
        kind: s.kind,
        capabilityId: s.capabilityId,
        networkDependency: s.networkDependency,
        requiresModel: Boolean(s.requiresModel || s.kind === 'llm'),
        modelKey: s.modelKey ?? s.params?.modelKey,
        offlineRequirement: s.offlineRequirement,
      })),
      inputRefs: safeJsonParse<string[]>(row.input_refs_json, []),
      checkpointSupport: row.checkpoint_support ?? 'step',
      deadline: row.deadline ?? undefined,
      offlineRequirement: offlineReq,
      ...(pfCfg && typeof pfCfg === 'object' ? (pfCfg as Record<string, unknown>) : {}),
    };
    const runOpts = { taskId, offlineRequirement: offlineReq };
    try {
      const rawOut = typeof this.preflightRunner === 'function'
        ? await this.preflightRunner(spec, runOpts)
        : await this.preflightRunner.run(spec, runOpts);
      const report = rawOut?.report ?? rawOut;
      const permitTicket = rawOut?.permitTicket ?? rawOut?.ticket ?? report?.permitTicket;
      const overall = report?.overall ?? (report?.ok === false ? 'fail' : 'pass');
      if (overall === 'fail') {
        const error = {
          code: 'PIG_PREFLIGHT_FAILED',
          message: 'Offline preflight failed; task rejected before execution start',
          retryable: false,
          details: { preflightReport: report },
        };
        this.updateContextAndStatus(taskId, {
          status: 'rejected',
          phase: 'preflight_failed',
          error,
          contextMerge: { preflightReport: report },
          opKind: 'task.preflight.rejected',
          opPayload: { overall },
        });
        this.pushChunk(taskId, 'end', { taskId, status: 'rejected', error, preflightReport: report }, { status: 'rejected' });
        return { ...this.buildResult(taskId, 'rejected', { error }), preflightReport: report };
      }
      const permitRef = typeof permitTicket === 'string' ? permitTicket : permitTicket?.permitId;
      this.updateContextAndStatus(taskId, {
        permitTicketRef: permitRef ? String(permitRef) : undefined,
        contextMerge: { preflightReport: report, preflightPassed: true },
        opKind: 'task.preflight.passed',
        opPayload: { overall },
      });
      return null;
    } catch (err) {
      const pig = toPigException(err);
      const report = pig.details?.preflightReport ?? { overall: 'fail', error: pig.message, checks: [] };
      this.updateContextAndStatus(taskId, {
        status: 'rejected',
        phase: 'preflight_failed',
        error: { code: 'PIG_PREFLIGHT_FAILED', message: pig.message, retryable: false, details: { preflightReport: report } },
        contextMerge: { preflightReport: report },
        opKind: 'task.preflight.rejected',
      });
      return { ...this.buildResult(taskId, 'rejected'), preflightReport: report };
    }
  }

  private evaluateBranchSkip(
    steps: WorkflowStepSpec[],
    meta: Record<string, any>,
    stepIndex: number,
    stepResults: Record<number, any>,
    branchSkipped: Set<number>,
  ): { skip: boolean; reason?: string } {
    const step = steps[stepIndex];
    if (!step) return { skip: false };
    const edgeConds: Array<{ from: number; to: number; condition?: string }> = Array.isArray(meta?.edgeConditions) ? meta.edgeConditions : [];
    const deps = Array.isArray(step.dependsOn) ? (step.dependsOn as number[]) : [];

    for (const dep of deps) {
      if (branchSkipped.has(dep)) {
        return { skip: true, reason: `upstream_branch_skipped:${dep}` };
      }
      const parent = steps[dep];
      const out = stepResults[dep];
      if (!parent || parent.kind !== 'condition' || !out || typeof out !== 'object') continue;
      const truthy = typeof out.truthy === 'boolean' ? out.truthy : Boolean(out.conditionResult ?? out.branch);
      const branchLabel = out.branch !== undefined ? String(out.branch) : String(truthy);

      const edgeForDep = edgeConds.find((e) => e.from === dep && e.to === stepIndex && e.condition !== undefined);
      const stepSelector =
        edgeForDep?.condition ??
        step.branch ??
        step.whenBranch ??
        (step as any).conditionBranch ??
        (step.params as any)?.branch ??
        (step.params as any)?.whenBranch;

      if (stepSelector !== undefined) {
        const sel = String(stepSelector);
        let match: boolean;
        if (sel === 'true' || sel === 'false') match = truthy === (sel === 'true');
        else match = branchLabel === sel || String(out.value ?? '') === sel;
        if (!match) return { skip: true, reason: `condition_not_met:dep_${dep}` };
      }

      const branchesMap = (parent as any).branches ?? parent.params?.branches;
      if (branchesMap && typeof branchesMap === 'object' && !Array.isArray(branchesMap)) {
        const listedIn: string[] = [];
        const takenKey = out.branch !== undefined ? String(out.branch) : String(truthy);
        for (const [bKey, list] of Object.entries(branchesMap)) {
          if (Array.isArray(list) && list.some((v) => Number(v) === stepIndex || String(v) === String(step.stepId) || String(v) === String(stepIndex))) {
            listedIn.push(bKey);
          }
        }
        if (listedIn.length > 0 && !listedIn.includes(takenKey)) {
          return { skip: true, reason: `branches_map_not_selected:${takenKey}` };
        }
      }
    }
    return { skip: false };
  }

  private persistBranchSkippedStep(taskId: string, stepIndex: number, reason: string, fencingToken: number): void {
    const now = new Date().toISOString();
    this.db.tx(() => {
      this.db.raw
        .prepare(
          "UPDATE wf_steps SET status = 'skipped', output_json = ?, finished_at = ?, fencing_token = ? WHERE task_id = ? AND step_index = ? AND status NOT IN ('succeeded', 'failed')",
        )
        .run(safeJsonStringify({ skipped: true, branchSkipped: true, reason, skippedAt: now }), now, fencingToken, taskId, stepIndex);
      this.insertOp(taskId, 'step.skipped', { stepIndex, reason, fencingToken });
    });
    this.pushChunk(taskId, 'progress', { stepIndex, stepStatus: 'skipped', reason }, { status: 'running' });
  }

  private readonly inflightExecutions = new Map<string, Promise<WorkflowRunResult>>();

  async executeTask(taskId: string, opts?: ExecuteTaskOptions): Promise<WorkflowRunResult> {
    // Coalesce concurrent executeTask calls for the same task on this engine instance
    const existing = this.inflightExecutions.get(taskId);
    if (existing) return existing;
    const p = this.executeTaskInner(taskId, opts).finally(() => {
      if (this.inflightExecutions.get(taskId) === p) this.inflightExecutions.delete(taskId);
    });
    this.inflightExecutions.set(taskId, p);
    return p;
  }

  private async executeTaskInner(taskId: string, opts?: ExecuteTaskOptions): Promise<WorkflowRunResult> {
    let row = this.mustTaskRow(taskId);

    if (row.status === 'cancelled' || Number(row.cancel_requested) === 1) {
      if (row.status !== 'cancelled') {
        this.updateContextAndStatus(taskId, { status: 'cancelled', phase: 'cancelled' });
        this.pushChunk(taskId, 'end', { taskId, status: 'cancelled' }, { status: 'cancelled' });
      }
      return this.buildResult(taskId, 'cancelled');
    }
    if (row.status === 'succeeded') {
      return this.buildResult(taskId, 'succeeded');
    }
    if (row.status === 'rejected') {
      return this.buildResult(taskId, 'rejected');
    }

    const { steps, meta } = this.specForTask(taskId, String(row.dag_json));
    const topo = topoSortSteps(steps);
    const initialContext = this.getPersistedContext(taskId);
    const requiresLease =
      meta?.requiresLease === true ||
      Boolean((initialContext.dagMeta as any)?.requiresLease) ||
      steps.some((s) => !isPureLocalClass(s.sideEffectClass));

    // Offline preflight gate: run before lease claim / status running / any step side effect.
    const preflightResult = await this.runPreflightIfNeeded(taskId, row, steps, meta, opts);
    if (preflightResult) return preflightResult;

    if (this.closed) return this.buildResult(taskId, String(row.status));

    let fencingToken: number;
    let pureLocalClaimed = false;
    if (opts?.fencingToken !== undefined) {
      this.assertFencing(taskId, opts.fencingToken);
      fencingToken = opts.fencingToken;
    } else if (requiresLease) {
      // ADR-0009: side-effect tasks must hold a valid lease (from Lease Authority when injected, else local).
      const now = Date.now();
      const lease = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
      if (
        !this.leaseAuthority &&
        lease &&
        String(lease.holder_node_id) === this.nodeId &&
        Number(lease.expires_at) > now &&
        Number(lease.fencing_token) === Number(row.fencing_token) &&
        Number(row.lease_expires_at ?? 0) > now
      ) {
        fencingToken = Number(row.fencing_token);
      } else {
        fencingToken = await this.acquireExecutionLease(taskId);
      }
    } else {
      // Pure readonly / pure_local tasks do not acquire an external side-effect lease; still serialize local execution.
      fencingToken = Number(row.fencing_token);
      const claimed = this.claimLocalExecution(taskId, fencingToken);
      if (!claimed) {
        return this.waitForConcurrentExecution(taskId);
      }
      pureLocalClaimed = true;
    }

    // Per-run cancellation controller; linked to external signal.
    const runAc = new AbortController();
    this.controllers.set(taskId, runAc);
    const externalSignal = opts?.signal;
    const forwardAbort = () => runAc.abort();
    if (externalSignal) {
      if (externalSignal.aborted) runAc.abort();
      else externalSignal.addEventListener('abort', forwardAbort, { once: true });
    }
    if (requiresLease) this.startLeaseRenewal(taskId, fencingToken);

    try {
      const prevStatus = String(row.status);
      if (!pureLocalClaimed) {
        this.db.raw
          .prepare('UPDATE wf_tasks SET assigned_node_id = ?, updated_at = ? WHERE task_id = ?')
          .run(this.nodeId, new Date().toISOString(), taskId);
      }
      this.updateContextAndStatus(taskId, {
        status: 'running',
        phase: 'running',
        deferredReason: null,
        error: null,
        expectedFencingToken: fencingToken,
        opKind: prevStatus === 'queued' ? 'task.started' : 'task.resumed',
      });
      this.pushChunk(taskId, 'progress', { status: 'running', phase: 'running' }, { status: 'running' });

      const persistedInit = this.computePersistedState(taskId);
      const stepResults: Record<number, any> = { ...persistedInit.stepResults };
      const runInput = opts?.inputs !== undefined ? opts.inputs : this.getPersistedContext(taskId).input;
      const goal = String(row.goal ?? '');
      const runContext = this.getPersistedContext(taskId);
      const resumeParams = runContext.resumeParams ?? {};
      const authResume = runContext.authResume ?? {};
      const branchSkipped = new Set<number>();
      for (const r of this.db.raw.prepare("SELECT step_index, output_json FROM wf_steps WHERE task_id = ? AND status = 'skipped'").all(taskId) as any[]) {
        const o = safeJsonParse<Record<string, any>>(r.output_json, {});
        if (o?.branchSkipped) branchSkipped.add(Number(r.step_index));
      }
      let lastOutput: any = persistedInit.lastOutput;

      const maxConcurrency = Math.max(
        1,
        Math.floor(
          opts?.maxConcurrency ??
            (typeof meta?.maxConcurrency === 'number' ? meta.maxConcurrency : undefined) ??
            this.maxStepConcurrency,
        ),
      );
      const completed = new Set<number>();
      const remaining = [...topo];

      while (remaining.length > 0) {
        const freshTask = this.mustTaskRow(taskId);
        if (Number(freshTask.cancel_requested) === 1 || runAc.signal.aborted) {
          return this.finalizeCancelled(taskId, fencingToken, stepResults);
        }
        if (requiresLease) this.assertFencing(taskId, fencingToken);

        // Phase A: resolve any already-persisted succeeded/skipped steps or branch-skipped steps whose dependencies are complete.
        let progressedSync = true;
        while (progressedSync && remaining.length > 0) {
          progressedSync = false;
          for (let idx = 0; idx < remaining.length; ) {
            const stepIndex = remaining[idx]!;
            const step = steps[stepIndex];
            const deps = Array.isArray(step.dependsOn) ? (step.dependsOn as number[]) : [];
            if (!deps.every((d) => completed.has(d))) {
              idx++;
              continue;
            }
            const stepRow = this.db.raw
              .prepare('SELECT * FROM wf_steps WHERE task_id = ? AND step_index = ?')
              .get(taskId, stepIndex) as any;
            if (stepRow.status === 'succeeded') {
              const out = safeJsonParse(stepRow.output_json, undefined);
              stepResults[stepIndex] = out;
              lastOutput = out;
              completed.add(stepIndex);
              remaining.splice(idx, 1);
              progressedSync = true;
              continue;
            }
            if (stepRow.status === 'skipped') {
              completed.add(stepIndex);
              remaining.splice(idx, 1);
              progressedSync = true;
              continue;
            }
            const skipDecision = this.evaluateBranchSkip(steps, meta, stepIndex, stepResults, branchSkipped);
            if (skipDecision.skip) {
              this.persistBranchSkippedStep(taskId, stepIndex, skipDecision.reason ?? 'condition_not_met', fencingToken);
              branchSkipped.add(stepIndex);
              completed.add(stepIndex);
              remaining.splice(idx, 1);
              progressedSync = true;
              continue;
            }
            idx++;
          }
        }
        if (remaining.length === 0) break;

        // Collect all runnable steps in the current topological wave (all dependsOn satisfied).
        let waveMaxConcurrency = maxConcurrency;
        if (this.dynamicConcurrencyCapProvider) {
          try {
            const dynCap = this.dynamicConcurrencyCapProvider();
            if (typeof dynCap === 'number' && Number.isFinite(dynCap) && dynCap >= 1) {
              waveMaxConcurrency = Math.max(1, Math.min(maxConcurrency, Math.floor(dynCap)));
            }
          } catch { /* provider errors never break wave scheduling */ }
        }
        const readyWave: number[] = [];
        for (const stepIndex of remaining) {
          const step = steps[stepIndex];
          const deps = Array.isArray(step.dependsOn) ? (step.dependsOn as number[]) : [];
          if (deps.every((d) => completed.has(d))) {
            readyWave.push(stepIndex);
            if (readyWave.length >= waveMaxConcurrency) break;
          }
        }
        if (readyWave.length === 0) {
          throw new PigException('PIG_INTERNAL', `Workflow DAG deadlock: no ready steps among [${remaining.join(', ')}]`);
        }

        const firstStepIndex = readyWave[0]!;
        const firstStep = steps[firstStepIndex];
        if (this.isDeadlineExceeded(freshTask.deadline)) {
          if (String(freshTask.checkpoint_support ?? 'step') === 'none') {
            return this.persistFailure(
              taskId,
              firstStep,
              firstStepIndex,
              new PigException('PIG_TIMEOUT', `Task deadline ${freshTask.deadline} exceeded before step ${firstStepIndex}`, {
                retryable: false,
                details: { deadlineExceeded: true, deadline: String(freshTask.deadline) },
              }),
              fencingToken,
              stepResults,
            );
          }
          return await this.persistCheckpointPause(taskId, firstStep, firstStepIndex, 'deadline_exceeded', 'PIG_DEADLINE_EXCEEDED', fencingToken, {
            extraContext: { deadlineExceeded: true, deadline: String(freshTask.deadline ?? '') },
          });
        }

        // Execute ready wave: single step runs directly, multi-step independent wave executes concurrently via Promise.all.
        const waveSnapshotResults: Record<number, any> = { ...stepResults };
        const waveLastOutput = lastOutput;
        type WaveEntry =
          | { stepIndex: number; ok: true; outcome: Awaited<ReturnType<WorkflowEngine['runStepWithRetries']>> }
          | { stepIndex: number; ok: false; error: unknown };

        const runOne = async (stepIndex: number): Promise<WaveEntry> => {
          const step = steps[stepIndex];
          try {
            const outcome = await this.runStepWithRetries(taskId, step, stepIndex, {
              fencingToken,
              requiresLease,
              signal: runAc.signal,
              caller: opts?.caller,
              runInput,
              goal,
              stepResults: readyWave.length === 1 ? stepResults : { ...waveSnapshotResults },
              resumeParams,
              authResume,
              getLastOutput: () => (readyWave.length === 1 ? lastOutput : waveLastOutput),
              onStepOutput: (out) => {
                if (readyWave.length === 1) lastOutput = out;
              },
            });
            return { stepIndex, ok: true, outcome };
          } catch (error) {
            return { stepIndex, ok: false, error };
          }
        };

        const waveEntries: WaveEntry[] =
          readyWave.length === 1
            ? [await runOne(readyWave[0]!)]
            : await Promise.all(readyWave.map((stepIndex) => runOne(stepIndex)));

        // Record all succeeded sibling steps first (deterministic order) so their persisted outputs are never lost.
        const readySet = new Set<number>();
        for (const entry of waveEntries) {
          if (entry.ok && entry.outcome.outcome === 'succeeded') {
            stepResults[entry.stepIndex] = entry.outcome.output;
            lastOutput = entry.outcome.output;
            completed.add(entry.stepIndex);
            readySet.add(entry.stepIndex);
          }
        }
        if (readySet.size > 0) {
          for (let i = remaining.length - 1; i >= 0; i--) {
            if (readySet.has(remaining[i]!)) remaining.splice(i, 1);
          }
        }

        // Handle any exception or non-succeeded outcome in deterministic priority order:
        // thrown error (lease_lost / unexpected) -> cancelled -> uncertain -> paused_* -> failed.
        const thrownEntry = waveEntries.find((e): e is Extract<WaveEntry, { ok: false }> => !e.ok);
        if (thrownEntry) {
          const pig = toPigException(thrownEntry.error);
          if (pig.code === 'PIG_LEASE_LOST') {
            if (opts?.fencingToken !== undefined) throw pig;
            return await this.persistCheckpointPause(
              taskId,
              steps[thrownEntry.stepIndex],
              thrownEntry.stepIndex,
              'lease_lost',
              pig.code,
              fencingToken,
              { extraContext: { leaseLost: true }, skipFencingCheck: true },
            );
          }
          throw thrownEntry.error;
        }

        const nonSucceeded = waveEntries
          .filter((e): e is Extract<WaveEntry, { ok: true }> => e.ok && e.outcome.outcome !== 'succeeded');
        if (nonSucceeded.length > 0) {
          const rank = (k: string): number =>
            k === 'cancelled' ? 0
              : k === 'uncertain' ? 1
                : k === 'paused_input_required' ? 2
                  : k === 'paused_auth_required' ? 3
                    : k === 'paused_checkpoint' ? 4
                      : 5;
          nonSucceeded.sort((a, b) => rank(a.outcome.outcome) - rank(b.outcome.outcome) || a.stepIndex - b.stepIndex);
          const chosen = nonSucceeded[0]!;
          const step = steps[chosen.stepIndex];
          const outcome = chosen.outcome;
          if (outcome.outcome === 'cancelled') {
            return this.finalizeCancelled(taskId, fencingToken, stepResults);
          }
          if (outcome.outcome === 'paused_input_required') {
            return this.persistInputRequiredPause(taskId, step, chosen.stepIndex, outcome, fencingToken);
          }
          if (outcome.outcome === 'paused_auth_required') {
            return this.persistAuthRequiredPause(taskId, step, chosen.stepIndex, outcome, fencingToken);
          }
          if (outcome.outcome === 'uncertain') {
            return this.persistUncertainPause(taskId, step, chosen.stepIndex, outcome.error, fencingToken);
          }
          if (outcome.outcome === 'paused_checkpoint') {
            return await this.persistCheckpointPause(taskId, step, chosen.stepIndex, outcome.deferredReason, outcome.errorCode, fencingToken);
          }
          if (outcome.outcome === 'failed') {
            return this.persistFailure(taskId, step, chosen.stepIndex, outcome.error, fencingToken, stepResults);
          }
        }
      }

      const finalPersisted = this.computePersistedState(taskId);
      const lastOut = finalPersisted.lastOutput;
      const resultObj = {
        ...(isPlainObject(lastOut) ? lastOut : lastOut !== undefined ? { value: lastOut } : {}),
        outputs: finalPersisted.outputs,
        last: lastOut ?? null,
      };
      this.updateContextAndStatus(taskId, {
        status: 'succeeded',
        phase: 'done',
        result: resultObj,
        deferredReason: null,
        error: null,
        expectedFencingToken: fencingToken,
        contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
        contextMerge: {
          lastCompletedStepIndex: finalPersisted.lastCompletedStepIndex,
          completedStepIndices: finalPersisted.completedStepIndices,
          authResume: undefined,
        },
        opKind: 'task.succeeded',
      });
      this.releaseInputPins(taskId);
      this.pushChunk(taskId, 'end', { taskId, status: 'succeeded', result: resultObj }, { status: 'succeeded' });
      return this.buildResult(taskId, 'succeeded', { result: resultObj });
    } finally {
      externalSignal?.removeEventListener('abort', forwardAbort);
      if (this.controllers.get(taskId) === runAc) this.controllers.delete(taskId);
      this.stopLeaseRenewal(taskId);
    }
  }

  private finalizeCancelled(taskId: string, fencingToken: number, _stepResults: Record<number, any>): WorkflowRunResult {
    this.updateContextAndStatus(taskId, {
      status: 'cancelled',
      phase: 'cancelled',
      expectedFencingToken: fencingToken,
      opKind: 'task.cancelled',
    });
    const now = new Date().toISOString();
    this.db.tx(() => {
      this.db.raw
        .prepare("UPDATE wf_steps SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND status IN ('queued', 'pending', 'running')")
        .run(now, taskId);
    });
    this.pushChunk(taskId, 'end', { taskId, status: 'cancelled' }, { status: 'cancelled' });
    return this.buildResult(taskId, 'cancelled');
  }

  private persistInputRequiredPause(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    outcome: { interruptId: string; permissionRequest: Record<string, any> },
    fencingToken: number,
  ): WorkflowRunResult {
    const state = this.computePersistedState(taskId);
    this.updateContextAndStatus(taskId, {
      status: 'paused_input_required',
      phase: 'awaiting_approval',
      expectedFencingToken: fencingToken,
      contextDeleteKeys: ['resumeParams'],
      contextMerge: {
        interruptId: outcome.interruptId,
        lastCompletedStepIndex: state.lastCompletedStepIndex,
        completedStepIndices: state.completedStepIndices,
        pendingInterrupt: {
          interruptId: outcome.interruptId,
          stepIndex,
          stepId: step.stepId,
          reason: 'need_permission',
          permissionRequest: outcome.permissionRequest,
          createdAt: new Date().toISOString(),
        },
      },
      opPayload: { interruptId: outcome.interruptId, stepIndex },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare("UPDATE wf_steps SET status = 'queued' WHERE task_id = ? AND step_index = ?")
        .run(taskId, stepIndex);
    });
    const payload = {
      interruptId: outcome.interruptId,
      reason: 'need_permission',
      permissionRequest: outcome.permissionRequest,
      stepIndex,
      status: 'paused_input_required',
    };
    this.pushChunk(taskId, 'interrupt', payload, { status: 'paused_input_required' });
    this.emitEvent('ai.pig.task.interrupt', taskId, payload);
    return this.buildResult(taskId, 'paused_input_required', { interruptId: outcome.interruptId });
  }

  private async writeCheckpointObject(taskId: string, stepIndex: number, reason: string): Promise<string> {
    const fallback = `ckpt:${taskId}:${stepIndex}:${Date.now()}`;
    if (!this.dataCore) return fallback;
    const state = this.computePersistedState(taskId);
    const payload = {
      taskId,
      attemptId: String(this.mustTaskRow(taskId).attempt_id),
      stepIndex,
      reason,
      lastCompletedStepIndex: state.lastCompletedStepIndex,
      completedStepIndices: state.completedStepIndices,
      stepResults: state.stepResults,
      savedAt: new Date().toISOString(),
    };
    const json = safeJsonStringify(payload);
    try {
      if (typeof this.dataCore.createObject === 'function') {
        const meta = await this.dataCore.createObject(
          {
            namespace: 'workflow_checkpoints',
            logicalPath: `/checkpoints/${taskId}/${stepIndex}-${Date.now()}.json`,
            kind: 'checkpoint',
            data: Buffer.from(json, 'utf8'),
            mimeType: 'application/json',
            tags: ['workflow-checkpoint'],
            attrs: { taskId, stepIndex: Number(stepIndex) },
          },
          { type: 'core', id: this.nodeId },
        );
        const m = meta?.meta ?? meta;
        let ref: string | null = null;
        if (typeof m?.ref === 'string' && m.ref.startsWith('pig://')) ref = m.ref;
        else if (typeof m?.objectRef === 'string' && m.objectRef.startsWith('pig://')) ref = m.objectRef;
        else if (m?.namespace && m?.objectId) {
          ref = `pig://${m.namespace}/${m.objectId}${m.headVersionId ? `@${m.headVersionId}` : ''}`;
        }
        if (ref) {
          if (typeof this.dataCore.pin === 'function') {
            try {
              await this.dataCore.pin(ref, { holderTaskId: taskId, nodeId: this.nodeId });
            } catch {
              // pin best-effort
            }
          }
          return ref;
        }
      }
      if (typeof this.dataCore.putBlob === 'function') {
        const b = await this.dataCore.putBlob(Buffer.from(json, 'utf8'), { mimeType: 'application/json', namespace: 'workflow_checkpoints' });
        const cid = typeof b === 'string' ? b : b?.cid ?? b?.versionId;
        if (cid) return `ckpt:${taskId}:${stepIndex}:${cid}`;
      }
    } catch {
      // DataCore checkpoint persistence must not lose task state on transient errors; fall back to local ref.
    }
    return fallback;
  }

  private persistAuthRequiredPause(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    outcome: { interruptId: string; permissionRequest: Record<string, any>; authCode?: string },
    fencingToken: number,
  ): WorkflowRunResult {
    const state = this.computePersistedState(taskId);
    const authCode = outcome.authCode ?? String(outcome.permissionRequest?.code ?? 'AUTH_REQUIRED');
    this.updateContextAndStatus(taskId, {
      status: 'paused_auth_required',
      phase: 'awaiting_auth',
      deferredReason: 'auth_required',
      expectedFencingToken: fencingToken,
      contextDeleteKeys: ['resumeParams'],
      contextMerge: {
        interruptId: outcome.interruptId,
        lastCompletedStepIndex: state.lastCompletedStepIndex,
        completedStepIndices: state.completedStepIndices,
        pendingInterrupt: {
          interruptId: outcome.interruptId,
          stepIndex,
          stepId: step.stepId,
          reason: 'need_auth',
          code: authCode,
          permissionRequest: outcome.permissionRequest,
          createdAt: new Date().toISOString(),
        },
      },
      opKind: 'task.paused.auth_required',
      opPayload: { interruptId: outcome.interruptId, stepIndex, code: authCode },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare("UPDATE wf_steps SET status = 'queued', error_json = ? WHERE task_id = ? AND step_index = ?")
        .run(safeJsonStringify({ code: authCode, authRequired: true, message: outcome.permissionRequest?.message ?? authCode }), taskId, stepIndex);
    });
    const payload = {
      interruptId: outcome.interruptId,
      reason: 'need_auth',
      code: authCode,
      permissionRequest: outcome.permissionRequest,
      stepIndex,
      status: 'paused_auth_required',
    };
    this.pushChunk(taskId, 'interrupt', payload, { status: 'paused_auth_required' });
    this.emitEvent('ai.pig.task.interrupt', taskId, payload);
    return this.buildResult(taskId, 'paused_auth_required', { interruptId: outcome.interruptId });
  }

  private persistUncertainPause(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    pig: PigException,
    fencingToken: number,
  ): WorkflowRunResult {
    const state = this.computePersistedState(taskId);
    const pigError = { ...pig.toPigError(), ...(pig.details ? { details: pig.details } : {}), uncertain: true };
    const now = new Date().toISOString();
    this.updateContextAndStatus(taskId, {
      status: 'paused_input_required',
      phase: 'awaiting_reconcile',
      deferredReason: 'uncertain_side_effect',
      error: pigError,
      expectedFencingToken: fencingToken,
      contextMerge: {
        lastCompletedStepIndex: state.lastCompletedStepIndex,
        completedStepIndices: state.completedStepIndices,
        uncertainStep: { stepIndex, stepId: step.stepId, error: pigError, at: now },
      },
      opKind: 'step.uncertain',
      opPayload: { stepIndex, stepId: step.stepId, errorCode: pig.code },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare("UPDATE wf_steps SET status = 'uncertain', error_json = ?, finished_at = ?, fencing_token = ? WHERE task_id = ? AND step_index = ?")
        .run(safeJsonStringify(pigError), now, fencingToken, taskId, stepIndex);
    });
    const interruptId = newId('int');
    this.updateContextAndStatus(taskId, {
      contextMerge: {
        interruptId,
        pendingInterrupt: {
          interruptId,
          stepIndex,
          stepId: step.stepId,
          reason: 'uncertain_side_effect',
          permissionRequest: {
            reason: 'uncertain_side_effect',
            summary: `外部副作用步骤 ${step.stepId} 超时/回执丢失，需核对实际结果后再决定成功或重试（绝不盲重发）`,
            stepIndex,
            stepId: step.stepId,
            options: ['mark_succeeded', 'retry', 'deny'],
          },
        },
      },
    });
    this.pushChunk(taskId, 'interrupt', { interruptId, reason: 'uncertain_side_effect', stepIndex, status: 'paused_input_required' }, { status: 'paused_input_required' });
    this.emitEvent('ai.pig.task.uncertain', taskId, { taskId, interruptId, stepIndex, stepId: step.stepId });
    return this.buildResult(taskId, 'paused_input_required', {
      interruptId,
      deferredReason: 'uncertain_side_effect',
      uncertainStep: { stepIndex, stepId: step.stepId },
      error: pigError,
    });
  }

  async reconcileUncertainStep(
    taskId: string,
    stepIndex: number,
    resolution:
      | string
      | { decision?: string; action?: string; status?: string; output?: any; userDecision?: string; resume?: boolean; caller?: any },
  ): Promise<Record<string, any>> {
    const row = this.mustTaskRow(taskId);
    const idx = Number(stepIndex);
    const stepRow = this.db.raw.prepare('SELECT * FROM wf_steps WHERE task_id = ? AND step_index = ?').get(taskId, idx) as any;
    if (!stepRow) throw new PigException('PIG_NOT_FOUND', `Step ${idx} not found for task ${taskId}`);

    const optsObj = typeof resolution === 'object' && resolution !== null ? resolution : {};
    const rawDecision = String(
      typeof resolution === 'string' ? resolution : (optsObj.decision ?? optsObj.action ?? optsObj.status ?? optsObj.userDecision ?? ''),
    ).toLowerCase();
    let action: 'succeeded' | 'retry' | 'failed';
    if (['succeeded', 'mark_succeeded', 'confirm_succeeded', 'confirmed', 'ok', 'done'].includes(rawDecision)) action = 'succeeded';
    else if (['retry', 'rerun', 'reexecute', 'resend'].includes(rawDecision)) action = 'retry';
    else if (['failed', 'deny', 'abort', 'cancel'].includes(rawDecision)) action = 'failed';
    else throw new PigException('PIG_INVALID_ARGUMENT', `Unknown uncertain resolution: ${rawDecision}`);

    const now = new Date().toISOString();
    const context = this.getPersistedContext(taskId);
    const clearUncertain = context.uncertainStep && Number(context.uncertainStep.stepIndex) === idx;
    const contextDeleteKeys = clearUncertain ? ['uncertainStep', 'interruptId', 'pendingInterrupt'] : [];

    if (action === 'succeeded') {
      const output = optsObj.output !== undefined ? optsObj.output : { reconciled: true, previousOutput: safeJsonParse(stepRow.output_json, undefined) };
      this.db.tx(() => {
        this.db.raw
          .prepare("UPDATE wf_steps SET status = 'succeeded', output_json = ?, error_json = NULL, finished_at = ? WHERE task_id = ? AND step_index = ?")
          .run(safeJsonStringify(output), now, taskId, idx);
        this.insertOp(taskId, 'step.uncertain.resolved', { stepIndex: idx, resolution: 'succeeded' });
      });
      this.updateContextAndStatus(taskId, { contextDeleteKeys, deferredReason: clearUncertain ? null : undefined, contextMerge: {} });
    } else if (action === 'retry') {
      this.db.tx(() => {
        this.db.raw
          .prepare("UPDATE wf_steps SET status = 'queued', error_json = NULL WHERE task_id = ? AND step_index = ?")
          .run(taskId, idx);
        this.insertOp(taskId, 'step.uncertain.resolved', { stepIndex: idx, resolution: 'retry' });
      });
      this.updateContextAndStatus(taskId, { contextDeleteKeys, deferredReason: clearUncertain ? null : undefined });
    } else {
      this.db.tx(() => {
        this.db.raw
          .prepare("UPDATE wf_steps SET status = 'failed', error_json = COALESCE(error_json, ?), finished_at = ? WHERE task_id = ? AND step_index = ?")
          .run(safeJsonStringify({ code: 'PIG_UNCERTAIN_RESOLVED_FAILED', message: 'Uncertain side effect marked failed by operator', retryable: false }), now, taskId, idx);
        this.insertOp(taskId, 'step.uncertain.resolved', { stepIndex: idx, resolution: 'failed' });
      });
      if (String(row.status).startsWith('paused')) {
        this.updateContextAndStatus(taskId, {
          status: 'failed',
          phase: 'failed',
          deferredReason: null,
          error: { code: 'PIG_UNCERTAIN_RESOLVED_FAILED', message: 'Uncertain side effect confirmed not applied / failed', retryable: false },
          contextDeleteKeys,
        });
      }
    }

    const shouldResume =
      action !== 'failed' &&
      (optsObj.resume !== undefined ? optsObj.resume !== false : String(this.mustTaskRow(taskId).status).startsWith('paused'));
    let runResult: WorkflowRunResult | undefined;
    if (shouldResume) {
      runResult = await this.executeTask(taskId, optsObj.caller !== undefined ? { caller: optsObj.caller } : undefined);
    }
    return {
      taskId,
      stepIndex: idx,
      resolution: action,
      resumed: Boolean(runResult),
      status: String(this.mustTaskRow(taskId).status),
      runResult,
      task: this.getTask(taskId),
    };
  }

  private persistCheckpointPause(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    deferredReason: string,
    errorCode: string,
    fencingToken: number,
    opts?: { extraContext?: Record<string, any>; skipFencingCheck?: boolean },
  ): Promise<WorkflowRunResult> {
    return this.persistCheckpointPauseAsync(taskId, step, stepIndex, deferredReason, errorCode, fencingToken, opts);
  }

  private async persistCheckpointPauseAsync(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    deferredReason: string,
    errorCode: string,
    fencingToken: number,
    opts?: { extraContext?: Record<string, any>; skipFencingCheck?: boolean },
  ): Promise<WorkflowRunResult> {
    const state = this.computePersistedState(taskId);
    const checkpointRef = await this.writeCheckpointObject(taskId, stepIndex, `pause:${deferredReason}`);
    const phase =
      deferredReason === 'energy_constraint'
        ? 'waiting_energy'
        : deferredReason === 'waiting_partition'
          ? 'waiting_partition'
        : deferredReason === 'lease_lost'
          ? 'waiting_lease'
          : deferredReason === 'deadline_exceeded'
            ? 'deadline_exceeded'
            : 'waiting_model';
    this.updateContextAndStatus(taskId, {
      status: 'paused_checkpoint',
      phase,
      deferredReason,
      checkpointRef,
      expectedFencingToken: opts?.skipFencingCheck ? undefined : fencingToken,
      contextMerge: {
        lastCompletedStepIndex: state.lastCompletedStepIndex,
        completedStepIndices: state.completedStepIndices,
        ...(opts?.extraContext ?? {}),
      },
      opKind: 'checkpoint.saved',
      opPayload: { deferredReason, stepIndex, checkpointRef },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare(
          "UPDATE wf_steps SET status = 'queued', error_json = ? WHERE task_id = ? AND step_index = ?",
        )
        .run(safeJsonStringify({ code: errorCode, deferred: true, deferredReason }), taskId, stepIndex);
    });
    this.pushChunk(
      taskId,
      'checkpoint_notice',
      { status: 'paused_checkpoint', deferredReason, checkpointRef, stepIndex },
      { status: 'paused_checkpoint' },
    );
    return this.buildResult(taskId, 'paused_checkpoint', { deferredReason });
  }

  private persistFailure(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    pig: PigException,
    fencingToken: number,
    stepResults: Record<number, any>,
  ): WorkflowRunResult {
    const pigError = { ...pig.toPigError(), ...(pig.details ? { details: pig.details } : {}) };
    const now = new Date().toISOString();
    this.updateContextAndStatus(taskId, {
      status: 'failed',
      phase: 'failed',
      error: pigError,
      expectedFencingToken: fencingToken,
      opKind: 'step.failed',
      opPayload: { stepIndex, stepId: step.stepId, errorCode: pig.code },
    });
    this.db.tx(() => {
      this.db.raw
        .prepare(
          "UPDATE wf_steps SET status = 'failed', error_json = ?, finished_at = ?, fencing_token = ? WHERE task_id = ? AND step_index = ?",
        )
        .run(safeJsonStringify(pigError), now, fencingToken, taskId, stepIndex);
    });
    this.pushChunk(taskId, 'error', { code: pig.code, message: pig.message, stepIndex, stepId: step.stepId }, { status: 'failed' });
    this.pushChunk(taskId, 'end', { taskId, status: 'failed', error: pigError }, { status: 'failed' });
    void stepResults;
    return this.buildResult(taskId, 'failed', { error: pigError });
  }

  private findApprovedInterruptForStep(
    context: Record<string, any>,
    stepIndex: number,
  ): { interruptId: string; record: Record<string, any> } | undefined {
    const approved = context.approvedInterrupts;
    if (!approved || typeof approved !== 'object') return undefined;
    for (const [interruptId, recRaw] of Object.entries(approved)) {
      const rec = recRaw as Record<string, any>;
      if (rec && Number(rec.stepIndex) === stepIndex && typeof rec.decision === 'string' && rec.decision.startsWith('approve')) {
        return { interruptId, record: rec };
      }
    }
    return undefined;
  }

  private computeStepInput(step: WorkflowStepSpec, scope: InterpolationScope, runInput: any): Promise<any> | any {
    if (typeof step.input === 'function') {
      return (step.input as (ctx: any) => any)({
        outputs: scope.outputs,
        input: scope.input,
        stepResults: scope.stepResults,
        params: scope.params ?? {},
      });
    }
    if (step.input !== undefined) {
      return interpolateInput(step.input, scope);
    }
    return runInput;
  }

  private buildLlmRequest(step: WorkflowStepSpec, input: any, runInput: any): Record<string, any> {
    const { transform: _t, ...params } = (step.params ?? {}) as Record<string, unknown>;
    let body: Record<string, any>;
    if (typeof input === 'string') {
      body = { messages: [{ role: 'user', content: input }] };
    } else if (isPlainObject(input) && Array.isArray(input.messages)) {
      body = { ...input };
    } else if (isPlainObject(input) && typeof input.prompt === 'string') {
      body = { ...input, messages: [{ role: 'user', content: input.prompt }] };
    } else if (input !== undefined && input !== null) {
      body = { messages: [{ role: 'user', content: typeof input === 'string' ? input : JSON.stringify(input) }], input };
    } else {
      body = { messages: [{ role: 'user', content: String(runInput ?? '') }] };
    }
    return { ...params, ...body };
  }

  private normalizeLlmOutput(raw: any): { output: any; text?: string } {
    if (typeof raw === 'string') {
      return { output: { content: raw, text: raw }, text: raw };
    }
    if (raw && typeof raw === 'object') {
      const textCandidate =
        (typeof (raw as any).content === 'string' && (raw as any).content) ||
        (typeof (raw as any).text === 'string' && (raw as any).text) ||
        undefined;
      const out = { ...(raw as Record<string, any>) };
      if (textCandidate !== undefined) {
        if (out.content === undefined) out.content = textCandidate;
        if (out.text === undefined) out.text = textCandidate;
      }
      return { output: out, text: textCandidate };
    }
    return { output: raw };
  }

  private async storeOutputBlob(taskId: string, stepIndex: number, output: any): Promise<string | null> {
    if (!this.dataCore || typeof this.dataCore.putBlob !== 'function') return null;
    const json = safeJsonStringify(output);
    if (json.length < 4096) return null;
    try {
      const res = await this.dataCore.putBlob(Buffer.from(json, 'utf8'), {
        contentType: 'application/json',
        namespace: 'workflow',
        taskId,
        stepIndex,
      });
      if (typeof res === 'string') return res;
      if (res && typeof res === 'object') {
        const r = res as Record<string, any>;
        if (typeof r.ref === 'string') return r.ref;
        if (typeof r.objectRef === 'string') return r.objectRef;
        if (typeof r.cid === 'string') return r.cid;
      }
      return null;
    } catch {
      return null;
    }
  }

  private async runStepWithRetries(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    ctx: {
      fencingToken: number;
      requiresLease?: boolean;
      signal: AbortSignal;
      caller?: any;
      runInput: any;
      goal: string;
      stepResults: Record<number, any>;
      resumeParams: Record<string, any>;
      authResume?: Record<string, any>;
      getLastOutput: () => any;
      onStepOutput: (out: any) => void;
    },
  ): Promise<
    | { outcome: 'succeeded'; output: any }
    | { outcome: 'paused_input_required'; interruptId: string; permissionRequest: Record<string, any> }
    | { outcome: 'paused_auth_required'; interruptId: string; permissionRequest: Record<string, any>; authCode?: string }
    | { outcome: 'paused_checkpoint'; deferredReason: string; errorCode: string }
    | { outcome: 'uncertain'; error: PigException }
    | { outcome: 'failed'; error: PigException }
    | { outcome: 'cancelled' }
  > {
    const maxAttempts = Math.max(1, Number(step.retry?.maxAttempts ?? this.defaultMaxStepAttempts));
    const baseBackoffMs = Math.max(1, Number(step.retry?.backoffMs ?? 50));
    const isLlm = step.kind === 'llm' || Boolean(step.requiresModel);

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      if (ctx.signal.aborted) return { outcome: 'cancelled' };
      if (ctx.requiresLease !== false) this.assertFencing(taskId, ctx.fencingToken);

      // Record attempt start and resolved input.
      const context = this.getPersistedContext(taskId);
      const approvedEntry = this.findApprovedInterruptForStep(context, stepIndex);
      const baseScope: InterpolationScope = {
        outputs: {
          ...ctx.stepResults,
        },
        input: ctx.runInput,
        stepResults: ctx.stepResults,
        params: {
          ...(step.params ?? {}),
          ...(ctx.resumeParams ?? {}),
          ...(ctx.authResume?.credential !== undefined ? { credential: ctx.authResume.credential } : {}),
          ...(ctx.authResume?.credentialRef !== undefined ? { credentialRef: ctx.authResume.credentialRef } : {}),
        },
        last: ctx.getLastOutput(),
        prev: ctx.getLastOutput(),
        goal: ctx.goal,
        stepOutputsByIndex: ctx.stepResults,
      };
      // Build outputs keyed by stepId and index for ergonomic access.
      const { steps } = this.specForTask(taskId, String(this.mustTaskRow(taskId).dag_json));
      const outByKey: Record<string, any> = {};
      for (let i = 0; i < steps.length; i++) {
        if (ctx.stepResults[i] !== undefined) {
          outByKey[steps[i].stepId] = ctx.stepResults[i];
          outByKey[String(i)] = ctx.stepResults[i];
        }
      }
      baseScope.outputs = outByKey;

      let input: any;
      try {
        input = await this.computeStepInput(step, baseScope, ctx.runInput);
      } catch (err) {
        const pig = toPigException(err);
        if (attempt < maxAttempts && pig.retryable) {
          await sleep(this.backoffDelay(baseBackoffMs, attempt, pig.retryAfterMs), ctx.signal);
          continue;
        }
        return { outcome: 'failed', error: pig };
      }

      const now = new Date().toISOString();
      this.db.tx(() => {
        const taskRow = this.mustTaskRow(taskId);
        if (Number(taskRow.fencing_token) !== ctx.fencingToken) {
          throw new PigException('PIG_LEASE_LOST', `Fencing lost before executing step ${stepIndex}`);
        }
        this.db.raw
          .prepare(
              `UPDATE wf_steps SET status = 'running', input_json = ?, started_at = ?, attempt_count = COALESCE(attempt_count, 0) + 1,
              fencing_token = ?, idempotency_key = ? WHERE task_id = ? AND step_index = ?`,
          )
          .run(safeJsonStringify(input), now, ctx.fencingToken, stepIdempotencyKey(taskId, stepIndex), taskId, stepIndex);
        this.db.raw
          .prepare('UPDATE wf_tasks SET phase = ?, updated_at = ? WHERE task_id = ?')
          .run(`step_${stepIndex}`, now, taskId);
      });

      try {
        const stepOut = await this.executeSingleAttempt(
          taskId,
          step,
          stepIndex,
          input,
          { ...ctx, outputsMap: outByKey },
          approvedEntry,
        );
        if (stepOut.kind === 'paused_input_required') {
          return {
            outcome: 'paused_input_required',
            interruptId: stepOut.interruptId,
            permissionRequest: stepOut.permissionRequest,
          };
        }
        if (stepOut.kind === 'paused_auth_required') {
          return {
            outcome: 'paused_auth_required',
            interruptId: stepOut.interruptId,
            permissionRequest: stepOut.permissionRequest,
            authCode: stepOut.authCode,
          };
        }
        if (stepOut.kind === 'paused_checkpoint') {
          return {
            outcome: 'paused_checkpoint',
            deferredReason: stepOut.deferredReason,
            errorCode: stepOut.errorCode,
          };
        }

        const nextStepStatus = stepOut.kind === 'skipped' ? 'skipped' : 'succeeded';
        const output = stepOut.output;
        const outputRef = await this.storeOutputBlob(taskId, stepIndex, output);
        const finished = new Date().toISOString();
        const nextContext = this.getPersistedContext(taskId);
        const nextApproved = { ...(nextContext.approvedInterrupts ?? {}) };
        if (approvedEntry) delete nextApproved[approvedEntry.interruptId];
        const completedSet = new Set<number>(Array.isArray(nextContext.completedStepIndices) ? nextContext.completedStepIndices : []);
        completedSet.add(stepIndex);
        const nextLastCompleted = Math.max(Number(nextContext.lastCompletedStepIndex ?? -1), stepIndex);
        const checkpointRef = await this.writeCheckpointObject(taskId, stepIndex, 'step_completed');

        this.db.tx(() => {
          const taskRow = this.mustTaskRow(taskId);
          if (Number(taskRow.fencing_token) !== ctx.fencingToken) {
            throw new PigException('PIG_LEASE_LOST', `Fencing lost while committing step ${stepIndex} success`);
          }
          this.db.raw
            .prepare(
              `UPDATE wf_steps SET status = ?, output_json = ?, output_ref = COALESCE(?, output_ref), error_json = NULL,
                finished_at = ?, fencing_token = ? WHERE task_id = ? AND step_index = ?`,
            )
            .run(nextStepStatus, safeJsonStringify(output), outputRef, finished, ctx.fencingToken, taskId, stepIndex);
          this.insertOp(taskId, 'step.succeeded', {
            stepIndex,
            stepId: step.stepId,
            fencingToken: ctx.fencingToken,
            status: nextStepStatus,
            output,
          });
        });

        this.updateContextAndStatus(taskId, {
          checkpointRef,
          phase: `step_${stepIndex}_done`,
          expectedFencingToken: ctx.fencingToken,
          contextDeleteKeys: ['authResume'],
          contextMerge: {
            approvedInterrupts: nextApproved,
            completedStepIndices: [...completedSet].sort((a, b) => a - b),
            lastCompletedStepIndex: nextLastCompleted,
          },
          opKind: 'checkpoint.saved',
          opPayload: { stepIndex, checkpointRef },
        });
        this.pushChunk(
          taskId,
          'progress',
          { stepIndex, stepId: step.stepId, stepStatus: 'succeeded', outputPreview: previewOf(output) },
          { status: 'running' },
        );
        ctx.onStepOutput(output);
        return { outcome: 'succeeded', output };
      } catch (err) {
        if (ctx.signal.aborted) {
          return { outcome: 'cancelled' };
        }
        const rawCode = getRawCode(err);
        if (rawCode === 'PIG_LEASE_LOST') {
          throw toPigException(err);
        }
        const pig = toPigException(err);
        if (pig.code === 'PIG_LEASE_LOST') throw pig;
        if (pig.code === 'PIG_CANCELLED') return { outcome: 'cancelled' };
        const authFail = detectAuthError(err);
        if (authFail) {
          return {
            outcome: 'paused_auth_required',
            authCode: authFail.code,
            interruptId: newId('int'),
            permissionRequest: {
              code: authFail.code,
              capabilityId: step.capabilityId ?? null,
              stepIndex,
              stepId: step.stepId,
              target: step.capabilityId ?? step.title ?? step.stepId,
              reason: authFail.code === 'AUTH_EXPIRED' ? 'auth_expired' : 'auth_required',
              message: (err as any)?.message ?? authFail.code,
              details: authFail.details,
              options: ['reauthorize', 'deny'],
            },
          };
        }
        if (pig.code === 'PIG_ENERGY_CONSTRAINT') {
          return { outcome: 'paused_checkpoint', deferredReason: 'energy_constraint', errorCode: pig.code };
        }
        if (pig.code === 'PIG_CAPABILITY_UNAVAILABLE' && this.isStepBlockedByPartition(step, input) && isPureLocalClass(step.sideEffectClass)) {
          return { outcome: 'paused_checkpoint', deferredReason: 'waiting_partition', errorCode: pig.code };
        }
        if (pig.code === 'PIG_CAPABILITY_UNAVAILABLE' && isLlm) {
          return {
            outcome: 'paused_checkpoint',
            deferredReason: 'no_available_model_provider',
            errorCode: pig.code,
          };
        }

        const sideClass = String(step.sideEffectClass ?? 'readonly');
        const pure = isPureLocalClass(sideClass);
        if (!pure) {
          // External side effects never auto-blind-retry on timeout / lost receipt / transient network errors.
          if (isUncertainReceiptError(err, pig) || (pig.retryable && sideClass !== 'local_write')) {
            return { outcome: 'uncertain', error: pig };
          }
          return { outcome: 'failed', error: pig };
        }

        if (attempt < maxAttempts && isTransientError(err, pig)) {
          this.db.tx(() => {
            const taskRow = this.mustTaskRow(taskId);
            if (Number(taskRow.fencing_token) !== ctx.fencingToken) {
              throw new PigException('PIG_LEASE_LOST', `Fencing lost during retry scheduling of step ${stepIndex}`);
            }
            this.db.raw
              .prepare("UPDATE wf_steps SET status = 'queued' WHERE task_id = ? AND step_index = ?")
              .run(taskId, stepIndex);
            this.db.raw
              .prepare('UPDATE wf_tasks SET phase = ?, updated_at = ? WHERE task_id = ?')
            .run('retrying', new Date().toISOString(), taskId);
          });
          const retryAfter = pig.retryAfterMs ?? (pig.details?.retryAfterMs !== undefined ? Number(pig.details.retryAfterMs) : undefined);
          await sleep(this.backoffDelay(baseBackoffMs, attempt, retryAfter), ctx.signal);
          continue;
        }
        return { outcome: 'failed', error: pig };
      }
    }
    return {
      outcome: 'failed',
      error: new PigException('PIG_INTERNAL', `Step ${step.stepId} exhausted attempts`),
    };
  }

  private backoffDelay(baseBackoffMs: number, attempt: number, retryAfterMs?: number): number {
    const exp = baseBackoffMs * Math.pow(2, Math.max(0, attempt - 1));
    const jitter = Math.floor(Math.random() * Math.max(1, baseBackoffMs * 0.25));
    const computed = exp + jitter;
    if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
      return Math.min(Math.max(computed, retryAfterMs), this.maxRetryAfterMs);
    }
    return Math.min(computed, 10_000);
  }

  private async executeSingleAttempt(
    taskId: string,
    step: WorkflowStepSpec,
    stepIndex: number,
    input: any,
    ctx: {
      fencingToken: number;
      requiresLease?: boolean;
      signal: AbortSignal;
      caller?: any;
      runInput: any;
      goal: string;
      stepResults: Record<number, any>;
      resumeParams: Record<string, any>;
      authResume?: Record<string, any>;
      getLastOutput: () => any;
      outputsMap?: Record<string, any>;
    },
    approvedEntry?: { interruptId: string; record: Record<string, any> },
  ): Promise<
    | { kind: 'output'; output: any }
    | { kind: 'skipped'; output: any }
    | { kind: 'paused_input_required'; interruptId: string; permissionRequest: Record<string, any> }
    | { kind: 'paused_auth_required'; interruptId: string; permissionRequest: Record<string, any>; authCode?: string }
    | { kind: 'paused_checkpoint'; deferredReason: string; errorCode: string }
  > {
    const row = this.mustTaskRow(taskId);
    const kind = step.kind ?? 'capability';
    const stepTimeoutMs = step.timeoutMs ?? (this.defaultStepTimeoutMs > 0 ? this.defaultStepTimeoutMs : undefined);

    if (this.isStepBlockedByPartition(step, input)) {
      return { kind: 'paused_checkpoint', deferredReason: 'waiting_partition', errorCode: 'PIG_CAPABILITY_UNAVAILABLE' };
    }

    if (kind === 'approval') {
      if (approvedEntry) {
        return {
          kind: 'output',
          output: {
            interruptId: approvedEntry.interruptId,
            approved: true,
            decision: approvedEntry.record.decision,
            permitTicket: approvedEntry.record.permitTicket ?? null,
            approvedAt: approvedEntry.record.approvedAt,
          },
        };
      }
      const interruptId = newId('int');
      return {
        kind: 'paused_input_required',
        interruptId,
        permissionRequest: {
          stepIndex,
          stepId: step.stepId,
          title: step.title ?? step.stepId,
          capabilityId: step.capabilityId ?? null,
          target: step.capabilityId ?? step.title ?? step.stepId,
          input,
          reason: 'approval_step',
          riskReason: String(step.params?.reason ?? 'workflow_approval_node'),
          options: ['approve_once', 'deny'],
        },
      };
    }

    if (kind === 'llm' || step.requiresModel) {
      const req = this.buildLlmRequest(step, input, ctx.runInput);
      try {
        let raw: any;
        if (this.provider && typeof this.provider.complete === 'function') {
          raw = await withTimeout(
            (innerSignal) => this.provider.complete({ ...req, signal: innerSignal }),
            stepTimeoutMs,
            ctx.signal,
          );
        } else {
          raw = await withTimeout(
            (innerSignal) => this.gateway.invoke('ai.pig.llm.complete', req, {
              signal: innerSignal,
              caller: ctx.caller,
              permitTicket: approvedEntry?.record.permitTicket,
              ...(ctx.authResume?.credential !== undefined ? { credential: ctx.authResume.credential } : {}),
            }),
            stepTimeoutMs,
            ctx.signal,
          );
        }
        const { output, text } = this.normalizeLlmOutput(raw);
        if (text) {
          this.pushChunk(taskId, 'text_delta', { text, delta: text, stepIndex, stepId: step.stepId }, { status: 'running' });
        }
        return { kind: 'output', output };
      } catch (err) {
        const authErr = detectAuthError(err);
        if (authErr) {
          return {
            kind: 'paused_auth_required',
            interruptId: newId('int'),
            authCode: authErr.code,
            permissionRequest: {
              code: authErr.code,
              capabilityId: step.capabilityId ?? 'ai.pig.llm.complete',
              stepIndex,
              stepId: step.stepId,
              reason: 'model_auth_required',
              message: (err as any)?.message ?? authErr.code,
            },
          };
        }
        const code = getRawCode(err) ?? toPigException(err).code;
        if (code === 'PIG_CAPABILITY_UNAVAILABLE') {
          if (step.optionalOfflineSkip) {
            return { kind: 'skipped', output: { skipped: true, warning: 'no_available_model_provider' } };
          }
          return {
            kind: 'paused_checkpoint',
            deferredReason: 'no_available_model_provider',
            errorCode: 'PIG_CAPABILITY_UNAVAILABLE',
          };
        }
        throw err;
      }
    }

    if (kind === 'transform') {
      const params = { ...(step.params ?? {}), ...(ctx.resumeParams ?? {}) };
      const transformName = String(step.transform ?? params.transform ?? (params.template ? 'template' : ''));
      const tScope: InterpolationScope = {
        outputs: ctx.outputsMap ?? ctx.stepResults,
        input,
        inputs: input,
        stepResults: ctx.stepResults,
        params: { ...params, input, runInput: ctx.runInput },
        last: ctx.getLastOutput(),
        prev: ctx.getLastOutput(),
        goal: ctx.goal,
      };
      tScope.extra = { runInput: ctx.runInput };

      let transformOut: any;
      if (transformName && this.transforms.has(transformName)) {
        transformOut = await withTimeout((innerSignal) => Promise.resolve(this.transforms.get(transformName)!(input, { ...tScope, signal: innerSignal })), stepTimeoutMs, ctx.signal);
      } else {
        switch (transformName) {
          case 'json.stringify':
            transformOut = params.pretty ? JSON.stringify(input, null, 2) : JSON.stringify(input);
            break;
          case 'json.parse':
            transformOut = typeof input === 'string' ? JSON.parse(input) : input;
            break;
          case 'template':
            transformOut = interpolateTemplate(String(params.template ?? ''), tScope);
            break;
          case 'merge':
            transformOut = Object.assign({}, input, ...(Array.isArray(params.sources) ? params.sources : []));
            break;
          case 'pick': {
            const keys: string[] = Array.isArray(params.keys) ? (params.keys as string[]) : [];
            const picked: Record<string, any> = {};
            for (const k of keys) if (input && typeof input === 'object' && k in input) picked[k] = (input as any)[k];
            transformOut = picked;
            break;
          }
          default:
            if (params.template !== undefined && transformName !== 'identity') {
              transformOut = interpolateTemplate(String(params.template), tScope);
            } else {
              transformOut = input;
            }
            break;
        }
      }
      return this.classifyStepOutputEnvelope(step, stepIndex, transformOut);
    }

    if (kind === 'condition') {
      const cond = step.condition ?? step.params?.condition;
      const scope: InterpolationScope = {
        outputs: ctx.stepResults,
        input,
        stepResults: ctx.stepResults,
        params: step.params,
      };
      const evaluated = typeof cond === 'string' ? interpolateString(cond, scope) : (cond ?? input);
      const truthy = typeof evaluated === 'string' ? evaluated !== '' && evaluated !== 'false' && evaluated !== '0' : Boolean(evaluated);
      const branch = truthy ? String(step.params?.trueBranch ?? 'true') : String(step.params?.falseBranch ?? 'false');
      return { kind: 'output', output: { condition: evaluated, truthy, conditionResult: truthy, branch, input } };
    }

    // capability / parallel / subgraph / unknown capability-backed steps
    if (!step.capabilityId) {
      return { kind: 'output', output: input };
    }

    const permitTicket = approvedEntry?.record.permitTicket ?? ctx.authResume?.permitTicket ?? undefined;
    const isApprovedResume = Boolean(approvedEntry);

    if (this.policy && typeof this.policy.authorize === 'function' && !isApprovedResume) {
      const principal =
        ctx.caller ??
        (row.origin_principal && String(row.origin_principal).startsWith('{')
          ? safeJsonParse(row.origin_principal, { type: 'core', id: this.nodeId })
          : { type: 'user', id: row.origin_principal ? String(row.origin_principal) : 'user_local' });
      const auth = await this.policy.authorize({
        principal,
        action: step.capabilityId,
        resource: step.capabilityId,
        params: input,
        riskClass: mapStepRiskClass(step.sideEffectClass),
        permitTicket,
        context: { taskId, stepIndex, workflow: true },
      });
      const decision = auth?.decision;
      if (decision === 'require_approval') {
        return {
          kind: 'paused_input_required',
          interruptId: newId('int'),
          permissionRequest: {
            capabilityId: step.capabilityId,
            stepIndex,
            stepId: step.stepId,
            target: step.capabilityId,
            action: step.capabilityId,
            input,
            riskReason: auth?.reason ?? 'policy_require_approval',
            reason: auth?.reason ?? 'policy_require_approval',
            riskScore: auth?.riskScore,
            riskBand: auth?.riskBand,
            options: ['approve_once', 'deny'],
          },
        };
      }
      if (decision === 'forbid' || (auth && auth.allowed === false && decision !== 'require_approval')) {
        throw new PigException('PIG_FORBIDDEN', auth?.reason ?? 'Policy forbids capability', {
          retryable: false,
          details: { decision: decision ?? 'forbid', reason: auth?.reason },
        });
      }
    }

    try {
      const credential = ctx.authResume?.credential ?? ctx.authResume?.authCredential;
      const credentials = ctx.authResume?.credentials;
      const idemKey = stepIdempotencyKey(taskId, stepIndex);
      const targetNodeId = this.resolveStepTargetNodeId(step, input);
      const output = await withTimeout(
        (innerSignal) =>
          this.gateway.invoke(step.capabilityId, input, {
            signal: innerSignal,
            ...(targetNodeId ? { targetNodeId } : {}),
            caller: ctx.caller,
            taskId,
            context: { taskId, stepIndex, workflow: true },
            permitTicket,
            fencingToken: ctx.fencingToken,
            idempotencyKey: idemKey,
            timeoutMs: stepTimeoutMs,
            riskClass: mapStepRiskClass(step.sideEffectClass),
            sideEffectClass: step.sideEffectClass,
            ...(credential !== undefined ? { credential } : {}),
            ...(credentials !== undefined ? { credentials } : {}),
            ...(ctx.authResume?.credentialRef !== undefined ? { credentialRef: ctx.authResume.credentialRef } : {}),
          }),
        stepTimeoutMs,
        ctx.signal,
      );
      const envelope = this.classifyStepOutputEnvelope(step, stepIndex, output);
      if (envelope.kind !== 'output') return envelope;
      if (output && typeof output === 'object') {
        const authBody = (output as any).ok === false || isAuthCode((output as any).code) ? detectAuthError(output) : null;
        if (authBody) {
          return {
            kind: 'paused_auth_required',
            interruptId: newId('int'),
            authCode: authBody.code,
            permissionRequest: {
              code: authBody.code,
              capabilityId: step.capabilityId,
              stepIndex,
              stepId: step.stepId,
              target: step.capabilityId,
              reason: authBody.code === 'AUTH_EXPIRED' ? 'auth_expired' : 'auth_required',
              summary: (output as any).error?.message ?? (output as any).message ?? authBody.code,
              details: authBody.details,
              options: ['reauthorize', 'deny'],
            },
          };
        }
      }
      return envelope;
    } catch (err: any) {
      const code = getRawCode(err);
      const details = err?.details as Record<string, any> | undefined;
      if (code === 'PIG_FORBIDDEN' && details?.decision === 'require_approval') {
        return {
          kind: 'paused_input_required',
          interruptId: newId('int'),
          permissionRequest: {
            ...(details.permissionRequest && typeof details.permissionRequest === 'object' ? details.permissionRequest : {}),
            capabilityId: step.capabilityId,
            stepIndex,
            stepId: step.stepId,
            target: step.capabilityId,
            action: step.capabilityId,
            input,
            reason: err?.message ?? 'require_approval',
            riskReason: details.reason ?? details.permissionRequest?.reason ?? 'gateway_require_approval',
            options: ['approve_once', 'deny'],
          },
        };
      }
      const authFail = detectAuthError(err);
      if (authFail) {
        return {
          kind: 'paused_auth_required',
          interruptId: newId('int'),
          authCode: authFail.code,
          permissionRequest: {
            code: authFail.code,
            capabilityId: step.capabilityId,
            stepIndex,
            stepId: step.stepId,
            target: step.capabilityId,
            action: step.capabilityId,
            input,
            reason: authFail.code === 'AUTH_EXPIRED' ? 'auth_expired' : 'auth_required',
            message: err?.message ?? authFail.code,
            summary: err?.message ?? authFail.code,
            details: authFail.details,
            options: ['reauthorize', 'deny'],
          },
        };
      }
      throw err;
    }
  }

  private classifyStepOutputEnvelope(
    step: WorkflowStepSpec,
    stepIndex: number,
    output: any,
  ):
    | { kind: 'output'; output: any }
    | { kind: 'paused_input_required'; interruptId: string; permissionRequest: Record<string, any> }
    | { kind: 'paused_auth_required'; interruptId: string; permissionRequest: Record<string, any>; authCode?: string } {
    if (output && typeof output === 'object' && !Array.isArray(output)) {
      if (output.pausedForApproval === true || output.status === 'paused_input_required') {
        return {
          kind: 'paused_input_required',
          interruptId: typeof output.interruptId === 'string' ? output.interruptId : newId('int'),
          permissionRequest:
            output.permissionRequest && typeof output.permissionRequest === 'object'
              ? output.permissionRequest
              : {
                  capabilityId: step.capabilityId ?? null,
                  stepIndex,
                  stepId: step.stepId,
                  target: step.capabilityId ?? step.stepId,
                  reason: 'step_paused_for_approval',
                  summary: String(output.error ?? output.message ?? output.summary ?? 'Step requires approval'),
                  options: ['approve_once', 'deny'],
                },
        };
      }
      if (output.status === 'paused_auth_required' || output.code === 'AUTH_REQUIRED' || output.code === 'AUTH_EXPIRED') {
        const ac = String(output.authCode ?? output.code ?? 'AUTH_REQUIRED');
        if (isAuthCode(ac)) {
          return {
            kind: 'paused_auth_required',
            interruptId: newId('int'),
            authCode: ac,
            permissionRequest: {
              code: ac,
              capabilityId: step.capabilityId ?? null,
              stepIndex,
              stepId: step.stepId,
              reason: ac === 'AUTH_EXPIRED' ? 'auth_expired' : 'auth_required',
              summary: String(output.error ?? output.message ?? ac),
            },
          };
        }
      }
      if (output.__bridgeStepFailed === true || output.__stepFailed === true || (output.status === 'failed' && output.ok === false && output.stopWorkflow !== false)) {
        throw new PigException(String(output.code || 'PIG_STEP_FAILED'), String(output.error || output.message || 'Step reported failure'), {
          retryable: false,
          details: { stepOutput: output },
        });
      }
    }
    return { kind: 'output', output };
  }

  async resumeTask(
    taskIdOrOpts: string | ({ taskId: string } & ResumeTaskOptions),
    opts?: ResumeTaskOptions,
  ): Promise<WorkflowRunResult> {
    const taskId = typeof taskIdOrOpts === 'string' ? taskIdOrOpts : taskIdOrOpts.taskId;
    const options: ResumeTaskOptions = typeof taskIdOrOpts === 'string' ? (opts ?? {}) : { ...taskIdOrOpts, ...opts };

    const row = this.mustTaskRow(taskId);
    const status = String(row.status);
    const context = this.getPersistedContext(taskId);

    if (status === 'succeeded' || status === 'cancelled' || status === 'rejected') {
      return this.buildResult(taskId, status);
    }

    if (PAUSED_INPUT_STATES.has(status) && (context.pendingInterrupt || context.interruptId)) {
      const pending = context.pendingInterrupt as Record<string, any> | undefined;
      if (status === 'paused_input_required' && pending?.reason === 'uncertain_side_effect') {
        return this.buildResult(taskId, status, {
          interruptId: context.interruptId ?? pending?.interruptId,
          requiresReconcile: true,
        });
      }
      const expectedInterruptId: string | undefined = context.interruptId ?? pending?.interruptId;
      if (options.interruptId !== undefined && options.interruptId !== expectedInterruptId) {
        throw new PigException(
          'PIG_PRECONDITION_FAILED',
          `InterruptId mismatch: expected ${expectedInterruptId}, got ${options.interruptId}`,
        );
      }

      const decision = options.userDecision ?? (options.permitTicket !== undefined ? 'approve_once' : undefined);
      if (decision === 'deny') {
        const now = new Date().toISOString();
        this.updateContextAndStatus(taskId, {
          status: 'rejected',
          phase: 'rejected',
          error: { code: 'PIG_FORBIDDEN', message: 'User denied permission request', retryable: false },
          contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
          contextMerge: {
            lastUserDecision: 'deny',
            lastDecisionInterruptId: options.interruptId ?? expectedInterruptId,
          },
          opKind: 'task.rejected',
          opPayload: { interruptId: options.interruptId ?? expectedInterruptId, userDecision: 'deny' },
        });
        const stepIdx = Number(pending?.stepIndex ?? -1);
        if (stepIdx >= 0) {
          this.db.tx(() => {
            this.db.raw
              .prepare("UPDATE wf_steps SET status = 'cancelled', finished_at = ? WHERE task_id = ? AND step_index = ? AND status != 'succeeded'")
              .run(now, taskId, stepIdx);
          });
        }
        this.pushChunk(taskId, 'end', { taskId, status: 'rejected', reason: 'user_denied' }, { status: 'rejected' });
        return this.buildResult(taskId, 'rejected');
      }

      if (status === 'paused_auth_required') {
        const hasReauth =
          options.credential !== undefined ||
          options.credentials !== undefined ||
          options.authCredential !== undefined ||
          options.credentialRef !== undefined ||
          options.permitTicket !== undefined;
        const approvedByDecision = Boolean(decision && decision.startsWith('approve'));
        if (!hasReauth && !approvedByDecision) {
          return this.buildResult(taskId, 'paused_auth_required', { interruptId: expectedInterruptId });
        }
        const credential = options.credential ?? options.authCredential;
        const permitRef =
          typeof options.permitTicket === 'string'
            ? options.permitTicket
            : options.permitTicket && typeof options.permitTicket.permitId === 'string'
              ? options.permitTicket.permitId
              : null;
        this.updateContextAndStatus(taskId, {
          permitTicketRef: permitRef,
          deferredReason: null,
          error: null,
          contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
          contextMerge: {
            authResume: {
              credential,
              credentials: options.credentials,
              authCredential: options.authCredential,
              credentialRef: options.credentialRef,
              permitTicket: options.permitTicket ?? null,
            },
            lastUserDecision: decision ?? 'reauthorize',
            resumeParams: {
              ...(context.resumeParams ?? {}),
              ...(options.params ?? {}),
              ...(credential !== undefined ? { credential } : {}),
            },
          },
          opKind: 'task.resume.reauthorized',
          opPayload: { interruptId: expectedInterruptId, authResumed: true },
        });
        const authResumeExecOpts: ExecuteTaskOptions = {};
        if (options.caller !== undefined) authResumeExecOpts.caller = options.caller;
        return this.executeTask(taskId, authResumeExecOpts);
      }

      if (decision && decision.startsWith('approve')) {
        const interruptId = expectedInterruptId ?? options.interruptId ?? newId('int');
        const stepIndex = Number(pending?.stepIndex ?? -1);
        const approvedInterrupts = { ...(context.approvedInterrupts ?? {}) };
        approvedInterrupts[interruptId] = {
          stepIndex,
          decision,
          permitTicket: options.permitTicket ?? null,
          approvedAt: new Date().toISOString(),
        };
        const permitRef =
          typeof options.permitTicket === 'string'
            ? options.permitTicket
            : options.permitTicket && typeof options.permitTicket.permitId === 'string'
              ? options.permitTicket.permitId
              : null;
        this.updateContextAndStatus(taskId, {
          permitTicketRef: permitRef,
          contextDeleteKeys: ['interruptId', 'pendingInterrupt'],
          contextMerge: {
            approvedInterrupts,
            lastUserDecision: decision,
            resumeParams: { ...(context.resumeParams ?? {}), ...(options.params ?? {}) },
          },
          opKind: 'task.resume.approved',
          opPayload: { interruptId, stepIndex, userDecision: decision },
        });
        const resumeOpts: ExecuteTaskOptions = {};
        if (options.caller !== undefined) resumeOpts.caller = options.caller;
        if ((options as any).fencingToken !== undefined) resumeOpts.fencingToken = (options as any).fencingToken;
        return this.executeTask(taskId, resumeOpts);
      }

      // No decision supplied: remain paused and report current status.
      return this.buildResult(taskId, status, { interruptId: expectedInterruptId });
    }

    // paused_checkpoint / failed / queued / running -> continue incomplete steps.
    const resumeOpts: ExecuteTaskOptions = {};
    if (options.caller !== undefined) resumeOpts.caller = options.caller;
    if (options.params) {
      this.updateContextAndStatus(taskId, {
        contextMerge: { resumeParams: { ...(context.resumeParams ?? {}), ...options.params } },
      });
    }
    return this.executeTask(taskId, resumeOpts);
  }

  // ---------------------------------------------------------------------------
  // Partition reconciliation
  // ---------------------------------------------------------------------------

  reconcilePartition(
    taskId: string,
    input?:
      | Array<Record<string, any>>
      | {
          ops?: Array<Record<string, any>>;
          remoteOps?: Array<Record<string, any>>;
          branchId?: string;
          fencingToken?: number;
          result?: unknown;
        },
  ): Record<string, any> {
    const row = this.mustTaskRow(taskId);
    const authToken = Number(row.fencing_token);
    const leaseRow = this.db.raw.prepare('SELECT * FROM wf_leases WHERE task_id = ?').get(taskId) as any;
    const authEpoch = leaseRow ? Number(leaseRow.lease_epoch) : Number(row.lease_epoch ?? 1);

    const context = this.getPersistedContext(taskId);
    const existing: any[] = Array.isArray(context.divergentBranches) ? [...context.divergentBranches] : [];
    const knownKeys = new Set(existing.map((d) => String(d.branchKey ?? d.fencingToken)));

    type Group = { branchKey: string; fencingToken: number | null; entries: Array<Record<string, any>> };
    const groups = new Map<string, Group>();

    const addToGroup = (branchKey: string, fencingToken: number | null, entry: Record<string, any>) => {
      let g = groups.get(branchKey);
      if (!g) {
        g = { branchKey, fencingToken, entries: [] };
        groups.set(branchKey, g);
      }
      g.entries.push(entry);
    };

    // 1. Detect non-authoritative branch ops already present in wf_ops (explicit branch markers or divergent payloads).
    const ops = this.db.raw
      .prepare('SELECT * FROM wf_ops WHERE task_id = ? ORDER BY seq ASC')
      .all(taskId) as Array<{ seq: number; op_id: string; kind: string; payload_json: string; created_at: string }>;

    for (const op of ops) {
      if (op.kind === 'divergent_branch') continue;
      const payload = safeJsonParse<Record<string, any>>(op.payload_json, {});
      const isBranchMarker =
        payload.divergent === true ||
        payload.kind === 'divergent_branch' ||
        op.kind === 'partition.branch' ||
        op.kind === 'branch.result' ||
        op.kind === 'task.branch.result';
      const opToken = payload.fencingToken !== undefined ? Number(payload.fencingToken) : undefined;
      if (isBranchMarker) {
        const bKey = payload.branchId ? String(payload.branchId) : `token:${opToken ?? 'unknown'}`;
        addToGroup(bKey, opToken ?? null, { seq: Number(op.seq), opId: op.op_id, kind: op.kind, payload });
      } else if (opToken !== undefined && opToken !== authToken && op.kind === 'step.succeeded') {
        // Competing step success from an old/non-authoritative token (do not overwrite verified steps).
        const stepIdx = Number(payload.stepIndex);
        const persistedStep = this.db.raw
          .prepare('SELECT status, output_json FROM wf_steps WHERE task_id = ? AND step_index = ?')
          .get(taskId, stepIdx) as any;
        const differs = persistedStep && safeJsonStringify(persistedStep.output_json) !== safeJsonStringify(payload.output);
        if (differs || persistedStep?.status !== 'succeeded') {
          addToGroup(`token:${opToken}`, opToken, { seq: Number(op.seq), opId: op.op_id, kind: op.kind, payload });
        }
      }
    }

    // 2. Merge externally supplied partition ops / branch descriptors.
    const externalItems: Array<Record<string, any>> = Array.isArray(input)
      ? input
      : [...(input?.ops ?? []), ...(input?.remoteOps ?? [])];
    for (const item of externalItems) {
      const itemToken = item.fencingToken ?? item.fencing_token ?? (item.payload as any)?.fencingToken;
      const itemBranch = item.branchId ?? (item.payload as any)?.branchId;
      const nonAuth =
        (itemToken !== undefined && Number(itemToken) !== authToken) ||
        (itemBranch !== undefined && String(itemBranch) !== String(context.branchId ?? 'main')) ||
        item.divergent === true;
      if (nonAuth) {
        const bKey = itemBranch !== undefined ? String(itemBranch) : `token:${itemToken ?? 'external'}`;
        addToGroup(bKey, itemToken !== undefined ? Number(itemToken) : null, item);
      }
    }
    if (!Array.isArray(input) && input?.result !== undefined) {
      const tok = input.fencingToken ?? authToken - 1;
      addToGroup(`token:${tok}`, Number(tok), { kind: 'branch.result', result: input.result });
    }

    const newRecords: Array<Record<string, any>> = [];
    const nowIso = new Date().toISOString();
    for (const g of groups.values()) {
      if (knownKeys.has(g.branchKey)) continue;
      knownKeys.add(g.branchKey);
      const record = {
        kind: 'divergent_branch',
        branchKey: g.branchKey,
        fencingToken: g.fencingToken,
        authoritativeFencingToken: authToken,
        authoritativeLeaseEpoch: authEpoch,
        opCount: g.entries.length,
        ops: g.entries.slice(0, 50),
        recordedAt: nowIso,
      };
      newRecords.push(record);
      existing.push(record);
    }

    if (newRecords.length > 0) {
      this.db.tx(() => {
        for (const rec of newRecords) {
          this.insertOp(taskId, 'divergent_branch', rec);
        }
        const freshContext = this.getPersistedContext(taskId);
        freshContext.divergentBranches = existing;
        this.db.raw
          .prepare('UPDATE wf_tasks SET context_json = ?, updated_at = ? WHERE task_id = ?')
          .run(safeJsonStringify(freshContext), nowIso, taskId);
      });
    }

    // Merge remote confirmed pure-local/readonly step results into local wf_steps (never overwrite local succeeded conflicts).
    const mergedLocalSteps: number[] = [];
    const remoteStepCandidates: Array<{ stepIndex: number; status?: string; output: unknown; outputRef?: string; sideEffectClass?: string }> = [];
    for (const item of externalItems) {
      const payload = (item.payload && typeof item.payload === 'object' ? item.payload : {}) as Record<string, any>;
      const idxRaw = item.stepIndex ?? item.step_index ?? payload.stepIndex ?? payload.step_index;
      const idx = idxRaw !== undefined ? Number(idxRaw) : NaN;
      if (!Number.isInteger(idx)) continue;
      const kind = String(item.kind ?? item.type ?? '');
      const status = item.status ?? payload.status ?? (kind === 'step.succeeded' ? 'succeeded' : undefined);
      remoteStepCandidates.push({
        stepIndex: idx,
        status: status !== undefined ? String(status) : undefined,
        output: item.output !== undefined ? item.output : payload.output,
        outputRef: (item.outputRef ?? payload.outputRef) as string | undefined,
        sideEffectClass: (item.sideEffectClass ?? payload.sideEffectClass) as string | undefined,
      });
    }
    if (!Array.isArray(input) && Array.isArray((input as any)?.steps)) {
      for (const s of (input as any).steps as Array<Record<string, any>>) {
        const idx = Number(s.stepIndex ?? s.step_index);
        if (Number.isInteger(idx)) remoteStepCandidates.push({ stepIndex: idx, status: s.status, output: s.output, outputRef: s.outputRef, sideEffectClass: s.sideEffectClass });
      }
    }

    this.db.tx(() => {
      for (const cand of remoteStepCandidates) {
        if (cand.status !== 'succeeded') continue;
        const localStep = this.db.raw
          .prepare('SELECT * FROM wf_steps WHERE task_id = ? AND step_index = ?')
          .get(taskId, cand.stepIndex) as any;
        if (!localStep) continue;
        const sc = cand.sideEffectClass ?? localStep.side_effect_class ?? 'readonly';
        if (!isPureLocalClass(sc)) continue;
        if (localStep.status === 'succeeded') continue; // conflict / existing local success is never overwritten
        this.db.raw
          .prepare(
            `UPDATE wf_steps SET status = 'succeeded', output_json = ?, output_ref = COALESCE(?, output_ref), error_json = NULL, finished_at = ?
             WHERE task_id = ? AND step_index = ?`,
          )
          .run(safeJsonStringify(cand.output), cand.outputRef ?? null, nowIso, taskId, cand.stepIndex);
        this.insertOp(taskId, 'step.reconciled.remote_pure_local', { stepIndex: cand.stepIndex, source: 'partition_reconcile' });
        mergedLocalSteps.push(cand.stepIndex);
      }
    });

    // Side-effect steps across all side-effect classes: persist unconfirmed attempted external effects as uncertain.
    const sideEffectRows = this.db.raw
      .prepare("SELECT step_index, step_id, status, side_effect_class, attempt_count FROM wf_steps WHERE task_id = ? AND side_effect_class IN ('side_effect', 'external_side_effect', 'irreversible', 'local_write')")
      .all(taskId) as any[];
    const uncertainSteps: Array<{ stepIndex: number; stepId: string; status: string; sideEffectClass: string }> = [];
    this.db.tx(() => {
      for (const s of sideEffectRows) {
        const sc = String(s.side_effect_class);
        const status = String(s.status);
        const attemptedUnconfirmed =
          status === 'running' ||
          (status === 'queued' && Number(s.attempt_count ?? 0) > 0) ||
          status === 'uncertain' ||
          status === 'blocked_uncertain';
        if (attemptedUnconfirmed && isExternalSideEffectClass(sc) && status !== 'uncertain') {
          this.db.raw
            .prepare("UPDATE wf_steps SET status = 'uncertain', error_json = COALESCE(error_json, ?) WHERE task_id = ? AND step_index = ?")
            .run(safeJsonStringify({ code: 'PIG_UNCERTAIN_RECEIPT', message: 'Partition reconciliation found unconfirmed external side effect', uncertain: true }), taskId, s.step_index);
          this.insertOp(taskId, 'step.reconcile.marked_uncertain', { stepIndex: Number(s.step_index), previousStatus: status });
          uncertainSteps.push({ stepIndex: Number(s.step_index), stepId: String(s.step_id), status: 'uncertain', sideEffectClass: sc });
          continue;
        }
        if (status === 'uncertain' || status === 'blocked_uncertain' || attemptedUnconfirmed) {
          uncertainSteps.push({ stepIndex: Number(s.step_index), stepId: String(s.step_id), status: status === 'blocked_uncertain' ? 'uncertain' : status, sideEffectClass: sc });
        }
      }
    });

    return {
      taskId,
      authoritativeFencingToken: authToken,
      authoritativeLeaseEpoch: authEpoch,
      divergentBranches: existing,
      divergent_branch: existing,
      divergentBranchCount: existing.length,
      newDivergentCount: newRecords.length,
      mergedLocalSteps,
      mergedCount: mergedLocalSteps.length,
      uncertainSteps,
      replayedOps: ops.length,
    };
  }

  // ---------------------------------------------------------------------------
  // Startup recovery & deferred task auto-resume
  // ---------------------------------------------------------------------------

  async recoverIncompleteTasks(opts?: { resume?: boolean; includeQueued?: boolean }): Promise<Record<string, any>> {
    const statuses = opts?.includeQueued ? ['running', 'queued'] : ['running'];
    const placeholders = statuses.map(() => '?').join(',');
    const rows = this.db.raw
      .prepare(`SELECT task_id, dag_json, status FROM wf_tasks WHERE status IN (${placeholders}) ORDER BY created_at ASC`)
      .all(...statuses) as Array<{ task_id: string }>;

    const recovered: string[] = [];
    const resumed: string[] = [];
    const uncertain: string[] = [];
    const results: WorkflowRunResult[] = [];
    const shouldResume = opts?.resume ?? true;

    for (const r of rows) {
      const taskId = String(r.task_id);
      const runningSteps = this.db.raw
        .prepare("SELECT * FROM wf_steps WHERE task_id = ? AND status = 'running' ORDER BY step_index ASC")
        .all(taskId) as any[];
      const uncertainFound: Array<{ stepIndex: number; stepId: string }> = [];
      const now = new Date().toISOString();

      this.db.tx(() => {
        for (const st of runningSteps) {
          const sc = String(st.side_effect_class ?? 'readonly');
          if (isExternalSideEffectClass(sc) || sc === 'local_write') {
            this.db.raw
              .prepare("UPDATE wf_steps SET status = 'uncertain', error_json = ?, finished_at = ? WHERE task_id = ? AND step_index = ?")
              .run(
                safeJsonStringify({
                  code: 'PIG_CRASH_SIDE_EFFECT_UNCERTAIN',
                  message: 'Node crashed while side-effect step was running; outcome unconfirmed, never auto-replay',
                  uncertain: true,
                  retryable: false,
                }),
                now,
                taskId,
                st.step_index,
              );
            uncertainFound.push({ stepIndex: Number(st.step_index), stepId: String(st.step_id) });
          } else {
            this.db.raw
              .prepare("UPDATE wf_steps SET status = 'queued' WHERE task_id = ? AND step_index = ?")
              .run(taskId, st.step_index);
          }
        }
        this.insertOp(taskId, 'task.crash.recovered', { uncertainCount: uncertainFound.length, interruptedSteps: runningSteps.length });
      });

      recovered.push(taskId);
      if (uncertainFound.length > 0) {
        uncertain.push(taskId);
        const first = uncertainFound[0];
        const interruptId = newId('int');
        this.updateContextAndStatus(taskId, {
          status: 'paused_input_required',
          phase: 'awaiting_reconcile',
          deferredReason: 'uncertain_side_effect',
          contextMerge: {
            crashRecovered: true,
            uncertainStep: { ...first, reason: 'crash_recovery' },
            uncertainSteps: uncertainFound,
            interruptId,
            pendingInterrupt: {
              interruptId,
              stepIndex: first.stepIndex,
              stepId: first.stepId,
              reason: 'uncertain_side_effect',
              permissionRequest: {
                reason: 'crash_recovery_uncertain_side_effect',
                summary: '崩溃恢复发现中断的外部副作用步骤，回执未确认，需核对后恢复（绝不盲重发）',
                options: ['mark_succeeded', 'retry', 'deny'],
              },
            },
          },
          opKind: 'task.paused.uncertain_recovery',
        });
        continue;
      }

      this.updateContextAndStatus(taskId, {
        status: 'queued',
        phase: 'recovery_pending',
        contextMerge: { crashRecovered: true, lastCompletedStepIndex: this.computePersistedState(taskId).lastCompletedStepIndex },
      });
      if (shouldResume) {
        try {
          const res = await this.executeTask(taskId);
          resumed.push(taskId);
          results.push(res);
        } catch (err) {
          results.push(this.buildResult(taskId, String(this.mustTaskRow(taskId).status), { recoveryError: String(err) }));
        }
      }
    }

    return { scanned: rows.length, recovered, resumed, uncertain, results };
  }

  async resumeDeferredTasks(
    filter?:
      | string
      | string[]
      | { deferredReason?: string | string[]; taskIds?: string[]; limit?: number; includeDeadlineExceeded?: boolean },
  ): Promise<{ resumed: string[]; count: number; attempted: number; results: WorkflowRunResult[] }> {
    const fObj = filter && typeof filter === 'object' && !Array.isArray(filter) ? filter : undefined;
    const reasonsRaw = Array.isArray(filter)
      ? filter
      : typeof filter === 'string'
        ? [filter]
        : fObj?.deferredReason
          ? Array.isArray(fObj.deferredReason)
            ? fObj.deferredReason
            : [fObj.deferredReason]
          : undefined;
    const reasonSet = reasonsRaw ? new Set(reasonsRaw) : undefined;
    const idSet = fObj?.taskIds ? new Set(fObj.taskIds) : undefined;
    const limit = Math.max(1, Number(fObj?.limit ?? 100));
    const includeDeadline = Boolean(fObj?.includeDeadlineExceeded || reasonSet?.has('deadline_exceeded'));

    const rows = this.db.raw
      .prepare("SELECT task_id, deferred_reason FROM wf_tasks WHERE status = 'paused_checkpoint' ORDER BY updated_at ASC")
      .all() as Array<{ task_id: string; deferred_reason: string | null }>;

    const resumed: string[] = [];
    const results: WorkflowRunResult[] = [];
    let attempted = 0;
    for (const r of rows) {
      if (resumed.length >= limit && attempted >= limit) break;
      const reason = r.deferred_reason ?? '';
      if (idSet && !idSet.has(r.task_id)) continue;
      if (reasonSet && !reasonSet.has(reason)) continue;
      if (!reasonSet && reason === 'deadline_exceeded' && !includeDeadline) continue;
      attempted++;
      try {
        const res = await this.resumeTask(r.task_id);
        results.push(res);
        if (res.status !== 'paused_checkpoint' || res.deferredReason !== reason) resumed.push(r.task_id);
      } catch {
        // Keep task paused_checkpoint for next wakeup; do not lose durable state.
      }
      if (attempted >= limit) break;
    }
    return { resumed, count: resumed.length, attempted, results };
  }

  // ---------------------------------------------------------------------------
  // Schedule / event triggers (ADR-0036 scheduleTrigger)
  // ---------------------------------------------------------------------------

  private mapTriggerRow(row: any): Record<string, any> {
    const schedule = safeJsonParse<Record<string, any>>(row.schedule_json, {});
    return {
      triggerId: String(row.trigger_id),
      id: String(row.trigger_id),
      type: String(row.type),
      schedule,
      cron: schedule.cron ?? schedule.cronExpr,
      intervalMs: schedule.intervalMs,
      eventType: schedule.eventType ?? schedule.event,
      workflow: safeJsonParse(row.workflow_json, {}),
      enabled: Number(row.enabled) === 1,
      nextRunAt: row.next_run_at === null || row.next_run_at === undefined ? null : Number(row.next_run_at),
      lastRunAt: row.last_run_at === null || row.last_run_at === undefined ? null : Number(row.last_run_at),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listTriggers(): Array<Record<string, any>> {
    return (this.db.raw.prepare('SELECT * FROM wf_triggers ORDER BY created_at ASC, trigger_id ASC').all() as any[]).map((r) =>
      this.mapTriggerRow(r),
    );
  }

  getTrigger(triggerId: string): Record<string, any> | undefined {
    const row = this.db.raw.prepare('SELECT * FROM wf_triggers WHERE trigger_id = ?').get(triggerId) as any;
    return row ? this.mapTriggerRow(row) : undefined;
  }

  removeTrigger(triggerId: string): boolean {
    const res = this.db.raw.prepare('DELETE FROM wf_triggers WHERE trigger_id = ?').run(triggerId) as any;
    return Number(res?.changes ?? 0) > 0;
  }

  enableTrigger(triggerId: string, enabled: boolean): Record<string, any> | undefined {
    const row = this.db.raw.prepare('SELECT * FROM wf_triggers WHERE trigger_id = ?').get(triggerId) as any;
    if (!row) return undefined;
    const schedule = safeJsonParse<Record<string, any>>(row.schedule_json, {});
    let nextRunAt: number | null = null;
    if (enabled) {
      if (row.type === 'cron') nextRunAt = nextCronMs(String(schedule.cron ?? schedule.cronExpr ?? ''), Date.now());
      else if (row.type === 'interval') nextRunAt = Date.now() + Math.max(50, Number(schedule.intervalMs ?? 60_000));
    }
    this.db.raw
      .prepare('UPDATE wf_triggers SET enabled = ?, next_run_at = ?, updated_at = ? WHERE trigger_id = ?')
      .run(enabled ? 1 : 0, nextRunAt, new Date().toISOString(), triggerId);
    return this.getTrigger(triggerId);
  }

  scheduleTrigger(spec: WorkflowTriggerSpec): Record<string, any> {
    if (!spec || typeof spec !== 'object' || typeof spec.type !== 'string' || !spec.type) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'scheduleTrigger requires a non-empty type (cron | interval | event)');
    }
    const type = spec.type;
    const triggerId = String(spec.triggerId ?? spec.id ?? newId('trig'));
    const nowMs = Date.now();
    const cronExpr = spec.cron ?? spec.cronExpr;
    const intervalMs = Number(spec.intervalMs ?? spec.everyMs ?? 0);
    if (type === 'cron' && !cronExpr) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'scheduleTrigger cron trigger requires cron expression');
    }
    if (type === 'interval' && intervalMs <= 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'scheduleTrigger interval trigger requires positive intervalMs');
    }

    const workflowDef =
      spec.workflow ??
      spec.dag ??
      (spec as any).spec ??
      ((spec as any).steps ? { steps: (spec as any).steps, workflowId: spec.workflowId, name: (spec as any).name } : {});
    const scheduleJson: Record<string, any> = {
      type,
      ...(cronExpr ? { cron: String(cronExpr) } : {}),
      ...(intervalMs > 0 ? { intervalMs } : {}),
      ...(spec.eventType ?? spec.event ? { eventType: spec.eventType ?? spec.event } : {}),
      ...(spec.goal !== undefined ? { goal: spec.goal } : {}),
      ...(spec.input !== undefined ? { input: spec.input } : {}),
      autoExecute: spec.autoExecute !== false,
    };

    let nextRunAt: number | null = null;
    if (type === 'cron') nextRunAt = nextCronMs(String(cronExpr), nowMs);
    else if (type === 'interval') nextRunAt = nowMs + intervalMs;

    const nowIso = new Date(nowMs).toISOString();
    const prev = this.db.raw.prepare('SELECT next_run_at, created_at FROM wf_triggers WHERE trigger_id = ?').get(triggerId) as any;
    if (prev && type !== 'event') nextRunAt = prev.next_run_at !== null ? Number(prev.next_run_at) : nextRunAt;

    this.db.raw
      .prepare(
        `INSERT INTO wf_triggers (trigger_id, type, schedule_json, workflow_json, enabled, next_run_at, last_run_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT(trigger_id) DO UPDATE SET type = excluded.type, schedule_json = excluded.schedule_json,
           workflow_json = excluded.workflow_json, enabled = excluded.enabled, next_run_at = excluded.next_run_at, updated_at = excluded.updated_at`,
      )
      .run(
        triggerId,
        type,
        safeJsonStringify(scheduleJson),
        safeJsonStringify(workflowDef),
        spec.enabled === false ? 0 : 1,
        nextRunAt,
        prev?.created_at ? String(prev.created_at) : nowIso,
        nowIso,
      );

    if (type === 'event' && this.eventBus && this.eventBusUnsubs.length === 0) {
      this.attachEventBus(this.eventBus);
    }
    if ((spec as any).autoStart === true || (spec as any).startTimer === true) {
      this.startTriggerTimer(typeof (spec as any).timerIntervalMs === 'number' ? (spec as any).timerIntervalMs : undefined);
    }
    return this.getTrigger(triggerId)!;
  }

  private buildTriggerTaskInput(trigger: Record<string, any>, fallbackInput?: any): { goal: string; dag: any; input: any } {
    const wf = trigger.workflow ?? {};
    const schedule = trigger.schedule ?? {};
    const dag = Array.isArray(wf) ? wf : wf.steps ? wf : (wf.dag ?? schedule.dag ?? []);
    const goal = String(schedule.goal ?? wf.goal ?? wf.name ?? `trigger:${trigger.triggerId}`);
    const input = schedule.input !== undefined ? schedule.input : fallbackInput !== undefined ? fallbackInput : (wf.input ?? null);
    return { goal, dag, input };
  }

  async tickTriggers(
    arg?: number | { nowMs?: number; execute?: boolean },
  ): Promise<{ count: number; triggered: Array<{ triggerId: string; taskId: string; status?: string; result?: WorkflowRunResult }> }> {
    const nowMs = typeof arg === 'number' ? arg : (arg?.nowMs ?? Date.now());
    const doExecute = typeof arg === 'object' && arg !== null ? arg.execute !== false : true;
    const rows = this.db.raw
      .prepare("SELECT * FROM wf_triggers WHERE enabled = 1 AND type IN ('cron', 'interval') AND next_run_at IS NOT NULL AND next_run_at <= ? ORDER BY next_run_at ASC")
      .all(nowMs) as any[];

    const triggered: Array<{ triggerId: string; taskId: string; status?: string; result?: WorkflowRunResult }> = [];
    for (const row of rows) {
      const t = this.mapTriggerRow(row);
      const schedule = t.schedule;
      let nextRunAt: number | null = null;
      try {
        if (t.type === 'cron') nextRunAt = nextCronMs(String(schedule.cron), nowMs);
        else if (t.type === 'interval') nextRunAt = nowMs + Math.max(50, Number(schedule.intervalMs ?? 60_000));
      } catch {
        nextRunAt = nowMs + 60_000;
      }
      this.db.raw
        .prepare('UPDATE wf_triggers SET next_run_at = ?, last_run_at = ?, updated_at = ? WHERE trigger_id = ?')
        .run(nextRunAt, nowMs, new Date(nowMs).toISOString(), t.triggerId);

      const built = this.buildTriggerTaskInput(t);
      const taskId = this.createTask({ goal: built.goal, dag: built.dag, input: built.input, originPrincipal: `trigger:${t.triggerId}` });
      let res: WorkflowRunResult | undefined;
      if (doExecute) {
        try {
          res = await this.executeTask(taskId);
        } catch {
          res = this.buildResult(taskId, String(this.mustTaskRow(taskId).status));
        }
      }
      triggered.push({ triggerId: String(t.triggerId), taskId, status: res?.status, ...(res ? { result: res } : {}) });
    }
    return { count: triggered.length, triggered };
  }

  startTriggerTimer(intervalMs = 1_000): void {
    this.stopTriggerTimer();
    this.triggerTimer = setInterval(() => {
      void this.tickTriggers().catch(() => {});
    }, Math.max(100, intervalMs));
    this.triggerTimer.unref?.();
  }

  stopTriggerTimer(): void {
    if (this.triggerTimer) {
      clearInterval(this.triggerTimer);
      this.triggerTimer = null;
    }
  }

  attachEventBus(eventBus: EventBusLike): void {
    this.detachEventBus();
    if (!eventBus) return;
    this.eventBus = eventBus;
    const handler = (ev: any) => {
      void this.handleEvent(ev).catch(() => {});
    };
    if (typeof eventBus.subscribe === 'function') {
      const unsub = eventBus.subscribe('*', handler);
      if (typeof unsub === 'function') this.eventBusUnsubs.push(unsub);
    } else if (typeof eventBus.on === 'function') {
      eventBus.on('*', handler);
      this.eventBusUnsubs.push(() => {
        try { eventBus.off?.('*', handler); } catch { /* ignore */ }
      });
    }
  }

  detachEventBus(): void {
    while (this.eventBusUnsubs.length > 0) {
      const fn = this.eventBusUnsubs.pop()!;
      try { fn(); } catch { /* ignore */ }
    }
  }

  async handleEvent(event: any): Promise<Array<{ triggerId: string; taskId: string; status?: string; result?: WorkflowRunResult }>> {
    const eventType = String(event?.type ?? event?.eventType ?? '');
    if (!eventType) return [];
    const eventId = event?.id ?? event?.eventId;
    const nowMs = Date.now();
    // Prune dedupe cache older than 10 minutes or oversized.
    for (const [k, ts] of this.handledTriggerEvents.entries()) {
      if (nowMs - ts > 600_000 || this.handledTriggerEvents.size > 5000) this.handledTriggerEvents.delete(k);
    }

    const rows = this.db.raw.prepare("SELECT * FROM wf_triggers WHERE enabled = 1 AND type = 'event'").all() as any[];
    const out: Array<{ triggerId: string; taskId: string; status?: string; result?: WorkflowRunResult }> = [];
    for (const row of rows) {
      const t = this.mapTriggerRow(row);
      const pat = String(t.eventType ?? '');
      if (!pat) continue;
      const matched =
        pat === '*' ||
        pat === eventType ||
        (pat.endsWith('*') && eventType.startsWith(pat.slice(0, -1))) ||
        (pat.endsWith('#') && (eventType === pat.slice(0, -1).replace(/\.$/, '') || eventType.startsWith(pat.slice(0, -1))));
      if (!matched) continue;

      if (eventId !== undefined && eventId !== null) {
        const dKey = `${t.triggerId}:${eventId}`;
        if (this.handledTriggerEvents.has(dKey)) continue;
        this.handledTriggerEvents.set(dKey, nowMs);
      }

      const fallbackInput = event?.data !== undefined ? event.data : (event?.payload ?? event);
      const built = this.buildTriggerTaskInput(t, fallbackInput);
      const taskId = this.createTask({ goal: built.goal, dag: built.dag, input: built.input, originPrincipal: `event:${eventType}` });
      let res: WorkflowRunResult | undefined;
      if (t.schedule.autoExecute !== false) {
        try {
          res = await this.executeTask(taskId);
        } catch {
          res = this.buildResult(taskId, String(this.mustTaskRow(taskId).status));
        }
      }
      this.db.raw.prepare('UPDATE wf_triggers SET last_run_at = ?, updated_at = ? WHERE trigger_id = ?')
        .run(nowMs, new Date(nowMs).toISOString(), t.triggerId);
      out.push({ triggerId: String(t.triggerId), taskId, status: res?.status, ...(res ? { result: res } : {}) });
    }
    return out;
  }

  // ---------------------------------------------------------------------------
  // Authoritative workflow definition storage (DataCore Object + local cache)
  // ---------------------------------------------------------------------------

  async saveWorkflowDefinition(
    definition: WorkflowSpec | { workflowId?: string; spec?: WorkflowSpec; version?: string } | Record<string, any>,
    opts?: { workflowId?: string; version?: string },
  ): Promise<Record<string, any>> {
    if (!definition || typeof definition !== 'object') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'saveWorkflowDefinition requires a workflow definition object');
    }
    const spec: any = (definition as any).spec && typeof (definition as any).spec === 'object' ? (definition as any).spec : definition;
    const workflowId = String(opts?.workflowId ?? (definition as any).workflowId ?? spec?.workflowId ?? newId('wfdef'));
    const existing = this.db.raw.prepare('SELECT * FROM wf_workflow_defs WHERE workflow_id = ?').get(workflowId) as any;
    const rev = Number(existing?.rev ?? 0) + 1;
    const version = String(opts?.version ?? (definition as any).version ?? spec?.version ?? String(rev));
    const specWithId = { ...spec, workflowId: spec?.workflowId ?? workflowId, version: spec?.version ?? version };
    const json = safeJsonStringify(specWithId);

    let ref: string | null = null;
    let authoritative = false;
    if (this.dataCore && typeof this.dataCore.createObject === 'function') {
      try {
        const meta = await this.dataCore.createObject(
          {
            namespace: 'workflow_definitions',
            logicalPath: `/definitions/${workflowId}/v${rev}.json`,
            kind: 'document',
            data: Buffer.from(json, 'utf8'),
            mimeType: 'application/json',
            tags: ['workflow-definition'],
            attrs: { workflowId },
          },
          { type: 'core', id: this.nodeId },
        );
        const m = meta?.meta ?? meta;
        if (m?.namespace && m?.objectId) {
          ref = `pig://${m.namespace}/${m.objectId}${m.headVersionId ? `@${m.headVersionId}` : ''}`;
          authoritative = true;
        } else if (typeof meta?.ref === 'string') {
          ref = meta.ref;
          authoritative = true;
        }
        if (ref && typeof this.dataCore.pin === 'function') {
          try { await this.dataCore.pin(ref, { holderTaskId: `wfdef:${workflowId}`, nodeId: this.nodeId }); } catch { /* ignore */ }
        }
      } catch {
        authoritative = false;
      }
    }
    if (!ref) ref = `local:wfdef:${workflowId}:${rev}`;

    this.db.raw
      .prepare(
        `INSERT INTO wf_workflow_defs (workflow_id, version, object_ref, spec_json, rev, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(workflow_id) DO UPDATE SET version = excluded.version, object_ref = excluded.object_ref,
           spec_json = excluded.spec_json, rev = excluded.rev, updated_at = excluded.updated_at`,
      )
      .run(workflowId, version, ref, json, rev, new Date().toISOString());

    return { workflowId, version, rev, ref, objectRef: ref, spec: specWithId, authoritative };
  }

  async getWorkflowDefinition(idOrRef: string): Promise<Record<string, any> | null> {
    if (!idOrRef || typeof idOrRef !== 'string') return null;
    const tryReadDataCore = async (ref: string): Promise<Record<string, any> | null> => {
      if (!this.dataCore || typeof this.dataCore.readObject !== 'function' || !ref.startsWith('pig://')) return null;
      try {
        const res = await this.dataCore.readObject(ref, { allowOffline: true });
        let parsed: any;
        if (res?.data) {
          const text = Buffer.isBuffer(res.data) ? res.data.toString('utf8') : String(res.data);
          parsed = JSON.parse(text);
        } else if (res?.record) {
          parsed = res.record;
        }
        if (parsed) {
          return {
            workflowId: String(parsed.workflowId ?? ''),
            version: parsed.version !== undefined ? String(parsed.version) : undefined,
            ref,
            objectRef: ref,
            spec: parsed,
            authoritative: true,
            source: 'dataCore',
          };
        }
      } catch {
        return null;
      }
      return null;
    };

    if (idOrRef.startsWith('pig://')) {
      const fromDc = await tryReadDataCore(idOrRef);
      if (fromDc) return fromDc;
      const byRef = this.db.raw.prepare('SELECT * FROM wf_workflow_defs WHERE object_ref = ?').get(idOrRef) as any;
      if (byRef) {
        return {
          workflowId: String(byRef.workflow_id),
          version: String(byRef.version),
          rev: Number(byRef.rev),
          ref: byRef.object_ref,
          objectRef: byRef.object_ref,
          spec: safeJsonParse(byRef.spec_json, {}),
          authoritative: false,
          source: 'local_cache',
        };
      }
      return null;
    }

    const row = this.db.raw.prepare('SELECT * FROM wf_workflow_defs WHERE workflow_id = ?').get(idOrRef) as any;
    if (!row) return null;
    if (row.object_ref && String(row.object_ref).startsWith('pig://')) {
      const fromDc = await tryReadDataCore(String(row.object_ref));
      if (fromDc) {
        return {
          ...fromDc,
          workflowId: idOrRef,
          rev: Number(row.rev),
          version: row.version !== null ? String(row.version) : fromDc.version,
        };
      }
    }
    return {
      workflowId: String(row.workflow_id),
      version: String(row.version),
      rev: Number(row.rev),
      ref: row.object_ref,
      objectRef: row.object_ref,
      spec: safeJsonParse(row.spec_json, {}),
      authoritative: false,
      source: 'local_cache',
    };
  }
}

function previewOf(output: any): any {
  if (typeof output === 'string') return output.slice(0, 200);
  if (output && typeof output === 'object') {
    if (typeof (output as any).text === 'string') return (output as any).text.slice(0, 200);
    if (typeof (output as any).content === 'string') return (output as any).content.slice(0, 200);
  }
  return undefined;
}
