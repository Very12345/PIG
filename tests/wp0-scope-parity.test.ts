import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

let rt: NodeRuntime;
let dir: string;
let port = 0;
let lanBase = '';
let loopBase = '';
let initialEnergyMode = 'Balanced';

async function reqJson(
  base: string,
  method: string,
  p: string,
  body?: unknown,
  token?: string,
  contentType = 'application/json',
) {
  const headers: Record<string, string> = {};
  if (body !== undefined) headers['Content-Type'] = contentType;
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(base + p, {
    method,
    headers,
    ...(body !== undefined ? { body: typeof body === 'string' ? body : JSON.stringify(body) } : {}),
    signal: AbortSignal.timeout(20_000),
  });
  const json = await res.json().catch(() => null) as any;
  return { status: res.status, json };
}

function issueDeviceToken(scopes: string[], label: string): string {
  const ma: any = (rt as any).mobileAuth;
  const p = ma.startPairing({ scopes, label });
  const c = ma.confirmPairing({ pairingId: p.pairingId, sasCode: p.sasCode, deviceName: label });
  return c.deviceToken;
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
  for (const u of candidates) {
    try {
      const r = await fetch(`${u}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return u;
    } catch { /* try next interface */ }
  }
  throw new Error('No reachable non-loopback IPv4 interface found for LAN auth integration test');
}

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wp0-scope-'));
  rt = new NodeRuntime({ dataDir: dir, nodeId: 'node_wp0_scope_srv' });
  await rt.start();
  initialEnergyMode = String((rt.energy as any).getMode());
  const srv = await rt.startHttpServer(0, '0.0.0.0');
  port = srv.port;
  loopBase = `http://127.0.0.1:${port}`;
  lanBase = await findWorkingLanBase(port);
}, 60_000);

afterAll(async () => {
  try { if (rt) await Promise.resolve((rt.energy as any).setMode(initialEnergyMode)); } catch { /* ignore */ }
  try { await rt?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('WP0-1 inspect action 权限与方法一致性', () => {
  it('非只读 inspect action 在 GET query、POST body 与 query/body 合并时均要求 admin 且只准 POST', async () => {
    const roTok = issueDeviceToken(['cores:read'], 'wp0-ro-phone');
    const adminTok = issueDeviceToken(['admin'], 'wp0-admin-laptop');
    const targetMode = initialEnergyMode === 'Performance' ? 'Balanced' : 'Performance';

    try {
      // 只读令牌经 GET query 调写 action：拒绝且模式不变
      const getRo = await reqJson(lanBase, 'GET', `/v1/cores/inspect/energy?action=set_mode&mode=${encodeURIComponent(targetMode)}`, undefined, roTok);
      expect(getRo.status).toBe(403);
      expect(getRo.json?.error?.code).toBe('PIG_FORBIDDEN');
      expect(String((rt.energy as any).getMode())).toBe(initialEnergyMode);

      // admin 令牌经 GET query 调写 action：同样拒绝（要求 POST），模式不变
      const getAdmin = await reqJson(lanBase, 'GET', `/v1/cores/inspect/energy?action=set_mode&mode=${encodeURIComponent(targetMode)}`, undefined, adminTok);
      expect(getAdmin.status).toBe(403);
      expect(getAdmin.json?.error?.code).toBe('PIG_FORBIDDEN');
      expect(getAdmin.json?.error?.details?.requiredMethod).toBe('POST');
      expect(String((rt.energy as any).getMode())).toBe(initialEnergyMode);

      // 本机回环无令牌 GET 也不能触发写 action（防本机浏览器 GET CSRF）
      const getLoop = await reqJson(loopBase, 'GET', `/v1/cores/inspect/energy?action=set_mode&mode=${encodeURIComponent(targetMode)}`);
      expect(getLoop.status).toBe(403);
      expect(String((rt.energy as any).getMode())).toBe(initialEnergyMode);

      // POST 空 body + query action：路由合并 query 后执行写 action，scope 判定必须看到同一 action
      const postQueryRo = await reqJson(lanBase, 'POST', `/v1/cores/inspect/energy?action=set_mode&mode=${encodeURIComponent(targetMode)}`, {}, roTok);
      expect(postQueryRo.status).toBe(403);
      expect(String((rt.energy as any).getMode())).toBe(initialEnergyMode);

      // POST body 写 action 对 cores:read 仍拒绝
      const postBodyRo = await reqJson(lanBase, 'POST', '/v1/cores/inspect/energy', { action: 'set_mode', mode: targetMode }, roTok);
      expect(postBodyRo.status).toBe(403);
      expect(String((rt.energy as any).getMode())).toBe(initialEnergyMode);

      // admin 经 POST 可以正常切换并恢复
      const postAdmin = await reqJson(lanBase, 'POST', '/v1/cores/inspect/energy', { action: 'set_mode', mode: targetMode }, adminTok);
      expect(postAdmin.status).toBe(200);
      expect(String((rt.energy as any).getMode())).toBe(targetMode);
      const postRestore = await reqJson(lanBase, 'POST', '/v1/cores/inspect/energy', { action: 'set_mode', mode: initialEnergyMode }, adminTok);
      expect(postRestore.status).toBe(200);
      expect(String((rt.energy as any).getMode())).toBe(initialEnergyMode);

      // 未识别 action 不按只读放行
      const getUnknown = await reqJson(lanBase, 'GET', '/v1/cores/inspect/energy?action=wp0_unknown_action_xyz', undefined, roTok);
      expect(getUnknown.status).toBe(403);
      const postUnknown = await reqJson(lanBase, 'POST', '/v1/cores/inspect/energy', { action: 'wp0_unknown_action_xyz' }, roTok);
      expect(postUnknown.status).toBe(403);
    } finally {
      await Promise.resolve((rt.energy as any).setMode(initialEnergyMode));
    }
  }, 60_000);

  it('只读 inspect 视图与原有 POST 纯读调用对 cores:read 保持可用', async () => {
    const roTok = issueDeviceToken(['cores:read'], 'wp0-ro-phone-2');
    expect((await reqJson(lanBase, 'GET', '/v1/cores/inspect/energy', undefined, roTok)).status).toBe(200);
    expect((await reqJson(lanBase, 'GET', '/v1/cores/inspect/energy?action=status', undefined, roTok)).status).toBe(200);
    expect((await reqJson(lanBase, 'GET', '/v1/cores/inspect/energy?action=list', undefined, roTok)).status).toBe(200);
    expect((await reqJson(lanBase, 'POST', '/v1/cores/inspect/routine', {}, roTok)).status).toBe(200);
  }, 60_000);
});

describe('WP0-2 HTTP scope 判定与实际路由输入一致', () => {
  it('/v1/chat、/v1/pet/chat、/v1/ui/chat 三个别名对同一 body 返回一致的 scope 结果', async () => {
    const chatTok = issueDeviceToken(['chat'], 'wp0-chat-phone');
    const aliases = ['/v1/chat', '/v1/pet/chat', '/v1/ui/chat'];

    const writeCases: Array<Record<string, unknown>> = [
      { message: 'boundary probe', mode: 'external_agent', allowWrite: true, agentId: 'wp0-nonexistent-agent-xyz' },
      { message: 'boundary probe', externalAgent: true, allowWrite: true, agentId: 'wp0-nonexistent-agent-xyz' },
      { message: 'boundary probe', mode: 'agent' },
      { message: '记住：wp0 scope parity 测试记忆' },
    ];
    for (const body of writeCases) {
      const results = await Promise.all(aliases.map((p) => reqJson(lanBase, 'POST', p, body, chatTok)));
      for (let i = 0; i < aliases.length; i++) {
        expect(results[i].status, `${aliases[i]} body=${JSON.stringify(body)}`).toBe(403);
        expect(results[i].json?.error?.details?.requiredScope ?? results[i].json?.details?.requiredScope).toBeTruthy();
      }
    }

    // text/plain Content-Type 但内容为 JSON：ui-api readBody 会解析，scope 门也必须看到同一解析结果
    const textPlainBody = JSON.stringify({ message: 'boundary probe', mode: 'external_agent', allowWrite: true, agentId: 'wp0-nonexistent-agent-xyz' });
    const tpResults = await Promise.all(aliases.map((p) => reqJson(lanBase, 'POST', p, textPlainBody, chatTok, 'text/plain')));
    for (const r of tpResults) expect(r.status).toBe(403);

    // 只读外部问答与纯闲聊对 chat scope 仍放行（不存在的 agentId 不会拉起任何外部子进程）
    const readOnlyExt = { message: 'boundary probe', mode: 'external_agent', allowWrite: false, agentId: 'wp0-nonexistent-agent-xyz-99999', timeoutMs: 10_000 };
    const roResults = await Promise.all(aliases.map((p) => reqJson(lanBase, 'POST', p, readOnlyExt, chatTok)));
    for (let i = 0; i < aliases.length; i++) {
      expect(roResults[i].status, `${aliases[i]} readOnlyExt`).not.toBe(403);
      expect(roResults[i].status).toBe(roResults[0].status);
    }

    const casual = { message: '今天天气怎么样（闲聊测试）' };
    const chatResults = await Promise.all(aliases.map((p) => reqJson(lanBase, 'POST', p, casual, chatTok)));
    for (let i = 0; i < aliases.length; i++) {
      expect(chatResults[i].status, `${aliases[i]} casual`).not.toBe(403);
      expect(chatResults[i].status).toBe(chatResults[0].status);
    }
  }, 90_000);

  it('纯函数 requiredScopeForRequest 统一处理 capabilityId、inspect action 与 query 参数', () => {
    expect(requiredScopeForRequest('POST', '/v1/data/objects')).toBe('memory:write');
    expect(requiredScopeForRequest('POST', '/v1/data/objects', {})).toBe('memory:write');
    expect(requiredScopeForRequest('POST', '/v1/approvals/resolve')).toBe('approvals:decide');
    expect(requiredScopeForRequest('POST', '/v1/plugins/enable')).toBe('plugins:manage');
    expect(requiredScopeForRequest('POST', '/v1/cores/config/routine')).toBe('admin');

    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', { capabilityId: 'memory.propose' })).toBe('memory:write');
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', { capabilityId: 'compute.code.exec' })).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', { capabilityId: 'model.complete' })).toBe('chat');
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', {})).toBe('admin');

    expect(requiredScopeForRequest('GET', '/v1/cores/inspect/energy', undefined, new URLSearchParams('action=set_mode&mode=Performance'))).toBe('admin');
    expect(requiredScopeForRequest('GET', '/v1/cores/inspect/energy', undefined, new URLSearchParams('action=status'))).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/cores/inspect/energy', {}, new URLSearchParams('action=set_mode&mode=Performance'))).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/cores/inspect/energy', { action: 'status' }, new URLSearchParams('action=set_mode'))).toBe('cores:read');
  });
});
