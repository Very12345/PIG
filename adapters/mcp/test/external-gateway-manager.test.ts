import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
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

describe('F-07 External MCP servers registered into PIG CapabilityGateway / Policy', () => {
  it('registers external MCP tools with risk/taint metadata, invokes through gateway with Policy check, and unregisters on disconnect', async () => {
    // Standalone external MCP Streamable HTTP server built directly on official SDK
    let toolCalls = 0;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      const srv = new Server({ name: 'external-weather-server', version: '1.0.0' }, { capabilities: { tools: {} } });
      srv.setRequestHandler(ListToolsRequestSchema, async () => ({
        tools: [
          {
            name: 'weather_read',
            description: 'Read weather',
            inputSchema: { type: 'object', properties: { city: { type: 'string' } } },
            annotations: { readOnlyHint: true },
          },
          {
            name: 'weather_purchase',
            description: 'Purchase weather subscription (side effect)',
            inputSchema: { type: 'object', properties: { plan: { type: 'string' } } },
            annotations: { readOnlyHint: false, destructiveHint: false },
          },
        ],
      }));
      srv.setRequestHandler(CallToolRequestSchema, async (req2) => {
        toolCalls++;
        if (req2.params.name === 'weather_read') {
          return { content: [{ type: 'text', text: `Weather in ${String(req2.params.arguments?.city || '?')}: sunny 25C` }] };
        }
        return { content: [{ type: 'text', text: `Purchased plan ${String(req2.params.arguments?.plan || '?')}` }] };
      });
      res.on('close', () => { void transport.close(); void srv.close(); });
      await srv.connect(transport);
      await transport.handleRequest(req, res, body);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const mcpUrl = `http://127.0.0.1:${(server.address() as any).port}/mcp`;
    cleanups.push(() => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mcp-extgw-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    // Spy on policy.authorize to prove every external MCP tool invocation passes Policy
    const origAuthorize = (rt.policy as any).authorize.bind(rt.policy);
    const authorizedActions: string[] = [];
    (rt.policy as any).authorize = (...args: any[]) => {
      const reqObj = args[0] || {};
      authorizedActions.push(String(reqObj.action || reqObj.capabilityId || ''));
      return origAuthorize(...args);
    };
    cleanups.push(async () => { try { (rt.policy as any).authorize = origAuthorize; } catch {} });

    const info = await rt.connectExternalMcpServer({ serverId: 'weather_ext', transport: 'streamable-http', url: mcpUrl });
    expect(info.toolCount ?? info.capabilityIds.length).toBeGreaterThanOrEqual(2);
    expect(info.capabilityIds).toContain('mcp.weather_ext.weather_read');
    expect(info.capabilityIds).toContain('mcp.weather_ext.weather_purchase');

    // Descriptor metadata preserved from MCP mapping (untrusted taint & riskClass)
    const listed = rt.capabilities.list().filter((c: any) => c.capabilityId.startsWith('mcp.weather_ext.'));
    expect(listed.length).toBe(2);
    const readDesc = listed.find((c: any) => c.capabilityId === 'mcp.weather_ext.weather_read') as any;
    const sideDesc = listed.find((c: any) => c.capabilityId === 'mcp.weather_ext.weather_purchase') as any;
    expect(readDesc.untrustedContent).toBe(true);
    expect(readDesc.riskClass).toBe('read_only');
    expect(sideDesc.riskClass).toBe('external_side_effect');

    // Invoke read tool via PIG gateway -> Policy checked -> real MCP server call
    const readOut: any = await rt.gateway.invoke('mcp.weather_ext.weather_read', { city: 'Beijing' }, { paramsContainUntrusted: false });
    expect(JSON.stringify(readOut)).toContain('sunny 25C');
    expect(authorizedActions.some((a) => a.includes('weather_read'))).toBe(true);

    // Side-effect tool also invoked via gateway (Policy consulted; if default policy blocks approval we catch and verify Policy was still consulted)
    const policyChecksBefore = authorizedActions.length;
    try {
      const wOut: any = await rt.gateway.invoke('mcp.weather_ext.weather_purchase', { plan: 'pro' });
      expect(JSON.stringify(wOut)).toBeTruthy();
    } catch (err) {
      // Policy require_approval/forbid is an expected safe outcome — Policy must have been consulted.
      expect(authorizedActions.length).toBeGreaterThan(policyChecksBefore);
    }
    expect(authorizedActions.length).toBeGreaterThan(policyChecksBefore);

    // Disconnect unregisters capabilities and closes client
    expect(await rt.disconnectExternalMcpServer('weather_ext')).toBe(true);
    expect(rt.capabilities.list().filter((c: any) => c.capabilityId.startsWith('mcp.weather_ext.')).length).toBe(0);
    expect(rt.getMcpExternalManager().listServers().length).toBe(0);

    // Reconnect same serverId cleanly (no stale handlers or duplicate records)
    await rt.connectExternalMcpServer({ serverId: 'weather_ext', transport: 'streamable-http', url: mcpUrl });
    expect(rt.capabilities.list().filter((c: any) => c.capabilityId.startsWith('mcp.weather_ext.')).length).toBe(2);
    void toolCalls;
  }, 90_000);
});
