/**
 * runtime-wiring.ts — NodeRuntime 复杂装配逻辑的独立封装（Wave 2 R1）。
 * 保持 node-runtime.ts 主装配可读、易合并：本文件集中实现 Policy 事件/吊销同步、
 * Memory->DataCore record_set 登记、Context policyGate、DataCore 出站签名与 recordResolver、
 * Evolution 子进程 shadowRun 与远端能力同步到 Calc。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { runSubprocessSandboxSuite } from '@pig/evolution-core';
import { signRequestHeaders } from './node-transport-auth.js';

export function extractCallerPrincipal(caller: unknown, fallback = 'local-user'): string {
  if (caller === undefined || caller === null) return fallback;
  if (typeof caller === 'string' && caller.trim()) return caller.trim();
  if (typeof caller !== 'object') return fallback;
  const c = caller as Record<string, any>;
  if (c.caller && c.caller !== caller) {
    const nested = extractCallerPrincipal(c.caller, '');
    if (nested) return nested;
  }
  const id = c.principalId ?? c.id ?? (typeof c.principal === 'string' ? c.principal : undefined);
  const type = c.principalType ?? c.type ?? c.actorType;
  if (id !== undefined && id !== null && String(id).trim()) {
    const idStr = String(id).trim();
    if (type && String(type) !== 'user' && !idStr.includes(':')) return `${String(type)}:${idStr}`;
    return idStr;
  }
  return fallback;
}

/** 仅本地已验证的用户通道返回 true（远端 node/device/agent/工具调用一律 false）。 */
export function isVerifiedLocalUserCaller(caller: unknown): boolean {
  if (!caller || typeof caller !== 'object') return false;
  const c = caller as Record<string, any>;
  const pt = String(c.principalType ?? c.type ?? '').toLowerCase();
  if (pt !== 'user') return false;
  if (c.remote === true || c.isRemote === true || c.authenticatedNode || c.verifiedUser === false) return false;
  return c.verifiedUser === true || c.localVerifiedUser === true || c.isLocalUser === true || (c.isLocal === true && c.trusted === true);
}

/** DataCore getAuthHeaders：urlPath 严格去掉 query，仅对 pathname 与 JSON body 签名。 */
export function createDataGetAuthHeaders(remote: any) {
  return (method: string, urlPath: string, bodyObj?: unknown): Record<string, string> => {
    let pathname = String(urlPath || '/');
    try {
      pathname = new URL(pathname, 'http://localhost').pathname;
    } catch {
      pathname = pathname.split('?')[0] || '/';
    }
    return signRequestHeaders(remote, pathname, bodyObj, { method }) as unknown as Record<string, string>;
  };
}

export function createMemoryRecordResolver(rt: any) {
  return (p: any): unknown => {
    if (p && typeof p === 'object' && typeof p.recordKey === 'string' && p.recordKey) {
      if (p.recordTable === 'memory_items' || p.recordTable === 'memories' || !p.recordTable) {
        const item = rt.memory?.getItem?.(p.recordKey);
        if (item) return item;
        try {
          const row = rt.db.raw.prepare('SELECT memory_id FROM memory_data_objects WHERE object_id = ? LIMIT 1').get(p.recordKey) as { memory_id: string } | undefined;
          if (row) return rt.memory.getItem(row.memory_id);
        } catch { /* mapping table not ready */ }
      }
    }
    return p ?? null;
  };
}

/**
 * Memory 写入/更新同步登记到 DataCore `memories` Namespace 的 `record_set` Object。
 * logicalPath 使用 memoryId（parseObjectRef 会把 pig://memories/memory/<memoryId> 的 objectId 解析为 memoryId，
 * findMeta 按 logical_path 精确命中该路径），同时维护幂等映射表 memory_data_objects 防止重复建 Object。
 */
export function syncMemoryRecordToDataCore(rt: any, memoryId: string): string | null {
  try {
    const item = rt.memory?.getItem?.(memoryId);
    if (!item || item.rev === undefined || item.rev === null) return null;
    rt.db.raw.exec(`
      CREATE TABLE IF NOT EXISTS memory_data_objects (
        memory_id TEXT PRIMARY KEY,
        object_id TEXT NOT NULL,
        rev INTEGER NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
    const mapping = rt.db.raw
      .prepare('SELECT object_id, rev FROM memory_data_objects WHERE memory_id = ?')
      .get(memoryId) as { object_id: string; rev: number } | undefined;

    if (mapping) {
      const existingMeta = rt.data.getMeta?.('memories', mapping.object_id);
      if (existingMeta && existingMeta.lifecycle !== 'deleted_tombstone') {
        if (Number(mapping.rev) === Number(item.rev)) return mapping.object_id;
        rt.data.newVersion(mapping.object_id, {
          namespace: 'memories',
          payload: { recordTable: 'memory_items', recordKey: item.memoryId, rev: Number(item.rev) },
          message: `memory rev ${item.rev}`,
        } as any);
        rt.db.raw
          .prepare('UPDATE memory_data_objects SET rev = ?, updated_at = ? WHERE memory_id = ?')
          .run(Number(item.rev), new Date().toISOString(), memoryId);
        return mapping.object_id;
      }
    }

    // 也兼容重启前已有同 logicalPath 对象的情况
    const existingPathObj = rt.data.resolvePath?.('memories', item.memoryId);
    if (existingPathObj) {
      const meta = rt.data.getMeta?.('memories', existingPathObj);
      const curRev = (meta?.headVersionId ? (rt.data.listVersions?.('memories', existingPathObj)?.pop()?.payloadRef as any)?.rev : undefined);
      if (Number(curRev) !== Number(item.rev)) {
        rt.data.newVersion(existingPathObj, {
          namespace: 'memories',
          payload: { recordTable: 'memory_items', recordKey: item.memoryId, rev: Number(item.rev) },
          message: `memory rev ${item.rev}`,
        } as any);
      }
      rt.db.raw
        .prepare('INSERT INTO memory_data_objects(memory_id, object_id, rev, updated_at) VALUES(?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET object_id=excluded.object_id, rev=excluded.rev, updated_at=excluded.updated_at')
        .run(memoryId, existingPathObj, Number(item.rev), new Date().toISOString());
      return existingPathObj;
    }

    const created = rt.data.createObject(
      {
        namespace: 'memories',
        logicalPath: item.memoryId,
        kind: 'document',
        carrier: 'record_set',
        payload: { recordTable: 'memory_items', recordKey: item.memoryId, rev: Number(item.rev) },
        attrs: { memoryId: item.memoryId, memoryKind: String(item.kind || 'fact') },
      } as any,
      'local-user',
    );
    rt.db.raw
      .prepare('INSERT INTO memory_data_objects(memory_id, object_id, rev, updated_at) VALUES(?,?,?,?) ON CONFLICT(memory_id) DO UPDATE SET object_id=excluded.object_id, rev=excluded.rev, updated_at=excluded.updated_at')
      .run(memoryId, created.objectId, Number(item.rev), new Date().toISOString());
    return created.objectId;
  } catch (err) {
    try { rt.logger?.debug?.({ err: String((err as Error)?.message ?? err) }, 'memory record_set registration skipped'); } catch { /* ignore */ }
    return null;
  }
}

export function installMemoryDataCoreBridge(rt: any): void {
  const mem = rt.memory;
  if (!mem || mem.__dataCoreRecordBridgeInstalled) return;
  Object.defineProperty(mem, '__dataCoreRecordBridgeInstalled', { value: true, enumerable: false });

  const origPropose = mem.propose.bind(mem);
  mem.propose = async function (candidate: any, ctx?: any, token?: any) {
    const res = await origPropose(candidate, ctx, token);
    const mid = res?.memoryId ?? res?.item?.memoryId ?? res?.memory?.memoryId;
    if (mid) syncMemoryRecordToDataCore(rt, String(mid));
    return res;
  };

  const origFeedback = mem.feedback.bind(mem);
  mem.feedback = async function (input: any, actorContext?: any, token?: any) {
    const res = await origFeedback(input, actorContext, token);
    const mid = input?.memoryId ?? res?.memoryId;
    if (mid) syncMemoryRecordToDataCore(rt, String(mid));
    return res;
  };
}

/** 同步 MemoryCore 权限回调（必须同步返回，供 rollbackBatch 同步路径使用）。 */
export function createSyncMemoryAuthorizeOp(rt: any) {
  return (req: any): { allowed: boolean; reason?: string } => {
    try {
      const actor = req?.actorContext;
      const principal = extractCallerPrincipal(actor, 'local-user');
      const item = req?.item;
      const ns = String(item?.scopeNamespace || item?.namespace || 'personal');
      const action = `memory.${String(req?.operation || 'read')}`;
      if (!rt.policy?.checkAccess?.(principal, ns, item?.memoryId ?? null, action)) {
        return { allowed: false, reason: 'policy_or_revocation_denied' };
      }
      const isLocalUser = (() => {
        if (actor === undefined || actor === null) return true;
        const inner = (typeof actor === 'object' && ((actor as any).caller || (actor as any).actorContext))
          ? ((actor as any).caller ?? (actor as any).actorContext)
          : actor;
        if (!inner || typeof inner !== 'object') return typeof inner === 'string' && (inner === 'local-user' || inner === 'local');
        const t = String((inner as any).principalType ?? (inner as any).type ?? '').toLowerCase();
        return (t === 'user' || t === '') && (inner as any).remote !== true && (inner as any).isRemote !== true && !(inner as any).authenticatedNode;
      })();
      if (!isLocalUser) {
        // 非本地用户调用必须持有未吊销未过期的 permit token 或认证携带的 memory:write scope（兼容嵌套 caller.scopes）
        const inner = (typeof actor === 'object' && (actor?.caller || actor?.actorContext)) ? (actor.caller ?? actor.actorContext) : actor;
        const token = req?.permissionToken ?? actor?.permissionToken ?? inner?.permissionToken;
        const scopesRaw = actor?.scopes ?? inner?.scopes;
        const scopes: string[] = Array.isArray(scopesRaw) ? scopesRaw.map(String) : [];
        if (scopes.includes('memory:write') || scopes.includes('memory:*')) return { allowed: true };
        if (typeof token === 'string' && token.startsWith('permit_')) {
          const row = rt.db.raw
            .prepare('SELECT revoked, expires_at FROM exec_permits WHERE permit_id = ?')
            .get(token) as { revoked: number; expires_at: number } | undefined;
          if (row && Number(row.revoked) === 0 && Number(row.expires_at) > Date.now()) return { allowed: true };
        }
        return { allowed: false, reason: 'non_local_memory_op_requires_valid_permit' };
      }
      return { allowed: true };
    } catch (err) {
      return { allowed: false, reason: String((err as Error)?.message ?? err) };
    }
  };
}

/** Context Policy & DataFlow Gate 的真实 PolicyEngine 回调。 */
export function createContextPolicyGate(rt: any) {
  return async (item: any, caller?: any, targetModel?: any): Promise<Record<string, unknown>> => {
    const targetExternalPublic = targetModel?.deployment === 'cloud' || targetModel?.deployment === 'external_web';
    const principal = {
      type: String(caller?.principalType || 'user'),
      id: String(caller?.principalId || 'local-user'),
    };
    const riskClass = item?.sensitivity === 'restricted' ? 'local_write' : 'read_only';
    const authReq = {
      principal,
      action: 'context.dataflow',
      resource: String(item?.ref || 'context:item').slice(0, 200),
      params: {
        dataFlow: typeof item?.dataFlow === 'string' ? item.dataFlow : JSON.stringify(item?.dataFlow ?? 'owned_nodes_only'),
        sensitivity: String(item?.sensitivity ?? 'normal'),
        slot: String(item?.slot ?? ''),
      },
      riskClass,
      allowLocalBaseline: true,
      paramsContainUntrusted: Boolean(item?.isUntrustedExternal),
    };
    try {
      const res: any = await rt.policy.authorize(authReq);
      const auditSeq = res?.auditSeq;
      const policyDecisionId = auditSeq !== undefined
        ? `pd_audit_${auditSeq}`
        : `pd_${crypto.createHash('sha256').update(`${res?.decision}:${res?.reason}`).digest('hex').slice(0, 16)}`;
      const decision = String(res?.decision || '');
      if (decision === 'forbid' || decision === 'deny') {
        return { decision: 'deny', reason: res?.reason || 'policy_forbid', policyDecisionId };
      }
      if (res?.allowed === true || decision === 'auto_allow' || decision === 'policy_allow') {
        if (item?.sensitivity === 'sensitive' && targetExternalPublic) {
          return { decision: 'redact', reason: 'policy_sensitive_external_redact', policyDecisionId };
        }
        return { decision: 'allow', reason: res?.reason || 'policy_allow', policyDecisionId };
      }
      if (decision === 'require_approval' || decision === 'human_approval') {
        return {
          decision: item?.sensitivity === 'restricted' ? 'deny' : 'summary_only',
          reason: `policy_require_approval:${res?.reason || 'no_grant'}`,
          policyDecisionId,
        };
      }
      return { decision: res?.allowed === false ? 'deny' : 'summary_only', reason: res?.reason || decision, policyDecisionId };
    } catch (err) {
      return { decision: 'deny', reason: `policy_gate_exception:${String((err as Error)?.message ?? err)}` };
    }
  };
}

/** 同步已配对互信公钥到 PolicyEngine 的 trustStore（Permit issuer 白名单校验实时生效）。 */
export function syncTrustedPeersToPolicy(rt: any, peers?: Array<{ nodeId: string; publicKeyPem: string; sasVerified: boolean }>): void {
  const trusted: Array<{ nodeId: string; publicKeyPem: string }> = ((peers ?? rt.remote?.getPeers?.() ?? []) as Array<{ nodeId: string; publicKeyPem: string; sasVerified: boolean }>).filter((p: any) => p.sasVerified && p.publicKeyPem);
  try {
    const store = (rt.policy as any)?.trustStore as Record<string, string> | undefined;
    if (store && typeof store === 'object') {
      for (const k of Object.keys(store)) delete store[k];
      for (const p of trusted) store[p.nodeId] = p.publicKeyPem;
    }
    const keys = (rt.policy as any)?.trustedIssuerKeys as string[] | undefined;
    if (Array.isArray(keys)) {
      keys.splice(0, keys.length, ...trusted.map((p: any) => p.publicKeyPem));
    }
  } catch (err) {
    try { rt.logger?.warn?.({ err: String((err as Error)?.message ?? err) }, 'syncTrustedPeersToPolicy failed'); } catch { /* ignore */ }
  }
}

function isInteractiveWorkflowTask(t: any): boolean {
  return t?.interactive === true || t?.meta?.interactive === true || t?.context?.interactive === true || t?.input?.interactive === true;
}

function cancelWorkflowTaskSafe(rt: any, taskId: string, reason: string): void {
  try {
    const r = rt.workflow?.cancel?.(taskId, { reason });
    if (r && typeof r.catch === 'function') r.catch(() => {});
  } catch { /* already terminal or not found */ }
}

function cancelTasksForRevocation(rt: any, info: any): void {
  try {
    if (!rt.workflow?.listTasks) return;
    const running = [
      ...rt.workflow.listTasks({ status: 'running' }),
      ...rt.workflow.listTasks({ status: 'queued' }),
    ] as any[];
    const scope = info?.scope && typeof info.scope === 'object' ? (info.scope as Record<string, any>) : {};
    const taskId = String(scope.taskId || info?.taskId || '');
    const permitIds: string[] = Array.isArray(info?.permitIds) ? info.permitIds.map(String) : [];
    const matched = new Set<string>();
    for (const t of running) {
      const tid = String(t.taskId || '');
      if (!tid) continue;
      if (taskId && tid === taskId) { matched.add(tid); continue; }
      const permitRef = String(t.permitTicketRef || t.permit_ticket_ref || t.context?.permitTicketRef || '');
      if (permitIds.length > 0 && (permitIds.includes(permitRef) || permitIds.some((p) => JSON.stringify(t.context?.permitTicket ?? '') === JSON.stringify(p) || t.context?.permitTicket === p))) {
        matched.add(tid);
      }
    }
    for (const tid of matched) cancelWorkflowTaskSafe(rt, tid, 'permission_revoked');
  } catch { /* ignore */ }
}

/**
 * Policy 撤销/急停 -> EventBus 广播 + 本地任务取消；远端经 EventBus ingest 的吊销 -> 本地吊销表更新（防循环重播）。
 * 返回卸载清理函数。
 */
export function wirePolicyEventsAndRemoteRevocation(rt: any): () => void {
  let ingestingRemoteRevocation = false;
  const seenRemoteEventIds = new Set<string>();
  const rememberEventId = (id: string) => {
    seenRemoteEventIds.add(id);
    if (seenRemoteEventIds.size > 4000) {
      const first = seenRemoteEventIds.values().next().value;
      if (first !== undefined) seenRemoteEventIds.delete(first);
    }
  };

  rt.policy.setEventHooks?.({
    onRevoked: (info: Record<string, unknown>) => {
      cancelTasksForRevocation(rt, info);
      if (ingestingRemoteRevocation) return; // 远端吊销已本地落库，不再向外广播同一事件
      try {
        rt.events?.publish?.({
          type: 'ai.pig.permission.revoked',
          source: rt.nodeId,
          ...(info?.scope ? { subject: String(typeof info.scope === 'string' ? info.scope : JSON.stringify(info.scope)).slice(0, 200) } : {}),
          data: { ...info, type: 'PermissionRevoked', originNodeId: rt.nodeId },
        });
      } catch (err) {
        try { rt.logger?.warn?.({ err: String((err as Error)?.message ?? err) }, 'permission revoked event publish failed'); } catch { /* ignore */ }
      }
    },
    onPanic: (info: { active: boolean }) => {
      if (info && info.active === false) return;
      try {
        const running = rt.workflow?.listTasks?.({ status: 'running' }) || [];
        for (const t of running) {
          if (!isInteractiveWorkflowTask(t)) cancelWorkflowTaskSafe(rt, String(t.taskId), 'policy_panic');
        }
      } catch { /* ignore */ }
    },
  });

  const handleRevocationEvent = (ev: any) => {
    try {
      const evId = String(ev?.id || '');
      if (evId && seenRemoteEventIds.has(evId)) return;
      const rawData = ev?.data ?? {};
      const origin = String(rawData.originNodeId || ev?.source || '');
      // 忽略本机刚发布的吊销事件（本地吊销与任务取消已在 policy.revoke 内同步执行）
      if (!origin || origin === rt.nodeId || String(ev?.source || '') === rt.nodeId) {
        if (evId) rememberEventId(evId);
        return;
      }
      if (evId) rememberEventId(evId);
      const body = rawData && rawData.type === 'PermissionRevoked' && rawData.data && typeof rawData.data === 'object'
        ? rawData.data
        : rawData;
      const input: Record<string, unknown> = {};
      if (Array.isArray(body.subjectFingerprints)) input.subjectFingerprints = body.subjectFingerprints;
      if (body.tokenFingerprint) input.tokenFingerprint = body.tokenFingerprint;
      if (Array.isArray(body.permitIds)) input.permitIds = body.permitIds;
      if (Array.isArray(body.grantIds)) input.grantIds = body.grantIds;
      if (body.scope !== undefined) input.scope = body.scope;
      ingestingRemoteRevocation = true;
      try {
        rt.policy.revoke(input);
      } finally {
        ingestingRemoteRevocation = false;
      }
    } catch (err) {
      try { rt.logger?.warn?.({ err: String((err as Error)?.message ?? err) }, 'remote revocation ingest failed'); } catch { /* ignore */ }
    }
  };

  const unsub1 = rt.events?.subscribe?.('ai.pig.permission.revoked', handleRevocationEvent, { consumerId: 'policy-revocation-sync-primary' });
  const unsub2 = rt.events?.subscribe?.('PermissionRevoked', handleRevocationEvent, { consumerId: 'policy-revocation-sync-cloudname' });
  return () => {
    try { unsub1?.(); } catch { /* ignore */ }
    try { unsub2?.(); } catch { /* ignore */ }
  };
}

/** Provider isTrustedPeer：仅已 SAS 互信对端的 endpoint host 或显式 ownedEndpoints 视为受信对端。 */
export function createProviderTrustedPeerChecker(rt: any) {
  return (baseUrl: string): boolean => {
    try {
      const u = new URL(baseUrl);
      const host = u.host.toLowerCase();
      const cfgOwned = Array.isArray(rt.config?.ownedEndpoints) ? rt.config.ownedEndpoints : [];
      if (cfgOwned.some((ep: unknown) => String(ep).toLowerCase().includes(host))) return true;
      const peers = rt.remote?.getPeers?.() || [];
      return peers.some((p: any) => p.sasVerified && Array.isArray(p.endpoints) && p.endpoints.some((ep: unknown) => {
        const s = String(ep || '');
        try { return new URL(s).host.toLowerCase() === host; } catch { return s.toLowerCase().includes(host); }
      }));
    } catch {
      return false;
    }
  };
}

/** Evolution shadowRun：独立子进程沙箱真实执行候选代码 fixtures，并在可取得基线代码时对照基线。 */
export function createEvolutionShadowRunner(rt: any) {
  return async (input: any, codeArg?: string): Promise<Record<string, unknown>> => {
    const code = String(input?.code ?? input?.newCode ?? codeArg ?? '');
    if (!code.trim()) return { ok: false, error: 'shadow_run_empty_code' };
    const fixture = input?.fixture && typeof input.fixture === 'object' && 'input' in input.fixture
      ? input.fixture
      : { opId: input?.fixture?.opId ?? 'run', input: input?.fixture?.input ?? {} };
    const defaultOpId = String(fixture.opId || fixture.operation || 'run');
    const timeoutMs = Math.min(10_000, Math.max(1_000, Number(rt.config?.evolutionShadowTimeoutMs ?? 8_000)));

    const candSuite = await runSubprocessSandboxSuite(code, [fixture], { defaultOpId, timeoutMs });
    if (!candSuite.allPassed || candSuite.results[0]?.ok !== true) {
      return {
        ok: false,
        error: candSuite.failures[0]?.error || 'candidate fixture failed in subprocess sandbox',
        mode: 'subprocess_sandbox',
        candidateSuite: candSuite,
      };
    }

    // 基线对照：在相同 fixture 下真实执行旧版本基线代码（若本地可取得），记录基线状态与输出。
    let baselineCode: string | undefined;
    try {
      const cid = String(input?.connectorId || '');
      const active = rt.evolution?.getKv?.(`activeVersion:${cid}`);
      if (active?.code && active.code !== code) baselineCode = String(active.code);
      else if (active && active.code === code) {
        const prev = rt.evolution?.getKv?.(`previousStableVersion:${cid}`);
        if (prev?.code) baselineCode = String(prev.code);
      }
    } catch { /* baseline optional */ }

    let baselineResult: Record<string, unknown> | undefined;
    if (baselineCode) {
      try {
        const baseSuite = await runSubprocessSandboxSuite(baselineCode, [fixture], { defaultOpId, timeoutMs });
        baselineResult = {
          ran: true,
          baselineFixtureOk: Boolean(baseSuite.allPassed && baseSuite.results[0]?.ok),
          output: baseSuite.results[0]?.output ?? null,
        };
      } catch (err) {
        baselineResult = { ran: true, baselineFixtureOk: false, error: String((err as Error)?.message ?? err) };
      }
    }

    return {
      ok: true,
      mode: 'subprocess_sandbox',
      runIndex: Number(input?.runIndex ?? 0),
      candidateOk: true,
      candidateOutput: candSuite.results[0]?.output ?? null,
      ...(baselineResult ? { baseline: baselineResult } : { baselineCompared: false }),
      pidSandbox: true,
    };
  };
}

/**
 * 将远端配对节点与持久化 mesh 自定义节点的可达能力/节点元数据灌入 Calc（供 scorePlacement 真实选址候选）。
 */
export async function syncRemoteNodesToCalc(rt: any): Promise<void> {
  const calc = rt.calc;
  if (!calc) return;
  const candidates: Array<{ nodeId: string; endpoint: string; isOwned?: boolean }> = [];
  for (const p of (rt.remote?.getPeers?.() || []) as any[]) {
    if (!p.sasVerified || !Array.isArray(p.endpoints)) continue;
    const endpoint = rt.remote.resolveEndpoint?.(p.nodeId) || p.endpoints[0];
    if (endpoint && /^https?:\/\//i.test(String(endpoint))) {
      candidates.push({ nodeId: p.nodeId, endpoint: String(endpoint).replace(/\/+$/, ''), isOwned: false });
    }
  }
  try {
    const meshFile = path.join(rt.dataDir, 'mesh-nodes.json');
    if (fs.existsSync(meshFile)) {
      const j = JSON.parse(fs.readFileSync(meshFile, 'utf8'));
      for (const cn of Array.isArray(j?.customNodes) ? j.customNodes : []) {
        if (cn?.transport === 'ssh' || cn?.alias) continue;
        const ep = String(cn.endpointUrl || (cn.host ? `http://${cn.host}:${cn.port}` : '') || '').replace(/\/+$/, '');
        if (ep && /^https?:\/\//i.test(ep) && cn.nodeId) {
          candidates.push({ nodeId: String(cn.nodeId), endpoint: ep, isOwned: Boolean(cn.isOwnedNode) });
        }
      }
    }
  } catch { /* mesh-nodes.json optional */ }

  for (const c of candidates) {
    if (c.nodeId === rt.nodeId) continue;
    try {
      const t0 = Date.now();
      const hRes = await fetch(`${c.endpoint}/health`, { signal: AbortSignal.timeout(2000) });
      const hJson: any = hRes.ok ? await hRes.json().catch(() => ({})) : null;
      const online = Boolean(hRes.ok && (hJson?.ok !== false));
      rt.remote.recordEndpointProbeResult?.(c.endpoint, online);
      if (!online) continue;
      const capRes = await fetch(`${c.endpoint}/v1/capabilities`, { signal: AbortSignal.timeout(2500) });
      const capJson: any = capRes.ok ? await capRes.json().catch(() => ({})) : {};
      const caps: any[] = Array.isArray(capJson?.capabilities) ? capJson.capabilities : (Array.isArray(capJson) ? capJson : []);
      const nodeId = String(hJson?.nodeId || c.nodeId);
      const descriptors = caps
        .filter((d: any) => d && typeof d.capabilityId === 'string')
        .map((d: any) => ({
          ...d,
          nodeId,
          networkDependency: d.networkDependency || 'online_optional',
          modelReady: d.modelReady ?? true,
          deliveryClass: d.deliveryClass || 'official_core',
        }));
      if (descriptors.length > 0 && typeof calc.registerNodeCapabilities === 'function') {
        calc.registerNodeCapabilities(nodeId, descriptors);
      }
      // T-05: mirror peer L2 endpoint and capabilities into local registry for direct h2s:// routing.
      // Prefer signed/encrypted L2 capabilities.list when L2 endpoint is advertised; fall back to HTTP list otherwise.
      const l2Ep = typeof hJson?.l2Endpoint === 'string' ? hJson.l2Endpoint : undefined;
      const identityMatches = !hJson?.nodeId || String(hJson.nodeId) === c.nodeId;
      if (l2Ep && identityMatches) {
        let capsList: Array<Record<string, any>> | null = null;
        try { capsList = typeof rt.fetchPeerCapabilitiesOverL2 === 'function' ? await rt.fetchPeerCapabilitiesOverL2(l2Ep, c.nodeId) : null; } catch { capsList = null; }
        const sourceCaps = (capsList && capsList.length > 0 ? capsList : descriptors).filter((d: any) => d && typeof d.capabilityId === 'string');
        if (typeof rt.registerPeerL2Endpoint === 'function') {
          rt.registerPeerL2Endpoint(c.nodeId, l2Ep, sourceCaps.map((d: any) => ({ ...d, nodeId: c.nodeId })));
        }
      }
      calc.setNodeMeta?.(nodeId, {
        isOwnedNode: c.isOwned !== false,
        labels: { source: 'runtime-mesh-sync', endpoint: c.endpoint },
        lastHeartbeatAt: new Date().toISOString(),
        latencyMs: Date.now() - t0,
        meshReachable: true,
      } as any);
    } catch (err) {
      try { rt.logger?.debug?.({ err: String((err as Error)?.message ?? err), endpoint: c.endpoint }, 'remote calc sync skipped'); } catch { /* ignore */ }
    }
  }
}
