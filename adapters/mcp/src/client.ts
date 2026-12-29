import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PigException } from '@pig/contract';
import type { CapabilityDescriptor } from '@pig/contract';
import { mcpToolToCapabilityDescriptor } from './tool-mapping.js';
import type { McpCallToolResult, McpInitializeResult, McpToolDefinition } from './types.js';

export interface McpStdioClientOptions {
  command: string;
  args?: string[];
  cwd?: string;
  serverId?: string;
  timeoutMs?: number;
  env?: Record<string, string>;
}

interface PendingRequest {
  method: string;
  resolve: (value: any) => void;
  reject: (err: unknown) => void;
  timer: NodeJS.Timeout;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/** Build a minimal whitelist environment so host secrets are not leaked to MCP child processes. */
export function buildWhitelistedEnv(extra?: Record<string, string>): Record<string, string> {
  const whitelist = [
    'PATH',
    'Path',
    'PATHEXT',
    'SystemRoot',
    'SYSTEMROOT',
    'windir',
    'ComSpec',
    'COMSPEC',
    'TEMP',
    'TMP',
    'HOME',
    'USERPROFILE',
    'LANG',
    'LC_ALL',
    'NODE_OPTIONS',
  ];
  const env: Record<string, string> = {};
  for (const key of whitelist) {
    const val = process.env[key];
    if (typeof val === 'string') env[key] = val;
  }
  if (extra) {
    for (const [key, val] of Object.entries(extra)) {
      if (typeof val === 'string') env[key] = val;
    }
  }
  return env;
}

export function extractMcpErrorText(result: McpCallToolResult): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item && typeof item.text === 'string' && item.text.trim()) parts.push(item.text.trim());
    }
  }
  if (parts.length === 0 && result.structuredContent !== undefined) {
    try {
      parts.push(JSON.stringify(result.structuredContent));
    } catch {
      // ignore stringify failure
    }
  }
  // Strip control characters other than newline/tab for a safe, readable message
  const joined = (parts.join('\n') || 'MCP tool returned isError: true')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .slice(0, 4000);
  return joined;
}

export function isRetryableUpstreamText(text: string): boolean {
  return /timeout|timed\s*out|temporar|unavailable|rate\s*limit|too\s*many|429|502|503|504|network|ECONNRESET|ETIMEDOUT|EAI_AGAIN|try\s*again|overloaded|busy/i.test(
    text,
  );
}

export class McpStdioClient {
  readonly serverId: string;
  readonly command: string;
  readonly args: string[];
  readonly cwd?: string;
  readonly timeoutMs: number;

  private readonly extraEnv?: Record<string, string>;
  private child: ChildProcessWithoutNullStreams | null = null;
  private buffer = '';
  private stderrTail = '';
  private nextId = 1;
  private readonly pending = new Map<number | string, PendingRequest>();
  private startPromise: Promise<void> | null = null;
  private closed = false;
  private initialized = false;
  private lastInitializeResult: McpInitializeResult | null = null;

  constructor(opts: McpStdioClientOptions) {
    if (!opts || typeof opts.command !== 'string' || !opts.command.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'McpStdioClient requires command', { retryable: false });
    }
    this.command = opts.command;
    this.args = [...(opts.args ?? [])];
    this.cwd = opts.cwd;
    this.serverId = opts.serverId ?? 'default';
    this.timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
    this.extraEnv = opts.env;
  }

  get isRunning(): boolean {
    return this.child !== null && this.child.exitCode === null && !this.child.killed;
  }

  get serverInfo(): McpInitializeResult['serverInfo'] | undefined {
    return this.lastInitializeResult?.serverInfo;
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'McpStdioClient is closed', { retryable: false });
    }
    if (this.initialized && this.isRunning) return;
    if (this.startPromise) return this.startPromise;

    this.startPromise = this.doStart()
      .catch((err) => {
        this.teardownChild('MCP initialize failed');
        throw err;
      })
      .finally(() => {
        this.startPromise = null;
      });
    return this.startPromise;
  }

  private async doStart(): Promise<void> {
    const child = spawn(this.command, this.args, {
      shell: false,
      cwd: this.cwd,
      env: buildWhitelistedEnv(this.extraEnv),
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.buffer = '';
    this.stderrTail = '';
    this.initialized = false;

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk: string) => this.onStdoutData(chunk));
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8192);
    });
    child.on('error', (err) => {
      this.rejectAllPending(
        new PigException('PIG_UPSTREAM_ERROR', `MCP server process error: ${err.message}`, {
          retryable: true,
          cause: err,
        }),
      );
    });
    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null;
        this.initialized = false;
      }
      this.rejectAllPending(
        new PigException(
          'PIG_UPSTREAM_ERROR',
          `MCP server exited (code=${String(code)}, signal=${String(signal)})${this.stderrSummary()}`,
          { retryable: true },
        ),
      );
    });

    const result = (await this.request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: { name: 'pig-mcp-adapter', version: '0.1.0' },
    })) as McpInitializeResult;

    if (this.child !== child) {
      throw new PigException('PIG_UPSTREAM_ERROR', 'MCP server exited during initialize', { retryable: true });
    }
    this.lastInitializeResult = result ?? {};
    this.sendNotification('notifications/initialized', {});
    this.initialized = true;
  }

  private stderrSummary(): string {
    const trimmed = this.stderrTail.trim().slice(-500);
    return trimmed ? ` stderr=${JSON.stringify(trimmed)}` : '';
  }

  private onStdoutData(chunk: string): void {
    this.buffer += chunk;
    // Guard against unbounded buffer from a misbehaving server without newlines
    if (this.buffer.length > 64 * 1024 * 1024) {
      this.teardownChild('MCP stdout buffer exceeded 64MB');
      return;
    }
    let idx = this.buffer.indexOf('\n');
    while (idx !== -1) {
      const rawLine = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
      this.handleLine(line);
      idx = this.buffer.indexOf('\n');
    }
  }

  private handleLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let msg: any;
    try {
      msg = JSON.parse(trimmed);
    } catch {
      // MCP stdio requires NDJSON on stdout; ignore stray non-JSON output lines safely.
      return;
    }
    if (!msg || typeof msg !== 'object') return;

    if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error !== undefined) {
        const errMsg =
          msg.error && typeof msg.error.message === 'string' ? msg.error.message : JSON.stringify(msg.error);
        pending.reject(
          new PigException('PIG_UPSTREAM_ERROR', `MCP JSON-RPC error: ${errMsg}`, {
            retryable: false,
            details: { jsonRpcCode: msg.error?.code, method: pending.method },
          }),
        );
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Server-initiated request (e.g. roots/list, ping): answer ping, politely decline unknown requests.
    if (msg.method && msg.id !== undefined && msg.id !== null && this.child) {
      const reply =
        msg.method === 'ping'
          ? { jsonrpc: '2.0', id: msg.id, result: {} }
          : { jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'Method not found' } };
      try {
        this.child.stdin.write(JSON.stringify(reply) + '\n');
      } catch {
        // ignore write failure on closing child
      }
    }
    // Server notifications (progress/logging) are safely ignored.
  }

  private request(method: string, params: Record<string, unknown>): Promise<any> {
    if (!this.child || this.child.exitCode !== null) {
      return Promise.reject(
        new PigException('PIG_UPSTREAM_ERROR', 'MCP server process is not running', { retryable: true }),
      );
    }
    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n';

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        const err = new PigException('PIG_TIMEOUT', `MCP request timed out after ${this.timeoutMs}ms: ${method}`, {
          retryable: true,
          details: { method, timeoutMs: this.timeoutMs },
        });
        reject(err);
        // Timeout kill: tear down wedged child so subsequent calls restart cleanly.
        this.teardownChild(`timeout on ${method}`);
      }, this.timeoutMs);
      timer.unref?.();

      this.pending.set(id, { method, resolve, reject, timer });
      this.child!.stdin.write(payload, (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          clearTimeout(timer);
          reject(
            new PigException('PIG_UPSTREAM_ERROR', `Failed to write to MCP stdin: ${err.message}`, {
              retryable: true,
              cause: err,
            }),
          );
        }
      });
    });
  }

  private sendNotification(method: string, params: Record<string, unknown>): void {
    if (!this.child || this.child.exitCode !== null) return;
    this.child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  private teardownChild(_reason: string): void {
    const child = this.child;
    this.child = null;
    this.initialized = false;
    this.buffer = '';
    this.rejectAllPending(
      new PigException('PIG_UPSTREAM_ERROR', 'MCP server connection closed', { retryable: true }),
    );
    if (child) {
      child.removeAllListeners('exit');
      try {
        child.stdin.destroy();
      } catch {
        // ignore
      }
      try {
        if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      } catch {
        // ignore
      }
      child.stdout.destroy();
      child.stderr.destroy();
    }
  }

  async restart(): Promise<void> {
    this.teardownChild('explicit restart');
    await this.start();
  }

  private async ensureStarted(): Promise<void> {
    if (!this.initialized || !this.isRunning) {
      if (this.closed) {
        throw new PigException('PIG_PRECONDITION_FAILED', 'McpStdioClient is closed', { retryable: false });
      }
      await this.start();
    }
  }

  async listTools(): Promise<McpToolDefinition[]> {
    await this.ensureStarted();
    const result = await this.request('tools/list', {});
    const tools = result && Array.isArray(result.tools) ? (result.tools as McpToolDefinition[]) : [];
    return tools;
  }

  async listCapabilityDescriptors(): Promise<CapabilityDescriptor[]> {
    const tools = await this.listTools();
    return tools.map((t) => mcpToolToCapabilityDescriptor(t, { serverId: this.serverId }));
  }

  async callTool(name: string, args?: Record<string, unknown>): Promise<McpCallToolResult> {
    if (typeof name !== 'string' || !name.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'callTool requires a non-empty tool name', { retryable: false });
    }
    await this.ensureStarted();
    const result = (await this.request('tools/call', {
      name,
      arguments: args ?? {},
    })) as McpCallToolResult;

    if (result && result.isError === true) {
      const safeMessage = extractMcpErrorText(result);
      throw new PigException('PIG_UPSTREAM_ERROR', safeMessage, {
        retryable: isRetryableUpstreamText(safeMessage),
        details: {
          mcpServerId: this.serverId,
          toolName: name,
          upstreamIsError: true,
        },
      });
    }
    return result ?? { content: [] };
  }

  /**
   * Maps all tools of this MCP server into CapabilityGateway-compatible handler entries.
   * Each entry has `{ descriptor, capabilityId, handler(input, opts) }`.
   */
  async toComputeHandlers(): Promise<
    Array<{
      descriptor: CapabilityDescriptor;
      capabilityId: string;
      handler: (input?: Record<string, unknown>, opts?: unknown) => Promise<McpCallToolResult>;
    }>
  > {
    const descriptors = await this.listCapabilityDescriptors();
    return descriptors.map((descriptor) => {
      const mcpToolName = descriptor.capabilityId.slice(`mcp.${this.serverId}.`.length);
      return {
        descriptor,
        capabilityId: descriptor.capabilityId,
        handler: (input?: Record<string, unknown>, opts?: unknown) => {
          const signal = (opts as { signal?: AbortSignal } | undefined)?.signal;
          if (signal?.aborted) {
            return Promise.reject(
              new PigException('PIG_CANCELLED', `MCP tool call aborted before start: ${mcpToolName}`, {
                retryable: false,
              }),
            );
          }
          return this.callTool(mcpToolName, (input ?? {}) as Record<string, unknown>);
        },
      };
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.teardownChild('client close');
  }
}
