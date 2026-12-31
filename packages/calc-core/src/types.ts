import type { DataFlowClass } from '@pig/contract';

export interface CapabilityDescriptor {
  capabilityId: string;
  version?: string;
  owner?: unknown;
  nodeId?: string;
  computeProfile?: {
    cpuThreadsDefault?: number;
    estimatedRamMb?: number;
    loadWattsHint?: number;
    computeClass?: string;
    [key: string]: unknown;
  };
  networkDependency?: 'offline_capable' | 'online_optional' | 'online_only' | string;
  requiredPermissions?: string[];
  partitionPolicy?: string;
  modelReady?: boolean;
  estimatedRamMb?: number;
  labels?: Record<string, unknown>;
  unitId?: string;
  [key: string]: any;
}

export interface NodeMeta {
  online?: boolean;
  wanReachable?: boolean;
  reachable?: boolean;
  userActiveNow?: boolean;
  isOwnedNode?: boolean;
  powerSnapshot?: any;
  labels?: Record<string, unknown>;
  [key: string]: any;
}

export interface PlacementRequest {
  capabilityId: string;
  taskId?: string;
  computeProfile?: {
    expectedDurationSec?: number;
    computeClass?: string;
    memoryMb?: number;
    dataSizeMb?: number;
    [key: string]: unknown;
  };
  offlineRequirement?: 'must_offline' | 'offline_preferred' | 'online_required' | string;
  offlineMode?: 'online' | 'internet_offline' | 'grid_partition' | 'standalone' | string;
  wanReachable?: boolean;
  reachableNodeIds?: string[];
  requiredLabels?: Record<string, unknown>;
  dataFlow?: DataFlowClass | string;
  priorityAutoTask?: boolean;
  userInteractive?: boolean;
  deadline?: string;
  userPreference?: 'local_first' | 'lan_prefer' | 'remote_prefer' | string;
  /** Opt-in policy preference: prefer local node unless explicit userPreference overrides it. */
  preferLocalCompute?: boolean;
  /** Opt-in policy minimum battery percent for non-AC candidate nodes (AC exempt; unknown soc not guessed). Omitted = no filter. */
  minBatteryPercentForCompute?: number;
  energyWhEstimate?: number;
  enableAiTieBreak?: boolean;
  interactive?: boolean;
  taskPriority?: string;
  allowEmergencyReserve?: boolean;
  userForced?: boolean;
  userAuthorized?: boolean;
  userAuthorizedForce?: boolean;
  allowUserDeviceDuringActive?: boolean;
  budgetWh?: number;
  maxEnergyWh?: number;
  [key: string]: unknown;
}

export interface PlacementCandidateScore {
  nodeId: string;
  score: number;
  cost: number;
  priorityTier: number;
  reasons: string[];
  endpointUrl?: string;
  resourceSnapshot?: Record<string, unknown> | null;
}

export interface PlacementRejected {
  nodeId: string;
  reason: string;
  detail?: string;
}

export type PlacementUsedLayer = 'L1' | 'L2' | 'fallback_L1';

export interface PlacementResult {
  selectedNodeId: string | null;
  ok: boolean;
  candidates: PlacementCandidateScore[];
  rejected: PlacementRejected[];
  usedLayer: PlacementUsedLayer;
  reason?: string;
  latestStartTime?: string;
}

export type LlmRanker = (
  candidates: any[],
) => Promise<{ rankedNodeIds?: string[]; reason?: string } | string[] | null> | { rankedNodeIds?: string[]; reason?: string } | string[] | null;
