import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { BrowserTabBridgeHost } from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function post(base: string, pathname: string, body: unknown, headers: Record<string, string> = {}): Promise<{ status: number; json: any }> {
  const r = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return { status: r.status, json: await r.json().catch(() => null) };
}

describe('F-02a BrowserTabBridgeHost ADR-0013 Tier-1 authorization and loopback bridge', () => {
  it('enforces non-loopback refusal, admin token on grant and CSRF Origin rejection', async () => {
    const host = new BrowserTabBridgeHost({ allowedDomains: ['127.0.0.1'] });
    cleanups.push(() => host.close());
    await expect(host.start(0, '0.0.0.0')).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    await expect(host.start(0, '::')).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    const info = await host.start(0, '127.0.0.1');
    expect(info.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);

    // Missing admin token on grant -> 401
    const noAdmin = await post(info.url, '/tab-bridge/grant', { tabId: 7, origin: 'http://127.0.0.1:9999' });
    expect(noAdmin.status).toBe(401);

    // Valid admin token + Origin from malicious web page -> 403 CSRF rejection (even with admin token header)
    const csrf = await post(info.url, '/tab-bridge/grant', { tabId: 7, origin: 'http://127.0.0.1:9999' }, {
      'x-pig-bridge-admin': host.getAdminToken(),
      Origin: 'https://evil.example.com',
    });
    expect(csrf.status).toBe(403);

    // Domain allowlist enforced on origin
    const disallowedOrigin = await post(info.url, '/tab-bridge/grant', { tabId: 7, origin: 'https://example.com' }, { 'x-pig-bridge-admin': host.getAdminToken() });
    expect(disallowedOrigin.status).toBe(403);
  });

  it('end-to-end simulated MV3 extension roundtrip over HTTP with token/tabId/origin/TTL binding and cookie/taint protection', async () => {
    let nowMs = 1_000_000;
    const host = new BrowserTabBridgeHost({
      allowedDomains: ['127.0.0.1'],
      defaultTtlMs: 60_000,
      clock: () => nowMs,
      adminToken: 'bridge-admin-secret-token-123456',
    });
    cleanups.push(() => host.close());
    const { url } = await host.start(0, '127.0.0.1');
    const origin = 'http://127.0.0.1:45678';

    // Local PIG issues binding via admin endpoint (simulating local console/CLI)
    const g = await post(url, '/tab-bridge/grant', { tabId: 42, origin, ttlMs: 60_000 }, { 'x-pig-bridge-admin': 'bridge-admin-secret-token-123456' });
    expect(g.status).toBe(200);
    expect(g.json.localToken).toBeTruthy();
    const { bindingId, localToken } = g.json;

    // Start PIG read request (will wait for simulated MV3 extension)
    const pendingRead = host.readTabText({ bindingId, localToken, selector: '#content' });

    // Simulate MV3 extension polling for ops with correct binding credentials (origin header chrome-extension:// allowed)
    const poll = await post(url, '/tab-bridge/poll', { bindingId, localToken, tabId: 42, origin }, { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' });
    expect(poll.status).toBe(200);
    expect(poll.json.ops).toHaveLength(1);
    const op = poll.json.ops[0];
    expect(op.kind).toBe('read_text');
    expect(op.expectedOrigin).toBe(origin);

    // Post result from simulated extension
    const resPost = await post(url, '/tab-bridge/result', {
      bindingId, localToken, tabId: 42, origin, opId: op.opId,
      result: { text: 'shared tab text 冷原子', title: 'Shared Page', url: `${origin}/notes/page1` },
    }, { Origin: 'chrome-extension://abcdefghijklmnopabcdefghijklmnop' });
    expect(resPost.status).toBe(200);
    const result = await pendingRead;
    expect(result.text).toBe('shared tab text 冷原子');
    expect(result.paramsContainUntrusted).toBe(true);
    expect(result.untrusted).toBe(true);

    // Negative: wrong localToken on poll -> 401
    const badTok = await post(url, '/tab-bridge/poll', { bindingId, localToken: 'wrong-token', tabId: 42, origin });
    expect(badTok.status).toBe(401);

    // Negative: wrong origin (cross-origin navigation of same tab) -> 403
    const badOrigin = await post(url, '/tab-bridge/poll', { bindingId, localToken, tabId: 42, origin: 'http://127.0.0.1:9999' });
    expect(badOrigin.status).toBe(403);

    // Negative: wrong tabId -> 403
    const badTab = await post(url, '/tab-bridge/poll', { bindingId, localToken, tabId: 99, origin });
    expect(badTab.status).toBe(403);

    // Negative: result URL origin differs from granted origin -> op Promise rejects, result rejected 403
    const read2 = host.readTabText({ bindingId, localToken, timeoutMs: 5000 });
    const assertRead2 = expect(read2).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    const poll2 = await post(url, '/tab-bridge/poll', { bindingId, localToken, tabId: 42, origin });
    const op2 = poll2.json.ops[0];
    const escapedResult = await post(url, '/tab-bridge/result', {
      bindingId, localToken, tabId: 42, origin, opId: op2.opId,
      result: { text: 'stolen other origin', url: 'http://127.0.0.1:9999/evil' },
    });
    expect(escapedResult.status).toBe(403);
    await assertRead2;

    // Negative: extension attempts to include cookies in result -> rejected & never passed to caller
    const read3 = host.readTabText({ bindingId, localToken, timeoutMs: 5000 });
    const assertRead3 = expect(read3).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    const poll3 = await post(url, '/tab-bridge/poll', { bindingId, localToken, tabId: 42, origin });
    const op3 = poll3.json.ops[0];
    const cookieResult = await post(url, '/tab-bridge/result', {
      bindingId, localToken, tabId: 42, origin, opId: op3.opId,
      result: { text: 'x', url: `${origin}/x`, cookies: [{ name: 'sid', value: 'secret' }] },
    });
    expect(cookieResult.status).toBe(403);
    await assertRead3;

    // TTL expiry: advance clock past expiresAtMs -> readTabText & poll rejected with TTL reason
    nowMs += 61_000;
    await expect(host.readTabText({ bindingId, localToken })).rejects.toMatchObject({ code: 'PIG_PRECONDITION_FAILED' });
    const expiredPoll = await post(url, '/tab-bridge/poll', { bindingId, localToken, tabId: 42, origin });
    expect(expiredPoll.status).toBe(409);

    // Revoke path works on fresh grant, close() releases server
    const g2 = host.grantTab({ tabId: 43, origin });
    expect(host.listBindings().length).toBeGreaterThanOrEqual(1);
    expect(host.revokeBinding({ bindingId: g2.bindingId })).toBe(true);
    await host.close();
    expect(host.url).toBe('');
  });

  it('MV3 extension files are valid JSON/script syntax and never read document.cookie or all_urls', () => {
    const extDir = fileURLToPath(new URL('../extension', import.meta.url));
    const manifest = JSON.parse(fs.readFileSync(path.join(extDir, 'manifest.json'), 'utf8'));
    expect(manifest.manifest_version).toBe(3);
    expect(manifest.host_permissions).toEqual(['http://127.0.0.1/*']);
    expect(manifest.permissions).toEqual(['activeTab', 'scripting', 'tabs', 'storage']); // storage used ONLY for volatile chrome.storage.session
    expect(JSON.stringify(manifest)).not.toContain('<all_urls>');
    expect(manifest.background.service_worker).toBe('service_worker.js');

    for (const jsFile of ['service_worker.js', 'popup.js']) {
      const src = fs.readFileSync(path.join(extDir, jsFile), 'utf8');
      expect(src).not.toContain('document.cookie');
      expect(src).not.toContain('chrome.cookies');
      expect(src).not.toContain('chrome.storage.local'); // never persist localToken to on-disk storage
      const check = spawnSync(process.execPath, ['--check', path.join(extDir, jsFile)], { encoding: 'utf8' });
      expect(check.status, `${jsFile} syntax: ${check.stderr}`).toBe(0);
    }
  });
});
