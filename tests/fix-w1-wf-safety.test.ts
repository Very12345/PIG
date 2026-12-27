import { afterEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { WorkflowEngine, stepIdempotencyKey } from '../packages/workflow-core/src/index.js';
import { AgentCore } from '@pig/agent-core';
import { RoutineCore } from '@pig/routine-core';

const cleanups: Array<() => void> = [];
const tmpDirs: string[] = [];

afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
  while (tmpDirs.length) {
    const d = tmpDirs.pop()!;
    try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeDir(label: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), `pig-fix-w1-wf-${label}-`));
  tmpDirs.push(d);
  return d;
}

function makeDb(filePath?: string): SqliteDb {
  const db = new SqliteDb(filePath ?? path.join(makeDir('db'), 'wf.db'));
  cleanups.push(() => { try { db.close(); } catch { /* ignore */ } });
  return db;
}

function trackEngine(e: WorkflowEngine): WorkflowEngine {
  cleanups.push(() => e.close());
  return e;
}

function trackAgent(c: AgentCore): AgentCore {
  cleanups.push(() => c.close());
  return c;
}

function trackRoutine(c: RoutineCore): RoutineCore {
  cleanups.push(() => c.close());
  return c;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('W1-8 Workflow safety: auth pause, deadline, uncertain side effects, fencing, checkpoints', () => {
  it('AUTH_EXPIRED (thrown details.code or returned body) pauses as paused_auth_required and resumes with credential', async () => {
    const db = makeDb();
    const optsSeen: any[] = [];
    let downstreamCalls = 0;
    const gateway = {
      invoke: async (cap: string, _in: any, opts: any) => {
        optsSeen.push(opts);
        if (cap === 'mail.send') {
          if (opts?.credential !== 'fresh-token') {
            throw new PigException('PIG_UPSTREAM_ERROR', 'access token expired', { details: { code: 'AUTH_EXPIRED' } });
          }
          return { sent: true };
        }
        downstreamCalls++;
        return { next: true };
      },
    };
    const engine = trackEngine(new WorkflowEngine({ db, nodeId: 'n1', gateway }));
    const taskId = engine.createTask({
      goal: 'send mail',
      offlineRequirement: 'offline_preferred',
      dag: [
        { stepId: 'send', kind: 'capability', capabilityId: 'mail.send' },
        { stepId: 'after', kind: 'capability', capabilityId: 'mail.after' },
      ],
    });
    expect(engine.getTask(taskId).offlineRequirement).toBe('offline_preferred');

    const r1 = await engine.executeTask(taskId);
    expect(r1.status).toBe('paused_auth_required');
    expect(engine.getTask(taskId).status).toBe('paused_auth_required');
    expect(r1.interruptId).toBeTruthy();
    expect(engine.getTask(taskId).context.pendingInterrupt?.permissionRequest?.code).toBe('AUTH_EXPIRED');
    expect(downstreamCalls).toBe(0);

    // Without re-authorization credential or permit, resume must stay paused.
    const rNoAuth = await engine.resumeTask(taskId, { interruptId: r1.interruptId });
    expect(rNoAuth.status).toBe('paused_auth_required');
    expect(downstreamCalls).toBe(0);
    expect(optsSeen.length).toBe(1);

    const r2 = await engine.resumeTask(taskId, { interruptId: r1.interruptId, credential: 'fresh-token' });
    expect(r2.status).toBe('succeeded');
    expect(optsSeen[1].credential).toBe('fresh-token');
    expect(downstreamCalls).toBe(1);

    // Returned { ok:false, code:'AUTH_REQUIRED' } also triggers paused_auth_required.
    const engine2 = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n2',
      gateway: { invoke: async () => ({ ok: false, error: { code: 'AUTH_REQUIRED', message: 'login needed' } }) },
    }));
    const t2 = engine2.createTask({ goal: 'ret auth', dag: [{ stepId: 'a', kind: 'capability', capabilityId: 'x' }] });
    const rr = await engine2.executeTask(t2);
    expect(rr.status).toBe('paused_auth_required');
  });

  it('overall deadline stops downstream steps (checkpoint pause or timeout failure)', async () => {
    const db = makeDb();
    const calls: string[] = [];
    let taskId = '';
    const gateway = {
      invoke: async (cap: string) => {
        calls.push(cap);
        if (cap === 'step.a') {
          // Simulate time passing beyond task deadline during step A.
          db.raw.prepare('UPDATE wf_tasks SET deadline = ? WHERE task_id = ?').run(new Date(Date.now() - 5000).toISOString(), taskId);
        }
        return { ok: true };
      },
    };
    const engine = trackEngine(new WorkflowEngine({ db, nodeId: 'n1', gateway }));
    taskId = engine.createTask({
      goal: 'deadline check',
      deadline: new Date(Date.now() + 60_000).toISOString(),
      dag: [
        { stepId: 'a', kind: 'capability', capabilityId: 'step.a' },
        { stepId: 'b', kind: 'capability', capabilityId: 'step.b' },
      ],
    });
    const r = await engine.executeTask(taskId);
    expect(calls).toEqual(['step.a']);
    expect(r.status).toBe('paused_checkpoint');
    expect(r.deferredReason).toBe('deadline_exceeded');

    // checkpointSupport = 'none' with already-expired deadline fails explicitly with timeout without running.
    let ran = 0;
    const engine2 = trackEngine(new WorkflowEngine({ db: makeDb(), nodeId: 'n2', gateway: { invoke: async () => { ran++; return {}; } } }));
    const t2 = engine2.createTask({
      goal: 'expired already',
      deadline: new Date(Date.now() - 1000).toISOString(),
      checkpointSupport: 'none',
      dag: [{ stepId: 's', kind: 'capability', capabilityId: 'never', sideEffectClass: 'readonly' }],
    });
    const r2 = await engine2.executeTask(t2);
    expect(r2.status).toBe('failed');
    expect(ran).toBe(0);
  });

  it('external side-effect timeout aborts inner signal, marks wf_steps uncertain and never blind-retries', async () => {
    const db = makeDb();
    let invokeCount = 0;
    let innerAborted = false;
    const gateway = {
      invoke: async (cap: string, _in: any, opts: any) => {
        if (cap === 'local.after') return { ok: true, after: true };
        invokeCount++;
        opts?.signal?.addEventListener('abort', () => { innerAborted = true; }, { once: true });
        return new Promise(() => {}); // hangs until aborted
      },
    };
    const engine = trackEngine(new WorkflowEngine({ db, nodeId: 'n1', gateway }));
    const taskId = engine.createTask({
      goal: 'irreversible send',
      dag: [
        {
          stepId: 'send',
          kind: 'capability',
          capabilityId: 'external.send',
          sideEffectClass: 'external_side_effect',
          timeoutMs: 40,
          retry: { maxAttempts: 5, backoffMs: 1 },
        },
        { stepId: 'localAfter', kind: 'capability', capabilityId: 'local.after' },
      ],
    });
    const r = await engine.executeTask(taskId);
    expect(r.status).not.toBe('failed');
    expect(r.status).toBe('paused_input_required');
    expect(r.deferredReason).toBe('uncertain_side_effect');
    expect(invokeCount).toBe(1); // NEVER blind re-sent despite maxAttempts=5
    expect(innerAborted).toBe(true);
    const task = engine.getTask(taskId);
    expect(task.steps[0].status).toBe('uncertain');
    expect(task.steps[1].status).toBe('queued');

    // Plain resumeTask cannot blind-resend an uncertain step without reconciliation.
    const rStay = await engine.resumeTask(taskId, { userDecision: 'approve_once' });
    expect(rStay.status).toBe('paused_input_required');
    expect(invokeCount).toBe(1);

    // Operator verifies it actually succeeded remotely -> reconcile marks succeeded and continues downstream only.
    const rec = await engine.reconcileUncertainStep(taskId, 0, { decision: 'mark_succeeded', output: { receiptId: 'ext_1' } });
    expect(invokeCount).toBe(1);
    expect(rec.runResult?.status).toBe('succeeded');
    expect(engine.getTask(taskId).steps[0].status).toBe('succeeded');

    // Connection reset on side_effect step also marks uncertain rather than failing or retrying.
    let resetCalls = 0;
    const engine2 = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n2',
      gateway: {
        invoke: async () => {
          resetCalls++;
          const e: any = new Error('socket hang up'); e.code = 'ECONNRESET'; e.retryable = true;
          throw e;
        },
      },
    }));
    const t2 = engine2.createTask({
      goal: 'conn reset',
      dag: [{ stepId: 's', kind: 'capability', capabilityId: 'pay', sideEffectClass: 'side_effect', retry: { maxAttempts: 3, backoffMs: 1 } }],
    });
    const r2 = await engine2.executeTask(t2);
    expect(resetCalls).toBe(1);
    expect(r2.status).toBe('paused_input_required');
    expect(engine2.getTask(t2).steps[0].status).toBe('uncertain');
  });

  it('readonly/pure_local transient retries with Retry-After respected (not truncated to 5s cap) and hash idempotencyKey', async () => {
    const db = makeDb();
    const idemSeen: string[] = [];
    let n = 0;
    const gateway = {
      invoke: async (_cap: string, _in: any, opts: any) => {
        idemSeen.push(opts.idempotencyKey);
        n++;
        if (n < 2) {
          throw new PigException('PIG_UPSTREAM_ERROR', 'rate limited', { retryable: true, retryAfterMs: 10 });
        }
        return { ok: true };
      },
    };
    const engine = trackEngine(new WorkflowEngine({ db, nodeId: 'n1', gateway }));
    const t = engine.createTask({
      goal: 'readonly retry',
      dag: [{ stepId: 'q', kind: 'capability', capabilityId: 'q', sideEffectClass: 'readonly', retry: { maxAttempts: 3, backoffMs: 1 } }],
    });
    const r = await engine.executeTask(t);
    expect(r.status).toBe('succeeded');
    expect(n).toBe(2);
    const expectedHash = stepIdempotencyKey(t, 0);
    expect(expectedHash).toMatch(/^[0-9a-f]{64}$/);
    expect(idemSeen).toEqual([expectedHash, expectedHash]);

    // Unit check backoffDelay cap respects Retry-After up to maxRetryAfterMs=60s rather than 5s.
    const delay = (engine as any).backoffDelay(10, 1, 12_000);
    expect(delay).toBeGreaterThanOrEqual(12_000);
    expect((engine as any).defaultStepTimeoutMs).toBeGreaterThan(0);
  });

  it('assertFencing rejects expired lease; requiresLease skips lease for readonly and renews side-effect lease via Authority', async () => {
    const db = makeDb();
    const engine = trackEngine(new WorkflowEngine({ db, nodeId: 'nA', gateway: { invoke: async () => ({ ok: true }) } }));
    const tLease = engine.createTask({ goal: 'l', dag: [{ stepId: 's', kind: 'capability', capabilityId: 's', sideEffectClass: 'side_effect' }] });
    const l = engine.claimLease(tLease, 'nA', 60_000);
    expect(() => engine.assertFencing(tLease, l.fencingToken)).not.toThrow();
    db.raw.prepare('UPDATE wf_leases SET expires_at = ? WHERE task_id = ?').run(Date.now() - 5, tLease);
    db.raw.prepare('UPDATE wf_tasks SET lease_expires_at = ? WHERE task_id = ?').run(Date.now() - 5, tLease);
    expect(() => engine.assertFencing(tLease, l.fencingToken)).toThrowError(expect.objectContaining({ code: 'PIG_LEASE_LOST' }));

    // Pure readonly does not claim side-effect lease in wf_leases.
    const tRead = engine.createTask({ goal: 'r', dag: [{ stepId: 'r', kind: 'capability', capabilityId: 'read.only', sideEffectClass: 'readonly' }] });
    const rr = await engine.executeTask(tRead);
    expect(rr.status).toBe('succeeded');
    expect(db.raw.prepare('SELECT COUNT(*) AS c FROM wf_leases WHERE task_id = ?').get(tRead).c).toBe(0);

    // Injected cross-machine Lease Authority acquire + periodic renew at leaseTtl/3, timer cleaned on finish.
    let acquireCalls = 0;
    let renewCalls = 0;
    const leaseAuthority = {
      acquireLease: async () => { acquireCalls++; return { fencingToken: 50, leaseEpoch: 3, expiresAt: Date.now() + 600 }; },
      renewLease: async () => { renewCalls++; return { expiresAt: Date.now() + 600 }; },
    };
    const engine2 = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'nB',
      leaseAuthority,
      defaultLeaseTtlMs: 600,
      gateway: { invoke: async () => { await sleep(750); return { ok: true }; } },
    }));
    const tAuth = engine2.createTask({ goal: 'ext', dag: [{ stepId: 's', kind: 'capability', capabilityId: 'ext', sideEffectClass: 'external_side_effect' }] });
    const rAuth = await engine2.executeTask(tAuth);
    expect(rAuth.status).toBe('succeeded');
    expect(acquireCalls).toBe(1);
    expect(renewCalls).toBeGreaterThanOrEqual(1);
    const afterDone = renewCalls;
    await sleep(350);
    expect(renewCalls).toBe(afterDone); // timer cleared after task finished
  });
});

describe('W1-8 Workflow triggers, authoritative defs, preflight, recovery and reconcilePartition', () => {
  it('scheduleTrigger (interval + cron) and attachEventBus/handleEvent trigger real Workflow execution', async () => {
    const calls: any[] = [];
    const engine = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n1',
      gateway: { invoke: async (cap: string, input: any) => { calls.push({ cap, input }); return { ok: true }; } },
    }));
    engine.scheduleTrigger({
      type: 'interval',
      intervalMs: 10_000,
      triggerId: 'trig_int_1',
      goal: 'interval goal',
      input: { hello: 'int' },
      workflow: [{ stepId: 's', kind: 'capability', capabilityId: 'hook.int' }],
    });
    const tickRes = await engine.tickTriggers({ nowMs: Date.now() + 20_000 });
    expect(tickRes.count).toBe(1);
    expect(tickRes.triggered[0].status).toBe('succeeded');
    expect(calls).toHaveLength(1);

    // Minimal EventBus-like subscription
    const subs: Array<{ pattern: string; handler: (ev: any) => any }> = [];
    const eventBus = {
      subscribe: (pattern: string, handler: (ev: any) => any) => {
        const item = { pattern, handler };
        subs.push(item);
        return () => { const i = subs.indexOf(item); if (i >= 0) subs.splice(i, 1); };
      },
    };
    engine.attachEventBus(eventBus);
    engine.scheduleTrigger({
      type: 'event',
      eventType: 'order.paid',
      goal: 'on order paid',
      workflow: [{ stepId: 's', kind: 'capability', capabilityId: 'hook.order' }],
    });
    await engine.handleEvent({ id: 'ev_1', type: 'order.paid', data: { orderId: 'o1' } });
    expect(calls.length).toBe(2);
    expect(calls[1].cap).toBe('hook.order');
    // Duplicate event id deduped
    await engine.handleEvent({ id: 'ev_1', type: 'order.paid', data: { orderId: 'o1' } });
    expect(calls.length).toBe(2);
    engine.detachEventBus();
    expect(subs.length).toBe(0);
  });

  it('condition branch pruning skips unselected branch and its downstream', async () => {
    const invoked: string[] = [];
    const engine = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n1',
      gateway: { invoke: async (cap: string) => { invoked.push(cap); return { cap }; } },
    }));
    const taskId = engine.createTask({
      goal: 'branching',
      dag: {
        steps: [
          { stepId: 'cond', kind: 'condition', condition: false },
          { stepId: 'onTrue', kind: 'capability', capabilityId: 'cap.true', branch: 'true' },
          { stepId: 'onFalse', kind: 'capability', capabilityId: 'cap.false', branch: 'false', dependsOn: [0] },
          { stepId: 'afterFalse', kind: 'transform', transform: 'identity', dependsOn: [2], input: 'after-false' },
        ],
      },
    });
    const r = await engine.executeTask(taskId);
    expect(r.status).toBe('succeeded');
    expect(invoked).toEqual(['cap.false']);
    const steps = engine.getTask(taskId).steps;
    expect(steps[1].status).toBe('skipped');
    expect(steps[2].status).toBe('succeeded');
    expect(steps[3].status).toBe('succeeded');
  });

  it('preflightRunner rejects must_offline task before running on fail and allows on pass', async () => {
    let preflightOk = false;
    let preflightCalls = 0;
    let stepRuns = 0;
    const engine = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n1',
      gateway: { invoke: async () => { stepRuns++; return { ok: true }; } },
      preflightRunner: async () => {
        preflightCalls++;
        return preflightOk
          ? { overall: 'pass', checks: [], validUntil: new Date(Date.now() + 60_000).toISOString() }
          : { overall: 'fail', checks: [{ key: 'model', status: 'fail' }], missing: ['model-x'] };
      },
    }));
    const t1 = engine.createTask({
      goal: 'offline task',
      offlineRequirement: 'must_offline',
      dag: [{ stepId: 's', kind: 'capability', capabilityId: 'offline.op' }],
    });
    const r1 = await engine.executeTask(t1);
    expect(r1.status).toBe('rejected');
    expect(r1.preflightReport?.overall).toBe('fail');
    expect(stepRuns).toBe(0);
    expect(preflightCalls).toBe(1);

    preflightOk = true;
    const t2 = engine.createTask({
      goal: 'offline task ok',
      offlineRequirement: 'must_offline',
      dag: [{ stepId: 's', kind: 'capability', capabilityId: 'offline.op' }],
    });
    const r2 = await engine.executeTask(t2);
    expect(r2.status).toBe('succeeded');
    expect(stepRuns).toBe(1);
  });

  it('DataCore checkpoints become pig:// Pinned refs, inputRefs pinned, and authoritative Workflow defs preferred from DataCore', async () => {
    const blobs = new Map<string, Buffer>();
    const pins: Array<{ target: string; opts: any }> = [];
    let objSeq = 0;
    const dataCore = {
      createObject: (input: any) => {
        objSeq++;
        const objectId = `obj_${objSeq}`;
        const headVersionId = `sha256:${objectId.padEnd(64, '0')}`;
        blobs.set(headVersionId, Buffer.from(input.data));
        return { objectId, namespace: input.namespace, headVersionId, kind: input.kind };
      },
      pin: (target: string, opts: any) => { pins.push({ target, opts }); return { pinId: `pin_${pins.length}` }; },
      unpin: () => true,
      readObject: (ref: string) => {
        const ver = ref.split('@')[1];
        return { data: blobs.get(ver) };
      },
      putBlob: () => ({ cid: 'sha256:blob' }),
    };
    const engine = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n1',
      dataCore,
      gateway: {
        invoke: async (cap: string) => {
          if (cap === 'energy.op') throw new PigException('PIG_ENERGY_CONSTRAINT', 'battery low', { retryable: true });
          return { ok: true };
        },
      },
    }));
    const t = engine.createTask({
      goal: 'ckpt datacore',
      inputRefs: ['pig://inputs/obj_in@sha256:in1'],
      dag: [
        { stepId: 'first', kind: 'capability', capabilityId: 'ok.op' },
        { stepId: 'energy', kind: 'capability', capabilityId: 'energy.op' },
      ],
    });
    const r = await engine.executeTask(t);
    expect(r.status).toBe('paused_checkpoint');
    const ckptRef = engine.getTask(t).checkpointRef!;
    expect(ckptRef.startsWith('pig://')).toBe(true);
    expect(pins.some((p) => p.target === ckptRef && p.opts?.holderTaskId === t)).toBe(true);
    expect(pins.some((p) => p.target === 'pig://inputs/obj_in@sha256:in1')).toBe(true);
    expect(engine.getTask(t).inputRefs).toContain('pig://inputs/obj_in@sha256:in1');

    const saved = await engine.saveWorkflowDefinition({ workflowId: 'wf_auth_1', version: '1', steps: [{ stepId: 'a', kind: 'transform', transform: 'identity' }] });
    expect(saved.objectRef.startsWith('pig://')).toBe(true);
    expect(saved.authoritative).toBe(true);
    // Tamper local SQLite cache; authoritative read from DataCore still returns original.
    engine.db.raw.prepare('UPDATE wf_workflow_defs SET spec_json = ? WHERE workflow_id = ?').run('{"steps":[]}', 'wf_auth_1');
    const got = await engine.getWorkflowDefinition('wf_auth_1');
    expect(got?.source).toBe('dataCore');
    expect(got?.spec.steps).toHaveLength(1);
  });

  it('recoverIncompleteTasks pauses uncertain external side effects without re-running and resumes pure_local tasks; resumeDeferredTasks auto-resumes', async () => {
    const dir = makeDir('recover');
    const file = path.join(dir, 'wf.db');
    const db1 = makeDb(file);
    const calls: string[] = [];
    const engine1 = trackEngine(new WorkflowEngine({
      db: db1,
      nodeId: 'n1',
      gateway: { invoke: async (cap: string) => { calls.push(cap); return { ok: true, cap }; } },
    }));
    const tExt = engine1.createTask({
      goal: 'ext crash',
      dag: [
        { stepId: 'done', kind: 'capability', capabilityId: 'c0' },
        { stepId: 'ext', kind: 'capability', capabilityId: 'c1', sideEffectClass: 'external_side_effect' },
        { stepId: 'after', kind: 'capability', capabilityId: 'c2' },
      ],
    });
    const tLocal = engine1.createTask({
      goal: 'local crash',
      dag: [
        { stepId: 'done', kind: 'capability', capabilityId: 'l0' },
        { stepId: 'pure', kind: 'capability', capabilityId: 'l1', sideEffectClass: 'pure_local' },
      ],
    });
    db1.raw.prepare("UPDATE wf_tasks SET status = 'running' WHERE task_id IN (?, ?)").run(tExt, tLocal);
    db1.raw.prepare("UPDATE wf_steps SET status = 'succeeded', output_json = '{}' WHERE task_id = ? AND step_index = 0").run(tExt);
    db1.raw.prepare("UPDATE wf_steps SET status = 'running', attempt_count = 1 WHERE task_id = ? AND step_index = 1").run(tExt);
    db1.raw.prepare("UPDATE wf_steps SET status = 'succeeded', output_json = '{}' WHERE task_id = ? AND step_index = 0").run(tLocal);
    db1.raw.prepare("UPDATE wf_steps SET status = 'running', attempt_count = 1 WHERE task_id = ? AND step_index = 1").run(tLocal);

    // Fresh engine instance on same SQLite simulating restart (db1 handle shared; simulate crash without closing shared db).
    const engine2 = trackEngine(new WorkflowEngine({
      db: db1,
      nodeId: 'n1',
      gateway: { invoke: async (cap: string) => { calls.push(cap); return { ok: true, cap }; } },
    }));
    const rec = await engine2.recoverIncompleteTasks({ resume: true });
    expect(rec.recovered).toEqual(expect.arrayContaining([tExt, tLocal]));
    expect(rec.uncertain).toContain(tExt);
    expect(engine2.getTask(tExt).status).toBe('paused_input_required');
    expect(engine2.getTask(tExt).steps[1].status).toBe('uncertain');
    expect(calls).not.toContain('c1');
    expect(calls).not.toContain('c2');

    // Pure local task auto-resumed from step 1 only (step 0 not re-run).
    expect(engine2.getTask(tLocal).status).toBe('succeeded');
    expect(calls.filter((c) => c === 'l0')).toHaveLength(0);
    expect(calls.filter((c) => c === 'l1')).toHaveLength(1);

    // resumeDeferredTasks resumes energy-paused tasks without user re-creating them.
    let lowBattery = true;
    const engine3 = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n3',
      gateway: { invoke: async () => { if (lowBattery) throw new PigException('PIG_ENERGY_CONSTRAINT', 'low'); return { charged: true }; } },
    }));
    const td = engine3.createTask({ goal: 'deferred', dag: [{ stepId: 's', kind: 'capability', capabilityId: 'd' }] });
    await engine3.executeTask(td);
    expect(engine3.getTask(td).status).toBe('paused_checkpoint');
    lowBattery = false;
    const rd = await engine3.resumeDeferredTasks({ deferredReason: 'energy_constraint' });
    expect(rd.resumed).toContain(td);
    expect(engine3.getTask(td).status).toBe('succeeded');
  });

  it('reconcilePartition merges remote pure-local successes, preserves local conflicts and persists uncertain external side effects', async () => {
    const db = makeDb();
    const engine = trackEngine(new WorkflowEngine({ db, nodeId: 'n1', gateway: { invoke: async () => ({}) } }));
    const t = engine.createTask({
      goal: 'reconcile',
      dag: [
        { stepId: 'pure', kind: 'transform', transform: 'identity', sideEffectClass: 'pure_local' },
        { stepId: 'ext', kind: 'capability', capabilityId: 'ext', sideEffectClass: 'external_side_effect' },
        { stepId: 'keepLocal', kind: 'transform', transform: 'identity', sideEffectClass: 'readonly' },
      ],
    });
    db.raw.prepare("UPDATE wf_steps SET status = 'running', attempt_count = 1 WHERE task_id = ? AND step_index = 1").run(t);
    db.raw.prepare("UPDATE wf_steps SET status = 'succeeded', output_json = ? WHERE task_id = ? AND step_index = 2").run(JSON.stringify({ local: 'mine' }), t);

    const rec = engine.reconcilePartition(t, [
      { kind: 'step.succeeded', stepIndex: 0, status: 'succeeded', output: { from: 'remote-partition' } },
      { kind: 'step.succeeded', stepIndex: 2, status: 'succeeded', output: { from: 'conflicting-remote' } },
    ]);
    expect(rec.mergedLocalSteps).toContain(0);
    expect(rec.uncertainSteps.some((s: any) => s.stepIndex === 1 && s.sideEffectClass === 'external_side_effect')).toBe(true);
    const task = engine.getTask(t);
    expect(task.steps[0].status).toBe('succeeded');
    expect(task.steps[0].output).toEqual({ from: 'remote-partition' });
    expect(task.steps[1].status).toBe('uncertain');
    expect(task.steps[2].output).toEqual({ local: 'mine' });
  });

  it('works with REAL DataCore instance for checkpoints, pins and authoritative workflow definitions', async () => {
    const { DataCore } = await import('../packages/data-core/src/index.js');
    const dc = new DataCore({ dir: makeDir('real_dc'), nodeId: 'n_real_dc' });
    cleanups.push(() => dc.close());
    const engine = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n_real_dc',
      dataCore: dc as any,
      gateway: {
        invoke: async (cap: string) => {
          if (cap === 'energy.now') throw new PigException('PIG_ENERGY_CONSTRAINT', 'low battery', { retryable: true });
          return { ok: true };
        },
      },
    }));
    const t = engine.createTask({
      goal: 'real dc checkpoint',
      dag: [
        { stepId: 's0', kind: 'capability', capabilityId: 'ok.cap', sideEffectClass: 'readonly' },
        { stepId: 's1', kind: 'capability', capabilityId: 'energy.now' },
      ],
    });
    const r = await engine.executeTask(t);
    expect(r.status).toBe('paused_checkpoint');
    const ckpt = engine.getTask(t).checkpointRef!;
    expect(ckpt.startsWith('pig://')).toBe(true);
    const resolved = dc.resolveRef(ckpt);
    expect(resolved.namespace).toBe('workflow_checkpoints');

    const saved = await engine.saveWorkflowDefinition({ workflowId: 'wf_real_1', steps: [{ stepId: 'x', kind: 'transform', transform: 'identity' }] });
    expect(saved.objectRef.startsWith('pig://')).toBe(true);
    const readBack = await engine.getWorkflowDefinition('wf_real_1');
    expect(readBack?.spec.steps[0].stepId).toBe('x');
  });

  it('policy precheck riskClass maps local_write / external_side_effect / irreversible properly', async () => {
    const riskSeen: string[] = [];
    const policy = {
      authorize: async (req: any) => { riskSeen.push(req.riskClass); return { decision: 'auto_allow', allowed: true }; },
    };
    const engine = trackEngine(new WorkflowEngine({
      db: makeDb(),
      nodeId: 'n1',
      policy,
      gateway: { invoke: async () => ({ ok: true }) },
    }));
    const t = engine.createTask({
      goal: 'risks',
      dag: [
        { stepId: 's0', kind: 'capability', capabilityId: 'cap.ro', sideEffectClass: 'readonly' },
        { stepId: 's1', kind: 'capability', capabilityId: 'cap.lw', sideEffectClass: 'local_write' },
        { stepId: 's2', kind: 'capability', capabilityId: 'cap.ext', sideEffectClass: 'external_side_effect' },
        { stepId: 's3', kind: 'capability', capabilityId: 'cap.irr', sideEffectClass: 'irreversible' },
      ],
    });
    await engine.executeTask(t);
    expect(riskSeen).toEqual(['read_only', 'local_write', 'external_side_effect', 'irreversible']);
  });
});

describe('W1-8 AgentCore budgets, depth/caller anti-spoofing, resume decision and maxToolCalls', () => {
  it('budget.maxTokens writes token_budget and child delegation tokens accumulate into parent budget stopping tree', async () => {
    const db = makeDb();
    let parentTurn2Called = false;
    const provider = {
      complete: async (req: any) => {
        const sys = String(req.messages[0].content);
        const isChild = sys.includes('检索资料');
        if (isChild) {
          return { content: '{"action":"final","answer":"child answer"}', usage: { total_tokens: 70 } };
        }
        if (req.messages.some((m: any) => String(m.content).includes('child answer'))) {
          parentTurn2Called = true;
          return { content: '{"action":"final","answer":"parent answer"}', usage: { total_tokens: 50 } };
        }
        return {
          content: '{"action":"delegate","roleId":"researcher","goal":"检索资料"}',
          usage: { total_tokens: 80 },
        };
      },
    };
    const core = trackAgent(new AgentCore({ nodeId: 'n1', db, provider, gateway: { invoke: async () => ({}) }, maxChildTokens: 10_000 }));
    const r = await core.runTask({ goal: 'parent goal', budget: { maxTokens: 130 }, maxTurns: 5 });
    const parentSession = core.getSession(r.sessionId);
    expect(parentSession.tokenBudget).toBe(130);
    expect(parentSession.maxTokens).toBeUndefined(); // budget.maxTokens must NOT clobber per-call max_tokens
    expect(parentSession.tokensUsed).toBe(150); // 80 own + 70 child
    expect(parentTurn2Called).toBe(false);
    expect(r.status).toBe('paused_checkpoint');
    expect(r.reason).toBe('token_budget_exceeded');

    // Single-call maxTokens still goes to max_tokens for LLM requests.
    let seenMaxTokens: number | undefined;
    const provider2 = {
      complete: async (req: any) => { seenMaxTokens = req.maxTokens; return { content: '{"action":"final","answer":"ok"}', usage: { total_tokens: 5 } }; },
    };
    const core2 = trackAgent(new AgentCore({ nodeId: 'n2', db: makeDb(), provider: provider2, gateway: { invoke: async () => ({}) } }));
    await core2.runTask({ goal: 'one call', maxTokens: 512 });
    expect(seenMaxTokens).toBe(512);
  });

  it('delegate depth is computed server-side (input.depth=0 cannot bypass), input.caller cannot impersonate', async () => {
    const provider = { complete: async () => ({ content: '{"action":"final","answer":"ok"}' }) };
    const core = trackAgent(new AgentCore({ nodeId: 'n1', db: makeDb(), provider, gateway: { invoke: async () => ({}) }, maxDepth: 2 }));

    // Root caller identity stored from authenticated runTask context.
    const rootRun = await core.runTask({ goal: 'root', caller: { type: 'user', id: 'real-user' } });
    const parentSessionId = rootRun.sessionId;

    // Spoofed depth=0 on child of root (computed depth=1) rejected without creating child session.
    const spoof1 = await core.delegate({ roleId: 'researcher', goal: 'child', parentSessionId, depth: 0, caller: { type: 'user', id: 'admin-spoof' } });
    expect(spoof1.status).not.toBe('succeeded');
    expect(spoof1.sessionId).toBeUndefined();

    // Deep parent at delegation_depth=2 (maxDepth=2): external input.depth=0 cannot bypass maxDepth.
    const deepParent = core.createAgentSession({ goal: 'deep', delegationDepth: 2 });
    const spoof2 = await core.delegate({ roleId: 'researcher', goal: 'grandchild', parentSessionId: deepParent, depth: 0 });
    expect(spoof2.status).toBe('rejected_max_depth');
    expect(spoof2.depth).toBe(3);

    // Legit delegation without input.caller inherits parent's authenticated caller_json, never arbitrary input.caller.
    const okDel = await core.delegate({ roleId: 'researcher', goal: 'legit child' });
    expect(okDel.status).toBe('succeeded');
    const delWithParent = await core.delegate({ roleId: 'researcher', goal: 'child caller test', parentSessionId, caller: { type: 'user', id: 'spoofed' } });
    expect(delWithParent.status).toBe('succeeded');
    const row = core.db.raw.prepare('SELECT caller_json FROM agent_sessions WHERE session_id = ?').get(delWithParent.sessionId) as any;
    expect(JSON.parse(row.caller_json).id).toBe('real-user');
    expect(okDel.depth).toBe(1);
    expect(delWithParent.depth).toBe(1);
  });

  it('resumeAgentTask requires explicit approve decision & matching interruptId; enforces maxToolCalls and closeSession', async () => {
    const db = makeDb();
    let gwCalls = 0;
    const gateway = {
      invoke: async (cap: string) => {
        gwCalls++;
        if (cap === 'danger.op' && gwCalls === 1) {
          throw new PigException('PIG_FORBIDDEN', 'need approval', { details: { decision: 'require_approval', permissionRequest: { summary: 'danger' } } });
        }
        return { ok: true };
      },
    };
    let turn = 0;
    const provider = {
      complete: async () => {
        turn++;
        return { content: turn === 1 ? '{"action":"tool","toolName":"danger.op","toolInput":{"x":1}}' : '{"action":"final","answer":"done"}' };
      },
    };
    const core = trackAgent(new AgentCore({ nodeId: 'n1', db, gateway, provider }));
    const p = await core.runTask({ goal: 'danger', tools: ['danger.op'] });
    expect(p.status).toBe('paused_input_required');
    expect(gwCalls).toBe(1);

    const r0 = await core.resumeAgentTask(p.sessionId);
    expect(r0.status).toBe('paused_input_required');
    const rEmpty = await core.resumeAgentTask(p.sessionId, {});
    expect(rEmpty.status).toBe('paused_input_required');
    expect(gwCalls).toBe(1); // suspended tool NEVER executed without explicit userDecision

    await expect(core.resumeAgentTask(p.sessionId, { userDecision: 'approve_once', interruptId: 'wrong_int' })).rejects.toMatchObject({ code: 'PIG_PRECONDITION_FAILED' });
    expect(gwCalls).toBe(1);

    const rYes = await core.resumeAgentTask(p.sessionId, { userDecision: 'approve_once', interruptId: p.interruptId });
    expect(rYes.status).toBe('succeeded');
    expect(gwCalls).toBe(2);

    // maxToolCalls hard limit
    let loopGw = 0;
    const coreLoop = trackAgent(new AgentCore({
      nodeId: 'n2',
      db: makeDb(),
      gateway: { invoke: async () => { loopGw++; return { tick: 1 }; } },
      provider: { complete: async () => ({ content: '{"action":"tool","toolName":"loop.t","toolInput":{}}' }) },
    }));
    const rLoop = await coreLoop.runTask({ goal: 'loop', tools: ['loop.t'], maxToolCalls: 2, maxTurns: 10 });
    expect(loopGw).toBe(2);
    expect(rLoop.status).toBe('paused_checkpoint');
    expect(rLoop.reason).toBe('max_tool_calls_exceeded');

    // closeSession terminates and clears pending state.
    const closed = core.closeSession(p.sessionId);
    expect(closed.closed).toBe(true);
    expect(core.getSession(p.sessionId).status).toBe('cancelled');
    const afterClose = await core.resumeAgentTask(p.sessionId, { userDecision: 'approve_once' });
    expect(afterClose.status).toBe('cancelled');
    expect(gwCalls).toBe(2);
  });

  it('unspecified tools default to read-only registry set (plus filterToolsByPolicy hook)', async () => {
    const invoked: string[] = [];
    const gateway: any = {
      registry: { list: () => [{ capabilityId: 'read.cap', riskClass: 'read_only' }, { capabilityId: 'write.cap', riskClass: 'local_write' }] },
      invoke: async (cap: string) => { invoked.push(cap); return { ok: true }; },
    };
    let t = 0;
    const provider = {
      complete: async () => {
        t++;
        if (t === 1) return { content: '{"action":"tool","toolName":"write.cap","toolInput":{}}' };
        if (t === 2) return { content: '{"action":"tool","toolName":"read.cap","toolInput":{}}' };
        return { content: '{"action":"final","answer":"ok"}' };
      },
    };
    const core = trackAgent(new AgentCore({ nodeId: 'n1', db: makeDb(), gateway, provider }));
    const r = await core.runTask({ goal: 'no tools specified' });
    expect(r.status).toBe('succeeded');
    expect(invoked).toEqual(['read.cap']);
    expect(core.getSession(r.sessionId).tools).toEqual(['read.cap']);
  });
});

describe('W1-8 RoutineCore tick single-flight, status honesty, cron/once conflicts, sync and Life context', () => {
  it('tick single-flight prevents overlapping duplicate execution and paused once is neither delivered nor disabled', async () => {
    let execCalls = 0;
    let resolveSlow: (v: any) => void = () => {};
    const slowPromise = new Promise((r) => { resolveSlow = r; });
    const workflow = {
      createTask: () => `wf_${execCalls + 1}`,
      executeTask: async () => { execCalls++; return slowPromise; },
    };
    const core = trackRoutine(new RoutineCore({ dataDir: makeDir('rt1'), workflow }));
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    const nowMs = noon.getTime();
    const onceId = core.addRoutine({ name: 'once slow', kind: 'once', runAt: nowMs - 1000, action: { goal: 'do it', workflowSpec: [{ stepId: 's', kind: 'transform', transform: 'identity' }] } });

    const p1 = core.tick(nowMs);
    const p2 = core.tick(nowMs);
    resolveSlow({ taskId: 'wf_1', status: 'paused_input_required' });
    const [r1, r2] = await Promise.all([p1, p2]);
    expect(execCalls).toBe(1); // single-flight: only one tick execution ran
    expect(r1).toBe(r2);
    expect(r1.triggered[0].delivered).toBe(false);
    expect(r1.triggered[0].ok).toBe(false);

    const after = core.getRule(onceId)!;
    expect(after.enabled).toBe(true); // once NOT disabled by paused
    expect(after.nextRunAt).toBeTruthy(); // next trigger / recovery preserved
    const dbStatus = core.db.raw.prepare('SELECT last_status FROM routine_rules WHERE rule_id = ?').get(onceId) as any;
    expect(dbStatus.last_status).toBe('paused_input_required');
    const deliveredLog = core.db.raw.prepare('SELECT COUNT(*) AS c FROM proactive_log WHERE category = ? AND delivered = 1').get(`routine:${onceId}`) as any;
    expect(deliveredLog.c).toBe(0);

    // Failure result also never reported delivered:true, never disables once, advances per retry policy.
    const workflowFail = { createTask: () => 'wf_fail', executeTask: async () => ({ status: 'failed', error: { message: 'boom' } }) };
    const coreFail = trackRoutine(new RoutineCore({ dataDir: makeDir('rt_fail'), workflow: workflowFail }));
    const onceFailId = coreFail.addRoutine({ name: 'once fail', kind: 'once', runAt: nowMs - 10, action: { goal: 'g' } });
    const rf = await coreFail.tick(nowMs);
    expect(rf.triggered[0].delivered).toBe(false);
    expect(rf.triggered[0].ok).toBe(false);
    expect(coreFail.getRule(onceFailId)!.enabled).toBe(true);

    // proactiveEnabled only suppresses proactive interruptions, not scheduled tick execution.
    let capRuns = 0;
    const coreProactive = trackRoutine(new RoutineCore({
      dataDir: makeDir('rt_pro'),
      proactiveEnabled: false,
      gateway: { invoke: async () => { capRuns++; return { ok: true }; } },
    }));
    coreProactive.addRoutine({ name: 'sched', kind: 'once', runAt: nowMs - 10, action: { capabilityId: 'notify.x' } });
    expect(coreProactive.evaluateProactive({ category: 'c', title: 't', body: 'b' }).reason).toBe('proactive_disabled');
    const rtRes = await coreProactive.tick(nowMs);
    expect(capRuns).toBe(1);
    expect(rtRes.triggered[0].delivered).toBe(true);
  });

  it('cron included in findConflicts; once deduped across multi-day queries; sync export/import merges by rev/hlc', () => {
    const core = trackRoutine(new RoutineCore({ dataDir: makeDir('rt_sync1') }));
    core.addRoutine({ name: 'standup', kind: 'cron', cronExpr: '0 9 * * *', durationMs: 30 * 60_000, action: { capabilityId: 'noop' } });
    const day1 = new Date(); day1.setHours(9, 10, 0, 0);
    const conflicts = core.findConflicts({ start: day1.getTime() - 20 * 60_000, end: day1.getTime() });
    expect(conflicts.some((c) => c.name === 'standup')).toBe(true);

    const onceAt = new Date(day1); onceAt.setDate(onceAt.getDate() + 1); onceAt.setHours(14, 0, 0, 0);
    core.addRoutine({ name: 'single meeting', kind: 'once', runAt: onceAt.getTime(), durationMs: 45 * 60_000, action: { capabilityId: 'noop2' } });
    const multiDayConflicts = core.findConflicts({
      start: new Date(day1).setHours(0, 0, 0, 0),
      end: new Date(day1).setHours(0, 0, 0, 0) + 3 * 86_400_000,
    });
    const singleMeetingHits = multiDayConflicts.filter((c) => c.name === 'single meeting');
    expect(singleMeetingHits).toHaveLength(1);

    // Sync export/import to second core + stale import ignored by rev.
    const exported = core.exportRulesForSync();
    const core2 = trackRoutine(new RoutineCore({ dataDir: makeDir('rt_sync2') }));
    const imp = core2.importRulesFromSync(exported);
    expect(imp.applied).toBeGreaterThanOrEqual(2);
    expect(core2.listRules().some((r) => r.name === 'single meeting')).toBe(true);
    core2.updateRoutine(exported.rules[0].ruleId, { name: 'renamed remotely' });
    const impStale = core2.importRulesFromSync(exported);
    expect(core2.getRule(exported.rules[0].ruleId)?.name).toBe('renamed remotely');
    expect(impStale.applied).toBe(0);
  });

  it('Life evaluateProactive consumes external environment context and emits ProactiveTrigger via onProactiveTrigger callback', () => {
    const emitted: any[] = [];
    const core = trackRoutine(new RoutineCore({
      dataDir: makeDir('life'),
      onProactiveTrigger: (t) => { emitted.push(t); },
    }));
    core.updateEnvironmentContext({ inMeeting: true, userActiveNow: true, activeDeviceId: 'phone-x' });
    const noon = new Date(); noon.setHours(12, 0, 0, 0);
    const r1 = core.evaluateProactive({ category: 'focus', title: '提醒', body: '喝水', urgency: 'high', now: noon.getTime() });
    expect(r1.channel).toBe('inbox_badge');
    expect(r1.reason).toBe('in_meeting');
    expect(emitted).toHaveLength(1);
    expect(emitted[0].context?.activeDeviceId).toBe('phone-x');

    core.updateEnvironmentContext({ inMeeting: false });
    const r2 = core.evaluateProactive({ category: 'focus2', title: '提醒2', body: '休息', urgency: 'high', now: noon.getTime() + 10_000 });
    expect(r2.channel).toBe('popup');
    expect(emitted).toHaveLength(2);
  });
});
