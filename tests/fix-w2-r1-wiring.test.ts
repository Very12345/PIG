import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { RemoteCore } from '../packages/runtime/src/remote-core.js';
import { SetupCore } from '../packages/runtime/src/setup-core.js';
import { ConnectivityMonitor } from '../packages/runtime/src/offline.js';
import { CoreConfigService } from '../packages/runtime/src/core-config.js';
import { verifySignedHeaders } from '../packages/runtime/src/node-transport-auth.js';

function tmpDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('Wave 2 R1 总装配与生命周期/Remote/Config/Inspector 接线', () => {
  let rt: NodeRuntime;
  let dir: string;

  beforeAll(async () => {
    dir = tmpDir('pig-w2r1-main-');
    rt = new NodeRuntime({
      dataDir: dir,
      nodeId: 'node_w2r1_main',
      startHttp: false,
      config: { embedding: { backend: 'hash-fallback' }, providers: [] },
    });
    await rt.start();
  }, 120_000);

  afterAll(async () => {
    try { await rt?.stop(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  it('Context policyGate 真实调用 PolicyEngine.authorize 并写入审计 policyDecisionId；Inspector 无假边与假指标', async () => {
    await rt.memory.propose(
      { body: '用户偏好使用 TypeScript 编写简洁可靠的代码', kind: 'preference', sourceKind: 'user_stated', sensitivity: 'normal' } as any,
      { verifiedUserStated: true, caller: { principalType: 'user', principalId: 'local-user' } },
    );

    const origAuthorize = rt.policy.authorize.bind(rt.policy);
    const seenActions: string[] = [];
    (rt.policy as any).authorize = async (req: any) => {
      seenActions.push(String(req?.action));
      return origAuthorize(req);
    };
    let snap: any;
    try {
      snap = await rt.context.assembleSnapshot({
        taskSummary: 'TypeScript 代码 偏好',
        targetModel: { modelId: 'local-m', providerId: 'local', deployment: 'local', isOwnedNode: true, contextWindowTokens: 8192 },
      });
    } finally {
      (rt.policy as any).authorize = origAuthorize;
    }

    expect(seenActions.filter((a) => a === 'context.dataflow').length).toBeGreaterThan(0);
    expect(snap.items.length).toBeGreaterThan(0);
    const pdIds: string[] = snap.items.map((it: any) => String(it.policyDecisionId || ''));
    expect(pdIds.every(Boolean)).toBe(true);
    const auditPd = pdIds.find((id) => /^pd_audit_\d+$/.test(id));
    expect(auditPd, `期望存在 pd_audit_<seq> 的决策 ID，实际 ${pdIds.slice(0, 3).join(',')}`).toBeTruthy();
    const seq = Number(auditPd!.slice('pd_audit_'.length));
    expect(rt.db.raw.prepare('SELECT seq FROM audit_log WHERE seq = ?').get(seq)).toBeTruthy();

    // Inspector：假边移除、真实 analysis->calc 补齐、Context 槽名与指标真实
    const insp = rt.coreInspector;
    const topo = insp.getTopology();
    const pairs = topo.edges.map((e) => `${e.from}->${e.to}`);
    expect(pairs).not.toContain('chat->context');
    expect(pairs).not.toContain('routine->policy');
    expect(pairs).not.toContain('evolution->packageManager');
    expect(pairs).toContain('analysis->calc');
    expect(topo.edges.length).toBeGreaterThan(15);
    expect(topo.nodes.find((n) => n.id === 'context')?.metricText).toContain('实时情境');

    const ctxView = await insp.inspectCore('context');
    expect(ctxView.slots).toEqual(['pinned', 'env_live', 'task_state', 'memory_core', 'memory_recall', 'knowledge', 'skills']);

    // 未有任务分析前 lastTaskComputeProfile 为 null 且 no_task_yet=true（不拿固定样例冒充）
    const analysisProbe = new (insp.constructor as any)({ runtime: { ...rt, analysis: { provider: rt.provider } } });
    const freshInspect = await analysisProbe.inspectCore('analysis');
    expect(freshInspect.lastTaskComputeProfile).toBeNull();
    expect(freshInspect.no_task_yet).toBe(true);

    // 真实调用 decomposeTask 后 inspector 返回真实 lastTaskComputeProfile
    await rt.analysis.decomposeTask({ text: '先收集资料，再生成摘要', allowLlm: false });
    const afterAnalysis = await insp.inspectCore('analysis');
    expect(afterAnalysis.no_task_yet).toBe(false);
    expect(afterAnalysis.lastTaskComputeProfile?.computeClass).toBeTruthy();

    expect(rt.evolution.memory).toBe(rt.memory);
    expect((rt.calc as any).llmRanker).toBeTypeOf('function');
  }, 60_000);

  it('Remote 默认未确认 SAS 不写互信库，显式 confirmSasPairing 后互信且 Policy trustStore 同步；resolveEndpoint 优先非回环', async () => {
    const peerDir = tmpDir('pig-w2r1-peer-');
    const kpB = crypto.generateKeyPairSync('ed25519');
    const remoteB = new RemoteCore({
      nodeId: 'node_w2r1_peer_b',
      publicKeyPem: kpB.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      privateKeyPem: kpB.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      dataDir: peerDir,
    });
    try {
      const hello = rt.remote.createPairingHello({ endpoints: ['http://192.168.1.50:17890'] });
      const ack = remoteB.acceptPairingHello(hello, { endpoints: ['http://192.168.1.60:17890'] });
      // 响应方未确认 SAS 前不写互信库
      expect(remoteB.getTrustedPublicKey(rt.nodeId)).toBeNull();

      const done = rt.remote.completePairing(ack);
      expect(done.ok).toBe(true);
      expect(done.pendingConfirmation).toBe(true);
      expect(rt.remote.getTrustedPublicKey('node_w2r1_peer_b')).toBeNull();
      // userConfirmed=false 拒绝互信
      expect(rt.remote.confirmSasPairing(done.sessionId, false).ok).toBe(false);
      expect(rt.remote.getTrustedPublicKey('node_w2r1_peer_b')).toBeNull();

      const confirmedA = rt.remote.confirmSasPairing(done.sessionId, true);
      expect(confirmedA.ok && confirmedA.confirmed).toBe(true);
      expect(rt.remote.getTrustedPublicKey('node_w2r1_peer_b')).toBeTruthy();
      expect((rt.policy as any).trustStore['node_w2r1_peer_b']).toBe(remoteB.publicKeyPem);

      expect(remoteB.confirmSasPairing(ack.responderSessionId || ack.sessionId, true).ok).toBe(true);
      expect(remoteB.getTrustedPublicKey(rt.nodeId)).toBe(rt.remote.publicKeyPem);

      // 同一身份公钥（Vault 单一权威）确认 Runtime 内 Policy/Remote 密钥一致且跨重开不变
      expect(rt.policy.publicKeyPem.trim()).toBe(rt.remote.publicKeyPem.trim());
      const idReload = new SetupCore({ vault: rt.vault }).ensureNodeIdentity(undefined, rt.dataDir);
      expect(idReload.publicKeyPem.trim()).toBe(rt.remote.publicKeyPem.trim());

      // resolveEndpoint 优先非回环地址
      rt.remote.addManualTrustedPeer({ nodeId: 'node_ep_order_test', publicKeyPem: remoteB.publicKeyPem, endpoints: ['http://127.0.0.1:17890', 'http://192.168.1.88:17890'] });
      expect(rt.remote.resolveEndpoint('node_ep_order_test')).toBe('http://192.168.1.88:17890');
      rt.remote.removePeer('node_ep_order_test');
    } finally {
      remoteB.close();
      try { fs.rmSync(peerDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 60_000);

  it('DataCore 出站 getAuthHeaders 对无 query pathname 签名可被验签；Memory 写入登记 record_set 且 pig:// 引用可打开', async () => {
    const getAuth = (rt.data as any).getSyncOptions().getAuthHeaders;
    expect(getAuth).toBeTypeOf('function');
    const bodyObj = { namespace: 'test_ns', changes: [{ id: 'c1', v: 2 }] };
    const headers = getAuth('POST', '/v1/data/sync/propose?principal=local-user', bodyObj);
    expect(headers['X-Pig-Node']).toBe(rt.nodeId);
    expect(headers['X-Pig-Sig']).toBeTruthy();
    const verifierDir = tmpDir('pig-w2r1-verify-');
    const kpV = crypto.generateKeyPairSync('ed25519');
    const verifier = new RemoteCore({
      nodeId: 'node_peer_receiver',
      publicKeyPem: kpV.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
      privateKeyPem: kpV.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      dataDir: verifierDir,
    });
    let verdict: any;
    try {
      verifier.addManualTrustedPeer({ nodeId: rt.nodeId, publicKeyPem: rt.remote.publicKeyPem, endpoints: [] });
      // 用不含 query 的 pathname 在接收方信任库上验签通过（nonce 单次消费）
      verdict = verifySignedHeaders(verifier, headers, 'POST', '/v1/data/sync/propose', JSON.stringify(bodyObj), { required: true });
    } finally {
      verifier.close();
      try { fs.rmSync(verifierDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
    expect(verdict.ok).toBe(true);
    expect(verdict.nodeId).toBe(rt.nodeId);

    const proposed: any = await rt.memory.propose({ body: 'Wave2 record_set 对象寻址索引测试记忆体', kind: 'fact', sourceKind: 'tool_derived' } as any);
    expect(proposed.memoryId).toBeTruthy();
    const item = rt.memory.getItem(proposed.memoryId)!;
    const ref = `pig://memories/memory/${item.memoryId}@v${item.rev}`;
    const opened: any = rt.data.readObject(ref);
    expect(opened.meta.namespace).toBe('memories');
    expect(opened.meta.carrier).toBe('record_set');
    expect(opened.record?.memoryId).toBe(item.memoryId);
    expect(String(opened.record?.body)).toContain('record_set 对象寻址');

    // 同一 memory 再次 propose（rev 未变或新增版本）均幂等映射到同一 objectId，不重复建 Object
    const samePathObjId = rt.data.resolvePath('memories', item.memoryId);
    expect(samePathObjId).toBe(opened.meta.objectId);
  }, 60_000);

  it('Evolution shadowRun 在独立子进程沙箱执行候选并与基线对照（好代码通过、坏代码拒绝）', async () => {
    expect(typeof (rt.evolution as any).shadowRun).toBe('function');
    const goodCode = 'export async function run(input) { return { ok: true, parsed: input?.items || [], rev: "v2" }; }\nexport default { run };';
    const good = await (rt.evolution as any).shadowRun(
      { connectorId: 'shadow-unit-test', code: goodCode, runIndex: 0, fixture: { opId: 'run', input: { items: [1, 2] }, expectedOutput: { ok: true } } },
      goodCode,
    );
    expect(good.ok).toBe(true);

    const badCode = 'export async function run() { throw new Error("candidate crashed"); }';
    const bad = await (rt.evolution as any).shadowRun(
      { connectorId: 'shadow-unit-test', code: badCode, runIndex: 0, fixture: { opId: 'run', input: {} } },
      badCode,
    );
    expect(bad.ok).toBe(false);
  }, 60_000);

  it('Capability 元数据修正 deliveryClass/networkDependency/inputSchema，unit.echo 惰性启动可用', async () => {
    const llmDesc = rt.capabilities.resolve('ai.pig.llm.complete', rt.nodeId) || rt.capabilities.list().find((c: any) => c.capabilityId === 'ai.pig.llm.complete');
    expect((llmDesc as any)?.deliveryClass).toBe('official_core');
    expect((llmDesc as any)?.networkDependency).toBe('online_optional');
    const modelComplete = rt.capabilities.list().find((c: any) => c.capabilityId === 'model.complete');
    expect((modelComplete as any)?.deliveryClass).toBe('official_core');
    expect((modelComplete as any)?.inputSchema).toBeTruthy();
    expect((rt.echoHost as any).isRunning()).toBe(false); // 未调用 unit.echo 前测试桩子进程未常驻启动

    const echoOut: any = await rt.gateway.invoke('unit.echo', { hello: 'w2r1' }, { timeoutMs: 15_000 });
    expect(echoOut?.echo?.hello).toBe('w2r1');
    expect((rt.echoHost as any).isRunning()).toBe(true);
  }, 60_000);

  it('Policy revoke 发布 ai.pig.permission.revoked 到 EventBus；远端吊销 ingest 更新本地吊销表且不循环重播', async () => {
    const received: any[] = [];
    const unsub = rt.events.subscribe('ai.pig.permission.revoked', (ev: any) => { received.push(ev); });
    try {
      rt.policy.revoke({ subjectFingerprints: ['fp_local_revoke_test_1'] });
      await sleep(30);
      expect(received.length).toBeGreaterThanOrEqual(1);
      expect(received[0].data?.originNodeId).toBe(rt.nodeId);

      // 远端吊销经 EventBus ingest 进入：本地吊销表更新，且不再向 EventBus 广播回环
      received.length = 0;
      rt.events.ingestRemote([
        {
          specversion: '1.0',
          id: `rev_remote_${Date.now()}`,
          source: 'node_remote_rev_sender',
          type: 'ai.pig.permission.revoked',
          time: new Date().toISOString(),
          data: {
            type: 'PermissionRevoked',
            originNodeId: 'node_remote_rev_sender',
            subjectFingerprints: ['fp_remote_revoked_9'],
          },
        },
      ], 'w2r1-test-ingest-consumer');
      await sleep(50);
      expect(rt.policy.checkAccess('fp_remote_revoked_9', 'memories')).toBe(false);
      // 本地订阅者收到远端事件本身 1 次，但没有本机再次向 EventBus 广播回环产生的新事件（本机 source 事件为 0）
      expect(received.filter((e) => e.source === rt.nodeId).length).toBe(0);
      expect(received.length).toBe(1);
    } finally {
      unsub();
    }
  }, 30_000);

  it('CoreConfigService：apply 失败返回 ok:false；energy defaultMode 不覆盖外部 setMode；extractEveryMessages 同步到提取器阈值', async () => {
    rt.energy.setMode('Battery Saver');
    const reloaded = new CoreConfigService({ dataDir: rt.dataDir, runtime: rt });
    expect(rt.energy.getMode()).toBe('Battery Saver');
    reloaded.reset('energy');

    // 强制 routine.quietHours setter 抛错模拟真实 apply 失败
    const desc = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(rt.routine), 'quietHours') || {
      get(this: any) { return this._qhBackup ?? { start: '23:00', end: '08:00' }; },
      set(this: any, v: any) { this._qhBackup = v; },
      configurable: true,
    };
    Object.defineProperty(rt.routine, 'quietHours', {
      configurable: true,
      get() { return { start: '23:00', end: '08:00' }; },
      set() { throw new Error('forced apply failure'); },
    });
    let failRes: any;
    try {
      failRes = await rt.coreConfig.update('routine', { quietStart: '22:15' });
    } finally {
      delete (rt.routine as any).quietHours;
      void desc;
    }
    expect(failRes.ok).toBe(false);
    expect(failRes.applied).toBe(false);
    expect(Array.isArray(failRes.errors) && failRes.errors.length > 0).toBe(true);

    const chatRes = await rt.coreConfig.update('chat', { extractEveryMessages: 7 });
    expect(chatRes.ok).toBe(true);
    expect((rt.memoryExtractor as any).minNewMessages).toBe(7);
  }, 30_000);

  it('ConnectivityMonitor：连续 3 次/窗口失败防抖、reconciling 对账后回 online、isInternetOffline 不含 grid_partition', async () => {
    let wan = true;
    let peers = ['p1'];
    let reconciledCount = 0;
    const mon = new ConnectivityMonitor({
      nodeId: 'conn_unit_test',
      probeWan: async () => wan,
      probePeers: async () => peers,
      reconcile: async () => { await sleep(10); },
      onReconciled: () => { reconciledCount++; },
    });
    mon.expectPeers(['p1']);
    expect((await mon.poll()).mode).toBe('online');

    // 前 2 次 WAN 失败不切换 online（防抖）
    wan = false;
    expect((await mon.poll()).mode).toBe('online');
    expect((await mon.poll()).mode).toBe('online');
    // 第 3 次连续失败判为 internet_offline
    const third = await mon.poll();
    expect(third.mode).toBe('internet_offline');
    expect(mon.isInternetOffline()).toBe(true);

    // WAN 恢复但 expected peer 仍缺失 -> grid_partition 且 isInternetOffline 为 false（WAN 可达但分区未完全恢复，不进 reconciling）
    wan = true;
    peers = [];
    const part = await mon.poll();
    expect(part.mode).toBe('grid_partition');
    expect(mon.isInternetOffline()).toBe(false);
    expect(mon.getState().wanReachable).toBe(true);

    // 从 grid_partition 恢复全部 peer 可达 -> reconciling -> online，且 onReconciled 回调真实触发
    peers = ['p1'];
    const backToReconciling = await mon.poll();
    expect(backToReconciling.mode).toBe('reconciling');
    await mon.whenReconciled();
    expect(mon.getState().mode).toBe('online');
    expect(reconciledCount).toBeGreaterThanOrEqual(1);

    // start/stop 定时轮询开关
    mon.start(60_000);
    expect(mon.isRunning()).toBe(true);
    mon.stop();
    expect(mon.isRunning()).toBe(false);
  }, 30_000);

  it('SetupCore：installAutostart 带固定 --port、runInit 键名对齐，checkEnvironment 含 cedar/libc/vaultProtection', async () => {
    const setup = new SetupCore({ nodeId: 'setup_w2r1', vault: rt.vault });
    const env = setup.checkEnvironment();
    expect(env.ok).toBe(true);
    expect(typeof env.libc).toBe('string');
    expect(env.cedarWasm).toBe(true);
    expect(env.vaultProtection).toBeTruthy();
    expect((env.platformProfile as any).libc).toBe(env.libc);

    const autostartDir = tmpDir('pig-w2r1-autostart-');
    try {
      await setup.runInit({ dataDir: autostartDir });
      const cfg = JSON.parse(fs.readFileSync(path.join(autostartDir, 'pig.config.json'), 'utf8'));
      expect(cfg.quietHours).toEqual(cfg.life.quietHours);
      expect(cfg.energyMode).toBe(cfg.deployment.energyMode);

      const dry = setup.installAutostart({ dataDir: autostartDir, cliPath: path.join(autostartDir, 'cli.mjs') }) as any;
      expect(dry.dryRun).toBe(true);
      const cmdStr = String(dry.command || dry.content || '');
      expect(cmdStr).toContain('cli.mjs');
      expect(cmdStr).toMatch(/--port\s+17890|<string>--port<\/string>\s*<string>17890<\/string>/);

      // 修改 listen.port 后自启动携带固定非默认端口而非 0
      cfg.listen.port = 18099;
      fs.writeFileSync(path.join(autostartDir, 'pig.config.json'), JSON.stringify(cfg));
      const dry2 = setup.installAutostart({ dataDir: autostartDir }) as any;
      const cmdStr2 = String(dry2.command || dry2.content || '');
      expect(cmdStr2).toMatch(/--port\s+18099|<string>--port<\/string>\s*<string>18099<\/string>/);
      expect(cmdStr2).not.toMatch(/--port\s+0\b|<string>--port<\/string>\s*<string>0<\/string>/);
    } finally {
      try { fs.rmSync(autostartDir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 60_000);

  it('生命周期注册先于 init，停机顺序先停触发源再停子进程；NodeRuntime.stop 清理 camera、models 与定时器', async () => {
    const stopDir = tmpDir('pig-w2r1-stop-');
    const rt2 = new NodeRuntime({
      dataDir: stopDir,
      nodeId: 'node_w2r1_stop',
      startHttp: false,
      config: { embedding: { backend: 'hash-fallback' }, providers: [] },
    });
    let cameraClosed = 0;
    let modelsDisposed = 0;
    try {
      await rt2.start();
      const order = rt2.lifecycle.topoOrder();
      expect(order.indexOf('routine-and-events-core')).toBeGreaterThan(order.indexOf('subprocess-units'));
      expect(order.indexOf('routine-and-events-core')).toBeGreaterThan(order.indexOf('workflow-engine-runtime'));
      expect(rt2.lifecycle.list().some((m) => m.initialized && m.started)).toBe(true);

      const origCamClose = (rt2.camera as any).close.bind(rt2.camera);
      (rt2.camera as any).close = () => { cameraClosed++; return origCamClose(); };
      const origDispose = (rt2.pluginEcosystem as any).disposeModels;
      (rt2.pluginEcosystem as any).disposeModels = () => {
        modelsDisposed++;
        return typeof origDispose === 'function' ? origDispose.call(rt2.pluginEcosystem) : undefined;
      };
      expect(rt2.connectivity.isRunning()).toBe(true);
    } finally {
      await rt2.stop();
    }
    expect(cameraClosed).toBe(1);
    expect(modelsDisposed).toBe(1);
    expect(rt2.connectivity.isRunning()).toBe(false);
    expect(rt2.lifecycle.list().every((m) => m.stopped || !m.started)).toBe(true);
    try { fs.rmSync(stopDir, { recursive: true, force: true }); } catch { /* ignore */ }
  }, 120_000);
});
