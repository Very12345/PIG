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

describe('F-42 Deployment Policy config-file seed + SQLite override precedence and capabilities/invoke scope hygiene', () => {
  it('seeds DeploymentPolicy from pig.config.json deployment.policy and applies energy reserve, then runtime SQLite override wins across restarts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dpol-cfg-'));
    fs.writeFileSync(path.join(dir, 'pig.config.json'), JSON.stringify({
      deployment: {
        mode: 'federated',
        reservePercent: 0.33,
        policy: {
          mode: 'federated',
          dataReplicaCount: 2,
          energyPolicy: { reservePercent: 0.33, preferLocalCompute: false, minBatteryPercentForCompute: 21 },
        },
      },
    }), 'utf8');

    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch {} });
    await rt.start();
    const seeded = rt.getDeploymentPolicy();
    expect(seeded.mode).toBe('federated');
    expect(seeded.dataReplicaCount).toBe(2);
    expect(seeded.energyPolicy.reservePercent).toBeCloseTo(0.33, 6);
    expect(rt.energy.reservePercent).toBeCloseTo(0.33, 6);
    await rt.stop();

    // Plain deployment fields without nested policy also seed template cleanly
    const dirPlain = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dpol-plain-'));
    cleanups.push(() => { try { fs.rmSync(dirPlain, { recursive: true, force: true }); } catch {} });
    fs.writeFileSync(path.join(dirPlain, 'pig.config.json'), JSON.stringify({
      deployment: { mode: 'local_grid', dataReplicaCount: 4, allowNetworkAutoInstall: false, reservePercent: 0.28 },
    }), 'utf8');
    const rtPlain = new NodeRuntime({ dataDir: dirPlain });
    cleanups.push(async () => { try { await rtPlain.stop(); } catch {} });
    await rtPlain.start();
    expect(rtPlain.getDeploymentPolicy()).toMatchObject({ mode: 'local_grid', dataReplicaCount: 4, allowNetworkAutoInstall: false });
    expect(rtPlain.energy.reservePercent).toBeCloseTo(0.28, 6);
    await rtPlain.stop();

    // Runtime setDeploymentPolicy persists to SQLite and wins over config-file seed on subsequent fresh instances
    const rtOverride = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rtOverride.stop(); } catch {} });
    await rtOverride.start();
    rtOverride.setDeploymentPolicy({ mode: 'standalone' });
    await rtOverride.stop();

    const rtAfter = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rtAfter.stop(); fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const after = rtAfter.getDeploymentPolicy();
    expect(after.mode).toBe('standalone'); // DB override beats pig.config.json federated seed
    expect(after.dataReplicaCount).toBe(1);
  }, 90_000);

  it('invalid deployment.policy in config file fails loud with PIG_INVALID_ARGUMENT (never silently ignored)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dpol-badcfg-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    fs.writeFileSync(path.join(dir, 'pig.config.json'), JSON.stringify({
      deployment: { policy: { mode: 'standalone', dataReplicaCount: 5 } }, // violates standalone replica invariant
    }), 'utf8');
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch {} });
    await rt.start();
    let code: string | undefined;
    try { rt.getDeploymentPolicy(); } catch (e: any) { code = e?.code; }
    expect(code).toBe('PIG_INVALID_ARGUMENT');
    // Runtime can still recover by explicitly setting a valid policy (persists valid DB row)
    const fixed = rt.setDeploymentPolicy({ mode: 'standalone' });
    expect(fixed.mode).toBe('standalone');
    expect(rt.getDeploymentPolicy().mode).toBe('standalone');
    await rt.stop();
  }, 60_000);

  it('capabilities/invoke scope mapping unchanged after removing unreachable duplicate startsWith fallback', () => {
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', { capabilityId: 'memory.propose' })).toBe('memory:write');
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', { capabilityId: 'memory.query' })).toBe('memory:read');
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', { capabilityId: 'compute.code.exec' })).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/capabilities/invoke', {})).toBe('admin');
  });
});
