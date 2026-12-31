import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

const CAP = 'remote.policy.compute';

function battPs(soc?: number) {
  return {
    powerSource: 'battery', netDischarging: true, isCharging: false,
    ...(soc !== undefined ? { batteryPercent: soc } : {}),
    E_allocatable: 500,
    thermal: { status: 'nominal' }, capacityLevel: 'normal',
  };
}
const AC_PS = {
  powerSource: 'ac', netDischarging: false, isCharging: true, batteryPercent: 100,
  E_allocatable: 500, thermal: { status: 'nominal' }, capacityLevel: 'normal',
};

function setupPlacementNodes(rt: NodeRuntime): void {
  const mk = (nodeId: string, ps: Record<string, unknown>, metaExtra: Record<string, unknown> = {}) => {
    rt.calc.registerCapability(nodeId, {
      capabilityId: CAP, networkDependency: 'offline_capable', modelReady: true, performanceFactor: 1,
      powerSnapshot: ps,
    } as any);
    rt.calc.setNodeMeta(nodeId, {
      isOwnedNode: true, online: true, reachable: true, userActiveNow: false, wanReachable: true, ...metaExtra,
    } as any);
  };
  // Local node AC (energy constraint on healthy AC passes for tiny task)
  mk(rt.nodeId, AC_PS, { powerSnapshot: AC_PS });
  mk('node-batt-25', battPs(25));
  mk('node-batt-45', battPs(45));
  mk('node-ac-soc10', { ...AC_PS, batteryPercent: 10 }); // AC despite low soc -> AC exempt from min battery
  mk('node-batt-unknown', battPs()); // unknown soc -> never guessed/rejected by battery threshold
}

describe('F-58 DeploymentPolicy energyPolicy preferLocalCompute & minBatteryPercentForCompute wired into placement scoring', () => {
  it('CalcCore.scorePlacement applies opt-in minBatteryPercentForCompute (non-AC only, AC exempt, unknown soc safe) and preferLocalCompute local-first bonus, while default calls unchanged', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cp-base-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    setupPlacementNodes(rt);

    // Baseline without hints: node-batt-25 NOT rejected by deployment min-battery rule
    const base = await rt.calc.scorePlacement({ capabilityId: CAP, energyWhEstimate: 0.05 });
    expect(base.rejected.some((r) => r.reason === 'deployment_min_battery_for_compute')).toBe(false);

    const gated = await rt.calc.scorePlacement({ capabilityId: CAP, energyWhEstimate: 0.05, minBatteryPercentForCompute: 30 } as any);
    const ids = gated.candidates.map((c) => c.nodeId);
    expect(ids).not.toContain('node-batt-25');
    expect(gated.rejected.some((r) => r.nodeId === 'node-batt-25' && r.reason === 'deployment_min_battery_for_compute')).toBe(true);
    expect(ids).toContain('node-batt-45');
    expect(ids).toContain('node-ac-soc10'); // AC node with soc 10% is exempt from battery threshold
    expect(ids).toContain('node-batt-unknown'); // unknown soc never guessed below threshold

    // preferLocalCompute=true lowers local candidate cost vs preferLocalCompute=false
    const pFalse = await rt.calc.scorePlacement({ capabilityId: CAP, energyWhEstimate: 0.05, preferLocalCompute: false } as any);
    const pTrue = await rt.calc.scorePlacement({ capabilityId: CAP, energyWhEstimate: 0.05, preferLocalCompute: true } as any);
    const localFalse = pFalse.candidates.find((c) => c.nodeId === rt.nodeId);
    const localTrue = pTrue.candidates.find((c) => c.nodeId === rt.nodeId);
    expect(localFalse && localTrue).toBeTruthy();
    expect(localTrue!.cost).toBeLessThan(localFalse!.cost);

    // Explicit userPreference overrides preferLocalCompute
    const pOverride = await rt.calc.scorePlacement({ capabilityId: CAP, energyWhEstimate: 0.05, preferLocalCompute: true, userPreference: 'remote_prefer' } as any);
    const localOverride = pOverride.candidates.find((c) => c.nodeId === rt.nodeId)!;
    expect(localOverride.cost).toBeCloseTo(localFalse!.cost, 8);
  }, 60_000);

  it('NodeRuntime.scoreDeploymentPlacement injects live deployment energyPolicy values into CalcCore scoring', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cp-rt-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    setupPlacementNodes(rt);

    rt.setDeploymentPolicy({ energyPolicy: { reservePercent: 0.2, preferLocalCompute: false, minBatteryPercentForCompute: 30 } });
    const out1: any = await rt.scoreDeploymentPlacement({ capabilityId: CAP, energyWhEstimate: 0.05 });
    expect(out1.appliedEnergyPolicy).toEqual({ preferLocalCompute: false, minBatteryPercentForCompute: 30 });
    expect(out1.placement.candidates.some((c: any) => c.nodeId === 'node-batt-25')).toBe(false);

    rt.setDeploymentPolicy({ energyPolicy: { reservePercent: 0.2, preferLocalCompute: true, minBatteryPercentForCompute: 30 } });
    const out2: any = await rt.scoreDeploymentPlacement({ capabilityId: CAP, energyWhEstimate: 0.05 });
    expect(out2.appliedEnergyPolicy.preferLocalCompute).toBe(true);
    const loc1 = out1.placement.candidates.find((c: any) => c.nodeId === rt.nodeId)!;
    const loc2 = out2.placement.candidates.find((c: any) => c.nodeId === rt.nodeId)!;
    expect(loc2.cost).toBeLessThan(loc1.cost);
  }, 60_000);

  it('HTTP POST /v1/deployment-policy/placement-score is cores:read scoped and scores real candidates by policy', async () => {
    expect(requiredScopeForRequest('POST', '/v1/deployment-policy/placement-score')).toBe('cores:read');
    const spec = JSON.parse(fs.readFileSync('docs/api/openapi.json', 'utf8'));
    expect(spec.paths['/v1/deployment-policy/placement-score']?.post).toBeTruthy();

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cp-http-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    setupPlacementNodes(rt);

    rt.setDeploymentPolicy({ energyPolicy: { reservePercent: 0.2, preferLocalCompute: true, minBatteryPercentForCompute: 30 } });
    const bad = await fetch(`${srv.url}/v1/deployment-policy/placement-score`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({}),
    });
    expect(bad.status).toBe(400);

    const res = await fetch(`${srv.url}/v1/deployment-policy/placement-score`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ capabilityId: CAP, energyWhEstimate: 0.05 }),
    });
    expect(res.status).toBe(200);
    const body: any = await res.json();
    expect(body.ok).toBe(true);
    expect(body.appliedEnergyPolicy).toEqual({ preferLocalCompute: true, minBatteryPercentForCompute: 30 });
    expect(body.placement.candidates.some((c: any) => c.nodeId === 'node-batt-25')).toBe(false);
    expect(body.placement.candidates.some((c: any) => c.nodeId === 'node-batt-45')).toBe(true);
  }, 60_000);
});
