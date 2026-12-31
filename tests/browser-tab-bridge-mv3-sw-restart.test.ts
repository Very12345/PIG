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

function walkSmallFiles(rootDir: string): string[] {
  const out: string[] = [];
  const walk = (dir: string) => {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) {
        try {
          const st = fs.statSync(full);
          if (st.size > 0 && st.size < 32 * 1024 * 1024) out.push(full);
        } catch { /* ignore transient lock */ }
      }
    }
  };
  walk(rootDir);
  return out;
}

describe('F-30 MV3 service worker restart resilience via volatile chrome.storage.session only', () => {
  it('recovers polling after real service worker reload without re-typing token, never writes token to disk storage, wipes session on browser close, and cleans session entry after host revoke', async () => {
    const exe = findSystemBrowserExecutable();
    if (!exe) {
      console.warn('[F-30 skip] No system browser executable found; MV3 SW restart browser test not executed.');
      return;
    }

    const server = http.createServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<!doctype html><html><head><title>SW Restart Fixture</title></head><body><article id="doc">SW_RESTART_RECOVERY_MARKER_6603 critical window</article></body></html>');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const origin = `http://127.0.0.1:${(server.address() as any).port}`;
    const pageUrl = `${origin}/notes`;
    cleanups.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mv3-swrst-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch {} });
    const rt = new NodeRuntime({ dataDir: path.join(dir, 'data') });
    cleanups.push(async () => { await rt.stop(); });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const bridge = await rt.startBrowserTabBridge({ allowedDomains: ['127.0.0.1'] });
    const bridgeUrl = bridge.url!;

    const extDir = getExtensionSourceDir();
    const profileDir = path.join(dir, 'profile');
    const { chromium } = requireFromBrowserProfile('playwright-core');
    const launchArgs = [
      '--no-first-run', '--no-default-browser-check',
      `--disable-extensions-except=${extDir}`, `--load-extension=${extDir}`,
      ...(process.platform === 'linux' ? ['--no-sandbox', '--disable-dev-shm-usage'] : []),
    ];

    const context = await chromium.launchPersistentContext(profileDir, { executablePath: exe, headless: true, args: launchArgs });
    let contextClosed = false;
    cleanups.push(async () => { if (!contextClosed) await context.close().catch(() => undefined); });

    let sw1 = context.serviceWorkers()[0];
    if (!sw1) sw1 = await context.waitForEvent('serviceworker', { timeout: 20_000 });
    const extId = new URL(sw1.url()).host;

    const tab = await context.newPage();
    await tab.goto(pageUrl);
    await tab.bringToFront();
    const popup = await context.newPage();
    await popup.goto(`chrome-extension://${extId}/popup.html`);

    const tabId: number = await popup.evaluate(async (u: string) => {
      const tabs = await chrome.tabs.query({});
      return tabs.find((t: any) => t.url === u)?.id as number;
    }, pageUrl);
    expect(typeof tabId).toBe('number');

    const gRes = await fetch(`${srv.url}/v1/browser/tab-bridge/grants`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ tabId, origin }),
    });
    const g: any = await gRes.json();
    expect(gRes.status).toBe(200);
    const { bindingId, localToken } = g;

    const attach1 = await popup.evaluate(async (msg: any) => (chrome as any).runtime.sendMessage(msg), {
      type: 'PIG_ATTACH_TAB_GRANT', bridgeUrl, bindingId, localToken, tabId,
    });
    expect(attach1).toMatchObject({ ok: true });

    const readBefore: any = await rt.gateway.invoke('browser.tab.read_shared_text', { bindingId, localToken, selector: '#doc' });
    expect(String(readBefore.text)).toContain('SW_RESTART_RECOVERY_MARKER_6603');

    // Verify chrome.storage.local completely empty; session store holds grant for recovery
    const storeBefore = await popup.evaluate(async () => {
      const localAll = await chrome.storage.local.get(null);
      const sess = await chrome.storage.session.get('pig_active_grants');
      return { localKeys: Object.keys(localAll), sess: sess.pig_active_grants || {} };
    });
    expect(storeBefore.localKeys).toEqual([]);
    expect(Object.keys(storeBefore.sess)).toEqual([bindingId]);
    expect(storeBefore.sess[bindingId].localToken).toBe(localToken);

    // Terminate ONLY the service worker via CDP ServiceWorker.stopWorker (Chrome idle-stop equivalent; popup pages and session store untouched)
    await sw1.evaluate(() => { globalThis.__pigOldMemoryFlag = 'OLD_ONLY'; });
    const cdp = await context.newCDPSession(tab);
    const versionsMap = new Map<string, any>();
    cdp.on('ServiceWorker.workerVersionUpdated', (ev: any) => {
      for (const v of ev?.versions || []) versionsMap.set(v.versionId, v);
    });
    await cdp.send('ServiceWorker.enable');
    let runningV: any = [...versionsMap.values()].find((v) => v.runningStatus === 'running' && String(v.scriptURL || '').includes(extId));
    for (let i = 0; i < 50 && !runningV; i++) {
      await new Promise((r) => setTimeout(r, 50));
      runningV = [...versionsMap.values()].find((v) => v.runningStatus === 'running' && String(v.scriptURL || '').includes(extId));
    }
    expect(runningV).toBeTruthy();
    await cdp.send('ServiceWorker.stopWorker', { versionId: runningV.versionId });
    await new Promise((r) => setTimeout(r, 400));

    // Popup page must still be open and volatile session store must retain grant (never cleared on SW kill)
    expect(popup.isClosed()).toBe(false);
    const sessAfterStop = await popup.evaluate(async () => {
      const s = await chrome.storage.session.get('pig_active_grants');
      return s.pig_active_grants || {};
    });
    expect(sessAfterStop[bindingId]?.localToken).toBe(localToken);

    // Wake a brand-new service worker via token-free extension message (no localToken in payload, no re-attach)
    const wake = await popup.evaluate(async () => (chrome as any).runtime.sendMessage({ type: 'PIG_WAKE_PING' }));
    expect(wake).toMatchObject({ ok: true });

    // Verify current worker global scope is fresh (old in-memory flag wiped -> memory activeGrants was empty before restore)
    let memoryFlag: string | undefined;
    for (let i = 0; i < 60; i++) {
      const wNow = context.serviceWorkers()[0];
      if (wNow) {
        try {
          memoryFlag = await wNow.evaluate(() => (globalThis as any).__pigOldMemoryFlag || 'CLEARED');
          if (memoryFlag === 'CLEARED') break;
        } catch { /* worker starting */ }
      }
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(memoryFlag).toBe('CLEARED');

    // User never re-typed token (popup password field empty) and no PIG_ATTACH_TAB_GRANT was sent after worker restart
    expect(await popup.inputValue('#localToken')).toBe('');
    // Gateway read must be served by restarted worker's session-restored polling loop
    const readAfterRestart: any = await rt.gateway.invoke('browser.tab.read_shared_text', { bindingId, localToken, selector: '#doc' });
    expect(String(readAfterRestart.text)).toContain('SW_RESTART_RECOVERY_MARKER_6603');
    expect(String(readAfterRestart.url)).toBe(pageUrl);

    // Revoke on host -> restarted worker's next poll gets non-2xx and removes binding from volatile session store too
    await fetch(`${srv.url}/v1/browser/tab-bridge/revoke`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bindingId }),
    });
    let sessionKeysAfterRevoke: string[] = [bindingId];
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 100));
      sessionKeysAfterRevoke = await popup.evaluate(async () => {
        const s = await chrome.storage.session.get('pig_active_grants');
        return Object.keys(s.pig_active_grants || {});
      });
      if (!sessionKeysAfterRevoke.includes(bindingId)) break;
    }
    expect(sessionKeysAfterRevoke).toEqual([]);

    // Close entire browser and reopen on the SAME profileDir -> chrome.storage.session must be wiped (never persisted across browser exit)
    await context.close();
    contextClosed = true;
    await new Promise((r) => setTimeout(r, 500));
    const context2 = await chromium.launchPersistentContext(profileDir, { executablePath: exe, headless: true, args: launchArgs });
    cleanups.push(async () => { await context2.close().catch(() => undefined); });
    let swB = context2.serviceWorkers()[0];
    if (!swB) swB = await context2.waitForEvent('serviceworker', { timeout: 20_000 });
    const extIdB = new URL(swB.url()).host;
    expect(extIdB).toBe(extId); // unpacked extension path-derived ID stable for same profileDir

    const popup2 = await context2.newPage();
    await popup2.goto(`chrome-extension://${extIdB}/popup.html`);
    const afterBrowserRestart = await popup2.evaluate(async () => {
      const localAll = await chrome.storage.local.get(null);
      const sess = await chrome.storage.session.get('pig_active_grants');
      return { localKeys: Object.keys(localAll), sessKeys: Object.keys(sess.pig_active_grants || {}) };
    });
    expect(afterBrowserRestart.localKeys).toEqual([]);
    expect(afterBrowserRestart.sessKeys).toEqual([]);

    // Independent on-disk artifact scan: raw localToken never appears in any profile file bytes
    const diskFiles = walkSmallFiles(profileDir);
    expect(diskFiles.length).toBeGreaterThan(0);
    const tokenNeedle = Buffer.from(localToken, 'utf8');
    const filesContainingToken = diskFiles.filter((f) => {
      try { return fs.readFileSync(f).includes(tokenNeedle); } catch { return false; }
    });
    expect(filesContainingToken).toEqual([]);
  }, 180_000);
});
