import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from '../../../packages/vault/src/vault.js';
import {
  OfficialMcpClient,
  McpOAuthClientProvider,
  VaultOAuthStorage,
  McpServerBridge,
  startOAuthLoopbackCallback,
  authorizeMcpClientOAuthViaLoopback,
} from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-09 OAuth 2.1 loopback redirect listener with PKCE, state CSRF guard and Vault persistence', () => {
  it('automates 302 browser redirect -> loopback code capture -> PKCE token exchange -> reconnect, and reuses Vault token without browser', async () => {
    const codes = new Map<string, { challenge: string }>();
    const accessTokens = new Set<string>();

    const server = http.createServer(async (req, res) => {
      const port = (server.address() as any).port;
      const base = `http://127.0.0.1:${port}`;
      const url = new URL(req.url || '/', base);
      res.setHeader('content-type', 'application/json');

      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
        return;
      }
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        res.end(JSON.stringify({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }));
        return;
      }
      if (url.pathname === '/authorize' && req.method === 'GET') {
        // Simulated user consent in browser -> mint code and 302 redirect to loopback redirect_uri with state
        const code = `code_${crypto.randomBytes(8).toString('hex')}`;
        codes.set(code, { challenge: url.searchParams.get('code_challenge') || '' });
        const redirectUri = new URL(url.searchParams.get('redirect_uri') || '');
        redirectUri.searchParams.set('code', code);
        const st = url.searchParams.get('state');
        if (st) redirectUri.searchParams.set('state', st);
        res.statusCode = 302;
        res.setHeader('location', redirectUri.toString());
        res.end();
        return;
      }
      if (url.pathname === '/register' && req.method === 'POST') {
        res.statusCode = 201;
        res.end(JSON.stringify({ client_id: 'loop-client-1', redirect_uris: [`http://127.0.0.1:0/callback`] }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const params = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries());
        const entry = codes.get(params.code || '');
        const computed = crypto.createHash('sha256').update(String(params.code_verifier || '')).digest('base64url');
        if (!entry || computed !== entry.challenge) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        codes.delete(params.code);
        const at = `at_loop_${crypto.randomBytes(10).toString('hex')}`;
        accessTokens.add(at);
        res.end(JSON.stringify({ access_token: at, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      if (url.pathname === '/mcp') {
        const ah = String(req.headers.authorization || '');
        const tok = ah.startsWith('Bearer ') ? ah.slice(7) : '';
        if (!accessTokens.has(tok)) {
          res.statusCode = 401;
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
        const bridge = new McpServerBridge({
          capabilities: [{ capabilityId: 'ping.tool', description: 'Ping tool', inputSchema: { type: 'object' } }],
          gateway: { async invoke() { return { pong: true }; } },
        });
        await bridge.handleStreamableHttp(req, res, { ...(body !== undefined ? { body } : {}) });
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));

    const vDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-oauth-loop-vault-'));
    cleanups.push(() => fs.rmSync(vDir, { recursive: true, force: true }));
    const vault = new CredentialVault({ dir: vDir });
    const storage = new VaultOAuthStorage(vault, base);
    const provider = new McpOAuthClientProvider({ storage });
    const client = new OfficialMcpClient({ serverId: 'loopt', transport: { kind: 'streamable-http', url: `${base}/mcp`, authProvider: provider } });
    cleanups.push(() => client.close());

    let openUrlCount = 0;
    const result = await authorizeMcpClientOAuthViaLoopback(client, {
      timeoutMs: 20_000,
      openUrl: async (authUrl) => {
        openUrlCount++;
        // Simulated browser navigates to AS /authorize and follows 302 to loopback callback listener
        const page = await fetch(authUrl, { redirect: 'follow' });
        expect(page.status).toBe(200);
        expect(await page.text()).toContain('授权已完成');
      },
    });
    expect(result).toEqual({ ok: true, alreadyAuthorized: false });
    expect(openUrlCount).toBe(1);
    expect(client.isConnected).toBe(true);

    const tools = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(1);
    const out = await client.callTool(tools[0].name, {});
    expect(JSON.stringify(out.content)).toContain('pong');
    await client.close();

    // New client + fresh provider instance sharing VaultOAuthStorage: reuses persisted Bearer token WITHOUT browser redirect
    const provider2 = new McpOAuthClientProvider({ storage: new VaultOAuthStorage(new CredentialVault({ dir: vDir }), base) });
    const client2 = new OfficialMcpClient({ serverId: 'loopt2', transport: { kind: 'streamable-http', url: `${base}/mcp`, authProvider: provider2 } });
    cleanups.push(() => client2.close());
    let open2 = 0;
    const r2 = await authorizeMcpClientOAuthViaLoopback(client2, { openUrl: async () => { open2++; } });
    expect(r2).toEqual({ ok: true, alreadyAuthorized: true });
    expect(open2).toBe(0);
    expect(client2.isConnected).toBe(true);
  }, 45_000);

  it('rejects non-loopback redirect host and CSRF wrong state without closing listener; handles access_denied and closes', async () => {
    await expect(startOAuthLoopbackCallback({ redirectUrl: 'http://0.0.0.0:0/callback', onAuthorizationCode: async () => {} })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    await expect(startOAuthLoopbackCallback({ redirectUrl: 'http://localhost:0/callback', onAuthorizationCode: async () => {} })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    const codesSeen: string[] = [];
    const h = await startOAuthLoopbackCallback({
      redirectUrl: 'http://127.0.0.1:0/callback',
      validateState: (st) => st === 'expected-state-123',
      onAuthorizationCode: async (code) => { codesSeen.push(code); },
      timeoutMs: 10_000,
    });
    cleanups.push(() => h.close());

    // CSRF wrong state -> 400, listener remains open
    const bad = await fetch(`${h.redirectUrl}?code=evil_code&state=wrong-state`);
    expect(bad.status).toBe(400);
    expect(codesSeen.length).toBe(0);

    // Valid state -> exchanges and closes listener
    const good = await fetch(`${h.redirectUrl}?code=good_code&state=expected-state-123`);
    expect(good.status).toBe(200);
    expect(await h.done).toEqual({ ok: true });
    expect(codesSeen).toEqual(['good_code']);
    // Port now closed -> connection refused
    await expect(fetch(`${h.redirectUrl}?code=again&state=expected-state-123`)).rejects.toThrow();

    // error=access_denied path returns ok:false and closes
    const h2 = await startOAuthLoopbackCallback({
      validateState: () => true,
      onAuthorizationCode: async () => { throw new Error('should not be called on access_denied'); },
      timeoutMs: 10_000,
    });
    const deniedRes = await fetch(`${h2.redirectUrl}?error=access_denied&state=x`);
    expect(deniedRes.status).toBe(400);
    const deniedOutcome = await h2.done;
    expect(deniedOutcome.ok).toBe(false);
    expect(deniedOutcome.error).toContain('access_denied');
  }, 30_000);
});
