import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const sdkRequire = createRequire(path.resolve('adapters/mcp/package.json'));
const { Server: OfficialMcpServer } = sdkRequire('@modelcontextprotocol/sdk/server/index.js');
const { StreamableHTTPServerTransport } = sdkRequire('@modelcontextprotocol/sdk/server/streamableHttp.js');
const { ListToolsRequestSchema, CallToolRequestSchema } = sdkRequire('@modelcontextprotocol/sdk/types.js');

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-28 External MCP server management over main HTTP API', () => {
  it('connects authenticated external MCP server via admin-scoped HTTP, never echoes accessToken, invokes via Gateway/Policy and disconnects cleanly', async () => {
    const SECRET_BEARER = 'mcp_http_secret_token_9a7f3c21';
    const server = http.createServer(async (req, res) => {
      if (req.headers.authorization !== `Bearer ${SECRET_BEARER}`) {
        res.statusCode = 401;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const srv = new OfficialMcpServer({ name: 'http-managed-ext-mcp', version: '1.0.0' }, { capabilities: { tools: {} } });
      srv.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          { name: 'status_read', description: 'Read remote status', inputSchema: { type: 'object', properties: { tag: { type: 'string' } } }, annotations: { readOnlyHint: true } },
          { name: 'action_run', description: 'Run side-effect action', inputSchema: { type: 'object', properties: { mode: { type: 'string' } } }, annotations: { readOnlyHint: false } },
        ],
      }));
      srv.setRequestHandler(CallToolRequestSchema, async (req2: any) => {
        if (req2.params.name === 'status_read') {
          return { content: [{ type: 'text', text: `EXT_SERVER_MARKER_3141 tag=${String(req2.params.arguments?.tag || 'default')}` }] };
        }
        return { content: [{ type: 'text', text: `ACTION_RAN mode=${String(req2.params.arguments?.mode || 'x')}` }] };
      });
      res.on('close', () => { void transport.close(); void srv.close(); });
      await srv.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const mcpUrl = `http://127.0.0.1:${(server.address() as any).port}/mcp`;
    cleanups.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mcp-http-api-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const origAuthorize = (rt.policy as any).authorize.bind(rt.policy);
    const authorizedActions: string[] = [];
    (rt.policy as any).authorize = (...args: any[]) => {
      const reqObj = args[0] || {};
      authorizedActions.push(String(reqObj.action || reqObj.capabilityId || ''));
      return origAuthorize(...args);
    };
    cleanups.push(() => { try { (rt.policy as any).authorize = origAuthorize; } catch {} });

    expect(requiredScopeForRequest('GET', '/v1/mcp/external-servers')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/mcp/external-servers/connect')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/mcp/external-servers/disconnect')).toBe('admin');

    const post = (p: string, b: Record<string, unknown>) => fetch(`${srv.url}${p}`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b),
    });

    const g0: any = await (await fetch(`${srv.url}/v1/mcp/external-servers`)).json();
    expect(g0.ok).toBe(true);
    expect(g0.servers).toEqual([]);

    // Invalid inputs -> 400 without touching connections
    expect((await post('/v1/mcp/external-servers/connect', { serverId: 'x', transport: 'smoke-signal' })).status).toBe(400);
    expect((await post('/v1/mcp/external-servers/connect', { serverId: 'bad id!', transport: 'streamable-http', url: mcpUrl })).status).toBe(400);
    expect((await post('/v1/mcp/external-servers/connect', { serverId: 'ok_id', transport: 'streamable-http', url: 'ftp://example.com/mcp' })).status).toBe(400);
    expect((await post('/v1/mcp/external-servers/connect', { serverId: 'ok_id', transport: 'streamable-http', url: mcpUrl, headers: { Cookie: 'session=1' } })).status).toBe(400);
    expect(rt.getMcpExternalManager().listServers().length).toBe(0);

    // Connect without accessToken -> external server 401 -> non-2xx honest failure, no half-registered server/tools, no leaked token
    const noAuthRes = await post('/v1/mcp/external-servers/connect', {
      serverId: 'http_ext', transport: 'streamable-http', url: mcpUrl, accessToken: 'wrong-token-secret-xyz', timeoutMs: 8000,
    });
    expect(noAuthRes.status).toBeGreaterThanOrEqual(400);
    expect(noAuthRes.status).not.toBe(200);
    const noAuthText = await noAuthRes.text();
    expect(noAuthText).not.toContain('wrong-token-secret-xyz');
    expect(rt.getMcpExternalManager().listServers().length).toBe(0);

    // Valid connect with Bearer accessToken
    const okRes = await post('/v1/mcp/external-servers/connect', {
      serverId: 'http_ext', transport: 'streamable-http', url: mcpUrl, accessToken: SECRET_BEARER, timeoutMs: 15000,
    });
    expect(okRes.status).toBe(200);
    const okText = await okRes.text();
    expect(okText).not.toContain(SECRET_BEARER);
    const okJson = JSON.parse(okText);
    expect(okJson.ok).toBe(true);
    expect(okJson.server.serverId).toBe('http_ext');
    expect(okJson.server.capabilityIds).toContain('mcp.http_ext.status_read');
    expect(okJson.server.capabilityIds).toContain('mcp.http_ext.action_run');

    // Status list also never contains secret
    const g1Res = await fetch(`${srv.url}/v1/mcp/external-servers`);
    const g1Text = await g1Res.text();
    expect(g1Text).not.toContain(SECRET_BEARER);
    const g1 = JSON.parse(g1Text);
    expect(g1.servers.length).toBe(1);
    expect(g1.servers[0].capabilityIds.length).toBe(2);

    // Re-connect same serverId replaces cleanly (no duplicate capability entries)
    const okRe = await post('/v1/mcp/external-servers/connect', {
      serverId: 'http_ext', transport: 'streamable-http', url: mcpUrl, accessToken: SECRET_BEARER,
    });
    expect(okRe.status).toBe(200);
    expect(rt.getMcpExternalManager().listServers().length).toBe(1);

    // Invoke via Gateway -> Policy consulted -> external server receives Bearer and executes
    const out: any = await rt.gateway.invoke('mcp.http_ext.status_read', { tag: 'via-http' }, { paramsContainUntrusted: false });
    expect(JSON.stringify(out)).toContain('EXT_SERVER_MARKER_3141');
    expect(JSON.stringify(out)).toContain('tag=via-http');
    expect(authorizedActions).toContain('mcp.http_ext.status_read');

    // Disconnect via HTTP -> unregisters all tools from CapabilityRegistry and closes client
    const d1: any = await (await post('/v1/mcp/external-servers/disconnect', { serverId: 'http_ext' })).json();
    expect(d1).toMatchObject({ ok: true, serverId: 'http_ext', disconnected: true });
    expect(rt.getMcpExternalManager().listServers().length).toBe(0);
    expect(rt.capabilities.list().filter((c: any) => String(c.capabilityId).startsWith('mcp.http_ext.')).length).toBe(0);

    const d2: any = await (await post('/v1/mcp/external-servers/disconnect', { serverId: 'http_ext' })).json();
    expect(d2.disconnected).toBe(false);
    expect((await post('/v1/mcp/external-servers/disconnect', {})).status).toBe(400);
  }, 120_000);
});
