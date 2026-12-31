import {
  OfficialMcpClient,
  McpOAuthClientProvider,
  VaultOAuthStorage,
} from '@pig/adapter-mcp';
import type { OAuthSecretVault, OAuthClientProvider } from '@pig/adapter-mcp';
import { PigException } from '@pig/contract';

export interface ExternalMcpServerConnectConfig {
  serverId: string;
  transport: 'streamable-http' | 'stdio';
  url?: string;
  headers?: Record<string, string>;
  command?: string;
  args?: string[];
  cwd?: string;
  env?: Record<string, string>;
  /** Static bearer access token (stored only in memory headers passed to transport, never logged). */
  accessToken?: string;
  /** OAuth 2.1 options; when storage/authProvider omitted, persists tokens via runtime CredentialVault automatically. */
  oauth?: {
    redirectUrl?: string;
    scope?: string;
    clientName?: string;
    authProvider?: OAuthClientProvider;
  };
  timeoutMs?: number;
}

export interface ExternalMcpConnectionInfo {
  serverId: string;
  transport: 'streamable-http' | 'stdio';
  capabilityIds: string[];
  connectedAtMs: number;
}

/**
 * Connects external MCP servers into PIG CapabilityRegistry so tool calls go through CapabilityGateway.invoke
 * (Policy enforcement, risk classification and untrustedContent taint preserved — never direct unguarded calls).
 */
export class McpExternalServerManager {
  private readonly runtime: any;
  private readonly connections = new Map<string, {
    client: OfficialMcpClient;
    capabilityIds: string[];
    info: ExternalMcpConnectionInfo;
  }>();

  constructor(runtime: any) {
    if (!runtime || !runtime.capabilities || typeof runtime.capabilities.register !== 'function') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'McpExternalServerManager requires runtime.capabilities', { retryable: false });
    }
    this.runtime = runtime;
  }

  async connectServer(cfg: ExternalMcpServerConnectConfig): Promise<ExternalMcpConnectionInfo> {
    const serverId = String(cfg?.serverId || '').trim();
    if (!/^[A-Za-z0-9_-]+$/.test(serverId)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'serverId must match ^[A-Za-z0-9_-]+$', { retryable: false });
    }
    if (cfg.transport === 'streamable-http' && !cfg.url) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'streamable-http requires url', { retryable: false });
    }
    if (cfg.transport === 'stdio' && !cfg.command) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'stdio transport requires command', { retryable: false });
    }

    // Disconnect previous connection for same serverId first to avoid stale handler closures.
    if (this.connections.has(serverId)) {
      await this.disconnectServer(serverId);
    }

    const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
    if (cfg.accessToken && !Object.keys(headers).some((k) => k.toLowerCase() === 'authorization')) {
      headers.Authorization = `Bearer ${cfg.accessToken}`;
    }

    let authProvider: OAuthClientProvider | undefined = cfg.oauth?.authProvider;
    if (!authProvider && cfg.oauth) {
      const vault = (this.runtime.vault ?? undefined) as OAuthSecretVault | undefined;
      authProvider = new McpOAuthClientProvider({
        ...(cfg.oauth.redirectUrl ? { redirectUrl: cfg.oauth.redirectUrl } : {}),
        ...(cfg.oauth.scope ? { scope: cfg.oauth.scope } : {}),
        ...(cfg.oauth.clientName ? { clientName: cfg.oauth.clientName } : {}),
        ...(vault ? { storage: new VaultOAuthStorage(vault, cfg.url || serverId) } : {}),
      });
    }

    const client = new OfficialMcpClient({
      serverId,
      timeoutMs: cfg.timeoutMs,
      transport: cfg.transport === 'streamable-http'
        ? {
            kind: 'streamable-http',
            url: cfg.url!,
            ...(Object.keys(headers).length ? { headers } : {}),
            ...(authProvider ? { authProvider } : {}),
          }
        : {
            kind: 'stdio',
            command: cfg.command!,
            ...(cfg.args ? { args: cfg.args } : {}),
            ...(cfg.cwd ? { cwd: cfg.cwd } : {}),
            ...(cfg.env ? { env: cfg.env } : {}),
          },
    });

    try {
      await client.start();
      const entries = await client.toComputeHandlers();
      const capabilityIds: string[] = [];
      for (const entry of entries) {
        // Preserve descriptor riskClass / untrustedContent / owner / resourceHints from mcpToolToCapabilityDescriptor.
        // Do NOT override riskClass with anything weaker.
        const descriptor = {
          ...entry.descriptor,
          nodeId: this.runtime.nodeId,
          owner: entry.descriptor.owner ?? { kind: 'mcp_server', id: serverId },
        };
        this.runtime.capabilities.register({ ...descriptor, handler: entry.handler });
        capabilityIds.push(entry.capabilityId);
      }
      const info: ExternalMcpConnectionInfo = {
        serverId,
        transport: cfg.transport,
        capabilityIds: [...capabilityIds].sort(),
        connectedAtMs: Date.now(),
      };
      this.connections.set(serverId, { client, capabilityIds, info });
      return info;
    } catch (err) {
      await client.close().catch(() => undefined);
      throw err;
    }
  }

  listServers(): ExternalMcpConnectionInfo[] {
    return [...this.connections.values()].map((c) => ({ ...c.info, capabilityIds: [...c.info.capabilityIds] }));
  }

  async disconnectServer(serverId: string): Promise<boolean> {
    const rec = this.connections.get(serverId);
    if (!rec) return false;
    this.connections.delete(serverId);
    for (const capId of rec.capabilityIds) {
      try { this.runtime.capabilities.unregister(capId, this.runtime.nodeId); } catch { /* already absent */ }
    }
    await rec.client.close().catch(() => undefined);
    return true;
  }

  async closeAll(): Promise<void> {
    const ids = [...this.connections.keys()];
    await Promise.all(ids.map((id) => this.disconnectServer(id)));
  }
}
