import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(tag: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-f78-${tag}-`));
  cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir, nodeId: `node_f78_${tag}` });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  await rt.start();
  return rt;
}

const CAP = 'f78.external_action';

describe('F-78 Approval resolve strict decision and real Task/Persistent grant creation & binding', () => {
  it('rejects missing or unknown decision on /v1/approvals/resolve without executing paused work', async () => {
    const rt = await makeRt('strict');
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    let runs = 0;
    rt.capabilities.register({
      capabilityId: CAP, nodeId: rt.nodeId, riskClass: 'external_side_effect', sideEffectClass: 'side_effect',
      handler: async () => { runs++; return { ok: true }; },
    } as any);

    const taskId = rt.workflow.createTask({
      goal: 'strict decision check',
      dag: [{ stepId: 's1', kind: 'capability', capabilityId: CAP, sideEffectClass: 'side_effect', input: { amount: 1 } }] as any,
    });
    const r = await rt.workflow.executeTask(taskId);
    expect(r.status).toBe('paused_input_required');

    for (const body of [
      { taskId }, // missing decision
      { taskId, decision: 'bogus_decision' },
      { sessionId: 'sess_fake_only' }, // missing session decision (previously defaulted to approve_once)
    ]) {
      const res = await fetch(`${srv.url}/v1/approvals/resolve`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      });
      expect(res.status, JSON.stringify(body)).toBe(400);
      const j: any = await res.json();
      expect(j.ok).toBe(false);
    }
    expect(runs).toBe(0);
    expect(rt.workflow.getTask(taskId).status).toBe('paused_input_required');
  });

  it('approve_task creates a real Task grant bound to taskId: step 2 of same task runs automatically, other tasks do not inherit it', async () => {
    const rt = await makeRt('task');
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    let runs = 0;
    rt.capabilities.register({
      capabilityId: CAP, nodeId: rt.nodeId, riskClass: 'external_side_effect', sideEffectClass: 'side_effect',
      handler: async () => { runs++; return { ok: true }; },
    } as any);

    const taskId = rt.workflow.createTask({
      goal: 'two-step task grant check',
      dag: [
        { stepId: 's1', kind: 'capability', capabilityId: CAP, sideEffectClass: 'side_effect', input: { amount: 1 } },
        { stepId: 's2', kind: 'capability', capabilityId: CAP, sideEffectClass: 'side_effect', input: { amount: 2 }, dependsOn: [0] },
      ] as any,
    });
    const r1 = await rt.workflow.executeTask(taskId);
    expect(r1.status).toBe('paused_input_required');
    expect(runs).toBe(0);

    const beforeGrants = rt.policy.getGrants().length;
    const res = await fetch(`${srv.url}/v1/approvals/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, decision: 'approve_task' }),
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.status).toBe('succeeded');
    // Both steps executed within the same task without pausing a second time
    expect(runs).toBe(2);

    // A real Task-kind grant with taskId and createdAt must now exist in policy DB
    const grants = rt.policy.getGrants() as any[];
    expect(grants.length).toBe(beforeGrants + 1);
    const taskGrant = grants.find((g) => g.grantId === body.grantId);
    expect(taskGrant).toBeTruthy();
    expect(taskGrant.duration).toBe('Task');
    expect(taskGrant.taskId).toBe(taskId);
    expect(body.grantCreated).toBe(true);

    // Direct authorize checks: allowed for taskId, denied/require_approval for another taskId and when taskId missing
    const principal = { type: 'core', id: 'runtime' };
    const sameTaskAuth: any = await rt.policy.authorize({ principal, action: CAP, resource: CAP, params: { amount: 3 }, riskClass: 'external_side_effect', context: { taskId } } as any);
    expect(sameTaskAuth.decision).toBe('policy_allow');
    expect(sameTaskAuth.grantId).toBe(taskGrant.grantId);

    const otherTaskAuth: any = await rt.policy.authorize({ principal, action: CAP, resource: CAP, params: { amount: 3 }, riskClass: 'external_side_effect', context: { taskId: 'task_OTHER' } } as any);
    expect(otherTaskAuth.decision).not.toBe('policy_allow');

    const noTaskAuth: any = await rt.policy.authorize({ principal, action: CAP, resource: CAP, params: { amount: 3 }, riskClass: 'external_side_effect', context: {} } as any);
    expect(noTaskAuth.decision).not.toBe('policy_allow');
  }, 90_000);

  it('approve_persistent creates a real Persistent grant (not silently dropped) effective across tasks', async () => {
    const rt = await makeRt('persist');
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    rt.capabilities.register({
      capabilityId: CAP, nodeId: rt.nodeId, riskClass: 'external_side_effect', sideEffectClass: 'side_effect',
      handler: async () => ({ ok: true }),
    } as any);

    const taskId = rt.workflow.createTask({
      goal: 'persistent grant check',
      dag: [{ stepId: 's1', kind: 'capability', capabilityId: CAP, sideEffectClass: 'side_effect', input: { amount: 1 } }] as any,
    });
    const r1 = await rt.workflow.executeTask(taskId);
    expect(r1.status).toBe('paused_input_required');

    const res = await fetch(`${srv.url}/v1/approvals/resolve`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ taskId, decision: 'approve_persistent' }),
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.status).toBe('succeeded');
    expect(body.grantCreated).toBe(true);

    const g = rt.policy.getGrants().find((x: any) => x.grantId === body.grantId) as any;
    expect(g).toBeTruthy();
    expect(g.duration).toBe('Persistent');
    expect(g.taskId).toBeUndefined();

    const auth: any = await rt.policy.authorize({
      principal: { type: 'core', id: 'runtime' }, action: CAP, resource: CAP,
      params: { amount: 9 }, riskClass: 'external_side_effect', context: { taskId: 'another-task-later' },
    } as any);
    expect(auth.decision).toBe('policy_allow');
    expect(auth.grantId).toBe(g.grantId);
  }, 90_000);
});
