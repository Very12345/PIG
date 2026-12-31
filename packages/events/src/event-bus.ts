import type { DatabaseSync } from 'node:sqlite';
import { PigException, toPigException, ulid, createTraceparent, isValidTraceparent } from '@pig/contract';
import { CloudEventSchema } from './cloud-event.js';
import type { CloudEvent, CloudEventInput } from './cloud-event.js';

/**
 * 与 @pig/storage 的 SqliteDb 结构完全兼容的最小接口。
 */
export interface EventBusSqliteDb {
  readonly raw: DatabaseSync;
  tx<T>(fn: () => T): T;
  migrate(migrations: Array<{ version: number; name: string; sql: string }>): void;
}

/** Outbox 单批投递上限（协议硬约束 ≤100）。 */
export const MAX_OUTBOX_BATCH = 100;
/** 重试次数上限：超过该次数转入 DLQ。 */
export const MAX_OUTBOX_ATTEMPTS = 15;
/** 最大存活时间：超过 24h 仍未投递成功转入 DLQ。 */
export const MAX_OUTBOX_AGE_MS = 24 * 60 * 60 * 1000;
/** 默认本地订阅最大投递尝试次数（首次 + 重试合计，失败后进入 DLQ）。 */
export const DEFAULT_INBOX_MAX_ATTEMPTS = 3;
/** Outbox fetch 默认超时（10s），防止挂起永久占用单飞锁。 */
export const DEFAULT_OUTBOX_TIMEOUT_MS = 10_000;

const INGRESS_INBOX_CONSUMER = '__pig_ingress__';

const MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS event_outbox (
  event_id TEXT PRIMARY KEY,
  type TEXT NOT NULL,
  source TEXT NOT NULL,
  subject TEXT,
  sequence INTEGER NOT NULL,
  target_topic TEXT NOT NULL,
  target_url TEXT,
  payload_json TEXT NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_event_outbox_status_next
  ON event_outbox(status, next_attempt_at);

CREATE TABLE IF NOT EXISTS event_inbox (
  consumer_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  source TEXT,
  sequence INTEGER,
  received_at TEXT NOT NULL,
  PRIMARY KEY (consumer_id, event_id)
);
CREATE INDEX IF NOT EXISTS idx_event_inbox_source_seq
  ON event_inbox(source, sequence);

CREATE TABLE IF NOT EXISTS event_stream_seq (
  source TEXT PRIMARY KEY,
  last_sequence INTEGER NOT NULL
);
`;

const MIGRATION_V101_SQL = `
CREATE TABLE IF NOT EXISTS event_dlq (
  dlq_id TEXT PRIMARY KEY,
  origin TEXT NOT NULL,
  event_id TEXT NOT NULL,
  consumer_id TEXT,
  type TEXT,
  source TEXT,
  sequence INTEGER,
  target_url TEXT,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_event_dlq_origin ON event_dlq(origin, updated_at);

CREATE TABLE IF NOT EXISTS event_sequence_gaps (
  source TEXT NOT NULL,
  from_seq INTEGER NOT NULL,
  to_seq INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  detected_at INTEGER NOT NULL,
  resolved_at INTEGER,
  PRIMARY KEY (source, from_seq, to_seq)
);

CREATE TABLE IF NOT EXISTS event_source_cursor (
  source TEXT PRIMARY KEY,
  last_acked_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);
`;

interface Subscription {
  pattern: string;
  handler: (event: CloudEvent) => void | Promise<void>;
  consumerId: string;
  maxAttempts: number;
  active: boolean;
}

interface OutboxRow {
  event_id: string;
  type: string;
  source: string;
  subject: string | null;
  sequence: number;
  target_topic: string;
  target_url: string | null;
  payload_json: string;
  next_attempt_at: number;
  attempts: number;
  status: string;
  created_at: number;
}

interface InboxRow {
  consumer_id: string;
  event_id: string;
  source: string | null;
  sequence: number | null;
  status: string;
  attempts: number;
  next_retry_at: number | null;
  last_error: string | null;
  payload_json: string | null;
}

export type GetEventBusHeadersFn = (
  url: string,
  bodyObj: unknown,
) => Record<string, string> | Promise<Record<string, string>>;

export interface EventBusOptions {
  db: EventBusSqliteDb;
  nodeId?: string;
  fetchFn?: typeof fetch;
  /**
   * 远端 ingest 业务入口。提供时由它负责业务处理，成功后本总线才原子提交 Inbox delivered，
   * 不再额外重复 dispatchLocal；未提供时默认派发到本地持久订阅并在成功后 ACK。
   */
  onIngest?: (event: CloudEvent) => void | Promise<void>;
  defaultConsumerId?: string;
  /** 默认远端 Grid peer endpoint 列表（无显式 targetUrl 时取第一个，或使用 targetResolver）。 */
  defaultTargetUrls?: string[];
  /** topic / event.type 到目标 URL 的路由表。 */
  topicTargets?: Record<string, string>;
  targetResolver?: (event: CloudEvent) => string | null | undefined;
  /** 出站 HTTP 签名/鉴权头回调（url 为完整投递 URL，bodyObj 为实际发送对象）。 */
  getRequestHeaders?: GetEventBusHeadersFn;
  /** getRequestHeaders 别名。 */
  signRequest?: GetEventBusHeadersFn;
  /** Outbox 单次 fetch 超时毫秒（默认 10000ms）。 */
  outboxTimeoutMs?: number;
  maxOutboxAttempts?: number;
  /** 本地订阅进入 DLQ 前的最大尝试次数（默认 3）。 */
  inboxMaxAttempts?: number;
  /** 本地订阅失败退避基数毫秒（默认 100ms，指数退避 + ±20% 抖动）。 */
  inboxRetryBaseMs?: number;
  inboxRetryMaxMs?: number;
  /** 外层事务提交等待上限（默认 30s），用于 publish 延迟本地派发。 */
  commitWaitTimeoutMs?: number;
  /** 预留空洞补拉通道（也可在 requestMissingEvents 时传入 url）。 */
  fetchMissingEvents?: (
    source: string,
    ranges: Array<{ fromSeq: number; toSeq: number }>,
  ) => Promise<unknown[]> | unknown[];
}

export interface PublishOptions {
  targetUrl?: string;
  topic?: string;
  targetNodeUrl?: string;
  consumer?: (event: CloudEvent) => void;
  /** 显式要求延迟到外层事务提交后再派发本地订阅（默认自动检测 raw.isTransaction）。 */
  deferUntilCommit?: boolean;
}

export interface SubscribeOptions {
  consumerId?: string;
  /** 覆盖默认最大尝试次数（含首次）。 */
  maxAttempts?: number;
}

export interface FlushOutboxOptions {
  targetUrl?: string;
  limit?: number;
}

export interface FlushOutboxResult {
  attempted: number;
  delivered: number;
  failed: number;
  dlq: number;
}

export interface AutoFlushOptions {
  intervalMs?: number;
  targetUrl?: string;
  consumerId?: string;
}

export interface IngestRemoteResult {
  ok: boolean;
  deliveredEventIds: string[];
  failedEventIds?: string[];
}

export interface DlqEntry {
  id: string;
  origin: 'outbox' | 'inbox';
  eventId: string;
  consumerId: string | null;
  type: string | null;
  source: string | null;
  sequence: number | null;
  targetUrl: string | null;
  event: CloudEvent | null;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DlqFilter {
  id?: string;
  origin?: 'outbox' | 'inbox';
  consumerId?: string;
  eventId?: string;
  type?: string;
  limit?: number;
  offset?: number;
}

export type ReplayDlqFilter = DlqFilter & { all?: boolean };

export interface ReplayDlqResult {
  replayed: number;
  delivered: number;
  failed: number;
  skippedNoSubscriber: number;
}

export interface MissingRange {
  fromSeq: number;
  toSeq: number;
}

/**
 * 基于 SQLite Outbox/Inbox 的事件总线。
 * 铁律：所有 SQLite 读写都在同步 db.tx 内完成；网络 fetch 与业务回调一律在事务外执行。
 *
 * 投递语义诚实说明：
 * - 至少一次投递 + `(consumerId, eventId)` 幂等去重达到逻辑效果一次；业务 handler 成功后才提交 delivered 标记。
 * - 对数据库外部副作用（如外部 HTTP/文件）无法数学上保证恰好一次，业务方应使用 `(consumerId, eventId)` 作为幂等键去重。
 * - 对 PIG 内部 SQLite 业务写，handler 可调用 `withInboxTx(consumerId, eventId, fn)` 将业务写与 Inbox delivered 同事务提交。
 */
export class EventBus {
  private readonly db: EventBusSqliteDb;
  readonly nodeId: string;
  private readonly fetchFn: typeof fetch;
  onIngest?: (event: CloudEvent) => void | Promise<void>;
  private readonly defaultConsumerId: string;
  private readonly defaultTargetUrls: string[];
  private readonly topicTargets: Record<string, string>;
  private readonly targetResolver?: (event: CloudEvent) => string | null | undefined;
  private readonly getRequestHeaders?: GetEventBusHeadersFn;
  private readonly outboxTimeoutMs: number;
  private readonly maxOutboxAttempts: number;
  private readonly inboxMaxAttempts: number;
  private readonly inboxRetryBaseMs: number;
  private readonly inboxRetryMaxMs: number;
  private readonly commitWaitTimeoutMs: number;
  private readonly fetchMissingEvents?: EventBusOptions['fetchMissingEvents'];

  private readonly subscriptions = new Map<string, Subscription>();
  private subSeq = 0;
  private closed = false;
  private autoFlushTimer: NodeJS.Timeout | null = null;
  private autoFlushInFlight = false;
  private autoFlushConsumerId: string | undefined;
  private readonly inFlightDeliveries = new Map<string, Promise<void>>();
  private readonly retryTimers = new Set<NodeJS.Timeout>();
  private txSavepointSeq = 0;

  constructor(opts: EventBusOptions) {
    this.db = opts.db;
    this.nodeId = opts.nodeId ?? `node_${ulid()}`;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.onIngest = opts.onIngest;
    this.defaultConsumerId = opts.defaultConsumerId ?? `remote:${this.nodeId}`;
    this.defaultTargetUrls = (opts.defaultTargetUrls ?? []).map((u) => this.stripTrailingSlash(u));
    this.topicTargets = opts.topicTargets ?? {};
    this.targetResolver = opts.targetResolver;
    this.getRequestHeaders = opts.getRequestHeaders ?? opts.signRequest;
    this.outboxTimeoutMs = Math.max(1, Math.floor(opts.outboxTimeoutMs ?? DEFAULT_OUTBOX_TIMEOUT_MS));
    this.maxOutboxAttempts = Math.max(1, Math.floor(opts.maxOutboxAttempts ?? MAX_OUTBOX_ATTEMPTS));
    this.inboxMaxAttempts = Math.max(1, Math.floor(opts.inboxMaxAttempts ?? DEFAULT_INBOX_MAX_ATTEMPTS));
    this.inboxRetryBaseMs = Math.max(1, Math.floor(opts.inboxRetryBaseMs ?? 100));
    this.inboxRetryMaxMs = Math.max(this.inboxRetryBaseMs, Math.floor(opts.inboxRetryMaxMs ?? 30_000));
    this.commitWaitTimeoutMs = Math.max(50, Math.floor(opts.commitWaitTimeoutMs ?? 30_000));
    this.fetchMissingEvents = opts.fetchMissingEvents;

    // version 100 避开 runtime.db 其他业务迁移版本段；101 增量添加状态列与新表
    this.db.migrate([
      { version: 100, name: 'pig_event_bus_outbox_inbox', sql: MIGRATION_SQL },
      { version: 101, name: 'pig_event_bus_delivery_dlq_gaps', sql: MIGRATION_V101_SQL },
    ]);
    this.ensureInboxColumns();
  }

  private ensureInboxColumns(): void {
    const cols = this.raw.prepare('PRAGMA table_info(event_inbox)').all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    const add = (name: string, ddl: string) => {
      if (!names.has(name)) this.raw.exec(`ALTER TABLE event_inbox ADD COLUMN ${ddl}`);
    };
    this.runTx(() => {
      add('status', `status TEXT NOT NULL DEFAULT 'delivered'`);
      add('attempts', 'attempts INTEGER NOT NULL DEFAULT 0');
      add('next_retry_at', 'next_retry_at INTEGER');
      add('last_error', 'last_error TEXT');
      add('payload_json', 'payload_json TEXT');
      add('updated_at', 'updated_at TEXT');
    });
  }

  private get raw() {
    return this.db.raw;
  }

  /**
   * 事务安全封装：当外层事务已由 SqliteDb.tx 或手动 BEGIN 打开（raw.isTransaction === true）时，
   * 用 SAVEPOINT 嵌套，避免 SqliteDb.depth 未跟踪手动 BEGIN 而重复执行 BEGIN IMMEDIATE 报错。
   */
  private runTx<T>(fn: () => T): T {
    if (!(this.raw as DatabaseSync & { isTransaction?: boolean }).isTransaction) {
      return this.db.tx(fn);
    }
    const sp = `pig_ev_sp_${++this.txSavepointSeq}`;
    this.raw.exec(`SAVEPOINT ${sp}`);
    try {
      const out = fn();
      this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
      return out;
    } catch (err) {
      try {
        this.raw.exec(`ROLLBACK TO SAVEPOINT ${sp}`);
        this.raw.exec(`RELEASE SAVEPOINT ${sp}`);
      } catch {
        /* ignore rollback cleanup */
      }
      throw err;
    }
  }

  private resolveTargetUrl(event: CloudEvent, opts?: PublishOptions): string | null {
    const explicit = opts?.targetUrl ?? opts?.targetNodeUrl;
    if (explicit) return this.stripTrailingSlash(explicit);
    const resolved = this.targetResolver?.(event);
    if (resolved) return this.stripTrailingSlash(resolved);
    const topic = opts?.topic ?? event.type;
    if (this.topicTargets[topic]) return this.stripTrailingSlash(this.topicTargets[topic]);
    for (const [prefix, url] of Object.entries(this.topicTargets)) {
      if (prefix.endsWith('*') && event.type.startsWith(prefix.slice(0, -1))) {
        return this.stripTrailingSlash(url);
      }
    }
    if (this.defaultTargetUrls.length > 0) return this.defaultTargetUrls[0]!;
    return null;
  }

  /**
   * 同步事务内分配每 source 单调递增 sequence 并写 Outbox。
   * - 有远端目标（显式 targetUrl / targetResolver / 路由表 / defaultTargetUrls）：Outbox 落 pending 待投递。
   * - 纯本地事件（无远端目标）：Outbox 落本地已投递状态 local_delivered（不计入 pending 积压），
   *   仍支持后续 flushOutbox({ targetUrl }) 覆盖补发到远端并转 delivered。
   * - 若在外层业务事务内调用，本地订阅延迟到外层事务提交后（通过 isTransaction + Outbox 行仍存在校验回滚）再派发。
   */
  publish(input: CloudEventInput, opts?: PublishOptions): CloudEvent {
    const traceparent = input.traceparent === undefined
      ? createTraceparent()
      : (isValidTraceparent(input.traceparent) ? input.traceparent : createTraceparent());
    const parsed = CloudEventSchema.safeParse({
      ...input,
      traceparent,
      specversion: input.specversion ?? '1.0',
      id: input.id ?? ulid(),
      source: input.source ?? this.nodeId,
      time: input.time ?? new Date().toISOString(),
    });
    if (!parsed.success) {
      throw toPigException(parsed.error);
    }
    const baseEvent = parsed.data;
    const targetUrl = this.resolveTargetUrl(baseEvent, opts);
    const targetTopic = opts?.topic ?? baseEvent.type;
    const now = Date.now();

    const event = this.runTx((): CloudEvent => {
      const seqRow = this.raw
        .prepare('SELECT last_sequence AS lastSequence FROM event_stream_seq WHERE source = ?')
        .get(baseEvent.source) as { lastSequence: number } | undefined;
      const sequence = (seqRow?.lastSequence ?? 0) + 1;
      this.raw
        .prepare(
          `INSERT INTO event_stream_seq(source, last_sequence) VALUES (?, ?)
           ON CONFLICT(source) DO UPDATE SET last_sequence = excluded.last_sequence`,
        )
        .run(baseEvent.source, sequence);

      const withSeq: CloudEvent = CloudEventSchema.parse({ ...baseEvent, sequence });
      this.raw
        .prepare(
          `INSERT INTO event_outbox
             (event_id, type, source, subject, sequence, target_topic, target_url, payload_json, next_attempt_at, attempts, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        )
        .run(
          withSeq.id,
          withSeq.type,
          withSeq.source,
          withSeq.subject ?? null,
          sequence,
          targetTopic,
          targetUrl,
          JSON.stringify(withSeq),
          now,
          targetUrl ? 'pending' : 'local_delivered',
          now,
        );
      return withSeq;
    });

    const runLocal = () => {
      if (this.closed) return;
      // 外层事务若回滚，Outbox 行一并消失，绝不派发本地业务回调。
      const exists = this.raw.prepare('SELECT 1 AS x FROM event_outbox WHERE event_id = ?').get(event.id);
      if (!exists) return;
      if (opts?.consumer) {
        try {
          opts.consumer(event);
        } catch {
          // 调用方一次性回调异常不污染总线
        }
      }
      void this.dispatchLocal(event).catch(() => undefined);
    };

    const isOuterTxOpen = Boolean((this.raw as DatabaseSync & { isTransaction?: boolean }).isTransaction);
    if (opts?.deferUntilCommit || isOuterTxOpen) {
      const startedAt = Date.now();
      const scheduleCheck = (ms: number) => {
        const t = setTimeout(() => {
          this.retryTimers.delete(t);
          poll();
        }, ms);
        this.retryTimers.add(t);
        t.unref?.();
      };
      const poll = () => {
        if (this.closed) return;
        const inTx = Boolean((this.raw as DatabaseSync & { isTransaction?: boolean }).isTransaction);
        if (!inTx) {
          runLocal();
          return;
        }
        if (Date.now() - startedAt < this.commitWaitTimeoutMs) scheduleCheck(5);
      };
      scheduleCheck(0);
    } else {
      queueMicrotask(runLocal);
    }

    return event;
  }

  /** 强制以远端目标写入 Outbox 的入口（跨机事件使用；无可用 targetUrl 时抛 PIG_INVALID_ARGUMENT）。 */
  enqueueRemote(input: CloudEventInput, opts?: PublishOptions & { targetUrl?: string }): CloudEvent {
    const targetUrl =
      opts?.targetUrl ??
      opts?.targetNodeUrl ??
      this.defaultTargetUrls[0] ??
      this.targetResolver?.(input as CloudEvent) ??
      null;
    if (!targetUrl) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'enqueueRemote requires a targetUrl or defaultTargetUrls', {
        retryable: false,
      });
    }
    return this.publish(input, { ...opts, targetUrl });
  }

  subscribe(
    pattern: string,
    handler: (event: CloudEvent) => void | Promise<void>,
    opts?: SubscribeOptions,
  ): () => void {
    const key = `sub_${++this.subSeq}_${ulid()}`;
    const sub: Subscription = {
      pattern,
      handler,
      consumerId: opts?.consumerId ?? `sub:${key}`,
      maxAttempts: Math.max(1, Math.floor(opts?.maxAttempts ?? this.inboxMaxAttempts)),
      active: true,
    };
    this.subscriptions.set(key, sub);
    return () => {
      sub.active = false;
      if (this.subscriptions.get(key) === sub) this.subscriptions.delete(key);
    };
  }

  private matches(pattern: string, type: string): boolean {
    if (pattern === '*' || pattern === '#' || pattern === type) return true;
    if (pattern.endsWith('*')) {
      const prefix = pattern.slice(0, -1);
      return type.startsWith(prefix);
    }
    if (pattern.endsWith('#')) {
      const prefix = pattern.slice(0, -1).replace(/\.$/, '');
      return type === prefix || type.startsWith(`${prefix}.`);
    }
    return false;
  }

  private getInboxRow(consumerId: string, eventId: string): InboxRow | undefined {
    return this.raw
      .prepare('SELECT * FROM event_inbox WHERE consumer_id = ? AND event_id = ?')
      .get(consumerId, eventId) as unknown as InboxRow | undefined;
  }

  private markInboxDeliveredTx(consumerId: string, event: CloudEvent): void {
    const nowIso = new Date().toISOString();
    this.raw
      .prepare(
        `INSERT INTO event_inbox
           (consumer_id, event_id, source, sequence, received_at, status, attempts, next_retry_at, last_error, payload_json, updated_at)
         VALUES (?, ?, ?, ?, ?, 'delivered', 0, NULL, NULL, ?, ?)
         ON CONFLICT(consumer_id, event_id) DO UPDATE SET
           status = 'delivered',
           source = excluded.source,
           sequence = excluded.sequence,
           next_retry_at = NULL,
           last_error = NULL,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(
        consumerId,
        event.id,
        event.source,
        event.sequence ?? 0,
        nowIso,
        JSON.stringify(event),
        nowIso,
      );
    this.raw
      .prepare(`DELETE FROM event_dlq WHERE origin = 'inbox' AND consumer_id = ? AND event_id = ?`)
      .run(consumerId, event.id);
  }

  private ensurePendingInboxTx(sub: Subscription, event: CloudEvent): void {
    const nowIso = new Date().toISOString();
    this.raw
      .prepare(
        `INSERT INTO event_inbox
           (consumer_id, event_id, source, sequence, received_at, status, attempts, next_retry_at, last_error, payload_json, updated_at)
         VALUES (?, ?, ?, ?, ?, 'pending', 0, NULL, NULL, ?, ?)
         ON CONFLICT(consumer_id, event_id) DO UPDATE SET
           status = CASE WHEN event_inbox.status IN ('delivered', 'dlq') THEN event_inbox.status ELSE 'pending' END,
           payload_json = excluded.payload_json,
           updated_at = excluded.updated_at`,
      )
      .run(sub.consumerId, event.id, event.source, event.sequence ?? 0, nowIso, JSON.stringify(event), nowIso);
  }

  private recordDeliveryFailure(sub: Subscription, event: CloudEvent, err: unknown): void {
    const message = err instanceof Error ? err.message : String(err);
    const now = Date.now();
    let scheduleDelay: number | null = null;
    this.runTx(() => {
      const row = this.getInboxRow(sub.consumerId, event.id);
      // 若业务在 withInboxTx 内已提交 delivered，绝不回退成 failed。
      if (row?.status === 'delivered') return;
      const attempts = (row?.attempts ?? 0) + 1;
      if (attempts >= sub.maxAttempts) {
        this.raw
          .prepare(
            `UPDATE event_inbox SET status = 'dlq', attempts = ?, next_retry_at = NULL, last_error = ?, updated_at = ? WHERE consumer_id = ? AND event_id = ?`,
          )
          .run(attempts, message, new Date(now).toISOString(), sub.consumerId, event.id);
        this.upsertDlqTx({
          dlqId: `inbox:${sub.consumerId}:${event.id}`,
          origin: 'inbox',
          eventId: event.id,
          consumerId: sub.consumerId,
          event,
          targetUrl: null,
          attempts,
          lastError: message,
          now,
        });
      } else {
        const baseMs = Math.min(this.inboxRetryMaxMs, this.inboxRetryBaseMs * 2 ** (attempts - 1));
        const delayMs = Math.max(1, Math.round(baseMs * (0.8 + Math.random() * 0.4)));
        const nextAt = now + delayMs;
        this.raw
          .prepare(
            `UPDATE event_inbox SET status = 'failed', attempts = ?, next_retry_at = ?, last_error = ?, updated_at = ? WHERE consumer_id = ? AND event_id = ?`,
          )
          .run(attempts, nextAt, message, new Date(now).toISOString(), sub.consumerId, event.id);
        scheduleDelay = delayMs;
      }
    });

    if (scheduleDelay !== null && sub.active && !this.closed) {
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        if (this.closed || !sub.active) return;
        Promise.resolve(this.deliverSubscription(sub, event)).catch(() => undefined);
      }, scheduleDelay);
      timer.unref?.();
      this.retryTimers.add(timer);
    }
  }

  /**
   * 核心本地投递：不先占 delivered 坑。
   * 先写 pending 行（崩溃重启后 recoverPendingDeliveries 可见）→ 事务外执行 handler → 成功才标 delivered。
   * 同步 handler 同步完成标记与失败记账；异步 handler 返回 Promise。
   */
  private deliverSubscription(sub: Subscription, event: CloudEvent): void | Promise<void> {
    if (this.closed || !sub.active) return;
    const key = `${sub.consumerId}\u0000${event.id}`;
    const existingFlight = this.inFlightDeliveries.get(key);
    if (existingFlight) return existingFlight;

    const before = this.getInboxRow(sub.consumerId, event.id);
    if (before?.status === 'delivered' || before?.status === 'dlq') return;

    try {
      this.runTx(() => this.ensurePendingInboxTx(sub, event));
    } catch {
      return;
    }

    let ret: void | Promise<void>;
    try {
      ret = sub.handler(event);
    } catch (err) {
      this.recordDeliveryFailure(sub, event, err);
      return;
    }

    if (ret && typeof (ret as Promise<void>).then === 'function') {
      const p = Promise.resolve(ret)
        .then(() => {
          this.runTx(() => this.markInboxDeliveredTx(sub.consumerId, event));
        })
        .catch((err: unknown) => {
          this.recordDeliveryFailure(sub, event, err);
        })
        .finally(() => {
          this.inFlightDeliveries.delete(key);
        });
      this.inFlightDeliveries.set(key, p);
      return p;
    }

    try {
      this.runTx(() => this.markInboxDeliveredTx(sub.consumerId, event));
    } catch (err) {
      this.recordDeliveryFailure(sub, event, err);
    }
  }

  private async dispatchLocal(event: CloudEvent): Promise<void> {
    const tasks: Array<void | Promise<void>> = [];
    for (const sub of [...this.subscriptions.values()]) {
      if (this.closed) return;
      if (!this.matches(sub.pattern, event.type)) continue;
      tasks.push(this.deliverSubscription(sub, event));
    }
    await Promise.all(tasks.map((t) => Promise.resolve(t)));
  }

  /**
   * 供内部 SQLite 业务在 handler 内调用：业务写与 Inbox delivered 在同一事务提交，任一步失败整体回滚。
   * 注意：fn 必须同步执行（SqliteDb.tx 禁止 async/Promise）。
   */
  withInboxTx<T>(consumerId: string, eventId: string, fn: () => T): T {
    return this.runTx(() => {
      const out = fn();
      const existing = this.getInboxRow(consumerId, eventId);
      let ev: CloudEvent;
      if (existing?.payload_json) {
        ev = JSON.parse(existing.payload_json) as CloudEvent;
      } else {
        ev = {
          specversion: '1.0',
          id: eventId,
          source: existing?.source ?? 'unknown',
          sequence: existing?.sequence ?? 0,
          type: 'unknown',
          time: new Date().toISOString(),
        };
      }
      this.markInboxDeliveredTx(consumerId, ev);
      return out;
    });
  }

  /** 重启后恢复未完成（pending / failed 且到期）的本地投递；返回已触发的恢复投递数。 */
  async recoverPendingDeliveries(): Promise<number> {
    if (this.closed) return 0;
    const now = Date.now();
    const rows = this.raw
      .prepare(
        `SELECT * FROM event_inbox
         WHERE status IN ('pending', 'failed') AND (next_retry_at IS NULL OR next_retry_at <= ?)
         ORDER BY received_at ASC`,
      )
      .all(now) as unknown as InboxRow[];
    let count = 0;
    const tasks: Array<Promise<void> | void> = [];
    for (const row of rows) {
      // 跳过内部 ingress 记录
      if (row.consumer_id === INGRESS_INBOX_CONSUMER || !row.payload_json) continue;
      let event: CloudEvent;
      try {
        event = CloudEventSchema.parse(JSON.parse(row.payload_json));
      } catch {
        continue;
      }
      for (const sub of [...this.subscriptions.values()]) {
        if (sub.consumerId !== row.consumer_id || !sub.active || !this.matches(sub.pattern, event.type)) continue;
        count++;
        tasks.push(this.deliverSubscription(sub, event));
      }
    }
    await Promise.all(tasks.map((t) => Promise.resolve(t)));
    return count;
  }

  /** 手动重试某条 Inbox 失败记录（即使尚在退避窗口内）。 */
  async retryInbox(consumerId: string, eventId: string): Promise<boolean> {
    const row = this.getInboxRow(consumerId, eventId);
    if (!row || row.status === 'delivered' || !row.payload_json) return false;
    if (row.status === 'dlq') {
      this.runTx(() => {
        this.raw
          .prepare(`UPDATE event_inbox SET status = 'pending', attempts = 0, next_retry_at = 0, last_error = NULL WHERE consumer_id = ? AND event_id = ? AND status = 'dlq'`)
          .run(consumerId, eventId);
      });
    } else {
      this.raw
        .prepare(`UPDATE event_inbox SET next_retry_at = 0 WHERE consumer_id = ? AND event_id = ?`)
        .run(consumerId, eventId);
    }
    const event = JSON.parse(row.payload_json) as CloudEvent;
    for (const sub of this.subscriptions.values()) {
      if (sub.consumerId === consumerId && sub.active && this.matches(sub.pattern, event.type)) {
        await this.deliverSubscription(sub, event);
      }
    }
    return this.getInboxRow(consumerId, eventId)?.status === 'delivered';
  }

  private upsertDlqTx(input: {
    dlqId: string;
    origin: 'outbox' | 'inbox';
    eventId: string;
    consumerId: string | null;
    event: CloudEvent | null;
    targetUrl: string | null;
    attempts: number;
    lastError: string | null;
    now: number;
  }): void {
    this.raw
      .prepare(
        `INSERT INTO event_dlq
           (dlq_id, origin, event_id, consumer_id, type, source, sequence, target_url, payload_json, attempts, last_error, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(dlq_id) DO UPDATE SET
           attempts = excluded.attempts,
           last_error = excluded.last_error,
           payload_json = excluded.payload_json,
           target_url = COALESCE(excluded.target_url, event_dlq.target_url),
           updated_at = excluded.updated_at`,
      )
      .run(
        input.dlqId,
        input.origin,
        input.eventId,
        input.consumerId,
        input.event?.type ?? null,
        input.event?.source ?? null,
        input.event?.sequence ?? null,
        input.targetUrl,
        input.event ? JSON.stringify(input.event) : '{}',
        input.attempts,
        input.lastError,
        input.now,
        input.now,
      );
  }

  private syncOutboxDlqTable(): void {
    const rows = this.raw.prepare(`SELECT * FROM event_outbox WHERE status = 'dlq'`).all() as unknown as OutboxRow[];
    if (rows.length === 0) return;
    this.runTx(() => {
      for (const r of rows) {
        const exists = this.raw.prepare('SELECT 1 FROM event_dlq WHERE dlq_id = ?').get(`outbox:${r.event_id}`);
        if (exists) continue;
        let ev: CloudEvent | null = null;
        try {
          ev = JSON.parse(r.payload_json) as CloudEvent;
        } catch {
          ev = null;
        }
        this.upsertDlqTx({
          dlqId: `outbox:${r.event_id}`,
          origin: 'outbox',
          eventId: r.event_id,
          consumerId: null,
          event: ev,
          targetUrl: r.target_url,
          attempts: r.attempts,
          lastError: 'Outbox delivery attempts exhausted or expired',
          now: r.created_at || Date.now(),
        });
      }
    });
  }

  /**
   * 投递 Outbox 待发送事件到远端 `<targetUrl>/v1/events:ingest`。
   * 单批 ≤100 条；收到合法 deliveredEventIds ACK 后才在 tx 内标 delivered；
   * 超时（AbortSignal.timeout + Promise.race 双保险）/网络错误/非 2xx/ok:false 正常释放单飞锁并指数退避，
   * 超最大次数或超 24h 转 DLQ。
   */
  async flushOutbox(
    optsOrFetch?: FlushOutboxOptions | typeof fetch,
  ): Promise<FlushOutboxResult> {
    const opts: FlushOutboxOptions =
      typeof optsOrFetch === 'function' ? {} : (optsOrFetch ?? {});
    const fetchFn = typeof optsOrFetch === 'function' ? optsOrFetch : this.fetchFn;
    const limit = Math.max(1, Math.min(MAX_OUTBOX_BATCH, Math.floor(opts.limit ?? MAX_OUTBOX_BATCH)));
    const now = Date.now();
    const overrideTarget = opts.targetUrl ? this.stripTrailingSlash(opts.targetUrl) : undefined;

    const rows = this.raw
      .prepare(
        overrideTarget
          ? `SELECT * FROM event_outbox
             WHERE next_attempt_at <= ? AND (status = 'pending' OR (status = 'local_delivered' AND target_url IS NULL))
             ORDER BY created_at ASC, sequence ASC LIMIT ?`
          : `SELECT * FROM event_outbox WHERE status = 'pending' AND next_attempt_at <= ? AND target_url IS NOT NULL
             ORDER BY created_at ASC, sequence ASC LIMIT ?`,
      )
      .all(now, limit) as unknown as OutboxRow[];

    const result: FlushOutboxResult = { attempted: rows.length, delivered: 0, failed: 0, dlq: 0 };
    if (rows.length === 0) return result;

    const groups = new Map<string, OutboxRow[]>();
    for (const row of rows) {
      const base = overrideTarget ?? (row.target_url ? this.stripTrailingSlash(row.target_url) : undefined);
      if (!base) continue;
      const list = groups.get(base) ?? [];
      list.push(row);
      groups.set(base, list);
    }

    for (const [baseUrl, batch] of groups) {
      const payloadEvents = batch.map((r) => JSON.parse(r.payload_json) as CloudEvent);
      const url = `${baseUrl}/v1/events:ingest`;
      const bodyObj: Record<string, unknown> = { events: payloadEvents };
      if (this.autoFlushConsumerId) bodyObj.consumerId = this.autoFlushConsumerId;
      const bodyText = JSON.stringify(bodyObj);

      let ackIds: string[] | null = null;
      let lastErr: string | null = null;
      try {
        const extraHeaders = this.getRequestHeaders ? await this.getRequestHeaders(url, bodyObj) : {};
        const baseHeaders: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
        const sources = new Set(payloadEvents.map((e) => e.source));
        if (sources.size === 1) baseHeaders['x-pig-source'] = [...sources][0]!;
        if (payloadEvents.length === 1 && payloadEvents[0]?.sequence !== undefined) {
          baseHeaders['x-pig-sequence'] = String(payloadEvents[0].sequence);
        }
        const ac = new AbortController();
        let timer: NodeJS.Timeout | undefined;
        const timeoutPromise = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            try {
              ac.abort(new Error(`Outbox timeout after ${this.outboxTimeoutMs}ms`));
            } catch {
              /* ignore */
            }
            reject(
              new PigException('PIG_TIMEOUT', `Outbox fetch timed out after ${this.outboxTimeoutMs}ms`, {
                retryable: true,
              }),
            );
          }, this.outboxTimeoutMs);
          timer.unref?.();
        });
        try {
          const res = await Promise.race([
            fetchFn(url, {
              method: 'POST',
              headers: baseHeaders,
              body: bodyText,
              signal: ac.signal,
            }),
            timeoutPromise,
          ]);
          if (res.ok) {
            const body = (await res.json()) as {
              ok?: unknown;
              deliveredEventIds?: unknown;
              result?: { deliveredEventIds?: unknown };
            };
            const rawIds = body?.deliveredEventIds ?? body?.result?.deliveredEventIds;
            if (Array.isArray(rawIds) && body?.ok !== false) {
              ackIds = rawIds.filter((x): x is string => typeof x === 'string');
            } else if (body?.ok === false && Array.isArray(rawIds)) {
              // 部分成功且 ok:false：仅确认 deliveredEventIds 中的成功项，未确认项继续重试
              ackIds = rawIds.filter((x): x is string => typeof x === 'string');
            } else {
              lastErr = 'Remote returned ok:false or invalid ACK body';
            }
          } else {
            lastErr = `HTTP ${res.status}`;
          }
        } finally {
          if (timer) clearTimeout(timer);
        }
      } catch (err) {
        ackIds = null;
        lastErr = err instanceof Error ? err.message : String(err);
      }

      if (ackIds !== null) {
        const ackSet = new Set(ackIds);
        const ackedRows = batch.filter((r) => ackSet.has(r.event_id));
        const unackedRows = batch.filter((r) => !ackSet.has(r.event_id));
        if (ackedRows.length > 0) {
          this.runTx(() => {
            const stmt = this.raw.prepare(
              `UPDATE event_outbox SET status = 'delivered', target_url = COALESCE(target_url, ?), attempts = attempts + 1 WHERE event_id = ? AND status IN ('pending', 'local_delivered', 'delivered')`,
            );
            for (const r of ackedRows) stmt.run(baseUrl, r.event_id);
          });
          result.delivered += ackedRows.length;
        }
        if (unackedRows.length > 0) {
          const stats = this.applyRetryBackoff(unackedRows, lastErr ?? 'Event not acknowledged in deliveredEventIds');
          result.failed += stats.failed;
          result.dlq += stats.dlq;
        }
      } else {
        const stats = this.applyRetryBackoff(batch, lastErr ?? 'Outbox delivery failed');
        result.failed += stats.failed;
        result.dlq += stats.dlq;
      }
    }

    return result;
  }

  private applyRetryBackoff(rows: OutboxRow[], lastError: string): { failed: number; dlq: number } {
    const now = Date.now();
    let failed = 0;
    let dlq = 0;
    this.runTx(() => {
      const updateStmt = this.raw.prepare(
        `UPDATE event_outbox SET attempts = ?, next_attempt_at = ?, status = ? WHERE event_id = ?`,
      );
      for (const row of rows) {
        const nextAttempts = row.attempts + 1;
        const createdAt = row.created_at || now;
        const expired = now - createdAt > MAX_OUTBOX_AGE_MS;
        if (nextAttempts > this.maxOutboxAttempts || expired) {
          updateStmt.run(nextAttempts, now, 'dlq', row.event_id);
          const ev = JSON.parse(row.payload_json) as CloudEvent;
          this.upsertDlqTx({
            dlqId: `outbox:${row.event_id}`,
            origin: 'outbox',
            eventId: row.event_id,
            consumerId: null,
            event: ev,
            targetUrl: row.target_url,
            attempts: nextAttempts,
            lastError,
            now,
          });
          dlq++;
        } else {
          // (1, 2, 4, 8...) 秒指数退避，封顶 1 小时，±20% 随机抖动
          const baseMs = Math.min(3600_000, 1000 * 2 ** row.attempts);
          const jitteredMs = Math.round(baseMs * (0.8 + Math.random() * 0.4));
          updateStmt.run(nextAttempts, now + jitteredMs, 'pending', row.event_id);
          failed++;
        }
      }
    });
    return { failed, dlq };
  }

  /**
   * 远端事件接收入口（供 POST /v1/events:ingest 使用）。
   * - 幂等去重：按真实订阅 `sub.consumerId` 及内部固定 ingress 键去重，外部任意更换 consumerId 不会重复执行业务。
   * - 仅当 onIngest（若配置）或本地匹配订阅执行成功后才原子写入 delivered Inbox 并放入 deliveredEventIds；
   *   失败项不进入 deliveredEventIds，返回 ok:false / failedEventIds（若全部失败则 ok:false），发送方 Outbox 会重试。
   * - 同步 handler/onIngest 同步返回结果对象；含异步 handler 时返回 Promise<IngestRemoteResult>（HTTP/H2 入口 await 兼容）。
   */
  ingestRemote(events: unknown[], consumerId?: string): IngestRemoteResult;
  ingestRemote(
    events: unknown[],
    consumerId?: string,
  ): IngestRemoteResult | Promise<IngestRemoteResult> {
    if (!Array.isArray(events)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'events must be an array', { retryable: false });
    }
    const cid = consumerId ?? this.defaultConsumerId;
    const validEvents: CloudEvent[] = [];
    const seenInBatch = new Set<string>();
    for (const rawEvent of events) {
      const parsed = CloudEventSchema.safeParse(rawEvent);
      if (!parsed.success) continue;
      if (seenInBatch.has(parsed.data.id)) continue;
      seenInBatch.add(parsed.data.id);
      validEvents.push(parsed.data);
    }

    const runOneSync = (ev: CloudEvent): { ok: boolean; async?: Promise<boolean> } => {
      const alreadyIngress = this.getInboxRow(INGRESS_INBOX_CONSUMER, ev.id)?.status === 'delivered';
      const cidDelivered = this.getInboxRow(cid, ev.id)?.status === 'delivered';
      if (alreadyIngress && (cidDelivered || !this.onIngest)) {
        if (!cidDelivered) this.runTx(() => this.markInboxDeliveredTx(cid, ev));
        return { ok: true };
      }

      if (this.onIngest) {
        // 若另一个 consumerId 已让 ingress 业务完成，直接补记本 cid 的 delivered 并 ACK，不重复执行 onIngest。
        if (alreadyIngress) {
          this.runTx(() => this.markInboxDeliveredTx(cid, ev));
          return { ok: true };
        }
        try {
          const ret = this.onIngest(ev);
          if (ret && typeof (ret as Promise<void>).then === 'function') {
            const p = Promise.resolve(ret)
              .then(() => {
                this.runTx(() => {
                  this.markInboxDeliveredTx(INGRESS_INBOX_CONSUMER, ev);
                  this.markInboxDeliveredTx(cid, ev);
                });
                this.updateSequenceCursorAfterDelivery(ev.source);
                return true;
              })
              .catch(() => {
                this.recordIngressFailure(cid, ev);
                return false;
              });
            return { ok: false, async: p };
          }
          this.runTx(() => {
            this.markInboxDeliveredTx(INGRESS_INBOX_CONSUMER, ev);
            this.markInboxDeliveredTx(cid, ev);
          });
          this.updateSequenceCursorAfterDelivery(ev.source);
          return { ok: true };
        } catch {
          this.recordIngressFailure(cid, ev);
          return { ok: false };
        }
      }

      // 未配置 onIngest：走受控本地持久订阅派发（按 sub.consumerId 去重，不额外执行第二遍业务）。
      const matched = [...this.subscriptions.values()].filter(
        (s) => s.active && this.matches(s.pattern, ev.type),
      );
      if (matched.length === 0) {
        this.runTx(() => {
          this.markInboxDeliveredTx(INGRESS_INBOX_CONSUMER, ev);
          this.markInboxDeliveredTx(cid, ev);
        });
        this.updateSequenceCursorAfterDelivery(ev.source);
        return { ok: true };
      }

      const results = matched.map((sub) => this.deliverSubscription(sub, ev));
      const allDeliveredSync = () =>
        matched.every((sub) => this.getInboxRow(sub.consumerId, ev.id)?.status === 'delivered');
      if (results.some((r) => r && typeof (r as Promise<void>).then === 'function')) {
        const p = Promise.all(results.map((r) => Promise.resolve(r))).then(() => {
          const ok = allDeliveredSync();
          if (ok) {
            this.runTx(() => {
              this.markInboxDeliveredTx(INGRESS_INBOX_CONSUMER, ev);
              this.markInboxDeliveredTx(cid, ev);
            });
            this.updateSequenceCursorAfterDelivery(ev.source);
          } else {
            this.recordIngressFailure(cid, ev);
          }
          return ok;
        });
        return { ok: false, async: p };
      }
      const ok = allDeliveredSync();
      if (ok) {
        this.runTx(() => {
          this.markInboxDeliveredTx(INGRESS_INBOX_CONSUMER, ev);
          this.markInboxDeliveredTx(cid, ev);
        });
        this.updateSequenceCursorAfterDelivery(ev.source);
      } else {
        this.recordIngressFailure(cid, ev);
      }
      return { ok };
    };

    const deliveredEventIds: string[] = [];
    const failedEventIds: string[] = [];
    let pendingChain: Promise<void> | null = null;

    const finishOne = (ev: CloudEvent, ok: boolean) => {
      if (ok) deliveredEventIds.push(ev.id);
      else failedEventIds.push(ev.id);
    };

    for (const ev of validEvents) {
      if (pendingChain) {
        pendingChain = pendingChain.then(
          () =>
            new Promise<void>((resolve) => {
              const r = runOneSync(ev);
              if (r.async) void r.async.then((ok) => { finishOne(ev, ok); resolve(); });
              else { finishOne(ev, r.ok); resolve(); }
            }),
        );
        continue;
      }
      const r = runOneSync(ev);
      if (r.async) {
        pendingChain = r.async.then((ok) => { finishOne(ev, ok); });
      } else {
        finishOne(ev, r.ok);
      }
    }

    const buildResult = (): IngestRemoteResult => ({
      ok: failedEventIds.length === 0,
      deliveredEventIds: [...deliveredEventIds],
      ...(failedEventIds.length > 0 ? { failedEventIds: [...failedEventIds] } : {}),
    });

    // 更新序号空洞记录（基于已到达/已持久化事件，不因单批内乱序产生假缺口）
    const afterAll = () => {
      for (const ev of validEvents) this.detectAndRecordSequenceGap(ev.source);
    };

    if (pendingChain) {
      return pendingChain.then(() => {
        afterAll();
        return buildResult();
      });
    }
    afterAll();
    return buildResult();
  }

  /** 始终异步等待全部业务完成后返回的 ingest 入口，供明确需要 Promise 的调用方使用。 */
  async ingestRemoteAsync(events: unknown[], consumerId?: string): Promise<IngestRemoteResult> {
    return Promise.resolve(this.ingestRemote(events, consumerId));
  }

  private recordIngressFailure(cid: string, ev: CloudEvent): void {
    const nowIso = new Date().toISOString();
    // 不标 delivered；若已有 delivered 行（历史已成功但重投 onIngest 未发生则不会走到这）保留成功态。
    this.raw
      .prepare(
        `INSERT INTO event_inbox
           (consumer_id, event_id, source, sequence, received_at, status, attempts, next_retry_at, last_error, payload_json, updated_at)
         VALUES (?, ?, ?, ?, ?, 'failed', 1, ?, 'ingest handler failed', ?, ?)
         ON CONFLICT(consumer_id, event_id) DO UPDATE SET
           status = CASE WHEN event_inbox.status = 'delivered' THEN 'delivered' ELSE 'failed' END,
           attempts = CASE WHEN event_inbox.status = 'delivered' THEN event_inbox.attempts ELSE event_inbox.attempts + 1 END,
           last_error = CASE WHEN event_inbox.status = 'delivered' THEN event_inbox.last_error ELSE 'ingest handler failed' END,
           updated_at = excluded.updated_at`,
      )
      .run(cid, ev.id, ev.source, ev.sequence ?? 0, nowIso, Date.now() + 1000, JSON.stringify(ev), nowIso);
  }

  private updateSequenceCursorAfterDelivery(source: string): void {
    if (!source) return;
    this.runTx(() => {
      const cur = this.raw.prepare('SELECT last_acked_seq FROM event_source_cursor WHERE source = ?').get(source) as
        | { last_acked_seq: number }
        | undefined;
      let next = cur?.last_acked_seq ?? 0;
      // 计算从 lastAcked+1 起的连续已持久化区间（以 Inbox 已接收记录为准）
      while (true) {
        const row = this.raw
          .prepare(`SELECT 1 AS x FROM event_inbox WHERE source = ? AND sequence = ? AND status = 'delivered' LIMIT 1`)
          .get(source, next + 1);
        if (!row) break;
        next++;
      }
      const maxRow = this.raw
        .prepare(`SELECT COALESCE(MAX(sequence), 0) AS m FROM event_inbox WHERE source = ?`)
        .get(source) as { m: number };
      const lastAcked = Math.max(cur?.last_acked_seq ?? 0, next);
      if (!cur || lastAcked !== cur.last_acked_seq) {
        this.raw
          .prepare(
            `INSERT INTO event_source_cursor(source, last_acked_seq, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(source) DO UPDATE SET last_acked_seq = excluded.last_acked_seq, updated_at = excluded.updated_at`,
          )
          .run(source, lastAcked, Date.now());
      }
      void maxRow;
      this.resolveGapsUpToTx(source, lastAcked);
    });
  }

  private resolveGapsUpToTx(source: string, lastAcked: number): void {
    const open = this.raw
      .prepare(`SELECT from_seq, to_seq FROM event_sequence_gaps WHERE source = ? AND status = 'open'`)
      .all(source) as unknown as Array<{ from_seq: number; to_seq: number }>;
    for (const g of open) {
      if (g.to_seq <= lastAcked) {
        this.raw
          .prepare(
            `UPDATE event_sequence_gaps SET status = 'resolved', resolved_at = ? WHERE source = ? AND from_seq = ? AND to_seq = ?`,
          )
          .run(Date.now(), source, g.from_seq, g.to_seq);
      } else if (g.from_seq <= lastAcked) {
        this.raw
          .prepare(
            `UPDATE event_sequence_gaps SET status = 'resolved', resolved_at = ? WHERE source = ? AND from_seq = ? AND to_seq = ?`,
          )
          .run(Date.now(), source, g.from_seq, g.to_seq);
      }
    }
  }

  private detectAndRecordSequenceGap(source: string): void {
    if (!source) return;
    const cur = this.raw.prepare('SELECT last_acked_seq FROM event_source_cursor WHERE source = ?').get(source) as
      | { last_acked_seq: number }
      | undefined;
    const lastAcked = cur?.last_acked_seq ?? 0;
    const maxRow = this.raw
      .prepare(`SELECT COALESCE(MAX(sequence), 0) AS m FROM event_inbox WHERE source = ? AND status = 'delivered'`)
      .get(source) as { m: number };
    const maxSeen = Number(maxRow.m ?? 0);
    const missing = maxSeen > lastAcked ? this.getMissingRanges(source, lastAcked + 1, maxSeen) : [];
    this.runTx(() => {
      this.raw.prepare('DELETE FROM event_sequence_gaps WHERE source = ?').run(source);
      const ins = this.raw.prepare(
        `INSERT INTO event_sequence_gaps(source, from_seq, to_seq, status, detected_at) VALUES (?, ?, ?, 'open', ?)`,
      );
      const now = Date.now();
      for (const r of missing) ins.run(source, r.fromSeq, r.toSeq, now);
    });
  }

  getLastAckedSeq(source: string): number {
    const row = this.raw.prepare('SELECT last_acked_seq FROM event_source_cursor WHERE source = ?').get(source) as
      | { last_acked_seq: number }
      | undefined;
    return Number(row?.last_acked_seq ?? 0);
  }

  /** 记录 source+sequence 序号缺口 [fromSeq, toSeq]（持久化到 event_sequence_gaps）。 */
  recordSequenceGap(source: string, fromSeq: number, toSeq?: number): { source: string; fromSeq: number; toSeq: number } {
    const from = Math.max(1, Math.floor(fromSeq));
    const to = Math.max(from, Math.floor(toSeq ?? fromSeq));
    if (!source || !Number.isFinite(from)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'recordSequenceGap requires valid source and fromSeq', {
        retryable: false,
      });
    }
    this.runTx(() => {
      const open = this.raw
        .prepare(`SELECT from_seq, to_seq FROM event_sequence_gaps WHERE source = ? AND status = 'open' ORDER BY from_seq ASC`)
        .all(source) as unknown as Array<{ from_seq: number; to_seq: number }>;
      const combined = [...open.map((g) => ({ fromSeq: g.from_seq, toSeq: g.to_seq })), { fromSeq: from, toSeq: to }]
        .sort((a, b) => a.fromSeq - b.fromSeq);
      const merged: Array<{ fromSeq: number; toSeq: number }> = [];
      for (const g of combined) {
        const last = merged[merged.length - 1];
        if (last && g.fromSeq <= last.toSeq + 1) last.toSeq = Math.max(last.toSeq, g.toSeq);
        else merged.push({ ...g });
      }
      this.raw.prepare('DELETE FROM event_sequence_gaps WHERE source = ?').run(source);
      const ins = this.raw.prepare(
        `INSERT INTO event_sequence_gaps(source, from_seq, to_seq, status, detected_at) VALUES (?, ?, ?, 'open', ?)`,
      );
      const now = Date.now();
      for (const m of merged) ins.run(source, m.fromSeq, m.toSeq, now);
    });
    return { source, fromSeq: from, toSeq: to };
  }

  /**
   * 查询 [fromSeq, toSeq] 内尚未在 Inbox 成功交付的序号区间（供断线空洞补拉）。
   * 返回压缩后的连续缺失区间列表 [{ fromSeq, toSeq }]。
   */
  getMissingRanges(source: string, fromSeq: number, toSeq: number): MissingRange[] {
    const from = Math.max(1, Math.floor(fromSeq));
    const to = Math.floor(toSeq);
    if (to < from) return [];
    const rows = this.raw
      .prepare(
        `SELECT DISTINCT sequence FROM event_inbox
         WHERE source = ? AND sequence BETWEEN ? AND ? AND status = 'delivered'`,
      )
      .all(source, from, to) as Array<{ sequence: number }>;
    const present = new Set(rows.map((r) => Number(r.sequence)));
    const ranges: MissingRange[] = [];
    let curStart: number | null = null;
    for (let s = from; s <= to; s++) {
      if (!present.has(s)) {
        if (curStart === null) curStart = s;
      } else if (curStart !== null) {
        ranges.push({ fromSeq: curStart, toSeq: s - 1 });
        curStart = null;
      }
    }
    if (curStart !== null) ranges.push({ fromSeq: curStart, toSeq: to });
    return ranges;
  }

  /** 列出持久化的序号缺口记录（诊断/主动补拉调度用）。 */
  listSequenceGaps(source?: string): Array<{ source: string; fromSeq: number; toSeq: number; status: string }> {
    const rows = source
      ? this.raw
          .prepare(`SELECT source, from_seq, to_seq, status FROM event_sequence_gaps WHERE source = ? AND status = 'open' ORDER BY from_seq`)
          .all(source)
      : this.raw
          .prepare(`SELECT source, from_seq, to_seq, status FROM event_sequence_gaps WHERE status = 'open' ORDER BY source, from_seq`)
          .all();
    return (rows as Array<{ source: string; from_seq: number; to_seq: number; status: string }>).map((r) => ({
      source: r.source,
      fromSeq: Number(r.from_seq),
      toSeq: Number(r.to_seq),
      status: r.status,
    }));
  }

  /** 发布端导出本地已发布序列区间事件（供远端补拉接口或点对点补偿使用）。 */
  getPublishedRange(source: string, fromSeq: number, toSeq: number): CloudEvent[] {
    const rows = this.raw
      .prepare(`SELECT payload_json FROM event_outbox WHERE source = ? AND sequence BETWEEN ? AND ? ORDER BY sequence ASC`)
      .all(source, fromSeq, toSeq) as Array<{ payload_json: string }>;
    return rows.map((r) => JSON.parse(r.payload_json) as CloudEvent);
  }

  /**
   * 主动请求补拉缺失区间：
   * 1) 优先从本地 Outbox 发布日志补回并 ingest（本机重排/测试场景）；
   * 2) 若注入 fetchMissingEvents 或指定 url/targetUrl，则从远端补拉后走 ingestRemote 持久化与去重。
   */
  async requestMissingEvents(
    source: string,
    opts?: { fromSeq?: number; toSeq?: number; url?: string; targetUrl?: string; consumerId?: string },
  ): Promise<{ requested: number; ranges: MissingRange[]; deliveredEventIds: string[] }> {
    const gaps = this.listSequenceGaps(source).filter((g) => g.source === source);
    const ranges: MissingRange[] = opts?.fromSeq !== undefined && opts?.toSeq !== undefined
      ? [{ fromSeq: opts.fromSeq, toSeq: opts.toSeq }]
      : gaps.map((g) => ({ fromSeq: g.fromSeq, toSeq: g.toSeq }));
    if (ranges.length === 0 && opts?.fromSeq !== undefined) {
      ranges.push({ fromSeq: opts.fromSeq, toSeq: opts.toSeq ?? opts.fromSeq });
    }

    const collected = new Map<string, CloudEvent>();
    for (const r of ranges) {
      for (const ev of this.getPublishedRange(source, r.fromSeq, r.toSeq)) {
        collected.set(ev.id, ev);
      }
    }

    const remoteBase = opts?.url ?? opts?.targetUrl;
    if (ranges.length > 0 && (this.fetchMissingEvents || remoteBase)) {
      try {
        const fetched = this.fetchMissingEvents
          ? await this.fetchMissingEvents(source, ranges)
          : await this.fetchRemoteMissing(remoteBase!, source, ranges);
        for (const item of fetched) {
          const parsed = CloudEventSchema.safeParse(item);
          if (parsed.success) collected.set(parsed.data.id, parsed.data);
        }
      } catch {
        // 拉取失败保留 open 缺口供后续重试
      }
    }

    const events = [...collected.values()];
    const ack = events.length > 0 ? await Promise.resolve(this.ingestRemote(events, opts?.consumerId)) : { deliveredEventIds: [] as string[] };
    // 重新推进游标并清理已补齐缺口
    this.updateSequenceCursorAfterDelivery(source);
    this.detectAndRecordSequenceGap(source);
    const remaining = this.listSequenceGaps(source);
    void remaining;
    return { requested: events.length, ranges, deliveredEventIds: ack.deliveredEventIds };
  }

  private async fetchRemoteMissing(
    baseUrl: string,
    source: string,
    ranges: MissingRange[],
  ): Promise<unknown[]> {
    const url = `${this.stripTrailingSlash(baseUrl)}/v1/events:missing`;
    const bodyObj = { source, ranges };
    const extra = this.getRequestHeaders ? await this.getRequestHeaders(url, bodyObj) : {};
    const res = await this.fetchFn(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...extra },
      body: JSON.stringify(bodyObj),
      signal: AbortSignal.timeout(this.outboxTimeoutMs),
    });
    if (!res.ok) return [];
    const body = (await res.json()) as { events?: unknown[]; result?: { events?: unknown[] } };
    return body?.events ?? body?.result?.events ?? [];
  }

  getPendingCount(): number {
    const row = this.raw
      .prepare(`SELECT COUNT(*) AS count FROM event_outbox WHERE status = 'pending'`)
      .get() as { count: number };
    return Number(row.count);
  }

  getDlqCount(): number {
    this.syncOutboxDlqTable();
    const row = this.raw.prepare('SELECT COUNT(*) AS count FROM event_dlq').get() as { count: number };
    return Number(row.count);
  }

  /** 返回 DLQ 条目详情（Outbox 投递死信与 Inbox 业务消费死信统一可查）。 */
  listDlq(opts?: DlqFilter): DlqEntry[] {
    this.syncOutboxDlqTable();
    const conds: string[] = [];
    const args: Array<string | number> = [];
    if (opts?.origin) {
      conds.push('origin = ?');
      args.push(opts.origin);
    }
    if (opts?.consumerId) {
      conds.push('consumer_id = ?');
      args.push(opts.consumerId);
    }
    if (opts?.eventId) {
      conds.push('event_id = ?');
      args.push(opts.eventId);
    }
    if (opts?.id) {
      conds.push('dlq_id = ?');
      args.push(opts.id);
    }
    if (opts?.type) {
      conds.push('type = ?');
      args.push(opts.type);
    }
    const where = conds.length > 0 ? `WHERE ${conds.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(10_000, Math.floor(opts?.limit ?? 500)));
    const offset = Math.max(0, Math.floor(opts?.offset ?? 0));
    const rows = this.raw
      .prepare(`SELECT * FROM event_dlq ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset) as unknown as Array<Record<string, unknown>>;
    return rows.map((r) => {
      let ev: CloudEvent | null = null;
      try {
        ev = CloudEventSchema.parse(JSON.parse(String(r.payload_json)));
      } catch {
        ev = null;
      }
      return {
        id: String(r.dlq_id),
        origin: r.origin === 'inbox' ? 'inbox' : 'outbox',
        eventId: String(r.event_id),
        consumerId: r.consumer_id === null || r.consumer_id === undefined ? null : String(r.consumer_id),
        type: r.type === null || r.type === undefined ? null : String(r.type),
        source: r.source === null || r.source === undefined ? null : String(r.source),
        sequence: r.sequence === null || r.sequence === undefined ? null : Number(r.sequence),
        targetUrl: r.target_url === null || r.target_url === undefined ? null : String(r.target_url),
        event: ev,
        attempts: Number(r.attempts ?? 0),
        lastError: r.last_error === null || r.last_error === undefined ? null : String(r.last_error),
        createdAt: Number(r.created_at ?? 0),
        updatedAt: Number(r.updated_at ?? 0),
      };
    });
  }

  /**
   * 重放 DLQ：重置 attempts=0、清出 event_dlq，并立即触发重投（Outbox 走 flushOutbox，Inbox 重新派发给活跃订阅）。
   * 支持传 dlq id 字符串（如 `outbox:<eventId>` 或 `inbox:<consumerId>:<eventId>`）、eventId 字符串或 DlqFilter 过滤。
   */
  async replayDlq(idOrFilter?: string | ReplayDlqFilter): Promise<ReplayDlqResult> {
    this.syncOutboxDlqTable();
    let filter: ReplayDlqFilter = {};
    let limit = 10_000;
    let offset = 0;
    if (typeof idOrFilter === 'string') {
      if (!idOrFilter.trim()) throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq id string must be non-empty', { retryable: false });
      const exact = this.listDlq({ limit: 10_000 }).find(
        (e) => e.id === idOrFilter || e.eventId === idOrFilter,
      );
      if (exact) {
        filter = {
          eventId: exact.eventId,
          ...(exact.consumerId !== null && exact.consumerId !== undefined ? { consumerId: exact.consumerId } : {}),
          origin: exact.origin,
        };
      } else {
        filter = { eventId: idOrFilter };
      }
    } else if (idOrFilter !== undefined && idOrFilter !== null) {
      if (typeof idOrFilter !== 'object' || Array.isArray(idOrFilter)) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq filter must be an object or dlq/event id string', { retryable: false });
      }
      const allowedKeys = new Set(['id', 'origin', 'consumerId', 'eventId', 'type', 'limit', 'offset', 'all']);
      for (const k of Object.keys(idOrFilter)) {
        if (!allowedKeys.has(k)) {
          throw new PigException('PIG_INVALID_ARGUMENT', `Unknown replayDlq filter key: ${k}`, { retryable: false });
        }
      }
      if (idOrFilter.origin !== undefined && idOrFilter.origin !== 'outbox' && idOrFilter.origin !== 'inbox') {
        throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq origin must be outbox or inbox', { retryable: false });
      }
      for (const sk of ['id', 'consumerId', 'eventId', 'type'] as const) {
        const v = idOrFilter[sk];
        if (v !== undefined && (typeof v !== 'string' || !v)) {
          throw new PigException('PIG_INVALID_ARGUMENT', `replayDlq ${sk} must be a non-empty string`, { retryable: false });
        }
      }
      if (idOrFilter.limit !== undefined) {
        if (!Number.isInteger(idOrFilter.limit) || idOrFilter.limit < 1 || idOrFilter.limit > 10_000) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq limit must be an integer in 1..10000', { retryable: false });
        }
        limit = idOrFilter.limit;
      }
      if (idOrFilter.offset !== undefined) {
        if (!Number.isInteger(idOrFilter.offset) || idOrFilter.offset < 0) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq offset must be a non-negative integer', { retryable: false });
        }
        offset = idOrFilter.offset;
      }
      const hasTarget = ['id', 'origin', 'consumerId', 'eventId', 'type'].some((k) => {
        const v = (idOrFilter as Record<string, unknown>)[k];
        return typeof v === 'string' && v.length > 0;
      });
      if (!hasTarget && idOrFilter.all !== true) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq requires an explicit id/filter field or explicit all:true for bulk replay', { retryable: false });
      }
      filter = { ...idOrFilter };
    } else {
      throw new PigException('PIG_INVALID_ARGUMENT', 'replayDlq requires explicit filter/id or { all: true } (no implicit full DLQ replay)', { retryable: false });
    }

    const { id, type, ...restFilter } = filter;
    const listOpts: DlqFilter = { ...restFilter, limit, offset };
    if (id) listOpts.id = id;
    if (type) listOpts.type = type;
    const entries = this.listDlq(listOpts);
    const result: ReplayDlqResult = { replayed: 0, delivered: 0, failed: 0, skippedNoSubscriber: 0 };
    const outboxIds: string[] = [];
    const inboxTasks: Array<Promise<void>> = [];

    // Precompute active matching subscriptions before mutating any inbox/DLQ row.
    const inboxPlan = entries
      .filter((e) => e.origin === 'inbox' && e.consumerId && e.event)
      .map((entry) => {
        const ev = entry.event!;
        const subs = [...this.subscriptions.values()].filter(
          (s) => s.consumerId === entry.consumerId && s.active && this.matches(s.pattern, ev.type),
        );
        return { entry, ev, subs };
      });
    const dispatchableIds = new Set(
      inboxPlan.filter((p) => p.subs.length > 0).map((p) => p.entry.id),
    );

    this.runTx(() => {
      for (const entry of entries) {
        if (entry.origin === 'outbox') {
          this.raw.prepare('DELETE FROM event_dlq WHERE dlq_id = ?').run(entry.id);
          this.raw
            .prepare(
              `UPDATE event_outbox SET status = 'pending', attempts = 0, next_attempt_at = ? WHERE event_id = ?`,
            )
            .run(Date.now(), entry.eventId);
          outboxIds.push(entry.eventId);
        } else if (entry.consumerId && dispatchableIds.has(entry.id)) {
          // Keep the event_dlq row until delivery succeeds: markInboxDeliveredTx deletes it atomically on ACK,
          // so a failed redelivery or crash never loses the DLQ audit record.
          this.raw
            .prepare(
              `UPDATE event_inbox SET status = 'pending', attempts = 0, next_retry_at = ?, last_error = NULL WHERE consumer_id = ? AND event_id = ?`,
            )
            .run(Date.now(), entry.consumerId, entry.eventId);
        }
      }
    });

    result.replayed = outboxIds.length + dispatchableIds.size;
    result.skippedNoSubscriber = inboxPlan.length - dispatchableIds.size;

    if (outboxIds.length > 0) {
      await this.flushOutbox({});
      for (const id of outboxIds) {
        const row = this.getOutboxRow(id);
        if (row?.status === 'delivered') result.delivered++;
        else result.failed++;
      }
    }

    for (const { entry, ev, subs } of inboxPlan) {
      if (!dispatchableIds.has(entry.id)) continue;
      inboxTasks.push(
        (async () => {
          await Promise.all(subs.map((s) => Promise.resolve(this.deliverSubscription(s, ev))));
          if (this.getInboxRow(entry.consumerId!, ev.id)?.status === 'delivered') result.delivered++;
          else result.failed++;
        })(),
      );
    }
    await Promise.all(inboxTasks);
    return result;
  }

  /** 仅供测试/诊断查询某条 outbox 状态。 */
  getOutboxRow(eventId: string): Record<string, unknown> | undefined {
    return this.raw.prepare('SELECT * FROM event_outbox WHERE event_id = ?').get(eventId) as
      | Record<string, unknown>
      | undefined;
  }

  /** 查询 Inbox 投递状态行（诊断与测试断言用）。 */
  getInboxRowStatus(consumerId: string, eventId: string): Record<string, unknown> | undefined {
    return this.getInboxRow(consumerId, eventId) as unknown as Record<string, unknown> | undefined;
  }

  /**
   * 启动后台自动 Outbox 投递（默认 3000ms，unref 定时器不阻止进程退出，单飞防重入）。
   */
  startAutoFlush(opts: AutoFlushOptions = {}): () => void {
    this.stopAutoFlush();
    this.closed = false;
    const intervalMs = Math.max(10, Math.floor(opts.intervalMs ?? 3000));
    const targetUrl = opts.targetUrl ? this.stripTrailingSlash(opts.targetUrl) : undefined;
    this.autoFlushConsumerId = opts.consumerId;

    const tick = (): void => {
      if (this.closed || this.autoFlushInFlight) return;
      this.autoFlushInFlight = true;
      Promise.resolve()
        .then(() => this.flushOutbox(targetUrl ? { targetUrl } : {}))
        .catch((err: unknown) => {
          const msg = err instanceof Error ? err.message : String(err);
          console.warn(`[pig-events] autoFlush error: ${msg}`);
        })
        .finally(() => {
          this.autoFlushInFlight = false;
        });
    };

    tick();
    this.autoFlushTimer = setInterval(tick, intervalMs);
    this.autoFlushTimer.unref?.();
    return () => this.stopAutoFlush();
  }

  stopAutoFlush(): void {
    if (this.autoFlushTimer) {
      clearInterval(this.autoFlushTimer);
      this.autoFlushTimer = null;
    }
  }

  close(): void {
    this.closed = true;
    this.stopAutoFlush();
    for (const t of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    this.subscriptions.clear();
  }

  private stripTrailingSlash(url: string): string {
    return url.replace(/\/+$/, '');
  }
}
