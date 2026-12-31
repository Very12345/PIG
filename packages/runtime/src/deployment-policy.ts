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

export interface DeploymentPlan {
  plugins: DeploymentPluginPlanItem[];
  modelPresence: Array<{ modelId: string; present: boolean | null }>;
  informationalCoreExclusions: string[];
  notes: string[];
}

/** Pure deterministic plan builder — never performs I/O or installs anything. */
export function planDeploymentActions(
  policy: DeploymentPolicy,
  opts?: { candidatePluginIds?: string[]; presentModelIds?: string[] },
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
  return {
    plugins,
    modelPresence: policy.defaultModelIds.map((modelId) => ({
      modelId,
      present: presentSet ? presentSet.has(modelId) : null, // null = not probed/unknown, never guessed
    })),
    informationalCoreExclusions: KNOWN_CORE_IDS.filter((c) => !policy.enabledCoreIds.includes(c)),
    notes: [
      'ensureEnabled only resolves bundled local plugins (requiresNetwork=false); network packages are never downloaded by this planner.',
      'defaultModelIds presence is reported only when measured; model weights are never auto-downloaded.',
      'informationalCoreExclusions is informational only: live Core instances are not stopped or started by this plan.',
    ],
  };
}
