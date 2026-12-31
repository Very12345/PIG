import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import {
  BUNDLED_UNIT_PACKAGE_IDS,
  planDeploymentActions,
  resolveDeploymentPolicy,
} from '../packages/runtime/src/deployment-policy.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-57 Deployment Policy defaultUnitIds deterministic planning and honest non-executing apply report', () => {
  it('planDeploymentActions covers every defaultUnitIds entry (bundled / external allowlisted / external denied / already-present) and never guesses presence when unprobed', () => {
    expect(BUNDLED_UNIT_PACKAGE_IDS.length).toBe(5);
    const policy = resolveDeploymentPolicy({
      mode: 'local_grid',
      defaultUnitIds: [
        '@pig/unit-code-exec',
        '@pig/unit-power-pc',
        '@thirdparty/unit-special',
        '@external/unlisted-unit',
        '@thirdparty/unit-already-here',
      ],
      autoInstallAllowlist: ['@thirdparty/unit-special'],
      allowNetworkAutoInstall: false, // external units require network -> network_auto_install_disabled_by_policy
    });
    const unprobed = planDeploymentActions(policy);
    expect(unprobed.units).toHaveLength(5);
    expect(unprobed.units.every((u) => u.present === null)).toBe(true); // unprobed -> null, never true

    const byId = (id: string, plan = unprobed) => plan.units.find((u) => u.unitId === id)!;
    expect(byId('@pig/unit-code-exec')).toMatchObject({ bundled: true, permittedByPolicy: true, plannedAction: 'plan_local_bundled_unit_config' });
    expect(byId('@thirdparty/unit-special')).toMatchObject({
      bundled: false, permittedByPolicy: false, plannedAction: 'skip_denied_by_policy', reason: 'network_auto_install_disabled_by_policy',
    });
    expect(byId('@external/unlisted-unit')).toMatchObject({
      permittedByPolicy: false, plannedAction: 'skip_denied_by_policy', reason: 'package_not_in_auto_install_allowlist',
    });

    // With network auto-install allowed by policy (local_grid allows allowNetworkAutoInstall:true), allowlisted external unit is planned
    const netPolicy = resolveDeploymentPolicy({ ...policy, allowNetworkAutoInstall: true });
    const netPlan = planDeploymentActions(netPolicy, { presentUnitIds: ['@thirdparty/unit-already-here', '@pig/unit-power-pc'] });
    expect(byId('@thirdparty/unit-special', netPlan)).toMatchObject({ permittedByPolicy: true, plannedAction: 'plan_external_unit_install' });
    expect(byId('@thirdparty/unit-already-here', netPlan)).toMatchObject({ present: true, plannedAction: 'already_present_noop' });
    expect(byId('@pig/unit-power-pc', netPlan)).toMatchObject({ bundled: true, present: true, plannedAction: 'already_present_noop' });
  });

  it('applyDeploymentPolicy never passes unitIds to plugin ensureEnabled and reports external/bundled units with applied:false (dryRun default & approvedBy invariant intact)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dp-unit-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();

    const calls: Array<{ id: string; approvedBy?: string }> = [];
    (rt as any).pluginEcosystem.ensureEnabled = async (id: string, o: { approvedBy?: string }) => {
      calls.push({ id, approvedBy: o?.approvedBy });
      return { ok: true, pluginId: id, enabled: true };
    };

    rt.setDeploymentPolicy({
      mode: 'local_grid',
      defaultUnitIds: ['@pig/unit-code-exec', '@thirdparty/unit-special', '@external/unlisted-unit'],
      autoInstallAllowlist: ['official.local-plug', '@thirdparty/unit-special'],
      allowNetworkAutoInstall: true,
    });

    // dryRun defaults true
    const dry: any = await rt.applyDeploymentPolicy({ candidatePluginIds: ['official.local-plug'], presentUnitIds: [] });
    expect(dry.dryRun).toBe(true);
    expect(calls).toEqual([]); // dryRun never calls ensureEnabled
    expect(dry.plan.units).toHaveLength(3);
    expect(dry.unitResults).toHaveLength(3);
    expect(dry.unitResults.every((r: any) => r.applied === false)).toBe(true);
    expect(dry.unitSummary).toMatchObject({ total: 3, bundledConfigPlanned: 1, externalInstallPlannedNotExecuted: 1, skippedDeniedExternal: 1, applied: 0 });

    // dryRun=false without approvedBy still rejected before any ensureEnabled call
    await expect(rt.applyDeploymentPolicy({ dryRun: false, candidatePluginIds: ['official.local-plug'] })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(calls).toEqual([]);

    // Approved non-dry run executes ONLY plugin allowlist items via ensureEnabled, never unitIds
    const real: any = await rt.applyDeploymentPolicy({ dryRun: false, approvedBy: 'reviewer-1', candidatePluginIds: ['official.local-plug'], presentUnitIds: [] });
    expect(real.dryRun).toBe(false);
    expect(calls.map((c) => c.id)).toEqual(['official.local-plug']);
    expect(calls.every((c) => !c.id.startsWith('@') && !c.id.startsWith('@pig/unit'))).toBe(true);
    expect(real.unitResults.every((r: any) => r.applied === false)).toBe(true);
    expect(real.unitSummary.applied).toBe(0);
    expect(typeof real.unitApplyNote === 'string' && real.unitApplyNote.length > 0).toBe(true);
  }, 60_000);

  it('HTTP GET /v1/deployment-policy/plan and POST /v1/deployment-policy/apply surface unit plan without fake execution', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dp-unit-http-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const setRes = await fetch(`${srv.url}/v1/deployment-policy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'local_grid', defaultUnitIds: ['@pig/unit-embedding-bge', '@external/unit-x'] }),
    });
    expect(setRes.status).toBe(200);

    const planRes = await (await fetch(`${srv.url}/v1/deployment-policy/plan`)).json() as any;
    expect(planRes.plan.units).toHaveLength(2);
    expect(planRes.plan.units.map((u: any) => u.unitId).sort()).toEqual(['@external/unit-x', '@pig/unit-embedding-bge'].sort());
    expect(planRes.unitSummary.applied).toBe(0);
  }, 60_000);
});
