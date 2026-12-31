import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { PigException } from '@pig/contract';
import { SqliteDb } from '@pig/storage';
import {
  EnergyModeSchema,
  makeDefaultDesktopSnapshot,
  normalizePowerSnapshot,
  type EnergyMode,
  type PowerSnapshot,
} from './snapshot.js';
import { evaluateModeSchedules, parseModeScheduleRules, type EnergyModeScheduleRule } from './mode-schedules.js';

export interface EnergyModeScheduleApplyResult {
  changed: boolean;
  fromMode: EnergyMode;
  toMode: EnergyMode;
  matchedRuleId: string | null;
  reason: string;
  manualHoldUntilMs?: number | null;
}

export type ComputeClass = 'light' | 'cpu_heavy' | 'gpu_req' | 'npu_opt';

export interface EstimateProfile {
  computeClass?: ComputeClass;
  unitId?: string;
  modelId?: string;
  sizeBucket?: string;
  expectedDurationSec?: number;
  defaultWattsHint?: number;
}

export interface TaskEnergyEstimate {
  runtimeSec: { expected: number; conservative: number };
  energyWh: { min: number; expected: number; conservative: number };
  confidence: 'low' | 'medium' | 'high';
  expectedWatts: number;
  samples: number;
  source: 'template' | 'history';
  key: string;
}

export interface EnergyReservation {
  reservationId: string;
  taskId: string;
  energyWh: number;
  validUntilTaskStart: number;
  state: 'active' | 'released' | 'expired';
  validUntil?: number;
}

export interface EnergySettlementResult {
  reservationId: string;
  taskId: string;
  reservedWh: number;
  actualWh: number;
  deltaWh: number;
  released: boolean;
  settledAt: string;
}

export interface BudgetState {
  acPower: boolean;
  battery_unknown?: boolean;
  stale?: boolean;
  E_now: number | null;
  E_reserve: number;
  E_committed: number;
  E_allocatable: number;
  reservePercent: number;
  usableFullCapacityWh: number | null;
  estimatedRuntimeSec: number | null;
  currencyNote?: string;
  batterySaverOn?: boolean | null;
  thermalStatus?: string;
  snapshot?: PowerSnapshot;
}

export interface EnergyConstraintResult {
  allowed: boolean;
  reason?: string;
  reasons: string[];
  hardConstraints: string[];
  thermalStatus: string;
}

export interface EnergyConstraintOptions {
  taskEnergyWh?: number;
  energyWh?: number;
  computeClass?: ComputeClass | string;
  expectedDurationSec?: number;
  taskDurationSec?: number;
  durationS?: number;
  allowEmergencyReserve?: boolean;
  interactive?: boolean;
  userInteractive?: boolean;
  taskPriority?: string;
  userForced?: boolean;
  forceAuthorized?: boolean;
  userAuthorized?: boolean;
  explicitUserOverride?: boolean;
  assurance?: boolean;
  guaranteed?: boolean;
  allowStale?: boolean;
}

export interface ReserveEnergyInput {
  taskId: string;
  energyWh?: number;
  taskEnergyWh?: number;
  estimate?: { energyWh: { conservative: number; expected?: number } };
  computeClass?: ComputeClass;
  expectedDurationSec?: number;
  ttlMs?: number;
  validUntil?: number | string;
  reservationId?: string;
  allowStale?: boolean;
}

export interface DischargeRecalibrateInfo {
  recalibrate: true;
  /** Remaining energy required by the task estimate, in Wh (not runtime seconds). */
  adjustedEremainingEst: number;
  remainingTaskWh?: number;
  reserveWh?: number;
  deficitWh?: number;
  remainingRuntimeSec?: number;
}
interface HistoryRow {
  key: string;
  samples: number;
  ewma_watts: number;
  ewma_duration_sec: number;
  m2: number;
}

const TEMPLATE_WATTS: Record<ComputeClass, number> = {
  light: 8,
  cpu_heavy: 45,
  gpu_req: 120,
  npu_opt: 18,
};

const MIGRATIONS = [
  {
    version: 5000,
    name: 'energy_core_init',
    sql: `
      CREATE TABLE IF NOT EXISTS power_snapshots (
        node_id TEXT PRIMARY KEY,
        snapshot_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS energy_history (
        key TEXT PRIMARY KEY,
        samples INTEGER NOT NULL,
        ewma_watts REAL NOT NULL,
        ewma_duration_sec REAL NOT NULL,
        m2 REAL NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS energy_reservations (
        reservation_id TEXT PRIMARY KEY,
        task_id TEXT NOT NULL,
        energy_wh REAL NOT NULL,
        state TEXT NOT NULL,
        valid_until INTEGER NOT NULL,
        created_at TEXT NOT NULL,
        released_at TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_energy_reservations_state ON energy_reservations(state, valid_until);
    `,
  },
  {
    version: 5001,
    name: 'energy_core_meta',
    sql: `
      CREATE TABLE IF NOT EXISTS energy_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `,
  },
  {
    version: 5002,
    name: 'energy_execution_ledger',
    sql: `
      CREATE TABLE IF NOT EXISTS energy_executions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        kind TEXT NOT NULL,
        reservation_id TEXT,
        history_key TEXT,
        reserved_wh REAL,
        actual_wh REAL,
        delta_wh REAL,
        duration_sec REAL,
        avg_watts REAL,
        energy_wh REAL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_energy_executions_res ON energy_executions(reservation_id);
    `,
  },
];

export function isAcPowerSource(s: PowerSnapshot): boolean {
  if (s.netDischarging === true || s.adapterOrInputQuality === 'limited') return false;
  // USB must explicitly report adequate input quality to count as non-battery AC budget.
  if (s.powerSource === 'usb') return s.adapterOrInputQuality === 'adequate';
  if (s.powerSource === 'ac' || s.powerSource === 'dock') return true;
  if (
    (s.chargingState === 'charging' || s.chargingState === 'full') &&
    s.powerSource !== 'battery' &&
    s.powerSource !== 'unknown' &&
    s.powerSource !== 'wireless'
  ) {
    return true;
  }
  return false;
}

/** Emergency Reserve only yields to explicit interactive work or explicit user-authorized force. */
export function isEmergencyReserveBypassAllowed(opts: EnergyConstraintOptions): boolean {
  if (opts.interactive === true || opts.userInteractive === true || opts.taskPriority === 'interactive') return true;
  if (opts.userForced === true || opts.forceAuthorized === true || opts.explicitUserOverride === true) return true;
  if (opts.allowEmergencyReserve === true && opts.userAuthorized === true) return true;
  return false;
}

export class EnergyCore {
  readonly nodeId: string;
  readonly db: SqliteDb;
  reservePercent: number;
  defaultFullCapacityWh: number;

  private readonly ownsDb: boolean;
  private sampler?: () => Promise<PowerSnapshot | Record<string, unknown>> | PowerSnapshot | Record<string, unknown>;
  private baselineWatts: number;
  private dischargeHighStreak = 0;
  private lastEstimatedWatts?: number;
  private onRecalibrate?: (info: DischargeRecalibrateInfo) => void;
  private defaultComputeClass?: ComputeClass;
  private lastEstimatedRuntimeSec = 60;
  private lastEstimatedConservativeWh?: number;
  private refreshInFlight?: Promise<PowerSnapshot>;

  constructor(opts: {
    nodeId: string;
    db?: SqliteDb;
    reservePercent?: number;
    defaultFullCapacityWh?: number;
    defaultComputeClass?: ComputeClass;
    onRecalibrate?: (info: DischargeRecalibrateInfo) => void;
  }) {
    if (!opts || typeof opts.nodeId !== 'string' || !opts.nodeId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'EnergyCore requires nodeId');
    }
    this.nodeId = opts.nodeId;
    this.ownsDb = !opts.db;
    if (opts.db) {
      this.db = opts.db;
    } else {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-energy-${opts.nodeId}-`));
      this.db = new SqliteDb(path.join(dir, 'energy.db'));
    }
    this.reservePercent = typeof opts.reservePercent === 'number' ? opts.reservePercent : 0.2;
    this.defaultFullCapacityWh =
      typeof opts.defaultFullCapacityWh === 'number' && opts.defaultFullCapacityWh > 0
        ? opts.defaultFullCapacityWh
        : 60;
    this.baselineWatts = 20;
    this.onRecalibrate = opts.onRecalibrate;
    this.defaultComputeClass = opts.defaultComputeClass;
    this.db.migrate(MIGRATIONS);
    try {
      if (this.getModeSchedules().length > 0) this.startModeScheduleLoop();
    } catch { /* schedule meta read failure never blocks EnergyCore init */ }
  }

  // Autonomy ladder execution primitives (persisted so protective state survives restart)
  private autonomyExtraReservePercentValue = 0;
  private autonomyHardPauseValue = false;

  getAutonomyExtraReservePercent(): number {
    const raw = this.readEnergyMeta('autonomy_extra_reserve_pct');
    const n = raw !== null ? Number(raw) : NaN;
    if (Number.isFinite(n) && n >= 0 && n <= 0.6) return n;
    return this.autonomyExtraReservePercentValue;
  }

  setAutonomyExtraReservePercent(pct: number): void {
    if (typeof pct !== 'number' || !Number.isFinite(pct) || pct < 0 || pct > 0.6) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'autonomyExtraReservePercent must be between 0 and 0.6', { retryable: false });
    }
    this.autonomyExtraReservePercentValue = pct;
    this.writeEnergyMeta('autonomy_extra_reserve_pct', String(pct));
  }

  private autonomyMaxConcurrentStepsValue?: number;

  getAutonomyMaxConcurrentSteps(): number | undefined {
    return this.autonomyMaxConcurrentStepsValue;
  }

  setAutonomyMaxConcurrentSteps(cap: number | undefined): void {
    if (cap === undefined) {
      this.autonomyMaxConcurrentStepsValue = undefined;
      return;
    }
    if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1 || cap > 64) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'autonomyMaxConcurrentSteps must be an integer in 1..64 or undefined to clear', { retryable: false });
    }
    this.autonomyMaxConcurrentStepsValue = cap;
  }

  getAutonomyHardPause(): boolean {
    const raw = this.readEnergyMeta('autonomy_hard_pause');
    if (raw !== null) return raw === '1' || raw === 'true';
    return this.autonomyHardPauseValue;
  }

  setAutonomyHardPause(active: boolean): void {
    this.autonomyHardPauseValue = active === true;
    this.writeEnergyMeta('autonomy_hard_pause', active === true ? '1' : '0');
  }


  /** Incremental runtime tuning; defaults preserve historical values (0.2 / 60Wh). */
  configure(opts: {
    reservePercent?: number;
    defaultFullCapacityWh?: number;
    defaultComputeClass?: ComputeClass;
    onRecalibrate?: (info: DischargeRecalibrateInfo) => void;
  } = {}): void {
    if (typeof opts.reservePercent === 'number' && Number.isFinite(opts.reservePercent)) {
      this.reservePercent = opts.reservePercent;
    }
    if (typeof opts.defaultFullCapacityWh === 'number' && Number.isFinite(opts.defaultFullCapacityWh) && opts.defaultFullCapacityWh > 0) {
      this.defaultFullCapacityWh = opts.defaultFullCapacityWh;
    }
    if (opts.defaultComputeClass) this.defaultComputeClass = opts.defaultComputeClass;
    if (opts.onRecalibrate) this.onRecalibrate = opts.onRecalibrate;
  }

  setOnRecalibrate(fn?: (info: DischargeRecalibrateInfo) => void): void {
    this.onRecalibrate = fn;
  }

  close(): void {
    this.stopModeScheduleLoop();
    if (this.ownsDb) this.db.close();
  }

  setSnapshot(snapshot: unknown): PowerSnapshot {
    const rawNodeId =
      snapshot && typeof snapshot === 'object' && typeof (snapshot as { nodeId?: unknown }).nodeId === 'string'
        ? (snapshot as { nodeId: string }).nodeId
        : this.nodeId;
    const normalized = normalizePowerSnapshot(snapshot, rawNodeId, this.defaultFullCapacityWh);
    const staleCleared: Record<string, unknown> = { ...normalized };
    delete staleCleared.stale;
    const clean = normalizePowerSnapshot(staleCleared, rawNodeId, this.defaultFullCapacityWh);
    this.db.raw.prepare(
        'INSERT INTO power_snapshots (node_id, snapshot_json, updated_at) VALUES (?, ?, ?) ' +
          'ON CONFLICT(node_id) DO UPDATE SET snapshot_json = excluded.snapshot_json, updated_at = excluded.updated_at',
      )
      .run(rawNodeId, JSON.stringify(clean), Date.now());
    for (const fn of this.powerSnapshotListeners) {
      try { fn(clean); } catch { /* listener errors never break snapshot persistence */ }
    }
    return clean;
  }

  private readonly powerSnapshotListeners = new Set<(snap: PowerSnapshot) => void>();

  /** Subscribe to every persisted PowerSnapshot update (sampler refresh or explicit setSnapshot). Returns unsubscribe. */
  onPowerSnapshot(listener: (snap: PowerSnapshot) => void): () => void {
    this.powerSnapshotListeners.add(listener);
    return () => { this.powerSnapshotListeners.delete(listener); };
  }

  private readStoredSnapshot(nodeId?: string): PowerSnapshot | null {
    const target = nodeId ?? this.nodeId;
    const row = this.db.raw.prepare('SELECT snapshot_json FROM power_snapshots WHERE node_id = ?')
      .get(target) as { snapshot_json: string } | undefined;
    if (row) return JSON.parse(row.snapshot_json) as PowerSnapshot;
    if (nodeId) return null;
    const anyRow = this.db.raw.prepare('SELECT snapshot_json FROM power_snapshots ORDER BY updated_at DESC LIMIT 1')
      .get() as { snapshot_json: string } | undefined;
    return anyRow ? (JSON.parse(anyRow.snapshot_json) as PowerSnapshot) : null;
  }

  private isExpired(s: PowerSnapshot): boolean {
    const exp = Date.parse(s.expiresAt);
    return Number.isFinite(exp) && exp <= Date.now();
  }

  private isSnapshotStale(s: PowerSnapshot): boolean {
    return s.stale === true || this.isExpired(s);
  }

  getPowerSnapshot(nodeId?: string): PowerSnapshot | Promise<PowerSnapshot> {
    const stored = this.readStoredSnapshot(nodeId);
    if (!stored) {
      if (!nodeId && this.sampler) return this.refreshSnapshot();
      return makeDefaultDesktopSnapshot(nodeId ?? this.nodeId);
    }
    if (this.isExpired(stored)) {
      if (!nodeId && this.sampler) return this.refreshSnapshot().catch(() => ({ ...stored, stale: true }));
      return { ...stored, stale: true };
    }
    return { ...stored, stale: false };
  }

  setPowerSampler(
    fn: (() => Promise<PowerSnapshot | Record<string, unknown>> | PowerSnapshot | Record<string, unknown>) | undefined,
  ): void {
    this.sampler = fn;
  }

  async refreshSnapshot(): Promise<PowerSnapshot> {
    if (this.refreshInFlight) return this.refreshInFlight;
    if (this.sampler) {
      const pending = (async () => {
        const sampled = await this.sampler!();
        const saved = this.setSnapshot(sampled);
        return { ...saved, stale: false };
      })();
      this.refreshInFlight = pending;
      try {
        return await pending;
      } finally {
        if (this.refreshInFlight === pending) this.refreshInFlight = undefined;
      }
    }
    return this.getPowerSnapshotSync();
  }

  /** Async budget state that refreshes stale/expired snapshots via the configured sampler when available. */
  async getBudgetStateAsync(snapshot?: unknown): Promise<BudgetState> {
    let snap: PowerSnapshot = snapshot
      ? normalizePowerSnapshot(snapshot, this.nodeId, this.defaultFullCapacityWh)
      : this.getPowerSnapshotSync();
    if (this.isSnapshotStale(snap) && this.sampler) {
      try {
        snap = await this.refreshSnapshot();
      } catch {
        snap = { ...snap, stale: true };
      }
    }
    return this.getBudgetState(snap);
  }

  private getPowerSnapshotSync(): PowerSnapshot {
    const stored = this.readStoredSnapshot();
    if (!stored) return makeDefaultDesktopSnapshot(this.nodeId);
    if (this.isExpired(stored)) return { ...stored, stale: true };
    return { ...stored, stale: false };
  }

  private historyKey(profile: {
    unitId?: string;
    modelId?: string;
    sizeBucket?: string;
    computeClass?: string;
  }): string {
    return `${profile.unitId ?? '-'}:${profile.modelId ?? '-'}:${profile.sizeBucket ?? 'default'}:${profile.computeClass ?? 'light'}`;
  }

  estimateTaskEnergy(profile: EstimateProfile = {}): TaskEnergyEstimate {
    const computeClass: ComputeClass = profile.computeClass ?? 'light';
    const priorWatts = TEMPLATE_WATTS[computeClass] ?? TEMPLATE_WATTS.light;
    const key = this.historyKey({ ...profile, computeClass });
    const row = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
      .get(key) as HistoryRow | undefined;

    const samples = row ? Number(row.samples) : 0;
    const hasHistory = Boolean(row) && samples > 0;
    const expectedWatts = hasHistory
      ? Number(row!.ewma_watts)
      : typeof profile.defaultWattsHint === 'number' && profile.defaultWattsHint > 0
        ? profile.defaultWattsHint
        : priorWatts;
    const expectedRuntimeSec =
      typeof profile.expectedDurationSec === 'number' && profile.expectedDurationSec > 0
        ? profile.expectedDurationSec
        : hasHistory && Number(row!.ewma_duration_sec) > 0
          ? Number(row!.ewma_duration_sec)
          : 60;

    let varianceFactor = 1.4;
    if (hasHistory && samples >= 5) {
      const variance = Math.max(0, Number(row!.m2));
      const stddev = Math.sqrt(variance);
      if (expectedWatts > 0 && stddev / expectedWatts > 0.35) varianceFactor = 1.5;
    }

    const expectedWh = (expectedWatts * expectedRuntimeSec) / 3600;
    const confidence: TaskEnergyEstimate['confidence'] =
      samples >= 30 ? 'high' : samples >= 5 ? 'medium' : 'low';

    this.lastEstimatedWatts = expectedWatts;
    this.baselineWatts = expectedWatts;
    this.lastEstimatedRuntimeSec = expectedRuntimeSec * varianceFactor;
    this.lastEstimatedConservativeWh = (expectedWh * varianceFactor);

    return {
      runtimeSec: {
        expected: expectedRuntimeSec,
        conservative: expectedRuntimeSec * varianceFactor,
      },
      energyWh: {
        min: expectedWh * 0.8,
        expected: expectedWh,
        conservative: expectedWh * varianceFactor,
      },
      confidence,
      expectedWatts,
      samples,
      source: hasHistory ? 'history' : 'template',
      key,
    };
  }

  recordExecutionEnergy(input: {
    unitId?: string;
    modelId?: string;
    sizeBucket?: string;
    computeClass?: ComputeClass;
    durationSec?: number;
    durationMs?: number;
    avgWatts?: number;
    energyWh?: number;
  }): void {
    if (!input) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'recordExecutionEnergy requires input');
    }
    const durationSec =
      typeof input.durationSec === 'number' && Number.isFinite(input.durationSec) && input.durationSec > 0
        ? input.durationSec
        : typeof input.durationMs === 'number' && Number.isFinite(input.durationMs) && input.durationMs > 0
          ? input.durationMs / 1000
          : NaN;
    const avgWatts =
      typeof input.avgWatts === 'number' && Number.isFinite(input.avgWatts) && input.avgWatts >= 0
        ? input.avgWatts
        : typeof input.energyWh === 'number' && Number.isFinite(input.energyWh) && input.energyWh >= 0 && durationSec > 0
          ? (input.energyWh * 3600) / durationSec
          : NaN;
    if (!(durationSec > 0) || !(avgWatts >= 0) || !Number.isFinite(avgWatts)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'recordExecutionEnergy requires positive durationSec/durationMs and non-negative avgWatts (or derivable from energyWh)');
    }
    const computeClass = input.computeClass ?? 'light';
    const key = this.historyKey({ ...input, computeClass });
    const energyWh =
      typeof input.energyWh === 'number' && Number.isFinite(input.energyWh) && input.energyWh >= 0
        ? input.energyWh
        : (avgWatts * durationSec) / 3600;
    const alpha = 0.3;
    this.db.tx(() => {
      const existing = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
        .get(key) as HistoryRow | undefined;
      const nowIso = new Date().toISOString();
      if (!existing) {
        this.db.raw.prepare(
            'INSERT INTO energy_history (key, samples, ewma_watts, ewma_duration_sec, m2, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(key, 1, avgWatts, durationSec, 0, nowIso);
      } else {
        const samples = Number(existing.samples) + 1;
        const prevEwma = Number(existing.ewma_watts);
        const newEwma = alpha * avgWatts + (1 - alpha) * prevEwma;
        const newDur = alpha * durationSec + (1 - alpha) * Number(existing.ewma_duration_sec);
        // EWMA variance recursion: var_t = (1-alpha) * (var_{t-1} + alpha * (x - mean_{t-1})^2)
        const prevVar = Number(existing.m2);
        const newVar = (1 - alpha) * (prevVar + alpha * Math.pow(avgWatts - prevEwma, 2));
        this.db.raw.prepare(
            'UPDATE energy_history SET samples = ?, ewma_watts = ?, ewma_duration_sec = ?, m2 = ?, updated_at = ? WHERE key = ?',
          )
          .run(samples, newEwma, newDur, newVar, nowIso, key);
      }
      this.db.raw.prepare(
          'INSERT INTO energy_executions (kind, reservation_id, history_key, reserved_wh, actual_wh, delta_wh, duration_sec, avg_watts, energy_wh, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run('execution', null, key, null, null, null, durationSec, avgWatts, energyWh, nowIso);
    });
  }

  private sumCommitted(nowMs = Date.now()): number {
    const row = this.db.raw.prepare(
        "SELECT COALESCE(SUM(energy_wh), 0) AS total FROM energy_reservations WHERE state = 'active' AND valid_until > ?",
      )
      .get(nowMs) as { total: number };
    return Number(row?.total ?? 0);
  }

  getBudgetState(snapshot?: unknown): BudgetState {
    const snap: PowerSnapshot = snapshot
      ? normalizePowerSnapshot(snapshot, this.nodeId, this.defaultFullCapacityWh)
      : this.getPowerSnapshotSync();
    const ac = isAcPowerSource(snap);
    const stale = this.isSnapshotStale(snap);
    const committed = this.sumCommitted();
    const mode = this.getMode();
    const saverActive = mode === 'Battery Saver' || snap.batterySaverOn === true;
    // Battery Saver tightens allocatable budget by raising the protected reserve floor to 40%.
    const baseReservePercent = saverActive ? Math.max(this.reservePercent, 0.4) : this.reservePercent;
    const effectiveReservePercent = Math.min(0.95, baseReservePercent + this.getAutonomyExtraReservePercent());

    if (ac) {
      return {
        acPower: true,
        stale,
        E_now: snap.availableEnergyWh.value,
        E_reserve: 0,
        E_committed: committed,
        E_allocatable: Number.POSITIVE_INFINITY,
        reservePercent: baseReservePercent,
        usableFullCapacityWh: snap.usableFullCapacityWh.value,
        estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
        batterySaverOn: snap.batterySaverOn,
        thermalStatus: snap.thermal.status,
        snapshot: snap,
      };
    }

    // usableFullCapacityWh is already health-adjusted by the sampler (e.g. sysfs energy_full); do not multiply ratio again.
    const fullCap = snap.usableFullCapacityWh.value ?? this.defaultFullCapacityWh;
    const reserve = fullCap * effectiveReservePercent;
    let eNow = snap.availableEnergyWh.value;
    if (eNow === null && snap.batteryPercent.value !== null && snap.batteryPercent.meta.quality !== 'unknown') {
      eNow = (snap.batteryPercent.value / 100) * fullCap;
    }

    if (eNow === null) {
      return {
        acPower: false,
        battery_unknown: true,
        stale,
        currencyNote: 'battery_unknown',
        E_now: null,
        E_reserve: reserve,
        E_committed: committed,
        E_allocatable: 0,
        reservePercent: effectiveReservePercent,
        usableFullCapacityWh: fullCap,
        estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
        batterySaverOn: snap.batterySaverOn,
        thermalStatus: snap.thermal.status,
        snapshot: snap,
      };
    }

    const allocatable = Math.max(0, eNow - reserve - committed);
    return {
      acPower: false,
      stale,
      E_now: eNow,
      E_reserve: reserve,
      E_committed: committed,
      E_allocatable: allocatable,
      reservePercent: effectiveReservePercent,
      usableFullCapacityWh: fullCap,
      estimatedRuntimeSec: snap.estimatedRuntimeSec.value,
      batterySaverOn: snap.batterySaverOn,
      thermalStatus: snap.thermal.status,
      snapshot: snap,
    };
  }

  private resolveReserveWh(input: ReserveEnergyInput): number {
    if (typeof input.energyWh === 'number') return input.energyWh;
    if (typeof input.taskEnergyWh === 'number') return input.taskEnergyWh;
    if (typeof input.estimate?.energyWh?.conservative === 'number') return input.estimate.energyWh.conservative;
    if (input.computeClass) {
      return this.estimateTaskEnergy({
        computeClass: input.computeClass,
        ...(input.expectedDurationSec !== undefined ? { expectedDurationSec: input.expectedDurationSec } : {}),
      }).energyWh.conservative;
    }
    return NaN;
  }

  private resolveValidUntil(nowMs: number, ttlMs?: number, validUntil?: number | string): number {
    if (typeof validUntil === 'number' && Number.isFinite(validUntil) && validUntil > 0) return validUntil;
    if (typeof validUntil === 'string' && validUntil.trim()) {
      const parsed = Date.parse(validUntil);
      if (Number.isFinite(parsed)) return parsed;
    }
    const ttl = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : 10 * 60 * 1000;
    return nowMs + ttl;
  }

  /** Async reservation path refreshes expired power snapshots via sampler before reserving. */
  async reserveEnergyAsync(input: ReserveEnergyInput): Promise<EnergyReservation> {
    const snap = this.getPowerSnapshotSync();
    if (this.isSnapshotStale(snap) && this.sampler) {
      await this.refreshSnapshot();
    }
    return this.reserveEnergy(input);
  }

  reserveEnergy(input: ReserveEnergyInput): EnergyReservation {
    const energyWh = this.resolveReserveWh(input ?? ({} as ReserveEnergyInput));
    if (!input || typeof input.taskId !== 'string' || !input.taskId || !(energyWh >= 0) || !Number.isFinite(energyWh)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'reserveEnergy requires taskId and non-negative energyWh (or computeClass/estimate conservative)');
    }
    const defaultTtlMs = typeof input.ttlMs === 'number' && input.ttlMs > 0 ? input.ttlMs : 10 * 60 * 1000;
    return this.db.tx(() => {
      const nowMs = Date.now();
      // Idempotent replay: return existing reservation without double counting E_committed.
      if (typeof input.reservationId === 'string' && input.reservationId) {
        const existing = this.db.raw.prepare(
            'SELECT reservation_id, task_id, energy_wh, state, valid_until FROM energy_reservations WHERE reservation_id = ?',
          )
          .get(input.reservationId) as
          | { reservation_id: string; task_id: string; energy_wh: number; state: 'active' | 'released' | 'expired'; valid_until: number }
          | undefined;
        if (existing) {
          if (existing.task_id !== input.taskId || Number(existing.energy_wh) !== energyWh) {
            throw new PigException('PIG_CONFLICT', `reservationId ${input.reservationId} already exists with different parameters`, {
              retryable: false,
            });
          }
          const state = existing.state === 'active' && Number(existing.valid_until) <= nowMs ? 'expired' : existing.state;
          return {
            reservationId: existing.reservation_id,
            taskId: existing.task_id,
            energyWh: Number(existing.energy_wh),
            validUntilTaskStart: Number(existing.valid_until),
            state,
            validUntil: Number(existing.valid_until),
          };
        }
      }

      const currentSnap = this.getPowerSnapshotSync();
      if (this.isSnapshotStale(currentSnap) && input.allowStale !== true) {
        throw new PigException('PIG_ENERGY_CONSTRAINT', 'Energy reservation rejected: stale_power_snapshot (refresh snapshot first)', {
          retryable: true,
          details: { reason: 'stale_power_snapshot', stale_power_snapshot: true },
        });
      }

      // Recompute budget inside the transaction (BEGIN IMMEDIATE serializes concurrent writers).
      const budget = this.getBudgetState();
      if (!budget.acPower && (energyWh > budget.E_allocatable || budget.battery_unknown === true)) {
        throw new PigException(
          'PIG_ENERGY_CONSTRAINT',
          budget.battery_unknown
            ? 'Energy reservation rejected: battery energy unknown (battery_unknown)'
            : `Energy reservation rejected: requested ${energyWh}Wh > E_allocatable ${budget.E_allocatable}Wh`,
          {
            retryable: true,
            details: {
              reason: budget.battery_unknown ? 'battery_unknown' : 'energy_budget_exceeded',
              requestedWh: energyWh,
              E_allocatable: budget.E_allocatable,
              E_committed: budget.E_committed,
              E_now: budget.E_now,
              battery_unknown: budget.battery_unknown === true,
            },
          },
        );
      }

      const validUntil = this.resolveValidUntil(nowMs, defaultTtlMs, input.validUntil);
      const reservationId = input.reservationId || `res_${randomUUID()}`;
      this.db.raw.prepare(
          "INSERT INTO energy_reservations (reservation_id, task_id, energy_wh, state, valid_until, created_at, released_at) VALUES (?, ?, ?, 'active', ?, ?, NULL)",
        )
        .run(reservationId, input.taskId, energyWh, validUntil, new Date(nowMs).toISOString());
      return {
        reservationId,
        taskId: input.taskId,
        energyWh,
        validUntilTaskStart: validUntil,
        state: 'active' as const,
        validUntil,
      };
    });
  }

  /** Extend (or restore) an active/running reservation so long tasks never silently drop out of E_committed. */
  renewReservation(
    reservationId: string,
    ttlMs = 10 * 60 * 1000,
    opts?: { validUntil?: number | string; energyWh?: number },
  ): EnergyReservation {
    if (typeof reservationId !== 'string' || !reservationId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'renewReservation requires reservationId');
    }
    return this.db.tx(() => {
      const row = this.db.raw.prepare(
          'SELECT reservation_id, task_id, energy_wh, state, valid_until FROM energy_reservations WHERE reservation_id = ?',
        )
        .get(reservationId) as
        | { reservation_id: string; task_id: string; energy_wh: number; state: string; valid_until: number }
        | undefined;
      if (!row) throw new PigException('PIG_NOT_FOUND', `Reservation ${reservationId} not found`, { retryable: false });
      if (row.state === 'released') {
        throw new PigException('PIG_CONFLICT', `Reservation ${reservationId} was already released`, { retryable: false });
      }
      const nowMs = Date.now();
      const ttl = typeof ttlMs === 'number' && ttlMs > 0 ? ttlMs : 10 * 60 * 1000;
      const newEnergyWh = typeof opts?.energyWh === 'number' && Number.isFinite(opts.energyWh) && opts.energyWh >= 0
        ? opts.energyWh
        : Number(row.energy_wh);
      const baseUntil = Math.max(nowMs, Number(row.valid_until));
      const explicitUntil = opts?.validUntil !== undefined
        ? this.resolveValidUntil(nowMs, ttl, opts.validUntil)
        : undefined;
      const validUntil = explicitUntil !== undefined ? Math.max(explicitUntil, nowMs + 1000) : baseUntil + ttl;
      const oldCounted = row.state === 'active' && Number(row.valid_until) > nowMs;

      const budget = this.getBudgetState();
      const wasCountedAllowance = oldCounted ? Number(row.energy_wh) : 0;
      if (!budget.acPower && (budget.battery_unknown === true || newEnergyWh > budget.E_allocatable + wasCountedAllowance)) {
        throw new PigException('PIG_ENERGY_CONSTRAINT', 'Reservation renewal exceeds battery energy budget', {
          retryable: true,
          details: { reason: 'energy_budget_exceeded', requestedWh: newEnergyWh, E_allocatable: budget.E_allocatable },
        });
      }
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'active', valid_until = ?, energy_wh = ?, released_at = NULL WHERE reservation_id = ?",
        )
        .run(validUntil, newEnergyWh, reservationId);
      return {
        reservationId,
        taskId: row.task_id,
        energyWh: newEnergyWh,
        validUntilTaskStart: validUntil,
        state: 'active' as const,
        validUntil,
      };
    });
  }

  /** Renew every still-active reservation belonging to a task (e.g. from Workflow lease heartbeat). */
  renewTaskReservation(taskId: string, ttlMs = 10 * 60 * 1000): number {
    const rows = this.db.raw.prepare(
        "SELECT reservation_id FROM energy_reservations WHERE task_id = ? AND state = 'active'",
      )
      .all(taskId) as Array<{ reservation_id: string }>;
    let count = 0;
    for (const r of rows) {
      try {
        this.renewReservation(r.reservation_id, ttlMs);
        count++;
      } catch {
        // best-effort per reservation
      }
    }
    return count;
  }

  settleReservation(
    reservationId: string,
    actualWh: number,
    opts?: {
      durationSec?: number;
      durationMs?: number;
      avgWatts?: number;
      unitId?: string;
      modelId?: string;
      sizeBucket?: string;
      computeClass?: ComputeClass;
    },
  ): EnergySettlementResult {
    if (
      typeof reservationId !== 'string' ||
      !reservationId ||
      typeof actualWh !== 'number' ||
      !Number.isFinite(actualWh) ||
      actualWh < 0
    ) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'settleReservation requires reservationId and non-negative finite actualWh');
    }
    return this.db.tx(() => {
      const row = this.db.raw.prepare(
          'SELECT reservation_id, task_id, energy_wh, state FROM energy_reservations WHERE reservation_id = ?',
        )
        .get(reservationId) as
        | { reservation_id: string; task_id: string; energy_wh: number; state: string }
        | undefined;
      if (!row) {
        throw new PigException('PIG_NOT_FOUND', `Reservation ${reservationId} not found`, { retryable: false });
      }
      const nowIso = new Date().toISOString();
      if (row.state !== 'active') {
        // Idempotent settlement: never double-count released reservations.
        const prior = this.db.raw.prepare(
            "SELECT reserved_wh, actual_wh, delta_wh FROM energy_executions WHERE reservation_id = ? AND kind = 'settle' ORDER BY id DESC LIMIT 1",
          )
          .get(reservationId) as { reserved_wh: number | null; actual_wh: number | null; delta_wh: number | null } | undefined;
        return {
          reservationId,
          taskId: row.task_id,
          reservedWh: prior?.reserved_wh ?? Number(row.energy_wh),
          actualWh: prior?.actual_wh ?? actualWh,
          deltaWh: prior?.delta_wh ?? 0,
          released: true,
          settledAt: nowIso,
        };
      }

      const reservedWh = Number(row.energy_wh);
      const deltaWh = actualWh - reservedWh;
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'released', released_at = ?, energy_wh = ? WHERE reservation_id = ?",
        )
        .run(nowIso, actualWh, reservationId);

      const durationSec =
        typeof opts?.durationSec === 'number' && opts.durationSec > 0
          ? opts.durationSec
          : typeof opts?.durationMs === 'number' && opts.durationMs > 0
            ? opts.durationMs / 1000
            : 60;
      const avgWatts =
        typeof opts?.avgWatts === 'number' && Number.isFinite(opts.avgWatts) && opts.avgWatts >= 0
          ? opts.avgWatts
          : (actualWh * 3600) / durationSec;
      const key = this.historyKey({
        unitId: opts?.unitId,
        modelId: opts?.modelId,
        sizeBucket: opts?.sizeBucket,
        computeClass: opts?.computeClass ?? 'light',
      });

      // Write settlement delta ledger + update energy_history EWMA so estimation learns from actuals.
      this.db.raw.prepare(
          'INSERT INTO energy_executions (kind, reservation_id, history_key, reserved_wh, actual_wh, delta_wh, duration_sec, avg_watts, energy_wh, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run('settle', reservationId, key, reservedWh, actualWh, deltaWh, durationSec, avgWatts, actualWh, nowIso);
      this.updateEwmaInTx(key, durationSec, avgWatts);
      this.db.raw.prepare(
          'INSERT INTO energy_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
        )
        .run(`settlement_delta:${reservationId}`, JSON.stringify({ deltaWh, reservedWh, actualWh, settledAt: nowIso }));

      return {
        reservationId,
        taskId: row.task_id,
        reservedWh,
        actualWh,
        deltaWh,
        released: true,
        settledAt: nowIso,
      };
    });
  }

  private updateEwmaInTx(key: string, durationSec: number, avgWatts: number): void {
    const alpha = 0.3;
    const nowIso = new Date().toISOString();
    const existing = this.db.raw.prepare('SELECT key, samples, ewma_watts, ewma_duration_sec, m2 FROM energy_history WHERE key = ?')
      .get(key) as HistoryRow | undefined;
    if (!existing) {
      this.db.raw.prepare(
          'INSERT INTO energy_history (key, samples, ewma_watts, ewma_duration_sec, m2, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(key, 1, avgWatts, durationSec, 0, nowIso);
      return;
    }
    const samples = Number(existing.samples) + 1;
    const prevEwma = Number(existing.ewma_watts);
    const newEwma = alpha * avgWatts + (1 - alpha) * prevEwma;
    const newDur = alpha * durationSec + (1 - alpha) * Number(existing.ewma_duration_sec);
    const prevVar = Number(existing.m2);
    const newVar = (1 - alpha) * (prevVar + alpha * Math.pow(avgWatts - prevEwma, 2));
    this.db.raw.prepare(
        'UPDATE energy_history SET samples = ?, ewma_watts = ?, ewma_duration_sec = ?, m2 = ?, updated_at = ? WHERE key = ?',
      )
      .run(samples, newEwma, newDur, newVar, nowIso, key);
  }

  releaseReservation(reservationId: string, actualWh?: number): void {
    const nowIso = new Date().toISOString();
    if (typeof actualWh === 'number' && Number.isFinite(actualWh) && actualWh >= 0) {
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'released', released_at = ?, energy_wh = ? WHERE reservation_id = ?",
        )
        .run(nowIso, actualWh, reservationId);
    } else {
      this.db.raw.prepare(
          "UPDATE energy_reservations SET state = 'released', released_at = ? WHERE reservation_id = ?",
        )
        .run(nowIso, reservationId);
    }
  }

  private resolveConstraintEnergy(opts: EnergyConstraintOptions): {
    taskEnergyWh?: number;
    taskDurationSec?: number;
    estimatedRuntimeSec?: number;
  } {
    const computeClass = (opts.computeClass as ComputeClass | undefined) ?? this.defaultComputeClass;
    const durationHint = opts.taskDurationSec ?? opts.durationS ?? opts.expectedDurationSec;
    let taskEnergyWh = typeof opts.taskEnergyWh === 'number'
      ? opts.taskEnergyWh
      : typeof opts.energyWh === 'number'
        ? opts.energyWh
        : undefined;
    let estimatedRuntimeSec: number | undefined;
    if (taskEnergyWh === undefined && computeClass) {
      const est = this.estimateTaskEnergy({
        computeClass,
        ...(typeof durationHint === 'number' ? { expectedDurationSec: durationHint } : {}),
      });
      taskEnergyWh = est.energyWh.conservative;
      estimatedRuntimeSec = est.runtimeSec.conservative;
    }
    const taskDurationSec = typeof opts.taskDurationSec === 'number'
      ? opts.taskDurationSec
      : typeof opts.durationS === 'number'
        ? opts.durationS
        : estimatedRuntimeSec;
    return {
      ...(taskEnergyWh !== undefined ? { taskEnergyWh } : {}),
      ...(taskDurationSec !== undefined ? { taskDurationSec } : {}),
      ...(estimatedRuntimeSec !== undefined ? { estimatedRuntimeSec } : {}),
    };
  }

  /** Async constraint check: refreshes expired/stale snapshot via sampler before evaluating budget. */
  async getEnergyConstraintAsync(opts: EnergyConstraintOptions = {}): Promise<EnergyConstraintResult> {
    const snap = this.getPowerSnapshotSync();
    if (this.isSnapshotStale(snap) && this.sampler) {
      try {
        await this.refreshSnapshot();
      } catch {
        // getEnergyConstraint below will still enforce stale_power_snapshot on assurance work.
      }
    }
    return this.getEnergyConstraint(opts);
  }

  getEnergyConstraint(opts: EnergyConstraintOptions = {}): EnergyConstraintResult {
    const snap = this.getPowerSnapshotSync();
    const thermalStatus = snap.thermal.status;
    const hardConstraints: string[] = [];
    const ac = isAcPowerSource(snap);
    const mode = this.getMode();
    const stale = this.isSnapshotStale(snap);
    const { taskEnergyWh, taskDurationSec } = this.resolveConstraintEnergy(opts);

    if (stale && this.sampler) {
      // Fire-and-forget refresh for subsequent sync callers; async callers use getEnergyConstraintAsync.
      void this.refreshSnapshot().catch(() => {});
    }

    if (thermalStatus === 'critical') {
      hardConstraints.push('thermal_critical');
    }

    if (!ac && this.getAutonomyHardPause() && !isEmergencyReserveBypassAllowed(opts)) {
      hardConstraints.push('energy_autonomy_pause');
    }

    const emergencyProtected = mode === 'Emergency Reserve' || (snap.capacityLevel === 'critical' && !ac);
    if (emergencyProtected) {
      const criticalCapacity = snap.capacityLevel === 'critical' && !ac && mode !== 'Emergency Reserve';
      const bypass = !criticalCapacity && isEmergencyReserveBypassAllowed(opts);
      if (!bypass) hardConstraints.push('emergency_reserve_protected');
    }

    const isAssurance =
      opts.assurance !== false &&
      (opts.assurance === true ||
        opts.guaranteed === true ||
        typeof taskEnergyWh === 'number' ||
        typeof taskDurationSec === 'number' ||
        Boolean(opts.computeClass));
    if (stale && opts.allowStale !== true && isAssurance) {
      hardConstraints.push('stale_power_snapshot');
    }

    if (!ac && !hardConstraints.includes('stale_power_snapshot')) {
      const budget = this.getBudgetState(snap);
      const energyExceeded =
        (typeof taskEnergyWh === 'number' && taskEnergyWh > budget.E_allocatable) ||
        (budget.battery_unknown === true && typeof taskEnergyWh === 'number' && taskEnergyWh > 0);
      const runtimeExceeded =
        typeof taskDurationSec === 'number' &&
        snap.estimatedRuntimeSec.value !== null &&
        taskDurationSec > snap.estimatedRuntimeSec.value;
      if (energyExceeded || runtimeExceeded) {
        hardConstraints.push('energy_budget_exceeded');
      }
    }

    const reason = hardConstraints[0];
    return {
      allowed: hardConstraints.length === 0,
      ...(reason ? { reason } : {}),
      reasons: [...hardConstraints],
      hardConstraints,
      thermalStatus,
    };
  }

  assertEnergyAllowed(opts: EnergyConstraintOptions = {}): EnergyConstraintResult {
    const res = this.getEnergyConstraint(opts);
    if (!res.allowed) {
      throw new PigException(
        'PIG_ENERGY_CONSTRAINT',
        `Energy constraint rejected: ${res.reasons.join(', ') || res.reason || 'energy_budget_exceeded'}`,
        {
          retryable: true,
          details: {
            reason: res.reason,
            reasons: res.reasons,
            hardConstraints: res.hardConstraints,
            thermalStatus: res.thermalStatus,
            ...(opts.computeClass ? { computeClass: opts.computeClass } : {}),
            ...(typeof (opts.energyWh ?? opts.taskEnergyWh) === 'number'
              ? { energyWh: opts.energyWh ?? opts.taskEnergyWh }
              : {}),
          },
        },
      );
    }
    return res;
  }

  async assertEnergyAllowedAsync(opts: EnergyConstraintOptions = {}): Promise<EnergyConstraintResult> {
    const res = await this.getEnergyConstraintAsync(opts);
    if (!res.allowed) {
      throw new PigException(
        'PIG_ENERGY_CONSTRAINT',
        `Energy constraint rejected: ${res.reasons.join(', ') || res.reason || 'energy_budget_exceeded'}`,
        {
          retryable: true,
          details: {
            reason: res.reason,
            reasons: res.reasons,
            hardConstraints: res.hardConstraints,
            thermalStatus: res.thermalStatus,
            ...(opts.computeClass ? { computeClass: opts.computeClass } : {}),
            ...(typeof (opts.energyWh ?? opts.taskEnergyWh) === 'number'
              ? { energyWh: opts.energyWh ?? opts.taskEnergyWh }
              : {}),
          },
        },
      );
    }
    return res;
  }

  getMode(): EnergyMode {
    const row = this.db.raw.prepare("SELECT value FROM energy_meta WHERE key = 'mode'").get() as { value: string } | undefined;
    if (row) {
      const parsed = EnergyModeSchema.safeParse(row.value);
      if (parsed.success) return parsed.data;
    }
    return 'Balanced';
  }

  setMode(mode: EnergyMode, opts?: { source?: 'manual' | 'schedule'; atMs?: number }): void {
    const parsed = EnergyModeSchema.safeParse(mode);
    if (!parsed.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Unsupported energy mode: ${String(mode)}`, {
        retryable: false,
      });
    }
    this.db.raw.prepare(
        'INSERT INTO energy_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      )
      .run('mode', parsed.data);
    if (opts?.source !== 'schedule') {
      const atMs = typeof opts?.atMs === 'number' && Number.isFinite(opts.atMs) ? opts.atMs : Date.now();
      this.writeEnergyMeta('mode_manual_set_at_ms', String(atMs));
    }
  }

  // ---------------------------------------------------------------------------
  // Schedule / power-source / scene-tag driven energy mode automation
  // ---------------------------------------------------------------------------
  private modeScheduleTimer?: NodeJS.Timeout;
  private modeScheduleLoopIntervalMs = 60_000;

  private writeEnergyMeta(key: string, value: string): void {
    this.db.raw.prepare(
      'INSERT INTO energy_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    ).run(key, value);
  }

  private readEnergyMeta(key: string): string | null {
    const row = this.db.raw.prepare('SELECT value FROM energy_meta WHERE key = ?').get(key) as { value: string } | undefined;
    return row ? String(row.value) : null;
  }

  getModeManualHoldMs(): number {
    const raw = this.readEnergyMeta('mode_manual_hold_ms');
    const n = raw !== null ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0 && n <= 86_400_000 ? n : 15 * 60_000;
  }

  setModeManualHoldMs(ms: number): void {
    if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0 || ms > 86_400_000) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'modeManualHoldMs must be between 0 and 86400000 ms', { retryable: false });
    }
    this.writeEnergyMeta('mode_manual_hold_ms', String(Math.round(ms)));
  }

  getManualHoldUntilMs(): number | null {
    const raw = this.readEnergyMeta('mode_manual_set_at_ms');
    if (!raw) return null;
    const n = Number(raw);
    return Number.isFinite(n) ? n + this.getModeManualHoldMs() : null;
  }

  getLastScheduleRuleId(): string | null {
    return this.readEnergyMeta('mode_last_schedule_rule_id');
  }

  getModeSchedules(): EnergyModeScheduleRule[] {
    const raw = this.readEnergyMeta('mode_schedule_rules');
    if (!raw) return [];
    try {
      return parseModeScheduleRules(JSON.parse(raw));
    } catch {
      return [];
    }
  }

  setModeSchedules(
    rules: EnergyModeScheduleRule[],
    opts?: { applyNow?: boolean; intervalMs?: number },
  ): { schedules: EnergyModeScheduleRule[]; applied?: EnergyModeScheduleApplyResult } {
    const normalized = parseModeScheduleRules(rules);
    this.writeEnergyMeta('mode_schedule_rules', JSON.stringify(normalized));
    if (normalized.length === 0) {
      this.stopModeScheduleLoop();
      return { schedules: normalized };
    }
    this.startModeScheduleLoop(opts?.intervalMs !== undefined ? { intervalMs: opts.intervalMs } : undefined);
    if (opts?.applyNow !== false) {
      return { schedules: normalized, applied: this.applyModeSchedule() };
    }
    return { schedules: normalized };
  }

  startModeScheduleLoop(opts?: { intervalMs?: number }): void {
    if (opts?.intervalMs !== undefined) {
      const ms = Number(opts.intervalMs);
      if (!Number.isInteger(ms) || ms < 50 || ms > 3_600_000) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'mode schedule intervalMs must be an integer in 50..3600000', { retryable: false });
      }
      this.modeScheduleLoopIntervalMs = ms;
    }
    if (this.modeScheduleTimer && opts?.intervalMs === undefined) return;
    this.stopModeScheduleLoop();
    const timer = setInterval(() => {
      try { this.applyModeSchedule(); } catch { /* background schedule tick must never throw unhandled */ }
    }, this.modeScheduleLoopIntervalMs);
    timer.unref?.();
    this.modeScheduleTimer = timer;
  }

  stopModeScheduleLoop(): void {
    if (this.modeScheduleTimer) {
      clearInterval(this.modeScheduleTimer);
      this.modeScheduleTimer = undefined;
    }
  }

  applyModeSchedule(opts?: {
    atMs?: number | Date;
    powerSource?: 'ac' | 'battery' | 'unknown';
    sceneTag?: string;
    ignoreManualHold?: boolean;
  }): EnergyModeScheduleApplyResult {
    const at = opts?.atMs instanceof Date
      ? opts.atMs
      : new Date(typeof opts?.atMs === 'number' ? opts.atMs : Date.now());
    if (Number.isNaN(at.getTime())) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'applyModeSchedule atMs must be a valid time', { retryable: false });
    }
    if (opts?.powerSource !== undefined && !['ac', 'battery', 'unknown'].includes(opts.powerSource)) {
      throw new PigException('PIG_INVALID_ARGUMENT', "powerSource must be 'ac', 'battery' or 'unknown'", { retryable: false });
    }
    const rules = this.getModeSchedules();
    const snap = this.getPowerSnapshotSync();
    const resolvedPower = opts?.powerSource
      ?? (isAcPowerSource(snap) ? 'ac' : (snap.powerSource === 'battery' ? 'battery' : 'unknown'));
    const fromMode = this.getMode();

    const evalRes = evaluateModeSchedules(rules, {
      at,
      powerSource: resolvedPower,
      ...(opts?.sceneTag !== undefined ? { sceneTag: String(opts.sceneTag) } : {}),
    });
    if (!evalRes.rule) {
      return { changed: false, fromMode, toMode: fromMode, matchedRuleId: null, reason: evalRes.reason };
    }

    if (opts?.ignoreManualHold !== true) {
      const holdUntil = this.getManualHoldUntilMs();
      const manualAtRaw = this.readEnergyMeta('mode_manual_set_at_ms');
      const manualAt = manualAtRaw !== null ? Number(manualAtRaw) : NaN;
      if (holdUntil !== null && Number.isFinite(manualAt)) {
        const delta = at.getTime() - manualAt;
        if (delta >= -60_000 && delta < this.getModeManualHoldMs()) {
          return {
            changed: false, fromMode, toMode: fromMode, matchedRuleId: evalRes.rule.id,
            reason: 'manual_hold_active', manualHoldUntilMs: holdUntil,
          };
        }
      }
    }

    const targetMode = evalRes.rule.mode;
    const ac = isAcPowerSource(snap);
    if (!ac && fromMode === 'Emergency Reserve' && snap.capacityLevel === 'critical' && targetMode !== 'Emergency Reserve') {
      return { changed: false, fromMode, toMode: fromMode, matchedRuleId: evalRes.rule.id, reason: 'emergency_reserve_protect' };
    }
    if (
      targetMode === 'Performance' && !ac &&
      (snap.capacityLevel === 'critical' || snap.capacityLevel === 'low')
    ) {
      return { changed: false, fromMode, toMode: fromMode, matchedRuleId: evalRes.rule.id, reason: 'battery_protect' };
    }

    if (targetMode === fromMode) {
      return { changed: false, fromMode, toMode: fromMode, matchedRuleId: evalRes.rule.id, reason: 'already_in_mode' };
    }

    this.setMode(targetMode, { source: 'schedule' });
    this.writeEnergyMeta('mode_last_schedule_rule_id', evalRes.rule.id);
    this.writeEnergyMeta('mode_last_schedule_at_ms', String(at.getTime()));
    return { changed: true, fromMode, toMode: targetMode, matchedRuleId: evalRes.rule.id, reason: 'switched' };
  }

  observeDischargeRate(
    actualWatts: number,
    opts?: { remainingRuntimeSec?: number; onRecalibrate?: (info: DischargeRecalibrateInfo) => void },
  ): {
    recalibrate: boolean;
    adjustedEremainingEst: number;
    estimatedWatts: number;
    consecutiveHighCycles: number;
    remainingTaskWh?: number;
    deficitWh?: number;
  } {
    if (typeof actualWatts !== 'number' || !(actualWatts >= 0) || !Number.isFinite(actualWatts)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'observeDischargeRate requires non-negative finite watts');
    }
    const storedDischarge = this.getPowerSnapshotSync().dischargeWatts.value;
    const refWatts =
      this.lastEstimatedWatts ?? (storedDischarge !== null && storedDischarge > 0 ? storedDischarge : actualWatts);
    const preRefWatts = Math.max(refWatts, 0.1);
    let recalibrate = false;
    if (actualWatts > 1.5 * refWatts) {
      this.dischargeHighStreak += 1;
    } else {
      this.dischargeHighStreak = 0;
      this.baselineWatts = 0.7 * refWatts + 0.3 * actualWatts;
      this.lastEstimatedWatts = this.baselineWatts;
    }

    if (this.dischargeHighStreak >= 2) {
      recalibrate = true;
      this.dischargeHighStreak = 0;
      this.baselineWatts = actualWatts;
      this.lastEstimatedWatts = actualWatts;
    }

    const snap = this.getPowerSnapshotSync();
    const budget = this.getBudgetState(snap);
    // Remaining task energy in Wh (scales baseline conservative Wh by observed-vs-expected power drift).
    const remainingRuntimeSec =
      typeof opts?.remainingRuntimeSec === 'number' && opts.remainingRuntimeSec > 0
        ? opts.remainingRuntimeSec
        : this.lastEstimatedRuntimeSec;
    const baseTaskWh = this.lastEstimatedConservativeWh ?? (refWatts * remainingRuntimeSec) / 3600;
    const adjustedTaskWh =
      this.lastEstimatedConservativeWh !== undefined
        ? baseTaskWh * (actualWatts / preRefWatts)
        : (actualWatts * remainingRuntimeSec) / 3600;
    const remainingAfterReserveWh = Math.max(0, (budget.E_now ?? 0) - budget.E_reserve);
    const deficitWh = budget.acPower ? 0 : Math.max(0, adjustedTaskWh - remainingAfterReserveWh);
    const info: DischargeRecalibrateInfo = {
      recalibrate: true,
      adjustedEremainingEst: adjustedTaskWh,
      remainingTaskWh: adjustedTaskWh,
      reserveWh: budget.E_reserve,
      deficitWh,
      remainingRuntimeSec,
    };
    if (recalibrate) {
      this.onRecalibrate?.(info);
      opts?.onRecalibrate?.(info);
    }

    return {
      recalibrate,
      adjustedEremainingEst: adjustedTaskWh,
      estimatedWatts: recalibrate ? actualWatts : refWatts,
      consecutiveHighCycles: this.dischargeHighStreak,
      remainingTaskWh: adjustedTaskWh,
      deficitWh,
    };
  }
}
