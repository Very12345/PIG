import { PigException } from '@pig/contract';
import { BrowserTabBridgeHost } from '@pig/adapter-browser-tab-bridge';
import type { BrowserTabBridgeOptions, TabGrantResult } from '@pig/adapter-browser-tab-bridge';

export interface BrowserTabBridgeStartConfig {
  allowedDomains: string[];
  /** Loopback listen port (0 = ephemeral; default 0). Host is always forced to 127.0.0.1. */
  port?: number;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  allowedExtensionOrigins?: string[];
}

export interface BrowserTabBridgeStatus {
  active: boolean;
  url: string | null;
  port: number | null;
  allowedDomains: string[];
  capabilityId: string;
  capabilityRegistered: boolean;
  bindings: Array<Omit<TabGrantResult, 'localToken'>>;
}

export const BROWSER_TAB_READ_CAPABILITY_ID = 'browser.tab.read_shared_text';

/**
 * Pure validator for opt-in browserTabBridge autoStart config (README §5 remaining gap: opt-in startup bridge).
 * Returns null unless autoStart === true explicitly; never allows wildcard domain or non-loopback host.
 */
export function resolveBrowserTabBridgeAutoStartConfig(raw: unknown): BrowserTabBridgeStartConfig | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'browserTabBridge config must be an object', { retryable: false });
  }
  const c = raw as Record<string, unknown>;
  if (c.autoStart !== undefined && typeof c.autoStart !== 'boolean') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'browserTabBridge.autoStart must be boolean when provided', { retryable: false });
  }
  if (c.autoStart !== true) return null;

  if (c.host !== undefined && c.host !== '127.0.0.1' && c.host !== 'localhost') {
    throw new PigException('PIG_INVALID_ARGUMENT', "browserTabBridge autoStart host must be loopback ('127.0.0.1' or 'localhost')", { retryable: false });
  }
  if (!Array.isArray(c.allowedDomains) || c.allowedDomains.length === 0) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'browserTabBridge.autoStart=true requires non-empty allowedDomains array', { retryable: false });
  }
  const domains: string[] = [];
  for (const d of c.allowedDomains) {
    if (typeof d !== 'string') throw new PigException('PIG_INVALID_ARGUMENT', 'browserTabBridge.allowedDomains entries must be strings', { retryable: false });
    const dom = d.trim().toLowerCase();
    if (!dom || dom === '*' || dom.includes('://') || /\s/.test(dom)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `browserTabBridge.allowedDomains entry '${d}' must be a hostname/domain (no wildcard '*', no URL scheme, no spaces)`, { retryable: false });
    }
    domains.push(dom);
  }
  let port: number | undefined;
  if (c.port !== undefined) {
    port = Number(c.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'browserTabBridge.port must be an integer in 0..65535', { retryable: false });
    }
  }
  for (const k of ['defaultTtlMs', 'maxTtlMs'] as const) {
    if (c[k] !== undefined && (typeof c[k] !== 'number' || !Number.isFinite(c[k] as number) || (c[k] as number) <= 0)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `browserTabBridge.${k} must be a positive finite number`, { retryable: false });
    }
  }
  let allowedExtensionOrigins: string[] | undefined;
  if (c.allowedExtensionOrigins !== undefined) {
    if (!Array.isArray(c.allowedExtensionOrigins) || c.allowedExtensionOrigins.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'browserTabBridge.allowedExtensionOrigins must be a non-empty string array when provided', { retryable: false });
    }
    allowedExtensionOrigins = c.allowedExtensionOrigins.map((x) => String(x).trim());
  }

  return {
    allowedDomains: domains,
    ...(port !== undefined ? { port } : {}),
    ...(c.defaultTtlMs !== undefined ? { defaultTtlMs: Number(c.defaultTtlMs) } : {}),
    ...(c.maxTtlMs !== undefined ? { maxTtlMs: Number(c.maxTtlMs) } : {}),
    ...(allowedExtensionOrigins ? { allowedExtensionOrigins } : {}),
  };
}

/**
 * NodeRuntime-owned lifecycle manager for ADR-0013 Tier-1 BrowserTabBridgeHost.
 * - Extension traffic goes directly to the bridge's own 127.0.0.1 server; main HTTP only exposes
 *   admin-scoped lifecycle/grant/revoke management routes and never returns bridge adminToken.
 * - DOM reads are registered in CapabilityRegistry and invoked through CapabilityGateway
 *   so Policy.authorize, read_only governance and audit apply uniformly.
 */
export class BrowserTabBridgeManager {
  private readonly runtime: any;
  private host?: BrowserTabBridgeHost;
  private url: string | null = null;
  private port: number | null = null;
  private allowedDomains: string[] = [];
  private capabilityRegistered = false;

  constructor(runtime: any) {
    if (!runtime || !runtime.capabilities || typeof runtime.capabilities.register !== 'function' || !runtime.gateway) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'BrowserTabBridgeManager requires runtime.capabilities and runtime.gateway', { retryable: false });
    }
    this.runtime = runtime;
  }

  async start(cfg: BrowserTabBridgeStartConfig): Promise<BrowserTabBridgeStatus> {
    if (!cfg || !Array.isArray(cfg.allowedDomains) || cfg.allowedDomains.length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'allowedDomains must be a non-empty string array', { retryable: false });
    }
    const port = cfg.port === undefined ? 0 : Number(cfg.port);
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'port must be an integer in 0..65535 (0 = dynamic ephemeral port)', { retryable: false });
    }
    const hostOpts: BrowserTabBridgeOptions = {
      allowedDomains: cfg.allowedDomains,
      ...(cfg.defaultTtlMs !== undefined ? { defaultTtlMs: Number(cfg.defaultTtlMs) } : {}),
      ...(cfg.maxTtlMs !== undefined ? { maxTtlMs: Number(cfg.maxTtlMs) } : {}),
      ...(Array.isArray(cfg.allowedExtensionOrigins) && cfg.allowedExtensionOrigins.length > 0
        ? { allowedExtensionOrigins: cfg.allowedExtensionOrigins.map(String) }
        : {}),
    };
    // Validate configuration via constructor (no socket bound yet) before tearing down an existing healthy bridge.
    const host = new BrowserTabBridgeHost(hostOpts);
    if (this.host) await this.stop();
    try {
      const bound = await host.start(port, '127.0.0.1');
      const entries = host.toComputeHandlers();
      const entry = entries.find((e) => e.capabilityId === BROWSER_TAB_READ_CAPABILITY_ID) ?? entries[0];
      if (!entry) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'BrowserTabBridgeHost produced no compute handler');
      this.runtime.capabilities.register({
        ...entry.descriptor,
        nodeId: this.runtime.nodeId,
        handler: (input: unknown) => entry.handler(input as Record<string, unknown>),
      });
      this.capabilityRegistered = true;
      this.host = host;
      this.url = bound.url;
      this.port = bound.port;
      this.allowedDomains = [...host.allowedDomains];
      return this.status();
    } catch (err) {
      if (this.capabilityRegistered) {
        try { this.runtime.capabilities.unregister(BROWSER_TAB_READ_CAPABILITY_ID, this.runtime.nodeId); } catch { /* ignore */ }
        this.capabilityRegistered = false;
      }
      await host.close().catch(() => undefined);
      throw err;
    }
  }

  getHost(): BrowserTabBridgeHost | undefined {
    return this.host;
  }

  status(): BrowserTabBridgeStatus {
    return {
      active: Boolean(this.host),
      url: this.host ? this.url : null,
      port: this.host ? this.port : null,
      allowedDomains: this.host ? [...this.allowedDomains] : [],
      capabilityId: BROWSER_TAB_READ_CAPABILITY_ID,
      capabilityRegistered: this.capabilityRegistered,
      bindings: this.host ? this.host.listBindings().map((b) => ({ ...b })) : [],
    };
  }

  grant(input: { tabId: number; origin: string; ttlMs?: number }): TabGrantResult & { bridgeUrl: string } {
    if (!this.host || !this.url) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'BrowserTabBridgeHost is not started; POST /v1/browser/tab-bridge/start first', { retryable: false });
    }
    const grant = this.host.grantTab({
      tabId: Number(input.tabId),
      origin: String(input.origin || ''),
      ...(input.ttlMs !== undefined ? { ttlMs: Number(input.ttlMs) } : {}),
    });
    return { ...grant, bridgeUrl: this.url };
  }

  revoke(bindingId: string): boolean {
    if (!bindingId) throw new PigException('PIG_INVALID_ARGUMENT', 'bindingId is required', { retryable: false });
    if (!this.host) return false;
    return this.host.revokeBinding({ bindingId: String(bindingId) });
  }

  async readSharedTextViaGateway(input: { bindingId: string; localToken: string; selector?: string; maxChars?: number }): Promise<Record<string, unknown>> {
    if (!this.host || !this.capabilityRegistered) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'BrowserTabBridgeHost is not active in this runtime', { retryable: false });
    }
    const out = await this.runtime.gateway.invoke(BROWSER_TAB_READ_CAPABILITY_ID, {
      bindingId: String(input.bindingId || ''),
      localToken: String(input.localToken || ''),
      ...(input.selector ? { selector: String(input.selector) } : {}),
      ...(input.maxChars !== undefined ? { maxChars: Number(input.maxChars) } : {}),
    }, {
      paramsContainUntrusted: false,
      caller: { principalType: 'core', principalId: 'browser-tab-bridge' },
    });
    return out as Record<string, unknown>;
  }

  async stop(): Promise<boolean> {
    const hadHost = Boolean(this.host) || this.capabilityRegistered;
    if (this.capabilityRegistered) {
      try { this.runtime.capabilities.unregister(BROWSER_TAB_READ_CAPABILITY_ID, this.runtime.nodeId); } catch { /* already absent */ }
      this.capabilityRegistered = false;
    }
    const host = this.host;
    this.host = undefined;
    this.url = null;
    this.port = null;
    this.allowedDomains = [];
    if (host) await host.close().catch(() => undefined);
    return hadHost;
  }
}
