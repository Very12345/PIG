import { connect, constants } from 'node:http2';
import type { ClientHttp2Session, ClientHttp2Stream } from 'node:http2';
import { PigException, toPigException, createTraceparent, isValidTraceparent } from '@pig/contract';
import { MAX_INLINE_BYTES, assertInlineSize, makeEnvelope, negotiateVersion } from './version.js';
import type { VersionHandshakeLike } from './version.js';

export interface H2ClientTlsOptions {
  ca?: string | Buffer | Array<string | Buffer>;
  rejectUnauthorized?: boolean;
  cert?: string | Buffer;
  key?: string | Buffer;
  servername?: string;
  [key: string]: unknown;
}

export interface H2ClientHandshakeOptions {
  supportedContractMajors?: number[];
  preferredMinor?: number;
  maxInlineBytes?: number;
  supportedExtensions?: string[];
  requiredExtensions?: string[];
  encodings?: string[];
}

export type GetH2AuthHeadersFn = (
  method: string,
  path: string,
  bodyObj?: unknown,
) => Record<string, string> | Promise<Record<string, string>>;

export interface H2RpcClientOptions {
  timeoutMs?: number;
  nodeId?: string;
  /** TLS 客户端配置（自签测试可传 ca 或显式 rejectUnauthorized:false；默认严格校验证书）。 */
  tls?: H2ClientTlsOptions | boolean;
  /** 出站请求签名/鉴权头回调；path 为不含 query 的 pathname（与 verifyRequest 端对齐）。 */
  getAuthHeaders?: GetH2AuthHeadersFn;
  /** getAuthHeaders 别名。 */
  signRequest?: GetH2AuthHeadersFn;
  /** 版本协商与降级审计回调。 */
  onAudit?: (entry: Record<string, unknown>) => void;
  handshake?: H2ClientHandshakeOptions;
  maxInlineBytes?: number;
  /** rpc 首次调用前自动完成握手版本协商（默认 true）。 */
  autoHandshake?: boolean;
}

export interface RpcCallOptions {
  traceparent?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** 默认 true：包装为 PigEnvelope 发送；false 则直接发送 JSON body。 */
  envelope?: boolean;
  idempotencyKey?: string;
  fencingToken?: number | string;
}

export interface SseSubscribeOptions {
  lastSeq?: number;
  lastReceivedChunkSeq?: number;
  autoReconnect?: boolean;
  reconnectDelayMs?: number;
  maxReconnectDelayMs?: number;
  maxReconnectAttempts?: number;
  onResyncRequired?: (info: Record<string, unknown>) => void;
  onOpen?: () => void;
  signal?: AbortSignal;
}

export interface SseSubscription {
  close: () => void;
  readonly lastReceivedChunkSeq?: number;
  (): void;
}

interface HandshakeNegotiated {
  contractVersion: string;
  maxInlineBytes: number;
  downgradeWarnings: string[];
}

/**
 * L2 RPC / SSE 客户端：基于 node:http2.connect 会话复用，断开后下次请求自动重连。
 * - rpc 首次调用前自动握手协商版本与 maxInlineBytes；
 * - request 支持 opts.signal（abort 销毁流并抛 PIG_CANCELLED）；
 * - subscribeSSE 解析 id: 追踪 lastReceivedChunkSeq，断流带 lastSeq 自动重连，PIG_RESYNC_REQUIRED 触发 onResyncRequired 并停止盲目续传。
 */
export class H2RpcClient {
  private readonly origin: string;
  private readonly basePath: string;
  private readonly timeoutMs: number;
  private readonly nodeId: string;
  private readonly tls?: H2ClientTlsOptions;
  private readonly isSecure: boolean;
  private readonly getAuthHeaders?: GetH2AuthHeadersFn;
  private readonly onAudit?: (entry: Record<string, unknown>) => void;
  private readonly handshakeOpts: H2ClientHandshakeOptions;
  private readonly autoHandshake: boolean;
  private session: ClientHttp2Session | null = null;
  private readonly activeStreams = new Set<ClientHttp2Stream>();
  private closed = false;
  private negotiated?: HandshakeNegotiated;
  private handshakeInFlight: Promise<Record<string, unknown>> | null = null;

  constructor(baseUrl: string, opts?: H2RpcClientOptions) {
    const u = new URL(baseUrl);
    this.origin = u.origin;
    this.basePath = u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, '');
    this.timeoutMs = opts?.timeoutMs ?? 30_000;
    this.nodeId = opts?.nodeId ?? 'h2-client';
    this.isSecure = u.protocol === 'https:' || Boolean(opts?.tls);
    if (opts?.tls && typeof opts.tls === 'object') {
      this.tls = opts.tls;
    } else if (opts?.tls === true) {
      this.tls = {};
    }
    this.getAuthHeaders = opts?.getAuthHeaders ?? opts?.signRequest;
    this.onAudit = opts?.onAudit;
    this.autoHandshake = opts?.autoHandshake ?? true;
    const h = opts?.handshake ?? {};
    this.handshakeOpts = {
      ...h,
      maxInlineBytes: h.maxInlineBytes ?? opts?.maxInlineBytes,
    };
  }

  /** 当前协商出的内联上限（未握手前返回构造配置或默认 256KB）。 */
  get maxInlineBytes(): number {
    return (
      this.negotiated?.maxInlineBytes ??
      this.handshakeOpts.maxInlineBytes ??
      MAX_INLINE_BYTES
    );
  }

  get lastNegotiatedVersion(): HandshakeNegotiated | undefined {
    return this.negotiated;
  }

  private getSession(): ClientHttp2Session {
    if (this.closed) {
      throw new PigException('PIG_CANCELLED', 'H2RpcClient is closed', { retryable: false });
    }
    if (this.session && !this.session.closed && !this.session.destroyed) {
      return this.session;
    }
    const session = this.isSecure
      ? connect(
          this.origin.startsWith('https:') ? this.origin : `https://${new URL(this.origin).host}`,
          {
            ...(this.tls ?? {}),
            rejectUnauthorized: this.tls?.rejectUnauthorized ?? true,
          } as never,
        )
      : connect(this.origin);
    session.on('error', () => {
      // 防止未捕获 session error 导致进程崩溃；后续请求会自动重建 session
    });
    session.on('close', () => {
      if (this.session === session) this.session = null;
    });
    session.on('goaway', () => {
      if (this.session === session) {
        this.session = null;
      }
    });
    this.session = session;
    return session;
  }

  private async buildAuthHeaders(
    method: string,
    pathname: string,
    bodyObj: unknown,
    extra?: Record<string, string>,
  ): Promise<Record<string, string>> {
    const authHeaders = this.getAuthHeaders
      ? await this.getAuthHeaders(method, pathname, bodyObj)
      : {};
    return { ...(extra ?? {}), ...authHeaders };
  }

  /**
   * 底层 HTTP/2 请求：支持超时与 AbortSignal（abort 立即关闭流并抛 PIG_CANCELLED）。
   */
  public lastResponseTraceparent: string | null = null;

  request(
    method: string,
    path: string,
    body?: string,
    optsOrTimeout?: number | { timeoutMs?: number; signal?: AbortSignal; headers?: Record<string, string>; traceparent?: string },
  ): Promise<{ status: number; text: string; traceparent?: string }> {
    const opts =
      typeof optsOrTimeout === 'number' ? { timeoutMs: optsOrTimeout } : (optsOrTimeout ?? {});
    const timeoutMs = opts.timeoutMs ?? this.timeoutMs;
    const signal = opts.signal;

    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(new PigException('PIG_CANCELLED', `Request aborted before start: ${method} ${path}`, { retryable: false }));
        return;
      }

      let session: ClientHttp2Session;
      try {
        session = this.getSession();
      } catch (err) {
        reject(err);
        return;
      }

      const fullPath = this.basePath + path;
      const pathnameOnly = new URL(fullPath, this.origin).pathname;
      let bodyObj: unknown;
      if (body !== undefined) {
        try {
          bodyObj = JSON.parse(body);
        } catch {
          bodyObj = body;
        }
      }

      void this.buildAuthHeaders(method, pathnameOnly, bodyObj, opts.headers)
        .then((mergedHeaders) => {
          if (settled) return;
          if (signal?.aborted) {
            onAbort();
            return;
          }
          const headers: Record<string, string | number> = {
            [constants.HTTP2_HEADER_METHOD]: method,
            [constants.HTTP2_HEADER_PATH]: fullPath,
            accept: 'application/json',
            ...mergedHeaders,
          };
          headers['traceparent'] = opts.traceparent && isValidTraceparent(opts.traceparent)
            ? opts.traceparent
            : (typeof headers.traceparent === 'string' && isValidTraceparent(headers.traceparent)
              ? headers.traceparent
              : createTraceparent());
          if (body !== undefined) {
            headers['content-type'] = headers['content-type'] ?? 'application/json';
            headers['content-length'] = Buffer.byteLength(body);
          }
          const req = session.request(headers);
          this.activeStreams.add(req);
          status = 0;
          activeReq = req;

          const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            cleanupListeners();
            try {
              req.close(constants.NGHTTP2_CANCEL);
            } catch {
              /* ignore */
            }
            this.activeStreams.delete(req);
            reject(
              new PigException('PIG_TIMEOUT', `RPC request timed out after ${timeoutMs}ms`, {
                retryable: true,
              }),
            );
          }, timeoutMs);
          timer.unref?.();
          timerRef = timer;

          req.on('data', (chunk: Buffer) => chunks.push(Buffer.from(chunk)));
          req.on('response', (resHeaders) => {
            status = Number(resHeaders[constants.HTTP2_HEADER_STATUS] ?? 200);
            const tp = resHeaders['traceparent'];
            if (typeof tp === 'string' && tp) responseTraceparent = tp;
          });
          req.on('end', () => {
            finish(() => {
              if (status === 0) {
                reject(new PigException('PIG_UPSTREAM_ERROR', `HTTP/2 stream closed before response headers: ${method} ${path}`, { retryable: true }));
                return;
              }
              this.lastResponseTraceparent = responseTraceparent ?? null;
              resolve({ status, text: Buffer.concat(chunks).toString('utf8'), ...(responseTraceparent ? { traceparent: responseTraceparent } : {}) });
            });
          });
          req.on('error', (err) => {
            finish(() => {
              if (signal?.aborted || controllerAborted) {
                reject(new PigException('PIG_CANCELLED', `Request cancelled: ${(err as Error)?.message ?? 'aborted'}`, { retryable: false }));
              } else {
                reject(
                  new PigException('PIG_UPSTREAM_ERROR', `HTTP/2 request failed: ${(err as Error).message}`, {
                    retryable: true,
                    cause: err,
                  }),
                );
              }
            });
          });

          if (body !== undefined) req.write(body);
          req.end();
        })
        .catch((err) => {
          finish(() => reject(err));
        });

      let settled = false;
      let status = 0;
      let responseTraceparent: string | undefined;
      const chunks: Buffer[] = [];
      let timerRef: NodeJS.Timeout | undefined;
      let activeReq: ClientHttp2Stream | null = null;
      let controllerAborted = false;

      const cleanupListeners = () => {
        if (timerRef) clearTimeout(timerRef);
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        if (activeReq) this.activeStreams.delete(activeReq);
        fn();
      };
      const onAbort = () => {
        if (settled) return;
        controllerAborted = true;
        if (activeReq) {
          try {
            activeReq.close(constants.NGHTTP2_CANCEL);
          } catch {
            try {
              activeReq.destroy();
            } catch {
              /* ignore */
            }
          }
        }
        finish(() => reject(new PigException('PIG_CANCELLED', `Request aborted: ${method} ${path}`, { retryable: false })));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  private localCapabilities(): VersionHandshakeLike {
    return {
      nodeId: this.nodeId,
      supportedContractMajors: this.handshakeOpts.supportedContractMajors ?? [1],
      preferredMinor: this.handshakeOpts.preferredMinor ?? 0,
      encodings: this.handshakeOpts.encodings ?? ['json'],
      maxInlineBytes: this.handshakeOpts.maxInlineBytes ?? MAX_INLINE_BYTES,
      ...(this.handshakeOpts.supportedExtensions
        ? { supportedExtensions: this.handshakeOpts.supportedExtensions }
        : {}),
      ...(this.handshakeOpts.requiredExtensions
        ? { requiredExtensions: this.handshakeOpts.requiredExtensions }
        : {}),
    };
  }

  private emitAudit(entry: Record<string, unknown>): void {
    if (!this.onAudit) return;
    try {
      this.onAudit({ timestamp: new Date().toISOString(), ...entry });
    } catch {
      // 审计回调异常不影响协议本身
    }
  }

  /**
   * 执行握手版本协商：GET /v1/handshake 携带本地能力参数，并在本地再执行 negotiateVersion 双重确认。
   * 主版本无交集或 requiredExtensions 缺失抛 PIG_VERSION_INCOMPATIBLE。
   */
  async handshake(): Promise<Record<string, unknown>> {
    if (this.handshakeInFlight) return this.handshakeInFlight;
    this.handshakeInFlight = (async () => {
      const localCaps = this.localCapabilities();
      const majors = (localCaps.supportedContractMajors ?? [1]).join(',');
      const qs = new URLSearchParams({
        supportedContractMajors: majors,
        preferredMinor: String(localCaps.preferredMinor ?? 0),
        maxInlineBytes: String(localCaps.maxInlineBytes ?? MAX_INLINE_BYTES),
      });
      const supportedExts = Array.isArray(localCaps.supportedExtensions) ? (localCaps.supportedExtensions as string[]) : [];
      if (supportedExts.length > 0) {
        qs.set('supportedExtensions', supportedExts.join(','));
      }

      let res: { status: number; text: string };
      try {
        res = await this.request('GET', `/v1/handshake?${qs.toString()}`);
      } catch (err) {
        const pe = toPigException(err);
        this.emitAudit({ type: 'protocol.handshake.failed', event: 'protocol.handshake.failed', nodeId: this.nodeId, code: pe.code, message: pe.message });
        throw pe;
      }

      let body: Record<string, unknown> = {};
      try {
        body = res.text ? (JSON.parse(res.text) as Record<string, unknown>) : {};
      } catch {
        body = {};
      }

      if (res.status >= 400 || body.ok === false || (body.error && typeof body.error === 'object')) {
        const e = (body.error ?? body) as Record<string, unknown>;
        const code =
          typeof e.code === 'string'
            ? e.code
            : res.status === 426
              ? 'PIG_VERSION_INCOMPATIBLE'
              : res.status === 401
                ? 'PIG_UNAUTHENTICATED'
                : res.status === 403
                  ? 'PIG_FORBIDDEN'
                  : 'PIG_UPSTREAM_ERROR';
        const pe = new PigException(code, typeof e.message === 'string' ? e.message : `Handshake HTTP ${res.status}`, {
          retryable: Boolean(e.retryable),
        });
        this.emitAudit({ type: 'protocol.handshake.failed', event: 'protocol.handshake.failed', nodeId: this.nodeId, peerNodeId: body.nodeId, code: pe.code, message: pe.message });
        throw pe;
      }

      try {
        const neg = negotiateVersion(localCaps, body as VersionHandshakeLike, {
          requiredExtensions: this.handshakeOpts.requiredExtensions,
        });
        const serverWarnings = Array.isArray(body.downgradeWarnings)
          ? body.downgradeWarnings.filter((x): x is string => typeof x === 'string')
          : [];
        const warnings = Array.from(new Set([...serverWarnings, ...(neg.downgradeWarnings ?? [])]));
        this.negotiated = {
          contractVersion: neg.contractVersion,
          maxInlineBytes: neg.maxInlineBytes,
          downgradeWarnings: warnings,
        };
        this.emitAudit({
          type: 'protocol.handshake.negotiated',
          event: 'protocol.handshake.negotiated',
          nodeId: this.nodeId,
          peerNodeId: body.nodeId,
          contractVersion: neg.contractVersion,
          maxInlineBytes: neg.maxInlineBytes,
          downgradeWarnings: warnings,
        });
        return {
          ...body,
          negotiatedContractVersion: neg.contractVersion,
          maxInlineBytes: neg.maxInlineBytes,
          downgradeWarnings: warnings,
        };
      } catch (err) {
        const pe = toPigException(err);
        this.emitAudit({ type: 'protocol.handshake.failed', event: 'protocol.handshake.failed', nodeId: this.nodeId, peerNodeId: body.nodeId, code: pe.code, message: pe.message });
        throw pe;
      }
    })();
    try {
      return await this.handshakeInFlight;
    } finally {
      this.handshakeInFlight = null;
    }
  }

  private async ensureHandshake(): Promise<void> {
    if (!this.autoHandshake) return;
    if (this.negotiated) return;
    await this.handshake();
  }

  async rpc<T = unknown>(
    method: string,
    payload: unknown,
    opts?: RpcCallOptions,
  ): Promise<T> {
    if (opts?.signal?.aborted) {
      throw new PigException('PIG_CANCELLED', `RPC ${method} cancelled before send`, { retryable: false });
    }
    await this.ensureHandshake();

    let effectivePayload = payload;
    if (opts?.idempotencyKey !== undefined || opts?.fencingToken !== undefined) {
      const extraFields: Record<string, unknown> = {
        ...(opts.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
        ...(opts.fencingToken !== undefined ? { fencingToken: opts.fencingToken } : {}),
      };
      if (payload !== null && typeof payload === 'object' && !Array.isArray(payload)) {
        effectivePayload = { ...(payload as Record<string, unknown>), ...extraFields };
      }
    }

    assertInlineSize(effectivePayload, this.maxInlineBytes);

    const extraEnvelope: Record<string, unknown> = {
      ...(opts?.idempotencyKey !== undefined ? { idempotencyKey: opts.idempotencyKey } : {}),
      ...(opts?.fencingToken !== undefined ? { fencingToken: opts.fencingToken } : {}),
    };
    const bodyObj =
      opts?.envelope === false
        ? effectivePayload
        : makeEnvelope({
            kind: 'request',
            method,
            payload: effectivePayload,
            caller: { nodeId: this.nodeId },
            ...(opts?.timeoutMs ? { deadlineMs: Date.now() + opts.timeoutMs } : {}),
            extra: Object.keys(extraEnvelope).length > 0 ? extraEnvelope : undefined,
          });
    const bodyText = JSON.stringify(bodyObj ?? null);
    const extraHeaders: Record<string, string> = {
      'x-pig-max-inline-bytes': String(this.maxInlineBytes),
    };
    if (this.negotiated?.contractVersion) extraHeaders['x-pig-contract-version'] = this.negotiated.contractVersion;
    if (opts?.idempotencyKey !== undefined) extraHeaders['idempotency-key'] = opts.idempotencyKey;

    const res = await this.request(
      'POST',
      `/v1/rpc/${encodeURIComponent(method)}`,
      bodyText,
      { timeoutMs: opts?.timeoutMs, signal: opts?.signal, headers: extraHeaders, ...(opts?.traceparent ? { traceparent: opts.traceparent } : {}) },
    );

    let parsed: unknown;
    if (res.status >= 400 && !res.text.trim()) {
      throw new PigException(
        res.status === 401 ? 'PIG_UNAUTHENTICATED' : res.status === 403 ? 'PIG_FORBIDDEN' : res.status === 426 ? 'PIG_VERSION_INCOMPATIBLE' : 'PIG_UPSTREAM_ERROR',
        `Empty error response from RPC server (HTTP ${res.status})`,
        { retryable: false },
      );
    }
    try {
      parsed = res.text.length > 0 ? JSON.parse(res.text) : {};
    } catch {
      throw new PigException(
        res.status === 401 ? 'PIG_UNAUTHENTICATED' : res.status === 403 ? 'PIG_FORBIDDEN' : res.status === 426 ? 'PIG_VERSION_INCOMPATIBLE' : 'PIG_INTERNAL',
        `Non-JSON response from RPC server (HTTP ${res.status})`,
        { retryable: false },
      );
    }

    if (parsed !== null && typeof parsed === 'object') {
      const obj = parsed as Record<string, unknown>;
      if (obj.ok === false || (obj.error && typeof obj.error === 'object' && obj.ok !== true)) {
        const e = ((obj.error as Record<string, unknown>) ?? obj) as Record<string, unknown>;
        throw new PigException(
          typeof e.code === 'string' ? e.code : 'PIG_INTERNAL',
          typeof e.message === 'string' ? e.message : 'Remote RPC failed',
          {
            retryable: Boolean(e.retryable),
            ...(typeof e.retryAfterMs === 'number' ? { retryAfterMs: e.retryAfterMs } : {}),
            ...(typeof e.detailsRef === 'string' ? { detailsRef: e.detailsRef } : {}),
            ...(e.details !== undefined && typeof e.details === 'object' ? { details: e.details as Record<string, unknown> } : {}),
            ...(Array.isArray(e.fieldViolations)
              ? { fieldViolations: e.fieldViolations as never }
              : {}),
          },
        );
      }
      if (obj.ok === true) {
        return obj.result as T;
      }
      if (obj.kind === 'response' && 'payload' in obj) {
        return obj.payload as T;
      }
    }
    if (res.status >= 400) {
      throw new PigException('PIG_INTERNAL', `HTTP ${res.status} error from RPC server`, {
        retryable: false,
      });
    }
    return parsed as T;
  }

  /**
   * 订阅 SSE 流：心跳注释帧不触发 onChunk；解析 id: 记录 lastReceivedChunkSeq。
   * 断流按指数退避自动重连并携带 lastSeq 与 lastReceivedChunkSeq 参数；
   * 收到 PIG_RESYNC_REQUIRED（SSE error 帧或 409 HTTP）触发 onResyncRequired 并停止盲目续传。
   */
  subscribeSSE(
    path: string,
    onChunkOrOpts: ((data: unknown) => void) | ({ onChunk?: (data: unknown) => void; onError?: (err: unknown) => void } & SseSubscribeOptions),
    onError?: ((err: unknown) => void) | SseSubscribeOptions,
    optsArg?: SseSubscribeOptions,
  ): SseSubscription {
    let onChunk: (data: unknown) => void;
    let errCb: ((err: unknown) => void) | undefined;
    let opts: SseSubscribeOptions;
    if (typeof onChunkOrOpts === 'function') {
      onChunk = onChunkOrOpts;
      if (onError && typeof onError === 'object') {
        opts = onError;
        errCb = undefined;
      } else {
        opts = optsArg ?? {};
        errCb = onError as ((err: unknown) => void) | undefined;
      }
    } else {
      onChunk = onChunkOrOpts.onChunk ?? (() => undefined);
      errCb = onChunkOrOpts.onError;
      opts = { ...onChunkOrOpts, ...onChunkOrOpts };
    }

    const basePathOnly = path.startsWith('/') ? path : `/v1/stream/${encodeURIComponent(path)}`;
    let lastSeq = opts.lastSeq ?? opts.lastReceivedChunkSeq;
    if (lastSeq === undefined) {
      try {
        const u0 = new URL(basePathOnly, this.origin);
        lastSeq = Number(u0.searchParams.get('lastSeq') ?? u0.searchParams.get('lastReceivedChunkSeq') ?? 0) || 0;
      } catch {
        lastSeq = 0;
      }
    }
    let lastReceivedSeq = lastSeq || 0;
    let highestDeliveredSeq = lastReceivedSeq - 1;

    const autoReconnect = opts.autoReconnect ?? true;
    const baseDelayMs = Math.max(10, opts.reconnectDelayMs ?? 500);
    const maxDelayMs = Math.max(baseDelayMs, opts.maxReconnectDelayMs ?? 10_000);
    const maxAttempts = opts.maxReconnectAttempts ?? Number.POSITIVE_INFINITY;

    let currentStream: ClientHttp2Stream | null = null;
    let stopped = false;
    let resyncFired = false;
    let reconnectTimer: NodeJS.Timeout | null = null;
    let reconnectAttempt = 0;
    let externalAbortCleanup: (() => void) | null = null;

    const handle = (() => {
      stopped = true;
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      externalAbortCleanup?.();
      if (currentStream) {
        this.activeStreams.delete(currentStream);
        try {
          currentStream.close(constants.NGHTTP2_CANCEL);
        } catch {
          try {
            currentStream.destroy();
          } catch {
            /* ignore */
          }
        }
        currentStream = null;
      }
    }) as SseSubscription;
    handle.close = handle;
    Object.defineProperty(handle, 'lastReceivedChunkSeq', {
      get: () => lastReceivedSeq,
      enumerable: true,
    });

    const fireResync = (info: Record<string, unknown>) => {
      if (resyncFired || stopped) return;
      resyncFired = true;
      try {
        opts.onResyncRequired?.(info);
      } finally {
        // 停止盲目续传并关闭当前流
        handle.close();
      }
    };

    const scheduleReconnect = () => {
      if (stopped || resyncFired || !autoReconnect || reconnectTimer) return;
      if (reconnectAttempt >= maxAttempts) return;
      const delay = Math.min(maxDelayMs, Math.round(baseDelayMs * 2 ** Math.min(reconnectAttempt, 10)));
      reconnectAttempt += 1;
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        if (!stopped) openConnection();
      }, delay);
      reconnectTimer.unref?.();
    };

    const openConnection = () => {
      if (stopped || this.closed) return;
      const u = new URL(basePathOnly, this.origin);
      if (lastReceivedSeq > 0) {
        u.searchParams.set('lastSeq', String(lastReceivedSeq));
        u.searchParams.set('lastReceivedChunkSeq', String(lastReceivedSeq));
      }
      const reqPathAndQuery = u.pathname + u.search;
      const pathnameOnly = u.pathname;

      void this.buildAuthHeaders('GET', pathnameOnly, undefined)
        .then((authHeaders) => {
          if (stopped || this.closed) return;
          let session: ClientHttp2Session;
          try {
            session = this.getSession();
          } catch (err) {
            errCb?.(err);
            return;
          }
          let s: ClientHttp2Stream;
          try {
            s = session.request({
              [constants.HTTP2_HEADER_METHOD]: 'GET',
              [constants.HTTP2_HEADER_PATH]: this.basePath + reqPathAndQuery,
              accept: 'text/event-stream',
              ...authHeaders,
            });
          } catch (err) {
            errCb?.(err);
            scheduleReconnect();
            return;
          }
          currentStream = s;
          this.activeStreams.add(s);
          let buffer = '';
          let status = 0;
          let httpErrorBody = '';
          let sawEnd = false;

          s.on('response', (headers) => {
            status = Number(headers[constants.HTTP2_HEADER_STATUS] ?? 200);
            if (status === 200) {
              reconnectAttempt = 0;
              opts.onOpen?.();
            }
          });
          s.setEncoding('utf8');
          s.on('data', (chunk: string) => {
            if (stopped) return;
            if (status >= 400) {
              httpErrorBody += chunk;
              return;
            }
            buffer += chunk.replace(/\r\n/g, '\n');
            let idx: number;
            while ((idx = buffer.indexOf('\n\n')) !== -1) {
              const block = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 2);
              const dataLines: string[] = [];
              let eventName = '';
              let idVal = '';
              for (const line of block.split('\n')) {
                if (line.startsWith(':') || line.trim() === '') continue;
                if (line.startsWith('event:')) {
                  eventName = line.slice(6).trim();
                } else if (line.startsWith('id:')) {
                  const v = line.slice(3);
                  idVal = v.startsWith(' ') ? v.slice(1) : v;
                } else if (line.startsWith('data:')) {
                  const value = line.slice(5);
                  dataLines.push(value.startsWith(' ') ? value.slice(1) : value);
                }
              }
              if (dataLines.length === 0) continue;
              const raw = dataLines.join('\n');
              let parsed: unknown = raw;
              try {
                parsed = JSON.parse(raw);
              } catch {
                /* 非 JSON 帧保留字符串 */
              }

              const pObj = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
              const nestedErr = pObj.error && typeof pObj.error === 'object' ? (pObj.error as Record<string, unknown>) : undefined;
              const code =
                (typeof pObj.code === 'string' ? pObj.code : undefined) ??
                (typeof nestedErr?.code === 'string' ? nestedErr.code : undefined);
              if (
                code === 'PIG_RESYNC_REQUIRED' ||
                pObj.resync_required === true ||
                nestedErr?.resync_required === true
              ) {
                fireResync({ ...pObj, code: code ?? 'PIG_RESYNC_REQUIRED', streamId: basePathOnly });
                return;
              }

              // id: 支持 `<streamId>:<seq>` 或纯数字 `<seq>`
              let seqFromId: number | undefined;
              if (idVal) {
                const tail = idVal.includes(':') ? idVal.slice(idVal.lastIndexOf(':') + 1) : idVal;
                const n = Number(tail);
                if (Number.isFinite(n)) seqFromId = n;
              }
              const chunkSeq = typeof pObj.chunkSeq === 'number' && Number.isFinite(pObj.chunkSeq) ? pObj.chunkSeq : undefined;
              const seq = seqFromId ?? chunkSeq;
              if (seq !== undefined) {
                if (seq <= highestDeliveredSeq) continue;
                highestDeliveredSeq = seq;
                if (seq > lastReceivedSeq) lastReceivedSeq = seq;
              }

              if (eventName === 'error') {
                const pe = new PigException(code ?? 'PIG_UPSTREAM_ERROR', String(pObj.message ?? 'SSE error frame'), { retryable: true });
                if (opts.onResyncRequired) errCb?.(pe);
                else onChunk(parsed);
                continue;
              }

              try {
                onChunk(parsed);
              } catch (err) {
                errCb?.(err);
              }
            }
          });
          s.on('end', () => {
            sawEnd = true;
          });
          s.on('error', (err) => {
            if (stopped) return;
            if (!autoReconnect) errCb?.(err);
            else scheduleReconnect();
          });
          s.on('close', () => {
            this.activeStreams.delete(s);
            if (stopped) return;
            if (status >= 400) {
              let errJson: Record<string, unknown> = {};
              try {
                errJson = JSON.parse(httpErrorBody || '{}') as Record<string, unknown>;
              } catch {
                errJson = {};
              }
              const eObj = errJson.error && typeof errJson.error === 'object' ? (errJson.error as Record<string, unknown>) : errJson;
              const code = typeof eObj.code === 'string' ? eObj.code : undefined;
              if (code === 'PIG_RESYNC_REQUIRED' || eObj.resync_required === true || status === 409 && code === 'PIG_RESYNC_REQUIRED') {
                fireResync({ ...eObj, code: 'PIG_RESYNC_REQUIRED' });
                return;
              }
              errCb?.(
                new PigException(
                  code ?? (status === 401 ? 'PIG_UNAUTHENTICATED' : status === 403 ? 'PIG_FORBIDDEN' : 'PIG_UPSTREAM_ERROR'),
                  String(eObj.message ?? `SSE HTTP status ${status}`),
                  { retryable: status >= 500 },
                ),
              );
              if (status < 500) return; // 401/403 等客户端错误不盲目重连
            } else if (!sawEnd && !autoReconnect) {
              errCb?.(new PigException('PIG_UPSTREAM_ERROR', 'SSE stream closed unexpectedly', { retryable: true }));
            }
            scheduleReconnect();
          });
          s.end();
        })
        .catch((err) => {
          if (!stopped) errCb?.(err);
        });
    };

    if (opts.signal) {
      if (opts.signal.aborted) {
        queueMicrotask(() => handle.close());
      } else {
        const onAbort = () => handle.close();
        opts.signal.addEventListener('abort', onAbort, { once: true });
        externalAbortCleanup = () => opts.signal?.removeEventListener('abort', onAbort);
      }
    }

    try {
      openConnection();
    } catch (err) {
      queueMicrotask(() => errCb?.(err));
    }

    return handle;
  }

  close(): void {
    this.closed = true;
    for (const s of this.activeStreams) {
      try {
        s.destroy();
      } catch {
        /* ignore */
      }
    }
    this.activeStreams.clear();
    if (this.session) {
      try {
        this.session.destroy();
      } catch {
        /* ignore */
      }
      this.session = null;
    }
  }
}
