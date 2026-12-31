import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function waitFor(cond: () => boolean, timeoutMs = 15_000, label = 'condition'): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function makeRuntime(tag: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-wfp-${tag}-`));
  cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir, nodeId: `node-local-${tag}` });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  await rt.start();
  rt.connectivity.stop();
  await waitFor(() => !(rt.connectivity as any).polling, 15_000, 'initial connectivity poll settled');
  return rt;
}

describe('F-49 ENERGY-009 Grid Partition waiting_partition suspension and post-reconcile resume (PLAN §4.2 / ENERGY-009)', () => {
  it('pauses unreachable remote-targeted step BEFORE any gateway side effect with waiting_partition, keeps local steps autonomous, and resumes only after reconciliation succeeds', async () => {
    const rt = await makeRuntime('a');
    rt.connectivity.stop();
    rt.connectivity.expectPeers(['peer-node-b']);

    let localPrepCalls = 0;
    let localFinishCalls = 0;
    rt.capabilities.register({
      capabilityId: 'local.partition.prep', nodeId: rt.nodeId, riskClass: 'read_only',
      handler: async () => { localPrepCalls++; return { ok: true, local: true }; },
    });
    rt.capabilities.register({
      capabilityId: 'local.partition.finish', nodeId: rt.nodeId, riskClass: 'read_only',
      handler: async () => { localFinishCalls++; return { ok: true, finished: true }; },
    });
    rt.capabilities.register({
      capabilityId: 'remote.partition.pay', nodeId: 'peer-node-b', endpointUrl: 'http://127.0.0.1:59999',
      riskClass: 'read_only',
    });

    const remoteCalls: Array<{ capId: string; targetNodeId?: string; url: string }> = [];
    (rt.gateway as any).invokeRemote = async (url: string, capId: string, _input: unknown, opts: any) => {
      remoteCalls.push({ capId, targetNodeId: opts?.targetNodeId, url });
      return { ok: true, executedOn: 'peer-node-b' };
    };

    rt.connectivity.setMode('grid_partition', { wanReachable: true, reachableNodeIds: [] });

    const taskId = rt.workflow.createTask({
      goal: 'Grid partition local autonomy + remote waiting_partition',
      dag: [
        { stepId: 'prep', kind: 'capability', capabilityId: 'local.partition.prep', sideEffectClass: 'pure_local' },
        { stepId: 'pay', kind: 'capability', capabilityId: 'remote.partition.pay', targetNodeId: 'peer-node-b', sideEffectClass: 'local_write', input: { amount: 7 }, dependsOn: [0] },
        { stepId: 'finish', kind: 'capability', capabilityId: 'local.partition.finish', sideEffectClass: 'pure_local', dependsOn: [1] },
      ] as any,
    });
    const r1 = await rt.workflow.executeTask(taskId);
    expect(r1.status).toBe('paused_checkpoint');
    expect(r1.deferredReason).toBe('waiting_partition');
    expect(localPrepCalls).toBe(1);
    expect(remoteCalls.length).toBe(0); // zero gateway remote attempts during partition -> never spins / never emits side effect
    expect(localFinishCalls).toBe(0);

    const dbRow: any = (rt as any).db.raw.prepare('SELECT status, phase, deferred_reason, checkpoint_ref FROM wf_tasks WHERE task_id = ?').get(taskId);
    expect(dbRow.status).toBe('paused_checkpoint');
    expect(dbRow.phase).toBe('waiting_partition');
    expect(dbRow.deferred_reason).toBe('waiting_partition');
    expect(typeof dbRow.checkpoint_ref === 'string' && dbRow.checkpoint_ref.length > 0).toBe(true);
    const stepRow: any = (rt as any).db.raw.prepare('SELECT status FROM wf_steps WHERE task_id = ? AND step_index = 1').get(taskId);
    expect(stepRow.status).toBe('queued');

    // Recovery probes see peer back, but reconciliation fails -> stays reconciling, task NOT resumed early
    (rt.connectivity as any).probeWan = async () => true;
    (rt.connectivity as any).probePeers = async () => ['peer-node-b'];
    let reconcileAttempts = 0;
    let reconcileOk = false;
    rt.connectivity.setReconcileHandler(async () => {
      reconcileAttempts++;
      if (!reconcileOk) throw new Error('partition log reconciliation incomplete');
    });

    await rt.connectivity.poll(true);
    await rt.connectivity.whenReconciled();
    expect(reconcileAttempts).toBe(1);
    expect(rt.connectivity.getState().mode).toBe('reconciling');
    await new Promise((r) => setTimeout(r, 200));
    expect(remoteCalls.length).toBe(0);
    expect(rt.workflow.getTask(taskId).status).toBe('paused_checkpoint');

    // Now reconciliation succeeds -> online -> waiting_partition auto-resumed; completed local step 0 NOT re-run
    reconcileOk = true;
    await rt.connectivity.poll(false);
    await rt.connectivity.whenReconciled();
    expect(rt.connectivity.getState().mode).toBe('online');
    expect(reconcileAttempts).toBe(2);

    await waitFor(() => rt.workflow.getTask(taskId).status === 'succeeded', 20_000, 'task succeeded after partition reconcile');
    expect(remoteCalls.length).toBe(1);
    expect(remoteCalls[0]).toMatchObject({ capId: 'remote.partition.pay', targetNodeId: 'peer-node-b' });
    expect(localPrepCalls).toBe(1);
    expect(localFinishCalls).toBe(1);
  }, 60_000);

  it('resumes waiting_partition tasks incrementally when reachable peer view changes inside grid_partition while keeping still-partitioned peers untouched', async () => {
    const rt = await makeRuntime('b');
    rt.connectivity.stop();
    rt.connectivity.expectPeers(['peer-b', 'peer-c']);

    const invokedTargets: string[] = [];
    for (const peer of ['peer-b', 'peer-c']) {
      rt.capabilities.register({
        capabilityId: `remote.cap.${peer}`, nodeId: peer, endpointUrl: 'http://127.0.0.1:59998', riskClass: 'read_only',
      });
    }
    (rt.gateway as any).invokeRemote = async (_url: string, _capId: string, _input: unknown, opts: any) => {
      invokedTargets.push(String(opts?.targetNodeId));
      return { ok: true, from: opts?.targetNodeId };
    };

    rt.connectivity.setMode('grid_partition', { wanReachable: true, reachableNodeIds: [] });
    const mkTask = (peer: string) => rt.workflow.createTask({
      goal: `remote ${peer}`,
      dag: [{ stepId: 's0', kind: 'capability', capabilityId: `remote.cap.${peer}`, targetNodeId: peer, sideEffectClass: 'readonly' }] as any,
    });
    const taskB = mkTask('peer-b');
    const taskC = mkTask('peer-c');
    expect((await rt.workflow.executeTask(taskB)).deferredReason).toBe('waiting_partition');
    expect((await rt.workflow.executeTask(taskC)).deferredReason).toBe('waiting_partition');
    expect(invokedTargets).toEqual([]);

    // Peer view changes inside grid_partition: peer-b reachable, peer-c still cut off
    rt.connectivity.setMode('grid_partition', { wanReachable: true, reachableNodeIds: ['peer-b'] });
    await waitFor(() => rt.workflow.getTask(taskB).status === 'succeeded', 20_000, 'taskB resumed when peer-b rejoined');
    // Allow taskC's triggered resume check to settle, verify it cleanly re-pauses with zero remote call
    await new Promise((r) => setTimeout(r, 250));
    expect(invokedTargets).toEqual(['peer-b']);
    const cRow: any = (rt as any).db.raw.prepare('SELECT status, deferred_reason FROM wf_tasks WHERE task_id = ?').get(taskC);
    expect(cRow).toMatchObject({ status: 'paused_checkpoint', deferred_reason: 'waiting_partition' });
  }, 60_000);

  it('converts mid-flight readonly PIG_CAPABILITY_UNAVAILABLE during partition to waiting_partition without retry storm; never blind-pauses non-pure side effects; forwards targetNodeId variants', async () => {
    const rt = await makeRuntime('c');
    rt.connectivity.stop();

    rt.capabilities.register({
      capabilityId: 'remote.cap.ro', nodeId: 'peer-b', endpointUrl: 'http://127.0.0.1:59997', riskClass: 'read_only',
    });
    rt.capabilities.register({
      capabilityId: 'remote.cap.side', nodeId: 'peer-b', endpointUrl: 'http://127.0.0.1:59997', riskClass: 'read_only',
    });

    let roRemoteCalls = 0;
    let sideRemoteCalls = 0;
    let flipOnSide = false;
    const seenTargets: Array<string | undefined> = [];
    (rt.gateway as any).invokeRemote = async (_url: string, capId: string, _input: unknown, opts: any) => {
      seenTargets.push(opts?.targetNodeId);
      if (capId === 'remote.cap.ro') {
        roRemoteCalls++;
        if (roRemoteCalls === 1) {
          rt.connectivity.setMode('grid_partition', { wanReachable: true, reachableNodeIds: [] });
          const err: any = new Error('remote link dropped mid-call');
          err.code = 'PIG_CAPABILITY_UNAVAILABLE';
          err.retryable = true;
          throw err;
        }
        return { readOk: true };
      }
      if (capId === 'remote.cap.side' && flipOnSide) {
        sideRemoteCalls++;
        const err: any = new Error('side effect dispatch lost');
        err.code = 'PIG_CAPABILITY_UNAVAILABLE';
        err.retryable = true;
        throw err;
      }
      sideRemoteCalls++;
      return { sideOk: true };
    };

    // Mid-flight readonly failure during partition with maxAttempts=3 must pause ONCE (no blind retry loop)
    // Uses params.targetNodeId to also verify params-level target resolution and forwarding.
    const roTaskParam = rt.workflow.createTask({
      goal: 'readonly params target',
      dag: [{ stepId: 's0', kind: 'capability', capabilityId: 'remote.cap.ro', params: { targetNodeId: 'peer-b' }, sideEffectClass: 'readonly', retry: { maxAttempts: 3, backoffMs: 10 } }] as any,
    });
    rt.connectivity.setMode('online', { wanReachable: true, reachableNodeIds: ['peer-b'] });
    roRemoteCalls = 0;
    const pausedRo = await rt.workflow.executeTask(roTaskParam);
    expect(pausedRo.status).toBe('paused_checkpoint');
    expect(pausedRo.deferredReason).toBe('waiting_partition');
    expect(roRemoteCalls).toBe(1); // exactly 1 remote call, zero blind retries despite maxAttempts=3 & retryable=true

    // Recovery to online auto-resumes and finishes with exactly one more remote call
    rt.connectivity.setMode('online', { wanReachable: true, reachableNodeIds: ['peer-b'] });
    await waitFor(() => rt.workflow.getTask(roTaskParam).status === 'succeeded', 20_000, 'readonly task resumed after online');
    expect(roRemoteCalls).toBe(2);
    expect(seenTargets.filter(Boolean).every((t) => t === 'peer-b')).toBe(true);

    // input.targetNodeId variant forwards to gateway invoke options as well
    const inputTargetTask = rt.workflow.createTask({
      goal: 'input targetNodeId forwarding',
      dag: [{ stepId: 's0', kind: 'capability', capabilityId: 'remote.cap.side', sideEffectClass: 'readonly', input: { targetNodeId: 'peer-b', v: 5 } }] as any,
    });
    const inRes = await rt.workflow.executeTask(inputTargetTask);
    expect(inRes.status).toBe('succeeded');
    expect(seenTargets[seenTargets.length - 1]).toBe('peer-b');

    // Non-pure local_write failure after dispatch error is never blind-retried or tagged waiting_partition
    flipOnSide = true;
    rt.connectivity.setMode('online', { wanReachable: true, reachableNodeIds: ['peer-b'] });
    sideRemoteCalls = 0;
    const sideTask = rt.workflow.createTask({
      goal: 'non-pure failure must not auto retry',
      dag: [{ stepId: 's0', kind: 'capability', capabilityId: 'remote.cap.side', targetNodeId: 'peer-b', sideEffectClass: 'local_write', retry: { maxAttempts: 3, backoffMs: 10 } }] as any,
    });
    const sideRes = await rt.workflow.executeTask(sideTask);
    expect(sideRes.status).toBe('failed');
    expect(sideRes.deferredReason).not.toBe('waiting_partition');
    expect(sideRemoteCalls).toBe(1);
    const sideRow: any = (rt as any).db.raw.prepare('SELECT deferred_reason FROM wf_tasks WHERE task_id = ?').get(sideTask);
    expect(sideRow.deferred_reason ?? null).toBeNull();
    const sweep = await rt.workflow.resumeDeferredTasks({ deferredReason: 'waiting_partition' });
    expect(sweep.resumed).not.toContain(sideTask);
    expect(sideRemoteCalls).toBe(1);
  }, 60_000);
});
