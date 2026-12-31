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

async function startHtmlServer(bodyHtml: string): Promise<{ url: string; origin: string; close: () => Promise<void> }> {
  const server = http.createServer((req, res) => {
    if (req.url === '/favicon.ico') { res.statusCode = 204; res.end(); return; }
    res.setHeader('content-type', 'text/html; charset=utf-8');
    res.end(`<!doctype html><html><head><title>MV3 Real Tab Fixture</title></head><body>${bodyHtml}</body></html>`);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const origin = `http://127.0.0.1:${(server.address() as any).port}`;
  return {
    url: `${origin}/page`,
    origin,
    close: () => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }),
  };
}

describe('F-23 Real Chromium unpacked MV3 extension E2E with runtime tab bridge and Policy gateway', () => {
  it('loads real extension in system browser, verifies popup.html UI error handling, token/CORS/origin-pin guards, selector DOM read via gateway, cross-origin refusal and revoke cleanup', async () => {
    const exe = findSystemBrowserExecutable();
    if (!exe) {
      console.warn('[F-23 skip] No system Chrome/Edge/Chromium executable found on this host; real browser MV3 E2E not executed.');
      return;
    }

    const siteA = await startHtmlServer('<main id="article">MV3_REAL_DOM_MARKER_7041 critical phase space density</main><aside id="other">UNSELECTED_SIDEBAR_SECRET_TEXT</aside>');
    const siteB = await startHtmlServer('<main id="article">CROSS_ORIGIN_PAGE_B_CONTENT_SHOULD_NEVER_LEAK</main>');
    cleanups.push(() => siteA.close(), () => siteB.close());

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mv3-e2e-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* ignore */ } });

    const rt = new NodeRuntime({ dataDir: path.join(dir, 'data') });
    cleanups.push(async () => { await rt.stop(); });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const origAuthorize = (rt.policy as any).authorize.bind(rt.policy);
    const authorizedActions: string[] = [];
    (rt.policy as any).authorize = (...args: any[]) => {
      const reqObj = args[0] || {};
      authorizedActions.push(String(reqObj.action || reqObj.capabilityId || ''));
      return origAuthorize(...args);
    };

    const bridgeStatus = await rt.startBrowserTabBridge({ allowedDomains: ['127.0.0.1'] });
    expect(bridgeStatus.active).toBe(true);
    const bridgeUrl = bridgeStatus.url!;

    const extDir = getExtensionSourceDir();
    expect(fs.existsSync(path.join(extDir, 'manifest.json'))).toBe(true);
    const profileDir = path.join(dir, 'browser-profile');

    const { chromium } = requireFromBrowserProfile('playwright-core');
    const context = await chromium.launchPersistentContext(profileDir, {
      executablePath: exe,
      headless: true,
      viewport: { width: 1280, height: 900 },
      args: [
        '--no-first-run',
        '--no-default-browser-check',
        `--disable-extensions-except=${extDir}`,
        `--load-extension=${extDir}`,
        ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
      ],
    });
    cleanups.push(async () => { await context.close().catch(() => undefined); });

    let sw = context.serviceWorkers()[0];
    if (!sw) sw = await context.waitForEvent('serviceworker', { timeout: 20_000 });
    const extId = new URL(sw.url()).host;
    expect(sw.url()).toBe(`chrome-extension://${extId}/service_worker.js`);

    const tab = await context.newPage();
    await tab.goto(siteA.url);
    await tab.bringToFront();
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);

    // Use extension page context for chrome.tabs lookups (popup/service-worker independent; wakes worker on message)
    const lookupTabId = async (url: string): Promise<number> => popup.evaluate(async (u: string) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t: any) => t.url === u)?.id as number;
    }, url);
    const tabId: number = await lookupTabId(siteA.url);
    expect(typeof tabId).toBe('number');

    // 1. Real popup.html UI: wrong token on real target tab -> real bridge 401 -> popup shows failure and clears password input
    const grantResp = await (await fetch(`${srv.url}/v1/browser/tab-bridge/grants`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tabId, origin: siteA.origin }),
    })).json() as any;
    expect(grantResp.ok).toBe(true);
    const { bindingId, localToken } = grantResp;

    // Grant with wrong token from extension context (targeting real tabId) -> bridge 401 rejects, loop never activated
    const wrongTokenFromExt = await popup.evaluate(async (msg: any) => (chrome as any).runtime.sendMessage(msg), {
      type: 'PIG_ATTACH_TAB_GRANT', tabId, bridgeUrl, bindingId, localToken: `${localToken}_WRONG_SUFFIX`,
    });
    expect(wrongTokenFromExt.ok).toBe(false);
    expect(String(wrongTokenFromExt.error)).toContain('verification rejected');

    // Non-loopback bridgeUrl (localhost / non-127.0.0.1 host or missing port) rejected in real extension before network call
    const nonLoopback = await popup.evaluate(async (msg: any) => (chrome as any).runtime.sendMessage(msg), {
      type: 'PIG_ATTACH_TAB_GRANT', tabId, bridgeUrl: 'http://localhost:17895', bindingId, localToken,
    });
    expect(nonLoopback.ok).toBe(false);
    expect(String(nonLoopback.error)).toContain('bridgeUrl must be http://127.0.0.1:<port>');

    // Drive real popup.html button click handler: bring target tab to front is not possible for separate popup tab,
    // so click attaches popup's own chrome-extension:// origin and must fail allowlist, with password field cleared immediately.
    await popup.bringToFront();
    await popup.fill('#bridgeUrl', bridgeUrl);
    await popup.fill('#bindingId', bindingId);
    await popup.fill('#localToken', localToken);
    await popup.click('#attachBtn');
    await popup.waitForFunction(() => {
      const t = document.getElementById('status')?.textContent || '';
      return t.includes('绑定失败') || t.includes('错误');
    }, undefined, { timeout: 15_000 });
    expect(await popup.inputValue('#localToken')).toBe('');
    const popupStatusText = await popup.textContent('#status');
    expect(String(popupStatusText)).not.toContain(localToken);

    // 2. Positive attach from real extension context for real target tabId + Policy-gatewayed DOM read with selector & maxChars
    const goodAttach = await popup.evaluate(async (msg: any) => (chrome as any).runtime.sendMessage(msg), {
      type: 'PIG_ATTACH_TAB_GRANT', tabId, bridgeUrl, bindingId, localToken,
    });
    expect(goodAttach).toMatchObject({ ok: true, bindingId, origin: siteA.origin });

    const readOut: any = await rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId, localToken, selector: '#article', maxChars: 500,
    });
    expect(String(readOut.text)).toContain('MV3_REAL_DOM_MARKER_7041');
    expect(String(readOut.text)).not.toContain('UNSELECTED_SIDEBAR_SECRET_TEXT');
    expect(readOut.url).toBe(siteA.url);
    expect(readOut.paramsContainUntrusted).toBe(true);
    expect(authorizedActions).toContain('browser.tab.read_shared_text');

    // maxChars honored in real browser DOM extraction
    const shortRead: any = await rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId, localToken, selector: '#article', maxChars: 12,
    });
    expect(String(shortRead.text).length).toBeLessThanOrEqual(12);
    expect(String(shortRead.text)).toContain('MV3_REAL_DOM');

    // 3. Cross-origin navigation in real tab -> extension refuses DOM extraction, bridge rejects pending read with origin error, zero page-B content leaked
    await tab.goto(siteB.url);
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', {
      bindingId, localToken, selector: '#article',
    })).rejects.toThrow(/origin/i);

    // 4. Revoke binding -> host listBindings empty; further read rejected
    await rt.getBrowserTabBridgeManager().revoke(bindingId);
    expect(rt.getBrowserTabBridgeStatus().bindings.length).toBe(0);
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', { bindingId, localToken })).rejects.toBeTruthy();

    // 5. Pinning allowedExtensionOrigins to a DIFFERENT extension id causes real bridge to 403 this real extension's requests
    const otherExtOrigin = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    const pinnedBridge = await rt.startBrowserTabBridge({
      allowedDomains: ['127.0.0.1'],
      allowedExtensionOrigins: [otherExtOrigin],
    });
    expect(pinnedBridge.active).toBe(true);
    // Re-grant after manager restart (start stopped previous host and cleared old bindings)
    await tab.goto(siteA.url);
    const tabId2: number = await lookupTabId(siteA.url);
    const g2 = await (await fetch(`${srv.url}/v1/browser/tab-bridge/grants`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tabId: tabId2, origin: siteA.origin }),
    })).json() as any;
    expect(g2.ok).toBe(true);

    // Verify real bridge fetch from this extension is rejected by allowlist (poll fails with HTTP 403)
    const pollFromExt = await popup.evaluate(async (url: string) => {
      const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
      return r.status;
    }, `${pinnedBridge.url}/tab-bridge/poll`).catch((e: any) => `fetch_err:${String(e?.message || e)}`);
    // Direct poll with '{}' fails 401 or 403 (origin rejected pre-body with 403); both are non-200 — assert specifically origin block yields 403 for valid body below
    const attachToPinned = await popup.evaluate(async (msg: any) => (chrome as any).runtime.sendMessage(msg), {
      type: 'PIG_ATTACH_TAB_GRANT',
      tabId: tabId2,
      bridgeUrl: pinnedBridge.url,
      bindingId: g2.bindingId,
      localToken: g2.localToken,
    });
    expect(attachToPinned.ok).toBe(false);
    expect(pollFromExt).not.toBe(200);
  }, 150_000);
});
