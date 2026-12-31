import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { makeDefaultDesktopSnapshot } from '../packages/energy-core/src/index.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { EnergyAutonomyController } from '../packages/runtime/src/energy-autonomy.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

function makeLowBatterySnap(nodeId: string, soc = 15) {
  const full = 60;
  return {
    ...makeDefaultDesktopSnapshot(nodeId),
    powerSource: 'battery',
    chargingState: 'discharging',
    isCharging: false,
    netDischarging: true,
    socPercent: soc,
    batteryPercent: { value: soc, meta: { quality: 'measured', source: 'ladder-test' } },
    availableEnergyWh: { value: (soc / 100) * full, meta: { quality: 'measured', source: 'ladder-test' } },
    estimatedRuntimeSec: { value: 600, meta: { quality: 'estimated', source: 'ladder-test' } },
    dischargeWatts: { value: 14, meta: { quality: 'measured', source: 'ladder-test' } },
    capacityLevel: soc <= 10 ? 'critical' : soc <= 20 ? 'low' : 'normal',
    adapterOrInputQuality: 'adequate',
    batterySaverOn: false,
    source: 'ladder-test',
  };
}

function makeAcSnap(nodeId: string, soc = 60) {
  return {
    ...makeDefaultDesktopSnapshot(nodeId),
    powerSource: 'ac',
    chargingState: 'charging',
    isCharging: true,
    netDischarging: false,
    socPercent: soc,
    batteryPercent: { value: soc, meta: { quality: 'measured', source: 'ladder-test' } },
    adapterOrInputQuality: 'adequate',
    capacityLevel: 'normal',
    source: 'ladder-test',
  };
}

describe('F-34/F-35 Five-step runtime energy autonomy ladder (PLAN §9.9 / §13.4)', () => {
  it('escalates strictly 1->2->3->4->5 on dwell, emits real Display notifications without per-tick spam, shrinks E_allocatable and computes real deadline risks', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ladder-seq-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    const t0 = 1_700_000_000_000;
    // Create two queued tasks: one near hard deadline (within 10m of t4), one without hard deadline
    const tNearHard = rt.workflow.createTask({
      goal: 'near deadline task',
      deadline: new Date(t0 + 33_000 + 5 * 60_000).toISOString(),
      dag: [{ stepId: 's1', kind: 'transform', dependsOn: [] }] as any,
    });
    const tNonHard = rt.workflow.createTask({
      goal: 'non urgent queued task',
      dag: [{ stepId: 's1', kind: 'transform', dependsOn: [] }] as any,
    });

    const ctrl = new EnergyAutonomyController(rt, {
      subscribeSnapshots: false,
      thresholds: { stepDwellMs: 10_000, plugInCountdownMs: 30_000, lowBatteryPercent: 65, shedExtraReservePercent: 0.15, deferExtraReservePercent: 0.25 },
    });
    ctrl.start();
    cleanups.push(() => ctrl.stop());

    rt.energy.setSnapshot(makeLowBatterySnap(rt.nodeId, 60));
    expect(ctrl.getStatus().level).toBe(0); // subscribeSnapshots:false -> manual only, no auto race

    const allocBefore = Number(rt.energy.getBudgetState().E_allocatable);
    expect(allocBefore).toBeGreaterThan(0);

    const s1 = await ctrl.evaluateNow({ atMs: t0 }) as any;
    expect(s1.level).toBe(1);
    expect(s1.kind).toBe('migrate_offload');
    expect(s1.history.at(-1).detail.migratedCount).toBe(0); // honest zero when no offload target/hook

    // Still within 10s dwell -> stays level 1
    expect(((await ctrl.evaluateNow({ atMs: t0 + 5_000 })) as any).level).toBe(1);

    // t0+11s -> level 2 + real Display notification
    const s2 = await ctrl.evaluateNow({ atMs: t0 + 11_000 }) as any;
    expect(s2.level).toBe(2);
    expect(s2.kind).toBe('notify_plug_in_countdown');
    expect(s2.plugInDeadlineMs).toBe(t0 + 11_000 + 30_000);
    const inboxStr2 = JSON.stringify(rt.display.getInbox());
    expect(inboxStr2).toContain('电量不足，请连接外部电源');
    const inboxCount2 = JSON.stringify(rt.display.getInbox()).split('电量不足，请连接外部电源').length - 1;

    // Repeated eval inside level-2 dwell -> NO extra notifications spam and stays level 2
    await ctrl.evaluateNow({ atMs: t0 + 15_000 });
    const inboxCount2After = JSON.stringify(rt.display.getInbox()).split('电量不足，请连接外部电源').length - 1;
    expect(inboxCount2After).toBe(inboxCount2);

    // t0+22s -> level 3 elastic load shed: real E_allocatable shrinks vs before
    const s3 = await ctrl.evaluateNow({ atMs: t0 + 22_000 }) as any;
    expect(s3.level).toBe(3);
    expect(s3.extraReservePercent).toBeCloseTo(0.15, 6);
    const allocAfterShed = Number(rt.energy.getBudgetState().E_allocatable);
    expect(allocAfterShed).toBeLessThan(allocBefore);

    // t0+33s -> level 4 defer non-hard + report hard deadline risk with real task ids
    const s4 = await ctrl.evaluateNow({ atMs: t0 + 33_000 }) as any;
    expect(s4.level).toBe(4);
    expect(s4.deferReport).toBeTruthy();
    expect(s4.deferReport.hardDeadlineRiskTaskIds).toContain(tNearHard);
    expect(s4.deferReport.deferredTaskIds).toContain(tNonHard);
    expect(s4.deferReport.hardDeadlineRiskTaskIds).not.toContain(tNonHard);

    // t0+44s -> level 5 hard pause constraint for non-bypassable non-AC calls, interactive bypass preserved
    const s5 = await ctrl.evaluateNow({ atMs: t0 + 44_000 }) as any;
    expect(s5.level).toBe(5);
    expect(s5.hardPauseActive).toBe(true);
    const cNonBypass = rt.energy.getEnergyConstraint({ computeClass: 'cpu_heavy', taskEnergyWh: 1 });
    expect(cNonBypass.allowed).toBe(false);
    expect(cNonBypass.reasons).toContain('energy_autonomy_pause');
    const cBypass = rt.energy.getEnergyConstraint({ computeClass: 'cpu_heavy', taskEnergyWh: 1, interactive: true });
    expect(cBypass.allowed).toBe(true);
  }, 90_000);

  it('end-to-end: running Workflow hits real PIG_ENERGY_CONSTRAINT checkpoint pause at step 2, then AC recovery auto-resumes to succeeded without manual resumeTask', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ladder-e2e-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { releaseStep1?.(); } catch {} try { await rt.stop(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    let releaseStep1!: () => void;
    const step1Gate = new Promise<void>((r) => { releaseStep1 = r; });
    let step1Started!: () => void;
    const step1StartedP = new Promise<void>((r) => { step1Started = r; });
    let step2Calls = 0;

    // capabilityId starts with 'compute.' -> Gateway auto-enforces EnergyCore.assertEnergyAllowed
    rt.capabilities.register({
      capabilityId: 'compute.ladder_e2e_job',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      handler: async (input: any) => {
        if (input.phase === 1) {
          step1Started();
          await step1Gate;
          return { phase: 1, done: true };
        }
        step2Calls++;
        return { phase: 2, done: true };
      },
    });

    const taskId = rt.workflow.createTask({
      goal: 'ladder pause resume e2e',
      dag: [
        { stepId: 'p1', kind: 'capability', capabilityId: 'compute.ladder_e2e_job', input: { phase: 1 }, dependsOn: [] },
        { stepId: 'p2', kind: 'capability', capabilityId: 'compute.ladder_e2e_job', input: { phase: 2 }, dependsOn: [0] },
      ] as any,
    });

    // Fresh AC snapshot so step 1 passes gateway energy/staleness check deterministically and reaches handler gate
    rt.energy.setSnapshot(makeAcSnap(rt.nodeId, 80));
    const runP = rt.workflow.executeTask(taskId);
    await Promise.race([step1StartedP, new Promise((_, rej) => setTimeout(() => rej(new Error('step1 did not start')), 15000))]);
    // Switch to fresh low-battery snapshot (not stale) while step 1 is inside handler so ladder engages and step 2 gets paused
    rt.energy.setSnapshot(makeLowBatterySnap(rt.nodeId, 12));

    const ctrl = rt.getEnergyAutonomyController(); // manual clock controller (subscribeSnapshots false)
    ctrl.thresholds.stepDwellMs = 0; // allow immediate sequential advancement in controlled test steps
    const tBase = Date.now() + 100_000;

    // Drive ladder to level 5 (hard pause active) BEFORE releasing step 1 gate so step 2 hits energy pause
    for (let step = 1; step <= 5; step++) {
      const st = await ctrl.evaluateNow({ atMs: tBase + step * 1000 }) as any;
      expect(st.level).toBe(step);
    }
    expect(rt.energy.getAutonomyHardPause()).toBe(true);

    releaseStep1();
    const runResult = await runP;
    expect(runResult.status).toBe('paused_checkpoint');
    const taskMid = rt.workflow.getTask(taskId) as any;
    expect(taskMid.status).toBe('paused_checkpoint');
    expect(step2Calls).toBe(0); // step 2 was NOT executed under hard pause — real gateway energy gate blocked it

    // Plug in AC power -> EnergyCore.onPowerSnapshot fires on snapshot store; explicit evaluateNow awaits full recovery + resumeDeferredTasks
    const acSnap = makeAcSnap(rt.nodeId, 55);
    rt.energy.setSnapshot(acSnap);
    const recStatus = await ctrl.evaluateNow({ atMs: tBase + 30_000 }) as any;
    expect(recStatus.level).toBe(0);
    expect(recStatus.inDeficit).toBe(false);
    expect(recStatus.hardPauseActive).toBe(false);
    expect(recStatus.extraReservePercent).toBe(0);
    expect(recStatus.history.at(-1).kind).toBe('recovered');

    for (let i = 0; i < 100; i++) {
      const st = String((rt.workflow.getTask(taskId) as any).status);
      if (st === 'succeeded') break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(String((rt.workflow.getTask(taskId) as any).status)).toBe('succeeded');
    expect(step2Calls).toBe(1); // step 2 executed exactly once after AC recovery
  }, 90_000);

  it('event-driven mode reacts to real energy.setSnapshot without manual evaluateNow and stop() unsubscribes + releases holds', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ladder-ev-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    const ctrl = new EnergyAutonomyController(rt, {
      subscribeSnapshots: true,
      thresholds: { stepDwellMs: 60_000, lowBatteryPercent: 25 },
    });
    ctrl.start();

    // Put EnergyCore holds into non-zero state first to prove stop() releases them
    rt.energy.setAutonomyExtraReservePercent(0.15);
    rt.energy.setAutonomyHardPause(true);

    const lowSnap = makeLowBatterySnap(rt.nodeId, 14);
    rt.energy.setSnapshot(lowSnap);
    let level = 0;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 50));
      level = Number(ctrl.getStatus().level);
      if (level === 1) break;
    }
    expect(level).toBe(1); // event-driven onPowerSnapshot triggered evaluation automatically

    ctrl.stop();
    expect(ctrl.getStatus().running).toBe(false);
    expect(rt.energy.getAutonomyHardPause()).toBe(false);
    expect(rt.energy.getAutonomyExtraReservePercent()).toBe(0);

    rt.energy.setSnapshot(lowSnap);
    await new Promise((r) => setTimeout(r, 200));
    expect(ctrl.getStatus().level).toBe(0); // no zombie evaluation after stop/unsubscribe
  }, 60_000);

  it('HTTP management routes work with scope mapping and clean up on stop', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ladder-http-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    expect(requiredScopeForRequest('GET', '/v1/energy/autonomy-ladder')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/energy/autonomy-ladder/start')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/energy/autonomy-ladder/stop')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/energy/autonomy-ladder/evaluate')).toBe('admin');

    const g0: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder`)).json();
    expect(g0.ok).toBe(true);
    expect(g0.enabled).toBe(false);

    const st: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscribeSnapshots: false, thresholds: { stepDwellMs: 5000 } }),
    })).json();
    expect(st.ok).toBe(true);
    expect(st.enabled).toBe(true);
    expect(st.running).toBe(true);

    rt.energy.setSnapshot(makeLowBatterySnap(rt.nodeId, 15));
    const t0 = Date.now() + 100_000;
    const ev1: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ atMs: t0 }),
    })).json();
    expect(ev1.ok).toBe(true);
    expect(ev1.status.level).toBe(1);

    const ev2: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder/evaluate`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ atMs: t0 + 6000 }),
    })).json();
    expect(ev2.status.level).toBe(2);

    const stopRes: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    expect(stopRes.stopped).toBe(true);
    expect(stopRes.enabled).toBe(false);
    expect(stopRes.hardPauseActive).toBe(false);
    expect(stopRes.extraReservePercent).toBe(0);
  }, 90_000);
});
