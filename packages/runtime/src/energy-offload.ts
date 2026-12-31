/**
 * EnergyOffloadCoordinator — step-1 default cross-node checkpoint offload backend for the energy ladder.
 * Safety invariants:
 * - Only offloads tasks currently owned by THIS node (nodeId === runtime.nodeId).
 * - Requires a non-empty checkpointRef so target execution resumes from checkpoint, never blind-restarts from scratch.
 * - Defaults to strictly riskClass === 'read_only' capabilities (never auto-migrates non-read-only external side effects;
 *   allowNonReadOnly must be explicitly enabled by operator opts).
 * - Target node must come from calc.scorePlacement candidates with nodeId !== local nodeId (local never counts as offload).
 * - Uses real CalcCore.migrateTask (stop old -> atomic fencing bump -> invoke target). Initiation is non-blocking supervised;
 *   migratedCount only counts migrations whose CalcCore.migrateTask promise actually resolved onto the target without failure.
 */

export interface EnergyOffloadCoordinatorOptions {
  maxTasksPerStep?: number;
  allowNonReadOnly?: boolean;
  perTaskTimeoutMs?: number;
}

export interface EnergyOffloadStepReport {
  mode: 'default_calc_checkpoint_offload';
  reason?: string;
  initiatedCount: number;
  initiatedTaskIds: string[];
  completedNowCount: number;
  completedTaskIdsNow: string[];
  failedNowCount: number;
  skippedNoCheckpoint: number;
  skippedNonReadOnly: number;
  skippedUnknownCapability: number;
  skippedNoRemoteBudget: number;
  skippedTerminalOrMigrating: number;
}

const TERMINAL_OR_MIGRATING = new Set(['completed', 'succeeded', 'failed', 'cancelled', 'rejected', 'migrating_old_stopped']);

export class EnergyOffloadCoordinator {
  private readonly runtime: any;
  private readonly opts: Required<EnergyOffloadCoordinatorOptions>;
  private readonly inFlight = new Set<Promise<void>>();
  private cumulativeInitiated = 0;
  private cumulativeMigrated = 0;
  private cumulativeFailed = 0;
  private lastReport: EnergyOffloadStepReport | null = null;

  constructor(runtime: any, opts: EnergyOffloadCoordinatorOptions = {}) {
    this.runtime = runtime;
    this.opts = {
      maxTasksPerStep: Math.min(32, Math.max(1, Math.floor(opts.maxTasksPerStep ?? 1))),
      allowNonReadOnly: opts.allowNonReadOnly === true,
      perTaskTimeoutMs: Math.min(300_000, Math.max(1_000, Math.floor(opts.perTaskTimeoutMs ?? 60_000))),
    };
  }

  private resolveRiskClass(capabilityId: string): string | undefined {
    try {
      const list = this.runtime.capabilities?.list?.() || [];
      const rec = list.find((c: any) => c?.capabilityId === capabilityId && c?.nodeId === this.runtime.nodeId)
        ?? list.find((c: any) => c?.capabilityId === capabilityId);
      return rec?.riskClass !== undefined ? String(rec.riskClass) : undefined;
    } catch {
      return undefined;
    }
  }

  async offloadForStep1(opts?: { maxTasks?: number }): Promise<EnergyOffloadStepReport> {
    const calc = this.runtime?.calc;
    const localNodeId = String(this.runtime?.nodeId || '');
    const report: EnergyOffloadStepReport = {
      mode: 'default_calc_checkpoint_offload',
      initiatedCount: 0,
      initiatedTaskIds: [],
      completedNowCount: 0,
      completedTaskIdsNow: [],
      failedNowCount: 0,
      skippedNoCheckpoint: 0,
      skippedNonReadOnly: 0,
      skippedUnknownCapability: 0,
      skippedNoRemoteBudget: 0,
      skippedTerminalOrMigrating: 0,
    };

    if (!calc || typeof calc.migrateTask !== 'function' || typeof calc.scorePlacement !== 'function' || typeof calc.listTasks !== 'function') {
      report.reason = 'calc_migration_backend_unavailable';
      this.lastReport = report;
      return report;
    }

    const maxTasks = Math.min(this.opts.maxTasksPerStep, Math.max(1, Math.floor(opts?.maxTasks ?? this.opts.maxTasksPerStep)));
    const owned = calc.listTasks({ nodeId: localNodeId, limit: 300 }) as Array<Record<string, any>>;

    for (const t of owned) {
      if (report.initiatedCount >= maxTasks) break;
      const taskId = String(t.taskId || '');
      if (!taskId || t.nodeId !== localNodeId) continue;
      if (TERMINAL_OR_MIGRATING.has(String(t.status))) { report.skippedTerminalOrMigrating++; continue; }
      const checkpointRef = typeof t.checkpointRef === 'string' && t.checkpointRef ? t.checkpointRef : null;
      if (!checkpointRef) { report.skippedNoCheckpoint++; continue; }

      const riskClass = this.resolveRiskClass(String(t.capabilityId || ''));
      if (riskClass === undefined) { report.skippedUnknownCapability++; continue; }
      if (!this.opts.allowNonReadOnly && riskClass !== 'read_only') { report.skippedNonReadOnly++; continue; }

      let remoteNodeId: string | null = null;
      try {
        const placement = await calc.scorePlacement({
          capabilityId: String(t.capabilityId || ''),
          taskId,
          userPreference: 'remote_prefer',
        });
        const candidates = Array.isArray(placement?.candidates) ? placement.candidates : [];
        const found = candidates.find((c: any) => c && typeof c.nodeId === 'string' && c.nodeId && c.nodeId !== localNodeId);
        remoteNodeId = found ? found.nodeId : null;
      } catch {
        remoteNodeId = null;
      }
      if (!remoteNodeId || remoteNodeId === localNodeId) { report.skippedNoRemoteBudget++; continue; }

      const targetNodeId = remoteNodeId;
      report.initiatedCount++;
      report.initiatedTaskIds.push(taskId);
      this.cumulativeInitiated++;

      const job = (async () => {
        try {
          const res = await calc.migrateTask(taskId, targetNodeId, {
            checkpointRef,
            timeoutMs: this.opts.perTaskTimeoutMs,
          });
          if (res && res.nodeId === targetNodeId && String(res.status) !== 'failed') {
            this.cumulativeMigrated++;
            report.completedNowCount++;
            report.completedTaskIdsNow.push(taskId);
          } else {
            this.cumulativeFailed++;
            report.failedNowCount++;
          }
        } catch {
          this.cumulativeFailed++;
          report.failedNowCount++;
        }
      })();
      this.inFlight.add(job);
      void job.finally(() => this.inFlight.delete(job));
    }

    this.lastReport = report;
    return report;
  }

  async waitForIdle(): Promise<ReturnType<EnergyOffloadCoordinator['getStats']>> {
    for (let round = 0; round < 20 && this.inFlight.size > 0; round++) {
      await Promise.all([...this.inFlight]);
    }
    return this.getStats();
  }

  getStats(): Record<string, unknown> {
    return {
      inFlightCount: this.inFlight.size,
      cumulativeInitiated: this.cumulativeInitiated,
      cumulativeMigrated: this.cumulativeMigrated,
      cumulativeFailed: this.cumulativeFailed,
      lastReport: this.lastReport ? { ...this.lastReport, initiatedTaskIds: [...this.lastReport.initiatedTaskIds], completedTaskIdsNow: [...this.lastReport.completedTaskIdsNow] } : null,
    };
  }
}
