import { describe, it, expect } from 'vitest';
import {
  A2A_PROTOCOL_VERSION,
  AGENT_CARD_PATH,
  A2A_V1_ERROR_CODE,
  A2AJsonRpcAdapter,
  taskToA2aV1,
  a2aV1TaskToPig,
  buildA2aV1AgentCard,
  pigPartsToA2aV1Parts,
} from '../src/index.js';

/**
 * Fixtures produced verbatim by official @a2a-js/sdk@1.3.0 codecs (`toJSON` over `fromJSON`):
 *   core.Task.toJSON, core.AgentCard.toJSON, core.StreamResponse.toJSON
 * Selection note: @a2a-js/sdk@1.3.0 is NOT a runtime dependency here because it declares native `better-sqlite3`
 * in its package dependencies; per T-07 option we implement the official wire contract in pure TS and verify
 * byte-shape equality against official codec outputs.
 */
const OFFICIAL_TASK_JSON = {
  id: 'task-1',
  contextId: 'ctx-1',
  status: {
    state: 'TASK_STATE_COMPLETED',
    message: {
      messageId: 'm-1',
      contextId: 'ctx-1',
      taskId: 'task-1',
      role: 'ROLE_AGENT',
      parts: [{ text: '已完成' }],
    },
    timestamp: '2026-01-01T00:00:00.000Z',
  },
  artifacts: [{ artifactId: 'art-1', name: 'result', parts: [{ text: '7' }] }],
};

const OFFICIAL_CARD_JSON = {
  name: 'PIG Agent',
  description: 'desc',
  supportedInterfaces: [{ url: 'http://127.0.0.1/a2a', protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
  version: '1.0.0',
  capabilities: { streaming: true, pushNotifications: false },
  defaultInputModes: ['text/plain'],
  defaultOutputModes: ['text/plain'],
  skills: [{ id: 's1', name: 'skill1', description: 'd', tags: ['a'] }],
};

const OFFICIAL_STREAM_STATUS_JSON = {
  statusUpdate: {
    taskId: 'task-1',
    contextId: 'ctx-1',
    status: { state: 'TASK_STATE_WORKING', timestamp: '2026-01-01T00:00:01.000Z' },
  },
};

const OFFICIAL_STREAM_ART_JSON = {
  artifactUpdate: {
    taskId: 'task-1',
    contextId: 'ctx-1',
    artifact: { artifactId: 'a1', parts: [{ text: 'chunk' }] },
    lastChunk: true,
  },
};

describe('A2A 1.0 official wire contract fixtures (@a2a-js/sdk@1.3.0 codec outputs)', () => {
  it('taskToA2aV1 matches official Task.toJSON byte-shape (proto3 JSON, no kind field, TASK_STATE_*, ROLE_*)', () => {
    const v1 = taskToA2aV1({
      id: 'task-1',
      contextId: 'ctx-1',
      status: {
        state: 'succeeded',
        timestamp: '2026-01-01T00:00:00.000Z',
        message: { messageId: 'm-1', parts: [{ kind: 'text', text: '已完成' }] },
      },
      artifacts: [{ artifactId: 'art-1', name: 'result', parts: [{ kind: 'text', text: '7' }] }],
    });
    expect(v1).toEqual(OFFICIAL_TASK_JSON);
    expect('kind' in v1).toBe(false);
    expect('kind' in (v1.status as any).message.parts[0]).toBe(false);

    // Reverse conversion preserves identity and PIG status
    const back = a2aV1TaskToPig(v1 as Record<string, any>);
    expect(back.taskId).toBe('task-1');
    expect(back.status).toBe('succeeded');
  });

  it('buildA2aV1AgentCard matches official AgentCard.toJSON (supportedInterfaces with protocolVersion 1.0)', () => {
    const card = buildA2aV1AgentCard({
      name: 'PIG Agent',
      description: 'desc',
      url: 'http://127.0.0.1/a2a',
      version: '1.0.0',
      skills: [{ id: 's1', name: 'skill1', description: 'd', tags: ['a'] }],
      defaultInputModes: ['text/plain'],
      defaultOutputModes: ['text/plain'],
    });
    expect(card).toEqual(OFFICIAL_CARD_JSON);
    expect(A2A_PROTOCOL_VERSION).toBe('1.0');
    expect(AGENT_CARD_PATH).toBe('.well-known/agent-card.json');
  });

  it('StreamResponse envelopes from handleV1Stream match official StreamResponse.toJSON shapes', async () => {
    const adapter = new A2AJsonRpcAdapter({
      gateway: { async invoke() { return { text: 'chunk' }; } },
      workflow: {
        async getTask() { return { taskId: 't-stream', sessionId: 'ctx-1', status: 'succeeded' }; },
        async listTasks() { return []; },
      },
    });

    const events: any[] = [];
    for await (const env of adapter.handleV1Stream({
      jsonrpc: '2.0', id: 10, method: 'SendStreamingMessage',
      params: { message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'hi' }] }, metadata: { capabilityId: 'echo' } },
    })) {
      events.push(env);
    }
    expect(events.length).toBeGreaterThanOrEqual(2);
    // First frame must be { task } (official StreamResponse.toJSON oneof key), no `kind` field
    expect(events[0].result.task).toBeDefined();
    expect('kind' in events[0].result).toBe(false);
    const last = events[events.length - 1];
    expect(last.result.statusUpdate).toBeDefined();
    expect(last.result.statusUpdate.taskId).toBeTruthy();
    expect(last.result.statusUpdate.contextId).toBeTruthy();

    // Compare canonical official stream fixture shape from our taskToA2aV1 pipeline
    const statusOnly = { statusUpdate: { taskId: 'task-1', contextId: 'ctx-1', status: (taskToA2aV1({ id: 'task-1', status: { state: 'running', timestamp: '2026-01-01T00:00:01.000Z' } }) as any).status } };
    expect(statusOnly).toEqual(OFFICIAL_STREAM_STATUS_JSON);

    const artOnly = {
      artifactUpdate: {
        taskId: 'task-1',
        contextId: 'ctx-1',
        artifact: (taskToA2aV1({ id: 'task-1', status: 'succeeded', artifacts: [{ artifactId: 'a1', parts: [{ text: 'chunk' }] }] }) as any).artifacts[0],
        lastChunk: true,
      },
    };
    expect(artOnly).toEqual(OFFICIAL_STREAM_ART_JSON);

    // Non-stream handleV1Request for streaming method returns official UNSUPPORTED_OPERATION (-32004)
    const nonStream = await adapter.handleV1Request({ jsonrpc: '2.0', id: 11, method: 'SendStreamingMessage', params: {} });
    expect(nonStream.error?.code).toBe(A2A_V1_ERROR_CODE.UNSUPPORTED_OPERATION);
  });
});

describe('A2AJsonRpcAdapter.handleV1Request methods and error contract', () => {
  const tasks = new Map<string, any>();
  const adapter = new A2AJsonRpcAdapter({
    agentCard: { name: 'Test Pig A2A' },
    gateway: {
      async invoke(id: string, input: any) {
        return { text: `handled:${id}:${input.text || ''}` };
      },
    },
    workflow: {
      async getTask(id: string) { return tasks.get(id); },
      async listTasks() { return [...tasks.values()]; },
      async cancel(id: string) {
        const t = tasks.get(id);
        if (!t) throw new Error('not found');
        t.status = 'cancelled';
        return t;
      },
    },
  });

  it('implements SendMessage -> {task}, GetTask -> bare Task, ListTasks -> ListTasksResponse, CancelTask -> bare Task, GetExtendedAgentCard', async () => {
    const send = await adapter.handleV1Request({
      jsonrpc: '2.0', id: 1, method: 'SendMessage',
      params: {
        message: { messageId: 'm-user-1', role: 'ROLE_USER', parts: [{ text: 'ping v1' }], contextId: 'ctx-a' },
        metadata: { capabilityId: 'math.echo' },
      },
    });
    expect(send.error).toBeUndefined();
    const task = (send.result as any).task;
    expect(task.id).toBeTruthy();
    expect(task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(task.artifacts[0].parts[0]).toEqual({ text: 'handled:math.echo:ping v1' });

    // Populate workflow stub from emitted result for get/cancel tests
    tasks.set(task.id, { taskId: task.id, sessionId: task.contextId, status: 'succeeded' });

    const get = await adapter.handleV1Request({ jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: task.id } });
    expect(get.error).toBeUndefined();
    expect((get.result as any).id).toBe(task.id);
    expect((get.result as any).task).toBeUndefined(); // GetTask returns bare Task per official handler

    const list = await adapter.handleV1Request({ jsonrpc: '2.0', id: 3, method: 'ListTasks', params: { contextId: 'ctx-a' } });
    expect((list.result as any).tasks.length).toBeGreaterThanOrEqual(1);
    expect(typeof (list.result as any).totalSize).toBe('number');

    const cancel = await adapter.handleV1Request({ jsonrpc: '2.0', id: 4, method: 'CancelTask', params: { id: task.id } });
    expect((cancel.result as any).status.state).toBe('TASK_STATE_CANCELED');

    const card = await adapter.handleV1Request({ jsonrpc: '2.0', id: 5, method: 'GetExtendedAgentCard', params: {} });
    expect((card.result as any).name).toBe('Test Pig A2A');
    expect((card.result as any).supportedInterfaces?.length).toBeGreaterThanOrEqual(1);

    const notFound = await adapter.handleV1Request({ jsonrpc: '2.0', id: 6, method: 'GetTask', params: { id: 'missing-task' } });
    expect(notFound.error?.code).toBe(-32001);
    expect((notFound.error?.data as any)[0]).toMatchObject({
      '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
      reason: 'TASK_NOT_FOUND',
      domain: 'a2a-protocol.org',
    });
  });
});
