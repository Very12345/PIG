import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import { ChatCore } from '../packages/runtime/src/chat-core.js';
import { SearchCore } from '../packages/runtime/src/search-core.js';
import { AnalysisCore } from '../packages/runtime/src/analysis-core.js';
import { MemoryExtractor } from '../packages/runtime/src/memory-extractor.js';
import { createHttpApiServer } from '../packages/runtime/src/http-server.js';
import { CameraManager, PetOrchestrator, SoftwarePetAdapter, createDefaultCameraBackend } from '../packages/runtime/src/pet-camera-core.js';
import { DisplayCore } from '../packages/display-core/src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];
const tmpDirs: string[] = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
  while (tmpDirs.length) { try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});
function tmpDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

/** 用最小 Runtime 桩启动真实 http-server.ts + ui-api.ts，支持模拟非回环 socket 来源。 */
async function startStubHttpServer(runtime: Record<string, any>): Promise<string> {
  const srv = createHttpApiServer(runtime as any) as http.Server;
  const listeners = srv.listeners('request');
  srv.removeAllListeners('request');
  for (const l of listeners) {
    srv.on('request', (req: http.IncomingMessage, res: http.ServerResponse) => {
      Object.defineProperty(req.socket, 'remoteAddress', {
        value: req.headers['x-test-remote'] === '1' ? '192.168.23.45' : '127.0.0.1',
        configurable: true,
      });
      (l as any)(req, res);
    });
  }
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  cleanups.push(() => new Promise<void>((resolve) => { srv.close(() => resolve()); (srv as any).closeAllConnections?.(); }));
  const port = (srv.address() as AddressInfo).port;
  return `http://127.0.0.1:${port}`;
}

async function post(base: string, p: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const r = await fetch(base + p, {
    method: 'POST',
    headers: { 'content-type': 'application/json', connection: 'close', ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
}

describe('W2 R2 交互核心与 HTTP 接缝收口', () => {
  it('已有线程 persona 不被默认 companion 覆盖（ChatCore 与 HTTP /v1/pet/chat、/v1/chat）', async () => {
    const dir = tmpDir('w2-chat-');
    const calls: any[] = [];
    const provider = {
      supportsVision: false,
      listProviders: () => [],
      complete: async (req: any) => { calls.push(req); return { content: '好的', modelId: 'text-model-1', providerId: 'stub' }; },
    };
    const chat = new ChatCore({ db: new SqliteDb(path.join(dir, 'c.db')), provider });
    cleanups.push(() => chat.close());
    const threadId = chat.createThread({ personaId: 'rigorous' });

    await chat.chat({ threadId, text: '第一轮问题' });
    await chat.chat({ threadId, text: '第二轮不带 personaId' });
    expect(calls.length).toBe(2);
    expect(calls[1].messages[0].content).toContain('严谨');
    expect(calls[1].messages[0].content).not.toContain('温柔猪伙伴');
    expect(chat.listThreads().find(t => t.threadId === threadId)?.personaId).toBe('rigorous');

    // 走真实 HTTP 路由（/v1/pet/chat 与 /v1/chat）验证 ui-api 不再传默认 companion
    const rt: any = {
      dataDir: dir,
      chat,
      provider,
      routine: { listRules: () => [] },
      workflow: { listTasks: () => [] },
      capabilities: { list: () => [] },
      policy: {},
      energy: {},
      config: {},
    };
    const base = await startStubHttpServer(rt);
    const h1 = await post(base, '/v1/pet/chat', { threadId, message: '第三轮 HTTP' });
    expect(h1.status).toBe(200);
    expect(h1.json.ok).toBe(true);
    expect(chat.listThreads().find(t => t.threadId === threadId)?.personaId).toBe('rigorous');

    const h2 = await post(base, '/v1/chat', { threadId, text: '第四轮 /v1/chat 精确路径' });
    expect(h2.status).toBe(200);
    expect(h2.json.ok).toBe(true);
    expect(h2.json.reply).toBe('好的');
    expect(calls[calls.length - 1].messages[0].content).toContain('严谨');
  });

  it('非视觉模型走 imagesFallback 诚实提示，不发 image_url', async () => {
    const dir = tmpDir('w2-vis-');
    const calls: any[] = [];
    const provider = {
      listProviders: () => [],
      complete: async (req: any) => { calls.push(req); return { content: '纯文本回复', modelId: 'plain-text-7b' }; },
      resolveTarget: async () => ({ modelId: 'plain-text-7b', providerId: 'p', deployment: 'local' }),
    };
    const chat = new ChatCore({ db: new SqliteDb(path.join(dir, 'c.db')), provider });
    cleanups.push(() => chat.close());
    const rt: any = { dataDir: dir, chat, provider, routine: { listRules: () => [] }, workflow: { listTasks: () => [] }, capabilities: { list: () => [] }, config: {} };
    const base = await startStubHttpServer(rt);
    const r = await post(base, '/v1/pet/chat', { message: '看看这张图', images: ['aGVsbG8='] });
    expect(r.status).toBe(200);
    expect(r.json.imagesFallback).toBe(true);
    const lastMsg = calls[0].messages.at(-1);
    expect(typeof lastMsg.content).toBe('string');
    expect(lastMsg.content).toContain('未确认支持多模态图像输入');
    expect(JSON.stringify(calls[0].messages)).not.toContain('image_url');
  });

  it('ChatCore Context/DataFlow 门控：restricted 记忆不外发、<memory_data> 包裹、dataFlow 与 pet.emotion 持久化', async () => {
    const dir = tmpDir('w2-ctx-');
    const calls: any[] = [];
    const uiEvents: any[] = [];
    let counter = 0;
    const provider = {
      complete: async (req: any) => { calls.push(req); return { content: '完成', modelId: 'm1' }; },
    };
    const memory = {
      query: async () => [
        { memoryId: 'm_secret', body: '超机密病历号码XYZ', maturity: 'confirmed', sensitivity: 'restricted', sourceKind: 'user_stated' },
        { memoryId: 'm_open', body: '喜欢喝茶', maturity: 'provisional', sensitivity: 'normal', sourceKind: 'inferred', confidence: 0.7 },
      ],
    };
    const context = {
      gate: {
        evaluate: async (item: any) => {
          if (item.sensitivity === 'restricted') return { action: 'deny', text: '' };
          return { action: 'allow', text: item.fullText };
        },
      },
    };
    let refSeq = 0;
    const dataCore = {
      createObject: () => ({ objectId: `obj${++refSeq}`, namespace: 'sessions', headVersionId: 'sha256:' + String(++counter).padStart(64, '0') }),
    };
    const chat = new ChatCore({
      db: new SqliteDb(path.join(dir, 'c.db')),
      provider,
      memory,
      context,
      dataCore,
      display: { emitUiEvent: (type: string, data: any) => uiEvents.push({ type, data }) },
    });
    cleanups.push(() => chat.close());

    const out = await chat.chat({ text: '今天喝了什么茶？' });
    expect(out.reply).toBe('完成');
    expect(calls[0].dataFlow).toBeUndefined(); // 普通非 U-06 对话不强制锁死 owned_nodes_only，保留用户已配置外部 Provider 可用
    const sysText = calls[0].messages[0].content;
    expect(sysText).not.toContain('超机密病历号码XYZ');
    expect(sysText).toContain('<memory_data>');
    expect(sysText).toContain('[未确认假设] 喜欢喝茶');
    expect(out.memoryRefs).toEqual(['m_open']);
    expect(out.userObjectRef).toMatch(/^pig:\/\/sessions\//);
    expect(uiEvents.some(e => e.type === 'pet.emotion')).toBe(true);
    const hist = chat.getHistory(out.threadId, 10);
    expect(hist.find(m => m.role === 'assistant')?.emotionTone).toBeTruthy();

    // U-06 会议录音场景即使配置默认宽松也默认 owned_nodes_only
    await chat.chat({ text: '帮我整理会议录音逐字稿' });
    expect(calls[1].dataFlow).toBe('owned_nodes_only');

    // MemoryExtractor 自动提取携带 Pinned sourceRef 时写 sessionObjectRef
    const meCalls: any[] = [];
    const me = new MemoryExtractor({
      provider: { complete: async () => ({ content: JSON.stringify({ facts: [{ body: '用户爱喝龙井茶', kind: 'preference' }] }) }) },
      memory: { propose: async (cand: any) => { meCalls.push(cand); return { memoryId: 'mm1', status: 'committed' }; } },
      minNewMessages: 1,
      minIntervalMs: 0,
    });
    const ex = await me.maybeAutoExtract({
      threadId: out.threadId,
      sourceRef: out.userObjectRef!,
      messages: [{ role: 'user', content: '我爱喝龙井茶', messageId: 'msg_u1', objectRef: out.userObjectRef! }],
    });
    expect(ex.triggered).toBe(true);
    expect(meCalls[0].provenance.sessionObjectRef).toBe(out.userObjectRef);
  });

  it('HTTP /v1/memory/propose 非本机默认 tool_derived、忽略伪造 verifiedUserStated，invoke 透传 idempotencyKey 等并保留 require_approval details', async () => {
    const dir = tmpDir('w2-mem-http-');
    const proposeArgs: any[] = [];
    const invokeCalls: any[] = [];
    const memory = {
      propose: async (cand: any, ctx: any, tok: any) => { proposeArgs.push({ cand, ctx, tok }); return { status: 'committed', sourceKind: cand.sourceKind }; },
      query: async (q: any) => [{ body: 'x', callerSeen: q.caller?.principalId, labelText: '[未确认假设] x' }],
      feedback: async (input: any, actor: any) => ({ memoryId: input.memoryId, actorSeen: actor.principalId }),
      graphQuery: (q: any) => ({ edges: [], callerSeen: q.caller?.principalId }),
    };
    const gateway = {
      invoke: async (capId: string, input: any, opts: any) => {
        invokeCalls.push({ capId, input, opts });
        if (capId === 'test.needsApproval') {
          throw new PigException('PIG_FORBIDDEN', '该操作需要用户审批授权', { details: { decision: 'require_approval', permissionRequest: { action: capId, options: ['approve_once'] } } });
        }
        return { echoed: true };
      },
    };
    const rt: any = {
      dataDir: dir,
      nodeId: 'node_test_r2',
      memory,
      gateway,
      mobileAuth: {
        verifyToken: (t: string) => t === 'tok_dev1'
          ? { ok: true, deviceId: 'dev_phone_1', scopes: ['chat', 'memory:read', 'memory:write', 'cores:read'] }
          : { ok: false },
        hasScope: (auth: any, scope: string) => Boolean(auth?.scopes?.includes(scope) || auth?.scopes?.includes('admin')),
      },
      remote: {},
      config: {},
      capabilities: { list: () => [] },
    };
    const base = await startStubHttpServer(rt);

    // 非回环手机 token 不带 sourceKind，且自报 verifiedUserStated:true 也不信任
    const p1 = await post(base, '/v1/memory/propose', { body: '远端设备提出的记忆', verifiedUserStated: true }, {
      'x-test-remote': '1', authorization: 'Bearer tok_dev1',
    });
    expect(p1.status).toBe(200);
    expect(proposeArgs[0].cand.sourceKind).toBe('tool_derived');
    expect(proposeArgs[0].ctx.verifiedUserStated).not.toBe(true);
    expect(proposeArgs[0].ctx.caller.principalId).toBe('dev_phone_1');

    // 非回环显式传 user_stated 也降级为 tool_derived
    const p2 = await post(base, '/v1/memory/propose', { body: '伪造用户陈述', sourceKind: 'user_stated' }, {
      'x-test-remote': '1', authorization: 'Bearer tok_dev1',
    });
    expect(p2.status).toBe(200);
    expect(proposeArgs[1].cand.sourceKind).toBe('tool_derived');

    // 本机回环 UI 通道才带 verifiedUserStated:true 与真实 caller ctx
    const p3 = await post(base, '/v1/memory/propose', { body: '本机用户明确说的偏好' });
    expect(p3.status).toBe(200);
    expect(proposeArgs[2].cand.sourceKind).toBe('user_stated');
    expect(proposeArgs[2].ctx.verifiedUserStated).toBe(true);

    // 非回环 memory/query 与 feedback 不信任 body 自报 caller，注入认证主体
    const mq = await post(base, '/v1/memory/query', { text: 'x', caller: { principalId: 'owner_admin' } }, {
      'x-test-remote': '1', authorization: 'Bearer tok_dev1',
    });
    expect(mq.status).toBe(200);
    expect(mq.json[0].callerSeen).toBe('dev_phone_1');
    const fb = await post(base, '/v1/memory/feedback', { memoryId: 'm1', action: 'confirm', caller: { principalId: 'owner_admin' } }, {
      'x-test-remote': '1', authorization: 'Bearer tok_dev1',
    });
    expect(fb.status).toBe(200);
    expect(fb.json.actorSeen).toBe('dev_phone_1');

    // /v1/capabilities/invoke 透传 idempotencyKey / fencingToken / riskClass / taskId / attemptId（analysis.decompose 对应 chat scope）
    const inv = await post(base, '/v1/capabilities/invoke', {
      capabilityId: 'analysis.decompose', input: {}, idempotencyKey: 'idem-001', fencingToken: 42,
      riskClass: 'local_write', taskId: 'task_1', attemptId: 'attempt_1',
    }, { 'x-test-remote': '1', authorization: 'Bearer tok_dev1' });
    expect(inv.status).toBe(200);
    expect(invokeCalls[0].opts.idempotencyKey).toBe('idem-001');
    expect(invokeCalls[0].opts.fencingToken).toBe(42);
    expect(invokeCalls[0].opts.riskClass).toBe('local_write');
    expect(invokeCalls[0].opts.taskId).toBe('task_1');
    expect(invokeCalls[0].opts.attemptId).toBe('attempt_1');
    expect(invokeCalls[0].opts.caller.principalId).toBe('dev_phone_1');

    // header idempotency-key 也透传；require_approval details 不丢失
    await post(base, '/v1/capabilities/invoke', { capabilityId: 'analysis.decompose', input: {} }, { 'idempotency-key': 'hdr-idem-9' });
    expect(invokeCalls[1].opts.idempotencyKey).toBe('hdr-idem-9');

    const ap = await post(base, '/v1/capabilities/invoke', { capabilityId: 'test.needsApproval', input: {} });
    expect(ap.status).toBe(403);
    expect(ap.json.error.details?.decision).toBe('require_approval');
    expect((ap.json.details ?? ap.json.error.details).permissionRequest).toBeTruthy();

    // 非回环无 admin 审批 evolution/approve 被拒；loopback 标 user_ui_local
    const evoBodies: any[] = [];
    (rt as any).evolution = { approveAndStage: (pid: string, opts: any) => { evoBodies.push({ pid, opts }); return { ok: true }; } };
    (rt as any).mobileAuth.verifyToken = (t: string) => t === 'tok_dev1'
      ? { ok: true, deviceId: 'dev_phone_1', scopes: ['chat', 'memory:read', 'memory:write', 'cores:read'] }
      : { ok: false };
    (rt as any).mobileAuth.hasScope = (auth: any, scope: string) => Boolean(auth?.scopes?.includes(scope));
    const badEv = await post(base, '/v1/evolution/approve', { proposalId: 'pr1' }, { 'x-test-remote': '1', authorization: 'Bearer tok_dev1' });
    expect(badEv.status).toBe(403);
    expect(evoBodies.length).toBe(0);
    const localEv = await post(base, '/v1/evolution/approve', { proposalId: 'pr1' });
    expect(localEv.status).toBe(200);
    expect(evoBodies[0].opts.approvedBy).toBe('user_ui_local');
  });

  it('SearchCore 动态源、Gateway caller 传递、sourcesQueried 具体源 id；/v1/search 参数与 Pet [未确认假设] 显示', async () => {
    const connectors: any[] = [
      { connectorId: 'conn_alpha', operations: [{ opId: 'search' }] },
    ];
    const executeOpCalls: any[] = [];
    const cm = {
      listConnectors: () => connectors,
      executeOp: async (cid: string, opId: string, input: any, opts: any) => {
        executeOpCalls.push({ cid, opId, input, opts });
        return { ok: true, output: [{ id: cid, title: `来自${cid}的结果`, snippet: 's' }] };
      },
    };
    const sc = new SearchCore({
      memory: { query: async () => [{ memoryId: 'm1', body: '咖啡偏好', maturity: 'provisional', sourceKind: 'inferred' }] },
      connectorManager: cm,
    });
    const r1 = await sc.search({ query: '咖啡', caller: { principalId: 'u_search' } });
    expect(r1.sourcesQueried).toContain('conn_alpha');
    expect(r1.sourcesQueried).not.toContain('connector');
    expect(executeOpCalls[0].opts.caller).toEqual({ principalId: 'u_search' });
    const memHit = r1.results.find(r => r.source === 'memory');
    expect(memHit?.metadata?.provisional).toBe(true);

    // 构造后热装 Connector 自动进联邦
    connectors.push({ connectorId: 'conn_beta', operations: [{ opId: 'search' }] });
    await sc.search({ query: '咖啡', sources: ['connector'] });
    expect(executeOpCalls.some(c => c.cid === 'conn_beta')).toBe(true);

    // Gateway 路径带 opts.caller，且 mail.search 能力进联邦不重复查询同一 connector.* 能力
    const gwCalls: any[] = [];
    const sc2 = new SearchCore({
      connectorManager: {
        listConnectors: () => [{ connectorId: 'c1', operations: [{ opId: 'search' }] }],
        listCapabilityDescriptors: () => [{ capabilityId: 'connector.c1.search', connectorId: 'c1', opId: 'search' }],
        executeOp: async () => { throw new Error('不应直调 cm.executeOp'); },
      },
      gateway: { invoke: async (capId: string, input: any, opts: any) => { gwCalls.push({ capId, opts }); return { items: [{ title: 'x', url: 'https://e.com/1' }] }; } },
      capabilities: {
        list: () => [{ capabilityId: 'connector.c1.search' }, { capabilityId: 'mail.search', deliveryClass: 'official_plugin' }, { capabilityId: 'data.search' }],
        resolve: () => ({}),
      },
    });
    const r2 = await sc2.search({ query: '邮件', caller: { principalId: 'callerX' } });
    expect(gwCalls.some(c => c.capId === 'connector.c1.search')).toBe(true);
    expect(gwCalls.some(c => c.capId === 'mail.search')).toBe(true);
    expect(gwCalls.every(c => c.opts.caller?.principalId === 'callerX')).toBe(true);
    expect(gwCalls.filter(c => c.capId === 'connector.c1.search').length).toBe(1);
    expect(r2.sourcesQueried).toEqual(expect.arrayContaining(['c1', 'mail.search']));

    // HTTP /v1/search POST 保留 sources 与 limit；Pet 查一下显示 [未确认假设]
    const searchCalls: any[] = [];
    const rt: any = {
      dataDir: tmpDir('w2-s-http-'),
      search: {
        search: async (opts: any) => {
          searchCalls.push(opts);
          return { results: [{ title: '手冲咖啡笔记', snippet: 's', metadata: { maturity: 'provisional' } }], sourcesQueried: ['memory'], failedSources: [] };
        },
      },
      memory: { query: async () => [] },
      routine: { listRules: () => [] },
      workflow: { listTasks: () => [] },
      capabilities: { list: () => [] },
      config: {},
    };
    const base = await startStubHttpServer(rt);
    const sr = await post(base, '/v1/search', { query: '咖啡', sources: ['memory'], limit: 3 });
    expect(sr.status).toBe(200);
    expect(searchCalls[0].sources).toEqual(['memory']);
    expect(searchCalls[0].limit).toBe(3);

    const petQ = await post(base, '/v1/pet/chat', { message: '查一下 咖啡' });
    expect(petQ.status).toBe(200);
    expect(petQ.json.mode).toBe('local_intent');
    expect(petQ.json.answer).toContain('[未确认假设]');
  });

  it('/v1/settings proactiveEnabled 只改属性不停止/启动日程定时器，并更新 runtime.config', async () => {
    const dir = tmpDir('w2-settings-');
    const timerCalls: string[] = [];
    const rt: any = {
      dataDir: dir,
      config: {},
      routine: {
        proactiveEnabled: true,
        stopTimer: () => timerCalls.push('stopTimer'),
        startTimer: () => timerCalls.push('startTimer'),
        setQuietHours: (q: any) => { rt.routine.quietHours = q; },
      },
      chat: { setDataFlowDefault: (d: string) => { rt.chat.defaultDf = d; } },
    };
    const base = await startStubHttpServer(rt);
    const r1 = await post(base, '/v1/settings', { proactiveEnabled: false, dataFlow: 'owned_nodes_only', quietHours: { start: '22:00', end: '07:00' } });
    expect(r1.status).toBe(200);
    expect(rt.routine.proactiveEnabled).toBe(false);
    expect(timerCalls).toEqual([]);
    expect(rt.config.proactiveEnabled).toBe(false);
    expect(rt.config.dataFlow).toBe('owned_nodes_only');
    expect(rt.chat.defaultDf).toBe('owned_nodes_only');
    expect(rt.routine.quietHours).toEqual({ start: '22:00', end: '07:00' });
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'pig.config.json'), 'utf8'));
    expect(saved.proactiveEnabled).toBe(false);

    const r2 = await post(base, '/v1/settings', { proactiveEnabled: true });
    expect(r2.status).toBe(200);
    expect(rt.routine.proactiveEnabled).toBe(true);
    expect(timerCalls).toEqual([]);
  });

  it('Camera startCapture 未显式 authorized 拒绝、过 Policy 非 read_only、懒探测后端与隐私指示事件链', async () => {
    const policyCalls: any[] = [];
    const policy = { authorize: (req: any) => { policyCalls.push(req); return { allowed: true, decision: 'policy_allow' }; } };
    const busEvents: any[] = [];
    const uiEvents: any[] = [];
    const cam = new CameraManager({
      policy,
      events: { publish: (e: any) => busEvents.push(e) },
      display: { emitUiEvent: (t: string, d: any) => uiEvents.push({ type: t, data: d }) },
    });

    expect(() => cam.startCapture({ source: 'virtual:cam' })).toThrow(/显式授权|authorized/);
    expect(() => cam.startCapture({ source: 'virtual:cam', authorized: false })).toThrow();
    expect(() => cam.startCapture({ source: 'virtual:cam', authorized: true, userInitiated: false })).toThrow();
    expect(cam.getIndicatorState().active).toBe(false);

    const sid = cam.startCapture({ source: 'virtual:cam', authorized: true, userInitiated: true });
    expect(sid).toBeTruthy();
    expect(policyCalls.some(p => p.action === 'camera.capture.start' && p.riskClass !== 'read_only')).toBe(true);
    expect(busEvents.some(e => e.type === 'camera.indicator.changed' && e.data.active === true)).toBe(true);
    expect(uiEvents.some(e => e.type === 'camera.indicator.changed')).toBe(true);
    cam.stopCapture(sid);
    expect(cam.getIndicatorState().active).toBe(false);

    // Policy 同步拒绝直接抛 PIG_FORBIDDEN
    const denyCam = new CameraManager({ policy: { authorize: () => ({ allowed: false, decision: 'forbid' }) }, backend: null });
    expect(() => denyCam.startCapture({ source: 'virtual:cam', authorized: true })).toThrow();

    // captureOnce 不默认 authorized ?? true
    const fakeBackend = {
      name: 'fake-cam',
      isSupported: () => ({ supported: true }),
      captureFrame: async () => Buffer.from('89504e470d0a1a0a', 'hex'),
    };
    const cam2 = new CameraManager({ policy, backend: fakeBackend });
    await expect(cam2.captureOnce({ source: '0' })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    const cap = await cam2.captureOnce({ source: '0', authorized: true });
    expect(cap.ok).toBe(true);
    expect(cap.bytes).toBeGreaterThan(0);
    cam2.close();

    // createDefaultCameraBackend 工厂可调用且不伪造（无后端环境返回 null 或有 ffmpeg 返回后端实例）
    const defB = createDefaultCameraBackend();
    expect(defB === null || typeof defB.captureFrame === 'function').toBe(true);
  });

  it('Pet 硬件无 cmd.hardware 标志也检查 pet.hardware.motion；软件 floatingInput 不回显冒充用户输入；action 校验', async () => {
    const motions: any[] = [];
    const hwAdapter = {
      hardware: true,
      motion: { play: (m: any) => { motions.push(m); } },
      state: { report: () => {} },
    };
    const policyCalls: any[] = [];
    const denyPolicy = { authorize: async (req: any) => { policyCalls.push(req); return { allowed: false, decision: 'forbid' }; } };
    const hwPet = new PetOrchestrator({ adapter: hwAdapter, policy: denyPolicy, hardwareAuthorized: true });
    await expect(hwPet.playMotion({ action: 'wave' })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(policyCalls.some(p => p.action === 'pet.hardware.motion')).toBe(true);
    expect(motions.length).toBe(0);

    const allowPolicy = { authorize: async () => ({ allowed: true, decision: 'policy_allow' }) };
    const hwOk = new PetOrchestrator({ adapter: hwAdapter, policy: allowPolicy });
    const okR = await hwOk.playMotion({ action: 'wave' });
    expect(okR.executed).toBe(true);
    await expect(hwOk.playMotion({ action: '../../bad; rm' })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });

    // 软件适配器 floatingInput 不回显 prompt 文本冒充输入
    const adapter = new SoftwarePetAdapter();
    const softPet = new PetOrchestrator({ adapter });
    const r1 = await softPet.floatingInput('请告诉我你的名字');
    expect(r1.text).toBeNull();
    expect(r1.userInput).toBeNull();
    expect(r1.awaitingUserInput).toBe(true);
    expect(r1.inputSource).toBeTruthy();

    softPet.submitUserInput('真实用户阿明');
    const r2 = await softPet.floatingInput('现在叫什么');
    expect(r2.text).toBe('真实用户阿明');
    expect(r2.inputSource).toBe('user_input_queue');
    expect(r2.awaitingUserInput).toBe(false);
  });

  it('AnalysisCore 画像 Calc 字段兼容与 getLastTaskComputeProfile；Workflow uncertain 核对 HTTP 出口；Agent resume 显式 userDecision', async () => {
    const ac = new AnalysisCore();
    const p = await ac.analyzeRequirement('写个普通文本整理脚本', { allowLlm: false });
    expect(p.memoryMb).toBe(p.estimatedMemoryMb);
    expect(p.expectedDurationSec).toBe(p.estimatedDurationSec.expected);
    expect(p.offlineRequirement).toBe('offline_preferred');

    const dec = await ac.decomposeTask({ text: '搜索资料；然后转换格式', allowLlm: false });
    expect(ac.getLastTaskComputeProfile()?.summary).toBeTruthy();
    expect(dec.computeProfile.expectedDurationSec).toBeGreaterThan(0);

    const resumeCalls: any[] = [];
    const reconcileCalls: any[] = [];
    const rt: any = {
      dataDir: tmpDir('w2-unc-'),
      analysis: ac,
      agent: { resumeAgentTask: async (sid: string, opts: any) => { resumeCalls.push({ sid, opts }); return { status: 'running' }; } },
      workflow: {
        reconcileUncertainStep: async (taskId: string, stepIndex: number, res: any) => { reconcileCalls.push({ taskId, stepIndex, res }); return { status: 'resumed' }; },
        getTask: (taskId: string) => ({ taskId, status: 'running' }),
        listTasks: () => [],
      },
      capabilities: { list: () => [] },
      routine: { listRules: () => [] },
      config: {},
    };
    const base = await startStubHttpServer(rt);

    const unc = await post(base, '/v1/tasks/t_unc1/reconcile-step', { stepIndex: 2, decision: 'retry' });
    expect(unc.status).toBe(200);
    expect(reconcileCalls[0].taskId).toBe('t_unc1');
    expect(reconcileCalls[0].stepIndex).toBe(2);
    expect(reconcileCalls[0].res.decision).toBe('retry');

    const unc2 = await post(base, '/v1/workflow/reconcile-uncertain', { taskId: 't_unc1', stepIndex: 2, resolution: 'mark_succeeded' });
    expect(unc2.status).toBe(200);
    expect(reconcileCalls[1].res.decision).toBe('mark_succeeded');

    const badResume = await post(base, '/v1/agent/resume', { sessionId: 'as_1', interruptId: 'int_1' });
    expect(badResume.status).toBe(400);
    const okResume = await post(base, '/v1/agent/resume', { sessionId: 'as_1', interruptId: 'int_1', userDecision: 'approve_once' });
    expect(okResume.status).toBe(200);
    expect(resumeCalls[0].opts).toMatchObject({ userDecision: 'approve_once', interruptId: 'int_1' });
  });

  it('DisplayCore 跨屏过滤（subscribeUi 与 SSE screenId）、osNotification 如实、actOnNotification 无 handler 不虚报 ok', async () => {
    const dir = tmpDir('w2-disp-');
    const d = new DisplayCore({ dataDir: dir, activeScreens: ['screenA'], quietHours: { start: '00:00', end: '00:00' } });
    cleanups.push(() => d.close());
    const allEv: any[] = [];
    const onlyA: any[] = [];
    const onlyB: any[] = [];
    d.subscribeUi(e => allEv.push(e));
    d.subscribeUi(e => onlyA.push(e), { screenId: 'screenA' });
    d.subscribeUi(e => onlyB.push(e), { screenId: 'screenB' });

    d.emitUiEvent('broadcast.msg', { x: 1 });
    d.emitUiEvent('target.onlyB', { x: 2 }, { targetScreens: ['screenB'] });
    expect(allEv.map(e => e.type)).toEqual(['broadcast.msg']);
    expect(onlyA.map(e => e.type)).toEqual(['broadcast.msg']);
    expect(onlyB.map(e => e.type)).toEqual(['broadcast.msg', 'target.onlyB']);

    const card = await d.sendNotification({ title: '测试', body: '无 OS 通道' });
    expect(card.osNotification).toBe(false);
    expect(card.osNotificationRequested).toBe(true);

    const ntf = await d.sendNotification({
      title: '带动作',
      body: '动作未注册处理器',
      actions: [{ id: 'custom_act', label: '执行', actionType: 'unregistered.handler' }],
    });
    const acted = await d.actOnNotification(ntf.notificationId, 'custom_act');
    expect(acted.ok).toBe(false);
    expect(acted.reason).toBe('no_action_handler');
    expect(d.getNotification(ntf.notificationId)?.read).toBe(false);

    // SSE ?screenId= 过滤验证
    const rt: any = {
      display: d,
      dataDir: dir,
      config: {},
      routine: { listRules: () => [] },
      workflow: { listTasks: () => [] },
      capabilities: { list: () => [] },
    };
    const srv = createHttpApiServer(rt as any) as http.Server;
    await new Promise<void>(resolve => srv.listen(0, '127.0.0.1', resolve));
    cleanups.push(() => new Promise<void>(resolve => { srv.close(() => resolve()); (srv as any).closeAllConnections?.(); }));
    const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const ac = new AbortController();
    const resp = await fetch(`${base}/v1/display/events?screenId=screenB`, { signal: ac.signal });
    const reader = resp.body!.getReader();
    const decoder = new TextDecoder();
    let acc = '';
    await reader.read(); // connected comment
    d.emitUiEvent('broadcast.for.all', { n: 1 });
    d.emitUiEvent('private.for.A', { n: 2 }, { targetScreens: ['screenA'] });
    const deadline = Date.now() + 2000;
    while (!acc.includes('broadcast.for.all') && Date.now() < deadline) {
      const r = await Promise.race([
        reader.read(),
        new Promise<{ done: true; value: undefined }>(resolve => setTimeout(() => resolve({ done: true, value: undefined }), 500)),
      ]);
      if (r.value) acc += decoder.decode(r.value, { stream: true });
    }
    await new Promise(r => setTimeout(r, 100));
    ac.abort();
    await reader.cancel().catch(() => {});
    expect(acc).toContain('broadcast.for.all');
    expect(acc).not.toContain('private.for.A');
  });

  it('HTTP EventBus DLQ/补洞可选接缝与 ingestRemote 全失败返回 503', async () => {
    const rt: any = {
      dataDir: tmpDir('w2-ev-dlq-'),
      config: {},
      capabilities: { list: () => [] },
      events: {
        listDlq: (opts: any) => [{ id: 'dlq-1', optsSeen: opts.limit }],
        replayDlq: (body: any) => ({ ok: true, replayed: 1, bodySeen: body.id }),
        getPublishedRange: (source: string, fromSeq: number, toSeq: number) => [{ id: 'e1', source, fromSeq, toSeq }],
        ingestRemote: async () => ({ ok: false, deliveredEventIds: [], failed: 1 }),
      },
    };
    const base = await startStubHttpServer(rt);
    const dlq = await fetch(`${base}/v1/events/dlq?limit=5`).then(r => r.json());
    expect(dlq.items[0].id).toBe('dlq-1');
    const rep = await post(base, '/v1/events/dlq/replay', { id: 'dlq-1' });
    expect(rep.json.result.replayed).toBe(1);
    const missing = await post(base, '/v1/events:missing', { source: 'nodeA', fromSeq: 3, toSeq: 9 });
    expect(missing.json.events[0]).toMatchObject({ source: 'nodeA', fromSeq: 3, toSeq: 9 });
    const ing = await post(base, '/v1/events:ingest', { events: [{ id: 'x' }] });
    expect(ing.status).toBe(503);
    expect(ing.json.ok).toBe(false);
  });
});
