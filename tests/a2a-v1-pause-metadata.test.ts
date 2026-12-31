import { describe, it, expect } from 'vitest';
import {
  A2AJsonRpcAdapter,
  a2aV1StateToPig,
  taskToA2aV1,
  a2aV1TaskToPig,
} from '../adapters/a2a/src/index.js';

const PIG_CANONICAL = [
  'queued',
  'running',
  'paused_checkpoint',
  'paused_input_required',
  'paused_auth_required',
  'succeeded',
  'failed',
  'cancelled',
  'rejected',
] as const;

describe('F-73 A2A v1 pause/status fidelity and pigStatus metadata anti-spoofing', () => {
  it('round-trips paused_checkpoint and all 9 canonical PIG statuses through official taskToA2aV1 -> a2aV1TaskToPig', () => {
    const v1 = taskToA2aV1({ taskId: 't-pause', sessionId: 'ctx-1', status: 'paused_checkpoint' }) as Record<string, any>;
    expect(v1.status.state).toBe('TASK_STATE_WORKING');
    expect(v1.status.metadata).toBeUndefined(); // TaskStatus proto3 has no metadata field; hint lives on Task.metadata
    expect(v1.metadata.pigStatus).toBe('paused_checkpoint');
    expect(Array.isArray(v1.metadata.downgradeWarnings)).toBe(true);

    const back = a2aV1TaskToPig(v1) as Record<string, any>;
    expect(back.status).toBe('paused_checkpoint');
    expect(back.taskId).toBe('t-pause');
    expect(back.sessionId).toBe('ctx-1');
    expect(back.contextId).toBe('ctx-1');
    expect((back.metadata as Record<string, unknown>).a2aV1State).toBe('TASK_STATE_WORKING');

    // Object-form status { state: 'paused_checkpoint' } and legacy A2A v0.3 working+pigStatus status
    expect(a2aV1TaskToPig(taskToA2aV1({ taskId: 't2', status: { state: 'paused_checkpoint' } })).status).toBe('paused_checkpoint');
    expect(a2aV1TaskToPig(taskToA2aV1({ taskId: 't3', status: { state: 'working', metadata: { pigStatus: 'paused_checkpoint', checkpointNotice: true } } })).status).toBe('paused_checkpoint');

    // Tolerant read when a non-official peer places pigStatus inside status.metadata
    expect(a2aV1TaskToPig({ id: 't4', status: { state: 'TASK_STATE_WORKING', metadata: { pigStatus: 'paused_checkpoint' } } }).status).toBe('paused_checkpoint');

    for (const s of PIG_CANONICAL) {
      const wire = taskToA2aV1({ taskId: 'round', status: s }) as Record<string, any>;
      expect(a2aV1TaskToPig(wire).status).toBe(s);
    }
  });

  it('rejects non-canonical pigStatus values and state-inconsistent pigStatus spoofing', () => {
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 'succeeded' })).toBe('running');
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 'cancelled' })).toBe('running');
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 'paused_auth_required' })).toBe('running');
    expect(a2aV1StateToPig('TASK_STATE_COMPLETED', { pigStatus: 'running' })).toBe('succeeded');
    expect(a2aV1StateToPig('TASK_STATE_CANCELED', { pigStatus: 'succeeded' })).toBe('cancelled');
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 'totally_invented_status' })).toBe('running');
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: '' })).toBe('running');
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 123 as unknown as string })).toBe('running');

    // Valid consistent hints still work
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 'paused_checkpoint' })).toBe('paused_checkpoint');
    expect(a2aV1StateToPig('TASK_STATE_WORKING', { pigStatus: 'running' })).toBe('running');

    // Malicious external task trying to disguise a running task as succeeded via metadata
    const spoofed = a2aV1TaskToPig({
      id: 'evil',
      metadata: { pigStatus: 'succeeded' },
      status: { state: 'TASK_STATE_WORKING', metadata: { pigStatus: 'succeeded' } },
    });
    expect(spoofed.status).toBe('running');

    // Normal canonical hints remain intact on official round-trip without extra noise for plain running
    const plain = taskToA2aV1({ taskId: 't-plain', status: 'running' }) as Record<string, any>;
    expect(plain.metadata).toBeUndefined();
    expect(a2aV1TaskToPig(plain).status).toBe('running');
  });

  it('handleV1Stream SendStreamingMessage emits statusUpdate carrying pigStatus metadata for paused_checkpoint only', async () => {
    const adapter = new A2AJsonRpcAdapter({
      gateway: {
        async invoke() {
          return { taskId: 'task_stream_pause', status: 'paused_checkpoint', text: 'paused at checkpoint' };
        },
      },
    });
    const events: Array<Record<string, any>> = [];
    for await (const ev of adapter.handleV1Stream({
      jsonrpc: '2.0',
      id: 1,
      method: 'SendStreamingMessage',
      params: { capabilityId: 'cap.pause', message: { parts: [{ text: 'run and pause' }] } },
    })) {
      events.push(ev.result as Record<string, any>);
    }
    const taskEv = events.find((r) => r.task);
    const updEv = events.find((r) => r.statusUpdate);
    expect(taskEv?.task?.status?.state).toBe('TASK_STATE_WORKING');
    expect(taskEv?.task?.metadata?.pigStatus).toBe('paused_checkpoint');
    expect(updEv?.statusUpdate?.status?.state).toBe('TASK_STATE_WORKING');
    expect(updEv?.statusUpdate?.metadata?.pigStatus).toBe('paused_checkpoint');

    // Plain succeeded stream does NOT add metadata to statusUpdate (preserves official byte-shape)
    const okAdapter = new A2AJsonRpcAdapter({
      gateway: { async invoke() { return { taskId: 'task_ok', status: 'succeeded', text: 'done' }; } },
    });
    const okEvents: Array<Record<string, any>> = [];
    for await (const ev of okAdapter.handleV1Stream({
      jsonrpc: '2.0', id: 2, method: 'SendStreamingMessage',
      params: { capabilityId: 'cap.ok', message: { parts: [{ text: 'ok' }] } },
    })) {
      okEvents.push(ev.result as Record<string, any>);
    }
    const okUpd = okEvents.find((r) => r.statusUpdate);
    expect(okUpd?.statusUpdate).toBeTruthy();
    expect('metadata' in okUpd!.statusUpdate).toBe(false);
  });

  it('handleV1Stream SubscribeToTask emits statusUpdate when running transitions to paused_checkpoint (same A2A wire state)', async () => {
    const task = { taskId: 'task_sub_1', sessionId: 'ctx_sub_1', status: 'running' };
    const adapter = new A2AJsonRpcAdapter({
      workflow: { async getTask() { return task; } },
    });

    // Flip to paused_checkpoint shortly after subscription starts polling
    const timer = setTimeout(() => { task.status = 'paused_checkpoint'; }, 120);
    const results: Array<Record<string, any>> = [];
    try {
      for await (const ev of adapter.handleV1Stream({
        jsonrpc: '2.0', id: 3, method: 'SubscribeToTask', params: { id: 'task_sub_1' },
      }, { streamTimeoutMs: 1200 })) {
        if (ev.result) results.push(ev.result as Record<string, any>);
      }
    } finally {
      clearTimeout(timer);
    }

    const updates = results.filter((r) => r.statusUpdate).map((r) => r.statusUpdate);
    expect(updates.length).toBeGreaterThanOrEqual(1);
    expect(updates[0].status.state).toBe('TASK_STATE_WORKING');
    expect(updates[0].metadata?.pigStatus).toBe('paused_checkpoint');
    expect(a2aV1StateToPig(updates[0].status.state, updates[0].metadata)).toBe('paused_checkpoint');
  });

  it('real A2AJsonRpcAdapter SendMessage -> GetTask paused_checkpoint round-trip stays paused and does not masquerade as running', async () => {
    const tasks = new Map<string, Record<string, any>>();
    const adapter = new A2AJsonRpcAdapter({
      gateway: {
        async invoke() {
          return { taskId: 'wf_pause_http', status: 'paused_checkpoint', text: 'need checkpoint resume' };
        },
      },
      workflow: {
        async getTask(id: string) {
          return tasks.get(id) ?? { taskId: id, sessionId: 'ctx_http_1', status: 'paused_checkpoint' };
        },
      },
    });
    const sent = await adapter.handleV1Request({
      jsonrpc: '2.0', id: 10, method: 'SendMessage',
      params: { capabilityId: 'cap.x', message: { parts: [{ text: 'start' }] } },
    });
    expect(sent.error).toBeUndefined();
    const task = (sent.result as Record<string, any>).task;
    expect(task.status.state).toBe('TASK_STATE_WORKING');
    expect(task.metadata?.pigStatus).toBe('paused_checkpoint');
    expect(a2aV1TaskToPig(task).status).toBe('paused_checkpoint');

    const got = await adapter.handleV1Request({ jsonrpc: '2.0', id: 11, method: 'GetTask', params: { id: task.id } });
    expect(got.error).toBeUndefined();
    expect(a2aV1TaskToPig(got.result as Record<string, any>).status).toBe('paused_checkpoint');
    void tasks;
  });
});
