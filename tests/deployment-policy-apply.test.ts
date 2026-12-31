import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { planDeploymentActions, resolveDeploymentPolicy } from '../packages/runtime/src/deployment-policy.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRtWithSpy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dpol-apply-'));
  const rt = new NodeRuntime({ dataDir: dir });
  cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  await rt.start();

  const calls: Array<{ pluginId: string; approvedBy?: string }> = [];
  (rt.pluginEcosystem as any).ensureEnabled = async (pluginId: string, opts: any) => {
    calls.push({ pluginId, approvedBy: opts?.approvedBy });
    if (pluginId === 'official.fail-case') return { ok: false, pluginId, enabled: false, error: 'pending permission approval in test' };
    return { ok: true, pluginId, enabled: true };
  };
  rt.setDeploymentPolicy({
    mode: 'local_grid',
    autoInstallAllowlist: ['official.ok-case', 'official.fail-case'],
  });
  return { rt, calls };
}

describe('F-43 Deployment Policy dry-run plan and safe local plugin apply orchestrator', () => {
  it('pure planner labels permitted vs non-allowlisted candidates and never claims unknown model presence or Core lifecycle mutation', () => {
    const policy = resolveDeploymentPolicy({ mode: 'local_grid', autoInstallAllowlist: ['official.ok-case'], defaultModelIds: ['bge-m3'] });
    const plan = planDeploymentActions(policy, { candidatePluginIds: ['official.ok-case', 'not-in-allowlist'], presentModelIds: [] });
    expect(plan.plugins[0]).toMatchObject({ pluginId: 'official.ok-case', permittedByPolicy: true, plannedAction: 'enable_or_install_bundled' });
    expect(plan.plugins[1]).toMatchObject({ pluginId: 'not-in-allowlist', permittedByPolicy: false, plannedAction: 'skip_denied_by_policy' });
    expect(plan.modelPresence).toEqual([{ modelId: 'bge-m3', present: false }]); // measured empty model set -> present false (not unknown)
    expect(planDeploymentActions(policy).modelPresence[0].present).toBeNull(); // unprobed -> null unknown
    expect(plan.informationalCoreExclusions).toEqual([]);
    expect(planDeploymentActions(resolveDeploymentPolicy({ enabledCoreIds: ['energy', 'data'] })).informationalCoreExclusions).toContain('pet');
  });

  it('applyDeploymentPolicy defaults dryRun (zero ensureEnabled calls), requires approvedBy for apply, and reports real success/failure accurately', async () => {
    const { rt, calls } = await makeRtWithSpy();

    // Default call -> dryRun true, zero side effects
    const d0 = await rt.applyDeploymentPolicy();
    expect(d0.dryRun).toBe(true);
    expect(calls.length).toBe(0);
    expect((d0.summary as any).plannedEnable).toBe(2);
    expect((d0.summary as any).appliedOk).toBe(0);

    // dryRun false without approvedBy -> rejects before any ensureEnabled call
    let code: string | undefined;
    try { await rt.applyDeploymentPolicy({ dryRun: false }); } catch (e: any) { code = e?.code; }
    expect(code).toBe('PIG_INVALID_ARGUMENT');
    expect(calls.length).toBe(0);

    // Non-allowlisted candidate skipped by policy even with candidatePluginIds passed
    const applied = await rt.applyDeploymentPolicy({
      dryRun: false,
      approvedBy: 'unit-test-operator',
      candidatePluginIds: ['official.ok-case', 'official.fail-case', 'not-allowed-extra'],
    }) as any;
    expect(calls.map((c) => c.pluginId)).toEqual(['official.ok-case', 'official.fail-case']); // non-allowlisted never sent to ensureEnabled
    expect(calls.every((c) => c.approvedBy === 'unit-test-operator')).toBe(true);
    expect(applied.summary.appliedOk).toBe(1);
    expect(applied.summary.appliedFailed).toBe(1);
    expect(applied.summary.skippedDenied).toBe(1);
    const okRow = applied.results.find((r: any) => r.pluginId === 'official.ok-case');
    const failRow = applied.results.find((r: any) => r.pluginId === 'official.fail-case');
    const skipRow = applied.results.find((r: any) => r.pluginId === 'not-allowed-extra');
    expect(okRow).toMatchObject({ applied: true, enabled: true, ok: true, status: 'enabled' });
    expect(failRow).toMatchObject({ applied: false, enabled: false, ok: false, status: 'ensure_failed' });
    expect(String(failRow.error)).toContain('pending permission');
    expect(skipRow.status).toBe('skipped_denied_by_policy');
  }, 60_000);

  it('HTTP GET plan (cores:read) and POST apply (admin, default dryRun, approvedBy validation) work without side effects by default', async () => {
    const { rt, calls } = await makeRtWithSpy();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    expect(requiredScopeForRequest('GET', '/v1/deployment-policy/plan')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/deployment-policy/apply')).toBe('admin');

    const planRes: any = await (await fetch(`${srv.url}/v1/deployment-policy/plan`)).json();
    expect(planRes.ok).toBe(true);
    expect(planRes.dryRun).toBe(true);
    expect(calls.length).toBe(0);

    // POST apply with empty body -> defaults to dryRun true (never applies silently)
    const emptyApply: any = await (await fetch(`${srv.url}/v1/deployment-policy/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).json();
    expect(emptyApply.dryRun).toBe(true);
    expect(calls.length).toBe(0);

    // POST apply dryRun false without approvedBy -> 400, no calls
    const noApprover = await fetch(`${srv.url}/v1/deployment-policy/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false }),
    });
    expect(noApprover.status).toBe(400);
    expect(calls.length).toBe(0);

    // Valid explicit apply
    const okApply: any = await (await fetch(`${srv.url}/v1/deployment-policy/apply`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ dryRun: false, approvedBy: 'http-admin', candidatePluginIds: ['official.ok-case'] }),
    })).json();
    expect(okApply.summary.appliedOk).toBe(1);
    expect(calls).toEqual([{ pluginId: 'official.ok-case', approvedBy: 'http-admin' }]);
  }, 60_000);
});
