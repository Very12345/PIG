import type { IncomingMessage, ServerResponse } from 'node:http';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import type { McpServerBridge } from './bridge.js';
import type { McpToolDefinition } from './types.js';

export interface OfficialMcpServerOptions {
  caller?: unknown;
}

export interface OfficialStreamableHttpHandleOptions {
  body?: unknown;
  caller?: unknown;
  enableJsonResponse?: boolean;
}

function normalizeToolForOfficialSdk(tool: McpToolDefinition): McpToolDefinition {
  const schema = tool.inputSchema && typeof tool.inputSchema === 'object' ? tool.inputSchema : {};
  return {
    ...tool,
    inputSchema: {
      ...schema,
      type: 'object',
    },
  };
}

/**
 * Official @modelcontextprotocol/sdk low-level Server bound to PIG McpServerBridge.
 * Every tools/call delegates to bridge.callToolViaGateway -> gateway.invoke (Policy/CapabilityGateway preserved).
 */
export function createOfficialMcpServer(bridge: McpServerBridge, opts?: OfficialMcpServerOptions): Server {
  const server = new Server(
    {
      name: String(bridge.serverInfo.name || 'pig-mcp-server'),
      version: String(bridge.serverInfo.version || '0.1.0'),
    },
    { capabilities: { tools: { listChanged: false } } },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: bridge.listMcpTools().map(normalizeToolForOfficialSdk) as never[],
  }));

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const args = request.params.arguments && typeof request.params.arguments === 'object'
      ? request.params.arguments
      : {};
    const result = await bridge.callToolViaGateway(request.params.name, args, opts?.caller);
    return result as never;
  });

  return server;
}

/**
 * Stateless-by-default Streamable HTTP handler using official SDK transport.
 * A fresh Server+Transport pair per HTTP request isolates per-request caller identity (gateway auth context).
 */
export async function handleOfficialStreamableHttp(
  bridge: McpServerBridge,
  req: IncomingMessage,
  res: ServerResponse,
  opts?: OfficialStreamableHttpHandleOptions,
): Promise<void> {
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: opts?.enableJsonResponse ?? false,
  });
  const server = createOfficialMcpServer(bridge, { caller: opts?.caller });

  let closed = false;
  const cleanup = (): void => {
    if (closed) return;
    closed = true;
    void transport.close().catch(() => undefined);
    void server.close().catch(() => undefined);
  };
  res.once('close', cleanup);

  try {
    await server.connect(transport);
    await transport.handleRequest(req, res, opts?.body);
  } catch (err) {
    cleanup();
    if (!res.headersSent) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32603, message: 'Internal MCP Streamable HTTP error' }, id: null }));
    } else if (!res.writableEnded) {
      res.end();
    }
    throw err;
  }
}

/** Run bridge with official MCP SDK StdioServerTransport (newline-delimited JSON over stdio). */
export async function startOfficialMcpStdio(
  bridge: McpServerBridge,
  opts?: { caller?: unknown },
): Promise<{ close: () => Promise<void>; server: Server }> {
  const transport = new StdioServerTransport();
  const server = createOfficialMcpServer(bridge, opts);
  await server.connect(transport);
  return {
    server,
    close: async () => {
      await server.close().catch(() => undefined);
      await transport.close().catch(() => undefined);
    },
  };
}
