import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import crypto from 'node:crypto';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { NodeRuntime } from '@pig/runtime';
import { signRequestHeaders } from '../packages/runtime/src/node-transport-auth.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';
import { A2AJsonRpcAdapter } from '@pig/adapter-a2a';

let rt: NodeRuntime;
let dir: string;
let port = 0;
let lanBase = '';
let loopBase = '';

async function postJson(base: string, p: string, body: unknown, headers: Record<string, string> = {}) {
  const res = await fetch(base + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

async function getJson(base: string, p: string, headers: Record<string, string> = {}) {
  const res = await fetch(base + p, { headers });
  const json = await res.json().catch(() => null);
  return { status: res.status, headers: res.headers, json };
}

function issueDeviceToken(scopes: string[], label = 'w1-test-device'): { token: string; deviceId: string } {
  const ma: any = (rt as any).mobileAuth;
  const p = ma.startPairing({ scopes, label });
  const c = ma.confirmPairing({ pairingId: p.pairingId, sasCode: p.sasCode, deviceName: label });
  return { token: c.deviceToken, deviceId: c.deviceId };
}

async function findWorkingLanBase(portNum: number): Promise<string> {
  const candidates: string[] = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const ni of infos || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.') && !ni.address.startsWith('198.18.')) {
        candidates.push(`http://${ni.address}:${portNum}`);
      }
    }
  }
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const ni of infos || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) {
        const u = `http://${ni.address}:${portNum}`;
        if (!candidates.includes(u)) candidates.push(u);
      }
    }
  }
  for (const u of candidates) {
    try {
      const r = await fetch(`${u}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return u;
    } catch { /* try next interface */ }
  }
  throw new Error('No reachable non-loopback IPv4 interface found for LAN auth integration test');
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-w1-auth-'));
  rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_w1_auth_srv' });
  await rt.start();

  rt.capabilities.register({
    capabilityId: 'authprobe.caller_echo',
    nodeId: rt.nodeId,
    riskClass: 'read_only',
    description: 'Echo authenticated caller context',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    handler: async (_input: any, ctx: any) => ({ caller: ctx.caller ?? null }),
  });
  rt.capabilities.register({
    capabilityId: 'speech.test_auth_voice_probe',
    nodeId: rt.nodeId,
    riskClass: 'read_only',
    description: 'Voice scope probe',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
    handler: async (_input: any, ctx: any) => ({ okVoice: true, caller: ctx.caller ?? null }),
  });

  const srv = await rt.startHttpServer(0, '0.0.0.0');
  port = srv.port;
  loopBase = `http://127.0.0.1:${port}`;
  lanBase = await findWorkingLanBase(port);
}, 60_000);

afterAll(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('Wave 1 Auth/HTTP security remediation (real LAN IP non-loopback)', () => {
  it('P0-1: blocks non-loopback unauthenticated /mcp and /a2a (and non-/v1 unknown POST routes)', async () => {
    const mcp = await postJson(lanBase, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect([401, 403]).toContain(mcp.status); // 401/403 here also proves socket was seen as non-loopback

    const a2a = await postJson(lanBase, '/a2a', { jsonrpc: '2.0', id: 1, method: 'tasks/get', params: { id: 'x' } });
    expect([401, 403]).toContain(a2a.status);

    const unknown = await postJson(lanBase, '/unknown-sensitive-rpc', { hello: 1 });
    expect([401, 403]).toContain(unknown.status);

    // Loopback local console still uses /mcp without token
    const localMcp = await postJson(loopBase, '/mcp', { jsonrpc: '2.0', id: 1, method: 'tools/list' });
    expect(localMcp.status).toBe(200);
  }, 30_000);

  it('T-07: A2A 1.0 methods (A2A-Version: 1.0) and AgentCard stay 401/403 on unauthenticated non-loopback while loopback works', async () => {
    const v1Post = await fetch(`${lanBase}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'A2A-Version': '1.0' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'SendMessage', params: { message: { parts: [{ text: 'hi' }] } } }),
    });
    expect([401, 403]).toContain(v1Post.status);

    const pascalPost = await postJson(lanBase, '/a2a', { jsonrpc: '2.0', id: 2, method: 'GetTask', params: { id: 'x' } });
    expect([401, 403]).toContain(pascalPost.status);

    const cardGet = await fetch(`${lanBase}/.well-known/agent-card.json`, { signal: AbortSignal.timeout(5000) });
    expect([401, 403]).toContain(cardGet.status);

    const localCard = await (await fetch(`${loopBase}/.well-known/agent-card.json`)).json() as any;
    expect(localCard.supportedInterfaces?.[0]?.protocolVersion).toBe('1.0');
  }, 30_000);

  it('P0-11: mobile Bearer invokes /v1/capabilities/invoke over LAN without node signature (caller=device), and node-signed invoke succeeds without mobile token with forced node caller', async () => {
    const voiceDev = issueDeviceToken(['voice'], 'voice-phone');
    const vRes = await postJson(
      lanBase,
      '/v1/capabilities/invoke',
      { capabilityId: 'speech.test_auth_voice_probe', input: { text: 'hi' } },
      { Authorization: `Bearer ${voiceDev.token}` },
    );
    expect(vRes.status).toBe(200);
    expect(JSON.stringify(vRes.json)).not.toContain('missing_signature_headers');
    expect(vRes.json.result.okVoice).toBe(true);
    expect(vRes.json.result.caller.type).toBe('device');
    expect(vRes.json.result.caller.id).toBe(voiceDev.deviceId);

    // Node signature from a trusted peer over LAN -> 200 without any mobile token, caller forced to nodeId
    const kp = crypto.generateKeyPairSync('ed25519');
    const peerId = 'node_peer_lan_signed';
    const pubPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    (rt as any).remote.addManualTrustedPeer({ nodeId: peerId, publicKeyPem: pubPem });

    const bodyObj = {
      capabilityId: 'authprobe.caller_echo',
      input: { text: 'node-signed' },
      caller: { type: 'node', id: 'spoofed_node_id' },
    };
    const rawBody = JSON.stringify(bodyObj);
    const sigHeaders = signRequestHeaders(
      { nodeId: peerId, privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } as any,
      '/v1/capabilities/invoke',
      bodyObj,
      { method: 'POST' },
    );
    const nRes = await fetch(`${lanBase}/v1/capabilities/invoke`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(sigHeaders as any) },
      body: rawBody,
    });
    expect(nRes.status).toBe(200);
    const nJson = await nRes.json() as any;
    expect(nJson.result.caller.id).toBe(peerId);
    expect(nJson.result.caller.principalType).toBe('node');
    expect(nJson.result.caller.id).not.toBe('spoofed_node_id');

    // Node-signed /mcp over LAN is also accepted via verified node track
    const mcpBody = { jsonrpc: '2.0', id: 7, method: 'tools/list' };
    const mcpSig = signRequestHeaders(
      { nodeId: peerId, privateKeyPem: kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString() } as any,
      '/mcp',
      mcpBody,
      { method: 'POST' },
    );
    const mRes = await fetch(`${lanBase}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(mcpSig as any) },
      body: JSON.stringify(mcpBody),
    });
    expect(mRes.status).toBe(200);

    // Mobile Bearer alone cannot read data sync routes over LAN
    const syncBody = { namespace: 'default' };
    const chatDev = issueDeviceToken(['chat', 'memory:read'], 'chat-phone');
    const syncRes = await postJson(lanBase, '/v1/data/sync/manifest', syncBody, { Authorization: `Bearer ${chatDev.token}` });
    expect(syncRes.status).toBe(403);

    // allowRemoteExternalAdapters explicit opt-in + admin Bearer also works for /mcp, non-admin stays 403
    (rt.config as any).allowRemoteExternalAdapters = true;
    try {
      const withChatToken = await postJson(lanBase, '/mcp', { jsonrpc: '2.0', id: 8, method: 'tools/list' }, { Authorization: `Bearer ${chatDev.token}` });
      expect(withChatToken.status).toBe(403);
      const adminDev = issueDeviceToken(['admin'], 'admin-laptop');
      const withAdmin = await postJson(lanBase, '/mcp', { jsonrpc: '2.0', id: 9, method: 'tools/list' }, { Authorization: `Bearer ${adminDev.token}` });
      expect(withAdmin.status).toBe(200);
    } finally {
      delete (rt.config as any).allowRemoteExternalAdapters;
    }
  }, 30_000);

  it('P0-10: fine-grained scopes (memory:write on POST objects, inspect write actions, display/notify, pet/chat memory intent)', async () => {
    expect(requiredScopeForRequest('POST', '/v1/data/objects')).toBe('memory:write');
    expect(requiredScopeForRequest('POST', '/v1/data/objects', {})).toBe('memory:write');
    expect(requiredScopeForRequest('POST', '/v1/display/notify')).not.toBe('approvals:read');

    const roDev = issueDeviceToken(['memory:read', 'cores:read', 'approvals:read', 'chat'], 'readonly-phone');
    const writeObj = await postJson(lanBase, '/v1/data/objects', { namespace: 'ns1', logicalPath: '/x.txt', dataBase64: Buffer.from('hi').toString('base64') }, { Authorization: `Bearer ${roDev.token}` });
    expect(writeObj.status).toBe(403);

    const inspectSetMode = await postJson(lanBase, '/v1/cores/inspect/energy', { action: 'set_mode', mode: 'battery_saver' }, { Authorization: `Bearer ${roDev.token}` });
    expect(inspectSetMode.status).toBe(403);
    const inspectPure = await postJson(lanBase, '/v1/cores/inspect/routine', {}, { Authorization: `Bearer ${roDev.token}` });
    expect(inspectPure.status).toBe(200);

    const notify = await postJson(lanBase, '/v1/display/notify', { title: 'x', body: 'y' }, { Authorization: `Bearer ${roDev.token}` });
    expect(notify.status).toBe(403);

    const memWrite = await postJson(lanBase, '/v1/pet/chat', { message: '记住：外部token测试秘密' }, { Authorization: `Bearer ${roDev.token}` });
    expect(memWrite.status).toBe(403);
    const normalChat = await postJson(lanBase, '/v1/pet/chat', { message: '今天天气怎么样（闲聊测试）' }, { Authorization: `Bearer ${roDev.token}` });
    expect(normalChat.status).not.toBe(403);
  }, 30_000);

  it('P0-9: evil Origin POST rejected without ACAO *, text/plain JSON rejected, pairingId-only confirm rejected', async () => {
    const evil = await fetch(`${loopBase}/v1/policy/panic`, {
      method: 'POST',
      headers: { Origin: 'https://evil.example', 'Content-Type': 'text/plain' },
      body: JSON.stringify({ active: true }),
    });
    expect(evil.status).toBe(403);
    expect(evil.headers.get('access-control-allow-origin')).not.toBe('*');
    expect(evil.headers.get('access-control-allow-origin')).not.toBe('https://evil.example');
    expect(rt.policy.isPanicActive()).toBe(false);

    // text/plain JSON write without Origin is rejected on loopback too (requires application/json)
    const plainText = await fetch(`${loopBase}/v1/memory/query`, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain' },
      body: JSON.stringify({ text: 'x' }),
    });
    expect(plainText.status).toBe(400);

    // Allowed loopback origin is echoed (never '*')
    const okOrigin = await fetch(`${loopBase}/v1/capabilities/invoke`, {
      method: 'POST',
      headers: { Origin: 'http://localhost:7860', 'Content-Type': 'application/json' },
      body: JSON.stringify({ capabilityId: 'authprobe.caller_echo', input: { text: 'ok' } }),
    });
    expect(okOrigin.status).toBe(200);
    expect(okOrigin.headers.get('access-control-allow-origin')).toBe('http://localhost:7860');

    // pairingId-only confirm fails over both loopback and LAN
    const ma: any = (rt as any).mobileAuth;
    const p = ma.startPairing({ label: 'confirm-guard' });
    const loopOnlyId = await postJson(loopBase, '/v1/mobile/pair/confirm', { pairingId: p.pairingId });
    expect(loopOnlyId.status).toBeGreaterThanOrEqual(400);
    expect(loopOnlyId.json?.deviceToken).toBeUndefined();
    const lanOnlyId = await postJson(lanBase, '/v1/mobile/pair/confirm', { pairingId: p.pairingId });
    expect(lanOnlyId.status).toBeGreaterThanOrEqual(400);
  }, 30_000);

  it('P2-RTC-13 / P1-SCN-2 / P1-RTC-20: status code mapping, GET bridge-plan read-only, SSE resync error frame', async () => {
    // Status mapping for PigExceptions in ecosystem routes
    const sb: any = (rt as any).scenarioBridge;
    const origPlan = sb.planBridge.bind(sb);
    let capturedOpts: any = undefined;
    sb.planBridge = async (id: number, opts: any) => {
      capturedOpts = opts;
      return origPlan(id, opts);
    };
    try {
      const plan = await getJson(loopBase, '/v1/scenarios/1/bridge-plan?autoEnsurePlugins=true');
      expect(plan.status).toBe(200);
      expect(capturedOpts?.autoEnsurePlugins).toBe(false);

      sb.planBridge = async () => { throw new PigException('PIG_TIMEOUT', 'plan timed out'); };
      expect((await getJson(loopBase, '/v1/scenarios/1/bridge-plan')).status).toBe(504);
      sb.planBridge = async () => { throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'unavailable'); };
      expect((await getJson(loopBase, '/v1/scenarios/1/bridge-plan')).status).toBe(503);
      sb.planBridge = async () => { throw new PigException('PIG_UNAUTHENTICATED', 'unauth'); };
      expect((await getJson(loopBase, '/v1/scenarios/1/bridge-plan')).status).toBe(401);
    } finally {
      sb.planBridge = origPlan;
    }

    // Invalid config patch returns non-200 instead of HTTP 200 ok:false
    const cfgBad = await postJson(loopBase, '/v1/cores/config/energy', { patch: { __nonexistent_key__: 'definitely-invalid' } });
    if (cfgBad.json?.ok === false) expect(cfgBad.status).toBeGreaterThanOrEqual(400);

    // SSE out-of-window emits PIG_RESYNC_REQUIRED / resync_required frame and ends cleanly (no silent EOF)
    const taskId = rt.workflow.createTask({
      goal: 'sse resync probe task',
      dag: [{ stepId: 's1', kind: 'transform', transform: 'json.stringify', input: { a: 1 } }],
    });
    const wf: any = rt.workflow;
    const origSub = wf.subscribeStream.bind(wf);
    wf.subscribeStream = () => { throw new PigException('PIG_RESYNC_REQUIRED', 'buffer window expired'); };
    try {
      const sseRes = await fetch(`${loopBase}/v1/stream/${taskId}?lastSeq=999999`, { signal: AbortSignal.timeout(5000) });
      expect(sseRes.headers.get('content-type')).toContain('text/event-stream');
      const text = await sseRes.text();
      expect(text).toContain('PIG_RESYNC_REQUIRED');
      expect(text).toContain('resync_required');
    } finally {
      wf.subscribeStream = origSub;
    }
  }, 30_000);

  it('P1-POL-11 / P0-1: MCP default excludes test_fixture & passes caller; A2A HTTP reuses singleton adapter cache; A2A cancel/resume logic fixed', async () => {
    const list = await postJson(loopBase, '/mcp', { jsonrpc: '2.0', id: 31, method: 'tools/list' });
    const listed = list.json.result.tools as any[];
    const probeTool = listed.find((t) => t.description === 'Echo authenticated caller context');
    expect(probeTool).toBeTruthy();
    expect(probeTool.inputSchema.properties.text.type).toBe('string');
    // unit.echo is a test_fixture capability and must not be exported by default
    expect(listed.some((t) => /unit.*echo/.test(t.name))).toBe(false);

    // MCP tools/call passes caller through to gateway (loopback without auth -> undefined caller, node-authed -> node caller)
    const callTool = await postJson(loopBase, '/mcp', {
      jsonrpc: '2.0', id: 32, method: 'tools/call',
      params: { name: probeTool.name, arguments: { text: 'hello' } },
    });
    expect(callTool.json.result.isError).toBeFalsy();

    // A2A HTTP singleton cache: gateway capability task cached on send remains retrievable via tasks/get on next HTTP request
    const send = await postJson(loopBase, '/a2a', {
      jsonrpc: '2.0', id: 's1', method: 'message/send',
      params: {
        capabilityId: 'authprobe.caller_echo',
        input: { text: 'from a2a' },
        message: { id: 'a2a_http_cached_t1', role: 'user', parts: [{ kind: 'text', text: 'from a2a' }] },
      },
    });
    expect(send.json.error).toBeUndefined();
    const a2aTaskId = send.json.result.id;
    expect(a2aTaskId).toBeTruthy();
    const get1 = await postJson(loopBase, '/a2a', { jsonrpc: '2.0', id: 's2', method: 'tasks/get', params: { id: a2aTaskId } });
    expect(get1.json.error).toBeUndefined();
    expect(get1.json.result.id).toBe(a2aTaskId);

    // Real workflow cancel via tasks/cancel sets cancelled status
    const wfTaskId = rt.workflow.createTask({
      goal: 'a2a real cancel target',
      dag: [{ stepId: 's1', kind: 'transform', transform: 'json.stringify', input: { a: 1 } }],
    });
    const cancel = await postJson(loopBase, '/a2a', { jsonrpc: '2.0', id: 's3', method: 'tasks/cancel', params: { id: wfTaskId } });
    expect(cancel.json.result.status.state).toBe('canceled');
    expect(rt.workflow.getTask(wfTaskId).status).toBe('cancelled');

    // Unit-level: resumeTask invoked for paused existing task (no duplicate INSERT); mismatched contextId rejected
    const resumeCalls: any[] = [];
    let storeStatus = 'paused_checkpoint';
    const mockWf = {
      getTask: (id: string) => ({ taskId: id, sessionId: 'sess_bound', status: storeStatus, context: { interruptId: 'int_1' } }),
      resumeTask: async (id: string, opts: any) => { resumeCalls.push([id, opts]); storeStatus = 'succeeded'; return { taskId: id, status: 'succeeded' }; },
      cancel: (id: string) => ({ taskId: id, status: 'cancelled' }),
      createTask: () => { throw new Error('should not create duplicate task'); },
    };
    const ad = new A2AJsonRpcAdapter({ workflow: mockWf });
    const rRes = await ad.handleRequest({
      jsonrpc: '2.0', id: 1, method: 'message/send',
      params: { taskId: 'existing_t', message: { parts: [{ kind: 'text', text: 'continue' }] } },
    });
    expect(resumeCalls).toHaveLength(1);
    expect(rRes.error).toBeUndefined();

    const mismatch = await ad.handleRequest({
      jsonrpc: '2.0', id: 2, method: 'message/send',
      params: { taskId: 'existing_t', contextId: 'other_session', message: { parts: [{ kind: 'text', text: 'hi' }] } },
    });
    expect(mismatch.error?.code).toBe(-32602);

    // Workflow without submitTask/agent and no capabilityId/dag -> explicit PIG_INVALID_ARGUMENT (no fake empty DAG)
    const wfOnly = new A2AJsonRpcAdapter({ workflow: { createTask: () => 'x' } });
    const emptyDag = await wfOnly.handleRequest({
      jsonrpc: '2.0', id: 3, method: 'message/send',
      params: { message: { parts: [{ kind: 'text', text: 'do something' }] } },
    });
    expect(emptyDag.error?.code).toBe(-32602);
  }, 30_000);
});
