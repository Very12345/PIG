import { PigException } from '@pig/contract';

/**
 * Standard POSIX/Vixie 5-field cron (minute hour day-of-month month day-of-week):
 * supports `*`, `*\/n`, single values, comma lists and `a-b` / `a-b/n` ranges; Sunday accepts 0 or 7.
 * When both day-of-month and day-of-week are restricted (non-`*`), a date matches if either matches.
 */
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
  for (const rawPart of field.split(',')) {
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

export function nextCronOccurrenceMs(expr: string, fromMs: number): number {
  const parts = String(expr || '').trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid 5-field cron expression (无效 cron 表达式，需 5 段：分 时 日 月 周): ${expr}`);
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
  throw new PigException('PIG_INVALID_ARGUMENT', `Cron expression has no occurrence within a year (cron 表达式一年内无有效触发时间)：${expr}`);
}
