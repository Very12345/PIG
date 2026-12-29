import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';
import { encodeCapabilityIdToToolName } from '@pig/adapter-mcp';

let rt: NodeRuntime | undefined;
const dirs: string[] = [];
afterEach(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  rt = undefined;
  while (dirs.length) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('HTTP exposure of MCP / A2A / AG-UI adapters on NodeRuntime HTTP server', () => {
  it('serves JSON-RPC MCP initialize/tools/list/tools/call and A2A tasks/get, plus AG-UI SSE stream', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-proto-http-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    // Register a simple capability on runtime to expose via MCP
    rt.capabilities.register({
      capabilityId: 'test.mcp.add',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      description: 'Add two integers',
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      handler: async (input: any) => ({ sum: Number(input.a) + Number(input.b) }),
    });

    // 1. MCP JSON-RPC over HTTP
    const initRes = await (await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }),
    })).json() as any;
    expect(initRes.jsonrpc).toBe('2.0');
    expect(initRes.id).toBe(1);
    expect(initRes.result?.serverInfo?.name || initRes.result?.capabilities).toBeTruthy();

    // Default /mcp excludes test_fixture capabilities; explicit includeTestFixtures=true opts in.
    const defaultListRes = await (await fetch(`${base}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 20, method: 'tools/list', params: {} }),
    })).json() as any;
    const toolName = encodeCapabilityIdToToolName('test.mcp.add');
    expect((defaultListRes.result?.tools || []).some((t: any) => t.name === toolName)).toBe(false);

    const listRes = await (await fetch(`${base}/mcp?includeTestFixtures=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }),
    })).json() as any;
    const tools: any[] = listRes.result?.tools || [];
    expect(tools.length).toBeGreaterThan(0);
    const addTool = tools.find((t) => t.name === toolName);
    expect(addTool).toBeTruthy();
    expect(addTool.inputSchema?.properties?.a?.type).toBe('number');

    const callRes = await (await fetch(`${base}/mcp?includeTestFixtures=true`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: toolName, arguments: { a: 3, b: 4 } } }),
    })).json() as any;
    expect(callRes.result?.isError).toBeFalsy();
    expect(String(callRes.result?.content?.[0]?.text || '')).toContain('7');

    // 2. A2A JSON-RPC over HTTP tasks/get for a completed task
    const tResp = await (await fetch(`${base}/v1/tasks`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        goal: 'a2a test task', run: 'sync',
        dag: [{ stepId: 's1', kind: 'transform', transform: 'json.stringify', input: { hello: 'a2a' } }],
      }),
    })).json() as any;
    const taskId = tResp.taskId;
    expect(taskId).toBeTruthy();

    const a2aRes = await (await fetch(`${base}/a2a`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'a2a-1', method: 'tasks/get', params: { id: taskId } }),
    })).json() as any;
    expect(a2aRes.jsonrpc).toBe('2.0');
    expect(a2aRes.result?.id).toBe(taskId);
    expect(a2aRes.result?.status).toBeTruthy();

    // 3. AG-UI SSE stream endpoint emits ag-ui framed events
    const slowTaskId = rt.workflow.createTask({
      goal: 'agui sse task',
      dag: [{
        stepId: 'slow', kind: 'capability', capabilityId: 'test.mcp.add',
        input: async () => { await new Promise(r => setTimeout(r, 350)); return { a: 1, b: 2 }; },
      }] as any,
    });
    const ac = new AbortController();
    const ssePromise = (async () => {
      let buf = '';
      try {
        const r = await fetch(`${base}/v1/ag-ui/stream/${slowTaskId}`, { signal: ac.signal });
        const reader = r.body!.getReader();
        const dec = new TextDecoder();
        while (buf.length < 2000) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
        }
      } catch { /* abort expected */ }
      return buf;
    })();
    await new Promise(r => setTimeout(r, 80));
    await rt.workflow.executeTask(slowTaskId, {});
    await new Promise(r => setTimeout(r, 450));
    ac.abort();
    const sseText = await ssePromise;
    expect(sseText).toContain('ag-ui');
    expect(sseText.includes('RUN_STARTED') || sseText.includes('CUSTOM') || sseText.includes('RUN_FINISHED')).toBe(true);
  }, 60000);
});

describe('HTTP exposure of A2A 1.0 and AG-UI 1.0 native interrupt', () => {
  it('serves A2A 1.0 SendMessage/GetTask/SSE stream/AgentCard and AG-UI native interrupt SSE with standard data: framing', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-a2a1-http-'));
    dirs.push(dir);
    rt = new NodeRuntime({ dataDir: dir });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const base = srv.url;

    rt.capabilities.register({
      capabilityId: 'math.a2a_v1_echo',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      description: 'Echo via A2A 1.0',
      inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
      handler: async (input: any) => ({ text: `V1:${input.text || ''}` }),
    } as any);

    // AgentCard well-known endpoint
    const card = await (await fetch(`${base}/.well-known/agent-card.json`)).json() as any;
    expect(card.supportedInterfaces[0].protocolBinding).toBe('JSONRPC');
    expect(card.supportedInterfaces[0].protocolVersion).toBe('1.0');

    // SendMessage via A2A-Version: 1.0 header (v1.0 proto3 JSON wire)
    const send = await (await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'v1-1', method: 'SendMessage',
        params: {
          message: { messageId: 'm1', role: 'ROLE_USER', parts: [{ text: 'ping' }] },
          metadata: { capabilityId: 'math.a2a_v1_echo' },
        },
      }),
    })).json() as any;
    expect(send.error).toBeUndefined();
    expect(send.result.task.status.state).toBe('TASK_STATE_COMPLETED');
    expect(send.result.task.artifacts[0].parts[0]).toEqual({ text: 'V1:ping' });
    expect('kind' in send.result.task.artifacts[0].parts[0]).toBe(false);

    // GetTask via v1 PascalCase method without header also routes to v1.0
    const get = await (await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 'v1-2', method: 'GetTask', params: { id: send.result.task.id } }),
    })).json() as any;
    expect(get.result.id).toBe(send.result.task.id);
    expect(get.result.status.state).toBe('TASK_STATE_COMPLETED');

    // SSE stream for SendStreamingMessage returns data: StreamResponse envelopes
    const sseRes = await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify({
        jsonrpc: '2.0', id: 'v1-sse', method: 'SendStreamingMessage',
        params: { message: { role: 'ROLE_USER', parts: [{ text: 'stream' }] }, metadata: { capabilityId: 'math.a2a_v1_echo' } },
      }),
    });
    expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
    const sseText = await sseRes.text();
    const frames = sseText.split('\n').filter((l) => l.startsWith('data:')).map((l) => JSON.parse(l.slice(5).trim()));
    expect(frames.length).toBeGreaterThanOrEqual(2);
    expect(frames[0].result.task).toBeDefined();

    // Unsupported A2A-Version -> VERSION_NOT_SUPPORTED (-32009)
    const badVer = await (await fetch(`${base}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'A2A-Version': '9.9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'GetTask', params: { id: 'x' } }),
    })).json() as any;
    expect(badVer.error.code).toBe(-32009);

    // Legacy v0.3 /mcp-free /a2a message/send still works (backward compatibility)
    const legacy = await (await fetch(`${base}/a2a`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tasks/get', params: { id: send.result.task.id } }),
    })).json() as any;
    expect(legacy.result.status.state).toBe('completed');

    // AG-UI SSE uses standard data: unnamed event frames (native EventSource compatible) with : ag-ui comment marker
    const t = rt.workflow.createTask({
      goal: 'agui native interrupt probe',
      dag: [{ stepId: 's1', kind: 'capability', capabilityId: 'math.a2a_v1_echo', input: { text: 'x' } }] as any,
      run: false,
    });
    const taskId = typeof t === 'string' ? t : t.taskId;
    const aguiRes = await fetch(`${base}/v1/ag-ui/stream/${taskId}?nativeInterrupt=true`, { signal: AbortSignal.timeout(5000) });
    const reader = aguiRes.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && !buf.includes('RUN_STARTED')) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
    }
    await reader.cancel().catch(() => undefined);
    expect(buf).toContain(': ag-ui');
    expect(buf).not.toContain('event: ag-ui\n');
    expect(buf).toContain('RUN_STARTED');
  }, 60_000);
});
