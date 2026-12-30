export const MATRIX_12_ITEMS = [
  { key: 'trigger', label: '触发方式' },
  { key: 'context', label: '需要的上下文' },
  { key: 'capabilities', label: '能力需求' },
  { key: 'coreUnitDeps', label: 'Core 和 Unit 依赖' },
  { key: 'connector', label: 'Connector' },
  { key: 'platformNode', label: '平台与 Node 要求' },
  { key: 'permission', label: '权限' },
  { key: 'executionChain', label: '正常执行链' },
  { key: 'offlineDegradation', label: '离线降级' },
  { key: 'energyBudget', label: '能源预算' },
  { key: 'recovery', label: '恢复机制' },
  { key: 'verifiableCriteria', label: '可验证的验收标准' },
] as const;

export type MatrixItemStatus = 'verified' | 'partial' | 'fixture' | 'missing_external' | 'unverified';

export interface MatrixAcceptanceItem {
  key: string;
  label: string;
  status: MatrixItemStatus;
  evidence?: string;
  reason?: string;
}

export interface MatrixAcceptanceSummary {
  matrixReady: boolean;
  evidenceComplete: boolean;
  missingEvidence: string[];
  verifiedCount: number;
  totalItems: 12;
  items: MatrixAcceptanceItem[];
  note: string;
}

export interface FaultInjectionEvidence {
  scenarioId: number;
  method: 'fault_injection' | 'simulated' | 'fixture';
  passed: boolean;
  verifiedAtMs: number;
  checks: Array<{ name: string; ok: boolean; detail?: string }>;
  summary?: string;
}

function evalFaultEvidence(
  ev: FaultInjectionEvidence | undefined,
  expectedScenarioId: number,
  itemKey: 'offlineDegradation' | 'energyBudget' | 'recovery',
): { status: MatrixItemStatus; evidence?: string; reason?: string } | null {
  if (!ev) return null;
  const fresh = Number.isFinite(ev.verifiedAtMs) && Math.abs(Date.now() - ev.verifiedAtMs) <= 30 * 60_000;
  const checksOk = Array.isArray(ev.checks) && ev.checks.length >= 2 && ev.checks.every((c) => c && c.ok === true);
  const energyCheckPresent = itemKey !== 'energyBudget' || (Array.isArray(ev.checks) && ev.checks.some((c) => /low_battery|battery|soc/i.test(String(c.name))));
  const ok = ev.method === 'fault_injection' && ev.passed === true && ev.scenarioId === expectedScenarioId && fresh && checksOk && energyCheckPresent;
  if (ok) {
    const names = ev.checks.map((c) => c.name).join(', ');
    return {
      status: 'verified',
      evidence: `真实故障注入探针通过（method=fault_injection, scenarioId=${ev.scenarioId}, checks=[${names}]）：${ev.summary || '全部注入检查通过'}`.slice(0, 500),
    };
  }
  return {
    status: 'unverified',
    reason: `故障注入证据未达 verified 标准（passed=${ev.passed}, method=${ev.method}, scenarioMatch=${ev.scenarioId === expectedScenarioId}, fresh=${fresh}, checksOk=${checksOk}）`,
  };
}

export function computeMatrixAcceptance(input: {
  scenarioId: number;
  status: string;
  bridgeMode: string;
  runId: string;
  stepsTrace: Array<{ status?: string; mockOrFixture?: boolean; capabilityId?: string; outputSummary?: string; output?: any }>;
  resultObjectRef?: string;
  archiveFailed?: boolean;
  missingParams: string[];
  mockUsed: string[];
  nonFullReasons: string[];
  policyAuditCount: number;
  faultEvidence?: {
    offlineDegradation?: FaultInjectionEvidence;
    energyBudget?: FaultInjectionEvidence;
    recovery?: FaultInjectionEvidence;
  };
}): MatrixAcceptanceSummary {
  const items: MatrixAcceptanceItem[] = [];
  const hasMock = input.mockUsed.length > 0 || input.stepsTrace.some((s) => s.mockOrFixture === true);
  const hasNonFullStep = input.stepsTrace.some((s) => ['partial', 'skipped', 'failed', 'paused_input_required'].includes(String(s.status || '')));
  const missingParams = input.missingParams || [];
  const hasObjRef = typeof input.resultObjectRef === 'string' && input.resultObjectRef.startsWith('pig://') && !input.archiveFailed;
  const hasTrace = Boolean(input.runId) && input.stepsTrace.length > 0;
  const hasSnapshotEvidence = input.stepsTrace.some((s) => /snapshot[_-]?(?:id|ref)?\s*[:=]/i.test(String(s.outputSummary || '')) || Boolean(s.output?.snapshotRef || s.output?.snapshotId));

  const missingEvidence: string[] = [];
  if (!hasTrace) missingEvidence.push('日志 traceId/步骤 trace');
  if (input.policyAuditCount <= 0) missingEvidence.push('权限判定审计记录（本次窗口 audit_log=0）');
  if (!hasSnapshotEvidence) missingEvidence.push('Context Snapshot 快照引用');
  if (!hasObjRef) missingEvidence.push('输出文件 ObjectRef（pig://）');
  const evidenceComplete = missingEvidence.length === 0;

  const externalConnectorScenario = [1, 2, 3, 4, 7, 9, 10, 11, 12, 13].includes(input.scenarioId) || missingParams.length > 0;

  items.push({
    key: 'trigger', label: '触发方式',
    status: hasTrace ? 'verified' : 'partial',
    ...(hasTrace ? { evidence: `runId=${input.runId}，步骤 trace ${input.stepsTrace.length} 条` } : { reason: '无步骤 trace 证据' }),
  });
  items.push({
    key: 'context', label: '需要的上下文',
    status: missingParams.length > 0 ? 'partial' : hasSnapshotEvidence ? 'verified' : 'partial',
    reason: missingParams.length > 0 ? `存在未补外部输入参数：${missingParams.join('、')}` : hasSnapshotEvidence ? undefined : '本次未采集到显式 Context Snapshot 引用',
  });
  items.push({
    key: 'capabilities', label: '能力需求',
    status: input.status === 'succeeded' && !hasNonFullStep ? (hasMock ? 'fixture' : 'verified') : 'partial',
    ...(hasMock ? { reason: '部分能力由 fixture/mock 替代' } : input.status !== 'succeeded' ? { reason: `执行汇总状态 ${input.status}` } : {}),
  });
  items.push({
    key: 'coreUnitDeps', label: 'Core 和 Unit 依赖',
    status: hasMock ? 'fixture' : input.status === 'succeeded' && !hasNonFullStep ? 'verified' : 'partial',
    ...(hasMock ? { reason: '含模拟/夹具依赖替代真实外部 Unit' } : {}),
  });
  items.push({
    key: 'connector', label: 'Connector',
    status: missingParams.length > 0 ? 'missing_external' : externalConnectorScenario && hasMock ? 'fixture' : !externalConnectorScenario ? 'verified' : (input.status === 'succeeded' ? 'verified' : 'partial'),
    ...(missingParams.length > 0 ? { reason: `缺真实外部 Connector 参数：${missingParams.join('、')}` } : hasMock && externalConnectorScenario ? { reason: '外部平台由本地模拟/fixture 代替真实 Connector' } : !externalConnectorScenario ? { evidence: '纯内部能力场景，无外部平台 Connector 必需依赖' } : {}),
  });
  // Platform/Node: surface simulated presentation or local-only fallback honestly
  const simulatedPlatformStep = input.stepsTrace.some((s) => /simulated|presentReceiptVerified=false|本机内存事件自读/i.test(String(s.outputSummary || '')));
  items.push({
    key: 'platformNode', label: '平台与 Node 要求',
    status: simulatedPlatformStep ? 'partial' : (input.status === 'succeeded' ? 'verified' : 'partial'),
    ...(simulatedPlatformStep ? { reason: '目标平台/设备环节未获真实远端回执，使用了本机预览或模拟路径（simulated）' } : {}),
  });
  items.push({
    key: 'permission', label: '权限',
    status: input.policyAuditCount > 0 ? 'verified' : 'unverified',
    ...(input.policyAuditCount > 0 ? { evidence: `本次运行窗口内 audit_log 权限判定记录 ${input.policyAuditCount} 条` } : { reason: '未查到本次运行窗口内的权限判定审计记录' }),
  });
  items.push({
    key: 'executionChain', label: '正常执行链',
    status: input.status === 'succeeded' && input.bridgeMode === 'autonomous_full' ? 'verified' : hasMock && input.status === 'succeeded' ? 'fixture' : 'partial',
    ...(input.bridgeMode === 'autonomous_full' && input.status === 'succeeded' ? { evidence: 'bridgeMode=autonomous_full 且 status=succeeded' } : { reason: `status=${input.status} bridgeMode=${input.bridgeMode}` }),
  });
  const offlineFault = evalFaultEvidence(input.faultEvidence?.offlineDegradation, input.scenarioId, 'offlineDegradation');
  items.push(offlineFault
    ? { key: 'offlineDegradation', label: '离线降级', ...offlineFault }
    : {
        key: 'offlineDegradation', label: '离线降级',
        status: 'unverified',
        reason: '本次为单环境运行，未执行 Internet Offline（断外网）/ Standalone Offline（断网+35%低电）故障注入矩阵回归',
      });
  const hasEnergyPreflight = input.stepsTrace.some((s) => /preflight|energy|power/i.test(String(s.capabilityId || '') + ' ' + String(s.outputSummary || '')));
  const energyFault = evalFaultEvidence(input.faultEvidence?.energyBudget, input.scenarioId, 'energyBudget');
  items.push(energyFault
    ? { key: 'energyBudget', label: '能源预算', ...energyFault }
    : {
        key: 'energyBudget', label: '能源预算',
        status: hasEnergyPreflight ? 'partial' : 'unverified',
        reason: hasEnergyPreflight ? '仅经过启动预检/电源快照检查，未做 35% 低电预算扣减与三步离线能源矩阵验证' : '未在 trace 中核验到本次能源预算账本扣减与低电验证记录',
      });
  const recoveryFault = evalFaultEvidence(input.faultEvidence?.recovery, input.scenarioId, 'recovery');
  items.push(recoveryFault
    ? { key: 'recovery', label: '恢复机制', ...recoveryFault }
    : {
        key: 'recovery', label: '恢复机制',
        status: 'unverified',
        reason: '本次未执行外部依赖故障注入（Connector 超时/登录过期/页面结构变更）以验证恢复不丢数据、不重复外发',
      });
  const verifiedBeforeLast = items.filter(i => i.status === 'verified').length;
  const lastOk = verifiedBeforeLast === 11 && evidenceComplete;
  items.push({
    key: 'verifiableCriteria', label: '可验证的验收标准',
    status: lastOk ? 'verified' : 'partial',
    reason: lastOk ? undefined : `仅 ${verifiedBeforeLast}/11 项前置项 verified${evidenceComplete ? '' : `，且四类证据缺 ${missingEvidence.length} 项`}；需 12 项逐项证据齐全才算矩阵达标`,
  });

  const verifiedCount = items.filter(i => i.status === 'verified').length;
  const matrixReady = items.every(i => i.status === 'verified');
  return {
    matrixReady,
    evidenceComplete,
    missingEvidence,
    verifiedCount,
    totalItems: 12,
    items,
    note: 'bridgeMode/autonomous_full 仅表示本次内部步骤无夹具执行成功；matrixReady 仅在矩阵 12 项全部 verified（含离线降级与恢复故障注入证据）且四类证据齐全时为 true。',
  };
}
