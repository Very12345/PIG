import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { EnergyOffloadCoordinator } from '../packages/runtime/src/energy-offload.js';
import { EnergyAutonomyController } from '../packages/runtime/src/energy-autonomy.js';
import { makeDefaultDesktopSnapshot } from '../packages/energy-core/src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-def-off-'));
  const rt = new NodeRuntime({ dataDir: dir });
  cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  await rt.start();
  return rt;
}

function stubPlacement(rt: NodeRuntime, byTask: Record<string, string[]>, defaultTargets: string[]) {
  const calc = rt.calc as any;
  const orig = calc.scorePlacement.bind(calc);
  calc.scorePlacement = async (req: any) => {
    const targets = byTask[req.taskId] ?? defaultTargets;
    return {
      ok: targets.length > 0,
      selectedNodeId: targets[0] ?? null,
      candidates: targets.map((nodeId: string, i: number) => ({ nodeId, score: 10 - i, cost: i + 1, priorityTier: 5, reasons: ['test_candidate'] })),
      rejected: [],
      usedLayer: 'L1',
    };
  };
  cleanups.push(() => { try { calc.scorePlacement = orig; } catch {} });
}

describe('F-38 Step-1 default CalcCore checkpoint offload backend (read-only + checkpoint + fencing safety)', () => {
  it('runs real CalcCore.migrateTask: stop old first, bump attempt/fencing token, transfer nodeId to remote candidate and count migrated only after completion', async () => {
    const rt = await makeRt();
    rt.capabilities.register({ capabilityId: 'ls.ro_read', nodeId: rt.nodeId, riskClass: 'read_only', handler: async () => ({ ok: true }) });

    const before = rt.calc.beginTask('off_t1', rt.nodeId, {
      capabilityId: 'ls.ro_read', checkpointRef: 'pig://offns/obj1@sha256:abc', status: 'running',
    });
    expect(before.attemptId).toBe(1);
    expect(before.fencingToken).toBe(1);

    // Candidates include local node mixed in; coordinator MUST skip local and select remote 'node-b'
    stubPlacement(rt, {}, ['node-b', rt.nodeId]);

    const gwCalls: Array<{ capId: string; target?: string; attemptId?: number; fencingToken?: number; checkpointRef?: string }> = [];
    const origInvoke = (rt.gateway as any).invoke.bind(rt.gateway);
    (rt.gateway as any).invoke = async (capId: string, input: any, opts: any) => {
      gwCalls.push({ capId, target: opts?.targetNodeId, attemptId: input?.attemptId, fencingToken: input?.fencingToken, checkpointRef: input?.checkpointRef });
      if (capId === 'task.stop') return { stopped: true };
      return { status: 'succeeded', resumed: true };
    };
    cleanups.push(() => { (rt.gateway as any).invoke = origInvoke; });

    const coord = new EnergyOffloadCoordinator(rt, { maxTasksPerStep: 4, perTaskTimeoutMs: 20_000 });
    const rep = await coord.offloadForStep1();
    expect(rep.initiatedCount).toBe(1);
    expect(rep.initiatedTaskIds).toEqual(['off_t1']);

    // Wait for supervised real migration to complete -> migratedCount reflects completed real DB transfer
    const stats = await coord.waitForIdle();
    expect(stats.cumulativeMigrated).toBe(1);
    expect(stats.cumulativeFailed).toBe(0);
    expect(stats.inFlightCount).toBe(0);

    const after = rt.calc.getTask('off_t1')!;
    expect(after.nodeId).toBe('node-b');
    expect(after.attemptId).toBe(2);
    expect(after.fencingToken).toBe(2);
    expect(after.status).toBe('completed');

    // Call order: task.stop BEFORE target invoke; target invoke carries bumped fencing/attempt and checkpointRef
    expect(gwCalls.length).toBe(2);
    expect(gwCalls[0]).toMatchObject({ capId: 'task.stop', target: rt.nodeId, attemptId: 1, fencingToken: 1 });
    expect(gwCalls[1]).toMatchObject({ capId: 'ls.ro_read', target: 'node-b', attemptId: 2, fencingToken: 2, checkpointRef: 'pig://offns/obj1@sha256:abc' });
  }, 60_000);

  it('enforces strict safety gates: no checkpoint, non-read-only, unknown capability, local-only candidates never migrated; target failure never counted as migrated', async () => {
    const rt = await makeRt();
    rt.capabilities.register({ capabilityId: 'ls.ro_ok', nodeId: rt.nodeId, riskClass: 'read_only', handler: async () => ({ ok: true }) });
    rt.capabilities.register({ capabilityId: 'ls.write_op', nodeId: rt.nodeId, riskClass: 'local_write', handler: async () => ({ ok: true }) });

    rt.calc.beginTask('skip_no_ckpt', rt.nodeId, { capabilityId: 'ls.ro_ok', status: 'running' }); // checkpointRef defaults null
    rt.calc.beginTask('skip_write', rt.nodeId, { capabilityId: 'ls.write_op', checkpointRef: 'pig://ns/w@sha256:1', status: 'running' });
    rt.calc.beginTask('skip_unknown', rt.nodeId, { capabilityId: 'ls.not_registered_cap', checkpointRef: 'pig://ns/u@sha256:1', status: 'running' });
    rt.calc.beginTask('skip_local_target', rt.nodeId, { capabilityId: 'ls.ro_ok', checkpointRef: 'pig://ns/l@sha256:1', status: 'running' });
    rt.calc.beginTask('owned_remote', 'other-node', { capabilityId: 'ls.ro_ok', checkpointRef: 'pig://ns/r@sha256:1', status: 'running' });
    rt.calc.beginTask('will_fail', rt.nodeId, { capabilityId: 'ls.ro_ok', checkpointRef: 'pig://ns/f@sha256:1', status: 'running' });
    rt.calc.beginTask('will_succeed', rt.nodeId, { capabilityId: 'ls.ro_ok', checkpointRef: 'pig://ns/s@sha256:1', status: 'running' });

    stubPlacement(rt, {
      skip_no_ckpt: ['node-b'],
      skip_write: ['node-b'],
      skip_unknown: ['node-b'],
      skip_local_target: [rt.nodeId], // only local candidate -> never offload to self
      will_fail: ['node-fail'],
      will_succeed: ['node-b'],
    }, ['node-b']);

    const migrateCalls: string[] = [];
    const calcAny = rt.calc as any;
    const origMigrate = calcAny.migrateTask.bind(calcAny);
    calcAny.migrateTask = async (taskId: string, ...rest: any[]) => {
      migrateCalls.push(taskId);
      return origMigrate(taskId, ...rest);
    };
    cleanups.push(() => { try { calcAny.migrateTask = origMigrate; } catch {} });

    const origInvoke = (rt.gateway as any).invoke.bind(rt.gateway);
    (rt.gateway as any).invoke = async (capId: string, input: any, opts: any) => {
      if (opts?.targetNodeId === 'node-fail' && capId !== 'task.stop') {
        throw new Error('simulated target invoke failure on remote node');
      }
      if (capId === 'task.stop') return { stopped: true };
      return { status: 'succeeded' };
    };
    cleanups.push(() => { (rt.gateway as any).invoke = origInvoke; });

    const coord = new EnergyOffloadCoordinator(rt, { maxTasksPerStep: 20 });
    const rep = await coord.offloadForStep1();
    expect(rep.initiatedCount).toBe(2); // only will_fail and will_succeed reach initiation
    expect(rep.skippedNoCheckpoint).toBeGreaterThanOrEqual(1);
    expect(rep.skippedNonReadOnly).toBeGreaterThanOrEqual(1);
    expect(rep.skippedUnknownCapability).toBeGreaterThanOrEqual(1);
    expect(rep.skippedNoRemoteBudget).toBeGreaterThanOrEqual(1);

    const stats = await coord.waitForIdle();
    expect(stats.cumulativeInitiated).toBe(2);
    expect(stats.cumulativeMigrated).toBe(1); // ONLY will_succeed; will_fail NOT counted!
    expect(stats.cumulativeFailed).toBe(1);

    expect(migrateCalls.sort()).toEqual(['will_fail', 'will_succeed'].sort());
    expect(rt.calc.getTask('will_fail')!.status).toBe('failed');
    expect(rt.calc.getTask('will_fail')!.nodeId).toBe('node-fail'); // real migrateTask fail-safe fencing preserved
    expect(rt.calc.getTask('will_succeed')!.nodeId).toBe('node-b');

    // Untouched skipped/foreign tasks remain on original owners and original fencing
    expect(rt.calc.getTask('skip_no_ckpt')!.nodeId).toBe(rt.nodeId);
    expect(rt.calc.getTask('skip_write')!.nodeId).toBe(rt.nodeId);
    expect(rt.calc.getTask('skip_unknown')!.nodeId).toBe(rt.nodeId);
    expect(rt.calc.getTask('skip_local_target')!.nodeId).toBe(rt.nodeId);
    expect(rt.calc.getTask('owned_remote')!.nodeId).toBe('other-node');
  }, 60_000);

  it('controller uses default coordinator when no custom hook given, exposes offload stats/waitForOffloads, and custom hook still takes precedence', async () => {
    const rt = await makeRt();
    rt.capabilities.register({ capabilityId: 'ls.ro_ctrl', nodeId: rt.nodeId, riskClass: 'read_only', handler: async () => ({ ok: true }) });
    rt.calc.beginTask('ctrl_t1', rt.nodeId, { capabilityId: 'ls.ro_ctrl', checkpointRef: 'pig://ns/c@sha256:1', status: 'running' });
    stubPlacement(rt, {}, ['node-b']);
    const origInvoke = (rt.gateway as any).invoke.bind(rt.gateway);
    (rt.gateway as any).invoke = async () => ({ stopped: true, status: 'succeeded' });
    cleanups.push(() => { (rt.gateway as any).invoke = origInvoke; });

    const ctrl = new EnergyAutonomyController(rt, {
      subscribeSnapshots: false,
      thresholds: { stepDwellMs: 10_000, lowBatteryPercent: 80 },
    });
    ctrl.start();
    cleanups.push(() => ctrl.stop());

    rt.energy.setSnapshot({
      ...makeDefaultDesktopSnapshot(rt.nodeId),
      powerSource: 'battery', netDischarging: true, chargingState: 'discharging', isCharging: false,
      socPercent: 30, capacityLevel: 'normal', source: 'offload-test',
    });
    const st1 = await ctrl.evaluateNow({ atMs: Date.now() + 100_000 }) as any;
    expect(st1.level).toBe(1);
    expect(st1.history.at(-1).detail.via).toBe('default_calc_checkpoint_offload');
    expect(st1.offload).toBeTruthy();
    const waited = await ctrl.waitForOffloads();
    expect(waited.cumulativeMigrated).toBe(1);
    expect(rt.calc.getTask('ctrl_t1')!.nodeId).toBe('node-b');

    // Custom hook precedence
    let hookCalls = 0;
    const ctrl2 = new EnergyAutonomyController(rt, {
      subscribeSnapshots: false,
      thresholds: { stepDwellMs: 10_000, lowBatteryPercent: 80 },
      migrateOffload: async () => { hookCalls++; return { migratedCount: 7, taskIds: ['mock-ok'] }; },
    });
    ctrl2.start();
    cleanups.push(() => ctrl2.stop());
    const stC = await ctrl2.evaluateNow({ atMs: Date.now() + 200_000 }) as any;
    expect(stC.level).toBe(1);
    expect(hookCalls).toBe(1);
    expect(stC.history.at(-1).detail.migratedCount).toBe(7);
    expect(stC.history.at(-1).detail.via).toBeUndefined(); // custom hook branch, not default coordinator
  }, 60_000);
});
