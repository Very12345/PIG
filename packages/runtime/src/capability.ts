/**
 * CapabilityRegistry & CapabilityGateway — 统一能力注册表、Policy/Permit 门控、
 * 本地 Handler / SubprocessUnitHost / 远端 HTTP 调用路由与超时取消。
 */
import { PigException, toPigException } from '@pig/contract';
import type { SubprocessUnitHost } from './unit-host.js';
import { H2RpcClient } from '@pig/protocol';

export interface CapabilityRecord {
  capabilityId: string;
  nodeId: string;
  handler?: (input: any, ctx: any) => any | Promise<any>;
  unitHost?: SubprocessUnitHost;
  hostOpId?: string;
  endpointUrl?: string;
  timeoutMs?: number;
  riskClass?: string;
  /** 由输入参数计算有效风险下限（如 allowWrite=true 时升为 local_write），与静态风险取最大值。 */
  resolveRisk?: (input: unknown) => string | undefined;
  requiredPermissions?: string[];
  resourceRef?: string;
  cedarContext?: Record<string, unknown>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  inputSchema?: any;
  outputSchema?: { safeParse(data: unknown): { success: boolean; data?: unknown; error?: unknown } };
  strictSchema?: boolean;
  networkDependency?: string;
  [key: string]: unknown;
}

export interface CapabilityListFilter {
  nodeId?: string;
  capabilityId?: string;
  prefix?: string;
  tag?: string;
}

export interface InvokeOptions {
  signal?: AbortSignal;
  caller?: any;
  timeoutMs?: number;
  targetNodeId?: string;
  permitTicket?: string | Record<string, unknown>;
  opId?: string;
  strictPolicy?: boolean;
  silent?: boolean;
  riskClass?: string;
  sideEffectClass?: string;
  idempotencyKey?: string;
  fencingToken?: number | string;
  context?: Record<string, unknown>;
  taskId?: string;
  attemptId?: string;
  sessionId?: string;
  aud?: string;
  expectedAud?: string;
  executorId?: string;
  aiAssessment?: unknown;
  reversible?: boolean;
  paramsContainUntrusted?: boolean;
  strictSchema?: boolean;
  computeClass?: string;
  [key: string]: unknown;
}

export type DeliveryClass = 'official_core' | 'official_plugin' | 'unit' | 'test_fixture' | 'mock_adapter';

export const GATEWAY_DELIVERY_CLASS = 'official_core' as const;

/** 仅用于测试/演示或本地回放桩的能力 ID（不作为正式产品能力冒充交付）。 */
const TEST_FIXTURE_CAP_IDS = new Set([
  'unit.echo',
  'ai.pig.asr.transcribe.local-mock',
  'model.complete.mock',
]);

export function defaultDeliveryClass(capabilityId: string, rec?: Record<string, any>): DeliveryClass {
  if (rec?.deliveryClass) return rec.deliveryClass as DeliveryClass;
  if (TEST_FIXTURE_CAP_IDS.has(capabilityId) || capabilityId.startsWith('test.') || capabilityId.startsWith('demo.mock')) return 'test_fixture';
  if (capabilityId.startsWith('connector.')) return 'official_plugin';
  if (rec?.unitHost) return 'unit';
  if (capabilityId.startsWith('compute.') || capabilityId.startsWith('ai.pig.')) return 'unit';
  return 'official_core';
}

/** 把能力名归类到所属 Core，供 Pet 动作映射与运行态展示使用。 */
export function classifyCoreForCapability(capabilityId: string): string {
  const c = capabilityId.toLowerCase();
  if (c.startsWith('memory.') || c.includes('embedding') || c.includes('memory_core')) return 'memory';
  if (c.includes('search') || c.startsWith('data.search') || c.includes('lookup')) return 'search';
  if (c.startsWith('policy') || c.includes('approv') || c.includes('permit')) return 'policy';
  if (c.startsWith('energy') || c.includes('power') || c.includes('charge') || c.includes('battery')) return 'energy';
  if (c.startsWith('compute.') || c.includes('code.exec') || c.includes('workflow')) return 'compute';
  if (c.startsWith('connector.')) return 'connector';
  if (c.startsWith('ai.pig.llm') || c.startsWith('model.')) return 'llm';
  return 'other';
}

function normalizeRiskClass(rc: unknown): string {
  const v = String(rc ?? '').toLowerCase();
  if (!v) return 'read_only';
  if (v === 'readonly' || v === 'read_only' || v === 'pure_local' || v === 'none') return 'read_only';
  if (v === 'side_effect' || v === 'local_write') return 'local_write';
  if (v === 'external_side_effect' || v === 'external') return 'external_side_effect';
  if (v === 'irreversible') return 'irreversible';
  // 未知非空风险标签保守按 local_write 处理，绝不降为 read_only 免检。
  return 'local_write';
}

const RISK_ORDER: Record<string, number> = {
  read_only: 0,
  local_write: 1,
  external_side_effect: 2,
  irreversible: 3,
};

const PANIC_ALLOWED_ACTIONS = new Set(['memory.checkpoint', 'task.pause', 'notification.send']);

/**
 * 已知写/执行/付费能力风险下限：即使 descriptor 被误标 read_only，也不得免检 Policy。
 * 基线映射为 local_write（默认中风险本地策略可放行、但必过 Policy/急停/审计；不可复用默认免检路径）。
 */
export const KNOWN_CAPABILITY_MIN_RISK: Record<string, string> = {
  'compute.code.exec': 'local_write',
  'data.put_object': 'local_write',
  'memory.propose': 'local_write',
  'memory.feedback': 'local_write',
  'task.stop': 'local_write',
  'agent.delegate': 'local_write',
  'ai.pig.llm.complete': 'local_write',
  'model.complete': 'local_write',
  'data.delete_object': 'local_write',
  'memory.delete': 'local_write',
};

/** 已知动作风险推断：结合内建显式表与保守动词规则推断动作风险下限。 */
export function inferKnownActionRisk(capabilityId: string): string {
  if (KNOWN_CAPABILITY_MIN_RISK[capabilityId]) return KNOWN_CAPABILITY_MIN_RISK[capabilityId];
  const c = capabilityId.toLowerCase();
  if (/(^|\.)(format_disk|factory_reset|wipe|destroy|delete_permanently)(\.|$)/.test(c)) return 'irreversible';
  if (/(^|\.)(mail\.send|email\.send|feishu\.send_message|feishu\.webhook_send|payment\.charge)(\.|$)|webhook_send|(^|\.)payout(\.|$)/.test(c)) {
    return 'external_side_effect';
  }
  if (/(^|\.)(put|write|update|create|delete|remove|propose|feedback|stop|cancel|exec|execute|install|modify|delegate|apply)(\.|$)|code\.exec$/.test(c)) {
    return 'local_write';
  }
  return 'read_only';
}

export function mergeEffectiveRiskClass(descriptor: CapabilityRecord, opts: InvokeOptions, input?: unknown): string {
  const candidates: string[] = [
    normalizeRiskClass(descriptor.riskClass),
    inferKnownActionRisk(descriptor.capabilityId),
  ];
  if (typeof descriptor.resolveRisk === 'function') candidates.push(normalizeRiskClass(descriptor.resolveRisk(input)));
  if (opts.riskClass !== undefined && opts.riskClass !== null) candidates.push(normalizeRiskClass(opts.riskClass));
  if (opts.sideEffectClass !== undefined && opts.sideEffectClass !== null) candidates.push(normalizeRiskClass(opts.sideEffectClass));
  let best = 'read_only';
  for (const c of candidates) {
    if ((RISK_ORDER[c] ?? 0) > (RISK_ORDER[best] ?? 0)) best = c;
  }
  return best;
}

interface SchemaCheckResult {
  success: boolean;
  data?: unknown;
  fieldViolations: Array<{ path: string; reason: string }>;
}

function validatePlainJsonSchema(schema: Record<string, any>, data: unknown, basePath = '$'): Array<{ path: string; reason: string }> {
  const out: Array<{ path: string; reason: string }> = [];
  if (!schema || typeof schema !== 'object') return out;

  if (Array.isArray(schema.anyOf)) {
    const anyOk = schema.anyOf.some((sub: Record<string, any>) => validatePlainJsonSchema(sub, data, basePath).length === 0);
    if (!anyOk) out.push({ path: basePath, reason: 'does not match anyOf schemas' });
  }
  if (Array.isArray(schema.oneOf)) {
    const matches = schema.oneOf.filter((sub: Record<string, any>) => validatePlainJsonSchema(sub, data, basePath).length === 0).length;
    if (matches !== 1) out.push({ path: basePath, reason: `expected exactly one oneOf match, got ${matches}` });
  }
  if (schema.const !== undefined && JSON.stringify(data) !== JSON.stringify(schema.const)) {
    out.push({ path: basePath, reason: `expected const ${JSON.stringify(schema.const)}` });
  }
  if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.some((e: unknown) => JSON.stringify(e) === JSON.stringify(data))) {
    out.push({ path: basePath, reason: `value not in enum` });
  }

  const t = schema.type;
  if (t) {
    const types: string[] = Array.isArray(t) ? t : [String(t)];
    const actualType = data === null ? 'null' : Array.isArray(data) ? 'array' : typeof data === 'number' && Number.isInteger(data) ? 'integer' : typeof data;
    const ok = types.some((tt) => tt === actualType || (tt === 'number' && actualType === 'integer') || (tt === 'object' && data !== null && typeof data === 'object' && !Array.isArray(data)));
    if (!ok) {
      out.push({ path: basePath, reason: `expected type ${types.join('|')}, got ${actualType}` });
      return out;
    }
  }

  if (typeof data === 'string') {
    if (typeof schema.minLength === 'number' && data.length < schema.minLength) out.push({ path: basePath, reason: `minLength ${schema.minLength}` });
    if (typeof schema.maxLength === 'number' && data.length > schema.maxLength) out.push({ path: basePath, reason: `maxLength ${schema.maxLength}` });
    if (typeof schema.pattern === 'string') {
      try { if (!new RegExp(schema.pattern).test(data)) out.push({ path: basePath, reason: `pattern mismatch` }); } catch { /* invalid regex ignored */ }
    }
  }
  if (typeof data === 'number') {
    if (typeof schema.minimum === 'number' && data < schema.minimum) out.push({ path: basePath, reason: `minimum ${schema.minimum}` });
    if (typeof schema.maximum === 'number' && data > schema.maximum) out.push({ path: basePath, reason: `maximum ${schema.maximum}` });
  }
  if (Array.isArray(data)) {
    if (typeof schema.minItems === 'number' && data.length < schema.minItems) out.push({ path: basePath, reason: `minItems ${schema.minItems}` });
    if (typeof schema.maxItems === 'number' && data.length > schema.maxItems) out.push({ path: basePath, reason: `maxItems ${schema.maxItems}` });
    if (schema.items && typeof schema.items === 'object') {
      data.forEach((item, idx) => out.push(...validatePlainJsonSchema(schema.items, item, `${basePath}[${idx}]`)));
    }
  }
  if (data !== null && typeof data === 'object' && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const req of schema.required) {
        if (obj[String(req)] === undefined) out.push({ path: `${basePath}.${String(req)}`, reason: 'required property missing' });
      }
    }
    const props = (schema.properties ?? {}) as Record<string, Record<string, any>>;
    for (const [k, propSchema] of Object.entries(props)) {
      if (obj[k] !== undefined) out.push(...validatePlainJsonSchema(propSchema, obj[k], `${basePath}.${k}`));
    }
    if (schema.additionalProperties === false) {
      for (const k of Object.keys(obj)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) out.push({ path: `${basePath}.${k}`, reason: 'additional property not allowed' });
      }
    }
  }
  return out;
}

function runSchemaValidation(schema: unknown, value: unknown): SchemaCheckResult {
  if (!schema || (typeof schema !== 'object' && typeof schema !== 'function')) {
    return { success: true, data: value, fieldViolations: [] };
  }
  const s = schema as { safeParse?: (d: unknown) => { success: boolean; data?: unknown; error?: { issues?: Array<{ path?: unknown[]; message?: string }> } } };
  if (typeof s.safeParse === 'function') {
    const r = s.safeParse(value);
    if (r.success) return { success: true, data: r.data, fieldViolations: [] };
    const issues = r.error?.issues ?? [];
    const fieldViolations = issues.length > 0
      ? issues.map((i) => ({ path: Array.isArray(i.path) && i.path.length > 0 ? i.path.map(String).join('.') : '$', reason: String(i.message ?? 'schema validation failed') }))
      : [{ path: '$', reason: 'schema validation failed' }];
    return { success: false, fieldViolations };
  }
  const fieldViolations = validatePlainJsonSchema(schema as Record<string, any>, value);
  return { success: fieldViolations.length === 0, data: value, fieldViolations };
}

function inferComputeClass(capabilityId: string, hasUnitHost: boolean, inputComputeClass?: unknown, optsComputeClass?: unknown): string | undefined {
  if (typeof inputComputeClass === 'string' && inputComputeClass) return inputComputeClass;
  if (typeof optsComputeClass === 'string' && optsComputeClass) return optsComputeClass;
  const c = capabilityId.toLowerCase();
  if (c === 'compute.code.exec' || c.startsWith('compute.code')) return 'cpu_heavy';
  if (c.startsWith('compute.')) return 'cpu_heavy';
  if (hasUnitHost && (c.includes('asr') || c.includes('embed') || c.includes('transcribe'))) return 'light';
  return undefined;
}

export class CapabilityRegistry {
  readonly localNodeId: string;
  private readonly records = new Map<string, Map<string, CapabilityRecord>>();

  constructor(localNodeId = 'local') {
    this.localNodeId = localNodeId;
  }

  register(descriptor: Record<string, any> & { capabilityId: string }): CapabilityRecord {
    if (!descriptor || typeof descriptor.capabilityId !== 'string' || !descriptor.capabilityId.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Capability descriptor requires non-empty capabilityId');
    }
    const nodeId = typeof descriptor.nodeId === 'string' && descriptor.nodeId ? descriptor.nodeId : this.localNodeId;
    const rec: CapabilityRecord = { ...descriptor, capabilityId: descriptor.capabilityId, nodeId };
    let byNode = this.records.get(rec.capabilityId);
    if (!byNode) {
      byNode = new Map<string, CapabilityRecord>();
      this.records.set(rec.capabilityId, byNode);
    }
    byNode.set(nodeId, rec);
    return rec;
  }

  unregister(capabilityId: string, nodeId?: string): boolean {
    const byNode = this.records.get(capabilityId);
    if (!byNode) return false;
    if (nodeId !== undefined) {
      const deleted = byNode.delete(nodeId);
      if (byNode.size === 0) this.records.delete(capabilityId);
      return deleted;
    }
    this.records.delete(capabilityId);
    return true;
  }

  list(filter?: CapabilityListFilter): Array<Record<string, any>> {
    const out: Array<Record<string, any>> = [];
    for (const [capId, byNode] of this.records) {
      if (filter?.capabilityId && filter.capabilityId !== capId) continue;
      if (filter?.prefix && !capId.startsWith(filter.prefix)) continue;
      for (const [nodeId, rec] of byNode) {
        if (filter?.nodeId && filter.nodeId !== nodeId) continue;
        if (filter?.tag && !((rec.tags as unknown[]) ?? []).includes(filter.tag)) continue;
        const { handler: _handler, unitHost: _unitHost, ...rest } = rec;
        const serializable: Record<string, any> = {
          ...rest,
          deliveryClass: defaultDeliveryClass(capId, rec),
          coreTag: classifyCoreForCapability(capId),
        };
        out.push(serializable);
      }
    }
    out.sort((a, b) => a.capabilityId.localeCompare(b.capabilityId) || a.nodeId.localeCompare(b.nodeId));
    return out;
  }

  resolve(capabilityId: string, targetNodeId?: string): CapabilityRecord | undefined {
    const byNode = this.records.get(capabilityId);
    if (!byNode || byNode.size === 0) return undefined;
    if (targetNodeId && byNode.has(targetNodeId)) return byNode.get(targetNodeId);
    if (byNode.has(this.localNodeId)) return byNode.get(this.localNodeId);
    return byNode.values().next().value;
  }

  /** Resolve only an exact node registration (used for remote target checks). */
  resolveExact(capabilityId: string, nodeId: string): CapabilityRecord | undefined {
    return this.records.get(capabilityId)?.get(nodeId);
  }
}

export interface CapabilityGatewayOptions {
  registry: CapabilityRegistry;
  policy?: any;
  calc?: any;
  localNodeId: string;
  events?: any;
  strictMode?: boolean;
  fetchFn?: typeof fetch;
  energy?: any;
  /** 远端请求签名钩子（由 NodeRuntime 注入 RemoteCore 签名器）：返回附加到 HTTP 请求的 header 字典。 */
  signRemoteRequest?: (method: string, url: string, bodyObj: unknown) => Record<string, string>;
  resolveL2TlsOptions?: (endpointUrl: string, targetNodeId?: string) => Promise<Record<string, any> | undefined>;
}

export class CapabilityGateway {
  readonly registry: CapabilityRegistry;
  readonly policy?: any;
  calc?: any;
  readonly localNodeId: string;
  readonly events?: any;
  readonly strictMode: boolean;
  private readonly fetchFn: typeof fetch;
  energy?: any;
  signRemoteRequest?: (method: string, url: string, bodyObj: unknown) => Record<string, string>;
  resolveL2TlsOptions?: (endpointUrl: string, targetNodeId?: string) => Promise<Record<string, any> | undefined>;
  resolveL2EndpointForNode?: (nodeId: string) => string | undefined;
  private readonly activeMap = new Map<string, { capabilityId: string; coreTag: string; startedAt: number; count: number; targetNodeId?: string }>();
  private lastActivityFinishedAt = 0;
  private lastActivityCore: string | null = null;

  constructor(opts: CapabilityGatewayOptions) {
    if (!opts?.registry) throw new PigException('PIG_INVALID_ARGUMENT', 'CapabilityGateway requires registry');
    this.registry = opts.registry;
    this.policy = opts.policy;
    this.calc = opts.calc;
    this.localNodeId = opts.localNodeId;
    this.events = opts.events;
    this.strictMode = Boolean(opts.strictMode);
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.energy = opts.energy;
    this.signRemoteRequest = opts.signRemoteRequest;
  }

  /** 当前正在执行的能力及所属 Core（桌面 Pet 据此播放对应 Core 专属动作）。 */
  getActivity(): { busy: boolean; active: Array<{ capabilityId: string; coreTag: string; startedAt: number; elapsedMs: number; targetNodeId?: string }>; recentCore: string | null } {
    const now = Date.now();
    const active = [...this.activeMap.values()].map((a) => ({
      capabilityId: a.capabilityId, coreTag: a.coreTag, startedAt: a.startedAt, elapsedMs: now - a.startedAt, targetNodeId: a.targetNodeId,
    }));
    return { busy: active.length > 0, active, recentCore: active[0]?.coreTag ?? this.lastActivityCore };
  }

  private activityEnter(capabilityId: string, targetNodeId?: string): void {
    const prev = this.activeMap.get(capabilityId);
    if (prev) prev.count += 1;
    else this.activeMap.set(capabilityId, { capabilityId, coreTag: classifyCoreForCapability(capabilityId), startedAt: Date.now(), count: 1, targetNodeId });
  }

  private activityLeave(capabilityId: string): void {
    const cur = this.activeMap.get(capabilityId);
    if (!cur) return;
    cur.count -= 1;
    if (cur.count <= 0) {
      this.activeMap.delete(capabilityId);
      this.lastActivityFinishedAt = Date.now();
      this.lastActivityCore = cur.coreTag;
    }
  }

  private effectiveRisk(descriptor: CapabilityRecord, opts: InvokeOptions, input?: unknown): string {
    return mergeEffectiveRiskClass(descriptor, opts, input);
  }

  private shouldEvaluatePolicy(descriptor: CapabilityRecord, opts: InvokeOptions, input?: unknown): boolean {
    if (this.strictMode || opts.strictPolicy) return true;
    if (opts.permitTicket !== undefined && opts.permitTicket !== null) return true;
    if (Array.isArray(descriptor.requiredPermissions) && descriptor.requiredPermissions.length > 0) return true;
    if (this.policy && typeof this.policy.isPanicActive === 'function') {
      try { if (this.policy.isPanicActive()) return true; } catch { /* fall through */ }
    }
    if (this.effectiveRisk(descriptor, opts, input) !== 'read_only') return true;
    // 只读路径在具备 policy.authorize 时也交由 Policy 判定（拦截显式 forbid / panic），正常低风险只读由默认策略自动放行。
    if (this.policy && typeof this.policy.authorize === 'function') return true;
    return false;
  }

  private validateInputIfPresent(descriptor: CapabilityRecord | undefined, input: unknown): void {
    if (!descriptor?.inputSchema) return;
    const res = runSchemaValidation(descriptor.inputSchema, input);
    if (!res.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Capability ${descriptor.capabilityId} 输入参数不符合 Schema 约束`, {
        retryable: false,
        fieldViolations: res.fieldViolations,
        details: {
          capabilityId: descriptor.capabilityId,
          fieldViolations: res.fieldViolations,
          violations: res.fieldViolations,
        },
      });
    }
  }

  private async enforcePolicy(
    descriptor: CapabilityRecord,
    input: unknown,
    opts: InvokeOptions,
    flags?: { consumePermit?: boolean; deferPermitConsumption?: boolean },
  ): Promise<{ riskClass: string; auth?: Record<string, any>; permit?: Record<string, any>; permitDeferred?: boolean }> {
    const riskClass = this.effectiveRisk(descriptor, opts, input);
    if (!this.policy) return { riskClass };
    const shouldEval = this.shouldEvaluatePolicy(descriptor, opts, input);
    const isPanic = typeof this.policy.isPanicActive === 'function' ? Boolean(this.policy.isPanicActive()) : false;
    const inPanicWhitelist = PANIC_ALLOWED_ACTIONS.has(descriptor.capabilityId);

    if (!shouldEval || typeof this.policy.authorize !== 'function') {
      if (isPanic && !inPanicWhitelist) {
        throw new PigException('PIG_FORBIDDEN', '急停模式激活，能力调用被拒绝', {
          retryable: false,
          details: { decision: 'forbid', reason: 'panic_mode_active', capabilityId: descriptor.capabilityId },
        });
      }
      return { riskClass };
    }

    const caller = opts.caller;
    const principal = {
      type: caller?.principalType || caller?.type || (typeof caller === 'string' ? 'user' : 'core'),
      id: caller?.principalId || caller?.id || (typeof caller === 'string' ? caller : undefined) || 'runtime',
    };
    const taskId = opts.taskId ?? (typeof opts.context?.taskId === 'string' ? opts.context.taskId : undefined);
    const attemptId = opts.attemptId ?? (opts.context?.attemptId !== undefined ? String(opts.context.attemptId) : undefined);
    const sessionId = opts.sessionId ?? (typeof opts.context?.sessionId === 'string' ? opts.context.sessionId : undefined);
    const context: Record<string, unknown> = {
      ...(descriptor.cedarContext ?? {}),
      ...(opts.context && typeof opts.context === 'object' ? opts.context : {}),
      localNodeId: this.localNodeId,
      nodeId: opts.targetNodeId ?? descriptor.nodeId,
      targetNodeId: opts.targetNodeId ?? descriptor.nodeId,
      ...(taskId !== undefined ? { taskId } : {}),
      ...(attemptId !== undefined ? { attemptId } : {}),
      ...(sessionId !== undefined ? { sessionId } : {}),
    };

    const authReq: Record<string, unknown> = {
      principal,
      action: descriptor.capabilityId,
      resource: descriptor.resourceRef || descriptor.capabilityId,
      params: input,
      riskClass,
      context,
      expectedAud: opts.expectedAud ?? opts.aud ?? this.localNodeId,
      allowLocalBaseline: true,
    };
    if (opts.permitTicket !== undefined && opts.permitTicket !== null) {
      authReq.permitTicket = opts.permitTicket;
      if (flags?.consumePermit === false) {
        // 源端预检不核销 Once 票，也不在源端强制要求本地存在跨机签发的 Permit 行（最终执行端负责验签与原子核销）。
        authReq.skipPermitPrecheck = true;
      }
    }
    if (opts.aiAssessment !== undefined) authReq.aiAssessment = opts.aiAssessment;
    if (opts.reversible !== undefined) authReq.reversible = opts.reversible;
    if (opts.paramsContainUntrusted !== undefined) authReq.paramsContainUntrusted = opts.paramsContainUntrusted;

    const auth = await this.policy.authorize(authReq);
    const decision = String(auth?.decision ?? (auth?.allowed === true ? 'policy_allow' : 'forbid'));

    // 网关侧急停纵深防御：即便 policy mock 误放行，急停下非白名单动作仍强制拒绝。
    if (isPanic && !inPanicWhitelist && decision !== 'forbid') {
      throw new PigException('PIG_FORBIDDEN', '急停模式激活，能力调用被拒绝', {
        retryable: false,
        details: { decision: 'forbid', reason: 'panic_mode_active', capabilityId: descriptor.capabilityId },
      });
    }

    if (decision === 'forbid' || (auth && auth.allowed === false && decision !== 'require_approval')) {
      throw new PigException('PIG_FORBIDDEN', auth?.reason || '操作被权限策略拒绝', {
        retryable: false,
        details: {
          decision: 'forbid',
          reason: auth?.reason,
          capabilityId: descriptor.capabilityId,
          riskClass,
        },
      });
    }

    if (decision === 'require_approval') {
      if (opts.permitTicket !== undefined && opts.permitTicket !== null && flags?.consumePermit !== false) {
        if (flags?.deferPermitConsumption === true) return { riskClass, auth, permitDeferred: true };
        const permit = this.consumeTicket(opts.permitTicket, descriptor.capabilityId, input, opts, descriptor.resourceRef);
        return { riskClass, auth, ...(permit ? { permit } : {}) };
      }
      throw new PigException('PIG_FORBIDDEN', '该操作需要用户审批授权', {
        retryable: false,
        details: {
          decision: 'require_approval',
          capabilityId: descriptor.capabilityId,
          reason: auth?.reason ?? 'policy_require_approval',
          permissionRequest: {
            capability: descriptor.capabilityId,
            capabilityId: descriptor.capabilityId,
            action: descriptor.capabilityId,
            summary: `${descriptor.capabilityId} 申请执行高风险/外部副作用操作`,
            reason: auth?.reason ?? 'policy_require_approval',
            riskScore: auth?.riskScore,
            riskBand: auth?.riskBand,
            options: ['approve_once', 'approve_task', 'approve_persistent', 'deny'],
          },
        },
      });
    }

    // Allowed decision with an explicit permit ticket: consume Once ticket atomically at final executor only.
    if (opts.permitTicket !== undefined && opts.permitTicket !== null && flags?.consumePermit !== false && flags?.deferPermitConsumption === true) {
      return { riskClass, auth, permitDeferred: true };
    }
    const permit = (opts.permitTicket !== undefined && opts.permitTicket !== null && flags?.consumePermit !== false)
      ? this.consumeTicket(opts.permitTicket, descriptor.capabilityId, input, opts, descriptor.resourceRef)
      : undefined;
    return { riskClass, auth, ...(permit ? { permit } : {}) };
  }

  private consumeTicket(
    ticket: string | Record<string, unknown>,
    capabilityId: string,
    input: unknown,
    opts: InvokeOptions = {},
    resourceRef?: string,
  ): Record<string, any> | undefined {
    if (typeof this.policy?.consumePermit !== 'function') {
      throw new PigException('PIG_FORBIDDEN', 'PolicyEngine 不支持核销 Permit', { retryable: false });
    }
    const caller = opts.caller;
    const principalId = caller
      ? (caller.principalId || caller.id || (typeof caller === 'string' ? caller : undefined))
      : undefined;
    const principalFull = caller
      ? (typeof caller === 'string' ? caller : `${caller.principalType || caller.type || 'user'}:${caller.principalId || caller.id}`)
      : undefined;
    const taskId = opts.taskId ?? (typeof opts.context?.taskId === 'string' ? opts.context.taskId : undefined);
    const attemptId = opts.attemptId ?? (opts.context?.attemptId !== undefined ? String(opts.context.attemptId) : undefined);
    try {
      const consumed = this.policy.consumePermit(ticket, {
        action: capabilityId,
        params: input,
        ...(principalId !== undefined ? { principalId: String(principalId) } : {}),
        ...(principalFull !== undefined ? { principal: principalFull } : {}),
        aud: opts.aud ?? opts.executorId ?? this.localNodeId,
        ...(taskId !== undefined ? { taskId } : {}),
        ...(attemptId !== undefined ? { attemptId } : {}),
        ...(resourceRef !== undefined ? { resourceRef } : {}),
      });
      return (consumed as { permit?: Record<string, any> } | undefined)?.permit;
    } catch (err) {
      const pig = toPigException(err);
      if (pig.code === 'PIG_FORBIDDEN') throw pig;
      throw new PigException('PIG_FORBIDDEN', `Permit 核销失败：${pig.message}`, {
        retryable: false,
        cause: err,
        details: { capabilityId },
      });
    }
  }

  async invoke<T = unknown>(capabilityId: string, input: unknown = {}, opts: InvokeOptions = {}): Promise<T> {
    if (typeof capabilityId !== 'string' || !capabilityId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'invoke requires a non-empty capabilityId');
    }
    if (opts.signal?.aborted) {
      throw new PigException('PIG_CANCELLED', `Capability ${capabilityId} call aborted before start`, { retryable: false });
    }

    // Resolve local / matching node record; prefer targetNodeId exact match, else localNodeId.
    let record: CapabilityRecord | undefined;
    if (opts.targetNodeId) {
      record = this.registry.resolveExact(capabilityId, opts.targetNodeId);
    }
    record ??= this.registry.resolve(capabilityId);

    this.validateInputIfPresent(record, input);

    // Remote endpoint routing: explicit remote endpoint or placement-selected remote node.
    const isRemoteTarget =
      opts.targetNodeId !== undefined && opts.targetNodeId !== this.localNodeId &&
      record && record.nodeId !== this.localNodeId;

    if (record && (isRemoteTarget || (!this.hasLocalExecutor(record) && record.endpointUrl))) {
      if (record.endpointUrl) {
        // 远端分支先过源端本地策略/权限/急停检查，但 Once 票只在最终执行端原子核销一次。
        await this.enforcePolicy(record, input, opts, { consumePermit: false });
        this.activityEnter(capabilityId, opts.targetNodeId);
        try {
          return await this.invokeRemote(record.endpointUrl, capabilityId, input, opts);
        } finally {
          this.activityLeave(capabilityId);
        }
      }
    }

    // Explicit remote target with an auto-discovered L2 endpoint but no per-capability remote record:
    // dispatch to the target node's L2 RPC rather than silently executing on the local node.
    if (opts.targetNodeId && opts.targetNodeId !== this.localNodeId && (!record || record.nodeId !== opts.targetNodeId)) {
      const l2Url = this.resolveL2EndpointForNode?.(opts.targetNodeId);
      if (l2Url) {
        const remoteTargetRec: CapabilityRecord = { ...(record || { capabilityId }), nodeId: opts.targetNodeId, endpointUrl: l2Url };
        await this.enforcePolicy(remoteTargetRec, input, opts, { consumePermit: false });
        this.activityEnter(capabilityId, opts.targetNodeId);
        try {
          return await this.invokeRemote(l2Url, capabilityId, input, opts);
        } finally {
          this.activityLeave(capabilityId);
        }
      }
    }

    // 显式请求 Grid 调度（opts.preferRemote / input.preferRemote）：让 Calc 在参与调度的节点里选址
    if (this.hasLocalExecutor(record || ({} as any)) && (opts.preferRemote || (input as any)?.preferRemote) && this.calc?.scorePlacement) {
      let cands: any[] = [];
      try {
        const placement = await this.calc.scorePlacement({ capabilityId, ...(input as any) });
        cands = Array.isArray(placement?.candidates) ? placement.candidates : [];
      } catch { /* Calc 选址异常时回落本机执行 */ }
      for (const cand of cands) {
        const nid = cand?.nodeId ?? cand?.node?.nodeId;
        const url = cand?.endpointUrl ?? cand?.httpUrl ?? (nid ? this.registry.resolveExact(capabilityId, nid)?.endpointUrl : undefined);
        if (url && nid && nid !== this.localNodeId) {
          const remoteRec = this.registry.resolveExact(capabilityId, nid) ?? record!;
          this.validateInputIfPresent(remoteRec, input);
          await this.enforcePolicy(remoteRec, input, { ...opts, targetNodeId: nid }, { consumePermit: false });
          this.activityEnter(capabilityId, nid);
          try { return await this.invokeRemote(url, capabilityId, input, { ...opts, targetNodeId: nid }); }
          finally { this.activityLeave(capabilityId); }
        }
      }
    }

    if (!record || !this.hasLocalExecutor(record)) {
      // Try CalcCore placement to find another node hosting this capability.
      if (this.calc && typeof this.calc.scorePlacement === 'function') {
        let candidates: any[] = [];
        try {
          const placement = await this.calc.scorePlacement({ capabilityId });
          candidates = Array.isArray(placement?.candidates)
            ? placement.candidates
            : placement?.nodeId
              ? [placement]
              : Array.isArray(placement)
                ? placement
                : [];
        } catch (err) {
          if ((err as { code?: string })?.code === 'PIG_CAPABILITY_UNAVAILABLE') throw err;
        }
        for (const cand of candidates) {
          const nodeId = cand?.nodeId ?? cand?.node?.nodeId;
          if (!nodeId || nodeId === this.localNodeId) continue;
          const remoteRec =
            this.registry.resolveExact(capabilityId, nodeId) ?? this.registry.resolve(capabilityId, nodeId);
          const url = cand?.endpointUrl ?? cand?.httpUrl ?? remoteRec?.endpointUrl;
          if (url) {
            const policyDesc: CapabilityRecord = remoteRec ?? ({ capabilityId, nodeId } as CapabilityRecord);
            this.validateInputIfPresent(policyDesc, input);
            await this.enforcePolicy(policyDesc, input, { ...opts, targetNodeId: nodeId }, { consumePermit: false });
            return this.invokeRemote(url, capabilityId, input, { ...opts, targetNodeId: nodeId });
          }
        }
      }
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `能力未在本机或可达远端注册：${capabilityId}`, {
        details: { capabilityId, targetNodeId: opts.targetNodeId },
      });
    }

    // Local execution path: policy & permit gate (uniform regardless of handler vs unitHost).
    // Defer Once permit consumption until after the pre-execution energy gate so energy rejections do not burn Once tickets.
    const policyGate = await this.enforcePolicy(record, input, opts, { deferPermitConsumption: true });

    // 子进程 Unit / 显式声明需要能源检查的能力执行前查询 Energy 硬约束（不通过抛 PIG_ENERGY_CONSTRAINT，由 Workflow 接住转 paused_checkpoint）
    const energyComputeClass = inferComputeClass(capabilityId, Boolean(record.unitHost), (input as any)?.computeClass, opts.computeClass);
    if (this.energy && (record.unitHost || (record as any).checkEnergy === true || energyComputeClass !== undefined) && opts.skipEnergyCheck !== true) {
      const energyWh = (input as any)?.energyWhEstimate ?? (input as any)?.energyWh;
      const durationS = (input as any)?.durationS ?? (input as any)?.expectedDurationSec;
      if (typeof this.energy.assertEnergyAllowed === 'function') {
        await this.energy.assertEnergyAllowed({
          ...(typeof energyWh === 'number' ? { energyWh } : {}),
          ...(energyComputeClass ? { computeClass: energyComputeClass } : {}),
          ...(typeof durationS === 'number' ? { durationS } : {}),
        });
      } else if (typeof this.energy.getEnergyConstraint === 'function') {
        const ec = await this.energy.getEnergyConstraint({
          ...(typeof energyWh === 'number' ? { energyWh, taskEnergyWh: energyWh } : {}),
          ...(energyComputeClass ? { computeClass: energyComputeClass } : {}),
        });
        if (ec && ec.allowed === false) {
          throw new PigException('PIG_ENERGY_CONSTRAINT', '当前能源状态不允许执行该计算任务', { details: ec as any });
        }
      }
    }

    // Consume deferred permit atomically after energy gate passes and strictly before any handler/unit executes.
    if (policyGate.permitDeferred && opts.permitTicket !== undefined && opts.permitTicket !== null) {
      policyGate.permit = this.consumeTicket(opts.permitTicket, record.capabilityId, input, opts, record.resourceRef);
    }

    const startedAt = Date.now();
    this.activityEnter(capabilityId, opts.targetNodeId);
    try {
      const out = await this.executeLocal(record, input, opts, policyGate);
      if (record.outputSchema) {
        const parsed = runSchemaValidation(record.outputSchema, out);
        if (parsed.success) {
          this.emitInvoked(record, startedAt, true, undefined, opts);
          return (parsed.data !== undefined ? parsed.data : out) as T;
        }
        const strictOut = record.strictSchema === true || opts.strictSchema === true || (this.strictMode && record.strictSchema !== false);
        if (strictOut) {
          throw new PigException('PIG_SCHEMA_MISMATCH', `Capability ${record.capabilityId} output schema mismatch`, {
            retryable: false,
            details: { capabilityId: record.capabilityId, fieldViolations: parsed.fieldViolations },
          });
        }
      }
      this.emitInvoked(record, startedAt, true, undefined, opts);
      return out as T;
    } catch (err) {
      this.emitInvoked(record, startedAt, false, toPigException(err).code, opts);
      throw err;
    } finally {
      this.activityLeave(capabilityId);
    }
  }

  private emitInvoked(
    record: CapabilityRecord,
    startedAt: number,
    ok: boolean,
    errorCode: string | undefined,
    opts: InvokeOptions,
  ): void {
    if (opts.silent || !this.events || typeof this.events.publish !== 'function') return;
    try {
      this.events.publish({
        type: 'ai.pig.capability.invoked',
        source: 'runtime.capability-gateway',
        subject: record.capabilityId,
        data: {
          capabilityId: record.capabilityId,
          nodeId: record.nodeId,
          ok,
          durationMs: Date.now() - startedAt,
          ...(errorCode ? { errorCode } : {}),
        },
      });
    } catch {
      // Audit/event bus must never break capability execution.
    }
  }

  private hasLocalExecutor(record: CapabilityRecord): boolean {
    return typeof record.handler === 'function' || Boolean(record.unitHost);
  }

  private async executeLocal(
    record: CapabilityRecord,
    input: unknown,
    opts: InvokeOptions,
    policyGate?: { riskClass?: string; permit?: Record<string, any> },
  ): Promise<unknown> {
    const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? record.timeoutMs ?? 60_000));
    const controller = new AbortController();
    let timedOut = false;
    let timer: NodeJS.Timeout | undefined;
    const idempotencyKey =
      opts.idempotencyKey ??
      (typeof (input as Record<string, unknown> | null)?.idempotencyKey === 'string' ? String((input as Record<string, unknown>).idempotencyKey) : undefined);
    const fencingToken = opts.fencingToken ?? (input as Record<string, unknown> | null)?.fencingToken;
    const idempotent = this.effectiveRisk(record, opts, input) === 'read_only';

    const abortFromCaller = (): void => {
      try { controller.abort(opts.signal?.reason); } catch { controller.abort(); }
    };
    if (opts.signal?.aborted) abortFromCaller();
    if (opts.signal) opts.signal.addEventListener('abort', abortFromCaller, { once: true });

    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        timedOut = true;
        try { controller.abort(); } catch { /* ignore */ }
        reject(
          new PigException('PIG_TIMEOUT', `Capability ${record.capabilityId} timed out after ${timeoutMs}ms`, {
            details: { capabilityId: record.capabilityId, timeoutMs },
          }),
        );
      }, timeoutMs);
      timer.unref?.();
    });

    const execWork = async (): Promise<unknown> => {
      if (record.unitHost) {
        const unitOpts: { timeoutMs: number; signal: AbortSignal; idempotent: boolean; idempotencyKey?: string; fencingToken?: unknown } = {
          timeoutMs,
          signal: controller.signal,
          idempotent,
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          ...(fencingToken !== undefined ? { fencingToken } : {}),
        };
        const opId = opts.opId ?? record.hostOpId;
        if (typeof opId === 'string' && opId && opId !== 'run') {
          return record.unitHost.executeOp(opId, input, unitOpts);
        }
        return record.unitHost.execute(input, unitOpts);
      }
      if (typeof record.handler === 'function') {
        return record.handler(input, {
          signal: controller.signal,
          timeoutMs,
          caller: opts.caller,
          permitTicket: opts.permitTicket,
          localNodeId: this.localNodeId,
          nodeId: record.nodeId,
          idempotencyKey,
          fencingToken,
          taskId: opts.taskId,
          attemptId: opts.attemptId,
          ...(policyGate?.permit ? { permit: policyGate.permit } : {}),
        });
      }
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `No executor for ${record.capabilityId}`);
    };

    const abortPromise = new Promise<never>((_, reject) => {
      if (controller.signal.aborted) {
        reject(new PigException(timedOut ? 'PIG_TIMEOUT' : 'PIG_CANCELLED', `Capability ${record.capabilityId} call cancelled`, { retryable: false }));
        return;
      }
      controller.signal.addEventListener(
        'abort',
        () => {
          reject(
            new PigException(
              timedOut ? 'PIG_TIMEOUT' : 'PIG_CANCELLED',
              timedOut
                ? `Capability ${record.capabilityId} timed out after ${timeoutMs}ms`
                : `Capability ${record.capabilityId} call aborted by caller`,
              { retryable: timedOut, details: { timedOut } },
            ),
          );
        },
        { once: true },
      );
    });

    try {
      return await Promise.race([execWork(), timeoutPromise, abortPromise]);
    } finally {
      if (timer) clearTimeout(timer);
      if (opts.signal) opts.signal.removeEventListener('abort', abortFromCaller);
    }
  }

  private readonly h2Clients = new Map<string, H2RpcClient>();

  closeRemoteClients(): void {
    for (const c of this.h2Clients.values()) {
      try { c.close(); } catch { /* ignore */ }
    }
    this.h2Clients.clear();
  }

  private async invokeRemote(endpointUrl: string, capabilityId: string, input: unknown, opts: InvokeOptions): Promise<any> {
    const base = endpointUrl.replace(/\/+$/, '');
    // L2 HTTP/2 transport branch: h2:// / h2c:// (plaintext) and h2s:// / http2s:// (TLS pinned)
    if (/^(?:h2|h2c|http2|h2s|http2s):\/\//i.test(base)) {
      const scheme = (base.match(/^([a-z0-9]+):\/\//i)?.[1] || 'h2').toLowerCase();
      const isTlsScheme = scheme === 'h2s' || scheme === 'http2s';
      const httpOrigin = base.replace(/^(?:h2s|http2s|h2|h2c|http2):\/\//i, isTlsScheme ? 'https://' : 'http://');
      const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? 60_000));
      const clientKey = isTlsScheme ? `${httpOrigin}|${opts.targetNodeId || ''}` : httpOrigin;
      let client = this.h2Clients.get(clientKey);
      if (!client) {
        const tlsOpts = isTlsScheme
          ? (this.resolveL2TlsOptions ? await this.resolveL2TlsOptions(httpOrigin, opts.targetNodeId) : undefined)
          : undefined;
        client = new H2RpcClient(httpOrigin, {
          nodeId: this.localNodeId,
          timeoutMs,
          ...(isTlsScheme ? { tls: tlsOpts || {} } : {}),
          getAuthHeaders: (method: string, path: string, bodyObj?: unknown) =>
            this.signRemoteRequest ? this.signRemoteRequest(method, `${httpOrigin}${path}`, bodyObj) : {},
        } as any);
        this.h2Clients.set(clientKey, client);
      }
      try {
        return await client.rpc('capability.invoke', {
          capabilityId,
          input,
          targetNodeId: opts.targetNodeId,
          caller: opts.caller,
          permitTicket: opts.permitTicket,
          idempotencyKey: opts.idempotencyKey,
          fencingToken: opts.fencingToken,
          riskClass: opts.riskClass,
          taskId: opts.taskId,
          attemptId: opts.attemptId,
        }, {
          timeoutMs,
          signal: opts.signal,
          ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
          ...(opts.fencingToken !== undefined ? { fencingToken: opts.fencingToken } : {}),
        } as any);
      } catch (err) {
        if (err instanceof PigException) throw err;
        if (opts.signal?.aborted) throw new PigException('PIG_CANCELLED', `Remote capability ${capabilityId} call cancelled`, { retryable: false, cause: err });
        const pig = toPigException(err);
        if (pig.code !== 'PIG_INTERNAL') throw pig;
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `L2 HTTP/2 remote call failed: ${(err as Error)?.message || String(err)}`, { cause: err });
      }
    }
    const controller = new AbortController();
    const timeoutMs = Math.max(1, Number(opts.timeoutMs ?? 60_000));
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const onAbort = (): void => controller.abort();
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const bodyObj = {
          capabilityId,
          input,
          targetNodeId: opts.targetNodeId,
          caller: opts.caller,
          permitTicket: opts.permitTicket,
          timeoutMs,
          idempotencyKey: opts.idempotencyKey,
          fencingToken: opts.fencingToken,
          riskClass: opts.riskClass,
          taskId: opts.taskId,
          attemptId: opts.attemptId,
        };
        const extraHeaders = this.signRemoteRequest ? this.signRemoteRequest('POST', `${base}/v1/capabilities/invoke`, bodyObj) : {};
      const headers: Record<string, string> = { 'content-type': 'application/json', ...extraHeaders };
      if (opts.idempotencyKey !== undefined) headers['idempotency-key'] = String(opts.idempotencyKey);
      const res = await this.fetchFn(`${base}/v1/capabilities/invoke`, {
        method: 'POST',
        headers,
        body: JSON.stringify(bodyObj),
        signal: controller.signal,
      });
      const body = (await res.json().catch(() => ({}))) as Record<string, any>;
      if (!res.ok || body.ok === false) {
        const errCode = body.error?.code || (res.status === 403 ? 'PIG_FORBIDDEN' : 'PIG_UPSTREAM_ERROR');
        throw new PigException(errCode, body.error?.message || `Remote capability ${capabilityId} failed (${res.status})`, {
          ...(typeof body.error?.retryable === 'boolean' ? { retryable: body.error.retryable } : {}),
          ...(Array.isArray(body.error?.fieldViolations) ? { fieldViolations: body.error.fieldViolations } : {}),
          details: body.error?.details ?? body.error,
        });
      }
      return body.result;
    } catch (err) {
      if (err instanceof PigException) throw err;
      if (opts.signal?.aborted) {
        throw new PigException('PIG_CANCELLED', `Remote capability ${capabilityId} call cancelled`, { retryable: false, cause: err });
      }
      if (controller.signal.aborted) {
        throw new PigException('PIG_TIMEOUT', `Remote capability ${capabilityId} timed out after ${timeoutMs}ms`, { cause: err });
      }
      const pig = toPigException(err);
      if (pig.code !== 'PIG_INTERNAL') throw pig;
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `Remote capability call failed: ${(err as Error)?.message || String(err)}`, {
        cause: err,
      });
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    }
  }
}
