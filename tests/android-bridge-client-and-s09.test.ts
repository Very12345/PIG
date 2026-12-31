import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fetchAndroidBridgeNotifications } from '../packages/runtime/src/android-notification-bridge-client.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

const VALID_TOKEN = 'loopback_notif_bearer_token_64ab39';

async function startTestLoopbackBridgeServer() {
  let mode: 'normal' | 'malformed' | 'slow' = 'normal';
  const seenAuth: string[] = [];
  const server = http.createServer(async (req, res) => {
    seenAuth.push(String(req.headers.authorization || ''));
    if (req.headers.authorization !== `Bearer ${VALID_TOKEN}`) {
      res.statusCode = 401; res.setHeader('content-type', 'application/json'); res.end('{"ok":false,"error":"unauthorized"}');
      return;
    }
    if (mode === 'slow') {
      await new Promise((r) => setTimeout(r, 1500));
    }
    if (mode === 'malformed') {
      res.statusCode = 200; res.setHeader('content-type', 'application/json'); res.end('{"ok":false,"items":"not-array"}');
      return;
    }
    const u = new URL(req.url || '/', 'http://127.0.0.1');
    const pkgFilter = u.searchParams.get('package');
    let items = [
      { package: 'com.tencent.mm', title: '导师-张老师', text: '实验组会推迟到周四 10:00（桥拉取）', postTimeMs: 1000, keyHash: 'kh_a' },
      { package: 'com.tencent.mm', title: '导师-张老师', text: '实验组会推迟到周四 10:30（更新版）', postTimeMs: 1500, keyHash: 'kh_a' },
      { package: 'com.tencent.mm', title: '量子光学课题组群', text: '光学平台周五下午可用', postTimeMs: 2000, keyHash: 'kh_b' },
      { package: 'com.other.app', title: '营销号', text: '广告不应进入摘要', postTimeMs: 2500, keyHash: 'kh_c' },
      { package: 'invalid pkg name', title: 'bad', text: 'should skip', postTimeMs: 2600, keyHash: 'kh_bad' },
    ];
    if (pkgFilter) items = items.filter((it) => it.package === pkgFilter);
    res.statusCode = 200;
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, items }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}`;
  cleanups.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));
  return { url, seenAuth, setMode: (m: typeof mode) => { mode = m; } };
}

describe('F-32 Android loopback notification bridge TS client and F-33 S09 androidNotificationBridge integration', () => {
  it('enforces strict 127.0.0.1 loopback URL, non-empty package filter, Bearer auth, timeout/shape honesty, dedup and zero token echo', async () => {
    const bridge = await startTestLoopbackBridgeServer();

    for (const badUrl of [
      'http://localhost:17897',
      'http://192.168.1.20:17897',
      'http://0.0.0.0:17897',
      'https://127.0.0.1:17897',
      'http://user:pass@127.0.0.1:17897',
      'not a url',
    ]) {
      await expect(fetchAndroidBridgeNotifications({ bridgeUrl: badUrl, bearerToken: VALID_TOKEN })).rejects.toBeTruthy();
    }
    await expect(fetchAndroidBridgeNotifications({ bridgeUrl: bridge.url, bearerToken: 'short' })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    await expect(fetchAndroidBridgeNotifications({ bridgeUrl: bridge.url, bearerToken: VALID_TOKEN, packageNames: [] })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    await expect(fetchAndroidBridgeNotifications({ bridgeUrl: bridge.url, bearerToken: VALID_TOKEN, packageNames: ['com.tencent.mm'], packageFilter: 'com.other.app' })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });

    // Wrong token -> explicit PIG_UNAUTHENTICATED (never fake empty list!), token never in error message
    let err401: any;
    try {
      await fetchAndroidBridgeNotifications({ bridgeUrl: bridge.url, bearerToken: 'wrong_bearer_token_999999' });
    } catch (e) { err401 = e; }
    expect(err401?.code).toBe('PIG_UNAUTHENTICATED');
    expect(String(err401?.message || '')).not.toContain('wrong_bearer_token_999999');

    // Successful pull with client allowlist filter + dedup by keyHash (latest wins)
    const out = await fetchAndroidBridgeNotifications({
      bridgeUrl: bridge.url,
      bearerToken: VALID_TOKEN,
      packageNames: ['com.tencent.mm'],
    });
    expect(out.sourceMode).toBe('android_bridge_loopback_pull');
    expect(out.transportVerified).toBe(true);
    expect(out.physicalDeviceSourceVerified).toBe(false);
    expect(out.notifications.length).toBe(2); // kh_a deduped (2->1), kh_b (1), other app filtered, malformed skipped
    expect(out.notifications[0].text).toContain('更新版'); // latest of duplicate kh_a won
    expect(out.notifications.map((n) => n.app)).toEqual(['com.tencent.mm', 'com.tencent.mm']);
    expect(out.notifications[0]).toHaveProperty('conversationId');
    expect(out.notifications[0]).toHaveProperty('key');
    expect(out.notifications[0]).toHaveProperty('timestamp');
    expect(out.stats.filteredOutApps).toBe(1);
    expect(out.stats.skippedMalformed).toBe(1);
    expect(out.stats.dedupedCount).toBe(1);
    expect(JSON.stringify(out)).not.toContain(VALID_TOKEN);
    expect(bridge.seenAuth.every((h) => h.startsWith('Bearer '))).toBe(true);

    // Single package query filter passed to server
    const single = await fetchAndroidBridgeNotifications({
      bridgeUrl: bridge.url, bearerToken: VALID_TOKEN, packageFilter: 'com.other.app',
    });
    expect(single.notifications.every((n) => n.app === 'com.other.app')).toBe(true);

    // Malformed shape -> PIG_UPSTREAM_ERROR (never treated as zero notifications)
    bridge.setMode('malformed');
    await expect(fetchAndroidBridgeNotifications({ bridgeUrl: bridge.url, bearerToken: VALID_TOKEN })).rejects.toMatchObject({ code: 'PIG_UPSTREAM_ERROR' });

    // Slow server -> PIG_TIMEOUT on AbortController deadline
    bridge.setMode('slow');
    await expect(fetchAndroidBridgeNotifications({ bridgeUrl: bridge.url, bearerToken: VALID_TOKEN, timeoutMs: 250 })).rejects.toMatchObject({ code: 'PIG_TIMEOUT' });
  }, 60_000);

  it('S09 via main HTTP pulls real loopback JSON into summary without demo fixture or token leak and keeps non-full labels', async () => {
    const bridge = await startTestLoopbackBridgeServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-s09-android-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => {
      await rt.stop();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const postS09 = async (bearerToken: string) => {
      const res = await fetch(`${srv.url}/v1/scenarios/bridge`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          scenarioId: 9,
          input: {
            androidNotificationBridge: {
              bridgeUrl: bridge.url,
              bearerToken,
              packageNames: ['com.tencent.mm'],
            },
            allowedApps: ['com.tencent.mm'],
          },
          autoEnsurePlugins: false,
        }),
      });
      return { status: res.status, text: await res.text() };
    };

    // Success path: HTTP loopback bridge items used (not built-in demo), honest non-full label
    const okRun = await postS09(VALID_TOKEN);
    expect(okRun.status).toBe(200);
    const okJson = JSON.parse(okRun.text);
    expect(okJson.status).toBe('succeeded');
    expect(okJson.bridgeMode).not.toBe('autonomous_full');
    expect(okJson.matrixAcceptance?.matrixReady).toBe(false);
    expect(okJson.mockUsed).toContain('loopback-bridge-pull-device-origin-unverified');
    // Bridge content reached summary (specific bridge text present; built-in fixture text absent)
    expect(okRun.text).toContain('光学平台周五下午可用');
    expect(okRun.text).not.toContain('明天组会提前到 9:30');
    expect(okRun.text).not.toContain(VALID_TOKEN);
    const archived = rt.data.readObject(okJson.resultObjectRef!).data.toString('utf8');
    expect(archived).toContain('光学平台周五下午可用');
    expect(archived).not.toContain(VALID_TOKEN);
    expect(archived).not.toContain('明天组会提前到 9:30');
  }, 90_000);
  // Failure path: wrong token -> 401 on bridge -> S09 fails step honestly, NEVER falls back to built-in fake notifications or leaks token
  it('S09 fails honestly without demo-fixture fallback when Android bridge rejects token', async () => {
    const bridge = await startTestLoopbackBridgeServer();
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-s09-fail-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => {
      await rt.stop();
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const wrongToken = 'wrong_loopback_token_1234567890';
    const res = await fetch(`${srv.url}/v1/scenarios/bridge`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        scenarioId: 9,
        input: { androidNotificationBridge: { bridgeUrl: bridge.url, bearerToken: wrongToken, packageNames: ['com.tencent.mm'] } },
        autoEnsurePlugins: false,
      }),
    });
    expect(res.status).toBe(200);
    const j: any = await res.json();
    expect(j.status).not.toBe('succeeded');
    expect(JSON.stringify(j.mockUsed)).not.toContain('loopback-bridge-pull-device-origin-unverified');
    const text = JSON.stringify(j);
    expect(text).not.toContain('明天组会提前到');
    expect(text).not.toContain(wrongToken);
    const step0 = (j.steps || [])[0];
    expect(step0?.status).toBe('failed');
  }, 90_000);
});
