import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';

export const ROUTINE_DELIVERY_CLASS = 'official_core' as const;
export type RoutineKind = 'daily' | 'interval' | 'cron_like' | 'cron' | 'once';
export type ProactiveUrgency = 'low' | 'normal' | 'high' | 'emergency';
export type ProactiveChannel = 'popup' | 'inbox_badge' | 'deferred';

export interface QuietHours {
  start: string;
  end: string;
}

export interface RoutineAction {
  capabilityId?: string;
  goal?: string;
  workflowSpec?: any;
  payload?: unknown;
  urgency?: ProactiveUrgency;
  emergency?: boolean;
  urgent?: boolean;
  [key: string]: unknown;
}

export interface AddRoutineInput {
  name: string;
  kind: RoutineKind;
  timeOfDay?: string;
  intervalMs?: number;
  runAt?: string | number;
  hour?: number;
  minute?: number;
  cron?: string;
  cronExpr?: string;
  durationMs?: number;
  endTime?: string;
  location?: string;
  daysOfWeek?: number[];
  action: RoutineAction;
  enabled?: boolean;
  ruleId?: string;
  id?: string;
  urgent?: boolean;
}

export interface ProactiveTrigger {
  triggerId: string;
  category: string;
  title: string;
  body: string;
  urgency: ProactiveUrgency;
  channel: ProactiveChannel;
  createdAt: string;
  reason?: string;
  context?: Record<string, unknown>;
}

export interface EnvironmentContext {
  userActiveNow?: boolean;
  inMeeting?: boolean;
  activeDeviceId?: string;
  [key: string]: unknown;
}

export interface EvaluateProactiveInput {
  category: string;
  title: string;
  body: string;
  urgency?: ProactiveUrgency;
  deadlineAt?: string | number;
  now?: number | Date;
}

export interface RoutineCoreOptions {
  db?: SqliteDb | any;
  dataDir?: string;
  events?: any;
  workflow?: any;
  gateway?: any;
  quietHours?: { start: string; end: string };
  maxProactivePerHour?: number;
  cooldownMs?: number;
  proactiveEnabled?: boolean;
  dataCore?: any;
  environmentContext?: EnvironmentContext;
  environmentProvider?: () => EnvironmentContext;
  onProactiveTrigger?: (trigger: ProactiveTrigger) => unknown | Promise<unknown>;
  failureRetryMs?: number;
  pausedRetryMs?: number;
  /** 纯提醒（未配 workflow/capability）触发时投递通知的真实出口（接 DisplayCore.sendNotification）。 */
  onReminder?: (info: { ruleId: string; title: string; body: string; urgency: ProactiveUrgency; nowMs: number }) => unknown | Promise<unknown>;
}


// 标准 5 字段 cron（分 时 日 月 周，支持 星号、星号/n 步长、单值、逗号列表、a-b 区间）。
function matchCronField(field: string, value: number, min: number, max: number): boolean {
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

function validateCronField(field: string, min: number, max: number, label: string): void {
  if (typeof field !== 'string' || field.length === 0) {
    throw new PigException('PIG_INVALID_ARGUMENT', `cron ${label} 字段为空`);
  }
  const parts = field.split(',');
  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) throw new PigException('PIG_INVALID_ARGUMENT', `cron ${label} 字段含空列表项：${field}`);
    if (part === '*') continue;
    if (part.startsWith('*/')) {
      const mStep = part.match(/^\*\/(\d+)$/);
      const step = mStep ? Number(mStep[1]) : NaN;
      if (!mStep || !Number.isSafeInteger(step) || step < 1) {
        throw new PigException('PIG_INVALID_ARGUMENT', `cron ${label} 步长必须是正整数：${part}`);
      }
      continue;
    }
    const mRange = part.match(/^(\d+)-(\d+)(?:\/(\d+))?$/);
    if (mRange) {
      const lo = Number(mRange[1]);
      const hi = Number(mRange[2]);
      const step = mRange[3] !== undefined ? Number(mRange[3]) : 1;
      if (lo < min || lo > max || hi < min || hi > max || lo > hi || !Number.isSafeInteger(step) || step < 1) {
        throw new PigException('PIG_INVALID_ARGUMENT', `cron ${label} 区间必须在 ${min}..${max} 内且起点不大于终点、步长为正整数：${part}`);
      }
      continue;
    }
    if (/^\d+$/.test(part)) {
      const v = Number(part);
      if (Number.isSafeInteger(v) && v >= min && v <= max) continue;
    }
    throw new PigException('PIG_INVALID_ARGUMENT', `cron ${label} 字段值超出 ${min}..${max} 或格式无效：${part}`);
  }
}

function normalizeDaysOfWeek(raw: unknown): number[] {
  if (!Array.isArray(raw)) throw new PigException('PIG_INVALID_ARGUMENT', 'daysOfWeek 必须是 0..7 的整数数组');
  const out: number[] = [];
  for (const v of raw) {
    if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > 7) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'daysOfWeek 元素必须是 0..7 的整数（0 或 7 表示周日）');
    }
    const norm = v === 7 ? 0 : v;
    if (!out.includes(norm)) out.push(norm);
  }
  return out;
}

export function nextCronOccurrenceMs(expr: string, fromMs: number): number {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new PigException('PIG_INVALID_ARGUMENT', `无效 cron 表达式（需 5 段：分 时 日 月 周）：${expr}`);
  }
  if (typeof fromMs !== 'number' || !Number.isFinite(fromMs)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'nextCronOccurrenceMs fromMs 必须是有限毫秒时间戳');
  }
  const [fMin, fHour, fDom, fMon, fDow] = parts;
  validateCronField(fMin, 0, 59, '分钟');
  validateCronField(fHour, 0, 23, '小时');
  validateCronField(fDom, 1, 31, '日期');
  validateCronField(fMon, 1, 12, '月份');
  validateCronField(fDow, 0, 7, '星期');
  const domRestricted = fDom !== '*';
  const dowRestricted = fDow !== '*';
  const cur = new Date(fromMs);
  cur.setSeconds(0, 0);
  let t = cur.getTime() + 60_000;
  for (let i = 0; i < 60 * 24 * 366; i++) {
    const d = new Date(t);
    const dow = d.getDay();
    const domOk = !domRestricted || matchCronField(fDom, d.getDate(), 1, 31);
    const dowOk = !dowRestricted || matchCronField(fDow, dow, 0, 6) || (dow === 0 && matchCronField(fDow, 7, 0, 7));
    // POSIX/Vixie standard cron: only when BOTH DOM and DOW are restricted do they combine with OR; otherwise AND.
    const dayOk = domRestricted && dowRestricted ? (domOk || dowOk) : (domOk && dowOk);
    if (
      dayOk &&
      matchCronField(fMin, d.getMinutes(), 0, 59) &&
      matchCronField(fHour, d.getHours(), 0, 23) &&
      matchCronField(fMon, d.getMonth() + 1, 1, 12)
    ) {
      return t;
    }
    t += 60_000;
  }
  throw new PigException('PIG_INVALID_ARGUMENT', `cron 表达式一年内无有效触发时间：${expr}`);
}

const DEFAULT_QUIET_HOURS: QuietHours = { start: '23:00', end: '08:00' };
const DEFAULT_COOLDOWN_MS = 2 * 60 * 60 * 1000;
const DEFAULT_MAX_PROACTIVE_PER_HOUR = 4;
const EXPIRED_GRACE_MS = 10 * 60 * 1000;

function parseHHmm(value: string | undefined, fallbackHour = 0, fallbackMinute = 0): { hour: number; minute: number } {
  if (!value || typeof value !== 'string') return { hour: fallbackHour, minute: fallbackMinute };
  const m = value.trim().match(/^(\d{1,2}):(\d{2})/);
  if (!m) return { hour: fallbackHour, minute: fallbackMinute };
  const hour = Math.min(23, Math.max(0, Number(m[1])));
  const minute = Math.min(59, Math.max(0, Number(m[2])));
  return { hour, minute };
}

function toMinutes(value: string | undefined, fallback: string): number {
  const fb = parseHHmm(fallback, 0, 0);
  const p = parseHHmm(value, fb.hour, fb.minute);
  return p.hour * 60 + p.minute;
}

export function isWithinQuietHours(date: Date, quietHours: QuietHours = DEFAULT_QUIET_HOURS): boolean {
  const start = toMinutes(quietHours.start, DEFAULT_QUIET_HOURS.start);
  const end = toMinutes(quietHours.end, DEFAULT_QUIET_HOURS.end);
  if (start === end) return false;
  const cur = date.getHours() * 60 + date.getMinutes();
  if (start > end) {
    // Cross-midnight window, e.g. 23:00 ~ 08:00
    return cur >= start || cur < end;
  }
  return cur >= start && cur < end;
}

function nextQuietEndMs(date: Date, endHHmm: string): number {
  const { hour, minute } = parseHHmm(endHHmm, 8, 0);
  const candidate = new Date(date.getTime());
  candidate.setHours(hour, minute, 0, 0);
  if (candidate.getTime() <= date.getTime()) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

function nextDailyOccurrenceMs(fromMs: number, hour: number, minute: number): number {
  const candidate = new Date(fromMs);
  candidate.setHours(hour, minute, 0, 0);
  while (candidate.getTime() <= fromMs) {
    candidate.setDate(candidate.getDate() + 1);
  }
  return candidate.getTime();
}

export class RoutineCore {
  readonly id = 'routine-core';
  readonly dependsOn: readonly string[] = [];
  readonly db: SqliteDb;
  quietHours: QuietHours;
  maxProactivePerHour: number;
  cooldownMs: number;
  proactiveEnabled: boolean;
  environmentContext: EnvironmentContext;

  private readonly events?: any;
  private readonly workflow?: any;
  private readonly gateway?: any;
  private readonly onReminder?: RoutineCoreOptions['onReminder'];
  private readonly dataCore?: any;
  private readonly environmentProvider?: () => EnvironmentContext;
  private readonly onProactiveTrigger?: (trigger: ProactiveTrigger) => unknown | Promise<unknown>;
  private readonly failureRetryMs: number;
  private readonly pausedRetryMs: number;
  private readonly ownsDb: boolean;
  private timer: NodeJS.Timeout | null = null;
  private tickRunning: Promise<any> | null = null;

  constructor(opts: RoutineCoreOptions = {}) {
    this.quietHours = opts.quietHours ? { ...opts.quietHours } : { ...DEFAULT_QUIET_HOURS };
    this.maxProactivePerHour = opts.maxProactivePerHour ?? DEFAULT_MAX_PROACTIVE_PER_HOUR;
    this.cooldownMs = opts.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.proactiveEnabled = opts.proactiveEnabled ?? true;
    this.environmentContext = { ...(opts.environmentContext ?? {}) };
    this.events = opts.events;
    this.workflow = opts.workflow;
    this.gateway = opts.gateway;
    this.onReminder = opts.onReminder;
    this.dataCore = opts.dataCore;
    this.environmentProvider = opts.environmentProvider;
    this.onProactiveTrigger = opts.onProactiveTrigger;
    this.failureRetryMs = Number(opts.failureRetryMs ?? 60_000);
    this.pausedRetryMs = Number(opts.pausedRetryMs ?? 60_000);

    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      const dir = opts.dataDir ?? path.join(os.tmpdir(), `pig-routine-${randomUUID()}`);
      this.db = new SqliteDb(path.join(dir, 'routine.db'));
      this.ownsDb = true;
    }

    this.db.migrate([
      {
        version: 7000,
        name: 'routine_core_tables',
        sql: `
CREATE TABLE IF NOT EXISTS routine_rules (
  rule_id TEXT PRIMARY KEY,
  name TEXT,
  kind TEXT NOT NULL,
  rrule_json TEXT NOT NULL DEFAULT '{}',
  schedule_time TEXT,
  action_json TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  urgent INTEGER NOT NULL DEFAULT 0,
  next_run_at TEXT,
  last_run_at TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE TABLE IF NOT EXISTS proactive_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  kind TEXT,
  category TEXT,
  delivered INTEGER,
  created_at INTEGER,
  channel TEXT,
  urgency TEXT,
  title TEXT
);
CREATE INDEX IF NOT EXISTS idx_proactive_log_time ON proactive_log(created_at, kind, channel);
CREATE TABLE IF NOT EXISTS proactive_cooldown (
  category TEXT PRIMARY KEY,
  last_at INTEGER
);
CREATE TABLE IF NOT EXISTS routine_kv (
  key TEXT PRIMARY KEY,
  value_json TEXT NOT NULL
);
`,
      },
      {
        version: 7001,
        name: 'routine_rules_status_sync_columns',
        sql: `
ALTER TABLE routine_rules ADD COLUMN last_status TEXT;
ALTER TABLE routine_rules ADD COLUMN last_error TEXT;
ALTER TABLE routine_rules ADD COLUMN last_task_id TEXT;
ALTER TABLE routine_rules ADD COLUMN hlc TEXT;
ALTER TABLE routine_rules ADD COLUMN rev INTEGER NOT NULL DEFAULT 1;
`,
      },
    ]);
    const persistedEnv = this.db.raw.prepare('SELECT value_json FROM routine_kv WHERE key = ?').get('environment_context') as any;
    if (persistedEnv?.value_json) {
      try {
        this.environmentContext = { ...JSON.parse(String(persistedEnv.value_json)), ...this.environmentContext };
      } catch {
        // ignore malformed persisted env
      }
    }
  }

  close(): void {
    this.stopTimer();
    if (this.ownsDb) this.db.close();
  }

  start(): void {
    this.startTimer();
  }

  stop(): void {
    this.stopTimer();
  }

  private publishEvent(type: string, data: unknown): void {
    if (!this.events || typeof this.events.publish !== 'function') return;
    try {
      const r = this.events.publish({ type, source: 'pig/routine-core', data });
      if (r && typeof r.catch === 'function') r.catch(() => {});
    } catch {
      // ignore optional event bus failures
    }
  }

  private computeNextRunIso(kind: RoutineKind, rrule: Record<string, any>, fromMs: number): string {
    if (kind === 'once') {
      const raw = rrule.runAt;
      const ms = typeof raw === 'number' ? raw : raw ? Date.parse(String(raw)) : NaN;
      if (!Number.isFinite(ms)) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'once routine requires a valid runAt (ISO string or epoch ms)');
      }
      return new Date(ms).toISOString();
    }
    if (kind === 'interval') {
      const intervalMs = Number(rrule.intervalMs) > 0 ? Number(rrule.intervalMs) : 60_000;
      return new Date(fromMs + intervalMs).toISOString();
    }
    const cronExpr = rrule.cronExpr || rrule.cron;
    if (kind === 'cron' || (typeof cronExpr === 'string' && cronExpr.trim().split(/\s+/).length === 5)) {
      return new Date(nextCronOccurrenceMs(String(cronExpr || rrule.timeOfDay || ''), fromMs)).toISOString();
    }
    if (Array.isArray(rrule.daysOfWeek) && rrule.daysOfWeek.length > 0) {
      const parsed0 = rrule.timeOfDay ? parseHHmm(String(rrule.timeOfDay), 9, 0) : { hour: Number(rrule.hour ?? 9), minute: Number(rrule.minute ?? 0) };
      const c = new Date(nextDailyOccurrenceMs(fromMs, parsed0.hour, parsed0.minute));
      for (let k = 0; k < 8; k++) {
        if (rrule.daysOfWeek.includes(c.getDay())) return c.toISOString();
        c.setDate(c.getDate() + 1);
      }
    }
    // daily / cron_like
    const parsed = rrule.timeOfDay
      ? parseHHmm(String(rrule.timeOfDay), 9, 0)
      : { hour: Number(rrule.hour ?? 9), minute: Number(rrule.minute ?? 0) };
    return new Date(nextDailyOccurrenceMs(fromMs, parsed.hour, parsed.minute)).toISOString();
  }

  addRoutine(input: AddRoutineInput): string {
    if (!input || !input.name || !input.kind || !input.action) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'addRoutine requires name, kind and action');
    }
    const validKinds: RoutineKind[] = ['daily', 'interval', 'cron_like', 'cron', 'once'];
    if (!validKinds.includes(input.kind)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Unsupported routine kind: ${input.kind}`);
    }
    const ruleId = input.ruleId || input.id || `rt_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const rrule: Record<string, any> = {};
    if (input.timeOfDay) rrule.timeOfDay = input.timeOfDay;
    if (input.intervalMs !== undefined) rrule.intervalMs = input.intervalMs;
    if (input.runAt !== undefined) rrule.runAt = input.runAt;
    if (input.hour !== undefined) rrule.hour = input.hour;
    if (input.minute !== undefined) rrule.minute = input.minute;
    if (input.cron !== undefined) rrule.cron = input.cron;
    if (input.cronExpr !== undefined) rrule.cronExpr = input.cronExpr;
    if (input.durationMs !== undefined) rrule.durationMs = input.durationMs;
    if (input.endTime !== undefined) rrule.endTime = input.endTime;
    if (input.location !== undefined) rrule.location = input.location;
    if (input.daysOfWeek !== undefined) rrule.daysOfWeek = normalizeDaysOfWeek(input.daysOfWeek);
    if (input.kind === 'daily' && !rrule.timeOfDay && rrule.hour === undefined) rrule.timeOfDay = '09:00';
    if (input.kind === 'cron_like' && !rrule.timeOfDay && rrule.hour === undefined && !rrule.cronExpr && !rrule.cron) rrule.timeOfDay = '09:00';

    const now = Date.now();
    const nextRunAt = this.computeNextRunIso(input.kind, rrule, now);
    const scheduleTime = rrule.timeOfDay ?? (rrule.hour !== undefined ? `${rrule.hour}:${rrule.minute ?? 0}` : null);
    const urgent = input.urgent || input.action.urgency === 'emergency' || input.action.emergency ? 1 : 0;
    const nowIso = new Date(now).toISOString();
    const prevRow = this.db.raw.prepare('SELECT rev FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
    const nextRev = Number(prevRow?.rev ?? 0) + 1;

    this.db.raw
      .prepare(
        `INSERT INTO routine_rules (rule_id, name, kind, rrule_json, schedule_time, action_json, enabled, urgent, next_run_at, created_at, updated_at, hlc, rev, last_status, last_error)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL)
         ON CONFLICT(rule_id) DO UPDATE SET
           name = excluded.name, kind = excluded.kind, rrule_json = excluded.rrule_json,
           schedule_time = excluded.schedule_time, action_json = excluded.action_json,
           enabled = excluded.enabled, urgent = excluded.urgent, next_run_at = excluded.next_run_at,
           updated_at = excluded.updated_at, hlc = excluded.hlc, rev = excluded.rev,
           last_status = NULL, last_error = NULL`,
      )
      .run(
        ruleId,
        input.name,
        input.kind,
        JSON.stringify(rrule),
        scheduleTime,
        JSON.stringify(input.action),
        input.enabled === false ? 0 : 1,
        urgent,
        nextRunAt,
        nowIso,
        nowIso,
        nowIso,
        nextRev,
      );
    this.persistRuleObjectBestEffort(ruleId);
    return ruleId;
  }

  updateRoutine(
    ruleId: string,
    patch: Partial<Pick<AddRoutineInput, 'name' | 'action' | 'timeOfDay' | 'intervalMs' | 'runAt' | 'enabled'>>,
  ): void {
    const row = this.db.raw.prepare('SELECT * FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
    if (!row) throw new PigException('PIG_NOT_FOUND', `Routine rule not found: ${ruleId}`);
    const rrule = JSON.parse(String(row.rrule_json || '{}'));
    if (patch.timeOfDay !== undefined) rrule.timeOfDay = patch.timeOfDay;
    if (patch.intervalMs !== undefined) rrule.intervalMs = patch.intervalMs;
    if (patch.runAt !== undefined) rrule.runAt = patch.runAt;
    const nextRunIso = this.computeNextRunIso(String(row.kind) as RoutineKind, rrule, Date.now());
    const nowIso = new Date().toISOString();
    this.db.raw
      .prepare(
        `UPDATE routine_rules SET name = COALESCE(?, name), action_json = COALESCE(?, action_json),
         rrule_json = ?, next_run_at = ?, enabled = COALESCE(?, enabled), updated_at = ?,
         hlc = ?, rev = COALESCE(rev, 1) + 1 WHERE rule_id = ?`,
      )
      .run(
        patch.name ?? null,
        patch.action ? JSON.stringify(patch.action) : null,
        JSON.stringify(rrule),
        nextRunIso,
        patch.enabled === undefined ? null : patch.enabled ? 1 : 0,
        nowIso,
        nowIso,
        ruleId,
      );
    this.persistRuleObjectBestEffort(ruleId);
  }

  getRule(ruleId: string) {
    const row = this.db.raw.prepare('SELECT * FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
    if (!row) return undefined;
    return this.mapRuleRow(row);
  }

  private mapRuleRow(row: any) {
    const rrule = JSON.parse(String(row.rrule_json || '{}'));
    return {
      ruleId: String(row.rule_id),
      id: String(row.rule_id),
      name: String(row.name ?? ''),
      kind: String(row.kind) as RoutineKind,
      timeOfDay: rrule.timeOfDay ?? row.schedule_time ?? undefined,
      intervalMs: rrule.intervalMs,
      runAt: rrule.runAt,
      hour: rrule.hour,
      minute: rrule.minute,
      cron: rrule.cron,
      cronExpr: rrule.cronExpr || rrule.cron,
      durationMs: rrule.durationMs,
      endTime: rrule.endTime,
      location: rrule.location,
      daysOfWeek: rrule.daysOfWeek,
      action: JSON.parse(String(row.action_json || '{}')) as RoutineAction,
      enabled: Number(row.enabled) === 1,
      urgent: Number(row.urgent ?? 0) === 1,
      nextRunAt: row.next_run_at ? String(row.next_run_at) : null,
      next_run_at: row.next_run_at ? String(row.next_run_at) : null,
      lastRunAt: row.last_run_at ? String(row.last_run_at) : null,
      last_run_at: row.last_run_at ? String(row.last_run_at) : null,
      lastStatus: row.last_status ? String(row.last_status) : null,
      last_status: row.last_status ? String(row.last_status) : null,
      lastError: row.last_error ? String(row.last_error) : null,
      lastTaskId: row.last_task_id ? String(row.last_task_id) : null,
      hlc: row.hlc ? String(row.hlc) : row.updated_at ? String(row.updated_at) : undefined,
      rev: Number(row.rev ?? 1),
      updatedAt: row.updated_at ? String(row.updated_at) : undefined,
      createdAt: row.created_at ? String(row.created_at) : undefined,
    };
  }

  enableRule(ruleId: string, enabled: boolean): void {
    const row = this.getRule(ruleId);
    if (!row) throw new PigException('PIG_NOT_FOUND', `Routine rule not found: ${ruleId}`);
    let nextRunAt = row.nextRunAt;
    if (enabled) {
      nextRunAt = this.computeNextRunIso(row.kind, {
        timeOfDay: row.timeOfDay,
        intervalMs: row.intervalMs,
        hour: row.hour,
        minute: row.minute,
        runAt: row.runAt,
        cronExpr: row.cronExpr,
        cron: row.cron,
        daysOfWeek: row.daysOfWeek,
      }, Date.now());
    }
    const nowIso = new Date().toISOString();
    this.db.raw
      .prepare('UPDATE routine_rules SET enabled = ?, next_run_at = ?, updated_at = ?, hlc = ?, rev = COALESCE(rev, 1) + 1 WHERE rule_id = ?')
      .run(enabled ? 1 : 0, nextRunAt, nowIso, nowIso, ruleId);
    this.persistRuleObjectBestEffort(ruleId);
  }

  removeRule(ruleId: string): boolean {
    const row = this.db.raw.prepare('SELECT rev FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
    const nowIso = new Date().toISOString();
    const res = this.db.raw.prepare('DELETE FROM routine_rules WHERE rule_id = ?').run(ruleId) as any;
    if (Number(res?.changes ?? 0) > 0) {
      const tombs = this.getTombstones();
      tombs[ruleId] = { hlc: nowIso, rev: Number(row?.rev ?? 1) + 1 };
      this.db.raw
        .prepare('INSERT INTO routine_kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
        .run('rule_tombstones', JSON.stringify(tombs));
      return true;
    }
    return false;
  }

  listRules() {
    const rows = this.db.raw.prepare('SELECT * FROM routine_rules ORDER BY created_at ASC, rule_id ASC').all() as any[];
    return rows.map((r) => this.mapRuleRow(r));
  }

  private logProactive(entry: {
    kind: string;
    category: string;
    delivered: boolean;
    createdAt: number;
    channel?: string;
    urgency?: string;
    title?: string;
  }): void {
    this.db.raw
      .prepare(
        'INSERT INTO proactive_log (kind, category, delivered, created_at, channel, urgency, title) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        entry.kind,
        entry.category,
        entry.delivered ? 1 : 0,
        entry.createdAt,
        entry.channel ?? null,
        entry.urgency ?? null,
        entry.title ?? null,
      );
  }

  async tick(nowMs: number = Date.now()): Promise<any> {
    // Single-flight reentry guard: overlapping timer ticks (or manual tick during an in-flight tick) share one run.
    if (this.tickRunning) return this.tickRunning;
    const p = this.tickInner(nowMs).finally(() => {
      if (this.tickRunning === p) this.tickRunning = null;
    });
    this.tickRunning = p;
    return p;
  }

  private async tickInner(nowMs: number) {
    const nowDate = new Date(nowMs);
    const inQuiet = isWithinQuietHours(nowDate, this.quietHours);
    const rows = this.db.raw.prepare('SELECT * FROM routine_rules WHERE enabled = 1').all() as any[];
    const due = rows
      .map((r) => this.mapRuleRow(r))
      .filter((r) => r.nextRunAt && Number.isFinite(Date.parse(r.nextRunAt)) && Date.parse(r.nextRunAt) <= nowMs)
      .sort((a, b) => Date.parse(a.nextRunAt!) - Date.parse(b.nextRunAt!));

    const triggered: Array<Record<string, unknown>> = [];
    const deferred: string[] = [];

    for (const rule of due) {
      const action = rule.action || {};
      const emergency =
        Boolean(rule.urgent) ||
        action.emergency === true ||
        action.urgent === true ||
        action.urgency === 'emergency';

      if (inQuiet && !emergency) {
        const nextIso = new Date(nextQuietEndMs(nowDate, this.quietHours.end)).toISOString();
        this.db.raw
          .prepare('UPDATE routine_rules SET next_run_at = ?, updated_at = ? WHERE rule_id = ?')
          .run(nextIso, new Date().toISOString(), rule.ruleId);
        this.logProactive({
          kind: 'routine_deferred_quiet_hours',
          category: `routine:${rule.ruleId}`,
          delivered: false,
          createdAt: nowMs,
          channel: 'deferred',
          title: rule.name,
        });
        deferred.push(rule.ruleId);
        continue;
      }

      const hasWorkflowAction = Boolean(action.workflowSpec || action.goal);
      const rruleBase = {
        timeOfDay: rule.timeOfDay,
        intervalMs: rule.intervalMs,
        hour: rule.hour,
        minute: rule.minute,
        runAt: rule.runAt,
        cronExpr: rule.cronExpr,
        cron: rule.cron,
        daysOfWeek: rule.daysOfWeek,
      };
      const nowIso = new Date(nowMs).toISOString();

      // Avoid spawning duplicate tasks every tick for an already-paused/in-flight rule; also detect external resume completion.
      if (hasWorkflowAction && rule.lastTaskId && this.workflow && typeof this.workflow.getTask === 'function' &&
          (rule.lastStatus?.startsWith('paused') || rule.lastStatus === 'running')) {
        try {
          const prevTask = await this.workflow.getTask(rule.lastTaskId);
          const prevStatus = String(prevTask?.status ?? '');
          if (prevStatus.startsWith('paused') || prevStatus === 'running' || prevStatus === 'queued') {
            const nextRunAt = new Date(nowMs + Math.max(1000, this.pausedRetryMs)).toISOString();
            this.db.raw
              .prepare('UPDATE routine_rules SET next_run_at = ?, last_status = ?, hlc = ?, rev = COALESCE(rev, 1) + 1, updated_at = ? WHERE rule_id = ?')
              .run(nextRunAt, prevStatus, nowIso, nowIso, rule.ruleId);
            deferred.push(rule.ruleId);
            continue;
          }
          if (prevStatus === 'succeeded') {
            const nextEnabled = rule.kind === 'once' ? 0 : 1;
            const nextRunAt = rule.kind === 'once' ? null : this.computeNextRunIso(rule.kind, rruleBase, nowMs);
            this.db.raw
              .prepare('UPDATE routine_rules SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?, last_error = NULL, hlc = ?, rev = COALESCE(rev, 1) + 1, updated_at = ? WHERE rule_id = ?')
              .run(nextEnabled, nextRunAt, nowIso, 'succeeded', nowIso, nowIso, rule.ruleId);
            this.logProactive({ kind: 'routine_trigger', category: `routine:${rule.ruleId}`, delivered: true, createdAt: nowMs, channel: 'workflow_resumed', title: rule.name });
            triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: true, delivered: true, channel: 'workflow_resumed', taskId: rule.lastTaskId, status: 'succeeded' });
            continue;
          }
        } catch {
          // Fall through to normal execution if previous task lookup fails.
        }
      }

      let lastRunIso = rule.lastRunAt;
      let lastStatus: string | null = null;
      let lastError: string | null = null;
      let lastTaskId: string | null = rule.lastTaskId ?? null;
      let outcomeKind: 'delivered' | 'paused' | 'failed' = 'failed';
      let entryPushed = false;
      let channelUsed = 'none';
      let taskId: string | undefined;

      try {
        if (this.workflow && hasWorkflowAction && typeof this.workflow.createTask === 'function') {
          const created = await this.workflow.createTask({
            goal: action.goal || rule.name,
            dag: action.workflowSpec ?? [{ stepId: 's1', title: rule.name, kind: 'llm' }],
            input: action.payload,
            originPrincipal: `routine:${rule.ruleId}`,
          });
          taskId = typeof created === 'string' ? created : String(created?.taskId ?? created);
          lastTaskId = taskId ?? lastTaskId;
          if (typeof this.workflow.executeTask === 'function') {
            const wfRes = await this.workflow.executeTask(taskId);
            const wfStatus = wfRes === undefined || wfRes === null ? 'succeeded' : String(wfRes.status ?? 'succeeded');
            lastStatus = wfStatus;
            if (wfStatus === 'succeeded') {
              outcomeKind = 'delivered';
              channelUsed = 'workflow_or_capability';
            } else if (wfStatus.startsWith('paused') || wfStatus === 'running' || wfStatus === 'queued') {
              outcomeKind = 'paused';
              channelUsed = 'workflow';
              lastError = wfRes?.error?.message ? String(wfRes.error.message) : (wfRes?.deferredReason ? String(wfRes.deferredReason) : wfStatus);
            } else {
              outcomeKind = 'failed';
              channelUsed = 'workflow';
              lastError = wfRes?.error?.message ? String(wfRes.error.message) : `Workflow returned status ${wfStatus}`;
            }
          } else {
            outcomeKind = 'delivered';
            lastStatus = 'succeeded';
            channelUsed = 'workflow_or_capability';
          }
        } else if (action.capabilityId && this.gateway && typeof this.gateway.invoke === 'function') {
          const capRes: any = await this.gateway.invoke(action.capabilityId, action.payload ?? {}, {
            caller: { principalType: 'routine', principalId: rule.ruleId, type: 'core', id: 'routine-core' },
          });
          if (capRes && typeof capRes === 'object' && capRes.ok === false && (capRes.status === 'failed' || capRes.error)) {
            throw new Error(String(capRes.error?.message ?? capRes.message ?? 'Capability returned failure'));
          }
          outcomeKind = 'delivered';
          lastStatus = 'succeeded';
          channelUsed = 'workflow_or_capability';
        } else if (this.workflow && hasWorkflowAction && typeof this.workflow.run === 'function') {
          const runRes: any = await this.workflow.run({ goal: action.goal || rule.name, spec: action.workflowSpec, input: action.payload });
          const st = runRes && runRes.status ? String(runRes.status) : 'succeeded';
          lastStatus = st;
          outcomeKind = st === 'succeeded' ? 'delivered' : st.startsWith('paused') ? 'paused' : 'failed';
          channelUsed = 'workflow_or_capability';
          if (outcomeKind === 'paused') lastError = st;
        } else {
          // 纯提醒规则：必须真正投递到通知出口，绝不只记一条 delivered 日志就完事
          const bodyText = String(action.body ?? action.text ?? action.message ?? rule.name);
          const urgency: ProactiveUrgency = emergency ? 'emergency' : (action.urgency as ProactiveUrgency) || 'normal';
          if (this.onReminder) {
            await this.onReminder({ ruleId: rule.ruleId, title: rule.name, body: bodyText, urgency, nowMs });
            outcomeKind = 'delivered';
            lastStatus = 'succeeded';
            channelUsed = 'display_notification';
          } else {
            outcomeKind = 'failed';
            lastStatus = 'no_delivery_channel';
            lastError = 'No reminder delivery channel configured';
          }
        }

        if (outcomeKind === 'delivered') {
          lastRunIso = nowIso;
          this.logProactive({ kind: 'routine_trigger', category: `routine:${rule.ruleId}`, delivered: true, createdAt: nowMs, channel: channelUsed, title: rule.name });
          this.publishEvent('ai.pig.routine.triggered', { ruleId: rule.ruleId, name: rule.name, taskId, channel: channelUsed, delivered: true });
          triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: true, delivered: true, status: lastStatus ?? 'succeeded', channel: channelUsed, ...(taskId ? { taskId } : {}) });
        } else if (outcomeKind === 'paused') {
          this.logProactive({ kind: 'routine_paused', category: `routine:${rule.ruleId}`, delivered: false, createdAt: nowMs, channel: channelUsed, title: rule.name });
          triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: false, delivered: false, paused: true, status: lastStatus, channel: channelUsed, ...(taskId ? { taskId } : {}) });
        } else {
          this.logProactive({ kind: 'routine_failed', category: `routine:${rule.ruleId}`, delivered: false, createdAt: nowMs, channel: channelUsed, title: rule.name });
          triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: false, delivered: false, status: lastStatus ?? 'failed', ...(taskId ? { taskId } : {}), ...(lastError ? { error: lastError } : {}) });
        }
        entryPushed = true;
      } catch (err: any) {
        outcomeKind = 'failed';
        lastStatus = 'failed';
        lastError = err?.message ?? String(err);
        if (!entryPushed) {
          this.logProactive({
            kind: 'routine_error',
            category: `routine:${rule.ruleId}`,
            delivered: false,
            createdAt: nowMs,
            channel: 'routine',
            title: rule.name,
          });
          triggered.push({ ruleId: rule.ruleId, name: rule.name, ok: false, delivered: false, status: 'failed', error: lastError, ...(taskId ? { taskId } : {}) });
        }
      }

      // once is disabled ONLY after real success; paused and failed rules stay enabled and keep a future trigger time.
      const nextEnabled = outcomeKind === 'delivered' && rule.kind === 'once' ? 0 : 1;
      const nextRunAt =
        outcomeKind === 'delivered' && rule.kind === 'once'
          ? null
          : outcomeKind === 'paused'
            ? new Date(nowMs + Math.max(1000, this.pausedRetryMs)).toISOString()
            : outcomeKind === 'failed' && rule.kind === 'once'
              ? new Date(nowMs + Math.max(1000, this.failureRetryMs)).toISOString()
              : this.computeNextRunIso(rule.kind, rruleBase, nowMs);

      this.db.raw
        .prepare('UPDATE routine_rules SET enabled = ?, next_run_at = ?, last_run_at = ?, last_status = ?, last_error = ?, last_task_id = ?, hlc = ?, rev = COALESCE(rev, 1) + 1, updated_at = ? WHERE rule_id = ?')
        .run(nextEnabled, nextRunAt, lastRunIso, lastStatus, lastError, lastTaskId, nowIso, nowIso, rule.ruleId);
    }

    return { triggered, deferred, count: triggered.length };
  }

  /** 计算某规则在某天的起止毫秒区间（用于日程冲突与课程查询）。 */
  private occurrencesOnDay(rule: any, dayMs: number): Array<{ startMs: number; endMs: number }> {
    const d0 = new Date(dayMs);
    d0.setHours(0, 0, 0, 0);
    const dayStart = d0.getTime();
    const nextDay = new Date(d0.getTime());
    nextDay.setDate(nextDay.getDate() + 1);
    const nextDayStart = nextDay.getTime();

    const { hour, minute } = rule.timeOfDay ? parseHHmm(rule.timeOfDay, 9, 0) : { hour: Number(rule.hour ?? 9), minute: Number(rule.minute ?? 0) };
    if (rule.kind === 'once' && rule.runAt) {
      const ms = typeof rule.runAt === 'number' ? rule.runAt : Date.parse(String(rule.runAt));
      // Once belongs ONLY to its own calendar start day — never repeat across day loop iterations.
      if (!Number.isFinite(ms) || ms < dayStart || ms >= nextDayStart) return [];
      const dur = Number(rule.durationMs) > 0 ? Number(rule.durationMs) : 60 * 60 * 1000;
      return [{ startMs: ms, endMs: ms + dur }];
    }
    if (rule.kind === 'interval') return [];
    const cronExpr = rule.cronExpr || rule.cron;
    if (rule.kind === 'cron' || (cronExpr && String(cronExpr).trim().split(/\s+/).length === 5)) {
      if (!cronExpr) return [];
      const dur = Number(rule.durationMs) > 0 ? Number(rule.durationMs) : 30 * 60_000;
      const spans: Array<{ startMs: number; endMs: number }> = [];
      try {
        let t = nextCronOccurrenceMs(String(cronExpr), dayStart - 60_000);
        let guard = 0;
        while (t < nextDayStart && guard < 500) {
          spans.push({ startMs: t, endMs: t + dur });
          t = nextCronOccurrenceMs(String(cronExpr), t);
          guard++;
        }
      } catch {
        return [];
      }
      return spans;
    }
    if (Array.isArray(rule.daysOfWeek) && rule.daysOfWeek.length > 0 && !rule.daysOfWeek.includes(d0.getDay())) return [];
    const st = new Date(dayStart);
    st.setHours(hour, minute, 0, 0);
    const dur = Number(rule.durationMs) > 0 ? Number(rule.durationMs)
      : rule.endTime ? Math.max(15 * 60_000, toMinutes(String(rule.endTime), '10:00') * 60_000 - (hour * 60 + minute) * 60_000) : 60 * 60_000;
    return [{ startMs: st.getTime(), endMs: st.getTime() + dur }];
  }

  private occurrenceSpanOnDay(rule: any, dayMs: number): { startMs: number; endMs: number } | null {
    return this.occurrencesOnDay(rule, dayMs)[0] ?? null;
  }

  /** 查询给定时间段的日程冲突（返回重叠的规则及重叠区间）。 */
  findConflicts(input: { start: string | number; end?: string | number; excludeRuleId?: string }): Array<{ ruleId: string; name: string; startMs: number; endMs: number }> {
    const s0 = typeof input.start === 'number' ? input.start : Date.parse(String(input.start));
    const s1 = input.end !== undefined ? (typeof input.end === 'number' ? input.end : Date.parse(String(input.end))) : s0 + 60 * 60_000;
    if (!Number.isFinite(s0) || !Number.isFinite(s1) || s1 <= s0) return [];
    const out: Array<{ ruleId: string; name: string; startMs: number; endMs: number }> = [];
    const seen = new Set<string>();
    for (const r of this.listRules()) {
      if (!r.enabled || r.ruleId === input.excludeRuleId) continue;
      const firstDay = new Date(s0);
      firstDay.setHours(0, 0, 0, 0);
      for (let day = firstDay.getTime(); day <= s1; ) {
        for (const sp of this.occurrencesOnDay(r, day)) {
          const key = `${r.ruleId}:${sp.startMs}:${sp.endMs}`;
          if (sp.startMs < s1 && sp.endMs > s0 && !seen.has(key)) {
            seen.add(key);
            out.push({ ruleId: r.ruleId, name: r.name, startMs: sp.startMs, endMs: sp.endMs });
          }
        }
        const nextDay = new Date(day);
        nextDay.setDate(nextDay.getDate() + 1);
        day = nextDay.getTime();
      }
    }
    return out;
  }

  /** 查询某时间点正在进行的课程/日程（供场景“现在有什么课、在哪上”使用）。 */
  scheduleAt(ts: string | number = Date.now()): Array<{ ruleId: string; name: string; location?: string; startMs: number; endMs: number; action: RoutineAction }> {
    const t = typeof ts === 'number' ? ts : Date.parse(String(ts));
    const day0 = new Date(new Date(t).setHours(0, 0, 0, 0)).getTime();
    const prevDayDate = new Date(day0);
    prevDayDate.setDate(prevDayDate.getDate() - 1);
    const out: Array<{ ruleId: string; name: string; location?: string; startMs: number; endMs: number; action: RoutineAction }> = [];
    const seen = new Set<string>();
    for (const r of this.listRules()) {
      if (!r.enabled) continue;
      for (const d of [prevDayDate.getTime(), day0]) {
        for (const sp of this.occurrencesOnDay(r, d)) {
          const key = `${r.ruleId}:${sp.startMs}:${sp.endMs}`;
          if (sp.startMs <= t && sp.endMs > t && !seen.has(key)) {
            seen.add(key);
            out.push({ ruleId: r.ruleId, name: r.name, location: (r as any).location, startMs: sp.startMs, endMs: sp.endMs, action: r.action });
          }
        }
      }
    }
    return out;
  }

  startTimer(intervalMs = 5_000): void {
    this.stopTimer();
    void this.tick().catch(() => {});   // 启动即检查一次，不等满首个周期
    this.timer = setInterval(() => {
      void this.tick().catch(() => {});
    }, Math.max(50, intervalMs));
    this.timer.unref?.();
  }

  stopTimer(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  setInMeeting(inMeeting: boolean): void {
    this.db.raw
      .prepare('INSERT INTO routine_kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('in_meeting', JSON.stringify(Boolean(inMeeting)));
  }

  isInMeeting(): boolean {
    const row = this.db.raw.prepare('SELECT value_json FROM routine_kv WHERE key = ?').get('in_meeting') as any;
    return row ? JSON.parse(String(row.value_json)) === true : false;
  }

  setQuietHours(qh: QuietHours): void {
    this.quietHours = { ...qh };
  }

  updateEnvironmentContext(ctx: EnvironmentContext): EnvironmentContext {
    this.environmentContext = { ...this.environmentContext, ...(ctx ?? {}) };
    if (ctx && ctx.inMeeting !== undefined) this.setInMeeting(Boolean(ctx.inMeeting));
    this.db.raw
      .prepare('INSERT INTO routine_kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
      .run('environment_context', JSON.stringify(this.environmentContext));
    return { ...this.environmentContext };
  }

  getEnvironmentContext(): EnvironmentContext {
    let ext: EnvironmentContext = {};
    if (this.environmentProvider) {
      try {
        ext = this.environmentProvider() ?? {};
      } catch {
        ext = {};
      }
    }
    return { ...this.environmentContext, ...ext };
  }

  private getTombstones(): Record<string, { hlc: string; rev: number }> {
    const row = this.db.raw.prepare('SELECT value_json FROM routine_kv WHERE key = ?').get('rule_tombstones') as any;
    if (!row?.value_json) return {};
    try {
      return JSON.parse(String(row.value_json)) as Record<string, { hlc: string; rev: number }>;
    } catch {
      return {};
    }
  }

  private persistRuleObjectBestEffort(ruleId: string): void {
    if (!this.dataCore) return;
    try {
      const rule = this.getRule(ruleId);
      if (!rule) return;
      const body = JSON.stringify(rule);
      let p: any;
      if (typeof this.dataCore.createObject === 'function') {
        p = this.dataCore.createObject(
          {
            namespace: 'routine_rules',
            logicalPath: `/rules/${ruleId}-${Date.now()}.json`,
            kind: 'document',
            data: Buffer.from(body, 'utf8'),
            mimeType: 'application/json',
            tags: ['routine-rule'],
            attrs: { ruleId },
          },
          { type: 'core', id: 'routine-core' },
        );
      } else if (typeof this.dataCore.putBlob === 'function') {
        p = this.dataCore.putBlob(Buffer.from(body, 'utf8'), { mimeType: 'application/json', namespace: 'routine_rules' });
      }
      if (p && typeof p.then === 'function') void p.catch(() => {});
    } catch {
      // DataCore export is best-effort; exportRulesForSync/importRulesFromSync remain the deterministic sync hook.
    }
  }

  exportRulesForSync(): {
    rules: Array<Record<string, any>>;
    tombstones: Array<{ ruleId: string; hlc: string; rev: number }>;
    exportedAt: string;
  } {
    const rows = this.db.raw.prepare('SELECT * FROM routine_rules ORDER BY created_at ASC, rule_id ASC').all() as any[];
    const rules = rows.map((r) => ({
      ...this.mapRuleRow(r),
      rrule: JSON.parse(String(r.rrule_json || '{}')),
      scheduleTime: r.schedule_time ?? null,
    }));
    const tombs = this.getTombstones();
    return {
      rules,
      tombstones: Object.entries(tombs).map(([ruleId, v]) => ({ ruleId, ...v })),
      exportedAt: new Date().toISOString(),
    };
  }

  importRulesFromSync(input: any): { applied: number; skipped: number } {
    const rules: any[] = Array.isArray(input) ? input : Array.isArray(input?.rules) ? input.rules : [];
    const tombstones: Array<{ ruleId: string; hlc?: string; rev?: number }> = Array.isArray(input?.tombstones) ? input.tombstones : [];
    let applied = 0;
    let skipped = 0;
    const tombs = this.getTombstones();

    for (const t of tombstones) {
      if (!t?.ruleId) continue;
      const local = this.db.raw.prepare('SELECT hlc, updated_at, rev FROM routine_rules WHERE rule_id = ?').get(String(t.ruleId)) as any;
      const tHlc = String(t.hlc ?? '');
      const tRev = Number(t.rev ?? 0);
      const locRev = Number(local?.rev ?? 0);
      const locHlc = String(local?.hlc ?? local?.updated_at ?? '');
      if (!local || tRev > locRev || (tRev === locRev && tHlc >= locHlc)) {
        this.db.raw.prepare('DELETE FROM routine_rules WHERE rule_id = ?').run(String(t.ruleId));
        tombs[String(t.ruleId)] = { hlc: tHlc, rev: tRev };
        applied++;
      } else {
        skipped++;
      }
    }

    for (const item of rules) {
      if (!item || !item.ruleId) { skipped++; continue; }
      const ruleId = String(item.ruleId ?? item.id);
      const local = this.db.raw.prepare('SELECT hlc, updated_at, rev FROM routine_rules WHERE rule_id = ?').get(ruleId) as any;
      const incRev = Number(item.rev ?? 1);
      const incHlc = String(item.hlc ?? item.updatedAt ?? item.updated_at ?? '');
      const locRev = Number(local?.rev ?? 0);
      const locHlc = String(local?.hlc ?? local?.updated_at ?? '');
      const tomb = tombs[ruleId];
      if (tomb && tomb.rev >= incRev && tomb.hlc > incHlc) { skipped++; continue; }
      if (local && !(incRev > locRev || (incRev === locRev && incHlc > locHlc))) { skipped++; continue; }

      const rrule = item.rrule ?? {
        ...(item.timeOfDay ? { timeOfDay: item.timeOfDay } : {}),
        ...(item.intervalMs !== undefined ? { intervalMs: item.intervalMs } : {}),
        ...(item.runAt !== undefined ? { runAt: item.runAt } : {}),
        ...(item.cronExpr || item.cron ? { cronExpr: item.cronExpr || item.cron } : {}),
        ...(item.durationMs !== undefined ? { durationMs: item.durationMs } : {}),
      };
      const kind = String(item.kind ?? 'daily') as RoutineKind;
      const nextRunAt = item.nextRunAt ?? item.next_run_at ?? this.computeNextRunIso(kind, rrule, Date.now());
      const nowIso = new Date().toISOString();
      this.db.raw
        .prepare(
          `INSERT INTO routine_rules (rule_id, name, kind, rrule_json, schedule_time, action_json, enabled, urgent, next_run_at, last_run_at, created_at, updated_at, hlc, rev, last_status)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(rule_id) DO UPDATE SET name = excluded.name, kind = excluded.kind, rrule_json = excluded.rrule_json,
             schedule_time = excluded.schedule_time, action_json = excluded.action_json, enabled = excluded.enabled,
             next_run_at = excluded.next_run_at, updated_at = excluded.updated_at, hlc = excluded.hlc, rev = excluded.rev,
             last_status = excluded.last_status`,
        )
        .run(
          ruleId,
          item.name ?? '',
          kind,
          JSON.stringify(rrule),
          item.scheduleTime ?? item.timeOfDay ?? null,
          JSON.stringify(item.action ?? {}),
          item.enabled === false ? 0 : 1,
          item.urgent ? 1 : 0,
          nextRunAt,
          item.lastRunAt ?? item.last_run_at ?? null,
          item.createdAt ?? nowIso,
          incHlc || nowIso,
          incHlc || nowIso,
          incRev,
          item.lastStatus ?? item.last_status ?? null,
        );
      applied++;
    }

    if (tombstones.length > 0 || Object.keys(tombs).length > 0) {
      this.db.raw
        .prepare('INSERT INTO routine_kv (key, value_json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json')
        .run('rule_tombstones', JSON.stringify(tombs));
    }
    return { applied, skipped };
  }

  private emitProactiveTrigger(trigger: ProactiveTrigger): void {
    const env = this.getEnvironmentContext();
    const ctx: Record<string, unknown> = {};
    if (env.activeDeviceId !== undefined) ctx.activeDeviceId = env.activeDeviceId;
    if (env.userActiveNow !== undefined) ctx.userActiveNow = env.userActiveNow;
    if (Object.keys(ctx).length > 0) trigger.context = ctx;
    this.publishEvent('ai.pig.life.proactive.trigger', trigger);
    if (this.onProactiveTrigger) {
      try {
        const r = this.onProactiveTrigger(trigger);
        if (r && typeof (r as Promise<unknown>).catch === 'function') (r as Promise<unknown>).catch(() => {});
      } catch {
        // Trigger consumer failure never breaks proactive decision evaluation.
      }
    }
  }

  evaluateProactive(input: EvaluateProactiveInput): {
    deliver: boolean;
    channel: ProactiveChannel;
    trigger?: ProactiveTrigger;
    reason?: string;
  } {
    const category = input.category || 'general';
    const urgency: ProactiveUrgency = input.urgency || 'normal';
    const nowMs = input.now !== undefined ? (typeof input.now === 'number' ? input.now : input.now.getTime()) : Date.now();
    const nowDate = new Date(nowMs);

    // proactiveEnabled gates ONLY proactive interruption judgment, never the main routine timer (tick).
    if (!this.proactiveEnabled && urgency !== 'emergency') {
      this.logProactive({ kind: 'proactive_disabled', category, delivered: false, createdAt: nowMs, channel: 'deferred', urgency, title: input.title });
      return { deliver: false, channel: 'deferred', reason: 'proactive_disabled' };
    }

    const makeTrigger = (channel: ProactiveChannel, reason?: string): ProactiveTrigger => ({
      triggerId: `pt_${randomUUID().replace(/-/g, '').slice(0, 18)}`,
      category,
      title: input.title,
      body: input.body,
      urgency,
      channel,
      createdAt: nowDate.toISOString(),
      ...(reason ? { reason } : {}),
    });

    // 1. Expired normal reminders beyond grace period are never re-sent.
    if (input.deadlineAt !== undefined && urgency !== 'emergency') {
      const deadlineMs = typeof input.deadlineAt === 'number' ? input.deadlineAt : Date.parse(String(input.deadlineAt));
      if (Number.isFinite(deadlineMs) && nowMs - deadlineMs > EXPIRED_GRACE_MS) {
        this.logProactive({
          kind: 'proactive_expired',
          category,
          delivered: false,
          createdAt: nowMs,
          channel: 'deferred',
          urgency,
          title: input.title,
        });
        return { deliver: false, channel: 'deferred', reason: 'expired_not_resent' };
      }
    }

    // 2. Emergency breaks through quiet hours / cooldown / rate limit / meeting DND.
    if (urgency === 'emergency') {
      const t = makeTrigger('popup', 'emergency');
      this.logProactive({
        kind: 'proactive_emergency',
        category,
        delivered: true,
        createdAt: nowMs,
        channel: 'popup',
        urgency,
        title: input.title,
      });
      this.emitProactiveTrigger(t);
      return { deliver: true, channel: 'popup', trigger: t };
    }

    // 3. Quiet hours, meeting DND, and user-inactive context: never popup, only deliver to inbox badge.
    const env = this.getEnvironmentContext();
    const inQuiet = isWithinQuietHours(nowDate, this.quietHours);
    const inMeeting = this.isInMeeting() || Boolean(env.inMeeting);
    const userInactive = env.userActiveNow === false && (urgency === 'low' || urgency === 'normal');
    if (inQuiet || inMeeting || userInactive) {
      const reason = inQuiet ? 'quiet_hours' : inMeeting ? 'in_meeting' : 'user_inactive';
      const t = makeTrigger('inbox_badge', reason);
      this.logProactive({
        kind: 'proactive_inbox_badge',
        category,
        delivered: true,
        createdAt: nowMs,
        channel: 'inbox_badge',
        urgency,
        title: input.title,
      });
      this.emitProactiveTrigger(t);
      return { deliver: true, channel: 'inbox_badge', reason, trigger: t };
    }

    // 4. Category cooldown for low/normal urgency.
    if (urgency === 'low' || urgency === 'normal') {
      const row = this.db.raw.prepare('SELECT last_at FROM proactive_cooldown WHERE category = ?').get(category) as any;
      // Guard against future timestamps (e.g. from simulated scenarios) suppressing real reminders for negative deltas.
      if (row && nowMs >= Number(row.last_at) && nowMs - Number(row.last_at) < this.cooldownMs) {
        this.logProactive({
          kind: 'proactive_cooldown',
          category,
          delivered: false,
          createdAt: nowMs,
          channel: 'deferred',
          urgency,
          title: input.title,
        });
        return { deliver: false, channel: 'deferred', reason: 'category_cooldown' };
      }
    }

    // 5. Hourly popup frequency cap -> inbox badge only (no popup).
    const countRow = this.db.raw
      .prepare(
        "SELECT COUNT(*) AS c FROM proactive_log WHERE kind = 'proactive' AND channel = 'popup' AND created_at >= ?",
      )
      .get(nowMs - 3600_000) as any;
    if (Number(countRow?.c ?? 0) >= this.maxProactivePerHour) {
      const t = makeTrigger('inbox_badge', 'max_proactive_per_hour');
      this.logProactive({
        kind: 'proactive_rate_limited',
        category,
        delivered: true,
        createdAt: nowMs,
        channel: 'inbox_badge',
        urgency,
        title: input.title,
      });
      this.emitProactiveTrigger(t);
      return { deliver: true, channel: 'inbox_badge', reason: 'max_proactive_per_hour', trigger: t };
    }

    // 6. Deliver popup.
    const tPopup = makeTrigger('popup');
    this.db.raw
      .prepare(
        'INSERT INTO proactive_cooldown (category, last_at) VALUES (?, ?) ON CONFLICT(category) DO UPDATE SET last_at = excluded.last_at',
      )
      .run(category, nowMs);
    this.logProactive({
      kind: 'proactive',
      category,
      delivered: true,
      createdAt: nowMs,
      channel: 'popup',
      urgency,
      title: input.title,
    });
    this.emitProactiveTrigger(tPopup);
    return { deliver: true, channel: 'popup', trigger: tPopup };
  }
}

export default RoutineCore;
