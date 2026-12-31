import { PigException } from '@pig/contract';
import { isAcPowerSource } from '@pig/energy-core';
import { EnergyOffloadCoordinator } from './energy-offload.js';

export type EnergyLadderLevel = 0 | 1 | 2 | 3 | 4 | 5;

export interface EnergyAutonomyThresholds {
  lowBatteryPercent: number;
  criticalBatteryPercent: number;
  lowRuntimeSec: number;
  lowAllocatableWh: number;
  recoverBatteryPercent: number;
  stepDwellMs: number;
  plugInCountdownMs: number;
  shedExtraReservePercent: number;
  deferExtraReservePercent: number;
  loadShedMaxConcurrentSteps: number;
}

export interface EnergyAutonomyOptions {
  /** Default true: subscribe to EnergyCore.onPowerSnapshot and auto-evaluate on real snapshots. Pass false for manual clock-driven tests. */
  subscribeSnapshots?: boolean;
  thresholds?: Partial<EnergyAutonomyThresholds>;
  migrateOffload?: (info: { level: number; snapshot: any }) => Promise<{ migratedCount?: number; taskIds?: string[] } | void>;
  applyLoadShedding?: (info: { extraReservePercent: number; snapshot: any }) => Promise<void> | void;
}

const DEFAULT_THRESHOLDS: EnergyAutonomyThresholds = {
  lowBatteryPercent: 20,
  criticalBatteryPercent: 10,
  lowRuntimeSec: 15 * 60,
  lowAllocatableWh: 1.5,
  recoverBatteryPercent: 35,
  stepDwellMs: 15_000,
  plugInCountdownMs: 60_000,
  shedExtraReservePercent: 0.15,
  deferExtraReservePercent: 0.25,
  loadShedMaxConcurrentSteps: 2,
};

const LEVEL_KINDS: Record<EnergyLadderLevel, string> = {
  0: 'normal',
  1: 'migrate_offload',
  2: 'notify_plug_in_countdown',
  3: 'elastic_load_shed',
  4: 'defer_and_deadline_report',
  5: 'pause_and_checkpoint_timeout',
};

export class EnergyAutonomyController {
  private readonly runtime: any;
  readonly thresholds: EnergyAutonomyThresholds;
  private readonly subscribeSnapshots: boolean;
  private readonly migrateOffloadHook?: EnergyAutonomyOptions['migrateOffload'];
  private readonly loadShedHook?: EnergyAutonomyOptions['applyLoadShedding'];
  private unsubscribeSnapshot?: () => void;
  private defaultOffload?: EnergyOffloadCoordinator;

  getOffloadCoordinator(): EnergyOffloadCoordinator {
    if (!this.defaultOffload) this.defaultOffload = new EnergyOffloadCoordinator(this.runtime);
    return this.defaultOffload;
  }

  async waitForOffloads(): Promise<Record<string, unknown>> {
    return this.getOffloadCoordinator().waitForIdle();
  }
  private running = false;

  private level: EnergyLadderLevel = 0;
  private inDeficitEpisode = false;
  private stepEnteredAtMs = 0;
  private lastEvalAtMs = 0;
  private plugInDeadlineMs: number | null = null;
  private lastDeferReport: Record<string, unknown> | null = null;
  private lastEvalSummary: Record<string, unknown> | null = null;
  private readonly history: Array<{ level: number; kind: string; atMs: number; detail?: Record<string, unknown> }> = [];

  constructor(runtime: any, opts: EnergyAutonomyOptions = {}) {
    if (!runtime || !runtime.energy || !runtime.workflow) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'EnergyAutonomyController requires runtime.energy and runtime.workflow', { retryable: false });
    }
    this.runtime = runtime;
    this.thresholds = { ...DEFAULT_THRESHOLDS, ...(opts.thresholds || {}) };
    this.subscribeSnapshots = opts.subscribeSnapshots !== false;
    this.migrateOffloadHook = opts.migrateOffload;
    this.loadShedHook = opts.applyLoadShedding;

    const t = this.thresholds;
    if (!(t.stepDwellMs >= 0) || !(t.plugInCountdownMs >= 0) || !(t.lowBatteryPercent > 0 && t.lowBatteryPercent <= 100)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Invalid energy autonomy thresholds (dwell/countdown >= 0, lowBatteryPercent 1..100)', { retryable: false });
    }
  }

  start(): void {
    this.running = true;
    if (typeof this.runtime.workflow.setDynamicConcurrencyCapProvider === 'function') {
      this.runtime.workflow.setDynamicConcurrencyCapProvider(() => this.runtime.energy.getAutonomyMaxConcurrentSteps?.());
    }
    if (this.subscribeSnapshots && !this.unsubscribeSnapshot && typeof this.runtime.energy.onPowerSnapshot === 'function') {
      this.unsubscribeSnapshot = this.runtime.energy.onPowerSnapshot(() => {
        void this.evaluateNow().catch(() => undefined);
      });
    }
  }

  stop(): void {
    this.running = false;
    if (typeof this.runtime.workflow.setDynamicConcurrencyCapProvider === 'function') {
      try { this.runtime.workflow.setDynamicConcurrencyCapProvider(undefined); } catch { /* ignore */ }
    }
    if (this.unsubscribeSnapshot) {
      try { this.unsubscribeSnapshot(); } catch { /* ignore */ }
      this.unsubscribeSnapshot = undefined;
    }
    this.releaseHolds();
    this.level = 0;
    this.inDeficitEpisode = false;
    this.plugInDeadlineMs = null;
  }

  private releaseHolds(): void {
    try { this.runtime.energy.setAutonomyMaxConcurrentSteps(undefined); } catch { /* ignore */ }
    try { this.runtime.energy.setAutonomyExtraReservePercent(0); } catch { /* ignore */ }
    try { this.runtime.energy.setAutonomyHardPause(false); } catch { /* ignore */ }
  }

  private pushHistory(entry: { level: number; kind: string; atMs: number; detail?: Record<string, unknown> }): void {
    this.history.push(entry);
    while (this.history.length > 50) this.history.shift();
  }

  private computeDeficit(snap: any, budget: any, isAc: boolean, soc: number | null, runtimeSec: number | null): boolean {
    if (isAc || snap?.stale === true) return false;
    const t = this.thresholds;
    if (snap?.capacityLevel === 'critical' || snap?.capacityLevel === 'low') return true;
    if (soc !== null && soc <= t.lowBatteryPercent) return true;
    if (runtimeSec !== null && runtimeSec <= t.lowRuntimeSec) return true;
    if (typeof budget?.E_allocatable === 'number' && Number.isFinite(budget.E_allocatable) && budget.E_allocatable < t.lowAllocatableWh) return true;
    return false;
  }

  async evaluateNow(opts?: { atMs?: number }): Promise<Record<string, unknown>> {
    if (!this.running) return { ...this.getStatus(), skippedReason: 'controller_not_running' };
    const requestedMs = typeof opts?.atMs === 'number' && Number.isFinite(opts.atMs) ? opts.atMs : Date.now();
    const nowMs = Math.max(requestedMs, this.lastEvalAtMs);
    this.lastEvalAtMs = nowMs;

    const snap = await Promise.resolve(this.runtime.energy.getPowerSnapshot());
    const isAc = isAcPowerSource(snap);
    const budget = this.runtime.energy.getBudgetState(snap);
    const soc = typeof snap?.socPercent === 'number'
      ? snap.socPercent
      : (typeof snap?.batteryPercent?.value === 'number' ? snap.batteryPercent.value : null);
    const runtimeSec = typeof snap?.estimatedRuntimeSec?.value === 'number' ? snap.estimatedRuntimeSec.value : null;
    const deficit = this.computeDeficit(snap, budget, isAc, soc, runtimeSec);

    if (this.inDeficitEpisode) {
      const recovered = isAc || (!deficit && soc !== null && soc >= this.thresholds.recoverBatteryPercent) || !deficit;
      if (recovered) {
        const prevLevel = this.level;
        this.releaseHolds();
        this.level = 0;
        this.inDeficitEpisode = false;
        this.plugInDeadlineMs = null;
        this.lastDeferReport = null;
        let resumeInfo: Record<string, unknown> = { attempted: false, count: 0, resumed: [] };
        if (typeof this.runtime.workflow.resumeDeferredTasks === 'function') {
          try {
            const r = await this.runtime.workflow.resumeDeferredTasks({ deferredReason: 'energy_constraint' });
            resumeInfo = { attempted: true, count: Number(r?.count ?? 0), resumed: Array.isArray(r?.resumed) ? r.resumed : [] };
          } catch (e: any) {
            resumeInfo = { attempted: true, count: 0, resumed: [], error: String(e?.message || e).slice(0, 160) };
          }
        }
        this.pushHistory({ level: 0, kind: 'recovered', atMs: nowMs, detail: { fromLevel: prevLevel, isAc, resumeInfo } });
      }
    }

    if (!this.inDeficitEpisode && deficit) {
      this.inDeficitEpisode = true;
      await this.enterLevel(1, nowMs, snap);
    } else if (this.inDeficitEpisode && this.level < 5) {
      if (nowMs - this.stepEnteredAtMs >= this.thresholds.stepDwellMs) {
        await this.enterLevel((this.level + 1) as EnergyLadderLevel, nowMs, snap);
      }
    }

    this.lastEvalSummary = {
      atMs: nowMs, isAc, socPercent: soc, estimatedRuntimeSec: runtimeSec, deficit,
      capacityLevel: snap?.capacityLevel ?? 'unknown', level: this.level,
    };
    return this.getStatus();
  }

  private async enterLevel(n: EnergyLadderLevel, atMs: number, snap: any): Promise<void> {
    this.level = n;
    this.stepEnteredAtMs = atMs;
    const kind = LEVEL_KINDS[n];

    if (n === 1) {
      let detail: Record<string, unknown> = { migratedCount: 0, note: 'no_offload_hook_registered' };
      if (this.migrateOffloadHook) {
        try {
          const res = await this.migrateOffloadHook({ level: n, snapshot: snap });
          detail = {
            migratedCount: Math.max(0, Number(res?.migratedCount ?? (Array.isArray(res?.taskIds) ? res.taskIds.length : 0)) || 0),
            migratedTaskIds: Array.isArray(res?.taskIds) ? res!.taskIds!.map(String) : [],
          };
        } catch (e: any) {
          detail = { migratedCount: 0, error: String(e?.message || e).slice(0, 160) };
        }
      } else if (typeof this.runtime.migrateNonUrgentTasks === 'function') {
        try {
          const res = await this.runtime.migrateNonUrgentTasks({ reason: 'energy_ladder' });
          detail = { migratedCount: Math.max(0, Number(res?.migratedCount ?? 0) || 0), via: 'runtime.migrateNonUrgentTasks' };
        } catch (e: any) {
          detail = { migratedCount: 0, error: String(e?.message || e).slice(0, 160) };
        }
      } else {
        // Default real backend: supervised CalcCore L2 checkpoint offload (non-blocking initiation; migratedCount counts completed now).
        const rep = await this.getOffloadCoordinator().offloadForStep1();
        detail = { ...rep, migratedCount: rep.completedNowCount, via: 'default_calc_checkpoint_offload' };
      }
      this.pushHistory({ level: n, kind, atMs, detail });
      return;
    }

    if (n === 2) {
      this.plugInDeadlineMs = atMs + this.thresholds.plugInCountdownMs;
      let notified = false;
      try {
        await Promise.resolve(this.runtime.display.sendNotification({
          title: '电量不足，请连接外部电源',
          body: `能源自治阶梯第 2 步：电量偏低，倒计时 ${Math.round(this.thresholds.plugInCountdownMs / 1000)}s 提醒接电源；持续放电将降载并暂停非核心任务。`,
          priority: 'high',
          category: 'energy_plug_in_countdown',
          now: atMs,
        }));
        notified = true;
      } catch { /* notification failure never blocks ladder progression */ }
      this.pushHistory({ level: n, kind, atMs, detail: { notified, plugInDeadlineMs: this.plugInDeadlineMs } });
      return;
    }

    if (n === 3) {
      this.runtime.energy.setAutonomyExtraReservePercent(this.thresholds.shedExtraReservePercent);
      this.runtime.energy.setAutonomyMaxConcurrentSteps(this.thresholds.loadShedMaxConcurrentSteps);
      if (this.loadShedHook) {
        try { await this.loadShedHook({ extraReservePercent: this.thresholds.shedExtraReservePercent, snapshot: snap }); } catch { /* ignore */ }
      }
      const b = this.runtime.energy.getBudgetState(snap);
      this.pushHistory({
        level: n, kind, atMs,
        detail: {
          extraReservePercent: this.runtime.energy.getAutonomyExtraReservePercent(),
          maxConcurrentStepsCap: this.runtime.energy.getAutonomyMaxConcurrentSteps() ?? null,
          E_allocatableWh: Number.isFinite(b?.E_allocatable) ? b.E_allocatable : null,
          reservePercent: b?.reservePercent,
        },
      });
      return;
    }

    if (n === 4) {
      this.runtime.energy.setAutonomyExtraReservePercent(
        Math.min(0.6, Math.max(this.thresholds.shedExtraReservePercent, this.thresholds.deferExtraReservePercent)),
      );
      const allTasks: Array<Record<string, unknown>> = typeof this.runtime.workflow.listTasks === 'function'
        ? this.runtime.workflow.listTasks() || []
        : [];
      const queuedNonApproval = allTasks.filter((t) => String(t.status || '') === 'queued');
      const deferredTaskIds: string[] = [];
      const hardDeadlineRiskTaskIds: string[] = [];
      for (const t of queuedNonApproval) {
        const id = String(t.taskId || t.task_id || '');
        if (!id) continue;
        const dlRaw = (t as any).deadline ?? (t as any).deadline_at;
        const dlMs = typeof dlRaw === 'string' ? Date.parse(dlRaw) : typeof dlRaw === 'number' ? dlRaw : NaN;
        const nearDeadline = Number.isFinite(dlMs) && dlMs - atMs <= 10 * 60_000;
        if (nearDeadline) hardDeadlineRiskTaskIds.push(id);
        else deferredTaskIds.push(id);
      }
      this.lastDeferReport = {
        deferredTaskIds,
        hardDeadlineRiskTaskIds,
        deferredCount: deferredTaskIds.length,
        hardDeadlineRiskCount: hardDeadlineRiskTaskIds.length,
        riskNote: hardDeadlineRiskTaskIds.length > 0
          ? `有 ${hardDeadlineRiskTaskIds.length} 个硬期限任务逼近截止时间，顺延非硬期限任务的同时如实提示硬期限风险。`
          : '无非硬期限可顺延任务或硬期限风险任务。',
      };
      try {
        await Promise.resolve(this.runtime.display.sendNotification({
          title: '能源自治阶梯：顺延非硬期限任务',
          body: String(this.lastDeferReport.riskNote) + `（顺延候选 ${deferredTaskIds.length} 项）`,
          priority: 'normal',
          category: 'energy_ladder_defer',
          now: atMs,
        }));
      } catch { /* ignore */ }
      this.pushHistory({ level: n, kind, atMs, detail: { deferredCount: deferredTaskIds.length, hardDeadlineRiskCount: hardDeadlineRiskTaskIds.length } });
      return;
    }

    if (n === 5) {
      // Real mechanism: non-bypassable non-AC energy checks now reject with PIG_ENERGY_CONSTRAINT -> Workflow checkpoint-pauses.
      this.runtime.energy.setAutonomyHardPause(true);
      let notified = false;
      try {
        await Promise.resolve(this.runtime.display.sendNotification({
          title: '能源自治阶梯：保护性检查点暂停',
          body: '供电恢复前非核心计算将被 EnergyCore 拒绝并进入检查点暂停，接外部电源或电量恢复后将自动续跑，无需手动重发。',
          priority: 'high',
          category: 'energy_ladder_pause',
          now: atMs,
        }));
        notified = true;
      } catch { /* ignore */ }
      this.pushHistory({ level: n, kind, atMs, detail: { hardPauseActive: true, notified } });
    }
  }

  getStatus(): Record<string, unknown> {
    return {
      enabled: this.running,
      running: this.running,
      level: this.level,
      kind: LEVEL_KINDS[this.level],
      inDeficit: this.inDeficitEpisode,
      stepEnteredAtMs: this.stepEnteredAtMs,
      nextStepAtMs: this.level >= 1 && this.level < 5 ? this.stepEnteredAtMs + this.thresholds.stepDwellMs : null,
      plugInDeadlineMs: this.plugInDeadlineMs,
      extraReservePercent: this.runtime.energy.getAutonomyExtraReservePercent(),
      maxConcurrentStepsCap: this.runtime.energy.getAutonomyMaxConcurrentSteps() ?? null,
      hardPauseActive: this.runtime.energy.getAutonomyHardPause(),
      deferReport: this.lastDeferReport,
      offload: this.defaultOffload ? this.defaultOffload.getStats() : null,
      lastEval: this.lastEvalSummary,
      history: this.history.map((h) => ({ ...h })),
    };
  }
}
