import { z } from 'zod';
import { PigException } from '@pig/contract';

/** Canonical 18 Core IDs from PLAN §2.3 (core-inspector table). */
export const KNOWN_CORE_IDS = [
  'setup', 'remote', 'provider', 'calc', 'energy', 'agent', 'analysis', 'chat', 'memory',
  'evolution', 'data', 'search', 'workflow', 'routine', 'life', 'display', 'pet', 'camera',
] as const;

export const DeploymentModeSchema = z.enum(['standalone', 'local_grid', 'federated', 'replicated']);
export type DeploymentMode = z.infer<typeof DeploymentModeSchema>;

const SafeTokenSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9_.:@/-]+$/, 'must be non-empty safe identifier without whitespace');

export const DeploymentPolicySchema = z.object({
  mode: DeploymentModeSchema,
  enabledCoreIds: z.array(z.string()).min(1).max(18),
  defaultUnitIds: z.array(SafeTokenSchema).max(64),
  defaultModelIds: z.array(SafeTokenSchema).max(32),
  dataReplicaCount: z.number().int().min(1).max(16),
  autoInstallAllowlist: z.array(SafeTokenSchema).max(128),
  allowNetworkAutoInstall: z.boolean(),
  energyPolicy: z.object({
    reservePercent: z.number().min(0.05).max(0.8),
    preferLocalCompute: z.boolean(),
    minBatteryPercentForCompute: z.number().min(0).max(100),
  }),
});

export type DeploymentPolicy = z.infer<typeof DeploymentPolicySchema>;

/**
 * ADR-0040/0042: positive allowlist of vertical ASR/Embedding model IDs only.
 * Weight file names and general LLM model names never match this allowlist by construction.
 */
export function isAllowedVerticalModelId(id: string): boolean {
  return typeof id === 'string' && /^(?:Xenova\/bge-m3|bge-m3|bge-[a-z0-9-]+|paraformer[a-z0-9_-]*|sherpa-onnx[-/a-z0-9_]*)$/i.test(id);
}

export function getDefaultDeploymentPolicy(mode: DeploymentMode): DeploymentPolicy {
  switch (mode) {
    case 'local_grid':
      return {
        mode,
        enabledCoreIds: [...KNOWN_CORE_IDS],
        defaultUnitIds: [],
        defaultModelIds: [],
        dataReplicaCount: 2,
        autoInstallAllowlist: [],
        allowNetworkAutoInstall: false,
        energyPolicy: { reservePercent: 0.2, preferLocalCompute: true, minBatteryPercentForCompute: 15 },
      };
    case 'federated':
      return {
        mode,
        enabledCoreIds: [...KNOWN_CORE_IDS],
        defaultUnitIds: [],
        defaultModelIds: [],
        dataReplicaCount: 2,
        autoInstallAllowlist: [],
        allowNetworkAutoInstall: false,
        energyPolicy: { reservePercent: 0.2, preferLocalCompute: false, minBatteryPercentForCompute: 15 },
      };
    case 'replicated':
      return {
        mode,
        enabledCoreIds: [...KNOWN_CORE_IDS],
        defaultUnitIds: [],
        defaultModelIds: [],
        dataReplicaCount: 3,
        autoInstallAllowlist: [],
        allowNetworkAutoInstall: false,
        energyPolicy: { reservePercent: 0.25, preferLocalCompute: true, minBatteryPercentForCompute: 20 },
      };
    case 'standalone':
    default:
      return {
        mode: 'standalone',
        enabledCoreIds: [...KNOWN_CORE_IDS],
        defaultUnitIds: [],
        defaultModelIds: [],
        dataReplicaCount: 1,
        autoInstallAllowlist: [],
        allowNetworkAutoInstall: false,
        energyPolicy: { reservePercent: 0.2, preferLocalCompute: true, minBatteryPercentForCompute: 10 },
      };
  }
}

function invalid(msg: string): never {
  throw new PigException('PIG_INVALID_ARGUMENT', `Invalid deployment policy: ${msg}`, { retryable: false });
}

export function resolveDeploymentPolicy(input: unknown): DeploymentPolicy {
  if (!input || typeof input !== 'object' || Array.isArray(input)) invalid('policy input must be an object');
  const raw = input as Record<string, unknown>;
  const modeParsed = DeploymentModeSchema.safeParse(raw.mode ?? 'standalone');
  if (!modeParsed.success) invalid(`unsupported mode ${String(raw.mode)}`);
  const mode = modeParsed.data;
  const base = getDefaultDeploymentPolicy(mode);
  const merged = {
    ...base,
    ...raw,
    mode,
    energyPolicy: {
      ...base.energyPolicy,
      ...((raw.energyPolicy && typeof raw.energyPolicy === 'object' && !Array.isArray(raw.energyPolicy)) ? raw.energyPolicy as Record<string, unknown> : {}),
    },
  };
  const parsed = DeploymentPolicySchema.safeParse(merged);
  if (!parsed.success) invalid(parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ').slice(0, 300));
  const p = parsed.data;

  const ids = new Set<string>();
  for (const cid of p.enabledCoreIds) {
    if (!(KNOWN_CORE_IDS as readonly string[]).includes(cid)) invalid(`unknown Core id '${cid}' (not in canonical 18 Cores)`);
    if (ids.has(cid)) invalid(`duplicate Core id '${cid}'`);
    ids.add(cid);
  }
  // PLAN §2.3 #5: Energy Core local autonomous instance mandatory on every Node.
  if (!ids.has('energy')) invalid("enabledCoreIds must include 'energy' (local autonomous Energy Core instance is mandatory)");

  for (const pkg of p.autoInstallAllowlist) {
    if (pkg.includes('..') || pkg.startsWith('/')) invalid(`autoInstallAllowlist entry must be a package id, not a path: '${pkg}'`);
  }

  if (p.mode === 'standalone') {
    if (p.dataReplicaCount !== 1) invalid('standalone mode requires dataReplicaCount === 1 (single node cannot provide cross-node data replicas)');
    if (p.allowNetworkAutoInstall) invalid('standalone mode forbids allowNetworkAutoInstall=true (standalone offline auto-install cannot use network)');
  }
  if (p.mode === 'replicated' && p.dataReplicaCount < 2) {
    invalid('replicated mode requires dataReplicaCount >= 2');
  }

  for (const m of p.defaultModelIds) {
    if (!isAllowedVerticalModelId(m)) {
      invalid(`defaultModelIds entry '${m}' is not an allowed local vertical ASR/Embedding model (ADR-0040 vertical-only local model allowlist)`);
    }
  }

  return p;
}

export function isCoreEnabledInPolicy(policy: DeploymentPolicy, coreId: string): boolean {
  return policy.enabledCoreIds.includes(coreId);
}

export function evaluateAutoInstallPermission(
  policy: DeploymentPolicy,
  packageId: string,
  opts?: { requiresNetwork?: boolean },
): { allowed: boolean; reason: string } {
  if (!packageId || !policy.autoInstallAllowlist.includes(packageId)) {
    return { allowed: false, reason: 'package_not_in_auto_install_allowlist' };
  }
  if (opts?.requiresNetwork === true && !policy.allowNetworkAutoInstall) {
    return { allowed: false, reason: 'network_auto_install_disabled_by_policy' };
  }
  if (policy.mode === 'standalone' && opts?.requiresNetwork === true) {
    return { allowed: false, reason: 'standalone_network_auto_install_forbidden' };
  }
  return { allowed: true, reason: 'allowed_by_deployment_policy' };
}

export interface DeploymentPluginPlanItem {
  pluginId: string;
  permittedByPolicy: boolean;
  plannedAction: 'enable_or_install_bundled' | 'skip_denied_by_policy';
  reason: string;
}

export interface NamespaceReplicaPlanItem {
  namespace: string;
  exists: boolean;
  targetReplicaCount: number;
  currentNsReplicaCount: number | null;
  plannedAction: 'already_matches' | 'set_namespace_replica_count';
  reason: string;
}

/** Pure planner for applying policy.dataReplicaCount to explicit DataCore namespaces (namespace default level). */
export function planNamespaceReplicaPolicies(
  targetReplicaCount: number,
  items: Array<{ namespace: string; exists: boolean; currentNsReplicaCount: number | null }>,
): NamespaceReplicaPlanItem[] {
  if (!Number.isInteger(targetReplicaCount) || targetReplicaCount < 1 || targetReplicaCount > 16) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'targetReplicaCount must be an integer in 1..16', { retryable: false });
  }
  return items.map((it) => {
    const currentNsReplicaCount = typeof it.currentNsReplicaCount === 'number' ? it.currentNsReplicaCount : null;
    const already = it.exists === true && currentNsReplicaCount === targetReplicaCount;
    return {
      namespace: String(it.namespace),
      exists: it.exists === true,
      targetReplicaCount,
      currentNsReplicaCount,
      plannedAction: already ? 'already_matches' : 'set_namespace_replica_count',
      reason: already
        ? 'namespace_policy_replica_count_already_matches'
        : (it.exists ? 'will_set_namespace_default_replica_count_dir_and_object_overrides_still_apply' : 'namespace_does_not_exist_yet_will_be_created_on_apply'),
    };
  });
}

export const BUNDLED_UNIT_PACKAGE_IDS = [
  '@pig/unit-code-exec',
  '@pig/unit-ocr-contract',
  '@pig/unit-power-pc',
  '@pig/unit-embedding-bge',
  '@pig/unit-asr-paraformer',
] as const;

/** Map a deployment defaultModelIds entry to local ModelStore catalog modelKeys WITHOUT cross-model aliasing (bge-m3 never maps bge-small-en). */
export function mapDeploymentModelIdToCatalogKeys(modelId: string, catalogKeys: string[]): string[] {
  if (typeof modelId !== 'string' || !modelId.trim()) return [];
  const id = modelId.trim();
  if (catalogKeys.includes(id)) return [id];
  const m = id.toLowerCase();
  if (m === 'bge-m3' || m === 'xenova/bge-m3') {
    return catalogKeys.filter((k) => k.toLowerCase().includes('bge-m3'));
  }
  if (m === 'paraformer' || m === 'paraformer-zh-int8' || m === 'asr-paraformer-zh-int8') {
    return catalogKeys.filter((k) => k.toLowerCase().includes('paraformer'));
  }
  return [];
}

export interface DeploymentUnitPlanItem {
  unitId: string;
  bundled: boolean;
  /** null = caller did not probe local presence (never guessed true). */
  present: boolean | null;
  permittedByPolicy: boolean;
  plannedAction: 'already_present_noop' | 'plan_local_bundled_unit_config' | 'plan_external_unit_install' | 'skip_denied_by_policy';
  reason: string;
}

export interface DeploymentPlan {
  plugins: DeploymentPluginPlanItem[];
  modelPresence: Array<{ modelId: string; present: boolean | null }>;
  units: DeploymentUnitPlanItem[];
  informationalCoreExclusions: string[];
  notes: string[];
}

/** Pure deterministic plan builder — never performs I/O, downloads weights or installs unit packages. */
export function planDeploymentActions(
  policy: DeploymentPolicy,
  opts?: { candidatePluginIds?: string[]; presentModelIds?: string[]; presentUnitIds?: string[] },
): DeploymentPlan {
  const candidates = opts?.candidatePluginIds
    ? [...new Set(opts.candidatePluginIds.map(String))]
    : [...policy.autoInstallAllowlist];
  const plugins: DeploymentPluginPlanItem[] = candidates.map((pluginId) => {
    const perm = evaluateAutoInstallPermission(policy, pluginId, { requiresNetwork: false });
    return {
      pluginId,
      permittedByPolicy: perm.allowed,
      plannedAction: perm.allowed ? 'enable_or_install_bundled' : 'skip_denied_by_policy',
      reason: perm.reason,
    };
  });
  const presentSet = opts?.presentModelIds ? new Set(opts.presentModelIds) : null;
  const unitPresentSet = opts?.presentUnitIds ? new Set(opts.presentUnitIds) : null;
  const units: DeploymentUnitPlanItem[] = [...new Set(policy.defaultUnitIds.map(String))].map((unitId) => {
    const bundled = (BUNDLED_UNIT_PACKAGE_IDS as readonly string[]).includes(unitId);
    const present = unitPresentSet ? unitPresentSet.has(unitId) : null;
    if (present === true) {
      return { unitId, bundled, present, permittedByPolicy: true, plannedAction: 'already_present_noop', reason: 'unit_already_present_locally_no_install_required' };
    }
    if (bundled) {
      return { unitId, bundled, present, permittedByPolicy: true, plannedAction: 'plan_local_bundled_unit_config', reason: 'bundled_local_unit_needs_config_enablement_not_package_download' };
    }
    const perm = evaluateAutoInstallPermission(policy, unitId, { requiresNetwork: true });
    if (!perm.allowed) {
      return { unitId, bundled, present, permittedByPolicy: false, plannedAction: 'skip_denied_by_policy', reason: perm.reason };
    }
    return { unitId, bundled, present, permittedByPolicy: true, plannedAction: 'plan_external_unit_install', reason: perm.reason };
  });
  return {
    plugins,
    modelPresence: policy.defaultModelIds.map((modelId) => ({
      modelId,
      present: presentSet ? presentSet.has(modelId) : null, // null = not probed/unknown, never guessed
    })),
    units,
    informationalCoreExclusions: KNOWN_CORE_IDS.filter((c) => !policy.enabledCoreIds.includes(c)),
    notes: [
      'ensureEnabled only resolves bundled local plugins (requiresNetwork=false); network packages are never downloaded by this planner.',
      'defaultModelIds presence is reported only when measured; model weights are never auto-downloaded.',
      'informationalCoreExclusions is informational only: live Core instances are not stopped or started by this plan.',
      'units plan is informational only: bundled unit config enablement is not auto-applied and external unit packages are never auto-downloaded by applyDeploymentPolicy.',
    ],
  };
}
