import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RoutineCore, nextCronOccurrenceMs } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

function makeRoutine(): RoutineCore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f77-cron-'));
  const r = new RoutineCore({ dataDir: dir, proactiveEnabled: false });
  cleanups.push(() => {
    try { r.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return r;
}

describe('F-77 Standard 5-field cron conformance and strict field validation in RoutineCore', () => {
  it('follows POSIX/Vixie DOM/DOW OR rule when both day fields are restricted, plus DOW 7=Sunday', () => {
    // 2026-01-05 is a Monday, 2026-01-09 is a Friday, 2026-01-15 is a Thursday
    const monJan5 = new Date(2026, 0, 5, 10, 0, 0);
    expect(monJan5.getDay()).toBe(1);

    // Vixie crontab man-page example: 0 9 1,15 * 5 -> 09:00 on 1st & 15th PLUS every Friday
    const nextVixie = new Date(nextCronOccurrenceMs('0 9 1,15 * 5', monJan5.getTime()));
    expect(nextVixie.getTime()).toBe(new Date(2026, 0, 9, 9, 0, 0).getTime());

    // 0 9 1 * 1 -> 09:00 on 1st of month OR every Monday (old AND skipped to next 1st that is Monday)
    const fromJan2 = new Date(2026, 0, 2, 10, 0, 0);
    expect(fromJan2.getDay()).toBe(5);
    const nextOr = new Date(nextCronOccurrenceMs('0 9 1 * 1', fromJan2.getTime()));
    expect(nextOr.getTime()).toBe(new Date(2026, 0, 5, 9, 0, 0).getTime());

    // Single-field restriction semantics unchanged: DOM-only and DOW-only
    const domOnly = new Date(nextCronOccurrenceMs('0 8 15 * *', fromJan2.getTime()));
    expect(domOnly.getDate()).toBe(15);
    expect(domOnly.getHours()).toBe(8);

    // DOW 7 is Sunday (alias of 0)
    const sun = new Date(nextCronOccurrenceMs('0 7 * * 7', fromJan2.getTime()));
    expect(sun.getDay()).toBe(0);
    expect(sun.getDate()).toBe(4);
    expect(sun.getHours()).toBe(7);
  });

  it('rejects out-of-range values, zero/fractional steps, inverted ranges and empty segments immediately with field-specific PIG_INVALID_ARGUMENT', () => {
    const badExprs = [
      '60 8 * * *',
      '0 24 * * *',
      '0 8 0 * *',
      '0 8 32 * *',
      '0 8 * 13 *',
      '0 8 * 0 *',
      '0 8 * * 8',
      '*/0 8 * * *',
      '1-10/0 8 * * *',
      '*/1.5 8 * * *',
      '50-70 8 * * *',
      '20-10 8 * * *',
      '1,,2 8 * * *',
      '1, 8 * * *',
      'a 8 * * *',
    ];
    for (const expr of badExprs) {
      const t0 = Date.now();
      let code = '';
      let msg = '';
      try { nextCronOccurrenceMs(expr, Date.now()); } catch (err: any) {
        code = String(err?.code ?? '');
        msg = String(err?.message ?? '');
      }
      expect(code, `expr=${expr}`).toBe('PIG_INVALID_ARGUMENT');
      expect(msg, `expr=${expr} must fail validation rather than scan a full year`).not.toContain('一年内无有效触发时间');
      expect(Date.now() - t0, `expr=${expr} must reject fast`).toBeLessThan(200);
    }
    expect(() => nextCronOccurrenceMs('0 8 * * *', NaN)).toThrowError(/fromMs|时间/);

    // Invalid cron on addRoutine writes ZERO rows
    const rc = makeRoutine();
    expect(() => rc.addRoutine({ name: 'bad cron', kind: 'cron', cronExpr: '0 25 * * *', action: { goal: 'x' } } as any)).toThrowError();
    expect(rc.listRules()).toHaveLength(0);
  });

  it('normalizes daysOfWeek 7 -> 0 for Sunday and rejects out-of-range or non-integer daysOfWeek entries', () => {
    const rc = makeRoutine();
    const id = rc.addRoutine({ name: 'weekly sun', kind: 'daily', timeOfDay: '08:00', daysOfWeek: [7], action: { goal: 'g' } } as any);
    const rule = rc.listRules().find((r: any) => (r.ruleId ?? r.id) === id || r.ruleId === id) as any;
    expect(rule).toBeTruthy();
    const nextMs = Date.parse(rule.nextRunAt);
    expect(new Date(nextMs).getDay()).toBe(0); // must actually land on Sunday (getDay()===0), never fall back to tomorrow daily

    expect(() => rc.addRoutine({ name: 'bad dow', kind: 'daily', timeOfDay: '08:00', daysOfWeek: [9], action: { goal: 'g' } } as any)).toThrowError();
    expect(() => rc.addRoutine({ name: 'bad dow2', kind: 'daily', timeOfDay: '08:00', daysOfWeek: [1.5], action: { goal: 'g' } } as any)).toThrowError();
    expect(rc.listRules()).toHaveLength(1);
  });

  it('keeps existing valid cron forms working (step, weekday range, plain DOW=0)', () => {
    const from = new Date(2026, 0, 5, 10, 7, 30); // Monday 10:07:30
    expect(new Date(nextCronOccurrenceMs('*/15 * * * *', from.getTime())).getTime()).toBe(new Date(2026, 0, 5, 10, 15, 0).getTime());
    // Weekend skip: Sat Jan 3 10:00 -> Mon Jan 5 09:00 for 0 9 * * 1-5
    const sat = new Date(2026, 0, 3, 10, 0, 0);
    expect(new Date(nextCronOccurrenceMs('0 9 * * 1-5', sat.getTime())).getTime()).toBe(new Date(2026, 0, 5, 9, 0, 0).getTime());
    // DOW 0 Sunday from Friday Jan 2 -> Sunday Jan 4 07:00
    const fri = new Date(2026, 0, 2, 10, 0, 0);
    expect(new Date(nextCronOccurrenceMs('0 7 * * 0', fri.getTime())).getTime()).toBe(new Date(2026, 0, 4, 7, 0, 0).getTime());
  });
});
