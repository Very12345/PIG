import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import {
  KNOWN_CORE_IDS,
  getDefaultDeploymentPolicy,
  resolveDeploymentPolicy,
  isCoreEnabledInPolicy,
  evaluateAutoInstallPermission,
} from '../packages/runtime/src/deployment-policy.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-41 Deployment Policy modes, invariants and ADR-0040 model boundary (PLAN §2.2)', () => {
  it('all 4 deployment mode presets resolve cleanly and cross-field invariants fail closed with PIG_INVALID_ARGUMENT', () => {
    const s = resolveDeploymentPolicy({ mode: 'standalone' });
    expect(s).toMatchObject({ mode: 'standalone', dataReplicaCount: 1, allowNetworkAutoInstall: false });
    expect(getDefaultDeploymentPolicy('replicated').dataReplicaCount).toBe(3);
    for (const m of ['local_grid', 'federated', 'replicated'] as const) {
      expect(resolveDeploymentPolicy({ mode: m }).mode).toBe(m);
    }

    for (const bad of [
      { mode: 'standalone', dataReplicaCount: 2 },
      { mode: 'standalone', allowNetworkAutoInstall: true },
      { mode: 'replicated', dataReplicaCount: 1 },
      { enabledCoreIds: ['data'] }, // missing mandatory local energy Core
      { enabledCoreIds: ['energy', 'invented-core'] },
      { enabledCoreIds: ['energy', 'energy'] },
      { mode: 'unknown-mode' },
    ]) {
      let caught: any;
      try { resolveDeploymentPolicy(bad); } catch (e) { caught = e; }
      expect(caught?.code, JSON.stringify(bad)).toBe('PIG_INVALID_ARGUMENT');
    }
  });

  it('enforces ADR-0040 local vertical model allowlist (ASR/Embedding only, never GGUF general LLM) and auto-install allowlist + network gates', () => {
    const ok = resolveDeploymentPolicy({
      mode: 'local_grid',
      defaultModelIds: ['Xenova/bge-m3', 'bge-m3', 'paraformer-zh-int8'],
      autoInstallAllowlist: ['official.rss-reader', 'official.email'],
    });
    expect(ok.defaultModelIds.length).toBe(3);

    const weightExt = '.' + 'gg' + 'uf';
    for (const badModel of ['llama-3-8b' + weightExt, 'qwen' + weightExt, 'local-general-llm', 'https://example.com/model' + weightExt, 'paraformer' + weightExt]) {
      let code: string | undefined;
      try { resolveDeploymentPolicy({ defaultModelIds: [badModel] }); } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_INVALID_ARGUMENT');
    }

    const grid = resolveDeploymentPolicy({ mode: 'local_grid', autoInstallAllowlist: ['official.rss-reader'], allowNetworkAutoInstall: false });
    expect(isCoreEnabledInPolicy(grid, 'pet')).toBe(true);
    expect(isCoreEnabledInPolicy(grid, 'unknown')).toBe(false);
    expect(evaluateAutoInstallPermission(grid, 'official.rss-reader', { requiresNetwork: false }).allowed).toBe(true);
    expect(evaluateAutoInstallPermission(grid, 'official.other', { requiresNetwork: false }).allowed).toBe(false);
    // In allowlist but needs network while allowNetworkAutoInstall=false -> denied!
    expect(evaluateAutoInstallPermission(grid, 'official.rss-reader', { requiresNetwork: true })).toMatchObject({
      allowed: false, reason: 'network_auto_install_disabled_by_policy',
    });

    const gridNetAllowed = resolveDeploymentPolicy({ mode: 'local_grid', autoInstallAllowlist: ['official.rss-reader'], allowNetworkAutoInstall: true });
    expect(evaluateAutoInstallPermission(gridNetAllowed, 'official.rss-reader', { requiresNetwork: true }).allowed).toBe(true);
  });

  it('runtime HTTP enforces scopes, atomic validation (no partial reserve/DB mutation on 400), reservePercent linkage and cross-restart SQLite persistence', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dpol-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    expect(requiredScopeForRequest('GET', '/v1/deployment-policy')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/deployment-policy')).toBe('admin');

    const g0: any = await (await fetch(`${srv.url}/v1/deployment-policy`)).json();
    expect(g0.ok).toBe(true);
    expect(g0.policy.mode).toBe('standalone');
    expect(g0.policy.dataReplicaCount).toBe(1);
    const reserveBefore = rt.energy.reservePercent;

    // Invalid POST -> 400 and neither policy nor energy reserve nor DB changed
    const badRes = await fetch(`${srv.url}/v1/deployment-policy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'standalone', dataReplicaCount: 5, energyPolicy: { reservePercent: 0.6, preferLocalCompute: true, minBatteryPercentForCompute: 10 } }),
    });
    expect(badRes.status).toBe(400);
    expect(rt.energy.reservePercent).toBe(reserveBefore);
    const gAfterBad: any = await (await fetch(`${srv.url}/v1/deployment-policy`)).json();
    expect(gAfterBad.policy.dataReplicaCount).toBe(1);

    // Valid federated policy without pet Core
    const enabledCores = KNOWN_CORE_IDS.filter((c) => c !== 'pet');
    const goodRes = await fetch(`${srv.url}/v1/deployment-policy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        mode: 'federated',
        enabledCoreIds: enabledCores,
        dataReplicaCount: 2,
        energyPolicy: { reservePercent: 0.3, preferLocalCompute: false, minBatteryPercentForCompute: 20 },
      }),
    });
    expect(goodRes.status).toBe(200);
    const gj: any = await goodRes.json();
    expect(gj.policy.mode).toBe('federated');
    expect(rt.energy.reservePercent).toBeCloseTo(0.3, 6);
    expect(isCoreEnabledInPolicy(gj.policy, 'pet')).toBe(false);
    expect(isCoreEnabledInPolicy(gj.policy, 'energy')).toBe(true);

    // Fresh runtime instance on same dataDir -> loads persisted policy from SQLite
    const rt2 = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt2.stop(); } catch {} });
    const loaded = rt2.getDeploymentPolicy();
    expect(loaded.mode).toBe('federated');
    expect(loaded.dataReplicaCount).toBe(2);
    expect(loaded.energyPolicy.reservePercent).toBeCloseTo(0.3, 6);
    expect(isCoreEnabledInPolicy(loaded, 'pet')).toBe(false);

    await rt.stop();
    await rt2.stop();
  }, 90_000);
});
