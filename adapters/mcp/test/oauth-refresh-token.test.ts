import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from '../../../packages/vault/src/vault.js';
import { OfficialMcpClient, McpOAuthClientProvider, VaultOAuthStorage, McpServerBridge } from '../src/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-18 OAuth 2.1 refresh_token automatic rotation and Vault persistence', () => {
  it('on 401 after token expiry, official SDK refresh_token flow obtains new access token, saves to Vault and retries call transparently', async () => {
    let validAccess = new Set<string>(['at_initial_1']);
    let currentRefresh = 'rt_initial_1';
    let refreshGrantCount = 0;
    const refreshRequests: Array<Record<string, string>> = [];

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
          issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, registration_endpoint: `${base}/register`,
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const params = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries());
        if (params.grant_type === 'refresh_token') {
          refreshGrantCount++;
          refreshRequests.push(params);
          if (params.refresh_token !== currentRefresh) {
            res.statusCode = 400;
            res.end(JSON.stringify({ error: 'invalid_grant' }));
            return;
          }
          // Rotate: new access token + new refresh token; invalidate old access token
          validAccess = new Set<string>(['at_refreshed_2']);
          currentRefresh = 'rt_rotated_2';
          res.end(JSON.stringify({ access_token: 'at_refreshed_2', refresh_token: 'rt_rotated_2', token_type: 'Bearer', expires_in: 3600 }));
          return;
        }
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'unsupported_grant_type' }));
        return;
      }
      if (url.pathname === '/mcp') {
        const ah = String(req.headers.authorization || '');
        const tok = ah.startsWith('Bearer ') ? ah.slice(7) : '';
        if (!validAccess.has(tok)) {
          res.statusCode = 401;
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
          res.end(JSON.stringify({ error: 'expired_token' }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
        const bridge = new McpServerBridge({
          capabilities: [{ capabilityId: 'status.check', description: 'Status' }],
          gateway: { async invoke() { return { ok: true, viaToken: tok }; } },
        });
        await bridge.handleStreamableHttp(req, res, { ...(body !== undefined ? { body } : {}) });
        return;
      }
      res.statusCode = 404; res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));

    const vDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-oauth-refresh-'));
    cleanups.push(() => fs.rmSync(vDir, { recursive: true, force: true }));
    const storage = new VaultOAuthStorage(new CredentialVault({ dir: vDir }), base);
    await storage.saveTokens({ access_token: 'at_initial_1', refresh_token: 'rt_initial_1', token_type: 'Bearer', expires_in: 3600, issuer: base } as any);
    await storage.saveClientInformation({ client_id: 'refresh-client-1', redirect_uris: ['http://127.0.0.1:9999/cb'], issuer: base } as any);

    const provider = new McpOAuthClientProvider({ storage });
    const client = new OfficialMcpClient({ serverId: 'ref1', transport: { kind: 'streamable-http', url: `${base}/mcp`, authProvider: provider } });
    cleanups.push(() => client.close());

    await client.start();
    const tools = await client.listTools();
    expect(tools.length).toBeGreaterThanOrEqual(1);

    // Expire current access token on server -> next call gets 401 -> SDK refresh_token grant -> retry succeeds
    validAccess.clear();
    const afterRefresh = await client.callTool(tools[0].name, {});
    expect(JSON.stringify(afterRefresh.content)).toContain('at_refreshed_2');
    expect(refreshGrantCount).toBe(1);
    expect(refreshRequests[0].refresh_token).toBe('rt_initial_1');

    // Vault encrypted storage now holds rotated tokens (verify via fresh CredentialVault + fresh VaultOAuthStorage reading disk)
    const storage2 = new VaultOAuthStorage(new CredentialVault({ dir: vDir }), base);
    const persisted = await storage2.loadTokens();
    expect(persisted?.access_token).toBe('at_refreshed_2');
    expect(persisted?.refresh_token).toBe('rt_rotated_2');

    await client.close();

    // Fresh provider + client using Vault persisted tokens starts with new token without further refresh
    const provider2 = new McpOAuthClientProvider({ storage: storage2 });
    const client2 = new OfficialMcpClient({ serverId: 'ref2', transport: { kind: 'streamable-http', url: `${base}/mcp`, authProvider: provider2 } });
    cleanups.push(() => client2.close());
    await client2.start();
    const t2 = await client2.listTools();
    const out2 = await client2.callTool(t2[0].name, {});
    expect(JSON.stringify(out2.content)).toContain('at_refreshed_2');
    expect(refreshGrantCount).toBe(1); // no extra refresh needed
  }, 60_000);
});
