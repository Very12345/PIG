import { describe, it, expect } from 'vitest';
import { runOfflineAndRecoveryFaultProbes, computeMatrixAcceptance } from '../packages/runtime/src/index.js';
import type { FaultInjectionEvidence } from '../packages/runtime/src/index.js';

const baseFullInput = {
  scenarioId: 5,
  status: 'succeeded',
  bridgeMode: 'autonomous_full',
  runId: 'fault_probe_run_1',
  stepsTrace: [{ status: 'succeeded', capabilityId: 'compute.code.exec', outputSummary: 'snapshot_id=snap_1' }],
  resultObjectRef: 'pig://objects/obj1@1',
  missingParams: [],
  mockUsed: [],
  nonFullReasons: [],
  policyAuditCount: 5,
};

describe('F-06 Offline & recovery real fault-injection probes with honest matrix-acceptance gating', () => {
  it('runs real ProviderCore offline fault and Workflow HTTP 503 recovery injection with zero side-effect duplication', async () => {
    const ev = await runOfflineAndRecoveryFaultProbes({ scenarioId: 5 });
    expect(ev.offlineDegradation.method).toBe('fault_injection');
    expect(ev.offlineDegradation.passed).toBe(true);
    for (const c of ev.offlineDegradation.checks) {
      expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
    }
    expect(ev.recovery.method).toBe('fault_injection');
    expect(ev.recovery.passed).toBe(true);
    for (const c of ev.recovery.checks) {
      expect(c.ok, `${c.name}: ${c.detail}`).toBe(true);
    }
  }, 60_000);

  it('computeMatrixAcceptance stays unverified by default and only upgrades when fault evidence is real, fresh and scenario-matched', () => {
    // Default: unchanged unverified -> matrixReady false
    const def = computeMatrixAcceptance(baseFullInput);
    expect(def.matrixReady).toBe(false);
    expect(def.items.find((i) => i.key === 'offlineDegradation')?.status).toBe('unverified');

    // Negative controls: simulated method / failed probe / wrong scenario / stale timestamp must all remain unverified
    const goodOffline: FaultInjectionEvidence = {
      scenarioId: 5, method: 'fault_injection', passed: true, verifiedAtMs: Date.now(),
      checks: [{ name: 'c1', ok: true }, { name: 'c2', ok: true }],
    };
    const goodEnergy: FaultInjectionEvidence = {
      scenarioId: 5, method: 'fault_injection', passed: true, verifiedAtMs: Date.now(),
      checks: [{ name: 'low_battery_budget_cut', ok: true }, { name: 'c2', ok: true }],
    };
    const badCases: FaultInjectionEvidence[] = [
      { ...goodOffline, method: 'simulated' },
      { ...goodOffline, passed: false },
      { ...goodOffline, scenarioId: 9 },
      { ...goodOffline, verifiedAtMs: Date.now() - 40 * 60_000 },
    ];
    for (const bad of badCases) {
      const r = computeMatrixAcceptance({ ...baseFullInput, faultEvidence: { offlineDegradation: bad } });
      expect(r.items.find((i) => i.key === 'offlineDegradation')?.status).toBe('unverified');
      expect(r.matrixReady).toBe(false);
    }

    // Energy evidence missing battery-specific check must NOT mark energyBudget verified
    const badEnergy: FaultInjectionEvidence = { ...goodEnergy, checks: [{ name: 'unrelated', ok: true }, { name: 'x', ok: true }] };
    const badER = computeMatrixAcceptance({ ...baseFullInput, faultEvidence: { energyBudget: badEnergy } });
    expect(badER.items.find((i) => i.key === 'energyBudget')?.status).not.toBe('verified');

    // Positive: all 3 verified only when all evidence supplied and valid
    const rFull = computeMatrixAcceptance({
      ...baseFullInput,
      faultEvidence: {
        offlineDegradation: goodOffline,
        recovery: { ...goodOffline, checks: [{ name: 'r1', ok: true }, { name: 'r2', ok: true }] },
        energyBudget: goodEnergy,
      },
    });
    expect(rFull.items.every((i) => i.status === 'verified'), JSON.stringify(rFull.items.filter((i) => i.status !== 'verified'))).toBe(true);
    expect(rFull.matrixReady).toBe(true);
  });
});
