/**
 * CoreInspector — Core 内部可视化数据服务（只读为主，测试动作显式由 params.action 触发）。
 * 所有 SQL 均核对过真实迁移表/列名，并逐查询 try/catch 降级，绝不因单表缺失导致整个接口抛错。
 */
import fs from 'node:fs';
import path from 'node:path';

export interface TopologyNode {
  id: string;
  name: string;
  group: 'infra' | 'resource' | 'intel' | 'data' | 'automation' | 'ux' | 'horizontal';
  deliveryClass: string;
  instantiated: boolean;
  activeCount: number;
  metricText?: string;
}

export interface TopologyEdge {
  from: string;
  to: string;
  label?: string;
  active?: boolean;
}

const TAILSCALE_CACHE = new WeakMap<object, { at: number; value: any }>();
const TAILSCALE_CACHE_TTL_MS = 60_000;

function safeJson<T>(value: T, fallback?: any): any {
  try {
    return JSON.parse(JSON.stringify(value, (_k, v) => {
      if (typeof v === 'bigint') return Number(v);
      if (typeof v === 'number' && !Number.isFinite(v)) return v === Infinity ? 'Infinity' : (v === -Infinity ? '-Infinity' : null);
      return v;
    }));
  } catch {
    return fallback !== undefined ? fallback : null;
  }
}

function parseJsonText(raw: unknown, fallback: any = null): any {
  if (typeof raw !== 'string' || !raw) return raw ?? fallback;
  try { return JSON.parse(raw); } catch { return fallback ?? raw; }
}

function preview(value: unknown, max = 200): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const s = typeof value === 'string' ? value : JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? Number(v) : v));
  if (!s) return undefined;
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function callRaw(runtime: any): any {
  return runtime?.db?.raw ?? null;
}

function rows(raw: any, sql: string, ...args: any[]): any[] {
  if (!raw) return [];
  try { return raw.prepare(sql).all(...args) as any[]; } catch { return []; }
}

function row(raw: any, sql: string, ...args: any[]): any | undefined {
  if (!raw) return undefined;
  try { return raw.prepare(sql).get(...args) as any; } catch { return undefined; }
}

function scalar(raw: any, sql: string, fallback = 0, ...args: any[]): number {
  const r = row(raw, sql, ...args);
  if (!r) return fallback;
  const first = Object.values(r)[0];
  const n = Number(first);
  return Number.isFinite(n) ? n : fallback;
}

function safeCall<T>(fn: () => T, fallback: T): T {
  try { return fn(); } catch { return fallback; }
}

async function safeAsync<T>(fn: () => Promise<T> | T, fallback: T): Promise<T> {
  try { return await fn(); } catch { return fallback; }
}

export function redactConfig(value: any, depth = 0): any {
  if (depth > 5 || value === null || value === undefined) return value ?? null;
  if (Array.isArray(value)) return value.map((v) => redactConfig(v, depth + 1));
  if (typeof value !== 'object') return value;
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(value)) {
    if (/apikey|secret|token|password|credential|privatekey|auth/i.test(k)) {
      Object.defineProperty(out, k, { value: '[redacted]', enumerable: true, writable: true, configurable: true });
    } else {
      Object.defineProperty(out, k, { value: redactConfig(v, depth + 1), enumerable: true, writable: true, configurable: true });
    }
  }
  return out;
}

function dirStats(rootDir: string | undefined): { files: number; bytes: number; dir?: string } {
  if (!rootDir) return { files: 0, bytes: 0 };
  let files = 0;
  let bytes = 0;
  const walk = (dir: string, depth: number) => {
    if (depth > 5 || files > 20000) return;
    let entries: fs.Dirent[] = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      if (files > 20000) break;
      const full = path.join(dir, ent.name);
      try {
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile()) {
          files += 1;
          bytes += fs.statSync(full).size;
        }
      } catch { /* concurrent deletion */ }
    }
  };
  walk(rootDir, 0);
  return { files, bytes, dir: rootDir };
}

const CORE_DEFS: Array<{
  id: string;
  name: string;
  group: TopologyNode['group'];
  runtimeKey?: string;
  deliveryClass?: string;
}> = [
  { id: 'setup', name: 'Setup Core', group: 'infra', runtimeKey: 'setup' },
  { id: 'remote', name: 'Remote Core', group: 'infra', runtimeKey: 'remote' },
  { id: 'provider', name: 'Provider Core', group: 'resource', runtimeKey: 'provider' },
  { id: 'calc', name: 'Calc Core', group: 'resource', runtimeKey: 'calc' },
  { id: 'energy', name: 'Energy Core', group: 'resource', runtimeKey: 'energy' },
  { id: 'agent', name: 'Agent Core', group: 'intel', runtimeKey: 'agent' },
  { id: 'analysis', name: 'Analysis Core', group: 'intel', runtimeKey: 'analysis' },
  { id: 'chat', name: 'Chat Core', group: 'ux', runtimeKey: 'chat' },
  { id: 'memory', name: 'Memory Core', group: 'data', runtimeKey: 'memory' },
  { id: 'evolution', name: 'Evolution Core', group: 'automation', runtimeKey: 'evolution' },
  { id: 'data', name: 'Data Core', group: 'data', runtimeKey: 'data' },
  { id: 'search', name: 'Search Core', group: 'data', runtimeKey: 'search' },
  { id: 'workflow', name: 'Workflow Core', group: 'automation', runtimeKey: 'workflow' },
  { id: 'routine', name: 'Routine Core', group: 'automation', runtimeKey: 'routine' },
  { id: 'life', name: 'Life（Routine 主动策略子模块）', group: 'automation', runtimeKey: 'routine' },
  { id: 'display', name: 'Display Core', group: 'ux', runtimeKey: 'display' },
  { id: 'pet', name: 'Pet Core', group: 'ux', runtimeKey: 'pet' },
  { id: 'camera', name: 'Camera Core', group: 'ux', runtimeKey: 'camera' },
  { id: 'context', name: 'Context Manager', group: 'horizontal', runtimeKey: 'context' },
  { id: 'policy', name: 'Policy Engine', group: 'horizontal', runtimeKey: 'policy' },
  { id: 'vault', name: 'Credential Vault', group: 'horizontal', runtimeKey: 'vault' },
  { id: 'events', name: 'Event System', group: 'horizontal', runtimeKey: 'events' },
  { id: 'connectorFramework', name: 'Connector Framework', group: 'horizontal', runtimeKey: 'connector' },
  { id: 'packageManager', name: 'Package Manager', group: 'horizontal', runtimeKey: 'packageManager' },
];

const TOPOLOGY_EDGES: Array<[string, string, string]> = [
  ['chat', 'provider', '多轮对话模型推理'],
  ['chat', 'memory', '对话长期记忆召回'],
  ['chat', 'data', '不可变消息批次归档'],
  ['display', 'routine', '通知投递前评估日程/免打扰与主动策略'],
  ['pet', 'chat', '语音输入转对话 handler'],
  ['pet', 'policy', '硬件运动 / 应用启动权限门控'],
  ['camera', 'data', '采集帧 ObjectRef 存取（CameraManager.dataCore.createObject）'],
  ['camera', 'policy', '摄像头快照保存权限检查（CameraManager 调 policy.authorize）'],
  ['agent', 'context', '组装任务上下文快照'],
  ['agent', 'workflow', '编排子任务 / DAG'],
  ['agent', 'memory', '经验记忆读取与提议'],
  ['agent', 'provider', 'Agent 推理路由'],
  ['agent', 'policy', '工具调用权限与执行票'],
  ['analysis', 'provider', '前置 LLM 任务拆解'],
  ['analysis', 'calc', 'TaskComputeProfile 计算画像供 Calc 选址消费'],
  ['routine', 'workflow', '日程到点触发工作流'],
  ['workflow', 'provider', 'LLM 步骤推理调用'],
  ['workflow', 'data', '步骤大输出 Blob 归档与检查点对象'],
  ['context', 'memory', 'Memory Core 槽位/召回源（NodeRuntime 注入闭包）'],
  ['context', 'data', 'Knowledge 检索源（NodeRuntime 注入闭包）'],
  ['context', 'workflow', '任务状态上下文源（NodeRuntime 注入闭包）'],
  ['memory', 'data', 'Memory 写入/更新登记 memories 命名空间 record_set 对象'],
  ['search', 'data', 'Knowledge 全文/向量检索'],
  ['search', 'memory', 'Memory 混合检索'],
  ['search', 'connectorFramework', 'Connector 搜索源联邦查询'],
  ['connectorFramework', 'policy', 'Connector 操作授权'],
  ['connectorFramework', 'vault', '凭据按引用代理注入'],
  ['provider', 'vault', '按 credentialRef 解密密钥'],
  ['data', 'policy', '命名空间与对象 ACL 策略（policy.checkAccess）'],
  ['calc', 'energy', '电力约束与预算代价账本'],
  ['evolution', 'connectorFramework', 'Connector 提案测试与热替换'],
  ['evolution', 'provider', '代码生成/修复模型调用'],
  ['evolution', 'policy', '权限差集与审批摘要'],
  ['evolution', 'memory', 'Skill 经验草稿写入 Memory 技能索引'],
];

function coreTagToNodeId(tag: string): string {
  const t = String(tag || '').toLowerCase();
  const map: Record<string, string> = {
    memory: 'memory',
    search: 'search',
    policy: 'policy',
    energy: 'energy',
    compute: 'calc',
    connector: 'connectorFramework',
    llm: 'provider',
    workflow: 'workflow',
    routine: 'routine',
    agent: 'agent',
    chat: 'chat',
    display: 'display',
    data: 'data',
    provider: 'provider',
    context: 'context',
  };
  return map[t] || t;
}

export class CoreInspector {
  readonly runtime: any;
  private readonly dataDir: string;

  constructor(opts: { runtime: any }) {
    this.runtime = opts.runtime;
    this.dataDir = path.resolve(opts.runtime?.dataDir || opts.runtime?.config?.dataDir || process.cwd());
  }

  getTopology(): {
    nodes: TopologyNode[];
    edges: TopologyEdge[];
    activeCalls: Array<{ capabilityId: string; coreTag: string; elapsedMs: number }>;
  } {
    const rt = this.runtime;
    const activity = safeCall(() => rt?.gateway?.getActivity?.() || { active: [] }, { active: [] } as any);
    const activeRaw: any[] = Array.isArray(activity?.active) ? activity.active : [];
    const activeCalls = activeRaw.map((a) => ({
      capabilityId: String(a?.capabilityId || ''),
      coreTag: String(a?.coreTag || ''),
      elapsedMs: Number(a?.elapsedMs || Math.max(0, Date.now() - Number(a?.startedAt || Date.now()))),
    }));

    const counts = new Map<string, number>();
    for (const a of activeCalls) {
      const target = coreTagToNodeId(a.coreTag);
      counts.set(target, (counts.get(target) || 0) + 1);
      // 横向服务映射：同时累加 policy / memory 等直接 coreTag 命中的节点。
      if (!CORE_DEFS.some((d) => d.id === target) && target !== 'other') {
        // 未命中预定义节点时保持安静降级。
      }
    }
    const activeNodeIds = new Set(counts.keys());

    const metricCache: Record<string, () => string | undefined> = {
      memory: () => `${scalar(this.dbOf(rt?.memory), 'SELECT COUNT(*) FROM memory_items')} 条记忆`,
      workflow: () => `${scalar(callRaw(rt), 'SELECT COUNT(*) FROM wf_tasks')} 个任务`,
      data: () => `${scalar(this.dbOf(rt?.data), 'SELECT COUNT(*) FROM object_meta')} 个对象`,
      chat: () => `${Array.isArray(rt?.chat?.listThreads?.(1000)) ? rt.chat.listThreads(1000).length : 0} 个会话`,
      agent: () => `${Array.isArray(rt?.agent?.listRoles?.()) ? rt.agent.listRoles().length : 0} 个角色`,
      provider: () => `${Array.isArray(rt?.provider?.listProviders?.()) ? rt.provider.listProviders().length : 0} 个 Provider`,
      evolution: () => `${scalar(callRaw(rt), 'SELECT COUNT(*) FROM evo_proposals')} 条提案`,
      routine: () => `${Array.isArray(rt?.routine?.listRules?.()) ? rt.routine.listRules().length : 0} 条规则`,
      life: () => `${scalar(callRaw(rt), 'SELECT COUNT(*) FROM proactive_log WHERE created_at >= ?', 0, Date.now() - 3600_000)} 条/小时主动记录`,
      display: () => `${scalar(callRaw(rt), 'SELECT COUNT(*) FROM display_notifications WHERE read = 0')} 未读通知`,
      remote: () => `${Array.isArray(rt?.remote?.getPeers?.()) ? rt.remote.getPeers().length : 0} 个对端`,
      energy: () => `模式 ${safeCall(() => String(rt?.energy?.getMode?.()), '-')}`,
      calc: () => `${scalar(callRaw(rt), 'SELECT COUNT(*) FROM node_capabilities')} 节点能力`,
      policy: () => `${scalar(callRaw(rt), 'SELECT COUNT(*) FROM grants WHERE revoked = 0')} 有效授权`,
      vault: () => `${Array.isArray(rt?.vault?.listRefs?.()) ? rt.vault.listRefs().length : 0} 个凭据引用`,
      context: () => {
        const sit = safeCall(() => rt?.context?.querySituation?.({ includeStale: true }) || [], [] as any[]);
        const snaps = rt?.context?.snapshots instanceof Map
          ? rt.context.snapshots.size
          : (Array.isArray(rt?.context?.snapshots) ? rt.context.snapshots.length : 0);
        return `${Array.isArray(sit) ? sit.length : 0} 条实时情境 / ${snaps} 个上下文快照`;
      },
    };

    const nodes: TopologyNode[] = CORE_DEFS.map((d) => {
      const instantiated = Boolean(rt?.[d.runtimeKey || d.id]);
      let metricText: string | undefined;
      try { metricText = metricCache[d.id]?.(); } catch { metricText = undefined; }
      return {
        id: d.id,
        name: d.name,
        group: d.group,
        deliveryClass: d.deliveryClass || 'official_core',
        instantiated,
        activeCount: counts.get(d.id) || 0,
        ...(metricText ? { metricText } : {}),
      };
    });

    const nodeIds = new Set(nodes.map((n) => n.id));
    const edges: TopologyEdge[] = TOPOLOGY_EDGES
      .filter(([from, to]) => nodeIds.has(from) && nodeIds.has(to))
      .map(([from, to, label]) => ({
        from,
        to,
        label,
        // 仅两端同时有真实活跃调用时才点亮，避免任一端点活跃即整边 OR 常亮
        active: activeNodeIds.has(from) && activeNodeIds.has(to),
      }));

    return { nodes, edges, activeCalls: safeJson(activeCalls, []) };
  }

  private dbOf(coreObj: any): any {
    return coreObj?.db?.raw ?? null;
  }

  async inspectCore(coreId: string, params: Record<string, unknown> = {}): Promise<Record<string, unknown>> {
    const p = params || {};
    const action = typeof p.action === 'string' ? p.action : undefined;
    const body: Record<string, unknown> = { coreId, action: action || null };
    try {
      const part = await this.dispatch(coreId, action, p);
      Object.assign(body, safeJson(part, {}));
    } catch (err: any) {
      body.error = String(err?.message || err || 'inspect failed');
    }
    if (action && !('actionResult' in body)) {
      body.actionResult = { ok: false, error: `Core ${coreId} 不支持或未执行 action '${action}'` };
    }
    return body;
  }

  private async dispatch(coreId: string, action: string | undefined, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const rt = this.runtime;
    const raw = callRaw(rt);

    switch (coreId) {
      case 'workflow': return this.inspectWorkflow(action, p, raw);
      case 'memory': return this.inspectMemory(action, p);
      case 'agent': return this.inspectAgent(raw);
      case 'data': return this.inspectData(p);
      case 'evolution': return this.inspectEvolution(action, raw);
      case 'provider': return this.inspectProvider(action, p);
      case 'calc': return this.inspectCalc(action, p, raw);
      case 'energy': return this.inspectEnergy(action, p, raw);
      case 'chat': return this.inspectChat(action, p);
      case 'analysis': return this.inspectAnalysis(action, p);
      case 'search': return this.inspectSearch(action, p);
      case 'routine': return this.inspectRoutine(action, p, raw);
      case 'life': return this.inspectLife(action, p, raw);
      case 'remote': return this.inspectRemote(p);
      case 'setup': return this.inspectSetup();
      case 'display': return this.inspectDisplay(action, p, raw);
      case 'pet': return this.inspectPet();
      case 'camera': return this.inspectCamera(action);
      case 'policy': return this.inspectPolicy(action, raw);
      case 'context': return this.inspectContext();
      case 'vault': return this.inspectVault();
      case 'connectorFramework': return this.inspectConnectorFramework();
      case 'packageManager': {
        const installed = safeCall(() => rt?.packageManager?.listInstalled?.() || [], []);
        return { installed, count: Array.isArray(installed) ? installed.length : 0, unitsDir: rt?.packageManager?.unitsDir };
      }
      case 'events': {
        const tables = rows(raw, "SELECT name FROM sqlite_master WHERE type='table' AND (name LIKE '%event%' OR name LIKE '%outbox%' OR name LIKE '%inbox%')")
          .map((r) => String(r.name)).filter((n) => /^[A-Za-z0-9_]+$/.test(n));
        return {
          tables: tables.map((t) => ({ table: t, rows: scalar(raw, `SELECT COUNT(*) AS c FROM "${t}"`) })),
          autoFlushEnabled: safeCall(() => rt?.events?.autoFlush !== false, true),
        };
      }
      default:
        return { instantiated: Boolean(rt?.[coreId]), supported: false, note: `未识别的 coreId '${coreId}'` };
    }
  }

  private inspectWorkflow(action: string | undefined, p: Record<string, unknown>, raw: any): Record<string, unknown> {
    const wf = this.runtime?.workflow;
    const recentRows = rows(raw, 'SELECT task_id, goal, status, phase, fencing_token, lease_holder, lease_expires_at, created_at, updated_at FROM wf_tasks ORDER BY created_at DESC, rowid DESC LIMIT 20');
    const recentTasks = recentRows.length > 0
      ? recentRows.map((r) => ({
          taskId: r.task_id, goal: r.goal, status: r.status, phase: r.phase,
          fencingToken: Number(r.fencing_token ?? 0), leaseHolder: r.lease_holder,
          leaseExpiresAt: r.lease_expires_at === null ? undefined : Number(r.lease_expires_at),
          createdAt: r.created_at, updatedAt: r.updated_at,
        }))
      : safeCall(() => (wf?.listTasks?.() || []).slice().reverse().slice(0, 20).map((t: any) => ({
          taskId: t.taskId, goal: t.goal, status: t.status, phase: t.phase, fencingToken: t.fencingToken,
          leaseHolder: t.leaseHolder, leaseExpiresAt: t.leaseExpiresAt, createdAt: t.createdAt, updatedAt: t.updatedAt,
        })), []);

    const fallbackLatest = recentTasks[0]?.taskId;
    const taskId = p.taskId ? String(p.taskId) : (fallbackLatest ? String(fallbackLatest) : undefined);
    let task: Record<string, any> | undefined;
    if (taskId && typeof wf?.getTask === 'function') {
      task = safeCall(() => wf.getTask(taskId), undefined);
    }

    const stepRows = taskId
      ? rows(raw, 'SELECT step_index, step_id, title, kind, capability_id, status, output_json, output_ref, error_json, attempt_count, side_effect_class FROM wf_steps WHERE task_id = ? ORDER BY step_index ASC', taskId)
      : [];
    const srcSteps: any[] = stepRows.length > 0 ? stepRows.map((r) => ({
      stepIndex: Number(r.step_index), stepId: r.step_id, title: r.title, kind: r.kind, capabilityId: r.capability_id,
      status: r.status, output: parseJsonText(r.output_json, undefined), outputRef: r.output_ref,
      error: parseJsonText(r.error_json, undefined), attemptCount: Number(r.attempt_count ?? 0),
      sideEffectClass: r.side_effect_class,
    })) : (Array.isArray(task?.steps) ? task.steps : []);

    const nodes = srcSteps.map((s: any, idx: number) => ({
      id: String(s.stepId ?? s.step_id ?? `step_${idx}`),
      stepIndex: s.stepIndex ?? idx,
      title: s.title ?? s.stepId ?? `步骤 ${idx + 1}`,
      kind: s.kind ?? 'capability',
      capabilityId: s.capabilityId,
      status: s.status ?? 'queued',
      attemptCount: Number(s.attemptCount ?? 0),
      sideEffectClass: s.sideEffectClass ?? 'readonly',
      outputPreview: preview(s.output ?? s.outputRef, 200),
      error: preview(s.error, 200) ?? (typeof s.error === 'string' ? s.error : undefined),
    }));

    const dagSteps: any[] = Array.isArray(task?.dag) ? task.dag : [];
    const edges: Array<{ from: string; to: string }> = [];
    if (dagSteps.length > 0 && dagSteps[0]?.dependsOn !== undefined) {
      dagSteps.forEach((d: any, i: number) => {
        const toId = nodes[i]?.id ?? String(d.stepId ?? i);
        for (const dep of Array.isArray(d.dependsOn) ? d.dependsOn : []) {
          const fromId = typeof dep === 'number' ? (nodes[dep]?.id ?? String(dep)) : String(dep);
          if (!edges.some((e) => e.from === fromId && e.to === toId)) edges.push({ from: fromId, to: toId });
        }
      });
    } else {
      for (let i = 1; i < nodes.length; i++) edges.push({ from: nodes[i - 1]!.id, to: nodes[i]!.id });
    }

    const leases = rows(raw, 'SELECT task_id, holder_node_id, lease_epoch, fencing_token, expires_at, updated_at FROM wf_leases ORDER BY updated_at DESC LIMIT 20')
      .map((r) => ({
        taskId: r.task_id, holderNodeId: r.holder_node_id, leaseEpoch: Number(r.lease_epoch),
        fencingToken: Number(r.fencing_token), expiresAt: Number(r.expires_at), updatedAt: Number(r.updated_at),
        expired: Number(r.expires_at) < Date.now(),
      }));
    const totalStreamChunks = scalar(raw, 'SELECT COUNT(*) FROM wf_stream_chunks');
    const taskStreamChunks = taskId ? scalar(raw, 'SELECT COUNT(*) FROM wf_stream_chunks WHERE stream_id LIKE ?', 0, `${taskId}:%`) : 0;

    const out: Record<string, unknown> = {
      tasks: recentTasks,
      recentTasks,
      selectedTaskId: taskId || null,
      selectedTask: task ? { taskId: task.taskId, goal: task.goal, status: task.status, phase: task.phase, fencingToken: task.fencingToken, createdAt: task.createdAt, updatedAt: task.updatedAt } : null,
      dag: { nodes, edges },
      leases,
      currentLease: task ? { holder: task.leaseHolder, epoch: task.leaseEpoch, expiresAt: task.leaseExpiresAt } : null,
      streamingChunks: taskStreamChunks,
      streamingChunksTotal: totalStreamChunks,
      config: {
        defaultLeaseTtlMs: wf?.defaultLeaseTtlMs ?? 90000,
        defaultStepTimeoutMs: wf?.defaultStepTimeoutMs ?? 0,
        maxStepAttempts: wf?.defaultMaxStepAttempts ?? 2,
      },
    };
    if (action === 'list_tasks') {
      out.actionResult = { ok: true, count: recentTasks.length, tasks: recentTasks };
    }
    return out;
  }

  private async inspectMemory(action: string | undefined, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const mem = this.runtime?.memory;
    const raw = this.dbOf(mem) || this.runtime?.memoryDb?.raw;
    const total = scalar(raw, 'SELECT COUNT(*) FROM memory_items');
    const activeTotal = scalar(raw, "SELECT COUNT(*) FROM memory_items WHERE status = 'active'");
    const provisionalCount = scalar(raw, "SELECT COUNT(*) FROM memory_items WHERE maturity = 'provisional'");
    const activeProvisional = scalar(raw, "SELECT COUNT(*) FROM memory_items WHERE maturity = 'provisional' AND status = 'active'");

    const groupDist = (col: string) => {
      const allowed = new Set(['kind', 'maturity', 'status', 'source_kind']);
      if (!allowed.has(col)) return [];
      return rows(raw, `SELECT ${col} AS value, COUNT(*) AS count FROM memory_items GROUP BY ${col} ORDER BY count DESC`).map((r) => ({ value: r.value, count: Number(r.count) }));
    };

    const recent = rows(raw, 'SELECT memory_id, body, kind, maturity, status, source_kind, confidence, recorded_at, rev, conflict_group_id FROM memory_items ORDER BY recorded_at DESC, rowid DESC LIMIT 30')
      .map((r) => ({
        id: r.memory_id,
        memoryId: r.memory_id,
        body: String(r.body ?? '').slice(0, 120),
        kind: r.kind,
        maturity: r.maturity,
        status: r.status,
        sourceKind: r.source_kind,
        confidence: Number(r.confidence ?? 0),
        createdAt: r.recorded_at,
        recordedAt: r.recorded_at,
        rev: Number(r.rev ?? 1),
        conflictGroupId: r.conflict_group_id ?? null,
      }));

    const conflictGroups = rows(raw, "SELECT conflict_group_id AS groupId, COUNT(*) AS count FROM memory_items WHERE conflict_group_id IS NOT NULL AND conflict_group_id != '' GROUP BY conflict_group_id HAVING COUNT(*) > 1 ORDER BY count DESC LIMIT 20")
      .map((g) => ({
        groupId: g.groupId,
        count: Number(g.count),
        items: rows(raw, 'SELECT memory_id, body, maturity, status, source_kind, confidence FROM memory_items WHERE conflict_group_id = ? LIMIT 10', g.groupId)
          .map((it) => ({ memoryId: it.memory_id, body: String(it.body ?? '').slice(0, 100), maturity: it.maturity, status: it.status, sourceKind: it.source_kind, confidence: Number(it.confidence ?? 0) })),
      }));

    const suppressionRules = rows(raw, 'SELECT rule_id, subject_type, subject_id, pattern_key, expires_at FROM suppression_rules ORDER BY rowid DESC LIMIT 50')
      .map((r) => ({ ruleId: r.rule_id, subjectType: r.subject_type, subjectId: r.subject_id, patternKey: r.pattern_key, expiresAt: r.expires_at }));
    const memoryOpsCount = scalar(raw, 'SELECT COUNT(*) FROM memory_ops');
    const memoryOpsRecent = rows(raw, 'SELECT op_id, op_type, memory_id, created_at FROM memory_ops ORDER BY seq DESC LIMIT 20')
      .map((r) => ({ opId: r.op_id, opType: r.op_type, memoryId: r.memory_id, createdAt: r.created_at }));

    const out: Record<string, unknown> = {
      stats: { total, activeTotal, provisionalCount, activeProvisional },
      distributions: { kind: groupDist('kind'), maturity: groupDist('maturity'), status: groupDist('status'), sourceKind: groupDist('source_kind') },
      recent,
      conflictGroups,
      conflictGroupCount: conflictGroups.length,
      suppressionRules,
      provisionalRatio: total > 0 ? Number((provisionalCount / total).toFixed(4)) : 0,
      activeProvisionalRatio: activeTotal > 0 ? Number((activeProvisional / activeTotal).toFixed(4)) : 0,
      memoryOpsCount,
      memoryOpsRecentCount: memoryOpsRecent.length,
      memoryOpsRecent,
      guardrails: {
        provisionalDiscount: Number(mem?.provisionalDiscount ?? 0.75),
        preferenceHalfLifeDays: Number(mem?.preferenceHalfLifeDays ?? 21),
        experienceHalfLifeDays: Number(mem?.experienceHalfLifeDays ?? 90),
        defaultQueryLimit: Number(mem?.defaultQueryLimit ?? 20),
        dormantThreshold: 0.2,
        labelRule: 'provisional 记忆渲染为 [未确认假设]，contested 为 [冲突待裁决]，不会作为确定事实静默注入',
        sensitiveBlock: 'provisional 禁止写入 restricted/secrets/vault/credentials 敏感命名空间；黑名单模式直接拒绝并计数',
      },
    };

    if (action === 'test_query') {
      const text = String(p.text ?? '');
      const limit = Number.isFinite(Number(p.limit)) ? Math.max(1, Math.min(50, Number(p.limit))) : 8;
      try {
        const hits: any[] = await mem.query({ text, limit });
        out.actionResult = {
          ok: true,
          count: hits.length,
          results: hits.map((m) => ({
            memoryId: m.memoryId,
            body: String(m.body ?? '').slice(0, 200),
            kind: m.kind,
            maturity: m.maturity,
            sourceKind: m.sourceKind,
            score: m.score,
            label: m.unconfirmedLabel || m.labelText || m.body,
            scoreBreakdown: m.scoreBreakdown,
          })),
        };
      } catch (err: any) {
        out.actionResult = { ok: false, error: String(err?.message || err), results: [] };
      }
    }
    return out;
  }

  private inspectAgent(raw: any): Record<string, unknown> {
    const agent = this.runtime?.agent;
    const roles = safeCall(() => agent?.listRoles?.() || [], []);
    const sessionStatusCounts = rows(raw, 'SELECT status, COUNT(*) AS count FROM agent_sessions GROUP BY status ORDER BY count DESC')
      .map((r) => ({ status: r.status, count: Number(r.count) }));
    const sessions = rows(raw, 'SELECT session_id, goal, agent_id, role_id, status, max_turns, tool_calls, delegation_depth, created_at, updated_at FROM agent_sessions ORDER BY created_at DESC, rowid DESC LIMIT 20')
      .map((r) => ({
        sessionId: r.session_id, goal: String(r.goal ?? '').slice(0, 160), agentId: r.agent_id, roleId: r.role_id,
        status: r.status, maxTurns: Number(r.max_turns ?? 0), toolCalls: Number(r.tool_calls ?? 0),
        delegationDepth: Number(r.delegation_depth ?? 0), createdAt: r.created_at, updatedAt: r.updated_at,
      }));

    const flatDelegations = rows(raw, 'SELECT id, parent_session, child_session, role_id, goal, depth, status, result_json, created_at, finished_at FROM agent_delegations ORDER BY created_at DESC, rowid DESC LIMIT 60')
      .map((r) => ({
        id: r.id, parentSessionId: r.parent_session, childSessionId: r.child_session, roleId: r.role_id,
        goal: String(r.goal ?? '').slice(0, 160), depth: Number(r.depth ?? 0), status: r.status,
        resultPreview: preview(parseJsonText(r.result_json, r.result_json), 160), createdAt: r.created_at, finishedAt: r.finished_at,
      }));

    // 按父子会话引用组装树形 children（防环保护）。
    const nodesByKey = new Map<string, any>();
    const childrenMap = new Map<string, any[]>();
    for (const d of flatDelegations) {
      const node = { ...d, children: [] as any[] };
      nodesByKey.set(d.id, node);
      const pkey = d.parentSessionId ? String(d.parentSessionId) : '';
      if (!childrenMap.has(pkey)) childrenMap.set(pkey, []);
      childrenMap.get(pkey)!.push(node);
    }
    const attached = new Set<string>();
    for (const node of nodesByKey.values()) {
      if (node.childSessionId) {
        const kids = childrenMap.get(String(node.childSessionId)) || [];
        for (const k of kids) {
          if (k.id !== node.id && !attached.has(k.id)) {
            node.children.push(k);
            attached.add(k.id);
          }
        }
      }
    }
    const delegationTree = Array.from(nodesByKey.values()).filter((n) => !attached.has(n.id));
    return {
      roles,
      roleNotes: roles.map((r: any) => ({
        roleId: r.roleId ?? r.role_id,
        name: r.name,
        tools: r.tools || [],
        maxTurns: r.maxTurns ?? null,
        description: preview(r.description || r.systemPrompt || r.system_prompt, 180),
      })),
      sessions,
      sessionStatusCounts,
      delegations: flatDelegations,
      delegationTree,
      config: {
        maxDepth: Number(agent?.maxDepth ?? 2),
        maxChildTurns: Number(agent?.maxChildTurns ?? 6),
        maxChildTokens: Number(agent?.maxChildTokens ?? 32000),
      },
    };
  }

  private inspectData(p: Record<string, unknown>): Record<string, unknown> {
    const data = this.runtime?.data;
    const raw = this.dbOf(data) || this.runtime?.db?.raw;
    const nsRows = rows(raw, 'SELECT ns, authoritative_node_id, epoch, manifest_commit_seq, root_hash FROM namespaces ORDER BY ns ASC');
    const countsByNs = new Map<string, { total: number; active: number }>();
    for (const r of rows(raw, 'SELECT namespace, meta_json FROM object_meta')) {
      const cur = countsByNs.get(r.namespace) || { total: 0, active: 0 };
      cur.total += 1;
      const m = parseJsonText(r.meta_json, {});
      if (!m?.lifecycle || m.lifecycle === 'active') cur.active += 1;
      countsByNs.set(r.namespace, cur);
    }
    const namespaces = nsRows.map((n) => ({
      namespace: n.ns,
      authoritativeNodeId: n.authoritative_node_id,
      epoch: Number(n.epoch ?? 1),
      manifestCommitSeq: Number(n.manifest_commit_seq ?? 0),
      rootHash: n.root_hash,
      objectCount: countsByNs.get(n.ns)?.total ?? 0,
      activeObjectCount: countsByNs.get(n.ns)?.active ?? 0,
    }));

    const recentObjects = rows(raw, 'SELECT namespace, object_id, logical_path, meta_json FROM object_meta ORDER BY rowid DESC LIMIT 20')
      .map((r) => {
        const m = parseJsonText(r.meta_json, {});
        return {
          id: m.objectId || r.object_id,
          objectId: m.objectId || r.object_id,
          namespace: m.namespace || r.namespace,
          kind: m.kind,
          title: m.title || m.logicalPath || r.logical_path,
          logicalPath: r.logical_path,
          versionId: m.headVersionId,
          head: m.headVersionId,
          createdAt: m.createdAt ?? null,
          updatedAt: m.updatedAt ?? null,
          lifecycle: m.lifecycle,
        };
      });

    const selectedNs = p.namespace ? String(p.namespace) : (namespaces[0]?.namespace ? String(namespaces[0].namespace) : undefined);
    let manifestRoot: any = null;
    if (selectedNs && typeof data?.getManifestRoot === 'function') {
      manifestRoot = safeCall(() => data.getManifestRoot(selectedNs), null);
    }
    const nsSelected = namespaces.find((n) => n.namespace === selectedNs);
    const manifest = selectedNs ? {
      namespace: selectedNs,
      authoritativeNodeId: nsSelected?.authoritativeNodeId ?? data?.nodeId,
      epoch: nsSelected?.epoch ?? manifestRoot?.epoch ?? 1,
      commitSeq: nsSelected?.manifestCommitSeq ?? manifestRoot?.manifestCommitSeq ?? manifestRoot?.seq ?? 0,
      rootHash: manifestRoot?.rootHash || nsSelected?.rootHash || '',
      bucketCount: Array.isArray(manifestRoot?.bucketHashes) ? manifestRoot.bucketHashes.length : (Array.isArray(manifestRoot?.buckets) ? manifestRoot.buckets.length : 0),
      verified: manifestRoot && typeof data?.verifyManifest === 'function' ? safeCall(() => Boolean(data.verifyManifest(manifestRoot)), null) : null,
      hasRoot: Boolean(manifestRoot),
    } : { namespace: null, rootHash: '', epoch: 0, hasRoot: false };

    const blobDir = data?.blobsDir || path.join(this.dataDir, 'data-core', 'blobs');
    const cas = dirStats(blobDir);
    const blobTableCount = scalar(raw, 'SELECT COUNT(*) FROM object_blobs');
    const conflictCount = scalar(raw, "SELECT COUNT(*) FROM object_aux WHERE merge_conflicts_json IS NOT NULL AND merge_conflicts_json NOT IN ('', '[]')");

    return {
      namespaces,
      namespaceCount: namespaces.length,
      recentObjects,
      manifest,
      authority: namespaces.map((n) => ({ namespace: n.namespace, authoritativeNodeId: n.authoritativeNodeId, epoch: n.epoch, rootHash: n.rootHash, manifestCommitSeq: n.manifestCommitSeq })),
      blobCas: { ...cas, tableBlobCount: blobTableCount, tableBytes: scalar(raw, 'SELECT COALESCE(SUM(size_bytes),0) FROM object_blobs') },
      conflictObjectCount: conflictCount,
      indexStatus: safeCall(() => data?.getIndexStatus?.() ?? null, null),
    };
  }

  private inspectEvolution(action: string | undefined, raw: any): Record<string, unknown> {
    const evo = this.runtime?.evolution;
    const connector = this.runtime?.connector;
    const statusCounts = rows(raw, 'SELECT status, COUNT(*) AS count FROM evo_proposals GROUP BY status ORDER BY count DESC')
      .map((r) => ({ status: r.status, count: Number(r.count) }));
    const pipeline: Record<string, number> = {};
    for (const s of statusCounts) pipeline[String(s.status)] = Number(s.count);

    const proposals = rows(raw, 'SELECT proposal_id, connector_id, kind, status, version, permissions_digest, manifest_json, test_report_json, created_at, updated_at FROM evo_proposals ORDER BY created_at DESC, rowid DESC LIMIT 30')
      .map((r) => {
        const manifest = parseJsonText(r.manifest_json, {});
        return {
          proposalId: r.proposal_id,
          connectorId: r.connector_id,
          kind: r.kind,
          status: r.status,
          version: r.version,
          permissionsDigest: r.permissions_digest,
          permissions: manifest?.permissions ?? manifest?.requiredPermissions ?? [],
          createdAt: r.created_at,
          updatedAt: r.updated_at,
        };
      });

    const installedPlugins = safeCall(() => (connector?.listConnectors?.() || []).map((spec: any) => ({
      connectorId: spec.connectorId,
      version: spec.version ?? spec.manifest?.version ?? null,
      name: spec.name,
      sandboxTier: spec.sandboxTier,
      opCount: Array.isArray(spec.operations) ? spec.operations.length : 0,
      autoUpdateHold: Boolean(spec.autoUpdateHold ?? safeCall(() => evo?.getAutoUpdateHold?.(spec.connectorId), false)),
    })), []);

    const metrics = rows(raw, 'SELECT connector_id, op_id, total, failures, consecutive_crashes, baseline_error_rate, last_error_code, updated_at FROM evo_metrics ORDER BY updated_at DESC LIMIT 30')
      .map((r) => ({
        connectorId: r.connector_id, opId: r.op_id, total: Number(r.total), failures: Number(r.failures),
        consecutiveCrashes: Number(r.consecutive_crashes), baselineErrorRate: Number(r.baseline_error_rate),
        lastErrorCode: r.last_error_code, updatedAt: r.updated_at,
      }));

    const out: Record<string, unknown> = {
      pipeline,
      statusCounts,
      proposals,
      installedPlugins,
      autoUpdateHoldGlobal: safeCall(() => Boolean(evo?.getAutoUpdateHold?.()), false),
      metrics,
      config: {
        autoHotSwap: Boolean(evo?.autoHotSwap),
        failureRateThreshold: Number(evo?.failureRateThreshold ?? 0.3),
        errorRateRollbackThreshold: Number(evo?.errorRateRollbackThreshold ?? 0.2),
        versionRetention: Number(evo?.versionRetention ?? 20),
      },
    };
    if (action === 'list_plugins') out.actionResult = { ok: true, count: installedPlugins.length, plugins: installedPlugins };
    return out;
  }

  private async inspectProvider(action: string | undefined, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const provider = this.runtime?.provider;
    const list: any[] = safeCall(() => provider?.listProviders?.() || [], []);
    const circuits: Map<string, any> | undefined = provider?.circuits instanceof Map ? provider.circuits : undefined;
    const health: Map<string, any> | undefined = provider?.health instanceof Map ? provider.health : undefined;
    const now = Date.now();

    const providers = list.map((cfg) => {
      const pid = String(cfg.providerId || '');
      const c = circuits?.get(pid);
      const h = health?.get(pid);
      return {
        providerId: pid,
        type: cfg.type,
        baseUrl: cfg.baseUrl,
        enabled: cfg.enabled !== false,
        deployment: cfg.deployment ?? null,
        isOwnedEndpoint: Boolean(cfg.isOwnedEndpoint),
        defaultModel: cfg.defaultModel ?? null,
        timeoutMs: cfg.timeoutMs,
        hasCredential: Boolean(cfg.hasCredential),
        modelCount: Array.isArray(cfg.models) ? cfg.models.length : 0,
        circuitOpen: Boolean(c && Number(c.until) > now),
        circuitUntil: c ? Number(c.until) : null,
        circuitReason: c?.reason ?? null,
        health: h ? { ok: Boolean(h.ok), reason: h.reason ?? null, authWarning: Boolean(h.authWarning) } : { ok: true },
      };
    });

    const models: any[] = [];
    for (const cfg of list) {
      if (!Array.isArray(cfg.models)) continue;
      for (const m of cfg.models) {
        models.push({
          providerId: cfg.providerId,
          modelId: m.id,
          contextWindowTokens: m.contextWindowTokens,
          deployment: cfg.deployment ?? null,
          enabled: cfg.enabled !== false,
          isDefault: cfg.defaultModel === m.id,
        });
      }
    }

    const out: Record<string, unknown> = {
      providers,
      providerCount: providers.length,
      models,
      modelCount: models.length,
      openCircuits: providers.filter((x) => x.circuitOpen).map((x) => x.providerId),
      config: {
        defaultTimeoutMs: Number(provider?.defaultTimeoutMs ?? 60000),
        circuitCooldownMs: Number(provider?.circuitCooldownMs ?? 10000),
        preferOwnedDefault: provider?.preferOwnedDefault !== false,
      },
    };
    if (action === 'probe') {
      const providerId = String(p.providerId ?? '');
      try {
        const res = await provider.probeProvider(providerId, p.timeoutMs !== undefined ? Number(p.timeoutMs) : undefined);
        out.actionResult = safeJson({ ok: Boolean(res?.ok ?? true), ...res }, { ok: false });
      } catch (err: any) {
        out.actionResult = { ok: false, providerId, error: String(err?.message || err) };
      }
    }
    return out;
  }

  private async inspectCalc(action: string | undefined, p: Record<string, unknown>, raw: any): Promise<Record<string, unknown>> {
    const calc = this.runtime?.calc;
    const capRows = rows(raw, 'SELECT node_id, COUNT(*) AS count FROM node_capabilities GROUP BY node_id ORDER BY node_id ASC');
    const metaRows = rows(raw, 'SELECT node_id, meta_json, updated_at FROM node_meta ORDER BY node_id ASC');
    const nodeSet = new Set<string>([...capRows.map((r) => String(r.node_id)), ...metaRows.map((r) => String(r.node_id))]);
    if (calc?.nodeId) nodeSet.add(String(calc.nodeId));
    const capMap = new Map(capRows.map((r) => [String(r.node_id), Number(r.count)]));
    const metaMap = new Map(metaRows.map((r) => [String(r.node_id), r]));
    const nodes = Array.from(nodeSet).sort().map((nodeId) => ({
      nodeId,
      capabilityCount: capMap.get(nodeId) || 0,
    }));
    const nodeMeta = Array.from(nodeSet).sort().map((nodeId) => {
      const mr = metaMap.get(nodeId);
      const parsed = mr ? parseJsonText(mr.meta_json, {}) : {};
      const merged = safeCall(() => calc.getNodeMeta(nodeId), parsed);
      return {
        nodeId,
        updatedAt: mr?.updated_at ?? null,
        online: merged?.online ?? true,
        reachable: merged?.reachable ?? true,
        isOwnedNode: merged?.isOwnedNode ?? (nodeId === calc?.nodeId),
        cpuModel: merged?.cpuModel ?? merged?.resourceSnapshot?.cpuModel ?? null,
        cpuCores: merged?.cpuCores ?? merged?.resourceSnapshot?.cpuCores ?? null,
        totalMemoryMb: merged?.totalMemoryMb ?? merged?.resourceSnapshot?.totalMemoryMb ?? null,
        availableMemoryMb: merged?.availableMemoryMb ?? merged?.resourceSnapshot?.availableMemoryMb ?? null,
        gpuModels: merged?.gpuModels ?? merged?.gpus ?? merged?.resourceSnapshot?.gpuModels ?? [],
        resourceSnapshot: merged?.resourceSnapshot ?? null,
      };
    });
    const tasks = rows(raw, 'SELECT task_id, attempt_id, fencing_token, node_id, capability_id, status, checkpoint_ref, updated_at FROM calc_tasks ORDER BY updated_at DESC LIMIT 20')
      .map((r) => ({
        taskId: r.task_id, attemptId: Number(r.attempt_id), fencingToken: Number(r.fencing_token),
        nodeId: r.node_id, capabilityId: r.capability_id, status: r.status, checkpointRef: r.checkpoint_ref, updatedAt: r.updated_at,
      }));

    const out: Record<string, unknown> = {
      nodes,
      totalCapabilities: scalar(raw, 'SELECT COUNT(*) FROM node_capabilities'),
      nodeMeta,
      tasks,
      taskStatusCounts: rows(raw, 'SELECT status, COUNT(*) AS count FROM calc_tasks GROUP BY status').map((r) => ({ status: r.status, count: Number(r.count) })),
      l2Configured: Boolean(calc?.llmRanker),
    };
    if (action === 'score_placement') {
      if (!calc || typeof calc.scorePlacement !== 'function') {
        out.actionResult = { ok: false, error: 'CalcCore 实例不可用' };
        return out;
      }
      const { action: _a, ...reqInput } = p;
      const req: Record<string, any> = { ...reqInput };
      if (!req.capabilityId) req.capabilityId = 'compute.code.exec';
      try {
        const res = await calc.scorePlacement(req);
        out.actionResult = safeJson({ ok: true, ...res }, { ok: false });
      } catch (err: any) {
        out.actionResult = { ok: false, capabilityId: req.capabilityId, error: String(err?.message || err) };
      }
    }
    return out;
  }

  private async inspectEnergy(action: string | undefined, p: Record<string, unknown>, raw: any): Promise<Record<string, unknown>> {
    const energy = this.runtime?.energy;
    const snapshot = await safeAsync(() => Promise.resolve(energy?.getPowerSnapshot?.()), null as any);
    const budget = safeCall(() => energy?.getBudgetState?.(snapshot || undefined), null as any);
    const mode = safeCall(() => String(energy?.getMode?.() || 'Balanced'), 'Balanced');
    const reservations = rows(raw, 'SELECT reservation_id, task_id, energy_wh, state, valid_until, created_at, released_at FROM energy_reservations ORDER BY created_at DESC, rowid DESC LIMIT 20')
      .map((r) => ({
        reservationId: r.reservation_id, taskId: r.task_id, energyWh: Number(r.energy_wh), state: r.state,
        validUntil: Number(r.valid_until), createdAt: r.created_at, releasedAt: r.released_at,
        expired: Number(r.valid_until) < Date.now(),
      }));
    const history = rows(raw, 'SELECT key, samples, ewma_watts, ewma_duration_sec, updated_at FROM energy_history ORDER BY updated_at DESC LIMIT 30')
      .map((r) => ({ key: r.key, samples: Number(r.samples), ewmaWatts: Number(r.ewma_watts), ewmaDurationSec: Number(r.ewma_duration_sec), updatedAt: r.updated_at }));
    const executions = rows(raw, 'SELECT id, kind, reservation_id, reserved_wh, actual_wh, delta_wh, avg_watts, duration_sec, created_at FROM energy_executions ORDER BY id DESC LIMIT 30')
      .map((r) => ({
        id: Number(r.id), kind: r.kind, reservationId: r.reservation_id, reservedWh: r.reserved_wh === null ? null : Number(r.reserved_wh),
        actualWh: r.actual_wh === null ? null : Number(r.actual_wh), deltaWh: r.delta_wh === null ? null : Number(r.delta_wh),
        avgWatts: r.avg_watts === null ? null : Number(r.avg_watts), durationSec: r.duration_sec === null ? null : Number(r.duration_sec), createdAt: r.created_at,
      }));

    const out: Record<string, unknown> = {
      mode,
      snapshot: safeJson(snapshot, {}),
      budget: safeJson(budget, {}),
      reservations,
      history,
      executions,
      reservePercent: Number(energy?.reservePercent ?? 0.2),
      defaultFullCapacityWh: Number(energy?.defaultFullCapacityWh ?? 60),
    };
    if (action === 'set_mode') {
      const target = String(p.mode || '');
      try {
        energy.setMode(target);
        out.mode = safeCall(() => String(energy.getMode()), target);
        out.budget = safeJson(energy.getBudgetState(), null);
        out.actionResult = { ok: true, mode: out.mode };
      } catch (err: any) {
        out.actionResult = { ok: false, requestedMode: target, mode: safeCall(() => String(energy.getMode()), mode), error: String(err?.message || err) };
      }
    }
    return out;
  }

  private async inspectChat(action: string | undefined, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const chat = this.runtime?.chat;
    const threads = safeCall(() => chat?.listThreads?.(30) || [], []);
    const threadId = p.threadId ? String(p.threadId) : (threads[0]?.threadId ? String(threads[0].threadId) : undefined);
    const rawMsgs = threadId ? safeCall(() => chat?.getThreadMessages?.(threadId, 30) || [], []) : [];
    const messages = rawMsgs.map((m: any) => ({
      messageId: m.messageId, role: m.role, content: String(m.content ?? '').slice(0, 300), objectRef: m.objectRef ?? null, createdAt: m.createdAt, threadId,
    }));
    const personas = safeCall(() => chat?.getPersonaPresets?.() || [], []);

    const out: Record<string, unknown> = {
      threads,
      selectedThreadId: threadId || null,
      messages,
      personas,
      config: {
        defaultHistoryLimit: Number(chat?.defaultHistoryLimit ?? 12),
        memoryRecallLimit: Number(chat?.memoryRecallLimit ?? 3),
        extractEveryMessages: Number(chat?.extractEveryMessages ?? 16),
      },
    };
    if (action === 'chat_test') {
      try {
        const r: any = await chat.chat({
          text: String(p.text || '你好，PIG 自检'),
          ...(p.threadId ? { threadId: String(p.threadId) } : {}),
          ...(p.maxTokens !== undefined ? { maxTokens: Number(p.maxTokens) } : {}),
        });
        out.actionResult = safeJson({
          ok: true,
          threadId: r.threadId,
          messageId: r.messageId,
          reply: String(r.reply || '').slice(0, 1000),
          model: r.model,
          providerId: r.providerId,
          emotionTone: r.emotionTone,
          historyUsed: r.historyUsed,
          memoryRefs: r.memoryRefs || [],
        }, { ok: true });
      } catch (err: any) {
        out.actionResult = { ok: false, reply: null, historyUsed: 0, error: String(err?.message || err), code: err?.code };
      }
    }
    return out;
  }

  private async inspectAnalysis(action: string | undefined, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const analysis = this.runtime?.analysis;
    const sampleText = String(p.text || '先检索本地资料；同时整理要点摘要；最后经人工确认后保存归档');
    const buildDag = (steps: any[]) => {
      const nodes = (steps || []).map((s) => ({
        id: s.id, title: s.title, kind: s.kind, capabilityId: s.capabilityId, dependsOn: s.dependsOn || [],
        sideEffectClass: s.sideEffectClass, computeClass: s.computeProfile?.computeClass, computeProfile: s.computeProfile,
      }));
      const edges: Array<{ from: string; to: string }> = [];
      for (const n of nodes) {
        for (const dep of Array.isArray(n.dependsOn) ? n.dependsOn : []) edges.push({ from: String(dep), to: n.id });
      }
      return { nodes, edges };
    };
    const schema = {
      TaskComputeProfileFields: [
        { key: 'computeClass', type: 'enum(light|cpu_heavy|gpu_req|npu_opt)' },
        { key: 'summary', type: 'string' },
        { key: 'requiredCapabilities', type: 'string[]' },
        { key: 'estimatedMemoryMb', type: 'int>0' },
        { key: 'estimatedDurationSec', type: '{min,expected,max}' },
        { key: 'offlineRequirement', type: 'enum(must_offline|offline_preferred|online_required)' },
        { key: 'sensitivityLevel', type: 'int 0..3' },
        { key: 'dataFlow', type: 'owned_nodes_only | trusted_lan | {approved_cloud_providers}' },
        { key: 'needsLlm', type: 'boolean' },
        { key: 'riskHints', type: 'string[]' },
      ],
      DecomposeStepKinds: ['capability', 'llm', 'transform', 'approval'],
    };

    const out: Record<string, unknown> = {
      schema,
      config: {
        providerAvailable: Boolean(analysis?.provider),
      },
    };
    if (action === 'decompose_test') {
      try {
        const res: any = await analysis.decomposeTask({ text: String(p.text || '整理资料并生成摘要'), allowLlm: p.allowLlm as boolean | undefined });
        const dag = buildDag(res.steps || []);
        out.actionResult = safeJson({
          ok: true, goal: res.goal, source: res.source, rationale: res.rationale,
          computeProfile: res.computeProfile, steps: res.steps, dag,
        }, { ok: false });
        out.lastResult = safeJson({ goal: res.goal, source: res.source, steps: res.steps }, {});
        try { (analysis as any).lastComputeProfile = res.computeProfile ?? null; (analysis as any).__lastDecomposeResult = res; } catch { /* ignore */ }
        out.steps = res.steps || [];
        out.dag = dag;
      } catch (err: any) {
        out.actionResult = { ok: false, error: String(err?.message || err), steps: [] };
      }
      return out;
    }

    const sampleProfile = safeCall(() => analysis?.deterministicProfile?.(sampleText, { preferLocalOnly: false }), null);
    const lastResult: any = (analysis as any)?.__lastDecomposeResult ?? null;
    const fromCore = typeof (analysis as any)?.getLastTaskComputeProfile === 'function'
      ? safeCall(() => (analysis as any).getLastTaskComputeProfile(), null)
      : null;
    const realProfile = fromCore ?? (analysis as any)?.lastComputeProfile ?? null;
    // lastTaskComputeProfile 只返回真实最近一次分析结果；尚无任务时如实返回 null + no_task_yet，不拿固定样例冒充
    out.lastTaskComputeProfile = realProfile ? safeJson(realProfile, null) : null;
    out.no_task_yet = !realProfile;
    out.lastResult = lastResult ? safeJson({ goal: lastResult.goal, source: lastResult.source, steps: lastResult.steps }, {}) : null;
    out.steps = Array.isArray(lastResult?.steps) ? lastResult.steps : [];
    out.dag = buildDag(Array.isArray(lastResult?.steps) ? lastResult.steps : []);
    // 示例仅放在显式 sample* 字段供界面预览
    out.sampleProfile = sampleProfile;
    out.sampleSteps = safeCall(() => analysis?.deterministicDecompose?.(sampleText, { text: sampleText })?.steps || [], [] as any[]);
    return out;
  }

  private async inspectSearch(action: string | undefined, p: Record<string, unknown>): Promise<Record<string, unknown>> {
    const search = this.runtime?.search;
    const connector = this.runtime?.connector;
    const connectors = safeCall(() => connector?.listConnectors?.() || [], []);
    const searchSources = connectors
      .map((spec: any) => {
        const op = (Array.isArray(spec.operations) ? spec.operations : []).find((o: any) => o?.opId === 'search');
        return op ? { connectorId: spec.connectorId, opId: 'search', riskClass: op.riskClass, capabilityId: op.capabilityId || `connector.${spec.connectorId}.search` } : null;
      })
      .filter(Boolean);
    const settings = typeof search?.getSettings === 'function'
      ? safeCall(() => search.getSettings(), null)
      : { sourceTimeoutMs: Number(search?.timeoutMs ?? 2000), defaultLimit: Number(search?.defaultLimit ?? 20), queryExpandDefault: Boolean(search?.queryExpand) };

    const out: Record<string, unknown> = {
      settings,
      localSources: ['knowledge', 'memory'],
      connectorSearchSources: searchSources,
      connectorSearchCount: searchSources.length,
      totalConnectorCount: connectors.length,
    };
    if (action === 'search_test') {
      try {
        const r: any = await search.search({
          query: String(p.query || 'PIG'),
          limit: 8,
          ...(p.queryExpand !== undefined ? { queryExpand: Boolean(p.queryExpand) } : {}),
        });
        const payload = safeJson({
          ok: true,
          results: (r.results || []).slice(0, 8),
          sourcesQueried: r.sourcesQueried || [],
          failedSources: r.failedSources || [],
          tookMs: r.tookMs,
          expandedQuery: r.expandedQuery,
        }, { ok: true, results: [] });
        out.actionResult = payload;
        Object.assign(out, { results: payload.results, sourcesQueried: payload.sourcesQueried, failedSources: payload.failedSources, tookMs: payload.tookMs });
      } catch (err: any) {
        out.actionResult = { ok: false, results: [], error: String(err?.message || err) };
      }
    }
    return out;
  }

  private simulateProactive(p: Record<string, unknown>): any {
    const routine = this.runtime?.routine;
    return routine.evaluateProactive({
      category: String(p.category || 'general'),
      title: String(p.title || '模拟主动服务提醒'),
      body: String(p.body || '来自 CoreInspector 的主动策略模拟输入'),
      urgency: String(p.urgency || 'normal') as any,
      ...(typeof p.now === 'number' ? { now: p.now } : {}),
      ...(p.deadlineAt !== undefined ? { deadlineAt: p.deadlineAt as any } : {}),
    });
  }

  private async inspectRoutine(action: string | undefined, p: Record<string, unknown>, raw: any): Promise<Record<string, unknown>> {
    const routine = this.runtime?.routine;
    const rules = safeCall(() => routine?.listRules?.() || [], []);
    const proactiveLog = rows(raw, 'SELECT id, kind, category, delivered, channel, urgency, title, created_at FROM proactive_log ORDER BY id DESC LIMIT 30')
      .map((r) => ({
        id: Number(r.id), kind: r.kind, category: r.category, delivered: Number(r.delivered) === 1,
        channel: r.channel, urgency: r.urgency, title: r.title, createdAt: r.created_at,
        createdAtIso: typeof r.created_at === 'number' ? new Date(r.created_at).toISOString() : r.created_at,
      }));
    const out: Record<string, unknown> = {
      rules,
      ruleCount: rules.length,
      proactiveLog,
      quietHours: routine?.quietHours ?? null,
      cooldownMs: Number(routine?.cooldownMs ?? 0),
      maxProactivePerHour: Number(routine?.maxProactivePerHour ?? 4),
    };
    if (action === 'tick_now') {
      try {
        const r: any = await routine.tick();
        out.actionResult = safeJson({ ok: true, ...r, tickedAt: Date.now() }, { ok: true });
      } catch (err: any) {
        out.actionResult = { ok: false, error: String(err?.message || err) };
      }
    }
    if (action === 'simulate_proactive') {
      try {
        out.actionResult = safeJson({ ok: true, ...this.simulateProactive(p) }, { ok: false });
      } catch (err: any) {
        out.actionResult = { ok: false, error: String(err?.message || err) };
      }
    }
    return out;
  }

  private inspectLife(action: string | undefined, p: Record<string, unknown>, raw: any): Record<string, unknown> {
    const routine = this.runtime?.routine;
    const cooldownMs = Number(routine?.cooldownMs ?? 0);
    const log = rows(raw, 'SELECT id, kind, category, delivered, channel, urgency, title, created_at FROM proactive_log ORDER BY id DESC LIMIT 200');
    const channelNames = ['popup', 'inbox_badge', 'deferred'];
    const byChannel: Record<string, { count: number; items: any[] }> = {};
    for (const ch of channelNames) byChannel[ch] = { count: 0, items: [] };
    byChannel.other = { count: 0, items: [] };
    for (const r of log) {
      const ch = String(r.channel || 'other');
      const key = channelNames.includes(ch) ? ch : 'other';
      byChannel[key]!.count += 1;
      if (byChannel[key]!.items.length < 20) {
        byChannel[key]!.items.push({
          id: Number(r.id), kind: r.kind, category: r.category, delivered: Number(r.delivered) === 1,
          urgency: r.urgency, title: r.title, createdAt: r.created_at,
        });
      }
    }
    const totalByChannel = rows(raw, 'SELECT COALESCE(channel, "other") AS ch, COUNT(*) AS c FROM proactive_log GROUP BY COALESCE(channel, "other")')
      .map((r) => ({ channel: r.ch, count: Number(r.c) }));

    const cooldowns = rows(raw, 'SELECT category, last_at FROM proactive_cooldown ORDER BY last_at DESC LIMIT 50')
      .map((r) => ({
        category: r.category, lastAt: Number(r.last_at),
        remainingCooldownMs: Math.max(0, Number(r.last_at) + cooldownMs - Date.now()),
      }));

    const out: Record<string, unknown> = {
      note: 'Life 作为 Routine Core 的主动策略子模块部署（ADR-0036），共享免打扰、冷却与频率上限参数',
      byChannel,
      channelCounts: totalByChannel,
      cooldowns,
      quietHours: routine?.quietHours ?? null,
      cooldownMs,
      maxProactivePerHour: Number(routine?.maxProactivePerHour ?? 4),
      simulationHelp: {
        action: 'simulate',
        params: ['category (string)', 'title (string)', 'body (string)', 'urgency (low|normal|high|emergency)', 'now (ms timestamp, optional)'],
        channels: { popup: '弹窗主动投递（紧急或非免打扰冷却通过）', inbox_badge: '静默时段仅红点/收件箱徽标', deferred: '冷却/频率/过期抑制推迟' },
      },
    };
    if (action === 'simulate' || action === 'simulate_proactive') {
      try {
        out.actionResult = safeJson({ ok: true, ...this.simulateProactive(p) }, { ok: false });
      } catch (err: any) {
        out.actionResult = { ok: false, error: String(err?.message || err) };
      }
    }
    return out;
  }

  private inspectRemote(p: Record<string, unknown>): Record<string, unknown> {
    const rt = this.runtime;
    const remote = rt?.remote;
    const peers = safeCall(() => remote?.getPeers?.() || [], []).map((peer: any) => ({
      nodeId: peer.nodeId, publicKeyFingerprint: peer.fingerprint ?? (typeof remote?.getFingerprint === 'function' ? safeCall(() => remote.getFingerprint(peer.publicKeyPem), undefined) : undefined),
      endpoints: peer.endpoints || [], pairedAt: peer.pairedAt, sasVerified: peer.sasVerified,
    }));

    let tailscale: any;
    const cached = TAILSCALE_CACHE.get(rt);
    const now = Date.now();
    const forceRefresh = p.refreshTailscale === true || p.action === 'refresh_tailscale';
    if (!forceRefresh && cached && now - cached.at < TAILSCALE_CACHE_TTL_MS) {
      tailscale = { ...cached.value, cached: true, cacheAgeMs: now - cached.at };
    } else {
      const fresh = safeCall(() => remote?.detectTailscale?.() || { installed: false, error: 'detectTailscale unavailable' }, { installed: false, error: 'probe failed' });
      tailscale = { ...fresh, cached: false, cacheAgeMs: 0 };
      TAILSCALE_CACHE.set(rt, { at: now, value: tailscale });
    }

    const discovered = rt?.discoveredLanPeers instanceof Map ? Array.from(rt.discoveredLanPeers.values()) : [];
    return {
      peers,
      peerCount: peers.length,
      lanDiscovered: safeJson(discovered, []),
      tailscale: safeJson(tailscale, {}),
      strictReplay: remote?.strictReplay !== false,
      fingerprint: safeCall(() => remote?.getFingerprint?.() ?? null, null),
      actionResult: p.action === 'detect_tailscale' || p.action === 'refresh_tailscale' ? { ok: true, tailscale: safeJson(tailscale, {}) } : undefined,
    };
  }

  private inspectSetup(): Record<string, unknown> {
    const rt = this.runtime;
    const environment = safeCall(() => rt?.setup?.checkEnvironment?.(), { ok: false, checks: [] });
    const mobileGuidance = safeCall(() => rt?.setup?.mobileBootstrapGuidance?.(), {});
    let pigConfigSummary: any = null;
    const cfgPath = path.join(this.dataDir, 'pig.config.json');
    try {
      if (fs.existsSync(cfgPath)) pigConfigSummary = redactConfig(JSON.parse(fs.readFileSync(cfgPath, 'utf8')));
    } catch { pigConfigSummary = { error: 'pig.config.json 解析失败' }; }
    const runtimeConfig = rt?.config || {};
    const configSummary = {
      nodeId: rt?.nodeId,
      dataDir: this.dataDir,
      startHttp: runtimeConfig.startHttp ?? Boolean(rt?.httpServer),
      quietHours: runtimeConfig.quietHours,
      providerCount: Array.isArray(runtimeConfig.providers) ? runtimeConfig.providers.length : 0,
      policiesConfigured: Array.isArray(runtimeConfig.policies) ? runtimeConfig.policies.length : 0,
      embeddingBackend: runtimeConfig.embedding?.backend ?? 'auto',
      pigConfigFile: pigConfigSummary,
      runtimeConfigRedacted: redactConfig(runtimeConfig),
    };
    return { environment, mobileGuidance, configSummary };
  }

  private async inspectDisplay(action: string | undefined, p: Record<string, unknown>, raw: any): Promise<Record<string, unknown>> {
    const display = this.runtime?.display;
    const inbox = safeCall(() => display?.getInbox?.({ limit: 40 }) || [], []);
    const unreadRow = row(raw, 'SELECT COUNT(*) AS c FROM display_notifications WHERE read = 0');
    const unread = unreadRow !== undefined
      ? Number(unreadRow.c || 0)
      : safeCall(() => (display?.getInbox?.({ unreadOnly: true, limit: 1000 }) || []).length, 0);
    const uiEventRows = rows(raw, 'SELECT seq, type, data_json, created_at, target_screens_json FROM ui_event_log ORDER BY seq DESC LIMIT 30');
    const uiEvents = uiEventRows.length > 0
      ? uiEventRows.map((r) => ({ seq: Number(r.seq), type: r.type, data: safeJson(parseJsonText(r.data_json, {}), {}), createdAt: r.created_at, targetScreens: parseJsonText(r.target_screens_json, []) }))
      : safeCall(() => (display?.uiEvents || []).slice(-30).reverse(), []);

    const out: Record<string, unknown> = {
      unread,
      inbox,
      uiEvents,
      quietHours: display?.quietHours ?? null,
      activeScreens: display?.activeScreens ?? [],
    };
    if (action === 'send_test') {
      try {
        const r: any = await display.sendNotification({
          title: String(p.title || 'PIG 测试通知'),
          body: String(p.body || '来自 CoreInspector 的 DisplayCore 测试投递'),
          category: String(p.category || 'system'),
          urgency: String(p.urgency || 'low'),
        });
        out.actionResult = safeJson({ ok: true, notification: r }, { ok: true });
        out.inbox = safeCall(() => display?.getInbox?.({ limit: 40 }) || [], inbox);
        out.unread = scalar(raw, 'SELECT COUNT(*) AS c FROM display_notifications WHERE read = 0', unread as number);
      } catch (err: any) {
        out.actionResult = { ok: false, error: String(err?.message || err) };
      }
    }
    return out;
  }

  private inspectPet(): Record<string, unknown> {
    const pet = this.runtime?.pet;
    const events = Array.isArray(pet?.events) ? pet.events.slice(-50) : [];
    const adapter = pet?.adapter;
    return {
      events: safeJson(events, []),
      eventCount: Array.isArray(pet?.events) ? pet.events.length : 0,
      adapterType: adapter?.constructor?.name || typeof adapter || 'unknown',
      adapterKind: adapter?.name || adapter?.kind || 'software',
      hardwareAuthorized: Boolean(pet?.hardwareAuthorized),
      voiceHandlers: {
        asr: Boolean(pet?.asrFn),
        chat: Boolean(pet?.chatFn),
        tts: Boolean(pet?.ttsFn),
      },
      limits: {
        maxSpeed: 0.6,
        defaultSpeed: 0.4,
        maxForce: 0.5,
        defaultForce: 0.3,
        defaultBubbleDurationMs: 4000,
        maxEventBuffer: 500,
        note: 'playMotion 速度硬上限 0.6、力度上限 0.5；硬件运动需 policy.authorize 或 hardwareAuthorized；drainEvents 仅被读取预览替代以保留消费游标',
      },
    };
  }

  private inspectCamera(action: string | undefined): Record<string, unknown> {
    const camera = this.runtime?.camera;
    const indicator = safeCall(() => camera?.getIndicatorState?.() || { active: false, sessionIds: [], sources: [] }, { active: false, sessionIds: [], sources: [] });
    const support = safeCall(() => camera?.getBackendSupport?.() || { supported: false, reason: 'unavailable' }, { supported: false, reason: 'unavailable' });
    const sessionsMap: Map<string, any> | undefined = camera?.sessions instanceof Map ? camera.sessions : undefined;
    const sessions = sessionsMap
      ? Array.from(sessionsMap.entries()).map(([sid, s]) => ({
          sessionId: s?.sessionId || sid, source: s?.source, startedAt: s?.startedAt ?? s?.createdAt ?? null,
          frameCount: Array.isArray(s?.frames) ? s.frames.length : 0,
        }))
      : [];
    const out: Record<string, unknown> = {
      indicator,
      support,
      activeSessionCount: sessionsMap ? sessionsMap.size : sessions.length,
      sessions,
      idleTimeoutMs: Number(camera?.idleTimeoutMs ?? 120000),
      maxBufferFrames: Number(camera?.maxBufferFrames ?? 30),
    };
    if (action === 'probe_support') out.actionResult = safeJson({ ok: true, support }, { ok: true });
    return out;
  }

  private inspectPolicy(action: string | undefined, raw: any): Record<string, unknown> {
    const policy = this.runtime?.policy;
    const auditLog = rows(raw, 'SELECT seq, ts, action, decision, params_hash, permit_id, actor_json, detail_json FROM audit_log ORDER BY seq DESC LIMIT 40')
      .map((r) => ({
        seq: Number(r.seq), ts: r.ts, action: r.action, decision: r.decision,
        paramsHash: r.params_hash, permitId: r.permit_id,
        actor: parseJsonText(r.actor_json, r.actor_json), detailPreview: preview(parseJsonText(r.detail_json, r.detail_json), 180),
      }));
    const auditVerification = safeCall(() => policy?.verifyAuditChain?.() || { ok: false, length: 0 }, { ok: false, length: 0 });
    const isPanicActive = safeCall(() => Boolean(policy?.isPanicActive?.()), false);
    const now = Date.now();
    const grants = {
      total: scalar(raw, 'SELECT COUNT(*) FROM grants'),
      active: scalar(raw, 'SELECT COUNT(*) FROM grants WHERE revoked = 0'),
      revoked: scalar(raw, 'SELECT COUNT(*) FROM grants WHERE revoked = 1'),
    };
    const permits = {
      total: scalar(raw, 'SELECT COUNT(*) FROM exec_permits'),
      active: scalar(raw, 'SELECT COUNT(*) FROM exec_permits WHERE revoked = 0 AND (expires_at IS NULL OR expires_at > ?)', 0, now),
      usedExhausted: scalar(raw, 'SELECT COUNT(*) FROM exec_permits WHERE max_uses IS NOT NULL AND used_count >= max_uses'),
    };
    const out: Record<string, unknown> = {
      auditLog,
      auditVerification,
      isPanicActive,
      grants,
      permits,
      thresholds: policy?.thresholds || { lowMax: 300, highMax: 650 },
      permitDefaultTtlMinutes: 5,
    };
    if (action === 'verify_audit') out.actionResult = safeJson({ ok: Boolean(auditVerification?.ok), ...auditVerification }, { ok: false });
    return out;
  }

  private inspectContext(): Record<string, unknown> {
    const ctx = this.runtime?.context;
    const snapshotsMap: Map<string, any> | undefined = ctx?.snapshots instanceof Map ? ctx.snapshots : undefined;
    const snapshots = snapshotsMap
      ? Array.from(snapshotsMap.values()).slice(-10).reverse().map((s) => ({
          snapshotId: s.snapshotId || s.id, createdAt: s.createdAt, itemCount: Array.isArray(s.items) ? s.items.length : 0,
          warnings: Array.isArray(s.warnings) ? s.warnings.slice(0, 3) : [],
        }))
      : [];
    const situation = safeCall(() => ctx?.querySituation?.({ includeStale: true }) || [], []);
    return {
      slots: ['pinned', 'env_live', 'task_state', 'memory_core', 'memory_recall', 'knowledge', 'skills'],
      config: {
        sourceTimeoutMs: Number(ctx?.sourceTimeoutMs ?? 2500),
        inputRatio: Number(ctx?.assembler?.inputRatio ?? 0.6),
        cooldownRounds: Number(ctx?.assembler?.cooldownRounds ?? 5),
      },
      budgetProfiles: ['chat', 'study', 'coding', 'meeting'],
      snapshots,
      snapshotCount: snapshotsMap ? snapshotsMap.size : snapshots.length,
      situationItemCount: Array.isArray(situation) ? situation.length : 0,
      situationPreview: safeJson(Array.isArray(situation) ? situation.slice(0, 10) : [], []),
    };
  }

  private inspectVault(): Record<string, unknown> {
    const vault = this.runtime?.vault;
    const refs = safeCall(() => vault?.listRefs?.() || [], []).map((r: any) => ({
      credentialRef: r.credentialRef, label: r.label, createdAt: r.createdAt, updatedAt: r.updatedAt,
    }));
    return {
      count: refs.length,
      refs,
      protection: safeJson(safeCall(() => vault?.getProtectionMeta?.() || { effectiveProtection: vault?.requestedProtection }, {}), {}),
      vaultProtection: safeJson(safeCall(() => vault?.vaultProtection?.() || null, null), null),
      dir: vault?.dir,
      note: '仅返回凭据引用元数据（credentialRef/label/时间），不解密也不输出秘密明文',
    };
  }

  private inspectConnectorFramework(): Record<string, unknown> {
    const connector = this.runtime?.connector;
    const connectors = safeCall(() => connector?.listConnectors?.() || [], []);
    return {
      count: connectors.length,
      connectors: connectors.map((c: any) => ({
        connectorId: c.connectorId, version: c.version ?? null, sandboxTier: c.sandboxTier,
        opCount: Array.isArray(c.operations) ? c.operations.length : 0,
        ops: Array.isArray(c.operations) ? c.operations.map((o: any) => ({ opId: o.opId, riskClass: o.riskClass })) : [],
        autoUpdateHold: Boolean(c.autoUpdateHold),
      })),
    };
  }
}
