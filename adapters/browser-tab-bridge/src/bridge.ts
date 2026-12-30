import http from 'node:http';
import type { AddressInfo } from 'node:net';
import crypto from 'node:crypto';
import { PigException } from '@pig/contract';
import type { CapabilityDescriptor } from '@pig/contract';

export interface BrowserTabBridgeOptions {
  allowedDomains: string[];
  defaultTtlMs?: number;
  maxTtlMs?: number;
  adminToken?: string;
  /** Optional allowlist of exact chrome-extension://<id> origins; if omitted, any chrome-extension:// origin header is allowed (web origins always rejected). */
  allowedExtensionOrigins?: string[];
  clock?: () => number;
  maxBodyBytes?: number;
}

export interface TabGrantResult {
  bindingId: string;
  localToken: string;
  tabId: number;
  origin: string;
  issuedAtMs: number;
  expiresAtMs: number;
}

interface StoredBinding {
  bindingId: string;
  tabId: number;
  origin: string;
  issuedAtMs: number;
  expiresAtMs: number;
  tokenHash: Buffer;
}

interface QueuedOp {
  opId: string;
  kind: 'read_text';
  selector?: string;
  maxChars: number;
  expectedOrigin: string;
}

interface PendingOp {
  bindingId: string;
  resolve: (v: Record<string, unknown>) => void;
  reject: (e: unknown) => void;
  timer: NodeJS.Timeout;
}

export function isDomainInAllowlist(urlStr: string, allowedDomains: string[]): boolean {
  try {
    const u = new URL(urlStr);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    return allowedDomains.some((d) => {
      const dom = String(d).trim().toLowerCase();
      return Boolean(dom) && dom !== '*' && (host === dom || host.endsWith(`.${dom}`));
    });
  } catch {
    return false;
  }
}

function sha256Buf(s: string): Buffer {
  return crypto.createHash('sha256').update(s, 'utf8').digest();
}

function safeEqualBuf(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function isLoopbackRemote(ip: string | undefined): boolean {
  if (!ip) return false;
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

const FORBIDDEN_RESULT_KEYS = new Set(['cookies', 'cookie', 'storageState', 'setcookie', 'set-cookie', 'authorization']);

/**
 * ADR-0013 Tier-1 loopback bridge host for explicit user-selected tab sharing.
 * Every binding is bound to (tabId, exact origin, TTL, per-tab localToken stored only as SHA-256).
 * Cookies/storage are never read or accepted; returned DOM text carries untrusted taint markers.
 */
export class BrowserTabBridgeHost {
  readonly allowedDomains: string[];
  readonly defaultTtlMs: number;
  readonly maxTtlMs: number;

  private readonly adminTokenBuf: Buffer;
  private readonly adminTokenRaw: string;
  private readonly allowedExtensionOrigins?: string[];
  private readonly clock: () => number;
  private readonly maxBodyBytes: number;
  private readonly bindings = new Map<string, StoredBinding>();
  private readonly queues = new Map<string, QueuedOp[]>();
  private readonly pending = new Map<string, PendingOp>();
  private server: http.Server | null = null;
  private closed = false;

  constructor(opts: BrowserTabBridgeOptions) {
    if (!opts || !Array.isArray(opts.allowedDomains) || opts.allowedDomains.length === 0 || opts.allowedDomains.some((d) => !d || d === '*')) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'BrowserTabBridgeHost requires non-empty domain allowlist without wildcard', { retryable: false });
    }
    this.allowedDomains = opts.allowedDomains.map((d) => d.trim().toLowerCase());
    this.defaultTtlMs = opts.defaultTtlMs && opts.defaultTtlMs > 0 ? opts.defaultTtlMs : 300_000;
    this.maxTtlMs = Math.max(this.defaultTtlMs, opts.maxTtlMs && opts.maxTtlMs > 0 ? opts.maxTtlMs : 1_800_000);
    const rawAdmin = opts.adminToken && opts.adminToken.length >= 16 ? opts.adminToken : crypto.randomBytes(32).toString('base64url');
    this.adminTokenRaw = rawAdmin;
    this.adminTokenBuf = sha256Buf(rawAdmin);
    this.allowedExtensionOrigins = opts.allowedExtensionOrigins ? [...opts.allowedExtensionOrigins] : undefined;
    this.clock = opts.clock ?? (() => Date.now());
    this.maxBodyBytes = opts.maxBodyBytes && opts.maxBodyBytes > 0 ? opts.maxBodyBytes : 1024 * 1024;
  }

  /** Reveal admin token in-memory once to local pairing setup caller (never logged or sent in HTTP responses). */
  getAdminToken(): string {
    return this.adminTokenRaw;
  }

  grantTab(input: { tabId: number; origin: string; ttlMs?: number }): TabGrantResult {
    if (typeof input?.tabId !== 'number' || !Number.isInteger(input.tabId) || input.tabId < 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'tabId must be a non-negative integer', { retryable: false });
    }
    let u: URL;
    try { u = new URL(input.origin); } catch {
      throw new PigException('PIG_INVALID_ARGUMENT', 'origin must be a valid http(s) origin URL', { retryable: false });
    }
    const normOrigin = u.origin;
    if (!isDomainInAllowlist(normOrigin, this.allowedDomains)) {
      throw new PigException('PIG_FORBIDDEN', `Tab origin not in domain allowlist: ${u.hostname}`, { retryable: false });
    }
    const now = this.clock();
    const requestedTtl = input.ttlMs === undefined ? this.defaultTtlMs : input.ttlMs;
    if (!Number.isFinite(requestedTtl) || requestedTtl <= 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'ttlMs must be positive', { retryable: false });
    }
    const ttl = Math.min(requestedTtl, this.maxTtlMs);
    const bindingId = `tb_${crypto.randomBytes(12).toString('hex')}`;
    const localToken = crypto.randomBytes(24).toString('base64url');
    const stored: StoredBinding = {
      bindingId,
      tabId: input.tabId,
      origin: normOrigin,
      issuedAtMs: now,
      expiresAtMs: now + ttl,
      tokenHash: sha256Buf(localToken),
    };
    this.bindings.set(bindingId, stored);
    this.queues.set(bindingId, []);
    return { bindingId, localToken, tabId: stored.tabId, origin: stored.origin, issuedAtMs: stored.issuedAtMs, expiresAtMs: stored.expiresAtMs };
  }

  listBindings(): Array<Omit<TabGrantResult, 'localToken'>> {
    const now = this.clock();
    return [...this.bindings.values()]
      .filter((b) => b.expiresAtMs > now)
      .map((b) => ({ bindingId: b.bindingId, tabId: b.tabId, origin: b.origin, issuedAtMs: b.issuedAtMs, expiresAtMs: b.expiresAtMs }));
  }

  private verifyBinding(input: { bindingId?: unknown; localToken?: unknown; tabId?: unknown; origin?: unknown }): StoredBinding {
    const bindingId = typeof input.bindingId === 'string' ? input.bindingId : '';
    const b = this.bindings.get(bindingId);
    if (!b) throw new PigException('PIG_UNAUTHENTICATED', 'Unknown or revoked tab binding', { retryable: false });
    if (typeof input.localToken !== 'string' || !input.localToken) {
      throw new PigException('PIG_UNAUTHENTICATED', 'Missing localToken for tab binding', { retryable: false });
    }
    if (!safeEqualBuf(sha256Buf(input.localToken), b.tokenHash)) {
      throw new PigException('PIG_UNAUTHENTICATED', 'Invalid localToken for tab binding', { retryable: false });
    }
    if (typeof input.tabId !== 'number' || input.tabId !== b.tabId) {
      throw new PigException('PIG_FORBIDDEN', 'tabId mismatch with tab grant binding', { retryable: false });
    }
    if (typeof input.origin !== 'string' || input.origin !== b.origin) {
      throw new PigException('PIG_FORBIDDEN', `origin mismatch with tab grant (${b.origin})`, { retryable: false });
    }
    if (this.clock() >= b.expiresAtMs) {
      this.rejectBindingPending(bindingId, new PigException('PIG_PRECONDITION_FAILED', 'Tab grant TTL expired', { retryable: false }));
      throw new PigException('PIG_PRECONDITION_FAILED', 'Tab grant TTL expired', { retryable: false, details: { reason: 'binding_ttl_expired' } });
    }
    return b;
  }

  private rejectBindingPending(bindingId: string, err: Error): void {
    for (const [opId, p] of this.pending) {
      if (p.bindingId === bindingId) {
        clearTimeout(p.timer);
        this.pending.delete(opId);
        p.reject(err);
      }
    }
    this.queues.delete(bindingId);
  }

  revokeBinding(input: { bindingId: string; localToken?: string }): boolean {
    const b = this.bindings.get(input.bindingId);
    if (!b) return false;
    if (input.localToken !== undefined) {
      this.verifyBinding({ bindingId: input.bindingId, localToken: input.localToken, tabId: b.tabId, origin: b.origin });
    }
    this.bindings.delete(input.bindingId);
    this.rejectBindingPending(input.bindingId, new PigException('PIG_PRECONDITION_FAILED', 'Tab grant revoked by user', { retryable: false }));
    return true;
  }

  async readTabText(opts: { bindingId: string; localToken: string; selector?: string; maxChars?: number; timeoutMs?: number }): Promise<Record<string, unknown>> {
    this.ensureServerOpen();
    const b = this.verifyBinding({
      bindingId: opts.bindingId,
      localToken: opts.localToken,
      tabId: this.bindings.get(opts.bindingId)?.tabId,
      origin: this.bindings.get(opts.bindingId)?.origin,
    });
    const opId = `op_${crypto.randomBytes(10).toString('hex')}`;
    const maxChars = Math.min(100_000, Math.max(1, opts.maxChars ?? 20_000));
    const op: QueuedOp = {
      opId,
      kind: 'read_text',
      ...(opts.selector ? { selector: String(opts.selector) } : {}),
      maxChars,
      expectedOrigin: b.origin,
    };
    const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 15_000;

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(opId);
        reject(new PigException('PIG_TIMEOUT', `Tab bridge operation timed out after ${timeoutMs}ms (extension did not respond)`, { retryable: true }));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(opId, { bindingId: b.bindingId, resolve, reject, timer });
      const q = this.queues.get(b.bindingId) ?? [];
      q.push(op);
      this.queues.set(b.bindingId, q);
    });
  }

  private handlePoll(body: Record<string, unknown>): Record<string, unknown> {
    const b = this.verifyBinding(body);
    const q = this.queues.get(b.bindingId) ?? [];
    const limit = Math.min(10, Math.max(1, Number(body.limit) || 5));
    const ops = q.splice(0, limit);
    this.queues.set(b.bindingId, q);
    return { ok: true, ops };
  }

  private handleResult(body: Record<string, unknown>): Record<string, unknown> {
    const b = this.verifyBinding(body);
    const opId = typeof body.opId === 'string' ? body.opId : '';
    const p = this.pending.get(opId);
    if (!p || p.bindingId !== b.bindingId) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Unknown or mismatched opId for binding', { retryable: false });
    }

    // Reject cookie/storage fields explicitly, even if extension added them accidentally.
    const rawResult = body.result && typeof body.result === 'object' ? (body.result as Record<string, unknown>) : {};
    for (const k of Object.keys(rawResult)) {
      if (FORBIDDEN_RESULT_KEYS.has(k.toLowerCase())) {
        this.pending.delete(opId);
        clearTimeout(p.timer);
        const err = new PigException('PIG_FORBIDDEN', `Forbidden cookie/storage field in bridge result: ${k}`, { retryable: false });
        p.reject(err);
        throw err;
      }
    }

    // Result URL must belong to exact granted origin (tab may not have navigated cross-origin).
    const resultUrl = typeof rawResult.url === 'string' && rawResult.url ? rawResult.url : b.origin;
    let parsedUrl: URL;
    try { parsedUrl = new URL(resultUrl); } catch {
      throw new PigException('PIG_FORBIDDEN', 'Result URL invalid', { retryable: false });
    }
    if (parsedUrl.origin !== b.origin || !isDomainInAllowlist(parsedUrl.toString(), this.allowedDomains)) {
      this.pending.delete(opId);
      clearTimeout(p.timer);
      const err = new PigException('PIG_FORBIDDEN', `Result URL origin does not match granted tab origin (${b.origin})`, { retryable: false });
      p.reject(err);
      throw err;
    }

    this.pending.delete(opId);
    clearTimeout(p.timer);
    const value: Record<string, unknown> = body.ok === false
      ? { error: String(body.error || 'extension operation failed').slice(0, 500) }
      : {
          text: String(rawResult.text ?? '').slice(0, 100_000),
          title: String(rawResult.title ?? '').slice(0, 500),
          url: parsedUrl.toString(),
          ...(typeof rawResult.selector === 'string' ? { selector: rawResult.selector } : {}),
        };

    if (body.ok === false) {
      p.reject(new PigException('PIG_UPSTREAM_ERROR', String(value.error), { retryable: true }));
      return { ok: true };
    }

    const out: Record<string, unknown> = {
      ...value,
      bindingId: b.bindingId,
      tabId: b.tabId,
      untrusted: true,
      untrustedContent: true,
      paramsContainUntrusted: true,
      taintContext: {
        paramsContainUntrusted: true,
        tainted: true,
        taint: 'untrusted',
        trustLevel: 'untrusted',
        untrustedSource: parsedUrl.toString(),
      },
    };
    p.resolve(out);
    return { ok: true };
  }

  private ensureServerOpen(): void {
    if (this.closed) throw new PigException('PIG_PRECONDITION_FAILED', 'BrowserTabBridgeHost is closed', { retryable: false });
  }

  async start(port = 0, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    this.ensureServerOpen();
    if (host !== '127.0.0.1') {
      throw new PigException('PIG_FORBIDDEN', 'ADR-0013 forbids binding browser bridge to non-loopback host (only 127.0.0.1 allowed)', { retryable: false });
    }
    if (this.server) {
      const addr = this.server.address() as AddressInfo;
      return { host: '127.0.0.1', port: addr.port, url: `http://127.0.0.1:${addr.port}` };
    }
    const server = http.createServer((req, res) => {
      void this.handleHttp(req, res);
    });
    await new Promise<void>((resolve, reject) => {
      const onErr = (e: Error) => reject(e);
      server.once('error', onErr);
      server.listen(port, '127.0.0.1', () => { server.off('error', onErr); resolve(); });
    });
    this.server = server;
    const addr = server.address() as AddressInfo;
    return { host: '127.0.0.1', port: addr.port, url: `http://127.0.0.1:${addr.port}` };
  }

  get url(): string {
    if (!this.server) return '';
    const addr = this.server.address() as AddressInfo;
    return `http://127.0.0.1:${addr.port}`;
  }

  private checkOriginHeader(req: http.IncomingMessage, requireExtensionOriginForOps: boolean): string | undefined {
    const raw = req.headers.origin;
    const origin = Array.isArray(raw) ? raw[0] : raw;
    if (!origin) {
      if (requireExtensionOriginForOps) return undefined;
      return undefined;
    }
    if (!origin.startsWith('chrome-extension://')) {
      throw new PigException('PIG_FORBIDDEN', `Cross-origin browser web request rejected (CSRF guard): Origin=${origin}`, { retryable: false });
    }
    if (this.allowedExtensionOrigins && !this.allowedExtensionOrigins.includes(origin)) {
      throw new PigException('PIG_FORBIDDEN', `Extension origin not allowed by bridge policy: ${origin}`, { retryable: false });
    }
    return origin;
  }

  private async handleHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (code: number, obj: unknown) => {
      if (res.writableEnded) return;
      res.statusCode = code;
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('cache-control', 'no-store');
      res.end(JSON.stringify(obj));
    };
    try {
      if (!isLoopbackRemote(req.socket.remoteAddress)) {
        send(403, { ok: false, error: 'non-loopback client rejected' });
        return;
      }
      if (req.method !== 'POST') {
        send(405, { ok: false, error: 'POST only' });
        return;
      }
      const pathname = String(req.url || '').split('?')[0];
      const isAdminRoute = pathname === '/tab-bridge/grant';

      try {
        this.checkOriginHeader(req, !isAdminRoute && pathname.startsWith('/tab-bridge/'));
      } catch (err) {
        send(403, { ok: false, error: String((err as Error).message || err) });
        return;
      }

      if (!pathname.startsWith('/tab-bridge/')) {
        send(404, { ok: false, error: 'not found' });
        return;
      }

      // Read body with byte cap
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const c of req) {
        const buf = Buffer.from(c);
        size += buf.length;
        if (size > this.maxBodyBytes) {
          send(413, { ok: false, error: 'body too large' });
          return;
        }
        chunks.push(buf);
      }
      let body: Record<string, unknown> = {};
      try {
        body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      } catch {
        send(400, { ok: false, error: 'invalid JSON body' });
        return;
      }

      if (isAdminRoute) {
        const tokenHeader = String(req.headers['x-pig-bridge-admin'] || '');
        const suppliedBuf = sha256Buf(tokenHeader || String(body.adminToken || ''));
        if (!tokenHeader && !body.adminToken || !safeEqualBuf(suppliedBuf, this.adminTokenBuf)) {
          send(401, { ok: false, error: 'missing or invalid bridge admin token' });
          return;
        }
        const grant = this.grantTab({
          tabId: Number(body.tabId),
          origin: String(body.origin || ''),
          ...(body.ttlMs !== undefined ? { ttlMs: Number(body.ttlMs) } : {}),
        });
        send(200, { ok: true, ...grant });
        return;
      }

      if (pathname === '/tab-bridge/poll') {
        send(200, this.handlePoll(body));
        return;
      }
      if (pathname === '/tab-bridge/result') {
        send(200, this.handleResult(body));
        return;
      }
      if (pathname === '/tab-bridge/revoke') {
        if (body.localToken === undefined) {
          const tokenHeader = String(req.headers['x-pig-bridge-admin'] || '');
          if (!safeEqualBuf(sha256Buf(tokenHeader), this.adminTokenBuf)) {
            send(401, { ok: false, error: 'admin token required for revoke without localToken' });
            return;
          }
        }
        const revoked = this.revokeBinding({ bindingId: String(body.bindingId || ''), ...(body.localToken !== undefined ? { localToken: String(body.localToken) } : {}) });
        send(200, { ok: true, revoked });
        return;
      }
      send(404, { ok: false, error: 'unknown bridge route' });
    } catch (err) {
      const code = err instanceof PigException
        ? err.code === 'PIG_UNAUTHENTICATED' ? 401 : err.code === 'PIG_FORBIDDEN' ? 403 : err.code === 'PIG_INVALID_ARGUMENT' ? 400 : 409
        : 500;
      send(code, { ok: false, error: String((err as Error)?.message || err).slice(0, 300) });
    }
  }

  toComputeHandlers(): Array<{ descriptor: CapabilityDescriptor; capabilityId: string; handler: (input?: Record<string, unknown>) => Promise<unknown> }> {
    const desc = {
      capabilityId: 'browser.tab.read_shared_text',
      version: '1.0.0',
      description: 'Read visible DOM text from a user-explicitly shared browser tab within TTL/origin/token binding (untrusted output)',
      inputSchema: {
        type: 'object',
        required: ['bindingId', 'localToken'],
        properties: { bindingId: { type: 'string' }, localToken: { type: 'string' }, selector: { type: 'string' }, maxChars: { type: 'number' } },
      },
      networkDependency: 'online_optional',
      supportsOffline: false,
      riskClass: 'read_only',
      untrustedContent: true,
      tags: ['browser', 'tab-share', 'untrusted'],
    } as unknown as CapabilityDescriptor;
    return [{
      descriptor: desc,
      capabilityId: desc.capabilityId,
      handler: async (input) => this.readTabText(input as Parameters<BrowserTabBridgeHost['readTabText']>[0]),
    }];
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const err = new PigException('PIG_PRECONDITION_FAILED', 'Browser tab bridge host closed', { retryable: false });
    for (const [opId, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(opId);
    }
    this.queues.clear();
    this.bindings.clear();
    const srv = this.server;
    this.server = null;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      });
    }
  }
}
