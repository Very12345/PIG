import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { resolveBrowserTabBridgeAutoStartConfig } from '../packages/runtime/src/browser-tab-bridge-manager.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(dataDir: string, extraCfg?: Record<string, any>): Promise<NodeRuntime> {
  const rt = new NodeRuntime({ dataDir, nodeId: 'node-bt-auto', ...(extraCfg !== undefined ? { config: extraCfg } : {}) });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  return rt;
}

describe('F-55 opt-in browserTabBridge.autoStart config seed (README §5 remaining gap 2; default never auto-starts)', () => {
  it('resolveBrowserTabBridgeAutoStartConfig returns null unless autoStart=true and strictly rejects wildcard domains, non-loopback host, bad port and non-boolean autoStart', () => {
    expect(resolveBrowserTabBridgeAutoStartConfig(undefined)).toBeNull();
    expect(resolveBrowserTabBridgeAutoStartConfig({ autoStart: false, allowedDomains: ['example.com'] })).toBeNull();
    expect(resolveBrowserTabBridgeAutoStartConfig({ allowedDomains: ['example.com'] })).toBeNull(); // no autoStart:true -> never implicit

    for (const bad of [
      'not-object',
      { autoStart: 'true', allowedDomains: ['example.com'] },
      { autoStart: true, allowedDomains: [] },
      { autoStart: true },
      { autoStart: true, allowedDomains: ['*'] },
      { autoStart: true, allowedDomains: ['https://example.com'] },
      { autoStart: true, allowedDomains: ['bad domain.com'] },
      { autoStart: true, allowedDomains: ['example.com'], port: 70000 },
      { autoStart: true, allowedDomains: ['example.com'], port: -1 },
      { autoStart: true, allowedDomains: ['example.com'], host: '0.0.0.0' },
      { autoStart: true, allowedDomains: ['example.com'], defaultTtlMs: 0 },
    ]) {
      let code: string | undefined;
      try { resolveBrowserTabBridgeAutoStartConfig(bad); } catch (e: any) { code = e?.code; }
      expect(code, JSON.stringify(bad)).toBe('PIG_INVALID_ARGUMENT');
    }

    const ok = resolveBrowserTabBridgeAutoStartConfig({ autoStart: true, allowedDomains: [' Example.COM '], port: 0, defaultTtlMs: 300_000 });
    expect(ok).toEqual({ allowedDomains: ['example.com'], port: 0, defaultTtlMs: 300_000 });
  });

  it('default runtime (no browserTabBridge config) and autoStart:false never bind the bridge listener on start()', async () => {
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bt-def-'));
    cleanups.push(() => { try { fs.rmSync(dir1, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt1 = await makeRt(dir1);
    await rt1.start();
    const st1 = rt1.getBrowserTabBridgeStatus();
    expect(st1.active).toBe(false);
    expect(st1.url).toBeNull();
    expect(st1.capabilityRegistered).toBe(false);
    expect(rt1.capabilities.resolve('browser.tab.read_shared_text')).toBeUndefined();
    await rt1.stop();

    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bt-off-'));
    cleanups.push(() => { try { fs.rmSync(dir2, { recursive: true, force: true }); } catch { /* ignore */ } });
    fs.writeFileSync(path.join(dir2, 'pig.config.json'), JSON.stringify({ browserTabBridge: { autoStart: false, allowedDomains: ['example.com'] } }), 'utf8');
    const rt2 = await makeRt(dir2);
    await rt2.start();
    expect(rt2.getBrowserTabBridgeStatus().active).toBe(false);
    await rt2.stop();
  }, 90_000);

  it('autoStart:true from pig.config.json or opts.config starts loopback bridge + registers gateway capability on start(), closes socket on stop(), honors explicit config precedence and fails closed on invalid autoStart config', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bt-auto-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    fs.writeFileSync(path.join(dir, 'pig.config.json'), JSON.stringify({ browserTabBridge: { autoStart: true, allowedDomains: ['example.com'], port: 0 } }), 'utf8');

    // A) Seed from <dataDir>/pig.config.json (no opts.config)
    const rtA = await makeRt(dir);
    await rtA.start();
    const stA = rtA.getBrowserTabBridgeStatus();
    expect(stA.active).toBe(true);
    expect(stA.capabilityRegistered).toBe(true);
    expect(stA.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(stA.allowedDomains).toEqual(['example.com']);
    expect(rtA.capabilities.resolve('browser.tab.read_shared_text')).toBeDefined();
    // Bridge socket is genuinely listening (any real HTTP response, not connection refused)
    const probe = await fetch(`${stA.url}/health`, { signal: AbortSignal.timeout(3000) });
    expect(typeof probe.status).toBe('number');
    const boundUrl = stA.url!;
    await rtA.stop();
    await expect(fetch(`${boundUrl}/health`, { signal: AbortSignal.timeout(2000) })).rejects.toThrow();

    // B) Explicit opts.config.browserTabBridge (autoStart:false) overrides pig.config.json autoStart:true
    const rtB = await makeRt(dir, { browserTabBridge: { autoStart: false, allowedDomains: ['example.com'] } });
    await rtB.start();
    expect(rtB.getBrowserTabBridgeStatus().active).toBe(false);
    await rtB.stop();

    // C) Invalid autoStart config in pig.config.json -> start() fails closed with PIG_INVALID_ARGUMENT and bridge never binds
    const dirBad = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bt-bad-'));
    cleanups.push(() => { try { fs.rmSync(dirBad, { recursive: true, force: true }); } catch { /* ignore */ } });
    fs.writeFileSync(path.join(dirBad, 'pig.config.json'), JSON.stringify({ browserTabBridge: { autoStart: true, allowedDomains: ['*'] } }), 'utf8');
    const rtBad = await makeRt(dirBad);
    await expect(rtBad.start()).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(rtBad.getBrowserTabBridgeStatus().active).toBe(false);
    await rtBad.stop();
  }, 120_000);
});
