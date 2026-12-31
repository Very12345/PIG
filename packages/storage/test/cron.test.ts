import { describe, it, expect } from 'vitest';
import { nextCronOccurrenceMs } from '../src/index.js';

describe('F-79 Shared standard 5-field cron utility in @pig/storage', () => {
  it('implements POSIX/Vixie DOM/DOW OR rule and DOW 7=Sunday and strict validation', () => {
    const monJan5 = new Date(2026, 0, 5, 10, 0, 0);
    const nextVixie = new Date(nextCronOccurrenceMs('0 9 1,15 * 5', monJan5.getTime()));
    expect(nextVixie.getTime()).toBe(new Date(2026, 0, 9, 9, 0, 0).getTime());

    const sun = new Date(nextCronOccurrenceMs('0 7 * * 7', new Date(2026, 0, 2, 10, 0).getTime()));
    expect(sun.getDay()).toBe(0);

    for (const bad of ['60 * * * *', '* 25 * * *', '*/0 * * * *', '5-2 * * * *']) {
      expect(() => nextCronOccurrenceMs(bad, Date.now())).toThrowError(expect.objectContaining({ code: 'PIG_INVALID_ARGUMENT' }));
    }
    expect(() => nextCronOccurrenceMs('* * * *', Date.now())).toThrowError(/Invalid 5-field cron expression/);
    expect(() => nextCronOccurrenceMs('* * * * *', Number.NaN)).toThrowError(expect.objectContaining({ code: 'PIG_INVALID_ARGUMENT' }));
  });
});
