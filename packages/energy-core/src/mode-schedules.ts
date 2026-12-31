import { PigException } from '@pig/contract';
import { EnergyModeSchema, type EnergyMode } from './snapshot.js';

export interface EnergyModeScheduleRule {
  id: string;
  mode: EnergyMode;
  /** Local start minute of day in 0..1439 (window is half-open [start, end)). */
  startMinute: number;
  /** Local end minute of day in 0..1439; endMinute < startMinute wraps past midnight. Must differ from startMinute. */
  endMinute: number;
  /** 0 (Sunday) .. 6 (Saturday). For overnight windows, applies to the day the window STARTS. Omit = every day. */
  daysOfWeek?: number[];
  /** Match AC-powered sources vs battery-discharging; default 'any'. */
  powerSource?: 'ac' | 'battery' | 'any';
  /** Optional scene tag filter: rule with sceneTag only applies when caller supplies the exact same sceneTag. */
  sceneTag?: string;
  /** Higher priority wins among simultaneously matching rules; ties broken by array order (earlier wins). Default 0. */
  priority?: number;
}

function invalid(msg: string): never {
  throw new PigException('PIG_INVALID_ARGUMENT', `Invalid energy mode schedule rule: ${msg}`, { retryable: false });
}

function isMinuteInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 1439;
}

export function parseModeScheduleRule(raw: unknown): EnergyModeScheduleRule {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) invalid('rule must be an object');
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim() : '';
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(id)) invalid('id must match ^[A-Za-z0-9_-]{1,64}$');
  const modeParsed = EnergyModeSchema.safeParse(r.mode);
  if (!modeParsed.success) invalid(`unsupported mode ${String(r.mode)}`);
  if (!isMinuteInt(r.startMinute) || !isMinuteInt(r.endMinute)) invalid('startMinute/endMinute must be integers in 0..1439');
  if (r.startMinute === r.endMinute) invalid('startMinute and endMinute must differ (no zero-length or ambiguous 24h windows)');

  let daysOfWeek: number[] | undefined;
  if (r.daysOfWeek !== undefined) {
    if (!Array.isArray(r.daysOfWeek) || r.daysOfWeek.length === 0) invalid('daysOfWeek must be a non-empty array when provided');
    for (const d of r.daysOfWeek) {
      if (typeof d !== 'number' || !Number.isInteger(d) || d < 0 || d > 6) invalid('daysOfWeek entries must be integers 0..6 (0=Sunday)');
    }
    daysOfWeek = [...new Set(r.daysOfWeek as number[])].sort((a, b) => a - b);
  }

  let powerSource: 'ac' | 'battery' | 'any' | undefined;
  if (r.powerSource !== undefined) {
    if (r.powerSource !== 'ac' && r.powerSource !== 'battery' && r.powerSource !== 'any') invalid("powerSource must be 'ac', 'battery' or 'any'");
    powerSource = r.powerSource;
  }

  let sceneTag: string | undefined;
  if (r.sceneTag !== undefined) {
    if (typeof r.sceneTag !== 'string' || !r.sceneTag.trim()) invalid('sceneTag must be a non-empty string when provided');
    sceneTag = r.sceneTag.trim().slice(0, 80);
  }

  let priority: number | undefined;
  if (r.priority !== undefined) {
    if (typeof r.priority !== 'number' || !Number.isInteger(r.priority) || Math.abs(r.priority) > 1_000_000) {
      invalid('priority must be an integer within +/-1000000');
    }
    priority = r.priority;
  }

  return {
    id,
    mode: modeParsed.data,
    startMinute: r.startMinute,
    endMinute: r.endMinute,
    ...(daysOfWeek ? { daysOfWeek } : {}),
    ...(powerSource !== undefined ? { powerSource } : {}),
    ...(sceneTag !== undefined ? { sceneTag } : {}),
    ...(priority !== undefined ? { priority } : {}),
  };
}

export function parseModeScheduleRules(raw: unknown): EnergyModeScheduleRule[] {
  if (!Array.isArray(raw)) invalid('schedules must be an array');
  const parsed = raw.map(parseModeScheduleRule);
  const ids = new Set<string>();
  for (const r of parsed) {
    if (ids.has(r.id)) invalid(`duplicate schedule rule id '${r.id}'`);
    ids.add(r.id);
  }
  return parsed;
}

export function ruleMatchesScheduleWindow(
  rule: EnergyModeScheduleRule,
  at: Date,
  powerSource: 'ac' | 'battery' | 'unknown',
  sceneTag?: string,
): boolean {
  const m = at.getHours() * 60 + at.getMinutes();
  let startDay = at.getDay();
  let inWindow = false;
  if (rule.startMinute < rule.endMinute) {
    inWindow = m >= rule.startMinute && m < rule.endMinute;
  } else if (rule.startMinute > rule.endMinute) {
    inWindow = m >= rule.startMinute || m < rule.endMinute;
    // Early-morning tail after midnight belongs to the window started the previous day.
    if (m < rule.endMinute) startDay = (startDay + 6) % 7;
  }
  if (!inWindow) return false;
  if (rule.daysOfWeek && rule.daysOfWeek.length > 0 && !rule.daysOfWeek.includes(startDay)) return false;
  const psMode = rule.powerSource ?? 'any';
  if (psMode !== 'any' && psMode !== powerSource) return false;
  if (rule.sceneTag !== undefined && rule.sceneTag !== (sceneTag ?? '')) return false;
  return true;
}

export function evaluateModeSchedules(
  rules: EnergyModeScheduleRule[],
  opts: { at: Date; powerSource: 'ac' | 'battery' | 'unknown'; sceneTag?: string },
): { rule: EnergyModeScheduleRule | null; reason: string } {
  const matching: Array<{ rule: EnergyModeScheduleRule; index: number }> = [];
  rules.forEach((rule, index) => {
    if (ruleMatchesScheduleWindow(rule, opts.at, opts.powerSource, opts.sceneTag)) matching.push({ rule, index });
  });
  if (matching.length === 0) return { rule: null, reason: 'no_matching_rule' };
  matching.sort((a, b) => ((b.rule.priority ?? 0) - (a.rule.priority ?? 0)) || (a.index - b.index));
  return { rule: matching[0].rule, reason: 'matched' };
}
