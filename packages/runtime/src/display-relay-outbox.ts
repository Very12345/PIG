import { PigException } from '@pig/contract';
import type { SqliteDb } from '@pig/storage';
import { validateDisplayRelayBaseUrl, type DisplayDocumentRelayAction } from './display-peer-relay.js';

export interface DisplayRelayOutboxRecord {
  id: string;
  peerBaseUrl: string;
  allowInsecureHttp: boolean;
  action: DisplayDocumentRelayAction;
  body: Record<string, unknown>;
  status: 'pending' | 'delivered' | 'failed' | 'dead';
  attempts: number;
  maxAttempts: number;
  nextAttemptAt: number;
  lastError: string | null;
  lastErrorCode: string | null;
  createdAt: string;
  updatedAt: string;
  deliveredAt: string | null;
}

export interface DisplayRelayFlushResult {
  attempted: number;
  delivered: number;
  retryScheduled: number;
  failedTerminal: number;
  deadLettered: number;
  remainingPending: number;
  results: Array<{ id: string; outcome: string; status: string; errorCode?: string }>;
}

const VALID_ACTIONS = new Set(['open', 'patch', 'replace', 'close']);

export class DisplayPeerRelayOutbox {
  private readonly db: SqliteDb;
  private inflightFlush: Promise<DisplayRelayFlushResult> | null = null;
  private readonly send: (
    peerBaseUrl: string,
    action: DisplayDocumentRelayAction,
    body: Record<string, unknown>,
    opts: { allowInsecureHttp: boolean },
  ) => Promise<unknown>;

  constructor(opts: {
    db: SqliteDb;
    send: DisplayPeerRelayOutbox['send'];
  }) {
    if (!opts?.db || typeof opts.send !== 'function') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'DisplayPeerRelayOutbox requires db and send callback', { retryable: false });
    }
    this.db = opts.db;
    this.send = opts.send;
    this.db.raw.exec(`
      CREATE TABLE IF NOT EXISTS display_relay_outbox (
        id TEXT PRIMARY KEY,
        peer_base_url TEXT NOT NULL,
        allow_insecure_http INTEGER NOT NULL DEFAULT 0,
        action TEXT NOT NULL,
        body_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        max_attempts INTEGER NOT NULL DEFAULT 5,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        backoff_base_ms INTEGER NOT NULL DEFAULT 5000,
        last_error TEXT,
        last_error_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        delivered_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_display_relay_outbox_status_next ON display_relay_outbox(status, next_attempt_at);
    `);
  }

  enqueue(
    peerBaseUrl: string,
    action: string,
    body: Record<string, unknown>,
    opts?: { allowInsecureHttp?: boolean; maxAttempts?: number; backoffBaseMs?: number },
  ): { id: string; status: 'pending' } {
    const allowInsecure = opts?.allowInsecureHttp === true;
    validateDisplayRelayBaseUrl(peerBaseUrl, allowInsecure); // throws PIG_INVALID_ARGUMENT on bad URL before insert
    if (!VALID_ACTIONS.has(action)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Invalid relay action '${String(action)}'`, { retryable: false });
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'relay body must be an object', { retryable: false });
    }
    const maxAttempts = opts?.maxAttempts !== undefined ? opts.maxAttempts : 5;
    if (!Number.isInteger(maxAttempts) || maxAttempts < 1 || maxAttempts > 20) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'maxAttempts must be an integer in 1..20', { retryable: false });
    }
    const backoffBaseMs = opts?.backoffBaseMs !== undefined ? opts.backoffBaseMs : 5_000;
    if (!Number.isInteger(backoffBaseMs) || backoffBaseMs < 10 || backoffBaseMs > 600_000) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'backoffBaseMs must be an integer in 10..600000', { retryable: false });
    }

    const id = `drel_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const act = action as DisplayDocumentRelayAction;
    // Insert row synchronously
    this.db.raw
      .prepare(`INSERT INTO display_relay_outbox
        (id, peer_base_url, allow_insecure_http, action, body_json, status, attempts, max_attempts, next_attempt_at, backoff_base_ms, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, 'pending', 0, ?, ?, ?, ?, ?)`)
      .run(
        id,
        peerBaseUrl.trim().replace(/\/+$/, ''),
        allowInsecure ? 1 : 0,
        act,
        JSON.stringify(body),
        maxAttempts,
        nowMs, // first attempt eligible immediately unless backoff scheduled after a failure
        backoffBaseMs,
        nowIso,
        nowIso,
      );
    return { id, status: 'pending' };
  }

  private rowToRecord(r: any): DisplayRelayOutboxRecord {
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(String(r.body_json || '{}')); } catch { body = {}; }
    return {
      id: String(r.id),
      peerBaseUrl: String(r.peer_base_url),
      allowInsecureHttp: Number(r.allow_insecure_http) === 1,
      action: r.action as DisplayDocumentRelayAction,
      body,
      status: r.status as DisplayRelayOutboxRecord['status'],
      attempts: Number(r.attempts ?? 0),
      maxAttempts: Number(r.max_attempts ?? 5),
      nextAttemptAt: Number(r.next_attempt_at ?? 0),
      lastError: r.last_error !== null && r.last_error !== undefined ? String(r.last_error) : null,
      lastErrorCode: r.last_error_code !== null && r.last_error_code !== undefined ? String(r.last_error_code) : null,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
      deliveredAt: r.delivered_at ? String(r.delivered_at) : null,
    };
  }

  get(id: string): DisplayRelayOutboxRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM display_relay_outbox WHERE id = ?').get(String(id));
    return row ? this.rowToRecord(row) : null;
  }

  list(opts?: { status?: string; limit?: number }): DisplayRelayOutboxRecord[] {
    const limit = Math.max(1, Math.min(500, Math.floor(opts?.limit ?? 100)));
    const rows = opts?.status
      ? this.db.raw.prepare('SELECT * FROM display_relay_outbox WHERE status = ? ORDER BY created_at ASC, rowid ASC LIMIT ?').all(String(opts.status), limit)
      : this.db.raw.prepare('SELECT * FROM display_relay_outbox ORDER BY created_at ASC, rowid ASC LIMIT ?').all(limit);
    return rows.map((r) => this.rowToRecord(r));
  }

  /**
   * Explicit manual flush (never runs automatically in background). Retryable network/upstream errors back off
   * exponentially until maxAttempts then become 'dead'; non-retryable semantic errors (409 PIG_CONFLICT, 400, 401/403)
   * park immediately as terminal 'failed' (never blind-retry or overwrite peer edits).
   */
  flush(opts?: { limit?: number; force?: boolean }): Promise<DisplayRelayFlushResult> {
    // Single-flight: concurrent flush() callers share one in-flight pass so the same pending rows are never
    // selected and sent twice concurrently (a stale second send failing with 409 must never overwrite a delivered row).
    if (this.inflightFlush) return this.inflightFlush;
    const p = this.flushInner(opts).finally(() => {
      if (this.inflightFlush === p) this.inflightFlush = null;
    });
    this.inflightFlush = p;
    return p;
  }

  private async flushInner(opts?: { limit?: number; force?: boolean }): Promise<DisplayRelayFlushResult> {
    const limit = Math.max(1, Math.min(100, Math.floor(opts?.limit ?? 20)));
    const force = opts?.force === true;
    const now = Date.now();
    const dueRows = force
      ? this.db.raw.prepare("SELECT * FROM display_relay_outbox WHERE status = 'pending' ORDER BY created_at ASC, rowid ASC LIMIT ?").all(limit)
      : this.db.raw.prepare("SELECT * FROM display_relay_outbox WHERE status = 'pending' AND next_attempt_at <= ? ORDER BY next_attempt_at ASC, rowid ASC LIMIT ?").all(now, limit);

    let delivered = 0;
    let retryScheduled = 0;
    let failedTerminal = 0;
    let deadLettered = 0;
    const results: Array<{ id: string; outcome: string; status: string; errorCode?: string }> = [];

    for (const r of dueRows) {
      const rec = this.rowToRecord(r);
      const backoffRow = this.db.raw.prepare('SELECT backoff_base_ms FROM display_relay_outbox WHERE id = ?').get(rec.id) as { backoff_base_ms?: number };
      const backoffBase = Number(backoffRow?.backoff_base_ms ?? 5_000);
      try {
        await this.send(rec.peerBaseUrl, rec.action, rec.body, { allowInsecureHttp: rec.allowInsecureHttp });
        const doneIso = new Date().toISOString();
        this.db.raw
          .prepare("UPDATE display_relay_outbox SET status='delivered', attempts = attempts + 1, last_error = NULL, last_error_code = NULL, updated_at = ?, delivered_at = ? WHERE id = ?")
          .run(doneIso, doneIso, rec.id);
        delivered++;
        results.push({ id: rec.id, outcome: 'delivered', status: 'delivered' });
      } catch (err: any) {
        const attempts = rec.attempts + 1;
        const code = typeof err?.code === 'string' ? err.code : undefined;
        const nonRetryable = err?.retryable === false || code === 'PIG_CONFLICT' || code === 'PIG_INVALID_ARGUMENT' || code === 'PIG_UNAUTHENTICATED' || code === 'PIG_FORBIDDEN';
        const msg = String(err?.message || err || 'relay failed').slice(0, 300);
        const iso = new Date().toISOString();
        if (nonRetryable) {
          this.db.raw
            .prepare("UPDATE display_relay_outbox SET status='failed', attempts = ?, last_error = ?, last_error_code = ?, updated_at = ? WHERE id = ?")
            .run(attempts, msg, code ?? 'PIG_UPSTREAM_ERROR', iso, rec.id);
          failedTerminal++;
          results.push({ id: rec.id, outcome: 'failed_non_retryable', status: 'failed', ...(code ? { errorCode: code } : {}) });
        } else if (attempts >= rec.maxAttempts) {
          this.db.raw
            .prepare("UPDATE display_relay_outbox SET status='dead', attempts = ?, last_error = ?, last_error_code = ?, updated_at = ? WHERE id = ?")
            .run(attempts, msg, code ?? 'PIG_UPSTREAM_ERROR', iso, rec.id);
          deadLettered++;
          results.push({ id: rec.id, outcome: 'dead_letter', status: 'dead', ...(code ? { errorCode: code } : {}) });
        } else {
          const backoffMs = Math.min(10 * 60_000, backoffBase * Math.pow(2, attempts - 1));
          const nextAt = Date.now() + backoffMs;
          this.db.raw
            .prepare("UPDATE display_relay_outbox SET status='pending', attempts = ?, next_attempt_at = ?, last_error = ?, last_error_code = ?, updated_at = ? WHERE id = ?")
            .run(attempts, nextAt, msg, code ?? 'PIG_UPSTREAM_ERROR', iso, rec.id);
          retryScheduled++;
          results.push({ id: rec.id, outcome: 'retry_scheduled', status: 'pending', ...(code ? { errorCode: code } : {}) });
        }
      }
    }

    const pendingRow = this.db.raw.prepare("SELECT COUNT(*) AS c FROM display_relay_outbox WHERE status = 'pending'").get() as { c?: number };
    return {
      attempted: dueRows.length,
      delivered,
      retryScheduled,
      failedTerminal,
      deadLettered,
      remainingPending: Number(pendingRow?.c ?? 0),
      results,
    };
  }
}
