import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { evaluateDataFlow, PigException, toPigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import type {
  CapabilityDescriptor,
  LlmRanker,
  NodeMeta,
  PlacementCandidateScore,
  PlacementRejected,
  PlacementRequest,
  PlacementResult,
  PlacementUsedLayer,
} from './types.js';

interface EnergyLike {
  getEnergyConstraint?: (opts?: Record<string, unknown>) => any;
  getEnergyConstraintAsync?: (opts?: Record<string, unknown>) => Promise<any>;
  assertEnergyAllowed?: (opts?: Record<string, unknown>) => any;
  assertEnergyAllowedAsync?: (opts?: Record<string, unknown>) => Promise<any>;
  reserveEnergy?: (input: { taskId: string; energyWh?: number; ttlMs?: number; computeClass?: string; expectedDurationSec?: number; validUntil?: number | string }) => any;
  reserveEnergyAsync?: (input: Record<string, unknown>) => Promise<any>;
  renewReservation?: (reservationId: string, ttlMs?: number) => any;
  renewTaskReservation?: (taskId: string, ttlMs?: number) => number;
  settleReservation?: (id: string, actualWh: number, opts?: Record<string, unknown>) => any;
  releaseReservation?: (id: string, actualWh?: number) => any;
  recordExecutionEnergy?: (input: Record<string, unknown>) => any;
  getPowerSnapshot?: () => any;
  getMode?: () => any;
  estimateTaskEnergy?: (profile?: Record<string, unknown>) => any;
}

export interface LocalResourceSnapshot {
  deliveryClass: 'official_core';
  nodeId: string;
  cpuModel: string;
  cpuCores: number;
  logicalCores: number;
  cpuUtil: number | null;
  loadAvg: number[];
  totalMemBytes: number;
  freeMemBytes: number;
  memAvailableBytes: number;
  totalMemoryMb: number;
  freeMemoryMb: number;
  availableMemoryMb: number;
  gpuModels: string[];
  gpus: string[];
  collectedAt: string;
}

export interface CalcTaskRecord {
  taskId: string;
  attemptId: number;
  fencingToken: number;
  nodeId: string;
  capabilityId: string;
  status: string;
  checkpointRef: string | null;
  updatedAt: string;
  // snake_case aliases matching calc_tasks columns
  task_id: string;
  attempt_id: number;
  fencing_token: number;
  node_id: string;
  capability_id: string;
  checkpoint_ref: string | null;
  updated_at: string;
}

export interface MigrateTaskOptions {
  checkpointRef?: string;
  capabilityId?: string;
  input?: unknown;
  timeoutMs?: number;
  stopTimeoutMs?: number;
  stopCapabilityId?: string;
  skipInvoke?: boolean;
}

export interface CalcConfigureOptions {
  llmRanker?: LlmRanker;
  placementL2Enabled?: boolean;
  onContactUser?: (reason: string, payload: Record<string, unknown>) => void;
  allowUserDeviceDuringActive?: boolean | (() => boolean);
}

interface PowerInfo {
  powerSource: string;
  isAc: boolean;
  isCharging: boolean;
  netDischarging: boolean;
  thermalStatus: string;
  capacityLevel: string;
  soc: number | null;
  adapterQuality: string;
}

interface CandidateEval {
  nodeId: string;
  descriptor: CapabilityDescriptor;
  meta: NodeMeta;
  power: PowerInfo;
  remoteEnergyUnknown: boolean;
  permissionRestricted: boolean;
  priorityTier: number;
  cost: number;
  score: number;
  reasons: string[];
  tQueue: number;
  tRun: number;
  taskEnergyWh: number;
  eFromBattery: number;
  riskScore: number;
  isBgHeavy: boolean;
  userActiveNow: boolean;
}

const PRIOR_WATTS: Record<string, number> = {
  light: 8,
  cpu_heavy: 45,
  gpu_req: 120,
  npu_opt: 18,
};

const MIGRATIONS = [
  {
    version: 5500,
    name: 'calc_core_init',
    sql: `
      CREATE TABLE IF NOT EXISTS node_capabilities (
        capability_id TEXT NOT NULL,
        node_id TEXT NOT NULL,
        descriptor_json TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (capability_id, node_id)
      );
      CREATE INDEX IF NOT EXISTS idx_node_capabilities_node ON node_capabilities(node_id);
      CREATE TABLE IF NOT EXISTS node_meta (
        node_id TEXT PRIMARY KEY,
        meta_json TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `,
  },
  {
    version: 5501,
    name: 'calc_core_tasks',
    sql: `
      CREATE TABLE IF NOT EXISTS calc_tasks (
        task_id TEXT PRIMARY KEY,
        attempt_id INTEGER NOT NULL DEFAULT 1,
        fencing_token INTEGER NOT NULL DEFAULT 1,
        node_id TEXT NOT NULL,
        capability_id TEXT NOT NULL,
        status TEXT NOT NULL,
        checkpoint_ref TEXT,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS calc_task_attempts (
        task_id TEXT NOT NULL,
        attempt_id INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        status TEXT NOT NULL,
        checkpoint_ref TEXT,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (task_id, attempt_id)
      );
      CREATE TABLE IF NOT EXISTS calc_task_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task_id TEXT NOT NULL,
        attempt_id INTEGER NOT NULL,
        node_id TEXT NOT NULL,
        fencing_token INTEGER NOT NULL,
        event TEXT NOT NULL,
        detail_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calc_tasks_node_status ON calc_tasks(node_id, status);
    `,
  },
  {
    version: 5502,
    name: 'calc_l2_decisions',
    sql: `
      CREATE TABLE IF NOT EXISTS calc_l2_decisions (
        decision_id TEXT PRIMARY KEY,
        capability_id TEXT NOT NULL,
        task_id TEXT,
        l1_node_id TEXT,
        selected_node_id TEXT,
        used_layer TEXT NOT NULL,
        reason TEXT,
        candidates_json TEXT,
        result_json TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_calc_l2_decisions_created ON calc_l2_decisions(created_at);
    `,
  },
];

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function computeTaskWhEstimate(req: PlacementRequest): number {
  if (typeof req.energyWhEstimate === 'number' && Number.isFinite(req.energyWhEstimate) && req.energyWhEstimate >= 0) {
    return req.energyWhEstimate;
  }
  const computeClass = req.computeProfile?.computeClass ?? 'light';
  const watts = PRIOR_WATTS[computeClass] ?? 20;
  const durationSec = req.computeProfile?.expectedDurationSec ?? 30;
  return (watts * durationSec) / 3600;
}

function extractPowerInfo(
  descriptor: CapabilityDescriptor,
  meta: NodeMeta,
  ps: any,
): PowerInfo {
  const psObj: Record<string, any> = isObj(ps) ? ps : {};
  const powerSource = String(
    psObj.powerSource ?? meta.powerSource ?? descriptor.powerSource ?? descriptor.labels?.powerSource ?? 'unknown',
  );
  const chargingState = psObj.chargingState;
  const adapterQuality = String(
    psObj.adapterOrInputQuality ?? meta.adapterOrInputQuality ?? descriptor.adapterOrInputQuality ?? (powerSource === 'ac' ? 'adequate' : 'unknown'),
  );
  const isChargingRaw =
    psObj.isCharging ??
    meta.isCharging ??
    descriptor.isCharging ??
    (chargingState === 'charging' ? true : undefined);
  const netDischargingRaw =
    typeof psObj.netDischarging === 'boolean'
      ? psObj.netDischarging
      : typeof meta.netDischarging === 'boolean'
        ? meta.netDischarging
        : powerSource === 'battery'
          ? true
        : powerSource === 'ac'
          ? false
          : undefined;

  // Adequate AC requires: not discharging, not limited adapter, and USB must explicitly be adequate.
  let isAc = false;
  if (netDischargingRaw !== true && adapterQuality !== 'limited') {
    if (powerSource === 'usb') isAc = adapterQuality === 'adequate';
    else if (powerSource === 'ac' || powerSource === 'dock') isAc = true;
    else if (
      (isChargingRaw === true || chargingState === 'charging' || chargingState === 'full') &&
      powerSource !== 'battery' &&
      powerSource !== 'unknown' &&
      powerSource !== 'wireless'
    ) {
      isAc = true;
    }
  }
  const effectiveNetDischarging = typeof netDischargingRaw === 'boolean' ? netDischargingRaw : !isAc;

  const bpRaw = psObj.batteryPercent ?? meta.batteryPercent ?? descriptor.batteryPercent;
  let soc: number | null = null;
  if (isObj(bpRaw)) {
    const q = (bpRaw.meta as Record<string, unknown> | undefined)?.quality;
    if (q !== 'unknown' && typeof bpRaw.value === 'number' && Number.isFinite(bpRaw.value)) {
      soc = bpRaw.value;
    }
  } else if (typeof bpRaw === 'number' && Number.isFinite(bpRaw)) {
    soc = bpRaw;
  } else if (typeof psObj.socPercent === 'number' && Number.isFinite(psObj.socPercent)) {
    soc = psObj.socPercent;
  }

  const thermalStatus = String(
    psObj.thermal?.status ?? meta.thermalStatus ?? descriptor.thermalStatus ?? 'nominal',
  );
  const capacityLevel = String(psObj.capacityLevel ?? meta.capacityLevel ?? descriptor.capacityLevel ?? 'unknown');

  return {
    powerSource: isAc && powerSource === 'unknown' ? 'ac' : powerSource,
    isAc,
    isCharging: isChargingRaw === true || chargingState === 'charging',
    netDischarging: effectiveNetDischarging,
    thermalStatus,
    capacityLevel,
    soc,
    adapterQuality,
  };
}

export interface ProviderLikeForRanker {
  complete: (req: Record<string, unknown>) => Promise<{ content?: string } | unknown>;
}

/**
 * Default factory for Calc L2 llmRanker backed by ProviderCore.complete().
 * Parses JSON { rankedNodeIds, reason } from the model response; returns null on invalid output (Calc falls back to L1).
 */
export function createProviderLlmRanker(
  provider: ProviderLikeForRanker,
  opts?: { providerId?: string; modelId?: string; timeoutMs?: number; dataFlow?: string },
): LlmRanker {
  return async (candidates: any[]) => {
    if (!provider || typeof provider.complete !== 'function') return null;
    const prompt = [
      '你是 PIG 联合调度 L2 裁决器。只能在给定合规候选 nodeId 中选择排序，绝不放宽硬约束。',
      '平衡用户六层原则（安全红线、手边活跃保护、保电、闲置插电、特殊截止），只输出 JSON：{"rankedNodeIds":["node1"],"reason":"简短理由"}。',
      `候选对比：${JSON.stringify(candidates)}`,
    ].join('\n');
    const res = await provider.complete({
      messages: [{ role: 'user', content: prompt }],
      temperature: 0,
      maxTokens: 256,
      ...(opts?.providerId ? { providerId: opts.providerId } : {}),
      ...(opts?.modelId ? { modelId: opts.modelId } : {}),
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts?.dataFlow ? { dataFlow: opts.dataFlow } : {}),
    });
    const content = String((res as { content?: unknown })?.content ?? '');
    const m = /\{[\s\S]*\}/.exec(content);
    if (!m) return null;
    try {
      const parsed = JSON.parse(m[0]) as { rankedNodeIds?: unknown; reason?: unknown };
      if (!Array.isArray(parsed.rankedNodeIds)) return null;
      return {
        rankedNodeIds: parsed.rankedNodeIds.filter((x): x is string => typeof x === 'string'),
        reason: typeof parsed.reason === 'string' ? parsed.reason : 'provider L2 ranker choice',
      };
    } catch {
      return null;
    }
  };
}

function isEmergencyRequestAllowed(req: {
  userInteractive?: boolean;
  interactive?: boolean;
  taskPriority?: string;
  allowEmergencyReserve?: boolean;
  userForced?: boolean;
  userAuthorized?: boolean;
  userAuthorizedForce?: boolean;
}): boolean {
  if (req.interactive === true || req.userInteractive === true || req.taskPriority === 'interactive') return true;
  if (req.userForced === true || req.userAuthorizedForce === true) return true;
  return req.allowEmergencyReserve === true && req.userAuthorized === true;
}

export class CalcCore {
  readonly nodeId: string;
  readonly db: SqliteDb;
  readonly energy?: EnergyLike;
  readonly gateway?: { invoke: (...a: any[]) => Promise<any> };
  readonly policy?: any;
  llmRanker?: LlmRanker;
  placementL2Enabled = true;

  private readonly ownsDb: boolean;
  private onContactUser?: (reason: string, payload: Record<string, unknown>) => void;
  private allowUserDeviceDuringActiveOption?: boolean | (() => boolean);
  private userActivityProvider?: () => boolean | number | undefined;
  private nowFn: () => number;
  private readonly contactUserLastAt = new Map<string, number>();
  private readonly taskReservations = new Map<string, string>();

  constructor(opts: {
    nodeId: string;
    energy?: any;
    gateway?: { invoke: (...a: any[]) => Promise<any> };
    db?: SqliteDb;
    policy?: any;
    llmRanker?: LlmRanker;
    placementL2Enabled?: boolean;
    onContactUser?: (reason: string, payload: Record<string, unknown>) => void;
    allowUserDeviceDuringActive?: boolean | (() => boolean);
    userActivityProvider?: () => boolean | number | undefined;
    now?: () => number;
  }) {
    if (!opts || typeof opts.nodeId !== 'string' || !opts.nodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'CalcCore requires nodeId');
    }
    this.nodeId = opts.nodeId;
    this.energy = opts.energy;
    this.gateway = opts.gateway;
    this.policy = opts.policy;
    this.llmRanker = opts.llmRanker;
    if (opts.placementL2Enabled !== undefined) this.placementL2Enabled = opts.placementL2Enabled;
    this.onContactUser = opts.onContactUser;
    this.allowUserDeviceDuringActiveOption = opts.allowUserDeviceDuringActive;
    this.userActivityProvider = opts.userActivityProvider;
    this.nowFn = opts.now ?? (() => Date.now());
    this.ownsDb = !opts.db;
    if (opts.db) {
      this.db = opts.db;
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-calc-${opts.nodeId}-`));
      this.db = new SqliteDb(path.join(dir, 'calc.db'));
    }
    this.db.migrate(MIGRATIONS);
  }

  /** Runtime reconfiguration: lets core-config / Wave 2 bind a Provider-backed L2 ranker. */
  configure(opts: CalcConfigureOptions = {}): void {
    if ('llmRanker' in opts) this.llmRanker = opts.llmRanker;
    if (opts.placementL2Enabled !== undefined) this.placementL2Enabled = opts.placementL2Enabled;
    if (opts.onContactUser !== undefined) this.onContactUser = opts.onContactUser;
    if (opts.allowUserDeviceDuringActive !== undefined) {
      this.allowUserDeviceDuringActiveOption = opts.allowUserDeviceDuringActive;
    }
  }

  setLlmRanker(ranker?: LlmRanker): void {
    this.llmRanker = ranker;
    if (ranker) this.placementL2Enabled = true;
  }

  /** Estimate real local queue delay (ms) from queued/running calc_tasks rather than a fixed constant. */
  estimateQueueMs(opts?: { capabilityId?: string; nodeId?: string }): number {
    const rows = this.db.raw.prepare("SELECT node_id, capability_id FROM calc_tasks WHERE status IN ('queued', 'running', 'migrating_in')")
      .all() as Array<{ node_id: string; capability_id: string }>;
    const matching = rows.filter((r) =>
      (!opts?.nodeId || r.node_id === opts.nodeId) && (!opts?.capabilityId || r.capability_id === opts.capabilityId),
    );
    // Average conservative slot duration ~30s per queued/running job on this executor.
    return matching.length * 30_000;
  }

  listL2Decisions(limit = 50): Array<Record<string, unknown>> {
    const rows = this.db.raw.prepare('SELECT * FROM calc_l2_decisions ORDER BY rowid DESC LIMIT ?')
      .all(Math.max(1, Math.min(500, limit))) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      decisionId: r.decision_id,
      capabilityId: r.capability_id,
      taskId: r.task_id,
      l1NodeId: r.l1_node_id,
      selectedNodeId: r.selected_node_id,
      usedLayer: r.used_layer,
      reason: r.reason,
      candidates: r.candidates_json ? JSON.parse(String(r.candidates_json)) : [],
      result: r.result_json ? JSON.parse(String(r.result_json)) : null,
      createdAt: r.created_at,
    }));
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  registerCapability(nodeId: string, descriptor: CapabilityDescriptor): CapabilityDescriptor {
    if (!nodeId || !descriptor || typeof descriptor.capabilityId !== 'string' || !descriptor.capabilityId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'registerCapability requires nodeId and descriptor.capabilityId');
    }
    const stored: CapabilityDescriptor = { ...descriptor, nodeId };
    this.db.raw.prepare(
        'INSERT INTO node_capabilities (capability_id, node_id, descriptor_json, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(capability_id, node_id) DO UPDATE SET descriptor_json = excluded.descriptor_json, updated_at = excluded.updated_at',
      )
      .run(descriptor.capabilityId, nodeId, JSON.stringify(stored), new Date().toISOString());
    return stored;
  }

  registerNodeCapabilities(nodeId: string, descriptors: CapabilityDescriptor[]): void {
    if (!nodeId || !Array.isArray(descriptors)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'registerNodeCapabilities requires nodeId and descriptors array');
    }
    this.db.tx(() => {
      this.db.raw.prepare('DELETE FROM node_capabilities WHERE node_id = ?').run(nodeId);
      const stmt = this.db.raw.prepare(
        'INSERT INTO node_capabilities (capability_id, node_id, descriptor_json, updated_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(capability_id, node_id) DO UPDATE SET descriptor_json = excluded.descriptor_json, updated_at = excluded.updated_at',
      );
      const nowIso = new Date().toISOString();
      for (const d of descriptors) {
        if (!d || typeof d.capabilityId !== 'string' || !d.capabilityId) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'Descriptor missing capabilityId');
        }
        const stored: CapabilityDescriptor = { ...d, nodeId };
        stmt.run(d.capabilityId, nodeId, JSON.stringify(stored), nowIso);
      }
    });
  }

  removeNodeCapabilities(nodeId: string): void {
    this.db.raw.prepare('DELETE FROM node_capabilities WHERE node_id = ?').run(nodeId);
  }

  listCapabilities(capabilityId?: string): CapabilityDescriptor[] {
    const rows = capabilityId
      ? (this.db.raw.prepare('SELECT descriptor_json FROM node_capabilities WHERE capability_id = ? ORDER BY node_id ASC')
          .all(capabilityId) as Array<{ descriptor_json: string }>)
      : (this.db.raw.prepare('SELECT descriptor_json FROM node_capabilities ORDER BY capability_id ASC, node_id ASC')
          .all() as Array<{ descriptor_json: string }>);
    return rows.map((r) => JSON.parse(r.descriptor_json) as CapabilityDescriptor);
  }

  setNodeMeta(nodeId: string, meta: NodeMeta): NodeMeta {
    const existing = this.getStoredNodeMeta(nodeId) ?? {};
    const merged: NodeMeta = {
      ...existing,
      ...meta,
      labels: { ...(existing.labels ?? {}), ...(meta.labels ?? {}) },
    };
    this.db.raw.prepare(
        'INSERT INTO node_meta (node_id, meta_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(node_id) DO UPDATE SET meta_json = excluded.meta_json, updated_at = excluded.updated_at',
      )
      .run(nodeId, JSON.stringify(merged), new Date().toISOString());
    return this.getNodeMeta(nodeId);
  }

  private getStoredNodeMeta(nodeId: string): NodeMeta | null {
    const row = this.db.raw.prepare('SELECT meta_json FROM node_meta WHERE node_id = ?').get(nodeId) as
      | { meta_json: string }
      | undefined;
    return row ? (JSON.parse(row.meta_json) as NodeMeta) : null;
  }

  getNodeMeta(nodeId: string): NodeMeta {
    const stored = this.getStoredNodeMeta(nodeId) ?? {};
    const defaults: NodeMeta = {
      online: true,
      reachable: true,
      isOwnedNode: nodeId === this.nodeId ? true : false,
    };
    return { ...defaults, ...stored, labels: { ...(stored.labels ?? {}) } };
  }

  private knownNodeIds(): string[] {
    const a = this.db.raw.prepare('SELECT DISTINCT node_id FROM node_capabilities').all() as Array<{ node_id: string }>;
    const b = this.db.raw.prepare('SELECT node_id FROM node_meta').all() as Array<{ node_id: string }>;
    const set = new Set<string>();
    for (const r of a) set.add(r.node_id);
    for (const r of b) set.add(r.node_id);
    return Array.from(set).sort();
  }

  private getDescriptorForNode(nodeId: string, capabilityId: string): CapabilityDescriptor | null {
    const row = this.db.raw.prepare('SELECT descriptor_json FROM node_capabilities WHERE capability_id = ? AND node_id = ?')
      .get(capabilityId, nodeId) as { descriptor_json: string } | undefined;
    return row ? (JSON.parse(row.descriptor_json) as CapabilityDescriptor) : null;
  }

  private getPowerSnapshotForNodeSyncOrThrow(nodeId: string, meta: NodeMeta, descriptor: CapabilityDescriptor): any {
    return descriptor.powerSnapshot ?? meta.powerSnapshot ?? null;
  }

  private async readLocalPowerSnapshot(meta: NodeMeta): Promise<any> {
    if (meta.powerSnapshot) return meta.powerSnapshot;
    if (this.energy?.getPowerSnapshot) {
      try {
        return await this.energy.getPowerSnapshot();
      } catch {
        return null;
      }
    }
    return null;
  }

  private async checkLocalEnergyConstraint(opts: {
    taskEnergyWh?: number;
    computeClass?: string;
    taskDurationSec?: number;
    interactive?: boolean;
    userInteractive?: boolean;
    taskPriority?: string;
    allowEmergencyReserve?: boolean;
    userAuthorized?: boolean;
    userForced?: boolean;
  }): Promise<{ allowed: boolean; reason?: string }> {
    if (this.energy?.getEnergyConstraint || this.energy?.getEnergyConstraintAsync) {
      try {
        const params: Record<string, unknown> = { ...opts };
        const fn = this.energy.getEnergyConstraintAsync
          ? this.energy.getEnergyConstraintAsync.bind(this.energy)
          : this.energy.getEnergyConstraint!.bind(this.energy);
        const res = await Promise.resolve(fn(params));
        if (res && typeof res.allowed === 'boolean') return { allowed: res.allowed, reason: res.reason };
      } catch (err) {
        const e = toPigException(err);
        return { allowed: false, reason: e.code || 'energy_constraint' };
      }
    }
    return { allowed: true };
  }

  private remoteEnergyGate(
    descriptor: CapabilityDescriptor,
    meta: NodeMeta,
    ps: any,
    gateOpts: { taskEnergyWh?: number; taskDurationSec?: number; assurance?: boolean; emergencyBypass?: boolean } = {},
  ): { allowed: boolean; reason?: string; unknown: boolean } {
    const ecRaw = descriptor.energyConstraint ?? meta.energyConstraint;
    if (isObj(ecRaw) && ecRaw.allowed === false) {
      return { allowed: false, reason: typeof ecRaw.reason === 'string' ? ecRaw.reason : 'remote_energy_constraint', unknown: false };
    }
    const hasEnergyInfo =
      Boolean(ecRaw) || isObj(ps) || Boolean(descriptor.powerSource) || Boolean(meta.powerSource) || Boolean(meta.mode);

    // Expired/stale remote PowerSnapshot never silently releases high battery state.
    if (isObj(ps)) {
      const expMs = typeof ps.expiresAt === 'string' ? Date.parse(ps.expiresAt) : NaN;
      if (ps.stale === true || (Number.isFinite(expMs) && expMs <= this.nowFn())) {
        return { allowed: false, reason: 'stale_power_snapshot', unknown: false };
      }
    }

    const pi = extractPowerInfo(descriptor, meta, ps);
    if (isObj(ps)) {
      const pi = extractPowerInfo(descriptor, meta, ps);
      if (pi.thermalStatus === 'critical') return { allowed: false, reason: 'thermal_critical', unknown: false };
      if (pi.capacityLevel === 'critical' && !pi.isAc) {
        return { allowed: false, reason: 'emergency_reserve_protected', unknown: false };
      }
    }
    const mode = meta.mode ?? descriptor.energyMode;
    if (mode === 'Emergency Reserve' && !gateOpts.emergencyBypass) {
      return { allowed: false, reason: 'emergency_reserve_protected', unknown: false };
    }
    if (pi.thermalStatus === 'critical' && !isObj(ps)) {
      return { allowed: false, reason: 'thermal_critical', unknown: false };
    }

    // Remote budget ledger check: E_now - E_reserve - E_committed >= conservative task Wh.
    if (!pi.isAc && isObj(ps)) {
      const p: any = ps;
      const fullCapRaw = p.usableFullCapacityWh?.value ?? meta.usableFullCapacityWh ?? p.usableFullCapacityWh;
      const fullCap = typeof fullCapRaw === 'number' && Number.isFinite(fullCapRaw) && fullCapRaw > 0 ? fullCapRaw : null;
      let eNow: number | null =
        typeof p.availableEnergyWh?.value === 'number' && p.availableEnergyWh.meta?.quality !== 'unknown'
          ? p.availableEnergyWh.value
          : typeof p.availableEnergyWh === 'number'
            ? p.availableEnergyWh
            : null;
      if (eNow === null && pi.soc !== null && fullCap !== null) eNow = (pi.soc / 100) * fullCap;
      const reservePct = typeof meta.reservePercent === 'number' ? meta.reservePercent : 0.2;
      const eReserve = fullCap !== null ? fullCap * reservePct : 0;
      const committed = Number(p.E_committed ?? meta.E_committed ?? 0) || 0;
      const explicitAlloc = p.E_allocatable ?? meta.E_allocatable;
      const eAlloc =
        typeof explicitAlloc === 'number'
          ? explicitAlloc
          : eNow !== null
            ? Math.max(0, eNow - eReserve - committed)
            : undefined;
      if (typeof gateOpts.taskEnergyWh === 'number' && gateOpts.taskEnergyWh > 0) {
        if (eAlloc !== undefined && gateOpts.taskEnergyWh > eAlloc) {
          return { allowed: false, reason: 'energy_budget_exceeded', unknown: false };
        }
        if (eNow === null && gateOpts.assurance === true) {
          return { allowed: false, reason: 'battery_unknown', unknown: true };
        }
      }
      if (typeof gateOpts.taskDurationSec === 'number' && typeof p.estimatedRuntimeSec?.value === 'number' &&
          gateOpts.taskDurationSec > p.estimatedRuntimeSec.value) {
        return { allowed: false, reason: 'energy_budget_exceeded', unknown: false };
      }
    }
    return { allowed: true, unknown: !hasEnergyInfo };
  }

  private resolveUserActiveNow(nodeId: string, meta: NodeMeta): boolean {
    const now = this.nowFn();
    if (nodeId === this.nodeId && this.userActivityProvider) {
      try {
        const v = this.userActivityProvider();
        if (typeof v === 'boolean') return v;
        if (typeof v === 'number' && Number.isFinite(v)) return now - v >= -5000 && now - v <= 120_000;
      } catch { /* ignore */ }
    }
    const lastInput = meta.lastUserInputAt;
    if (typeof lastInput === 'number' || typeof lastInput === 'string') {
      const ts = typeof lastInput === 'number' ? lastInput : Date.parse(lastInput);
      if (Number.isFinite(ts)) return now - ts >= -5000 && now - ts <= 120_000;
    }
    return meta.userActiveNow === true;
  }

  private isActiveDeviceReleaseAllowed(meta: NodeMeta, req: PlacementRequest): boolean {
    try {
      if (typeof this.allowUserDeviceDuringActiveOption === 'function' && this.allowUserDeviceDuringActiveOption()) return true;
    } catch { /* ignore */ }
    if (this.allowUserDeviceDuringActiveOption === true) return true;
    if (meta.allowUserDeviceDuringActive === true || req.allowUserDeviceDuringActive === true) return true;
    return false;
  }

  /** ADR-0008 layer 3 contact-user fallback (deduplicated per reason+capability for 60s). */
  private notifyContactUser(reason: string, payload: Record<string, unknown>): boolean {
    const key = `${reason}:${String(payload.capabilityId ?? '')}:${String(payload.taskId ?? '')}`;
    const now = this.nowFn();
    const last = this.contactUserLastAt.get(key);
    if (last !== undefined && now - last < 60_000) return false;
    this.contactUserLastAt.set(key, now);
    try {
      this.onContactUser?.(reason, payload);
    } catch { /* contact callback must not break scheduling */ }
    try {
      this.db.raw.prepare(
          'INSERT INTO calc_task_events (task_id, attempt_id, node_id, fencing_token, event, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(`placement:${String(payload.capabilityId ?? 'unknown')}`, 0, this.nodeId, 0, 'contact_user', JSON.stringify({ reason, ...payload }), new Date(now).toISOString());
    } catch { /* best-effort audit */ }
    return true;
  }

  private checkPermissions(descriptor: CapabilityDescriptor, meta: NodeMeta): boolean {
    if (descriptor.permissionDenied === true || meta.permissionDenied === true) return true;
    if (Array.isArray(descriptor.requiredPermissions) && descriptor.requiredPermissions.length > 0) {
      const granted: string[] | undefined = descriptor.grantedPermissions ?? meta.grantedPermissions;
      if (Array.isArray(granted) && descriptor.requiredPermissions.some((p) => !granted.includes(p))) {
        return true;
      }
    }
    return false;
  }

  private labelsMatch(required: Record<string, unknown> | undefined, descriptor: CapabilityDescriptor, meta: NodeMeta): boolean {
    if (!required || Object.keys(required).length === 0) return true;
    const dLabels = descriptor.labels ?? {};
    const mLabels = meta.labels ?? {};
    for (const [k, v] of Object.entries(required)) {
      const actual = dLabels[k] !== undefined ? dLabels[k] : mLabels[k];
      if (Array.isArray(actual)) {
        if (!actual.includes(v)) return false;
      } else if (actual !== v) {
        return false;
      }
    }
    return true;
  }

  async scorePlacement(req: PlacementRequest): Promise<PlacementResult> {
    if (!req || typeof req.capabilityId !== 'string' || !req.capabilityId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'scorePlacement requires capabilityId');
    }

    const mode: string = (await Promise.resolve(this.energy?.getMode?.())) ?? 'Balanced';
    const localPs = await this.readLocalPowerSnapshot(this.getNodeMeta(this.nodeId));
    const reqComputeClass = req.computeProfile?.computeClass;
    let profileEst: any;
    if (typeof this.energy?.estimateTaskEnergy === 'function') {
      try {
        profileEst = this.energy.estimateTaskEnergy({
          computeClass: reqComputeClass ?? 'light',
          ...(req.computeProfile?.expectedDurationSec !== undefined
            ? { expectedDurationSec: req.computeProfile.expectedDurationSec }
            : {}),
          ...(typeof (req as any).unitId === 'string' ? { unitId: (req as any).unitId } : {}),
          ...(typeof (req as any).modelId === 'string' ? { modelId: (req as any).modelId } : {}),
          ...(typeof (req as any).sizeBucket === 'string' ? { sizeBucket: (req as any).sizeBucket } : {}),
        });
      } catch { profileEst = undefined; }
    }
    const fallbackExpectedWh = computeTaskWhEstimate(req);
    const taskEnergyWhEstimate =
      typeof req.energyWhEstimate === 'number'
        ? req.energyWhEstimate
        : typeof profileEst?.energyWh?.expected === 'number'
          ? Number(profileEst.energyWh.expected)
          : fallbackExpectedWh;
    const conservativeWh =
      typeof req.energyWhEstimate === 'number'
        ? Math.max(req.energyWhEstimate, Number(profileEst?.energyWh?.conservative ?? req.energyWhEstimate))
        : typeof profileEst?.energyWh?.conservative === 'number'
          ? Number(profileEst.energyWh.conservative)
          : fallbackExpectedWh * 1.4;
    const taskWhForConstraint = conservativeWh;
    const nowMs = this.nowFn();
    const durationSecBase = req.computeProfile?.expectedDurationSec ?? Number(profileEst?.runtimeSec?.expected ?? 30);
    const tConsGlobal = typeof profileEst?.runtimeSec?.conservative === 'number'
      ? Number(profileEst.runtimeSec.conservative)
      : durationSecBase * 1.4;
    const deadlineMsGlobal = req.deadline ? Date.parse(req.deadline) : NaN;
    const latestStartMsGlobal = Number.isFinite(deadlineMsGlobal) ? deadlineMsGlobal - tConsGlobal * 1000 - 5000 : NaN;
    const deadlineUrgentGlobal =
      Number.isFinite(deadlineMsGlobal) &&
      (nowMs >= latestStartMsGlobal || deadlineMsGlobal - nowMs <= tConsGlobal * 1.5 * 1000);
    const isUrgentGlobal = req.priorityAutoTask === true || deadlineUrgentGlobal;
    const isInteractiveTask = req.userInteractive === true || req.interactive === true || req.taskPriority === 'interactive';
    const emergencyBypass = isEmergencyRequestAllowed(req);

    const offlineMode = req.offlineMode ?? 'online';
    const effectiveWanReachable =
      typeof req.wanReachable === 'boolean'
        ? req.wanReachable
        : offlineMode === 'internet_offline' || offlineMode === 'standalone'
          ? false
          : undefined;

    const knownNodes = this.knownNodeIds();
    const rejected: PlacementRejected[] = [];
    const passed: CandidateEval[] = [];

    for (const nodeId of knownNodes) {
      const isLocal = nodeId === this.nodeId;
      const descriptor = this.getDescriptorForNode(nodeId, req.capabilityId);
      if (!descriptor) {
        rejected.push({ nodeId, reason: 'capability_not_registered', detail: `capability ${req.capabilityId} not registered on node` });
        continue;
      }
      const meta = this.getNodeMeta(nodeId);
      const rejectReasons: string[] = [];
      const rejectDetails: string[] = [];
      const addRej = (reason: string, detail?: string) => {
        rejectReasons.push(reason);
        if (detail) rejectDetails.push(`${reason}: ${detail}`);
      };

      // L1.2 Node reachability & offline mode
      const netDep = descriptor.networkDependency ?? 'offline_capable';
      if (offlineMode === 'standalone' && !isLocal) {
        addRej('standalone_local_only', 'standalone mode allows only local node');
      }
      if ((offlineMode === 'standalone' || offlineMode === 'internet_offline') && netDep === 'online_only') {
        addRej(`${offlineMode}_excludes_online_only`, `${netDep} unavailable in ${offlineMode}`);
      }
      if (req.offlineRequirement === 'must_offline' && netDep === 'online_only') {
        addRej('must_offline_excludes_online_only', 'online_only capability violates must_offline');
      }
      if (req.offlineRequirement === 'must_offline' && descriptor.supportsOffline === false) {
        addRej('must_offline_not_offline_capable', 'supportsOffline=false');
      }
      if (offlineMode === 'internet_offline' && (descriptor.labels?.requiresInternet === true || netDep === 'online_required')) {
        addRej('internet_offline_requires_internet', 'capability requires public internet');
      }
      if (effectiveWanReachable === false && netDep === 'online_only') {
        addRej('wan_offline_online_only', 'WAN unreachable and capability is online_only');
      }
      if (Array.isArray(req.reachableNodeIds) && !isLocal && !req.reachableNodeIds.includes(nodeId)) {
        addRej('node_not_reachable', 'node not in reachableNodeIds');
      }
      if (meta.reachable === false) {
        addRej('node_unreachable', 'meta.reachable=false');
      }
      if (!isLocal && meta.online === false && !(Array.isArray(req.reachableNodeIds) && req.reachableNodeIds.includes(nodeId))) {
        addRej('node_offline', 'meta.online=false');
      }
      if (offlineMode === 'grid_partition' && descriptor.partitionPolicy === 'local_only' && !isLocal) {
        addRej('partition_policy_local_only', 'partitionPolicy=local_only');
      }

      // L1.3 Model / Unit readiness
      if (descriptor.modelReady === false) {
        addRej('model_not_ready', 'descriptor.modelReady=false');
      }

      // L1.4 Memory lower bounds
      const memNeed = req.computeProfile?.memoryMb;
      if (typeof memNeed === 'number') {
        const ramLimit = descriptor.estimatedRamMb;
        if (typeof ramLimit === 'number' && memNeed > ramLimit) {
          addRej('memory_insufficient', `required ${memNeed}MB > descriptor limit ${ramLimit}MB`);
        }
        const metaAvailMb =
          typeof meta.availableMemoryMb === 'number'
            ? meta.availableMemoryMb
            : typeof meta.freeMemoryMb === 'number'
              ? meta.freeMemoryMb
              : undefined;
        const psForMem = isLocal ? localPs : this.getPowerSnapshotForNodeSyncOrThrow(nodeId, meta, descriptor);
        const sysAvailBytes = psForMem?.systemLoad?.memAvailableBytes;
        const sysAvailMb = typeof sysAvailBytes === 'number' ? sysAvailBytes / (1024 * 1024) : undefined;
        if (typeof metaAvailMb === 'number' && memNeed > metaAvailMb) {
          addRej('node_memory_insufficient', `required ${memNeed}MB > node available ${metaAvailMb}MB`);
        } else if (typeof sysAvailMb === 'number' && memNeed > sysAvailMb) {
          addRej('node_memory_insufficient', `required ${memNeed}MB > system available ${sysAvailMb}MB`);
        }
      }

      // L1.5 DataFlow
      if (req.dataFlow !== undefined && req.dataFlow !== null) {
        const isOwned = (meta.isOwnedNode ?? (isLocal ? true : false)) === true;
        const target = {
          deployment: isLocal ? 'local' : (meta.deployment ?? (meta.wanReachable === false ? 'lan' : 'lan')),
          isOwnedNode: isOwned,
          trustedLan: meta.trustedLan as boolean | undefined,
          inTrustedLan: meta.inTrustedLan as boolean | undefined,
          providerId: meta.providerId as string | undefined,
          origin: meta.origin as string | undefined,
        };
        if (typeof req.dataFlow === 'string') {
          if (req.dataFlow === 'owned_nodes_only') {
            if (!isOwned) addRej('dataflow_owned_nodes_only', 'candidate is not an owned node (isOwnedNode !== true)');
          } else {
            const df = evaluateDataFlow(req.dataFlow as any, target);
            if (df === 'deny') addRej(`dataflow_${req.dataFlow}_denied`, `evaluateDataFlow denied ${req.dataFlow}`);
          }
        } else {
          const df = evaluateDataFlow(req.dataFlow, target);
          if (df === 'deny') addRej('dataflow_denied', JSON.stringify(req.dataFlow));
        }
      }

      // Required labels
      if (!this.labelsMatch(req.requiredLabels, descriptor, meta)) {
        addRej('required_labels_mismatch', JSON.stringify(req.requiredLabels));
      }

      // L1.6 Energy red lines (local via EnergyCore, remote via descriptor/meta energy info)
      let remoteEnergyUnknown = false;
      const psForNode = isLocal ? localPs : this.getPowerSnapshotForNodeSyncOrThrow(nodeId, meta, descriptor);
      const nodeThermal = (psForNode as { thermal?: { status?: string } } | null | undefined)?.thermal?.status;
      if (nodeThermal === 'critical') {
        addRej('thermal_critical', 'PowerSnapshot thermal.status=critical hard red line');
      }
      if (mode === 'Emergency Reserve' && !emergencyBypass) {
        addRej('emergency_reserve_protected', 'Emergency Reserve 模式仅放行显式交互任务或用户显式强制授权项');
      }
      if (isLocal) {
        const ec = await this.checkLocalEnergyConstraint({
          taskEnergyWh: taskWhForConstraint,
          ...(reqComputeClass ? { computeClass: reqComputeClass } : {}),
          taskDurationSec: tConsGlobal,
          interactive: req.interactive ?? req.userInteractive,
          userInteractive: req.userInteractive,
          ...(req.taskPriority ? { taskPriority: req.taskPriority } : {}),
          ...(req.allowEmergencyReserve !== undefined ? { allowEmergencyReserve: req.allowEmergencyReserve } : {}),
          ...(req.userAuthorized !== undefined ? { userAuthorized: req.userAuthorized } : {}),
          ...(req.userForced !== undefined ? { userForced: req.userForced } : {}),
        });
        if (!ec.allowed) {
          addRej('energy_constraint', ec.reason ?? 'local energy constraint rejected');
        }
      } else {
        const remoteEc = descriptor.energyConstraint;
        if (typeof remoteEc === 'function') {
          try {
            const r = await remoteEc({ taskEnergyWh: taskWhForConstraint, computeClass: reqComputeClass });
            if (r && r.allowed === false) addRej('energy_constraint', r.reason ?? 'remote energyConstraint rejected');
          } catch {
            addRej('energy_constraint', 'remote energyConstraint function failed');
          }
        } else {
          const gate = this.remoteEnergyGate(descriptor, meta, psForNode, {
            taskEnergyWh: taskWhForConstraint,
            taskDurationSec: tConsGlobal,
            assurance: Boolean(req.deadline || req.priorityAutoTask || req.offlineRequirement === 'must_offline'),
            emergencyBypass,
          });
          remoteEnergyUnknown = gate.unknown;
          if (!gate.allowed) {
            addRej('energy_constraint', gate.reason ?? 'remote energy red line');
          }
        }
      }

      if (rejectReasons.length > 0) {
        for (let i = 0; i < rejectReasons.length; i++) {
          rejected.push({
            nodeId,
            reason: rejectReasons[i],
            ...(rejectDetails[i] ? { detail: rejectDetails[i] } : {}),
          });
        }
        continue;
      }

      const power = extractPowerInfo(descriptor, meta, psForNode);
      if (typeof req.minBatteryPercentForCompute === 'number' && Number.isFinite(req.minBatteryPercentForCompute)
          && !power.isAc && power.soc !== null && power.soc < req.minBatteryPercentForCompute) {
        rejected.push({
          nodeId,
          reason: 'deployment_min_battery_for_compute',
          detail: `battery soc ${power.soc}% < minBatteryPercentForCompute ${req.minBatteryPercentForCompute}% (non-AC)`,
        });
        continue;
      }
      const permissionRestricted = this.checkPermissions(descriptor, meta);
      const computeClass = req.computeProfile?.computeClass ?? descriptor.computeProfile?.computeClass;
      const isBgHeavy = !isInteractiveTask && computeClass !== 'light';
      const userActiveNow = this.resolveUserActiveNow(nodeId, meta);
      const durationSec = durationSecBase;
      const tConservativeSec = tConsGlobal;
      const isUrgent = isUrgentGlobal;

      // Six-layer deterministic priorityTier (smaller numeric value sorts first)
      const tierReasons: string[] = [];
      const isIdleAc = power.isAc && !userActiveNow && power.adapterQuality !== 'limited' && !power.netDischarging;
      const activeReleaseAllowed = this.isActiveDeviceReleaseAllowed(meta, req);
      let priorityTier: number;
      if (power.thermalStatus === 'serious' || power.thermalStatus === 'critical' || permissionRestricted) {
        // Principle 1 (safety & permission hard red line): severely restricted nodes sort last (non-essential not dispatched).
        priorityTier = 6;
        tierReasons.push('六层①安全权限硬红线: thermal serious/权限受限严重降档 (priorityTier=6, restricted_last)');
      } else if (userActiveNow && !isInteractiveTask) {
        // Principle 2 user-active protection outranks Principle 6 unless user preset authorization exists.
        if (isUrgent && activeReleaseAllowed) {
          priorityTier = 3;
          tierReasons.push('六层⑥手边有限放行: 已获用户预设授权 allowUserDeviceDuringActive，限功率/限优先级放行 (priorityTier=3)');
        } else {
          priorityTier = 5;
          tierReasons.push(
            isUrgent
              ? '六层②用户体验/手边保护: 第⑥层无用户授权不得越过手边活跃保护 (priorityTier=5, protected)'
              : '六层②用户体验/手边保护: userActiveNow=true 后台任务降权 (priorityTier=5, demoted)',
          );
        }
      } else if (isUrgent) {
        // Principle 6 (special cases) on non-active devices (hard red lines already enforced in L1).
        priorityTier = 1;
        tierReasons.push(
          `六层⑥特殊情况优先完成: ${req.priorityAutoTask ? 'priorityAutoTask' : 'deadline逼近/latestStartTime'} 提升优先档 (priorityTier=1, 未越手边保护)`,
        );
      } else if (mode === 'Battery Saver' && !power.isAc) {
        priorityTier = isBgHeavy ? 5 : 4;
        tierReasons.push(`Battery Saver 模式电池后台${isBgHeavy ? '重活硬降档' : '任务软降权'} (priorityTier=${priorityTier}, 优先 adequate 插电)`);
      } else if (isIdleAc) {
        // Principle 5 (idle AC power preferred): AC/discharging-normal node not used by user right now.
        priorityTier = 2;
        tierReasons.push('六层⑤闲置插电优先: AC供电且非手边活跃 (priorityTier=2, preferred)');
      } else {
        // Principle 4 (core power / normal priority, reserve deducted by EnergyCore ledger).
        priorityTier = 4;
        tierReasons.push('六层④核心保电/常规优先级: 默认档扣除E_reserve后分配 (priorityTier=4)');
      }
      tierReasons.push('六层③联系用户保底: 仅在无满足约束候选/必须突破策略时触发回调');

      // L1 Cost formula weights adjusted by energy mode
      const weights = { w_t: 1, w_e: 2.5, w_d: 0.2, w_r: 1, w_u: 3 };
      if (mode === 'Battery Saver') {
        weights.w_e = 24;
        weights.w_t = 1;
      } else if (mode === 'Performance') {
        weights.w_t = 2.5;
        weights.w_e = 1;
      } else if (mode === 'Emergency Reserve') {
        weights.w_t = 0.8;
        weights.w_e = 20;
      } else if (mode === 'Offline Completion') {
        weights.w_t = 1.2;
        weights.w_e = 3;
        weights.w_d = 0.5;
      }

      const rawQueue =
        typeof descriptor.queueTimeSec === 'number'
          ? descriptor.queueTimeSec
          : typeof meta.queueTimeSec === 'number'
            ? meta.queueTimeSec
            : typeof descriptor.estimatedQueueSec === 'number'
              ? descriptor.estimatedQueueSec
              : 0;
      let tQueue = rawQueue;
      if (meta.busy === true || descriptor.busy === true) tQueue += 30;
      const cpuUtil =
        typeof psForNode?.systemLoad?.cpuUtil === 'number'
          ? psForNode.systemLoad.cpuUtil
          : typeof meta.cpuUtil === 'number'
            ? meta.cpuUtil
            : null;
      if (cpuUtil !== null && cpuUtil > 0.8) tQueue += (cpuUtil - 0.8) * 100;

      const perfFactor =
        typeof descriptor.performanceFactor === 'number' && descriptor.performanceFactor > 0
          ? descriptor.performanceFactor
          : typeof descriptor.speedFactor === 'number' && descriptor.speedFactor > 0
            ? descriptor.speedFactor
            : 1;
      const tRun = durationSec / perfFactor;

      const dataSizeMb = req.computeProfile?.dataSizeMb ?? 0;
      const tData = isLocal ? 0 : dataSizeMb * (meta.deployment === 'cloud' ? 0.2 : 0.03);

      const eFromBattery = power.isAc ? 0 : taskEnergyWhEstimate;

      let riskScore = typeof descriptor.riskScore === 'number' ? descriptor.riskScore : typeof meta.riskScore === 'number' ? meta.riskScore : 0;
      if (remoteEnergyUnknown) {
        riskScore += 1.5;
        tierReasons.push('远端能源数据未知: 不硬拒但加软风险分 (+RiskScore 1.5)');
      }
      if (power.adapterQuality === 'limited') riskScore += 3;
      if (power.isAc && power.netDischarging && power.powerSource !== 'battery') {
        riskScore += 2;
        tierReasons.push('插电倒扣电风险: 非纯充电增益');
      }
      if (!power.isAc && power.soc !== null && power.soc < 20) riskScore += (20 - power.soc) * 0.3;
      if (power.thermalStatus === 'fair') riskScore += 0.5;

      let userBonus = 0;
      const effectiveUserPref = req.userPreference ?? (req.preferLocalCompute === true ? 'local_first' : undefined);
      if (effectiveUserPref === 'local_first' && isLocal) userBonus += 5;
      if (effectiveUserPref === 'lan_prefer' && (isLocal || meta.deployment === 'lan')) userBonus += 3;
      if (effectiveUserPref === 'remote_prefer' && !isLocal) userBonus += 4;
      if (mode === 'Offline Completion') {
        userBonus += isLocal ? 4 : 1;
        tierReasons.push('Offline Completion 模式: 偏好本地/可达节点完成');
      }
      if (isLocal && req.userInteractive === true) userBonus += 2;

      const costRaw =
        weights.w_t * (tQueue + tRun) +
        weights.w_e * eFromBattery +
        weights.w_d * tData +
        weights.w_r * riskScore -
        weights.w_u * userBonus +
        (mode === 'Battery Saver' && !power.isAc ? (isBgHeavy ? 40 : 10) + taskEnergyWhEstimate * 8 : 0);
      const cost = Math.round(costRaw * 1e6) / 1e6;

      const reasons = [
        ...tierReasons,
        `Cost=${cost} (w_t*(T_queue+T_run)=${weights.w_t}*${tQueue + tRun}, w_e*E_from_battery=${weights.w_e}*${Number(eFromBattery.toFixed(4))}, w_d*T_data=${weights.w_d}*${tData}, w_r*Risk=${riskScore}, -w_u*UserBonus=-${weights.w_u}*${userBonus}, mode=${mode})`,
      ];
      if (isLocal && power.isAc) reasons.push('本机 AC 供电: E_from_battery=0');
      else if (power.isAc) reasons.push('节点 AC 供电: E_from_battery=0');

      passed.push({
        nodeId,
        descriptor,
        meta,
        power,
        remoteEnergyUnknown,
        permissionRestricted,
        priorityTier,
        cost,
        score: -cost,
        reasons,
        tQueue,
        tRun,
        taskEnergyWh: taskEnergyWhEstimate,
        eFromBattery,
        riskScore,
        isBgHeavy,
        userActiveNow,
      });
    }

    // Special-case ladder: only when no non-active candidate exists AND layer-3 contact-user fallback ran, relax active pool.
    if (passed.length > 0 && isUrgentGlobal && !isInteractiveTask && passed.every((c) => c.userActiveNow && c.priorityTier >= 5)) {
      this.notifyContactUser('active_device_only_release', {
        capabilityId: req.capabilityId,
        taskId: req.taskId,
        candidateNodeIds: passed.map((c) => c.nodeId),
        estimatedConservativeWh: Number(conservativeWh.toFixed(4)),
        deadline: req.deadline,
        suggestedActions: ['授权临时使用手边设备', '接通 AC 电源', '放宽截止时间'],
      });
      for (const c of passed) {
        if (c.priorityTier === 5) {
          c.priorityTier = 3;
          c.reasons.push('第③层已触发联系用户保底且当前无其他可用候选: 临时放行手边设备 (priorityTier=3)');
        }
      }
    }

    const sorted = [...passed].sort(
      (a, b) => a.priorityTier - b.priorityTier || a.cost - b.cost || a.nodeId.localeCompare(b.nodeId),
    );

    const latestStartTime =
      req.deadline && Number.isFinite(Date.parse(req.deadline))
        ? new Date(Date.parse(req.deadline) - 30 * 1.4 * 1000 - 5000).toISOString()
        : undefined;
    const computedLatestStart = req.deadline
      ? new Date(
          Date.parse(req.deadline) -
            (req.computeProfile?.expectedDurationSec ?? 30) * 1.4 * 1000 -
            5000,
        ).toISOString()
      : latestStartTime;

    if (sorted.length === 0) {
      this.notifyContactUser('no_eligible_candidate', {
        capabilityId: req.capabilityId,
        taskId: req.taskId,
        priorityAutoTask: req.priorityAutoTask === true,
        deadline: req.deadline,
        mode,
        estimatedConservativeWh: Number(conservativeWh.toFixed(4)),
        rejected: rejected.slice(0, 20),
        quantifiedGap: { eligibleCount: 0, rejectedCount: rejected.length },
        suggestedActions: ['接通 AC 电源', '授权占用手边设备/动用部分保留电（需确认）', '放宽截止时间或缩小任务规模'],
      });
      return {
        selectedNodeId: null,
        ok: false,
        candidates: [],
        rejected,
        usedLayer: 'L1',
        reason: 'no_eligible_candidate: all candidate nodes failed L1 hard gates (DataFlow/Energy/offline gates never relaxed)',
        ...(computedLatestStart ? { latestStartTime: computedLatestStart } : {}),
      };
    }

    const l1Map = new Map<string, CandidateEval>(sorted.map((c) => [c.nodeId, c]));
    const l1Winner = sorted[0];
    let selected: CandidateEval = l1Winner;
    let usedLayer: PlacementUsedLayer = 'L1';
    let reason: string | undefined;
    let orderedCandidates = sorted;

    // L2 A-B three-layer AI conflict arbitration (only when ranker injected & trigger conditions met)
    const closeTopTwo =
      sorted.length >= 2 &&
      Math.abs(sorted[0].cost - sorted[1].cost) <= 0.05 * Math.max(Math.abs(sorted[0].cost), Math.abs(sorted[1].cost), 1);
    const hasDeadlineOrBudgetConstraint =
      Boolean(req.deadline) ||
      req.priorityAutoTask === true ||
      typeof req.energyWhEstimate === 'number' ||
      typeof req.budgetWh === 'number' ||
      typeof req.maxEnergyWh === 'number' ||
      typeof (req.computeProfile as Record<string, unknown> | undefined)?.maxEnergyWh === 'number';
    const ruleConflict =
      sorted.length >= 2 &&
      (sorted[0].power.isAc !== sorted[1].power.isAc ||
        sorted[0].priorityTier !== sorted[1].priorityTier ||
        sorted[0].userActiveNow !== sorted[1].userActiveNow);
    const shouldInvokeL2 =
      Boolean(this.llmRanker) &&
      this.placementL2Enabled !== false &&
      (req.enableAiTieBreak === true || (closeTopTwo && (hasDeadlineOrBudgetConstraint || ruleConflict)));
    let l2Attempted = false;
    let l2Payload: unknown[] = [];
    if (shouldInvokeL2 && this.llmRanker) {
      l2Attempted = true;
      const top3 = sorted.slice(0, 3);
      const payload = top3.map((c) => ({
        nodeId: c.nodeId,
        priorityTier: c.priorityTier,
        cost: c.cost,
        T_queue: c.tQueue,
        T_run_expected: c.tRun,
        expectedDurationSec: req.computeProfile?.expectedDurationSec ?? 30,
        energyWh: Number(c.taskEnergyWh.toFixed(4)),
        eFromBatteryWh: Number(c.eFromBattery.toFixed(4)),
        usesBattery: !c.power.isAc,
        powerSource: c.power.powerSource,
        userActiveNow: c.userActiveNow,
        occupiesUserActiveDevice: c.userActiveNow && c.isBgHeavy,
        riskScore: c.riskScore,
        reasons: c.reasons,
      }));
      l2Payload = payload;

      let timer: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('llmRanker timeout after 2000ms')), 2000);
        timer.unref?.();
      });

      try {
        const rawRes = await Promise.race([Promise.resolve(this.llmRanker(payload)), timeoutPromise]);
        const rankObj = isObj(rawRes) ? rawRes : null;
        const rankedIds: unknown = Array.isArray(rawRes) ? rawRes : rankObj?.rankedNodeIds;
        if (!Array.isArray(rankedIds) || rankedIds.length === 0 || typeof rankedIds[0] !== 'string') {
          usedLayer = 'fallback_L1';
          reason = 'llmRanker returned empty/invalid ranking; fallback to L1 winner';
        } else {
          const candidateId = rankedIds[0] as string;
          const llmCandidate = l1Map.get(candidateId);
          if (!llmCandidate) {
            usedLayer = 'fallback_L1';
            reason = `llmRanker top choice '${candidateId}' is not an L1-eligible candidate; fallback to L1`;
          } else {
            // Local hard red-line re-check (终审): energy, thermal, DataFlow, reachability.
            let redlineOk = true;
            let recheckReason = '';
            if (llmCandidate.nodeId === this.nodeId) {
              const ec = await this.checkLocalEnergyConstraint({
                taskEnergyWh: taskWhForConstraint,
                ...(reqComputeClass ? { computeClass: reqComputeClass } : {}),
                taskDurationSec: tConsGlobal,
                interactive: req.interactive ?? req.userInteractive,
                taskPriority: req.taskPriority,
              });
              if (!ec.allowed) {
                redlineOk = false;
                recheckReason = ec.reason ?? 'energy_constraint';
              }
            } else {
              const psRecheck = this.getPowerSnapshotForNodeSyncOrThrow(
                llmCandidate.nodeId,
                llmCandidate.meta,
                llmCandidate.descriptor,
              );
              const gate = this.remoteEnergyGate(llmCandidate.descriptor, llmCandidate.meta, psRecheck, {
                taskEnergyWh: taskWhForConstraint,
                taskDurationSec: tConsGlobal,
                assurance: true,
                emergencyBypass,
              });
              if (!gate.allowed) {
                redlineOk = false;
                recheckReason = gate.reason ?? 'energy_constraint';
              }
            }
            if (llmCandidate.power.thermalStatus === 'critical') {
              redlineOk = false;
              recheckReason = 'thermal_critical';
            }
            if (req.dataFlow === 'owned_nodes_only' && llmCandidate.meta.isOwnedNode !== true) {
              redlineOk = false;
              recheckReason = 'dataflow_owned_nodes_only';
            }

            if (!redlineOk) {
              usedLayer = 'fallback_L1';
              reason = `llmRanker choice failed local red-line recheck (${recheckReason}); fallback to L1`;
            } else {
              usedLayer = 'L2';
              selected = llmCandidate;
              reason = typeof rankObj?.reason === 'string' ? rankObj.reason : 'llmRanker arbitration accepted after local recheck';
              const seen = new Set<string>();
              const reordered: CandidateEval[] = [];
              for (const id of rankedIds) {
                if (typeof id === 'string' && l1Map.has(id) && !seen.has(id)) {
                  seen.add(id);
                  reordered.push(l1Map.get(id)!);
                }
              }
              for (const c of sorted) {
                if (!seen.has(c.nodeId)) reordered.push(c);
              }
              orderedCandidates = reordered;
            }
          }
        }
      } catch (err) {
        usedLayer = 'fallback_L1';
        const msg = err instanceof Error ? err.message : String(err);
        reason = `llmRanker error/timeout (${msg}); fallback to L1`;
        selected = l1Winner;
      } finally {
        if (timer) clearTimeout(timer);
      }
    }
    if (l2Attempted) {
      try {
        this.db.raw.prepare(
            'INSERT INTO calc_l2_decisions (decision_id, capability_id, task_id, l1_node_id, selected_node_id, used_layer, reason, candidates_json, result_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(
            `l2_${randomUUID()}`,
            req.capabilityId,
            req.taskId ?? null,
            l1Winner.nodeId,
            selected.nodeId,
            usedLayer,
            reason ?? null,
            JSON.stringify(l2Payload),
            JSON.stringify({ selectedNodeId: selected.nodeId, usedLayer, reason: reason ?? null }),
            new Date().toISOString(),
          );
      } catch { /* audit best-effort */ }
    }

    const resultCandidates: PlacementCandidateScore[] = orderedCandidates.map((c) => {
      const epRaw = c.meta.endpointUrl ?? c.descriptor.endpointUrl;
      const endpointUrl = typeof epRaw === 'string' && epRaw ? epRaw : undefined;
      const resourceSnapshot = (c.meta.resourceSnapshot ?? c.descriptor.resourceSnapshot ?? {
        availableMemoryMb: c.meta.availableMemoryMb ?? null,
        totalMemoryMb: c.meta.totalMemoryMb ?? null,
        cpuModel: c.meta.cpuModel ?? null,
        cpuCores: c.meta.cpuCores ?? null,
        gpuModels: c.meta.gpuModels ?? c.meta.gpus ?? [],
        powerSource: c.power.powerSource,
        soc: c.power.soc,
        thermalStatus: c.power.thermalStatus,
      }) as Record<string, unknown> | null;
      return {
        nodeId: c.nodeId,
        score: c.score,
        cost: c.cost,
        priorityTier: c.priorityTier,
        reasons: usedLayer === 'L2' && c.nodeId === selected.nodeId
          ? [`selected by L2 llmRanker: ${reason}`, ...c.reasons]
          : c.reasons,
        ...(endpointUrl !== undefined ? { endpointUrl } : {}),
        resourceSnapshot,
      };
    });

    return {
      selectedNodeId: selected.nodeId,
      ok: true,
      candidates: resultCandidates,
      rejected,
      usedLayer,
      ...(reason ? { reason } : {}),
      ...(computedLatestStart ? { latestStartTime: computedLatestStart } : {}),
    };
  }

  async dispatchTask<T = any>(
    req: PlacementRequest & { input?: unknown },
  ): Promise<{ placement: PlacementResult; result?: T; dispatchedNodeId: string | null }> {
    const placement = await this.scorePlacement(req);
    if (!placement.ok || !placement.selectedNodeId) {
      return { placement, dispatchedNodeId: placement.selectedNodeId };
    }
    if (!this.gateway) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'CalcCore dispatchTask requires a gateway', {
        details: { capabilityId: req.capabilityId },
      });
    }

    const targetNodeId = placement.selectedNodeId;
    const isLocalTarget = targetNodeId === this.nodeId;
    const computeClass = req.computeProfile?.computeClass ?? 'light';
    const unitId = (req as { unitId?: string }).unitId ?? undefined;
    const modelId = (req as { modelId?: string }).modelId ?? undefined;
    const sizeBucket = (req as { sizeBucket?: string }).sizeBucket ?? undefined;

    // Local target: run energy constraint check + reserve estimated energy before invoking.
    let reservationId: string | null = null;
    const taskId = req.taskId ?? `dispatch_${randomUUID()}`;
    let estimatedWh = computeTaskWhEstimate(req);
    let conservativeWh = estimatedWh * 1.4;
    if (isLocalTarget && this.energy) {
      if (this.energy.estimateTaskEnergy) {
        try {
          const est = this.energy.estimateTaskEnergy({
            computeClass,
            ...(req.computeProfile?.expectedDurationSec !== undefined
              ? { expectedDurationSec: req.computeProfile.expectedDurationSec }
              : {}),
          });
          if (typeof est?.energyWh?.conservative === 'number' && est.energyWh.conservative >= 0) {
            conservativeWh = est.energyWh.conservative;
            estimatedWh = typeof est.energyWh.expected === 'number' ? est.energyWh.expected : conservativeWh / 1.4;
          }
        } catch {
          // fall back to computeTaskWhEstimate
        }
      }
      const assertOpts = {
          energyWh: conservativeWh,
          computeClass,
          assurance: true,
          ...(req.computeProfile?.expectedDurationSec !== undefined
            ? { durationS: req.computeProfile.expectedDurationSec }
            : {}),
          ...(isEmergencyRequestAllowed(req) ? { userForced: req.userForced, taskPriority: req.taskPriority, interactive: req.interactive ?? req.userInteractive } : {}),
        };
      if (this.energy.assertEnergyAllowedAsync) {
        await this.energy.assertEnergyAllowedAsync(assertOpts);
      } else if (this.energy.assertEnergyAllowed) {
        this.energy.assertEnergyAllowed(assertOpts);
      } else {
        const ec = await this.checkLocalEnergyConstraint({ taskEnergyWh: conservativeWh, computeClass });
        if (!ec.allowed) {
          throw new PigException('PIG_ENERGY_CONSTRAINT', `Local energy constraint rejected dispatch: ${ec.reason ?? 'energy_constraint'}`, {
            retryable: true,
          });
        }
      }
      if (this.energy.reserveEnergy) {
        const reserveInput = { taskId, energyWh: conservativeWh };
        const res = typeof this.energy.reserveEnergyAsync === 'function'
          ? await this.energy.reserveEnergyAsync(reserveInput)
          : this.energy.reserveEnergy(reserveInput);
        reservationId = res?.reservationId ?? null;
        if (reservationId) this.taskReservations.set(taskId, reservationId);
      }
    }

    const startedAt = Date.now();
    const renewTtlMs = 10 * 60 * 1000;
    const renewTimer = reservationId
      ? setInterval(() => {
          try {
            if (typeof this.energy?.renewReservation === 'function') {
              this.energy.renewReservation(reservationId!, renewTtlMs);
            } else {
              this.energy?.renewTaskReservation?.(taskId, renewTtlMs);
            }
          } catch { /* next tick or explicit heartbeat retries */ }
        }, Math.max(1000, Math.floor(renewTtlMs / 3)))
      : undefined;
    renewTimer?.unref?.();
    try {
      const result = (await this.gateway.invoke(req.capabilityId, req.input, {
        targetNodeId,
        taskId: req.taskId,
      })) as T;
      const elapsedMs = Date.now() - startedAt;
      const rObj = isObj(result) ? (result as Record<string, any>) : {};
      const execObj = isObj(rObj.execution) ? rObj.execution : isObj(rObj.energy) ? rObj.energy : {};

      if (isLocalTarget && this.energy) {
        const resDurMs =
          typeof rObj.durationMs === 'number' && rObj.durationMs > 0
            ? rObj.durationMs
            : typeof execObj.durationMs === 'number' && execObj.durationMs > 0
              ? execObj.durationMs
              : typeof rObj.durationSec === 'number' && rObj.durationSec > 0
                ? rObj.durationSec * 1000
                : elapsedMs > 0
                  ? elapsedMs
                  : 1;
        const avgWattsFromRes =
          typeof rObj.avgWatts === 'number' && rObj.avgWatts >= 0
            ? rObj.avgWatts
            : typeof execObj.avgWatts === 'number' && execObj.avgWatts >= 0
              ? execObj.avgWatts
              : undefined;
        const explicitWh =
          typeof rObj.energyWh === 'number' && rObj.energyWh >= 0
            ? rObj.energyWh
            : typeof execObj.energyWh === 'number' && execObj.energyWh >= 0
              ? execObj.energyWh
              : undefined;
        const actualWh =
          explicitWh ?? (avgWattsFromRes !== undefined ? (avgWattsFromRes * resDurMs) / 3_600_000 : estimatedWh);
        const resolvedAvgWatts = avgWattsFromRes ?? (resDurMs > 0 ? (actualWh * 3_600_000) / resDurMs : undefined);

        if (reservationId) {
          try {
            if (this.energy.settleReservation) {
              this.energy.settleReservation(reservationId, actualWh, {
                durationMs: resDurMs,
                ...(resolvedAvgWatts !== undefined ? { avgWatts: resolvedAvgWatts } : {}),
                computeClass: (computeClass as any) || 'light',
                ...(unitId ? { unitId } : {}),
                ...(modelId ? { modelId } : {}),
                ...(sizeBucket ? { sizeBucket } : {}),
              });
            } else if (this.energy.releaseReservation) {
              this.energy.releaseReservation(reservationId, actualWh);
              this.energy.recordExecutionEnergy?.({
                ...(unitId ? { unitId } : {}),
                ...(modelId ? { modelId } : {}),
                ...(sizeBucket ? { sizeBucket } : {}),
                computeClass,
                durationMs: resDurMs,
                ...(resolvedAvgWatts !== undefined ? { avgWatts: resolvedAvgWatts } : {}),
                energyWh: actualWh,
              });
            }
          } catch {
            // Never let post-success settlement failure turn a completed task into an exception.
          }
        } else if (this.energy.recordExecutionEnergy && resolvedAvgWatts !== undefined) {
          try {
            this.energy.recordExecutionEnergy({
              ...(unitId ? { unitId } : {}),
              ...(modelId ? { modelId } : {}),
              ...(sizeBucket ? { sizeBucket } : {}),
              computeClass,
              durationMs: resDurMs,
              avgWatts: resolvedAvgWatts,
              energyWh: actualWh,
            });
          } catch {
            // best-effort telemetry
          }
        }
      }
      return { placement, result, dispatchedNodeId: targetNodeId };
    } catch (err) {
      if (reservationId && this.energy?.releaseReservation) {
        try {
          this.energy.releaseReservation(reservationId);
        } catch {
          // best-effort reservation cleanup
        }
      }
      throw err;
    } finally {
      if (renewTimer) clearInterval(renewTimer);
      if (reservationId) this.taskReservations.delete(taskId);
    }
  }

  /**
   * 探测本机真实资源（CPU 型号/核数/负载/内存，Windows 下 PowerShell CIM 尽力探测 GPU 型号），
   * 并写入 node_meta（含 availableMemoryMb 与 resourceSnapshot）。GPU 探测 4s 超时失败返回 [] 不阻塞。
   */
  async probeLocalResources(): Promise<LocalResourceSnapshot> {
    const cpus = os.cpus();
    const cpuCores = cpus.length;
    const cpuModel = cpus[0]?.model ?? 'unknown';
    const loadAvg = os.loadavg();
    let totalTicks = 0;
    let idleTicks = 0;
    for (const c of cpus) {
      const t = c.times;
      idleTicks += t.idle;
      totalTicks += t.user + t.nice + t.sys + t.idle + t.irq;
    }
    const cpuUtil = totalTicks > 0 ? Math.max(0, Math.min(1, (totalTicks - idleTicks) / totalTicks)) : null;
    const totalMemBytes = os.totalmem();
    const freeMemBytes = os.freemem();
    const gpuModels = await this.probeGpuModels();
    const collectedAt = new Date().toISOString();
    const snapshot: LocalResourceSnapshot = {
      deliveryClass: 'official_core',
      nodeId: this.nodeId,
      cpuModel,
      cpuCores,
      logicalCores: cpuCores,
      cpuUtil,
      loadAvg,
      totalMemBytes,
      freeMemBytes,
      memAvailableBytes: freeMemBytes,
      totalMemoryMb: Math.round(totalMemBytes / (1024 * 1024)),
      freeMemoryMb: Math.round(freeMemBytes / (1024 * 1024)),
      availableMemoryMb: Math.round(freeMemBytes / (1024 * 1024)),
      gpuModels,
      gpus: gpuModels,
      collectedAt,
    };
    this.setNodeMeta(this.nodeId, {
      cpuModel: snapshot.cpuModel,
      cpuCores: snapshot.cpuCores,
      loadAvg: snapshot.loadAvg,
      cpuUtil: snapshot.cpuUtil ?? undefined,
      totalMemoryBytes: totalMemBytes,
      freeMemoryBytes: freeMemBytes,
      totalMemoryMb: snapshot.totalMemoryMb,
      freeMemoryMb: snapshot.freeMemoryMb,
      availableMemoryMb: snapshot.availableMemoryMb,
      gpuModels,
      gpus: gpuModels,
      resourceSnapshot: { ...snapshot } as unknown as Record<string, unknown>,
    });
    return snapshot;
  }

  private probeGpuModels(): Promise<string[]> {
    if (process.platform !== 'win32') return Promise.resolve([]);
    return new Promise((resolve) => {
      let child;
      try {
        child = spawn(
          'powershell.exe',
          [
            '-NoProfile',
            '-NonInteractive',
            '-Command',
            'Get-CimInstance Win32_VideoController | Select-Object -ExpandProperty Name | ConvertTo-Json -Compress',
          ],
          { shell: false, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true },
        );
      } catch {
        resolve([]);
        return;
      }
      let out = '';
      let done = false;
      const finish = (val: string[]) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(val);
      };
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish([]);
      }, 4000);
      timer.unref?.();
      child.stdout?.on('data', (d: Buffer) => {
        out += d.toString('utf8');
      });
      child.on('error', () => finish([]));
      child.on('close', (code) => {
        if (code !== 0) return finish([]);
        try {
          const trimmed = out.trim();
          if (!trimmed) return finish([]);
          const parsed = JSON.parse(trimmed) as unknown;
          const arr = Array.isArray(parsed) ? parsed : [parsed];
          finish(arr.filter((x): x is string => typeof x === 'string' && x.trim().length > 0));
        } catch {
          finish([]);
        }
      });
    });
  }

  private mapTaskRow(r: Record<string, any>): CalcTaskRecord {
    const taskId = String(r.task_id);
    const attemptId = Number(r.attempt_id);
    const fencingToken = Number(r.fencing_token);
    const nodeId = String(r.node_id);
    const capabilityId = String(r.capability_id);
    const status = String(r.status);
    const checkpointRef = r.checkpoint_ref === null || r.checkpoint_ref === undefined ? null : String(r.checkpoint_ref);
    const updatedAt = String(r.updated_at);
    return {
      taskId,
      attemptId,
      fencingToken,
      nodeId,
      capabilityId,
      status,
      checkpointRef,
      updatedAt,
      task_id: taskId,
      attempt_id: attemptId,
      fencing_token: fencingToken,
      node_id: nodeId,
      capability_id: capabilityId,
      checkpoint_ref: checkpointRef,
      updated_at: updatedAt,
    };
  }

  private mustTaskRow(taskId: string): Record<string, any> {
    const row = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE task_id = ?').get(taskId) as Record<string, any> | undefined;
    if (!row) {
      throw new PigException('PIG_NOT_FOUND', `calc task ${taskId} not found`, { retryable: false });
    }
    return row;
  }

  private insertTaskEvent(
    taskId: string,
    attemptId: number,
    nodeId: string,
    fencingToken: number,
    event: string,
    detail?: Record<string, unknown>,
  ): void {
    this.db.raw.prepare(
        'INSERT INTO calc_task_events (task_id, attempt_id, node_id, fencing_token, event, detail_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(taskId, attemptId, nodeId, fencingToken, event, detail ? JSON.stringify(detail) : null, new Date().toISOString());
  }

  /** Read-only filtered list of Calc task records (public query helper; never mutates ownership or attempts). */
  listTasks(filter?: { nodeId?: string; limit?: number }): CalcTaskRecord[] {
    const limit = Math.min(500, Math.max(1, Math.floor(filter?.limit ?? 100)));
    let rows: Array<Record<string, any>>;
    if (filter?.nodeId) {
      rows = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE node_id = ? ORDER BY updated_at DESC LIMIT ?').all(filter.nodeId, limit) as Array<Record<string, any>>;
    } else {
      rows = this.db.raw.prepare('SELECT * FROM calc_tasks ORDER BY updated_at DESC LIMIT ?').all(limit) as Array<Record<string, any>>;
    }
    return rows.map((r) => this.mapTaskRow(r));
  }

  getTask(taskId: string): CalcTaskRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE task_id = ?').get(taskId) as Record<string, any> | undefined;
    return row ? this.mapTaskRow(row) : null;
  }

  beginTask(
    taskId: string,
    nodeId: string,
    opts?: {
      capabilityId?: string;
      attemptId?: number;
      fencingToken?: number;
      checkpointRef?: string;
      status?: string;
      reservationId?: string;
    },
  ): CalcTaskRecord {
    if (typeof taskId !== 'string' || !taskId || typeof nodeId !== 'string' || !nodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'beginTask requires non-empty taskId and nodeId');
    }
    if (opts?.reservationId) this.taskReservations.set(taskId, opts.reservationId);
    return this.db.tx(() => {
      const existing = this.db.raw.prepare('SELECT * FROM calc_tasks WHERE task_id = ?').get(taskId) as Record<string, any> | undefined;
      const nowIso = new Date().toISOString();
      const attemptId = opts?.attemptId ?? (existing ? Number(existing.attempt_id) + 1 : 1);
      const fencingToken = opts?.fencingToken ?? (existing ? Number(existing.fencing_token) + 1 : 1);
      const capabilityId = opts?.capabilityId ?? existing?.capability_id ?? 'task.run';
      const status = opts?.status ?? 'running';
      const checkpointRef = opts?.checkpointRef ?? (existing?.checkpoint_ref ?? null);
      if (existing) {
        // Mark previous active attempt superseded so stale holders are fenced out.
        this.db.raw.prepare("UPDATE calc_task_attempts SET status = 'superseded', updated_at = ? WHERE task_id = ? AND attempt_id = ?")
          .run(nowIso, taskId, Number(existing.attempt_id));
        this.db.raw.prepare(
            'UPDATE calc_tasks SET attempt_id = ?, fencing_token = ?, node_id = ?, capability_id = ?, status = ?, checkpoint_ref = ?, updated_at = ? WHERE task_id = ?',
          )
          .run(attemptId, fencingToken, nodeId, capabilityId, status, checkpointRef, nowIso, taskId);
      } else {
        this.db.raw.prepare(
            'INSERT INTO calc_tasks (task_id, attempt_id, fencing_token, node_id, capability_id, status, checkpoint_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          )
          .run(taskId, attemptId, fencingToken, nodeId, capabilityId, status, checkpointRef, nowIso);
      }
      this.db.raw.prepare(
          'INSERT INTO calc_task_attempts (task_id, attempt_id, node_id, fencing_token, status, checkpoint_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
            'ON CONFLICT(task_id, attempt_id) DO UPDATE SET node_id = excluded.node_id, fencing_token = excluded.fencing_token, status = excluded.status, updated_at = excluded.updated_at',
        )
        .run(taskId, attemptId, nodeId, fencingToken, status, checkpointRef, nowIso);
      this.insertTaskEvent(taskId, attemptId, nodeId, fencingToken, 'begin_task', { previousNodeId: existing?.node_id ?? null });
      return this.mapTaskRow(this.mustTaskRow(taskId));
    });
  }

  heartbeatTask(
    taskId: string,
    token?: number,
    opts?: { checkpointRef?: string; renewEnergy?: boolean; energyTtlMs?: number },
  ): CalcTaskRecord {
    if (opts?.renewEnergy !== false) {
      try {
        const linkedResId = this.taskReservations.get(taskId);
        const ttl = opts?.energyTtlMs ?? 10 * 60 * 1000;
        if (linkedResId && typeof this.energy?.renewReservation === 'function') {
          this.energy.renewReservation(linkedResId, ttl);
        } else if (this.energy?.renewTaskReservation) {
          this.energy.renewTaskReservation(taskId, ttl);
        }
      } catch { /* energy renewal best-effort; next heartbeat retries */ }
    }
    return this.db.tx(() => {
      const row = this.mustTaskRow(taskId);
      if (typeof token === 'number' && Number(row.fencing_token) !== token) {
        throw new PigException('PIG_LEASE_LOST', `Stale fencing token for task ${taskId}: expected ${row.fencing_token}, got ${token}`, {
          retryable: false,
        });
      }
      const nowIso = new Date().toISOString();
      const checkpointRef = opts?.checkpointRef !== undefined ? opts.checkpointRef : row.checkpoint_ref;
      this.db.raw.prepare('UPDATE calc_tasks SET updated_at = ?, checkpoint_ref = ? WHERE task_id = ?').run(nowIso, checkpointRef, taskId);
      this.db.raw.prepare('UPDATE calc_task_attempts SET updated_at = ?, checkpoint_ref = ? WHERE task_id = ? AND attempt_id = ?')
        .run(nowIso, checkpointRef, taskId, Number(row.attempt_id));
      return this.mapTaskRow(this.mustTaskRow(taskId));
    });
  }

  /** 校验写入者持有的 fencingToken；令牌过期抛 PIG_LEASE_LOST 防止旧主写入。 */
  assertTaskFencing(taskId: string, token: number): CalcTaskRecord {
    const row = this.mustTaskRow(taskId);
    if (Number(row.fencing_token) !== Number(token)) {
      throw new PigException('PIG_LEASE_LOST', `Fencing token mismatch for task ${taskId}: current=${row.fencing_token}, provided=${token}`, {
        retryable: false,
        details: { taskId, currentToken: Number(row.fencing_token), providedToken: Number(token) },
      });
    }
    return this.mapTaskRow(row);
  }

  completeTask(taskId: string, token: number, status = 'completed'): CalcTaskRecord {
    return this.db.tx(() => {
      this.assertTaskFencing(taskId, token);
      this.taskReservations.delete(taskId);
      const nowIso = new Date().toISOString();
      this.db.raw.prepare('UPDATE calc_tasks SET status = ?, updated_at = ? WHERE task_id = ?').run(status, nowIso, taskId);
      const row = this.mustTaskRow(taskId);
      this.db.raw.prepare('UPDATE calc_task_attempts SET status = ?, updated_at = ? WHERE task_id = ? AND attempt_id = ?')
        .run(status, nowIso, taskId, Number(row.attempt_id));
      return this.mapTaskRow(row);
    });
  }

  /**
   * 任务级 checkpoint 迁移（应用级 handoff）：通过递增 fencingToken/attempt_id、停止旧节点任务并在新节点重新拉起
   * 带新 fencingToken 的执行来防止脑裂双跑。
   * 注意：这是应用层任务级 checkpoint 迁移，不是操作系统/CPU 指令级进程内存热迁移（live process migration）。
   */
  async migrateTask(
    taskId: string,
    toNodeId: string,
    opts: MigrateTaskOptions = {},
  ): Promise<{
    deliveryClass: 'official_core';
    taskId: string;
    nodeId: string;
    attemptId: number;
    fencingToken: number;
    status: string;
    checkpointRef: string | null;
    previousNodeId: string;
    previousAttemptId: number;
    previousFencingToken: number;
    result?: unknown;
    task: CalcTaskRecord;
  }> {
    if (typeof toNodeId !== 'string' || !toNodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'migrateTask requires non-empty toNodeId');
    }
    const row = this.mustTaskRow(taskId);
    const fromNodeId = String(row.node_id);
    const previousAttemptId = Number(row.attempt_id);
    const previousFencingToken = Number(row.fencing_token);
    const checkpointRef = opts.checkpointRef ?? (row.checkpoint_ref as string | null);

    if (fromNodeId === toNodeId) {
      const current = this.mapTaskRow(row);
      return {
        deliveryClass: 'official_core',
        taskId: current.taskId,
        nodeId: current.nodeId,
        attemptId: current.attemptId,
        fencingToken: current.fencingToken,
        status: current.status,
        checkpointRef: current.checkpointRef,
        previousNodeId: fromNodeId,
        previousAttemptId,
        previousFencingToken,
        task: current,
      };
    }

    const stopCap = opts.stopCapabilityId ?? 'task.stop';
    const invokeNew = !opts.skipInvoke;

    // Step 1: Confirm old node task stopped BEFORE issuing new credentials (prevents dual-run split brain).
    if (invokeNew) {
      if (fromNodeId !== this.nodeId) {
        if (!this.gateway) {
          throw new PigException('PIG_PRECONDITION_FAILED', `Cannot verify task.stop on remote node ${fromNodeId} without gateway; migration aborted`, {
            retryable: false,
          });
        }
        try {
          await this.gateway.invoke(
            stopCap,
            {
              taskId,
              attemptId: previousAttemptId,
              fencingToken: previousFencingToken,
              reason: 'migrate',
              checkpointRef,
            },
            { targetNodeId: fromNodeId, timeoutMs: opts.stopTimeoutMs ?? 15_000, silent: true },
          );
        } catch (err) {
          this.insertTaskEvent(taskId, previousAttemptId, fromNodeId, previousFencingToken, 'migrate_aborted_stop_failed', {
            toNodeId,
            error: err instanceof Error ? err.message : String(err),
          });
          // Row left untouched: old token & old owner remain authoritative, new node never started.
          throw toPigException(err);
        }
      } else if (this.gateway) {
        // Local old node: best-effort stop (local runtime coordinates own executors).
        try {
          await this.gateway.invoke(
            stopCap,
            { taskId, attemptId: previousAttemptId, fencingToken: previousFencingToken, reason: 'migrate', checkpointRef },
            { targetNodeId: this.nodeId, timeoutMs: opts.stopTimeoutMs ?? 10_000, silent: true },
          );
        } catch {
          // Non-remote old node: proceed after fencing token bump below invalidates local stale writers.
        }
      }
    }

    // Step 2: Atomically fence old attempt (migrating_old_stopped), bump fencing_token & attempt_id for new owner.
    const { newAttemptId, newFencingToken } = this.db.tx(() => {
      const cur = this.mustTaskRow(taskId);
      if (Number(cur.fencing_token) !== previousFencingToken || String(cur.node_id) !== fromNodeId) {
        throw new PigException('PIG_CONFLICT', `Task ${taskId} ownership changed concurrently during migration`, { retryable: false });
      }
      const nowIso = new Date().toISOString();
      const nextAttempt = Number(cur.attempt_id) + 1;
      const nextToken = Number(cur.fencing_token) + 1;
      const capabilityId = opts.capabilityId ?? String(cur.capability_id);

      this.db.raw.prepare("UPDATE calc_task_attempts SET status = 'migrating_old_stopped', updated_at = ? WHERE task_id = ? AND attempt_id = ?")
        .run(nowIso, taskId, Number(cur.attempt_id));
      this.db.raw.prepare(
          'UPDATE calc_tasks SET attempt_id = ?, fencing_token = ?, node_id = ?, capability_id = ?, status = ?, checkpoint_ref = ?, updated_at = ? WHERE task_id = ?',
        )
        .run(nextAttempt, nextToken, toNodeId, capabilityId, 'migrating_old_stopped', checkpointRef, nowIso, taskId);
      this.db.raw.prepare(
          'INSERT INTO calc_task_attempts (task_id, attempt_id, node_id, fencing_token, status, checkpoint_ref, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(taskId, nextAttempt, toNodeId, nextToken, 'migrating_in', checkpointRef, nowIso);
      this.insertTaskEvent(taskId, Number(cur.attempt_id), fromNodeId, previousFencingToken, 'migrating_old_stopped', {
        toNodeId,
        newAttemptId: nextAttempt,
        newFencingToken: nextToken,
      });
      return { newAttemptId: nextAttempt, newFencingToken: nextToken };
    });

    let execResult: unknown;
    let finalStatus = 'running';
    if (invokeNew) {
      if (!this.gateway) {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'CalcCore migrateTask requires gateway to start task on target node');
      }
      const capabilityId = opts.capabilityId ?? String(row.capability_id);
      const payload: Record<string, unknown> = {
        ...(isObj(opts.input) ? opts.input : {}),
        taskId,
        attemptId: newAttemptId,
        fencingToken: newFencingToken,
        ...(checkpointRef !== null ? { checkpointRef } : {}),
        ...(!isObj(opts.input) && opts.input !== undefined ? { input: opts.input } : {}),
      };
      try {
        execResult = await this.gateway.invoke(capabilityId, payload, {
          targetNodeId: toNodeId,
          taskId,
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
        });
        const st = isObj(execResult) ? execResult.status : undefined;
        if (typeof st === 'string' && ['completed', 'succeeded', 'failed', 'queued', 'running'].includes(st)) {
          finalStatus = st === 'succeeded' ? 'completed' : st;
        }
      } catch (err) {
        this.db.tx(() => {
          const nowIso = new Date().toISOString();
          // Keep new fencingToken & toNodeId (fail-safe: old owner never regains write authority).
          this.db.raw.prepare('UPDATE calc_tasks SET status = ?, updated_at = ? WHERE task_id = ?').run('failed', nowIso, taskId);
          this.db.raw.prepare('UPDATE calc_task_attempts SET status = ?, updated_at = ? WHERE task_id = ? AND attempt_id = ?')
            .run('failed', nowIso, taskId, newAttemptId);
          this.insertTaskEvent(taskId, newAttemptId, toNodeId, newFencingToken, 'migrate_target_invoke_failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
        throw toPigException(err);
      }
    } else {
      finalStatus = 'migrated';
    }

    const updated = this.db.tx(() => {
      const nowIso = new Date().toISOString();
      this.db.raw.prepare('UPDATE calc_tasks SET status = ?, updated_at = ? WHERE task_id = ?').run(finalStatus, nowIso, taskId);
      this.db.raw.prepare('UPDATE calc_task_attempts SET status = ?, updated_at = ? WHERE task_id = ? AND attempt_id = ?')
        .run(finalStatus, nowIso, taskId, newAttemptId);
      return this.mapTaskRow(this.mustTaskRow(taskId));
    });

    return {
      deliveryClass: 'official_core',
      taskId: updated.taskId,
      nodeId: updated.nodeId,
      attemptId: updated.attemptId,
      fencingToken: updated.fencingToken,
      status: updated.status,
      checkpointRef: updated.checkpointRef,
      previousNodeId: fromNodeId,
      previousAttemptId,
      previousFencingToken,
      ...(execResult !== undefined ? { result: execResult } : {}),
      task: updated,
    };
  }
}
