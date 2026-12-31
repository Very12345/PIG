import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { findSystemBrowserExecutable } from '../adapters/browser-profile/src/index.js';
import { getExtensionSourceDir } from '../adapters/browser-tab-bridge/src/index.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const requireFromBrowserProfile = createRequire(path.resolve('adapters/browser-profile/package.json'));

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function startHtmlServer(marker: string, pageLabel: string): Promise<{ url: string; origin: string; close: () => Promise<void> }> {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><title>${pageLabel}</title></head><body><article id="doc">${marker} exclusive paragraph</article></body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  return { url: `${origin}/page`, origin, close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }) };
}

describe('F-29 Real browser two-tab concurrent grant isolation (automated part of multi-tab safety)', () => {
  it('two simultaneous real MV3 tab grants never cross-read or cross-auth, concurrent gateway reads stay isolated, and revoking one leaves the other intact', async () => {
    const exe = findSystemBrowserExecutable();
    if (!exe) {
      console.warn('[F-29 skip] No system browser executable found; automated two-tab browser test not executed.');
      return;
    }

    const siteA = await startHtmlServer('TAB_ALPHA_DOM_ONLY_MARKER', 'AlphaTab');
    const siteB = await startHtmlServer('TAB_BETA_DOM_ONLY_MARKER', 'BetaTab');
    cleanups.push(() => siteA.close(), () => siteB.close());

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mv3-two-tab-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} });
    const rt = new NodeRuntime({ dataDir: path.join(dir, 'data') });
    cleanups.push(async () => { await rt.stop(); });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const bridge = await rt.startBrowserTabBridge({ allowedDomains: ['127.0.0.1'] });
    const bridgeUrl = bridge.url!;

    const extDir = getExtensionSourceDir();
    const { chromium } = requireFromBrowserProfile('playwright-core');
    const context = await chromium.launchPersistentContext(path.join(dir, 'profile'), {
      executablePath: exe,
      headless: true,
      args: [
        '--no-first-run', '--no-default-browser-check',
        `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      ],
    });
    cleanups.push(async () => { await context.close().catch(() => undefined); });

    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20_000 });
    const extId = new URL(sw.url()).host;
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);

    const tabA = await context.newPage();
    await tabA.goto(siteA.url);
    const tabB = await context.newPage();
    await tabB.goto(siteB.url);

    const tabIdA = await popup.evaluate(async (u: string) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t: any) => t.url === u)?.id as number;
    }, siteA.url);
    const tabIdB = await popup.evaluate(async (u: string) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t: any) => t.url === u)?.id as number;
    }, siteB.url);
    expect(typeof tabIdA).toBe('number');
    expect(typeof tabIdB).toBe('number');
    expect(tabIdA).not.toBe(tabIdB);

    const grantViaHttp = async (tabId: number, origin: string) => {
      const r = await fetch(`${srv.url}/v1/browser/tab-bridge/grants`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ tabId, origin, ttlMs: 120_000 }),
      });
      const j: any = await r.json();
      expect(r.status).toBe(200);
      return j;
    };
    const gA = await grantViaHttp(tabIdA, siteA.origin);
    const gB = await grantViaHttp(tabIdB, siteB.origin);
    expect(gA.bindingId).not.toBe(gB.bindingId);

    const attach = (bindingId: string, localToken: string, tabId: number) =>
      popup.evaluate(async (msg: any) => (chrome as any).runtime.sendMessage(msg), {
        type: 'PIG_ATTACH_TAB_GRANT', bridgeUrl, bindingId, localToken, tabId,
      });
    expect(await attach(gA.bindingId, gA.localToken, tabIdA)).toMatchObject({ ok: true, origin: siteA.origin });
    expect(await attach(gB.bindingId, gB.localToken, tabIdB)).toMatchObject({ ok: true, origin: siteB.origin });

    // Cross-binding token substitution rejected by bridge host (token A bound only to grant A, token B only to grant B)
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId: gA.bindingId, localToken: gB.localToken, selector: '#doc',
    })).rejects.toBeTruthy();
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId: gB.bindingId, localToken: gA.localToken, selector: '#doc',
    })).rejects.toBeTruthy();

    // 4 rounds of concurrent reads from two different tabs via Policy gateway: never mix or swap contents
    for (let round = 0; round < 4; round++) {
      const [rA, rB] = await Promise.all([
        rt.gateway.invoke('browser.tab.read_shared_text', { bindingId: gA.bindingId, localToken: gA.localToken, selector: '#doc' }),
        rt.gateway.invoke('browser.tab.read_shared_text', { bindingId: gB.bindingId, localToken: gB.localToken, selector: '#doc' }),
      ]);
      expect(String(rA.text)).toContain('TAB_ALPHA_DOM_ONLY_MARKER');
      expect(String(rA.text)).not.toContain('TAB_BETA_DOM_ONLY_MARKER');
      expect(String(rA.url)).toBe(siteA.url);
      expect(String(rB.text)).toContain('TAB_BETA_DOM_ONLY_MARKER');
      expect(String(rB.text)).not.toContain('TAB_ALPHA_DOM_ONLY_MARKER');
      expect(String(rB.url)).toBe(siteB.url);
    }

    // Revoke ONLY tab A via HTTP -> tab A rejected while tab B continues to work unchanged
    const revA = await (await fetch(`${srv.url}/v1/browser/tab-bridge/revoke`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bindingId: gA.bindingId }),
    })).json() as any;
    expect(revA).toMatchObject({ ok: true, revoked: true });
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId: gA.bindingId, localToken: gA.localToken, selector: '#doc',
    })).rejects.toBeTruthy();
    const stillB: any = await rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId: gB.bindingId, localToken: gB.localToken, selector: '#doc',
    });
    expect(String(stillB.text)).toContain('TAB_BETA_DOM_ONLY_MARKER');
    expect(rt.getBrowserTabBridgeStatus().bindings.length).toBe(1);
    expect(rt.getBrowserTabBridgeStatus().bindings[0]?.bindingId).toBe(gB.bindingId);
  }, 150_000);
});
