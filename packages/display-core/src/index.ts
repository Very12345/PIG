import { applyDisplayDocumentOps, DisplayDocumentSchema, DisplayDocumentMimeSchema, MAX_DOCUMENT_CONTENT_CHARS } from './documents.js';
import type { DisplayDocument, DisplayDocumentPatchOp, DisplayDocumentMime } from './documents.js';
export type { DisplayDocument, DisplayDocumentPatchOp, DisplayDocumentMime } from './documents.js';
export { DisplayDocumentSchema, DisplayDocumentPatchOpSchema, applyDisplayDocumentOps, MAX_DOCUMENT_CONTENT_CHARS } from './documents.js';
import { randomUUID, createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { z } from 'zod';

export const NotificationCardSchema = z
  .object({
    notificationId: z.string(),
    title: z.string(),
    body: z.string(),
    category: z.string(),
    priority: z.enum(['low', 'normal', 'high', 'urgent']),
    actions: z
      .array(
        z
          .object({
            id: z.string(),
            label: z.string(),
            actionType: z.string(),
            payload: z.unknown().optional(),
          })
          .passthrough(),
      )
      .optional(),
    createdAt: z.string(),
    expiresAt: z.string().optional(),
    sourceRef: z.string().optional(),
    petHint: z
      .object({
        mood: z.string().optional(),
        action: z.string().optional(),
        bubbleText: z.string().optional(),
      })
      .optional(),
  })
  .passthrough();

export type NotificationCard = z.infer<typeof NotificationCardSchema>;

export interface PetStateEvent {
  kind: 'mood' | 'animation' | 'bubble' | 'pose';
  value: string;
  durationMs?: number;
  payload?: Record<string, unknown>;
}

export type PetActionCommand = PetStateEvent;

export interface PetAdapter {
  setMood?(mood: string, durationMs?: number): unknown;
  playMotion?(action: string, durationMs?: number): unknown;
  showBubble?(text: string, durationMs?: number): unknown;
  handleCommand?(cmd: PetActionCommand): unknown;
  reportState?(state: unknown): unknown;
  [key: string]: unknown;
}

export interface UiEvent {
  type: string;
  data: unknown;
  createdAt: string;
  targetScreens: string[];
}

export interface DisplayCoreOptions {
  db?: SqliteDb | any;
  dataDir?: string;
  events?: any;
  routine?: any;
  policy?: any;
  quietHours?: { start: string; end: string };
  activeScreens?: string[];
  actionHandlers?: Record<string, (ctx: any) => unknown>;
  onAction?: (ctx: any) => unknown;
  permissionResolver?: (ctx: any) => unknown;
  osNotifier?: (input: { notificationId: string; title: string; body: string; priority: string; category: string }) => Promise<boolean> | boolean;
}

function parseHHmm(value: string | undefined, fallbackH: number, fallbackM: number) {
  const m = typeof value === 'string' ? value.match(/^(\d{1,2}):(\d{2})/) : null;
  if (!m) return { hour: fallbackH, minute: fallbackM };
  return { hour: Number(m[1]), minute: Number(m[2]) };
}

function isLocalQuietHours(date: Date, qh: { start: string; end: string }): boolean {
  const s = parseHHmm(qh.start, 23, 0);
  const e = parseHHmm(qh.end, 8, 0);
  const start = s.hour * 60 + s.minute;
  const end = e.hour * 60 + e.minute;
  if (start === end) return false;
  const cur = date.getHours() * 60 + date.getMinutes();
  return start > end ? cur >= start || cur < end : cur >= start && cur < end;
}

export class DisplayCore {
  readonly id = 'display-core';
  readonly dependsOn: readonly string[] = [];
  readonly db: SqliteDb;
  readonly uiEvents: UiEvent[] = [];
  quietHours: { start: string; end: string };
  activeScreens: string[];

  private readonly events?: any;
  private readonly routine?: any;
  private readonly policy?: any;
  private readonly ownsDb: boolean;
  private readonly subscribers = new Set<(event: UiEvent) => void>();
  private readonly broadcastEvents = new WeakSet<UiEvent>();
  private readonly actionHandlers = new Map<string, (ctx: any) => unknown>();
  private readonly onAction?: (ctx: any) => unknown;
  private permissionResolver?: (ctx: any) => unknown;
  private petAdapter: PetAdapter | null = null;
  private readonly osNotifier?: DisplayCoreOptions['osNotifier'];

  constructor(opts: DisplayCoreOptions = {}) {
    this.quietHours = opts.quietHours ? { ...opts.quietHours } : { start: '23:00', end: '08:00' };
    this.activeScreens = Array.isArray(opts.activeScreens) ? [...opts.activeScreens] : [];
    this.events = opts.events;
    this.routine = opts.routine;
    this.policy = opts.policy;
    this.onAction = opts.onAction;
    this.permissionResolver = opts.permissionResolver;
    this.osNotifier = opts.osNotifier;
    if (opts.actionHandlers) {
      for (const [k, fn] of Object.entries(opts.actionHandlers)) {
        if (typeof fn === 'function') this.actionHandlers.set(k, fn);
      }
    }

    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      const dir = opts.dataDir ?? path.join(os.tmpdir(), `pig-display-${randomUUID()}`);
      this.db = new SqliteDb(path.join(dir, 'display.db'));
      this.ownsDb = true;
    }

    this.db.migrate([
      {
        version: 7100,
        name: 'display_core_tables',
        sql: `
CREATE TABLE IF NOT EXISTS display_notifications (
  notification_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  category TEXT NOT NULL,
  priority TEXT NOT NULL,
  status TEXT NOT NULL,
  channel TEXT NOT NULL,
  card_json TEXT NOT NULL,
  read INTEGER NOT NULL DEFAULT 0,
  os_notification INTEGER NOT NULL DEFAULT 0,
  active_screens_json TEXT NOT NULL DEFAULT '[]',
  created_at TEXT NOT NULL,
  expires_at TEXT,
  source_ref TEXT
);
CREATE INDEX IF NOT EXISTS idx_display_notifications_created ON display_notifications(created_at DESC);
CREATE TABLE IF NOT EXISTS ui_event_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  type TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  target_screens_json TEXT NOT NULL DEFAULT '[]'
);
`,
      },
      {
        version: 7101,
        name: 'display_documents_table',
        sql: `
CREATE TABLE IF NOT EXISTS display_documents (
  document_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  content TEXT NOT NULL,
  rev INTEGER NOT NULL,
  status TEXT NOT NULL,
  target_screens_json TEXT NOT NULL DEFAULT '[]',
  source_node_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_display_documents_updated ON display_documents(updated_at DESC);
`,
      },
    ]);
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  setActiveScreens(screens: string[]): void {
    this.activeScreens = [...screens];
  }

  setQuietHours(qh: { start: string; end: string }): void {
    this.quietHours = { ...qh };
  }

  registerActionHandler(actionType: string, handler: (ctx: any) => unknown): void {
    this.actionHandlers.set(actionType, handler);
  }

  setPermissionResolver(fn: (ctx: any) => unknown): void {
    this.permissionResolver = fn;
  }

  emitUiEvent(type: string, data: unknown, opts?: { targetScreens?: string[]; broadcast?: boolean }): UiEvent {
    const event: UiEvent = {
      type,
      data,
      createdAt: new Date().toISOString(),
      targetScreens: opts?.targetScreens ?? [...this.activeScreens],
    };
    const isBroadcast = opts?.broadcast ?? (!Array.isArray(opts?.targetScreens) || opts!.targetScreens!.length === 0);
    if (isBroadcast) this.broadcastEvents.add(event);
    this.uiEvents.push(event);
    if (this.uiEvents.length > 2000) this.uiEvents.splice(0, this.uiEvents.length - 2000);
    this.db.raw
      .prepare('INSERT INTO ui_event_log (type, data_json, created_at, target_screens_json) VALUES (?, ?, ?, ?)')
      .run(type, JSON.stringify(data ?? null), Date.now(), JSON.stringify(event.targetScreens));
    for (const handler of [...this.subscribers]) {
      try {
        handler(event);
      } catch {
        // one faulty UI subscriber must not break others
      }
    }
    return event;
  }

  subscribeUi(handler: (event: UiEvent) => void, opts?: { screenId?: string } | string): () => void {
    const screenId = typeof opts === 'string' ? opts : opts?.screenId;
    const filtered = screenId
      ? (ev: UiEvent) => {
          if (this.broadcastEvents.has(ev) || !Array.isArray(ev.targetScreens) || ev.targetScreens.length === 0 || ev.targetScreens.includes(screenId)) {
            handler(ev);
          }
        }
      : (ev: UiEvent) => {
          if (this.broadcastEvents.has(ev) || !Array.isArray(ev.targetScreens) || ev.targetScreens.length === 0) {
            handler(ev);
          }
        };
    this.subscribers.add(filtered);
    return () => {
      this.subscribers.delete(filtered);
    };
  }

  getUiEventLog(limit = 100): Array<{ type: string; data: any; createdAt: string; targetScreens: string[]; seq: number }> {
    const safeLimit = Math.max(1, Math.min(1000, Number(limit) || 100));
    const rows = this.db.raw
      .prepare('SELECT seq, type, data_json, created_at, target_screens_json FROM ui_event_log ORDER BY seq DESC LIMIT ?')
      .all(safeLimit) as any[];
    return rows.reverse().map((r) => ({
      seq: Number(r.seq),
      type: String(r.type),
      data: JSON.parse(String(r.data_json)),
      createdAt: new Date(Number(r.created_at)).toISOString(),
      targetScreens: JSON.parse(String(r.target_screens_json || '[]')),
    }));
  }

  async sendNotification(input: any) {
    if (!input || typeof input.title !== 'string' || typeof input.body !== 'string') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'sendNotification requires title and body');
    }
    const nowMs = input.now !== undefined ? Number(input.now) : Date.now();
    const category = input.category || 'general';
    const urgency =
      input.urgency ??
      (input.emergency === true
        ? 'emergency'
        : input.priority === 'low'
          ? 'low'
          : input.priority === 'high' || input.priority === 'urgent'
            ? 'high'
            : 'normal');
    const priority =
      input.priority && ['low', 'normal', 'high', 'urgent'].includes(input.priority)
        ? input.priority
        : urgency === 'emergency'
          ? 'urgent'
          : 'normal';

    let channel = 'popup';
    let decisionReason: string | undefined;
    if (this.routine && typeof this.routine.evaluateProactive === 'function') {
      const decision = await this.routine.evaluateProactive({
        category,
        title: input.title,
        body: input.body,
        urgency,
        deadlineAt: input.expiresAt ?? input.deadlineAt,
        now: nowMs,
      });
      channel = decision?.channel ?? 'popup';
      decisionReason = decision?.reason;
    } else if (urgency !== 'emergency' && isLocalQuietHours(new Date(nowMs), this.quietHours)) {
      channel = 'inbox_badge';
      decisionReason = 'quiet_hours';
    }

    const isPopup = channel === 'popup';
    const status = isPopup ? 'delivered_popup' : 'inbox_only';
    const osNotificationRequested = isPopup;
    const notificationId = input.notificationId || `ntf_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const explicitTargets = Array.isArray(input.targetScreens)
      ? input.targetScreens.map(String)
      : (Array.isArray(input.activeScreens) ? input.activeScreens.map(String) : undefined);
    const isBroadcastTargets = !explicitTargets || explicitTargets.length === 0;
    const targetScreens = explicitTargets ?? [...this.activeScreens];

    let osNotification = false;
    if (isPopup && this.osNotifier) {
      try {
        osNotification = Boolean(await this.osNotifier({ notificationId, title: input.title, body: input.body, priority, category }));
      } catch {
        osNotification = false;
      }
    }
    const deliveredChannel = isPopup ? (osNotification ? 'popup+os_notification' : 'ui_popup') : channel;

    const rawCard: Record<string, unknown> = {
      notificationId,
      title: input.title,
      body: input.body,
      category,
      priority,
      createdAt: input.createdAt || new Date(nowMs).toISOString(),
    };
    if (Array.isArray(input.actions)) rawCard.actions = input.actions;
    if (input.expiresAt) rawCard.expiresAt = input.expiresAt;
    if (input.sourceRef) rawCard.sourceRef = input.sourceRef;
    if (input.petHint) rawCard.petHint = input.petHint;
    if (input.permissionRequest) rawCard.permissionRequest = input.permissionRequest;

    const card = NotificationCardSchema.parse(rawCard) as Record<string, any>;

    this.db.raw
      .prepare(
        `INSERT INTO display_notifications
         (notification_id, title, body, category, priority, status, channel, card_json, read, os_notification, active_screens_json, created_at, expires_at, source_ref)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(notification_id) DO UPDATE SET
           title = excluded.title, body = excluded.body, category = excluded.category, priority = excluded.priority,
           status = excluded.status, channel = excluded.channel, card_json = excluded.card_json,
           os_notification = excluded.os_notification, active_screens_json = excluded.active_screens_json`,
      )
      .run(
        notificationId,
        card.title,
        card.body,
        card.category,
        card.priority,
        status,
        channel,
        JSON.stringify(card),
        osNotification ? 1 : 0,
        JSON.stringify(targetScreens),
        card.createdAt,
        card.expiresAt ?? null,
        card.sourceRef ?? null,
      );

    const result = {
      ...card,
      status,
      channel,
      osNotification,
      osNotificationRequested,
      deliveredChannel,
      read: false,
      activeScreens: targetScreens,
      ...(decisionReason ? { decisionReason } : {}),
    };

    if (isPopup) {
      this.emitUiEvent('notification.popup', result, { targetScreens, broadcast: isBroadcastTargets });
      this.publishEvent('ai.pig.display.notification', notificationId, result);
    } else {
      this.emitUiEvent('notification.inbox', { notificationId, status, channel, category, title: card.title }, { targetScreens, broadcast: isBroadcastTargets });
    }

    return result;
  }

  private publishEvent(type: string, subject: string, data: unknown): void {
    if (!this.events || typeof this.events.publish !== 'function') return;
    try {
      const r = this.events.publish({ type, source: 'pig/display-core', subject, data });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      // optional event bus must never break UI flow
    }
  }

  private mapRowToNotification(row: any) {
    const card = JSON.parse(String(row.card_json || '{}'));
    return {
      ...card,
      notificationId: String(row.notification_id),
      status: String(row.status),
      channel: String(row.channel),
      osNotification: Number(row.os_notification) === 1,
      osNotificationRequested: String(row.channel) === 'popup',
      deliveredChannel: Number(row.os_notification) === 1 ? 'popup+os_notification' : (String(row.channel) === 'popup' ? 'ui_popup' : String(row.channel)),
      read: Number(row.read) === 1,
      activeScreens: JSON.parse(String(row.active_screens_json || '[]')),
    };
  }

  getInbox(filter?: { unreadOnly?: boolean; limit?: number }) {
    const unreadOnly = Boolean(filter?.unreadOnly);
    const limit = filter?.limit !== undefined ? Math.max(0, Number(filter.limit)) : 100;
    const rows = (
      unreadOnly
        ? this.db.raw
            .prepare('SELECT * FROM display_notifications WHERE read = 0 ORDER BY created_at DESC, rowid DESC LIMIT ?')
            .all(limit)
        : this.db.raw
            .prepare('SELECT * FROM display_notifications ORDER BY created_at DESC, rowid DESC LIMIT ?')
            .all(limit)
    ) as any[];
    return rows.map((r) => this.mapRowToNotification(r));
  }

  getNotification(notificationId: string) {
    const row = this.db.raw.prepare('SELECT * FROM display_notifications WHERE notification_id = ?').get(notificationId);
    return row ? this.mapRowToNotification(row) : undefined;
  }

  markRead(notificationId: string): boolean {
    const res = this.db.raw
      .prepare('UPDATE display_notifications SET read = 1 WHERE notification_id = ?')
      .run(notificationId) as any;
    return Number(res?.changes ?? 0) > 0;
  }

  markUnread(notificationId: string): void {
    this.db.raw.prepare('UPDATE display_notifications SET read = 0 WHERE notification_id = ?').run(notificationId);
  }

  async actOnNotification(notificationId: string, actionId: string) {
    const row = this.db.raw.prepare('SELECT * FROM display_notifications WHERE notification_id = ?').get(notificationId) as any;
    if (!row) {
      throw new PigException('PIG_NOT_FOUND', `Notification not found: ${notificationId}`);
    }
    const card = JSON.parse(String(row.card_json || '{}'));
    const actions = Array.isArray(card.actions) ? card.actions : [];
    const action =
      actions.find((a: any) => a.id === actionId) ?? actions.find((a: any) => a.actionType === actionId);
    if (!action) {
      throw new PigException('PIG_NOT_FOUND', `Action ${actionId} not found on notification ${notificationId}`);
    }

    const ctx = { notificationId, actionId: action.id, action, payload: action.payload, notification: card };
    let result: unknown;
    const handler =
      this.actionHandlers.get(String(action.actionType)) ??
      this.actionHandlers.get(String(action.id)) ??
      (card.category === 'permission' ? this.actionHandlers.get('permission_decision') : undefined);

    const hasHandler = Boolean(handler || (card.category === 'permission' && this.permissionResolver) || this.onAction);
    if (!hasHandler) {
      return {
        ok: false,
        reason: 'no_action_handler',
        notificationId,
        actionId: action.id,
        actionType: action.actionType,
        payload: action.payload ?? null,
      };
    }

    if (handler) {
      result = await handler(ctx);
    } else if (card.category === 'permission' && this.permissionResolver) {
      result = await this.permissionResolver(ctx);
    } else if (this.onAction) {
      result = await this.onAction(ctx);
    }

    this.markRead(notificationId);
    this.emitUiEvent('notification.action', {
      notificationId,
      actionId: action.id,
      actionType: action.actionType,
      payload: action.payload ?? null,
    });

    const payloadObj =
      action.payload && typeof action.payload === 'object' && !Array.isArray(action.payload)
        ? action.payload
        : {};
    return {
      ok: true,
      notificationId,
      actionId: action.id,
      actionType: action.actionType,
      payload: action.payload ?? null,
      result,
      ...payloadObj,
    };
  }

  async requestPermissionCard(req: {
    taskId?: string;
    interruptId: string;
    capability: string;
    target: string;
    summary: string;
    riskFactors?: string[];
  }) {
    const notificationId = `perm_${randomUUID().replace(/-/g, '').slice(0, 18)}`;
    const riskText =
      req.riskFactors && req.riskFactors.length > 0 ? `\n风险因素：${req.riskFactors.join('；')}` : '';
    const decisions: Array<{ key: string; label: string }> = [
      { key: 'approve_once', label: '批准一次' },
      { key: 'approve_task', label: '本任务内批准' },
      { key: 'approve_persistent', label: '持久批准' },
      { key: 'deny', label: '拒绝' },
    ];
    const actions = decisions.map((d) => ({
      id: d.key,
      label: d.label,
      actionType: d.key,
      payload: {
        decision: d.key,
        permissionDecision: d.key,
        interruptId: req.interruptId,
        taskId: req.taskId,
        capability: req.capability,
        target: req.target,
      },
    }));

    return this.sendNotification({
      notificationId,
      title: `权限审批请求：${req.capability}`,
      body: `${req.summary}\n目标：${req.target}${riskText}`,
      category: 'permission',
      priority: 'high',
      actions,
      sourceRef: req.interruptId,
      permissionRequest: req,
      petHint: { mood: 'attentive', action: 'wave', bubbleText: '有一个操作需要你的授权' },
    });
  }

  async resolvePermissionCard(notificationId: string, decision: string, permitTicket?: string) {
    return this.actOnNotification(notificationId, decision).then(async (res) => {
      if (permitTicket && res.payload && typeof res.payload === 'object') {
        return { ...res, permitTicket };
      }
      return res;
    });
  }

  private mapDocumentRow(row: any): DisplayDocument {
    const content = String(row.content);
    return DisplayDocumentSchema.parse({
      documentId: String(row.document_id),
      title: String(row.title),
      mimeType: row.mime_type,
      content,
      contentSha256: createHash('sha256').update(content, 'utf8').digest('hex'),
      rev: Number(row.rev),
      status: row.status,
      targetScreens: JSON.parse(String(row.target_screens_json || '[]')),
      ...(row.source_node_id !== null && row.source_node_id !== undefined ? { sourceNodeId: String(row.source_node_id) } : {}),
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    });
  }

  private normalizeDocScreens(screens?: string[]): string[] {
    if (screens === undefined) return [];
    if (!Array.isArray(screens) || screens.length > 32 || screens.some((s) => typeof s !== 'string' || !s.trim() || s.length > 80)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'targetScreens must be up to 32 non-empty screen IDs (<=80 chars)', { retryable: false });
    }
    return [...new Set(screens.map((s) => s.trim()))];
  }

  pushDocument(input: {
    documentId?: string;
    title: string;
    content?: string;
    mimeType?: DisplayDocumentMime;
    targetScreens?: string[];
    sourceNodeId?: string;
  }): DisplayDocument {
    if (!input || typeof input.title !== 'string' || !input.title.trim() || input.title.length > 200) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Document title must be 1..200 characters', { retryable: false });
    }
    const mime = DisplayDocumentMimeSchema.parse(input.mimeType ?? 'text/plain');
    const content = String(input.content ?? '');
    if (content.length > MAX_DOCUMENT_CONTENT_CHARS) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Document content exceeds ${MAX_DOCUMENT_CONTENT_CHARS} chars`, { retryable: false });
    }
    const documentId = input.documentId ?? `doc_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    if (!/^[A-Za-z][A-Za-z0-9_-]{0,79}$/.test(documentId)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'documentId must match ^[A-Za-z][A-Za-z0-9_-]{0,79}$', { retryable: false });
    }
    const screens = this.normalizeDocScreens(input.targetScreens);
    const existing = this.db.raw.prepare('SELECT document_id FROM display_documents WHERE document_id = ?').get(documentId);
    if (existing) throw new PigException('PIG_CONFLICT', `Document '${documentId}' already exists (use patchDocument or replaceDocument)`, { retryable: false });

    const now = new Date().toISOString();
    this.db.raw.prepare(
      'INSERT INTO display_documents (document_id, title, mime_type, content, rev, status, target_screens_json, source_node_id, created_at, updated_at) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?)',
    ).run(documentId, input.title.trim(), mime, content, 'open', JSON.stringify(screens), input.sourceNodeId ? String(input.sourceNodeId) : null, now, now);
    const doc = this.getDocument(documentId)!;
    this.emitUiEvent('document.open', { document: doc }, { ...(screens.length ? { targetScreens: screens } : { broadcast: true }) });
    return doc;
  }

  private emitDocumentEvent(type: string, doc: DisplayDocument, extra?: Record<string, unknown>): void {
    const screens = doc.targetScreens;
    this.emitUiEvent(type, {
      documentId: doc.documentId,
      rev: doc.rev,
      status: doc.status,
      contentSha256: doc.contentSha256,
      ...(extra ?? {}),
    }, { ...(screens.length ? { targetScreens: screens } : { broadcast: true }) });
  }

  patchDocument(documentId: string, input: { baseRev: number; ops: DisplayDocumentPatchOp[] }): DisplayDocument {
    if (!input || !Number.isInteger(input.baseRev) || input.baseRev < 1) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'baseRev must be a positive integer', { retryable: false });
    }
    const docId = String(documentId || '');
    const updatedId = this.db.tx(() => {
      const row = this.db.raw.prepare('SELECT * FROM display_documents WHERE document_id = ?').get(docId) as any;
      if (!row) throw new PigException('PIG_NOT_FOUND', `Document '${docId}' not found`, { retryable: false });
      if (String(row.status) !== 'open') throw new PigException('PIG_PRECONDITION_FAILED', `Document '${docId}' is closed`, { retryable: false });
      if (Number(row.rev) !== input.baseRev) {
        throw new PigException('PIG_CONFLICT', `Document '${docId}' revision mismatch: expected baseRev ${input.baseRev}, current rev is ${row.rev}`, {
          retryable: true,
          details: { reason: 'document_rev_mismatch', documentId: docId, expectedRev: input.baseRev, currentRev: Number(row.rev) },
        });
      }
      // Pure atomic apply on in-memory string; any op failure throws inside tx -> nothing persisted and no event emitted.
      const nextContent = applyDisplayDocumentOps(String(row.content), input.ops, MAX_DOCUMENT_CONTENT_CHARS);
      const now = new Date().toISOString();
      const nextRev = Number(row.rev) + 1;
      this.db.raw.prepare('UPDATE display_documents SET content = ?, rev = ?, updated_at = ? WHERE document_id = ?')
        .run(nextContent, nextRev, now, docId);
      return docId;
    });
    const doc = this.getDocument(updatedId)!;
    this.emitDocumentEvent('document.patch', doc, { baseRev: input.baseRev, ops: input.ops });
    return doc;
  }

  replaceDocument(documentId: string, input: { baseRev: number; content: string }): DisplayDocument {
    const docId = String(documentId || '');
    const nextContent = String(input?.content ?? '');
    if (nextContent.length > MAX_DOCUMENT_CONTENT_CHARS) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Document content exceeds ${MAX_DOCUMENT_CONTENT_CHARS} chars`, { retryable: false });
    }
    this.db.tx(() => {
      const row = this.db.raw.prepare('SELECT * FROM display_documents WHERE document_id = ?').get(docId) as any;
      if (!row) throw new PigException('PIG_NOT_FOUND', `Document '${docId}' not found`, { retryable: false });
      if (String(row.status) !== 'open') throw new PigException('PIG_PRECONDITION_FAILED', `Document '${docId}' is closed`, { retryable: false });
      if (!Number.isInteger(input.baseRev) || Number(row.rev) !== input.baseRev) {
        throw new PigException('PIG_CONFLICT', `Document '${docId}' revision mismatch for replace`, {
          retryable: true,
          details: { reason: 'document_rev_mismatch', documentId: docId, expectedRev: input.baseRev, currentRev: Number(row.rev) },
        });
      }
      const now = new Date().toISOString();
      this.db.raw.prepare('UPDATE display_documents SET content = ?, rev = ?, updated_at = ? WHERE document_id = ?')
        .run(nextContent, Number(row.rev) + 1, now, docId);
    });
    const doc = this.getDocument(docId)!;
    this.emitDocumentEvent('document.replace', doc, { baseRev: input.baseRev, content: doc.content });
    return doc;
  }

  closeDocument(documentId: string, input?: { baseRev?: number }): DisplayDocument {
    const docId = String(documentId || '');
    this.db.tx(() => {
      const row = this.db.raw.prepare('SELECT * FROM display_documents WHERE document_id = ?').get(docId) as any;
      if (!row) throw new PigException('PIG_NOT_FOUND', `Document '${docId}' not found`, { retryable: false });
      if (input?.baseRev !== undefined && Number(row.rev) !== input.baseRev) {
        throw new PigException('PIG_CONFLICT', `Document '${docId}' revision mismatch for close`, { retryable: true, details: { currentRev: Number(row.rev) } });
      }
      const now = new Date().toISOString();
      this.db.raw.prepare("UPDATE display_documents SET status = 'closed', rev = ?, updated_at = ? WHERE document_id = ?")
        .run(Number(row.rev) + 1, now, docId);
    });
    const doc = this.getDocument(docId)!;
    this.emitDocumentEvent('document.close', doc);
    return doc;
  }

  getDocument(documentId: string): DisplayDocument | null {
    const row = this.db.raw.prepare('SELECT * FROM display_documents WHERE document_id = ?').get(String(documentId)) as any;
    return row ? this.mapDocumentRow(row) : null;
  }

  listDocuments(opts?: { includeClosed?: boolean; limit?: number }): DisplayDocument[] {
    const limit = Math.min(200, Math.max(1, Math.floor(opts?.limit ?? 50)));
    const includeClosed = opts?.includeClosed === true;
    const rows = (includeClosed
      ? this.db.raw.prepare('SELECT * FROM display_documents ORDER BY updated_at DESC LIMIT ?').all(limit)
      : this.db.raw.prepare("SELECT * FROM display_documents WHERE status = 'open' ORDER BY updated_at DESC LIMIT ?").all(limit)) as any[];
    return rows.map((r) => this.mapDocumentRow(r));
  }

  registerPetAdapter(adapter: PetAdapter): void {
    this.petAdapter = adapter;
  }

  petCommand(cmd: PetStateEvent) {
    if (!cmd || !['mood', 'animation', 'bubble', 'pose'].includes(cmd.kind)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'petCommand requires kind in mood/animation/bubble/pose');
    }
    const event = this.emitUiEvent('pet.command', cmd);
    const adapter = this.petAdapter as any;
    if (adapter) {
      try {
        if (typeof adapter.handleCommand === 'function') {
          void Promise.resolve(adapter.handleCommand(cmd)).catch(() => {});
        } else if (cmd.kind === 'mood' && typeof adapter.setMood === 'function') {
          void Promise.resolve(adapter.setMood(cmd.value, cmd.durationMs)).catch(() => {});
        } else if (cmd.kind === 'animation' && typeof adapter.playMotion === 'function') {
          void Promise.resolve(adapter.playMotion(cmd.value, cmd.durationMs)).catch(() => {});
        } else if (cmd.kind === 'bubble' && typeof adapter.showBubble === 'function') {
          void Promise.resolve(adapter.showBubble(cmd.value, cmd.durationMs)).catch(() => {});
        } else if (typeof adapter.reportState === 'function') {
          void Promise.resolve(adapter.reportState(cmd)).catch(() => {});
        }
      } catch {
        // adapter errors do not break data bus
      }
    }
    return { ok: true, command: cmd, event };
  }
}

export default DisplayCore;
