import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

const RAW_SECRET = 'tok_runtime_account_secret_9876543210xyz';
const OBJ_SECRET = 'tok_nested_object_secret_abcdefgh567890';

function scanDirForBytes(root: string, needle: Buffer): string[] {
  const hits: string[] = [];
  const walk = (d: string) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) {
        const b = fs.readFileSync(p);
        if (b.includes(needle)) hits.push(p);
      }
    }
  };
  walk(root);
  return hits;
}

describe('F-56 AccountBindingRegistry wired into NodeRuntime + scoped HTTP management API (ADR-0012)', () => {
  it('enforces scopes, real HTTP CRUD lifecycle and error statuses, cross-restart SQLite persistence and zero plaintext secret on disk', async () => {
    expect(requiredScopeForRequest('GET', '/v1/account-bindings')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/account-bindings')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/account-bindings/update')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/account-bindings/delete')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/account-bindings/check-target')).toBe('cores:read');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ab-http-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir, nodeId: 'node-ab-http-1' });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const { credentialRef } = rt.vault.putSecret(RAW_SECRET, { label: 'http binding token' });
    const postJson = async (p: string, body: unknown) => {
      const res = await fetch(`${srv.url}${p}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      return { status: res.status, text: await res.text() };
    };
    const getJson = async (p: string) => {
      const res = await fetch(`${srv.url}${p}`);
      return { status: res.status, text: await res.text() };
    };

    // Plaintext secret fields rejected by HTTP API (never silently stripped)
    for (const secretField of [{ token: 'x' }, { password: 'x' }, { apiKey: 'x' }, { cookie: 'x' }]) {
      const r = await postJson('/v1/account-bindings', { accountId: 'acc_bad', connectorId: 'official.email', accountLabel: 'x', credentialRef, allowedHosts: ['api.example.com'], ...secretField });
      expect(r.status).toBe(400);
      expect(r.text).toContain('PIG_INVALID_ARGUMENT');
    }

    // Valid create normalizes hosts, defaults scheme/headers, never echoes secret
    const cRes = await postJson('/v1/account-bindings', {
      accountId: 'acc_main', connectorId: 'official.email', accountLabel: 'Main Mail', credentialRef, allowedHosts: ['API.Example.com'],
    });
    expect(cRes.status).toBe(200);
    expect(cRes.text).not.toContain(RAW_SECRET);
    const created = JSON.parse(cRes.text).binding;
    expect(created).toMatchObject({ accountId: 'acc_main', allowedHosts: ['api.example.com'], authScheme: 'bearer', authHeaderName: 'Authorization', credentialRef });

    // Duplicate -> 409, unknown credentialRef shape -> 400
    expect((await postJson('/v1/account-bindings', { accountId: 'acc_main', connectorId: 'official.email', accountLabel: 'dup', credentialRef, allowedHosts: ['api.example.com'] })).status).toBe(409);
    expect((await postJson('/v1/account-bindings', { accountId: 'acc_badref', connectorId: 'official.email', accountLabel: 'x', credentialRef: 'bad ref!', allowedHosts: ['api.example.com'] })).status).toBe(400);

    // GET single/list/missing
    expect((await getJson('/v1/account-bindings?accountId=acc_main')).status).toBe(200);
    expect((await getJson('/v1/account-bindings?accountId=missing_one')).status).toBe(404);
    const listRes = JSON.parse((await getJson('/v1/account-bindings?connectorId=official.email')).text);
    expect(listRes.bindings).toHaveLength(1);

    // Update: mutable fields OK, immutable credentialRef 400, secret patch 400, missing 404
    const uOk = await postJson('/v1/account-bindings/update', { accountId: 'acc_main', patch: { accountLabel: 'Renamed', allowedHosts: ['api.example.com', 'mail.example.com'] } });
    expect(uOk.status).toBe(200);
    expect(JSON.parse(uOk.text).binding).toMatchObject({ accountLabel: 'Renamed', allowedHosts: ['api.example.com', 'mail.example.com'] });
    expect((await postJson('/v1/account-bindings/update', { accountId: 'acc_main', patch: { credentialRef: 'otherref' } })).status).toBe(400);
    expect((await postJson('/v1/account-bindings/update', { accountId: 'acc_main', patch: { password: 'leak' } })).status).toBe(400);
    expect((await postJson('/v1/account-bindings/update', { accountId: 'acc_nope', patch: { accountLabel: 'x' } })).status).toBe(404);

    // check-target pure URL allowlist validation (no secret decrypt, no network call)
    const okT = JSON.parse((await postJson('/v1/account-bindings/check-target', { accountId: 'acc_main', targetUrl: 'https://api.example.com/v1/send' })).text);
    expect(okT).toMatchObject({ ok: true, allowed: true, host: 'api.example.com' });
    const httpT = JSON.parse((await postJson('/v1/account-bindings/check-target', { accountId: 'acc_main', targetUrl: 'http://api.example.com/v1/send' })).text);
    expect(httpT).toMatchObject({ allowed: false, reason: 'https_required_for_account_secret' });
    const evilT = JSON.parse((await postJson('/v1/account-bindings/check-target', { accountId: 'acc_main', targetUrl: 'https://evil.example.com/x' })).text);
    expect(evilT).toMatchObject({ allowed: false, reason: 'target_host_not_in_account_allowed_hosts' });
    const embT = JSON.parse((await postJson('/v1/account-bindings/check-target', { accountId: 'acc_main', targetUrl: 'https://u:p@api.example.com/x' })).text);
    expect(embT).toMatchObject({ allowed: false, reason: 'embedded_url_credentials_forbidden' });
    expect((await postJson('/v1/account-bindings/check-target', { accountId: 'acc_nope', targetUrl: 'https://api.example.com' })).status).toBe(404);

    // Fresh runtime instance on same dataDir reads persisted account_bindings from runtime SQLite
    const rt2 = new NodeRuntime({ dataDir: dir, nodeId: 'node-ab-http-2' });
    cleanups.push(async () => { try { await rt2.stop(); } catch { /* ignore */ } });
    const persisted = rt2.getAccountBindingRegistry().get('acc_main');
    expect(persisted).toMatchObject({ accountLabel: 'Renamed', credentialRef });
    await rt2.stop();

    // Delete removes metadata only; Vault secret still present
    expect((await postJson('/v1/account-bindings/delete', { accountId: 'acc_main' })).status).toBe(200);
    expect((await getJson('/v1/account-bindings?accountId=acc_main')).status).toBe(404);

    await rt.stop();
    // Scan ALL files in dataDir (SQLite DB/WAL, Vault envelopes, manifests) for plaintext token bytes
    expect(scanDirForBytes(dir, Buffer.from(RAW_SECRET, 'utf8'))).toEqual([]);
  }, 90_000);

  it('executeWithAuthForTarget on runtime registry injects real Vault secret inside proxy only for allowlisted targets and redacts return/error echoes; binding delete keeps secret', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-ab-exec-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir, nodeId: 'node-ab-exec' });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const { credentialRef } = rt.vault.putSecret({ api_token: OBJ_SECRET }, { label: 'nested token' });
    const created = await fetch(`${srv.url}/v1/account-bindings`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accountId: 'acc_loop', connectorId: 'official.demo', accountLabel: 'Loopback bound', credentialRef,
        allowedHosts: ['127.0.0.1'], allowLoopbackHttp: true, secretValueField: 'api_token',
      }),
    });
    expect(created.status).toBe(200);

    const serverAuths: string[] = [];
    const localServer = http.createServer((req, res) => {
      serverAuths.push(String(req.headers.authorization || ''));
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"ok":true}');
    });
    await new Promise<void>((resolve) => localServer.listen(0, '127.0.0.1', () => resolve()));
    cleanups.push(() => new Promise<void>((resolve) => localServer.close(() => resolve())));
    const addr = localServer.address() as { port: number };
    const targetUrl = `http://127.0.0.1:${addr.port}/v1/action`;

    const reg = rt.getAccountBindingRegistry();
    let sawCorrectBearer = false;
    const out = await reg.executeWithAuthForTarget('acc_loop', targetUrl, async (req) => {
      sawCorrectBearer = req.headers.Authorization === `Bearer ${OBJ_SECRET}` && req.headers['x-extra'] === undefined;
      const r = await fetch(req.url, { headers: { ...req.headers, 'x-extra': '1' } });
      return { upstreamStatus: r.status };
    });
    expect(sawCorrectBearer).toBe(true);
    expect(out).toEqual({ upstreamStatus: 200 });
    expect(serverAuths).toEqual([`Bearer ${OBJ_SECRET}`]);
    expect(JSON.stringify(out)).not.toContain(OBJ_SECRET);

    // Return value echo is redacted by Vault proxy
    const echoOut = await reg.executeWithAuthForTarget('acc_loop', targetUrl, async (req) => ({ echoed: req.headers.Authorization }));
    expect(JSON.stringify(echoOut)).not.toContain(OBJ_SECRET);

    // Error message containing secret is redacted and wrapped in PigException
    let caught: any;
    try {
      await reg.executeWithAuthForTarget('acc_loop', targetUrl, async (req) => { throw new Error('rejected header ' + req.headers.Authorization); });
    } catch (e) { caught = e; }
    expect(caught).toBeDefined();
    expect(caught.code).toBe('PIG_UPSTREAM_ERROR');
    expect(String(caught.message)).not.toContain(OBJ_SECRET);
    expect(String(caught.message)).toContain('rejected header');

    // Non-allowlisted target or protected header override rejected BEFORE callback/secret use
    let calls = 0;
    await expect(reg.executeWithAuthForTarget('acc_loop', 'https://evil.example.com/x', async () => { calls++; return 1; })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    await expect(reg.executeWithAuthForTarget('acc_loop', targetUrl, async () => { calls++; return 1; }, { extraHeaders: { Authorization: 'override' } })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(calls).toBe(0);

    // Delete binding via HTTP; Vault secret survives (new binding reusing same credentialRef still executes)
    const del = await fetch(`${srv.url}/v1/account-bindings/delete`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ accountId: 'acc_loop' }),
    });
    expect(del.status).toBe(200);
    expect((await del.json() as any).deleted).toBe(true);
    await expect(reg.executeWithAuthForTarget('acc_loop', targetUrl, async () => 1)).rejects.toMatchObject({ code: 'PIG_NOT_FOUND' });

    const c2 = await fetch(`${srv.url}/v1/account-bindings`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        accountId: 'acc_loop2', connectorId: 'official.demo', accountLabel: 'Rebound', credentialRef,
        allowedHosts: ['127.0.0.1'], allowLoopbackHttp: true, secretValueField: 'api_token',
      }),
    });
    expect(c2.status).toBe(200);
    let okAgain = false;
    await reg.executeWithAuthForTarget('acc_loop2', targetUrl, async (req) => { okAgain = req.headers.Authorization === `Bearer ${OBJ_SECRET}`; return null; });
    expect(okAgain).toBe(true);
  }, 90_000);
});
