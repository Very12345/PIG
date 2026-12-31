import type { Readable } from 'node:stream';
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';
import type { CapabilityDescriptor } from '@pig/contract';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { buildWhitelistedEnv, extractMcpErrorText, isRetryableUpstreamText } from './client.js';
import { mcpToolToCapabilityDescriptor } from './tool-mapping.js';
import type { McpCallToolResult, McpInitializeResult, McpToolDefinition } from './types.js';

const DEFAULT_TIMEOUT_MS = 30_000;

export interface OAuthProviderStorageHooks {
  saveClientInformation?: (info: OAuthClientInformationMixed) => void | Promise<void>;
  saveTokens?: (tokens: OAuthTokens) => void | Promise<void>;
  loadTokens?: () => OAuthTokens | undefined | Promise<OAuthTokens | undefined>;
  loadClientInformation?: () => OAuthClientInformationMixed | undefined | Promise<OAuthClientInformationMixed | undefined>;
  saveCodeVerifier?: (codeVerifier: string) => void | Promise<void>;
  loadCodeVerifier?: () => string | undefined | Promise<string | undefined>;
}

export interface McpOAuth21ProviderOptions {
  /** Redirect URI registered with the OAuth authorization server (loopback URL for native apps). */
  redirectUrl?: string;
  clientName?: string;
  scope?: string;
  clientMetadataUrl?: string;
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
  /**
   * Invoked when user authorization is needed. If omitted, no browser is opened; read
   * `provider.authorizationUrl` to present the URL to the user explicitly.
   */
  onRedirect?: (authorizationUrl: URL) => void | Promise<void>;
  /** Optional Vault-backed persistence hooks; tokens are kept in memory only by default (never written to disk by adapter). */
  storage?: OAuthProviderStorageHooks;
}

/** OAuth 2.1 public client (authorization_code + PKCE S256, dynamic client registration via official SDK). */
export class McpOAuthClientProvider implements OAuthClientProvider {
  private redirectUrlValue: string;
  private stateValue?: string;
  private readonly clientName: string;
  private readonly scopeValue?: string;
  readonly clientMetadataUrl?: string;
  private readonly onRedirect?: (authorizationUrl: URL) => void | Promise<void>;
  private readonly storage?: OAuthProviderStorageHooks;
  private clientInfoValue?: OAuthClientInformationMixed;
  private tokensValue?: OAuthTokens;
  private verifierValue?: string;
  private readonly verifierByAuthUrl = new Map<string, string>();
  authorizationUrl?: URL;

  constructor(opts: McpOAuth21ProviderOptions = {}) {
    this.redirectUrlValue = opts.redirectUrl || 'http://127.0.0.1:17899/oauth/mcp/callback';
    this.clientName = opts.clientName || 'pig-mcp-client';
    this.scopeValue = opts.scope;
    this.clientMetadataUrl = opts.clientMetadataUrl;
    this.clientInfoValue = opts.clientInformation;
    this.tokensValue = opts.tokens;
    this.verifierValue = opts.codeVerifier;
    this.onRedirect = opts.onRedirect;
    this.storage = opts.storage;
  }

  get redirectUrl(): string {
    return this.redirectUrlValue;
  }

  /** Update redirect_uri (e.g. to a dynamically allocated loopback callback listener port before starting flow). */
  setRedirectUrl(url: string): void {
    this.redirectUrlValue = String(url);
  }

  /** CSRF state parameter consumed by official SDK auth() so authorization URLs carry an unguessable state. */
  state(): string {
    if (!this.stateValue) this.stateValue = crypto.randomBytes(24).toString('base64url');
    return this.stateValue;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: this.clientName,
      redirect_uris: [this.redirectUrlValue],
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      ...(this.scopeValue ? { scope: this.scopeValue } : {}),
    };
  }

  async clientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    if (this.storage?.loadClientInformation) {
      const loaded = await this.storage.loadClientInformation();
      if (loaded) { this.clientInfoValue = loaded; return loaded; }
    }
    return this.clientInfoValue;
  }

  async saveClientInformation(clientInformation: OAuthClientInformationMixed): Promise<void> {
    // Concurrent OAuth triggers (GET SSE + POST initialize) must converge to a single client registration.
    if (this.clientInfoValue) return;
    this.clientInfoValue = clientInformation;
    await this.storage?.saveClientInformation?.(clientInformation);
  }

  async tokens(): Promise<OAuthTokens | undefined> {
    if (this.storage?.loadTokens) {
      const loaded = await this.storage.loadTokens();
      if (loaded) { this.tokensValue = loaded; return loaded; }
    }
    return this.tokensValue;
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.tokensValue = tokens;
    this.stateValue = undefined; // rotate CSRF state for any subsequent authorization flow
    await this.storage?.saveTokens?.(tokens);
  }

  async redirectToAuthorization(authorizationUrl: URL): Promise<void> {
    this.verifierByAuthUrl.set(authorizationUrl.toString(), this.verifierValue ?? '');
    while (this.verifierByAuthUrl.size > 8) {
      const oldest = this.verifierByAuthUrl.keys().next().value;
      if (oldest !== undefined) this.verifierByAuthUrl.delete(oldest);
      else break;
    }
    this.authorizationUrl = authorizationUrl;
    if (this.onRedirect) await this.onRedirect(authorizationUrl);
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.verifierValue = codeVerifier;
    await this.storage?.saveCodeVerifier?.(codeVerifier);
  }

  async codeVerifier(): Promise<string> {
    if (this.authorizationUrl) {
      const paired = this.verifierByAuthUrl.get(this.authorizationUrl.toString());
      if (paired) return paired;
    }
    if (this.verifierValue) return this.verifierValue;
    const loaded = this.storage?.loadCodeVerifier ? await this.storage.loadCodeVerifier() : undefined;
    return loaded ?? '';
  }

  async clearTokens(): Promise<void> {
    this.tokensValue = undefined;
  }
}

export type OfficialMcpTransportConfig =
  | {
      kind: 'streamable-http';
      url: string;
      headers?: Record<string, string>;
      authProvider?: OAuthClientProvider;
    }
  | {
      kind: 'stdio';
      command: string;
      args?: string[];
      cwd?: string;
      env?: Record<string, string>;
    };

export interface OfficialMcpClientOptions {
  serverId?: string;
  transport: OfficialMcpTransportConfig;
  clientInfo?: { name: string; version: string };
  timeoutMs?: number;
}

/** Thin adapter over official @modelcontextprotocol/sdk Client (Streamable HTTP + OAuth 2.1 and stdio). */
export class OfficialMcpClient {
  readonly serverId: string;
  readonly timeoutMs: number;
  readonly transportConfig: OfficialMcpTransportConfig;

  private readonly clientInfo: { name: string; version: string };
  private client: Client | null = null;
  private transport: StreamableHTTPClientTransport | StdioClientTransport | null = null;
  private startPromise: Promise<void> | null = null;
  private closed = false;
  private initialized = false;
  private stderrTail = '';
  private lastInitializeResult: McpInitializeResult | null = null;

  constructor(opts: OfficialMcpClientOptions) {
    if (!opts || !opts.transport || (opts.transport.kind !== 'streamable-http' && opts.transport.kind !== 'stdio')) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'OfficialMcpClient requires transport kind streamable-http or stdio', { retryable: false });
    }
    if (opts.transport.kind === 'streamable-http' && !opts.transport.url) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'streamable-http transport requires url', { retryable: false });
    }
    if (opts.transport.kind === 'stdio' && !opts.transport.command) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'stdio transport requires command', { retryable: false });
    }
    this.serverId = opts.serverId ?? 'default';
    this.transportConfig = opts.transport;
    this.clientInfo = opts.clientInfo ?? { name: 'pig-mcp-official-client', version: '0.1.0' };
    this.timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  }

  get isConnected(): boolean {
    return this.client !== null && this.initialized;
  }

  get serverInfo(): McpInitializeResult['serverInfo'] | undefined {
    return this.lastInitializeResult?.serverInfo ?? this.client?.getServerVersion() as McpInitializeResult['serverInfo'];
  }

  get oauthAuthorizationUrl(): URL | undefined {
    const provider = this.transportConfig.kind === 'streamable-http' ? this.transportConfig.authProvider : undefined;
    return provider && provider instanceof McpOAuthClientProvider ? provider.authorizationUrl : undefined;
  }

  async start(): Promise<void> {
    if (this.closed) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'OfficialMcpClient is closed', { retryable: false });
    }
    if (this.initialized && this.client) return;
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doConnect().finally(() => {
      this.startPromise = null;
    });
    return this.startPromise;
  }

  private async doConnect(): Promise<void> {
    await this.teardown();
    const client = new Client(this.clientInfo, { capabilities: {} });
    let transport: StreamableHTTPClientTransport | StdioClientTransport;

    if (this.transportConfig.kind === 'streamable-http') {
      transport = new StreamableHTTPClientTransport(new URL(this.transportConfig.url), {
        ...(this.transportConfig.authProvider ? { authProvider: this.transportConfig.authProvider } : {}),
        ...(this.transportConfig.headers ? { requestInit: { headers: this.transportConfig.headers } } : {}),
      });
    } else {
      const stdio = new StdioClientTransport({
        command: this.transportConfig.command,
        args: [...(this.transportConfig.args ?? [])],
        ...(this.transportConfig.cwd ? { cwd: this.transportConfig.cwd } : {}),
        env: buildWhitelistedEnv(this.transportConfig.env),
        stderr: 'pipe',
      });
      const stderrStream = stdio.stderr as Readable | null;
      stderrStream?.on('data', (chunk: Buffer | string) => {
        this.stderrTail = (this.stderrTail + String(chunk)).slice(-8192);
      });
      transport = stdio;
    }

    try {
      await client.connect(transport);
      this.client = client;
      this.transport = transport;
      this.lastInitializeResult = {
        capabilities: (client.getServerCapabilities() ?? {}) as Record<string, unknown>,
        serverInfo: client.getServerVersion(),
      };
      this.initialized = true;
    } catch (err) {
      await transport.close().catch(() => undefined);
      const name = (err as { name?: string })?.name || '';
      const stderrInfo = this.stderrTail.trim() ? ` stderr=${JSON.stringify(this.stderrTail.trim().slice(-200))}` : '';
      const message = String((err as Error)?.message || err) + stderrInfo;
      if (name === 'UnauthorizedError' || /unauthorized|401/i.test(message)) {
        const authUrl = this.oauthAuthorizationUrl?.toString();
        throw new PigException('PIG_PRECONDITION_FAILED', `MCP OAuth 2.1 authorization required${authUrl ? `: ${authUrl}` : ''}`, {
          retryable: false,
          details: { authorizationRequired: true, ...(authUrl ? { authorizationUrl: authUrl } : {}) },
        });
      }
      throw new PigException('PIG_UPSTREAM_ERROR', `MCP official client connect failed: ${message.slice(0, 400)}`, {
        retryable: true,
        cause: err,
      });
    }
  }

  private async ensureStarted(): Promise<void> {
    if (!this.initialized || !this.client) await this.start();
  }

  /**
   * Exchange OAuth 2.1 authorization code for tokens via official SDK auth() and reconnect with the token.
   */
  async completeOAuthAuthorization(authorizationCode: string, resourceMetadataUrl?: string): Promise<'AUTHORIZED' | 'REDIRECT'> {
    if (this.transportConfig.kind !== 'streamable-http' || !this.transportConfig.authProvider) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'completeOAuthAuthorization requires streamable-http with authProvider', { retryable: false });
    }
    const result = await auth(this.transportConfig.authProvider, {
      serverUrl: this.transportConfig.url,
      authorizationCode,
      ...(resourceMetadataUrl ? { resourceMetadataUrl: new URL(resourceMetadataUrl) } : {}),
    });
    if (result === 'AUTHORIZED') {
      await this.teardown();
      await this.start();
    }
    return result;
  }

  async listTools(): Promise<McpToolDefinition[]> {
    await this.ensureStarted();
    const result = await this.client!.listTools({}, { timeout: this.timeoutMs });
    return (Array.isArray(result.tools) ? result.tools : []) as unknown as McpToolDefinition[];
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
    const result = (await this.client!.callTool(
      { name, arguments: args ?? {} },
      undefined,
      { timeout: this.timeoutMs },
    )) as unknown as McpCallToolResult;

    if (result && result.isError === true) {
      const safeMessage = extractMcpErrorText(result);
      throw new PigException('PIG_UPSTREAM_ERROR', safeMessage, {
        retryable: isRetryableUpstreamText(safeMessage),
        details: { mcpServerId: this.serverId, toolName: name, upstreamIsError: true },
      });
    }
    return result ?? { content: [] };
  }

  /**
   * Capability entries for registration into PIG CapabilityRegistry so calls are invoked via CapabilityGateway (Policy enforced).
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
              new PigException('PIG_CANCELLED', `MCP tool call aborted before start: ${mcpToolName}`, { retryable: false }),
            );
          }
          return this.callTool(mcpToolName, (input ?? {}) as Record<string, unknown>);
        },
      };
    });
  }

  private async teardown(): Promise<void> {
    const client = this.client;
    const transport = this.transport;
    this.client = null;
    this.transport = null;
    this.initialized = false;
    if (client) await client.close().catch(() => undefined);
    if (transport) await transport.close().catch(() => undefined);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.teardown();
  }
}
