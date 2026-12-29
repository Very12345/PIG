import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { PigException } from '@pig/contract';
import {
  McpServerBridge,
  OfficialMcpClient,
  McpOAuthClientProvider,
  encodeCapabilityIdToToolName,
} from '../src/index.js';
import { NodeRuntime } from '../../../packages/runtime/src/node-runtime.js';

async function readBody(req: http.IncomingMessage): Promise<any> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c));
  const s = Buffer.concat(chunks).toString('utf8');
  return s ? JSON.parse(s) : undefined;
}

async function listen(server: http.Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address();
  return `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`;
}

function closeServer(server: http.Server): Promise<void> {
  return new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(() => resolve());
  });
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('T-06 official @modelcontextprotocol/sdk interop: PIG MCP server <-> standalone official Client', () => {
  it('official Client performs Streamable HTTP initialize, tools/list, tools/call (SSE stream) and Policy denial via gateway', async () => {
    const gatewayCalls: Array<{ id: string; input: any; opts: any }> = [];
    const bridge = new McpServerBridge({
      serverInfo: { name: 'pig-official-interop', version: '1.0.0' },
      capabilities: [
        { capabilityId: 'math.add', description: 'Add numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } } },
        { capabilityId: 'secure.delete', description: 'Forbidden by policy', inputSchema: { type: 'object', properties: {} } },
      ],
      gateway: {
        async invoke(id, input, opts) {
          gatewayCalls.push({ id, input, opts });
          if (id === 'secure.delete') throw new PigException('PIG_FORBIDDEN', 'permission denied by policy', { retryable: false });
          if (id === 'math.add') return { sum: Number(input.a) + Number(input.b) };
          throw new PigException('PIG_NOT_FOUND', 'no cap', { retryable: false });
        },
      },
    });

    const server = http.createServer(async (req, res) => {
      try {
        if (req.url?.startsWith('/mcp')) {
          const body = req.method === 'POST' ? await readBody(req) : undefined;
          await bridge.handleStreamableHttp(req, res, { ...(body !== undefined ? { body } : {}), caller: { kind: 'user', id: 'u-interop' } });
          return;
        }
        res.statusCode = 404; res.end();
      } catch (err) {
        if (!res.writableEnded) { res.statusCode = 500; res.end(String(err)); }
      }
    });
    cleanups.push(() => closeServer(server));
    const base = await listen(server);

    const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`));
    const officialClient = new Client({ name: 'standalone-official-client', version: '2.0.0' }, { capabilities: {} });
    cleanups.push(async () => { await officialClient.close(); });

    await officialClient.connect(transport);
    expect(officialClient.getServerVersion()?.name).toBe('pig-official-interop');

    const list = await officialClient.listTools();
    const addTool = list.tools.find((t) => t.description === 'Add numbers');
    expect(addTool).toBeTruthy();
    expect(addTool!.name).toBe(encodeCapabilityIdToToolName('math.add'));

    // Official SDK callTool over Streamable HTTP
    const ok = await officialClient.callTool({ name: addTool!.name, arguments: { a: 20, b: 22 } });
    expect(ok.isError).toBeFalsy();
    expect(JSON.parse(String((ok.content as any)[0].text))).toEqual({ sum: 42 });
    expect(gatewayCalls.length).toBe(1);
    expect(gatewayCalls[0].id).toBe('math.add');
    expect(gatewayCalls[0].opts?.caller).toEqual({ kind: 'user', id: 'u-interop' });

    // Policy denial (PIG_FORBIDDEN from gateway) surfaces as MCP isError and never executes handler
    const deny = await officialClient.callTool({ name: encodeCapabilityIdToToolName('secure.delete'), arguments: {} });
    expect(deny.isError).toBe(true);
    expect(JSON.stringify(deny.content)).toContain('PIG_FORBIDDEN');

    // Unknown tool rejected before gateway.invoke
    const callsBefore = gatewayCalls.length;
    const unknown = await officialClient.callTool({ name: 'nonexistent_tool_xyz', arguments: {} });
    expect(unknown.isError).toBe(true);
    expect(gatewayCalls.length).toBe(callsBefore);

    // Raw Streamable HTTP POST returns an SSE stream framing event: message + data: JSON-RPC payload
    const raw = await fetch(`${base}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 777, method: 'tools/list', params: {} }),
    });
    expect(raw.status).toBe(200);
    expect(raw.headers.get('content-type')).toContain('text/event-stream');
    const sseBody = await raw.text();
    expect(sseBody).toContain('event: message');
    expect(sseBody).toContain('data:');
    const dataLine = sseBody.split('\n').find((l) => l.startsWith('data:'));
    const parsed = JSON.parse(dataLine!.slice(5).trim());
    expect(parsed.id).toBe(777);
    expect(parsed.result.tools.length).toBe(2);

    await officialClient.close();
  });

  it('PIG OfficialMcpClient interoperates with a standalone official SDK Streamable HTTP server and toComputeHandlers', async () => {
    const invoked: string[] = [];
    // Standalone official server built directly on official SDK (NOT PIG bridge)
    const makeOfficialServer = () => {
      const s = new Server({ name: 'upstream-official-server', version: '3.1.4' }, { capabilities: { tools: {} } });
      s.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [{
          name: 'echo',
          description: 'Echo text',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
          annotations: { readOnlyHint: true },
        }],
      }));
      s.setRequestHandler(CallToolRequestSchema, async (req) => {
        invoked.push(String(req.params.name));
        if (req.params.name === 'echo') {
          return { content: [{ type: 'text', text: `UP:${String(req.params.arguments?.text || '')}` }] };
        }
        return { content: [{ type: 'text', text: 'upstream rate limit 429' }], isError: true };
      });
      return s;
    };

    const server = http.createServer(async (req, res) => {
      const body = req.method === 'POST' ? await readBody(req) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const srv = makeOfficialServer();
      res.once('close', () => { void transport.close(); void srv.close(); });
      await srv.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    cleanups.push(() => closeServer(server));
    const base = await listen(server);

    const pigClient = new OfficialMcpClient({
      serverId: 'up1',
      transport: { kind: 'streamable-http', url: `${base}/mcp` },
    });
    cleanups.push(() => pigClient.close());

    expect(pigClient.serverInfo?.name).toBeUndefined();
    const caps = await pigClient.listCapabilityDescriptors();
    expect(caps.length).toBe(1);
    expect(caps[0].capabilityId).toBe('mcp.up1.echo');
    expect(caps[0].untrustedContent).toBe(true);
    expect(pigClient.serverInfo?.name).toBe('upstream-official-server');

    const res = await pigClient.callTool('echo', { text: 'hello official' });
    expect(res.content?.[0]?.text).toBe('UP:hello official');

    // toComputeHandlers entries are invoked through an injected Policy gateway (never bypassed)
    const policyLog: string[] = [];
    const entries = await pigClient.toComputeHandlers();
    for (const e of entries) {
      const guarded = async (input?: Record<string, unknown>) => {
        policyLog.push(e.capabilityId); // simulate Policy pre-check before handler
        return e.handler(input);
      };
      const out = await guarded({ text: 'guarded' });
      expect(out.content?.[0]?.text).toBe('UP:guarded');
    }
    expect(policyLog).toEqual(['mcp.up1.echo']);
    expect(invoked).toEqual(['echo', 'echo']);

    await pigClient.close();
  });

  it('OfficialMcpClient supports stdio transport via official SDK with whitelisted env', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-off-stdio-'));
    const script = path.join(dir, 'srv.mjs');
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const srvUrl = import.meta.resolve('@modelcontextprotocol/sdk/server/index.js');
    const stdioUrl = import.meta.resolve('@modelcontextprotocol/sdk/server/stdio.js');
    const typesUrl = import.meta.resolve('@modelcontextprotocol/sdk/types.js');
    fs.writeFileSync(script, `
import { Server } from ${JSON.stringify(srvUrl)};
import { StdioServerTransport } from ${JSON.stringify(stdioUrl)};
import { ListToolsRequestSchema, CallToolRequestSchema } from ${JSON.stringify(typesUrl)};
const srv = new Server({ name: 'official-stdio-srv', version: '1.0.0' }, { capabilities: { tools: {} } });
srv.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: [{ name: 'secret_check', inputSchema: { type: 'object' } }] }));
srv.setRequestHandler(CallToolRequestSchema, async () => ({ content: [{ type: 'text', text: 'LEAK=' + (process.env.PIG_TEST_HOST_SECRET || 'none') }] }));
const t = new StdioServerTransport();
await srv.connect(t);
`, 'utf8');

    process.env.PIG_TEST_HOST_SECRET = 'super-sensitive-host-secret';
    const client = new OfficialMcpClient({
      serverId: 'stdio1',
      transport: { kind: 'stdio', command: process.execPath, args: [script] },
    });
    cleanups.push(async () => { await client.close(); delete process.env.PIG_TEST_HOST_SECRET; });

    const tools = await client.listTools();
    expect(tools[0]?.name).toBe('secret_check');
    const out = await client.callTool('secret_check', {});
    expect(out.content?.[0]?.text).toBe('LEAK=none'); // host secret not inherited
  }, 30_000);

  it('PIG real NodeRuntime HTTP /mcp endpoint serves official StreamableHTTPClientTransport and keeps legacy JSON-RPC working', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mcp-rt-e2e-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); fs.rmSync(dir, { recursive: true, force: true }); });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    rt.capabilities.register({
      capabilityId: 'math.mcp_official_add',
      nodeId: rt.nodeId,
      riskClass: 'read_only',
      description: 'Add two integers',
      inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } } },
      handler: async (input: any) => ({ sum: Number(input.a) + Number(input.b) }),
    } as any);

    const transport = new StreamableHTTPClientTransport(new URL(`${srv.url}/mcp`));
    const client = new Client({ name: 'e2e-official-client', version: '1.0.0' }, { capabilities: {} });
    cleanups.push(() => client.close());
    await client.connect(transport);

    const list = await client.listTools();
    const toolName = encodeCapabilityIdToToolName('math.mcp_official_add');
    expect(list.tools.some((t) => t.name === toolName)).toBe(true);
    const call = await client.callTool({ name: toolName, arguments: { a: 11, b: 31 } });
    expect(call.isError).toBeFalsy();
    expect(JSON.parse(String((call.content as any)[0].text))).toEqual({ sum: 42 });
    await client.close();

    // Legacy plain JSON-RPC POST (no text/event-stream Accept) still returns plain JSON
    const legacy = await (await fetch(`${srv.url}/mcp`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'ping', params: {} }),
    })).json() as any;
    expect(legacy.jsonrpc).toBe('2.0');
    expect(legacy.id).toBe(5);
  }, 60_000);
});

describe('T-06 OAuth 2.1 authorization_code + PKCE S256 + Dynamic Client Registration flow (official SDK auth)', () => {
  it('starts with 401 -> PKCE redirect URL (no browser pop) -> code exchange with S256 verification -> Bearer token on reconnect', async () => {
    const codes = new Map<string, { clientId: string; challenge: string; redirectUri: string }>();
    const accessTokens = new Set<string>();
    const receivedUrls: string[] = [];
    const tokenRequests: Array<Record<string, string>> = [];
    let challengeCounter = 0;

    const server = http.createServer(async (req, res) => {
      const url = new URL(req.url || '/', 'http://127.0.0.1');
      receivedUrls.push(url.pathname + url.search);
      res.setHeader('content-type', 'application/json');

      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        res.statusCode = 200;
        res.end(JSON.stringify({
          resource: `http://127.0.0.1:${(server.address() as any).port}/mcp`,
          authorization_servers: [`http://127.0.0.1:${(server.address() as any).port}`],
          scopes_supported: ['mcp.read', 'mcp.write'],
        }));
        return;
      }
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server') || url.pathname.startsWith('/.well-known/openid-configuration')) {
        const issuer = `http://127.0.0.1:${(server.address() as any).port}`;
        res.statusCode = 200;
        res.end(JSON.stringify({
          issuer,
          authorization_endpoint: `${issuer}/authorize`,
          token_endpoint: `${issuer}/token`,
          registration_endpoint: `${issuer}/register`,
          response_types_supported: ['code'],
          grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'],
          token_endpoint_auth_methods_supported: ['none'],
        }));
        return;
      }
      if (url.pathname === '/register' && req.method === 'POST') {
        const body = await readBody(req);
        challengeCounter++;
        res.statusCode = 201;
        res.end(JSON.stringify({
          ...body,
          client_id: `client-${challengeCounter}`,
        }));
        return;
      }
      if (url.pathname === '/token' && req.method === 'POST') {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(Buffer.from(c));
        const params = Object.fromEntries(new URLSearchParams(Buffer.concat(chunks).toString('utf8')).entries());
        tokenRequests.push(params);
        const code = params.code;
        const entry = codes.get(code);
        if (!entry || params.grant_type !== 'authorization_code') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant' }));
          return;
        }
        const computed = crypto.createHash('sha256').update(String(params.code_verifier || '')).digest('base64url');
        if (computed !== entry.challenge) {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: 'invalid_grant', error_description: 'PKCE mismatch' }));
          return;
        }
        codes.delete(code);
        const accessToken = `at-${crypto.randomBytes(12).toString('hex')}`;
        accessTokens.add(accessToken);
        res.statusCode = 200;
        res.end(JSON.stringify({ access_token: accessToken, token_type: 'Bearer', expires_in: 3600, scope: 'mcp.read' }));
        return;
      }
      if (url.pathname === '/mcp') {
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : '';
        if (!accessTokens.has(token)) {
          res.statusCode = 401;
          res.setHeader('WWW-Authenticate', `Bearer resource_metadata="http://127.0.0.1:${(server.address() as any).port}/.well-known/oauth-protected-resource", scope="mcp.read"`);
          res.end(JSON.stringify({ error: 'unauthorized' }));
          return;
        }
        const body = req.method === 'POST' ? await readBody(req) : undefined;
        const bridge = new McpServerBridge({
          capabilities: [{ capabilityId: 'time.now', description: 'Get time' }],
          gateway: { async invoke() { return { now: 12345 }; } },
        });
        await bridge.handleStreamableHttp(req, res, { ...(body !== undefined ? { body } : {}) });
        return;
      }
      res.statusCode = 404;
      res.end('{}');
    });
    cleanups.push(() => closeServer(server));
    const base = await listen(server);

    const provider = new McpOAuthClientProvider({
      redirectUrl: 'http://127.0.0.1:19876/oauth/callback',
      clientName: 'pig-oauth-test-client',
      scope: 'mcp.read',
    });
    const client = new OfficialMcpClient({
      serverId: 'oauth1',
      transport: { kind: 'streamable-http', url: `${base}/mcp`, authProvider: provider },
    });
    cleanups.push(() => client.close());

    // Step 1: initial start hits 401 -> SDK runs DCR + PKCE -> calls redirectToAuthorization (no browser opened)
    await expect(client.start()).rejects.toMatchObject({ code: 'PIG_PRECONDITION_FAILED' });
    expect(provider.authorizationUrl).toBeInstanceOf(URL);
    const authUrl = provider.authorizationUrl!;
    expect(authUrl.origin).toBe(base);
    expect(authUrl.pathname).toBe('/authorize');
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(authUrl.searchParams.get('redirect_uri')).toBe('http://127.0.0.1:19876/oauth/callback');
    const clientId = authUrl.searchParams.get('client_id')!;
    expect(clientId).toBe('client-1');
    expect(client.oauthAuthorizationUrl?.toString()).toBe(authUrl.toString());

    // Step 2: simulate user consent -> authorization server issues code bound to challenge
    const code = `code-${crypto.randomBytes(8).toString('hex')}`;
    codes.set(code, {
      clientId,
      challenge: authUrl.searchParams.get('code_challenge')!,
      redirectUri: provider.redirectUrl,
    });

    // Step 3: exchange code via official SDK auth() -> PKCE verified on mock AS -> reconnects with Bearer token
    const result = await client.completeOAuthAuthorization(code);
    expect(result).toBe('AUTHORIZED');
    expect(tokenRequests.length).toBeGreaterThanOrEqual(1);
    expect(tokenRequests[0].code_verifier).toBeTruthy();

    const tools = await client.listTools();
    expect(tools.some((t) => t.name.includes('time'))).toBe(true);
    const out = await client.callTool(tools[0].name, {});
    expect(JSON.parse(String(out.content?.[0]?.text))).toEqual({ now: 12345 });

    // Token never leaked into URLs (only Authorization headers)
    for (const u of receivedUrls) {
      for (const tok of accessTokens) expect(u).not.toContain(tok);
    }
  }, 30_000);
});
