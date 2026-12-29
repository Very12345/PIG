import * as readline from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { PigException } from '@pig/contract';
import {
  decodeToolNameToCapabilityId,
  encodeCapabilityIdToToolName,
  PigCapabilityToMcpTool,
} from './tool-mapping.js';
import type { McpBridgeCapability, McpCallToolResult, McpGatewayInvoker } from './types.js';
import { createOfficialMcpServer, handleOfficialStreamableHttp } from './official-server.js';

export interface McpServerBridgeOptions {
  capabilities?: Array<McpBridgeCapability>;
  gateway: McpGatewayInvoker;
  serverInfo?: { name: string; version: string; [key: string]: unknown };
  /** Default authenticated caller identity propagated into gateway.invoke for tool calls. */
  caller?: unknown;
}

interface JsonRpcMessage {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: any;
}

function serializeErrorText(err: unknown): string {
  try {
    if (err && typeof (err as { toPigError?: unknown }).toPigError === 'function') {
      return JSON.stringify((err as { toPigError: () => unknown }).toPigError());
    }
  } catch {
    // fall through to fallback
  }
  return JSON.stringify({ message: String(err instanceof Error ? err.message : err) });
}

export class McpServerBridge {
  readonly gateway: McpGatewayInvoker;
  readonly serverInfo: { name: string; version: string; [key: string]: unknown };
  private readonly defaultCaller?: unknown;
  private readonly capabilities: McpBridgeCapability[];
  private readonly toolToCapability = new Map<string, string>();
  private readonly capabilityToTool = new Map<string, string>();

  constructor(opts: McpServerBridgeOptions) {
    if (!opts || !opts.gateway || typeof opts.gateway.invoke !== 'function') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'McpServerBridge requires gateway.invoke', { retryable: false });
    }
    this.gateway = opts.gateway;
    this.serverInfo = opts.serverInfo ?? { name: 'pig-mcp-server', version: '0.1.0' };
    this.defaultCaller = opts.caller;
    this.capabilities = (opts.capabilities ?? []).map((c) => ({ ...c }));
    for (const cap of this.capabilities) this.registerMapping(cap.capabilityId);
  }

  private registerMapping(capabilityId: string): string {
    const existing = this.capabilityToTool.get(capabilityId);
    if (existing) return existing;
    let toolName = encodeCapabilityIdToToolName(capabilityId);
    // Ensure uniqueness even in pathological hash-truncation collisions
    let suffix = 1;
    while (this.toolToCapability.has(toolName) && this.toolToCapability.get(toolName) !== capabilityId) {
      toolName = `${encodeCapabilityIdToToolName(capabilityId).slice(0, 120)}_${suffix++}`;
    }
    this.toolToCapability.set(toolName, capabilityId);
    this.capabilityToTool.set(capabilityId, toolName);
    return toolName;
  }

  /** Replace or extend exposed capabilities. */
  setCapabilities(capabilities: McpBridgeCapability[]): void {
    this.capabilities.length = 0;
    this.toolToCapability.clear();
    this.capabilityToTool.clear();
    for (const c of capabilities) {
      this.capabilities.push({ ...c });
      this.registerMapping(c.capabilityId);
    }
  }

  listMcpTools() {
    return this.capabilities.map((c) =>
      PigCapabilityToMcpTool({
        capabilityId: c.capabilityId,
        version: '1.0.0',
        inputSchema: c.inputSchema ?? { type: 'object', properties: {} },
        description: c.description,
      } as Parameters<typeof PigCapabilityToMcpTool>[0]),
    );
  }

  private resolveToolCapability(toolName: string): string | undefined {
    const mapped = this.toolToCapability.get(toolName);
    if (mapped) return mapped;
    const decoded = decodeToolNameToCapabilityId(toolName);
    // Only accept decoded names that were declared in capabilities
    return this.capabilities.some((c) => c.capabilityId === decoded) ? decoded : undefined;
  }

  /**
   * Execute an MCP tool call strictly through gateway.invoke (PIG CapabilityGateway / Policy).
   * Shared by legacy JSON-RPC handler and official MCP SDK Server request handlers.
   */
  async callToolViaGateway(toolName: string, args: unknown, caller?: unknown): Promise<McpCallToolResult> {
    const capabilityId = toolName ? this.resolveToolCapability(toolName) : undefined;
    if (!capabilityId) {
      const err = new PigException('PIG_NOT_FOUND', `Unknown MCP tool: ${toolName || '(missing)'}`, { retryable: false });
      return { content: [{ type: 'text', text: serializeErrorText(err) }], isError: true };
    }
    try {
      const effectiveCaller = caller !== undefined ? caller : this.defaultCaller;
      const result = await this.gateway.invoke(capabilityId, args ?? {}, { caller: effectiveCaller });
      const text = typeof result === 'string' ? result : result === undefined ? 'null' : JSON.stringify(result);
      return { content: [{ type: 'text', text }] };
    } catch (err) {
      return { content: [{ type: 'text', text: serializeErrorText(err) }], isError: true };
    }
  }

  /** Create an official @modelcontextprotocol/sdk Server bound to this bridge's gateway path. */
  createOfficialServer(opts?: { caller?: unknown }): import('@modelcontextprotocol/sdk/server/index.js').Server {
    return createOfficialMcpServer(this, opts);
  }

  /** Handle a Streamable HTTP request (POST/GET/DELETE) via official SDK StreamableHTTPServerTransport. */
  async handleStreamableHttp(
    req: import('node:http').IncomingMessage,
    res: import('node:http').ServerResponse,
    opts?: { body?: unknown; caller?: unknown; enableJsonResponse?: boolean },
  ): Promise<void> {
    return handleOfficialStreamableHttp(this, req, res, opts);
  }

  async handleJsonRpc(message: any, opts?: { caller?: unknown }): Promise<any | null> {
    if (Array.isArray(message)) {
      const results = await Promise.all(message.map((m) => this.handleSingle(m, opts)));
      const nonNull = results.filter((r) => r !== null);
      return nonNull.length > 0 ? nonNull : null;
    }
    return this.handleSingle(message, opts);
  }

  private async handleSingle(raw: any, opts?: { caller?: unknown }): Promise<any | null> {
    const msg: JsonRpcMessage | null = raw && typeof raw === 'object' ? (raw as JsonRpcMessage) : null;
    if (!msg || msg.jsonrpc !== '2.0' || typeof msg.method !== 'string') {
      return {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' },
      };
    }

    const isNotification = msg.id === undefined || msg.id === null;
    const reply = (result: unknown) => ({ jsonrpc: '2.0' as const, id: msg.id ?? null, result });
    const replyError = (code: number, errMessage: string) => ({
      jsonrpc: '2.0' as const,
      id: msg.id ?? null,
      error: { code, message: errMessage },
    });

    switch (msg.method) {
      case 'initialize':
        if (isNotification) return null;
        return reply({
          protocolVersion: '2024-11-05',
          capabilities: { tools: { listChanged: false } },
          serverInfo: this.serverInfo,
        });

      case 'notifications/initialized':
      case 'initialized':
      case 'notifications/cancelled':
      case 'notifications/cancelled_progress':
        return null;

      case 'ping':
        return isNotification ? null : reply({});

      case 'tools/list': {
        if (isNotification) return null;
        return reply({ tools: this.listMcpTools() });
      }

      case 'tools/call': {
        if (isNotification) return null;
        const toolName = typeof msg.params?.name === 'string' ? msg.params.name : '';
        const args =
          msg.params && msg.params.arguments !== undefined && msg.params.arguments !== null
            ? msg.params.arguments
            : {};
        const caller = opts && 'caller' in opts ? opts.caller : this.defaultCaller;
        return reply(await this.callToolViaGateway(toolName, args, caller));
      }

      default:
        if (isNotification) return null;
        return replyError(-32601, `Method not found: ${msg.method}`);
    }
  }

  /**
   * Run the bridge over stdio NDJSON (stdin -> stdout) using readline.
   * Never writes logs to stdout; only JSON-RPC responses go to stdout.
   */
  startStdio(streams?: { input?: Readable; output?: Writable; errorLog?: Writable }): { close: () => void } {
    const input = streams?.input ?? process.stdin;
    const output = streams?.output ?? process.stdout;
    const errorLog = streams?.errorLog ?? process.stderr;

    const rl = readline.createInterface({ input, crlfDelay: Infinity });
    let closed = false;
    let chain: Promise<void> = Promise.resolve();

    rl.on('line', (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const job = chain.then(async () => {
        if (closed) return;
        let parsed: unknown;
        try {
          parsed = JSON.parse(trimmed);
        } catch {
          const errResp = { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } };
          output.write(JSON.stringify(errResp) + '\n');
          return;
        }
        try {
          const resp = await this.handleJsonRpc(parsed);
          if (resp !== null && resp !== undefined && !(Array.isArray(resp) && resp.length === 0)) {
            output.write(JSON.stringify(resp) + '\n');
          }
        } catch (err) {
          errorLog.write(`[pig-mcp-bridge] handleJsonRpc error: ${String(err instanceof Error ? err.message : err)}\n`);
        }
      });
      chain = job.catch(() => undefined);
    });

    return {
      close: () => {
        closed = true;
        rl.close();
      },
    };
  }
}
