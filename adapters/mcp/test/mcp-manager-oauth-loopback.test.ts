import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { NodeRuntime } from '../../../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-11 McpExternalServerManager integrates OAuth 2.1 loopback flow and Vault-backed token reuse', () => {
  it('first connect runs loopback OAuth browser flow and registers into Gateway; reconnect reuses Vault token without browser', async () => {
    const codes = new Map<string, string>();
    const tokens = new Set<string>();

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
          response_types_supported: ['code'], grant_types_supported: ['authorization_code'], code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'],
        }));
        return;
      }
      if (url.pathname === '/authorize') {
        const code = 'c_' + crypto.randomBytes(8).toString('hex');
        codes.set(code, url.searchParams.get('code_challenge') || '');
        const ru = new URL(url.searchParams.get('redirect_uri') || '');
        ru.searchParams.set('code', code);
        const st = url.searchParams.get('state');
        if (st) ru.searchParams.set('state', st);
        res.statusCode = 302;
        res.setHeader('location', ru.toString());
        res.end();
        return;
      }
      if (url.pathname === '/register') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const reqBody = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
        res.statusCode = 201;
        res.end(JSON.stringify({ ...reqBody, client_id: 'mgr-client-1' }));
        return;
      }
      if (url.pathname === '/token') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const params = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries());
        const ch = codes.get(params.code || '');
        const calc = crypto.createHash('sha256').update(params.code_verifier || '').digest('base64url');
        if (!ch || ch !== calc) {
          res.statusCode = 400; res.end(JSON.stringify({ error: 'invalid_grant' })); return;
        }
        codes.delete(params.code);
        const at = 'at_' + crypto.randomBytes(10).toString('hex');
        tokens.add(at);
        res.end(JSON.stringify({ access_token: at, token_type: 'Bearer', expires_in: 3600 }));
        return;
      }
      if (url.pathname === '/mcp') {
        const ah = String(req.headers.authorization || '');
        const tok = ah.startsWith('Bearer ') ? ah.slice(7) : '';
        if (!tokens.has(tok)) {
          res.statusCode = 401;
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        const srv = new Server({ name: 'oauth-mcp-protected', version: '1.0.0' }, { capabilities: { tools: {} } });
        srv.setRequestHandler(ListToolsRequestSchema, async () => ({
          tools: [{ name: 'secret_status', inputSchema: { type: 'object', properties: {} }, annotations: { readOnlyHint: true } }],
        }));
        srv.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'authenticated-secret-status-ok' }] }));
        res.on('close', () => { void transport.close(); void srv.close(); });
        await srv.connect(transport);
        await transport.handleRequest(req, res, body);
        return;
      }
      res.statusCode = 404; res.end('{}');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const mcpUrl = `http://127.0.0.1:${(server.address() as any).port}/mcp`;
    cleanups.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mgr-oauth-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    let openCount = 0;
    const info1 = await rt.connectExternalMcpServer({
      serverId: 'oauthmgr',
      transport: 'streamable-http',
      url: mcpUrl,
      oauth: {
        loopbackTimeoutMs: 20_000,
        openUrl: async (u: string) => { openCount++; const r = await fetch(u); expect(r.status).toBe(200); },
      },
    });
    expect(info1.capabilityIds).toEqual(['mcp.oauthmgr.secret_status']);
    expect(openCount).toBe(1);
    const out1: any = await rt.gateway.invoke('mcp.oauthmgr.secret_status', {});
    expect(JSON.stringify(out1)).toContain('authenticated-secret-status-ok');

    // Disconnect and reconnect: fresh OAuth provider reads token from runtime Vault (VaultOAuthStorage) -> no browser needed
    await rt.disconnectExternalMcpServer('oauthmgr');
    const info2 = await rt.connectExternalMcpServer({
      serverId: 'oauthmgr',
      transport: 'streamable-http',
      url: mcpUrl,
      oauth: {
        loopbackTimeoutMs: 20_000,
        openUrl: async () => { openCount++; },
      },
    });
    expect(info2.capabilityIds).toEqual(['mcp.oauthmgr.secret_status']);
    expect(openCount).toBe(1); // browser NOT opened second time
    const out2: any = await rt.gateway.invoke('mcp.oauthmgr.secret_status', {});
    expect(JSON.stringify(out2)).toContain('authenticated-secret-status-ok');
  }, 90_000);
});
