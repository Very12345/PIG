import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EnergyCore, makeDefaultDesktopSnapshot, evaluateModeSchedules, parseModeScheduleRules } from '../packages/energy-core/src/index.js';
import { SqliteDb } from '../packages/storage/src/index.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

const localMs = (dayOfMonth: number, hour: number, minute: number) =>
  new Date(2027, 0, dayOfMonth, hour, minute, 0, 0).getTime(); // Jan 4, 2027 is Monday (day=1)

describe('F-26/F-27 EnergyCore schedule/power/scene-driven mode automation with manual and battery safety guards', () => {
  it('matches half-open and overnight windows (day-of-week anchored to start day), power source, sceneTag, priority and validates rules', () => {
    expect(new Date(2027, 0, 4).getDay()).toBe(1); // sanity: Monday

    const sceneRule = parseModeScheduleRules([
      { id: 'scene-study', mode: 'Performance', startMinute: 600, endMinute: 720, sceneTag: 'focus-study', priority: 10 },
      { id: 'day-default', mode: 'Balanced', startMinute: 540, endMinute: 1080, priority: 0 },
    ]);

    const monNight = [{ id: 'mon-night-battery', mode: 'Battery Saver', startMinute: 1320, endMinute: 420, daysOfWeek: [1], powerSource: 'battery' }] as any;

    // Boundary [start, end): 22:00 included, 07:00 excluded
    expect(evaluateModeSchedules(monNight, { at: new Date(localMs(4, 22, 0)), powerSource: 'battery' }).rule?.id).toBe('mon-night-battery');
    expect(evaluateModeSchedules(monNight, { at: new Date(localMs(5, 6, 59)), powerSource: 'battery' }).rule?.id).toBe('mon-night-battery');
    expect(evaluateModeSchedules(monNight, { at: new Date(localMs(5, 7, 0)), powerSource: 'battery' }).rule).toBeNull();
    // Tuesday late night belongs to startDay=2, not in daysOfWeek [1]
    expect(evaluateModeSchedules(monNight, { at: new Date(localMs(5, 23, 0)), powerSource: 'battery' }).rule).toBeNull();
    // powerSource filter: AC excluded for battery-only rule
    expect(evaluateModeSchedules(monNight, { at: new Date(localMs(4, 23, 0)), powerSource: 'ac' }).rule).toBeNull();

    // sceneTag filter: rule with sceneTag never fires without matching scene context
    expect(evaluateModeSchedules(sceneRule, { at: new Date(localMs(4, 10, 0)), powerSource: 'ac', sceneTag: 'focus-study' }).rule?.id).toBe('scene-study');
    expect(evaluateModeSchedules(sceneRule, { at: new Date(localMs(4, 10, 0)), powerSource: 'ac', sceneTag: 'meeting' }).rule?.id).toBe('day-default');
    expect(evaluateModeSchedules(sceneRule, { at: new Date(localMs(4, 10, 0)), powerSource: 'ac' }).rule?.id).toBe('day-default');
    // Higher priority overrides lower even when earlier in list is lower
    const prioRules = parseModeScheduleRules([
      { id: 'low', mode: 'Balanced', startMinute: 0, endMinute: 720, priority: 0 },
      { id: 'high', mode: 'Performance', startMinute: 0, endMinute: 720, priority: 99 },
      { id: 'high-tie-later', mode: 'Battery Saver', startMinute: 0, endMinute: 720, priority: 99 },
    ]);
    expect(evaluateModeSchedules(prioRules, { at: new Date(localMs(4, 8, 0)), powerSource: 'ac' }).rule?.id).toBe('high');

    for (const bad of [
      [{ id: 'eq', mode: 'Balanced', startMinute: 100, endMinute: 100 }],
      [{ id: 'badmode', mode: 'Turbo', startMinute: 10, endMinute: 20 }],
      [{ id: 'badday', mode: 'Balanced', startMinute: 10, endMinute: 20, daysOfWeek: [7] }],
      [{ id: 'dup', mode: 'Balanced', startMinute: 10, endMinute: 20 }, { id: 'dup', mode: 'Performance', startMinute: 30, endMinute: 40 }],
    ]) {
      expect(() => parseModeScheduleRules(bad)).toThrowError(/Invalid energy mode schedule rule/);
      try { parseModeScheduleRules(bad); } catch (e: any) { expect(e.code).toBe('PIG_INVALID_ARGUMENT'); }
    }
  });

  it('applies mode with manual hold and battery safety protection and persists rules across SQLite reopen', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-energy-sched-'));
    let db1: SqliteDb | undefined = new SqliteDb(path.join(dir, 'energy.db'));
    cleanups.push(async () => {
      try { db1?.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* ignore */ }
    });
    const e1 = new EnergyCore({ nodeId: 'sched-node', db: db1 });
    const mon10 = localMs(4, 10, 0);
    e1.setMode('Balanced', { source: 'schedule' });

    const res = e1.setModeSchedules([
      { id: 'work-saver', mode: 'Battery Saver', startMinute: 9 * 60, endMinute: 12 * 60, priority: 0 },
    ], { applyNow: false });
    expect(res.schedules.length).toBe(1);
    expect(res.applied).toBeUndefined();

    const r1 = e1.applyModeSchedule({ atMs: mon10, powerSource: 'ac' });
    expect(r1).toMatchObject({ changed: true, fromMode: 'Balanced', toMode: 'Battery Saver', matchedRuleId: 'work-saver', reason: 'switched' });
    expect(e1.getLastScheduleRuleId()).toBe('work-saver');
    expect(e1.getMode()).toBe('Battery Saver');

    // Idempotent when already in mode
    expect(e1.applyModeSchedule({ atMs: mon10 + 60_000, powerSource: 'ac' }).reason).toBe('already_in_mode');

    // Manual setMode sets 15min hold -> schedule blocked inside window, allowed after hold expires
    e1.setMode('Performance', { atMs: mon10 });
    const held = e1.applyModeSchedule({ atMs: mon10 + 5 * 60_000, powerSource: 'ac' });
    expect(held).toMatchObject({ changed: false, reason: 'manual_hold_active', toMode: 'Performance' });
    expect(e1.getMode()).toBe('Performance');
    const afterHold = e1.applyModeSchedule({ atMs: mon10 + 16 * 60_000, powerSource: 'ac' });
    expect(afterHold).toMatchObject({ changed: true, toMode: 'Battery Saver' });

    // Critical battery protection: rule targeting Performance must NOT switch while discharging critical battery
    const mon14 = localMs(4, 14, 0);
    e1.setModeSchedules([{ id: 'day-perf', mode: 'Performance', startMinute: 13 * 60, endMinute: 15 * 60 }], { applyNow: false });
    e1.setSnapshot({
      ...makeDefaultDesktopSnapshot('sched-node'),
      powerSource: 'battery',
      chargingState: 'discharging',
      netDischarging: true,
      capacityLevel: 'critical',
      socPercent: 4,
      adapterOrInputQuality: 'adequate',
    });
    const protectedRes = e1.applyModeSchedule({ atMs: mon14, ignoreManualHold: true });
    expect(protectedRes).toMatchObject({ changed: false, reason: 'battery_protect', toMode: e1.getMode() });
    expect(e1.getMode()).not.toBe('Performance');

    // Schedule outside all windows leaves mode unchanged (no oscillation/fallback)
    const offWindow = e1.applyModeSchedule({ atMs: localMs(4, 16, 0), ignoreManualHold: true });
    expect(offWindow).toMatchObject({ changed: false, reason: 'no_matching_rule' });

    // Reopen SQLite on disk with a fresh EnergyCore -> rules & mode survive
    e1.stopModeScheduleLoop();
    const modeBeforeClose = e1.getMode();
    db1.close();
    db1 = undefined;
    const db2 = new SqliteDb(path.join(dir, 'energy.db'));
    cleanups.push(() => { try { db2.close(); } catch {} });
    const e2 = new EnergyCore({ nodeId: 'sched-node', db: db2 });
    cleanups.push(() => { try { e2.stopModeScheduleLoop(); } catch {} });
    expect(e2.getModeSchedules()).toEqual([{ id: 'day-perf', mode: 'Performance', startMinute: 780, endMinute: 900 }]);
    expect(e2.getMode()).toBe(modeBeforeClose);
    // Persisted non-empty rules auto-resume background schedule timer on restart (timer is unref'd and stopped by close/stop)
    expect((e2 as any).modeScheduleTimer).toBeDefined();
    e2.close();
  });

  it('runs background schedule tick loop, auto-applies matching mode and stops cleanly', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-energy-loop-'));
    const db = new SqliteDb(path.join(dir, 'energy.db'));
    const e = new EnergyCore({ nodeId: 'loop-node', db });
    cleanups.push(async () => {
      try { e.stopModeScheduleLoop(); } catch {}
      try { db.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });

    const now = new Date();
    const curMin = now.getHours() * 60 + now.getMinutes();
    const start = (curMin - 5 + 1440) % 1440;
    const end = (start + 10) % 1440; // 10-min window always containing current minute
    e.setMode('Balanced', { source: 'schedule' });
    e.setModeSchedules(
      [{ id: 'live-window', mode: 'Battery Saver', startMinute: start, endMinute: end, powerSource: 'any' }],
      { applyNow: false, intervalMs: 60 },
    );

    for (let i = 0; i < 80 && e.getMode() !== 'Battery Saver'; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(e.getMode()).toBe('Battery Saver');

    // Stop loop -> manual mode change afterwards is NOT reverted by timer
    e.stopModeScheduleLoop();
    e.setMode('Performance', { source: 'schedule' });
    await new Promise((r) => setTimeout(r, 180));
    expect(e.getMode()).toBe('Performance');

    // setModeSchedules([]) also stops the loop
    e.setModeSchedules([{ id: 'live-window', mode: 'Battery Saver', startMinute: start, endMinute: end, powerSource: 'any' }], { applyNow: false, intervalMs: 60 });
    expect((e as any).modeScheduleTimer).toBeDefined();
    e.setModeSchedules([]);
    expect((e as any).modeScheduleTimer).toBeUndefined();
  });

  it('exposes admin/cores:read-scoped HTTP endpoints and cleans schedule loop on runtime stop', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-energy-http-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => {
      await rt.stop();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    expect(requiredScopeForRequest('GET', '/v1/energy/mode-schedules')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/energy/mode-schedules')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/energy/mode-schedules/apply')).toBe('admin');

    const g0 = await (await fetch(`${srv.url}/v1/energy/mode-schedules`)).json() as any;
    expect(g0.ok).toBe(true);
    expect(g0.schedules).toEqual([]);
    expect(g0.mode).toBe('Balanced');

    // Invalid rule via HTTP -> 400 with honest validation error
    const bad = await fetch(`${srv.url}/v1/energy/mode-schedules`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schedules: [{ id: 'bad', mode: 'Balanced', startMinute: 200, endMinute: 200 }] }),
    });
    expect(bad.status).toBe(400);

    // Configure active-now rule via HTTP -> applies immediately and starts interval loop
    const now = new Date();
    const curMin = now.getHours() * 60 + now.getMinutes();
    const start = (curMin - 5 + 1440) % 1440;
    const end = (start + 10) % 1440;
    const postRes = await fetch(`${srv.url}/v1/energy/mode-schedules`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        intervalMs: 500,
        schedules: [{ id: 'http-live', mode: 'Battery Saver', startMinute: start, endMinute: end, powerSource: 'any' }],
      }),
    });
    expect(postRes.status).toBe(200);
    const pj = await postRes.json() as any;
    expect(pj.applied?.changed).toBe(true);
    expect(pj.mode).toBe('Battery Saver');
    expect((rt.energy as any).modeScheduleTimer).toBeDefined();

    const g1 = await (await fetch(`${srv.url}/v1/energy/mode-schedules`)).json() as any;
    expect(g1.schedules.length).toBe(1);
    expect(g1.lastScheduleRuleId).toBe('http-live');

    // Manual apply endpoint with explicit sceneTag filter (no match -> reason no_matching_rule, mode unchanged)
    const ap = await (await fetch(`${srv.url}/v1/energy/mode-schedules/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sceneTag: 'nonexistent-scene-tag' }),
    })).json() as any;
    expect(ap.ok).toBe(true);
    expect(ap.changed).toBe(false);

    // Clearing schedules stops timer
    const clear = await (await fetch(`${srv.url}/v1/energy/mode-schedules`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ schedules: [] }),
    })).json() as any;
    expect(clear.ok).toBe(true);
    expect(clear.schedules).toEqual([]);
    expect((rt.energy as any).modeScheduleTimer).toBeUndefined();
  }, 90_000);
});
