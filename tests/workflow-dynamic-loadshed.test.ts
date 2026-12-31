import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WorkflowEngine } from '../packages/workflow-core/src/index.js';
import { makeDefaultDesktopSnapshot } from '../packages/energy-core/src/index.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

function fourStepDag() {
  return {
    maxConcurrency: 4,
    steps: [
      { stepId: 'a', capabilityId: 'ls.probeJob', dependsOn: [] },
      { stepId: 'b', capabilityId: 'ls.probeJob', dependsOn: [] },
      { stepId: 'c', capabilityId: 'ls.probeJob', dependsOn: [] },
      { stepId: 'd', capabilityId: 'ls.probeJob', dependsOn: [] },
    ],
  } as any;
}

describe('F-36/F-37 Workflow dynamic per-wave concurrency cap and level-3 elastic load shedding', () => {
  it('WorkflowEngine dynamic cap provider caps wave peakActive exactly and adapts between waves', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wf-dyncap-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

    async function runProbe(capProvider?: () => number | undefined): Promise<number> {
      let active = 0;
      let peak = 0;
      const wf = new WorkflowEngine({
        dbPath: path.join(dir, `wf-${Math.random().toString(36).slice(2)}.db`),
        maxStepConcurrency: 4,
        gateway: {
          invoke: async () => {
            active++;
            peak = Math.max(peak, active);
            await new Promise((r) => setTimeout(r, 35));
            active--;
            return { ok: true };
          },
        },
      });
      try {
        if (capProvider) wf.setDynamicConcurrencyCapProvider(capProvider);
        const tid = wf.createTask({ goal: 'probe concurrency', dag: fourStepDag() });
        const res = await wf.executeTask(tid);
        expect(res.status).toBe('succeeded');
        return peak;
      } finally {
        wf.close();
      }
    }

    expect(await runProbe()).toBe(4);
    expect(await runProbe(() => 2)).toBe(2);
    expect(await runProbe(() => 99)).toBe(4); // cap above configured maxConcurrency never raises maxConcurrency
    expect(await runProbe(() => { throw new Error('cap_provider_error'); })).toBe(4); // provider error safe fallback

    // Dynamic mid-run change between waves: wave 1 cap 2 runs concurrently, then provider switches cap to 1 -> wave 2 strictly serial
    let active2 = 0, wave2Peak = 0, doneWave1 = 0;
    let liveCap: number | undefined = 2;
    const wf2 = new WorkflowEngine({
      dbPath: path.join(dir, 'wf-two-waves.db'),
      maxStepConcurrency: 4,
      gateway: {
        invoke: async () => {
          active2++;
          if (doneWave1 >= 2) wave2Peak = Math.max(wave2Peak, active2);
          await new Promise((r) => setTimeout(r, 35));
          active2--;
          doneWave1++;
          // Flip liveCap to 1 synchronously inside wave-1 last completion BEFORE executeTask resolves Promise.all and starts wave 2
          if (doneWave1 >= 2) liveCap = 1;
          return {};
        },
      },
    });
    cleanups.push(() => { try { wf2.close(); } catch {} });
    wf2.setDynamicConcurrencyCapProvider(() => liveCap);
    // Hook provider reads liveCap; wave 1 has 2 steps with deps on none, wave 2 has 2 steps depending on both
    liveCap = 2;
    const tid2 = wf2.createTask({
      goal: 'two waves dynamic cap change',
      dag: {
        maxConcurrency: 4,
        steps: [
          { stepId: 'w1a', capabilityId: 'p', dependsOn: [] },
          { stepId: 'w1b', capabilityId: 'p', dependsOn: [] },
          { stepId: 'w2a', capabilityId: 'p', dependsOn: [0, 1] },
          { stepId: 'w2b', capabilityId: 'p', dependsOn: [0, 1] },
        ],
      } as any,
    });
    // Use gateway completion to flip cap after wave 1 finishes: count via provider side or timer after first two complete
    const res2 = await wf2.executeTask(tid2);
    expect(res2.status).toBe('succeeded');
    expect(wave2Peak).toBeLessThanOrEqual(1);
  }, 60_000);

  it('controller level 3 sets real concurrency cap on runtime workflows, AC recovery and stop clear it back to full', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ls-rt-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    let active = 0;
    const peaks: number[] = [];
    rt.capabilities.register({
      capabilityId: 'ls.probeJob',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      handler: async () => {
        active++;
        peaks.push(active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        return { ok: true };
      },
    });
    const measurePeak = async (): Promise<number> => {
      peaks.length = 0;
      const tid = rt.workflow.createTask({ goal: 'measure peak', dag: fourStepDag() });
      const r = await rt.workflow.executeTask(tid);
      expect(r.status).toBe('succeeded');
      return Math.max(...peaks);
    };

    const ctrl = rt.startEnergyAutonomy({
      subscribeSnapshots: false,
      thresholds: { stepDwellMs: 1000, plugInCountdownMs: 5000, lowBatteryPercent: 70, loadShedMaxConcurrentSteps: 2 },
    });
    expect(ctrl.getStatus().maxConcurrentStepsCap).toBeNull();
    expect(await measurePeak()).toBe(4); // cap provider installed but energy cap undefined -> full concurrency unchanged

    const lowSnap = {
      ...makeDefaultDesktopSnapshot(rt.nodeId),
      powerSource: 'battery', netDischarging: true, chargingState: 'discharging', isCharging: false,
      socPercent: 60, capacityLevel: 'normal', source: 'ls-test',
    };
    rt.energy.setSnapshot(lowSnap);
    const t0 = Date.now() + 100_000;
    expect((await ctrl.evaluateNow({ atMs: t0 }) as any).level).toBe(1);
    expect((await ctrl.evaluateNow({ atMs: t0 + 1500 }) as any).level).toBe(2);
    const st3 = await ctrl.evaluateNow({ atMs: t0 + 3000 }) as any;
    expect(st3.level).toBe(3);
    expect(st3.maxConcurrentStepsCap).toBe(2);
    expect(rt.energy.getAutonomyMaxConcurrentSteps()).toBe(2);
    expect(await measurePeak()).toBe(2); // real ready-wave concurrency reduced from 4 to 2 at level 3

    // AC recovery -> cap removed -> wave concurrency restored to 4
    rt.energy.setSnapshot({
      ...makeDefaultDesktopSnapshot(rt.nodeId),
      powerSource: 'ac', netDischarging: false, chargingState: 'full', source: 'ls-test',
    });
    const stRec = await ctrl.evaluateNow({ atMs: t0 + 6000 }) as any;
    expect(stRec.level).toBe(0);
    expect(stRec.maxConcurrentStepsCap).toBeNull();
    expect(rt.energy.getAutonomyMaxConcurrentSteps()).toBeUndefined();
    expect(await measurePeak()).toBe(4);

    // Re-enter level 3 then stop controller via runtime -> cap cleared and unregistered
    rt.energy.setSnapshot(lowSnap);
    const t1 = t0 + 100_000;
    await ctrl.evaluateNow({ atMs: t1 });
    await ctrl.evaluateNow({ atMs: t1 + 1500 });
    await ctrl.evaluateNow({ atMs: t1 + 3000 });
    expect(rt.energy.getAutonomyMaxConcurrentSteps()).toBe(2);
    rt.stopEnergyAutonomy();
    expect(rt.energy.getAutonomyMaxConcurrentSteps()).toBeUndefined();
    expect(await measurePeak()).toBe(4);
  }, 90_000);

  it('HTTP status/evaluate/stop surfaces maxConcurrentStepsCap accurately', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ls-http-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    await fetch(`${srv.url}/v1/energy/autonomy-ladder/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ subscribeSnapshots: false, thresholds: { stepDwellMs: 1000, lowBatteryPercent: 70 } }),
    });
    rt.energy.setSnapshot({
      ...makeDefaultDesktopSnapshot(rt.nodeId),
      powerSource: 'battery', netDischarging: true, chargingState: 'discharging', isCharging: false,
      socPercent: 60, capacityLevel: 'normal', source: 'ls-http-test',
    });
    const t0 = Date.now() + 200_000;
    for (const dt of [0, 1500, 3000]) {
      await fetch(`${srv.url}/v1/energy/autonomy-ladder/evaluate`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ atMs: t0 + dt }),
      });
    }
    const st: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder`)).json();
    expect(st.level).toBe(3);
    expect(st.maxConcurrentStepsCap).toBe(2);

    const stop: any = await (await fetch(`${srv.url}/v1/energy/autonomy-ladder/stop`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    expect(stop.stopped).toBe(true);
    expect(stop.maxConcurrentStepsCap ?? null).toBeNull();
  }, 60_000);
});
