import { createServer, createSecureServer } from 'node:http2';
import type {
  Http2Server,
  Http2ServerRequest,
  Http2ServerResponse,
  Http2Session,
  IncomingHttpHeaders,
} from 'node:http2';
import { PigException, toPigException, childTraceparent } from '@pig/contract';
import { MAX_INLINE_BYTES, assertInlineSize, makeEnvelope, negotiateVersion } from './version.js';
import type { VersionHandshakeLike } from './version.js';

export const HEARTBEAT_INTERVAL_MS = 15_000;
const MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface H2ServerTlsOptions {
  key: string | Buffer;
  cert: string | Buffer;
  ca?: string | Buffer | Array<string | Buffer>;
  requestCert?: boolean;
  rejectUnauthorized?: boolean;
  [key: string]: unknown;
}

export interface H2RequestAuthInfo {
  method: string;
  /** 原始 URL（含 query）。 */
  url: string;
  /** 不含 query 的 pathname（与 signRequestHeaders 的 urlPath 约定一致）。 */
  pathname: string;
  headers: IncomingHttpHeaders | Record<string, string | string[] | undefined>;
  remoteAddress?: string;
  /** 原始请求体字符串（验签 body hash 时优先使用，避免重新序列化差异）。 */
  rawBody?: string;
  isLoopback: boolean;
}

export interface H2VerifyRequestResult {
  ok: boolean;
  nodeId?: string;
  reason?: string;
}

export type H2VerifyRequestFn = (
  req: H2RequestAuthInfo,
  body: unknown,
  parsedEnvelope: unknown,
) => H2VerifyRequestResult | Promise<H2VerifyRequestResult>;

export interface H2RpcHandlerContext {
  signal: AbortSignal;
  authenticatedNodeId?: string;
  callerNodeId?: string;
  remoteAddress?: string;
  envelope?: unknown;
  [key: string]: unknown;
}

export type H2RpcHandler = (
  method: string,
  payload: unknown,
  ctx?: H2RpcHandlerContext,
) => Promise<unknown> | unknown;

export interface H2StreamSource {
  subscribe: (
    streamId: string,
    lastSeq: number,
    emit: (chunk: unknown) => void,
    opts?: { signal?: AbortSignal; taskId?: string },
  ) => (() => void) | Promise<(() => void) | void> | void;
  getSnapshot?: (taskId: string) => unknown | Promise<unknown>;
}

export interface H2CancelInfo {
  taskId?: string;
  attemptId?: string;
  fencingToken?: number | string;
  reason?: string;
  source: 'rpc_cancel' | 'stream_close' | 'shutdown';
  authenticatedNodeId?: string;
  signal?: AbortSignal;
}

export interface H2RpcServerOptions {
  nodeId?: string;
  host?: string;
  port?: number;
  /** 主 RPC handler；第三参同时携带旧 envelope 字段（caller/kind/...）与 ctx.signal/authenticatedNodeId，向后兼容。 */
  handler?: H2RpcHandler;
  /** 与 handler 等价的别名（二选一传入即可；同时给出时优先 handler）。 */
  onRpc?: H2RpcHandler;
  handshakeInfo?: Record<string, unknown>;
  onIngestEvents?: (
    events: unknown[],
    opts?: { consumerId?: string; authenticatedNodeId?: string; headers?: IncomingHttpHeaders },
  ) => { deliveredEventIds: string[]; ok?: boolean } | Promise<{ deliveredEventIds: string[]; ok?: boolean }>;
  /** 心跳间隔（默认 15000ms；测试可注入更短间隔验证真实心跳帧）。 */
  heartbeatMs?: number;
  /** TLS 配置：提供时使用 node:http2 createSecureServer (HTTPS/HTTP2)。 */
  tls?: H2ServerTlsOptions;
  /**
   * 非 loopback 监听地址是否允许明文 h2c：默认拒绝启动。
   * 显式设为 true 时允许启动，但非 loopback 请求仍强制 requireAuth 验签。
   */
  allowPlaintextH2C?: boolean;
  /** 请求认证钩子（非 loopback 默认强制；loopback 默认豁免但提供签名头时会尝试验签）。 */
  verifyRequest?: H2VerifyRequestFn;
  /** 强制所有非豁免路径（含 loopback）都经过 verifyRequest；默认非 loopback 强制、loopback 不强制。 */
  requireAuth?: boolean;
  /** 非 loopback 也豁免认证的路径（支持 '*' 后缀前缀匹配，如 '/v1/remote/pair/*'）。 */
  authExemptPaths?: string[];
  maxInlineBytes?: number;
  preferredMinor?: number;
  supportedContractMajors?: number[];
  supportedExtensions?: string[];
  streamSource?: H2StreamSource;
  onStreamSubscribe?: H2StreamSource['subscribe'];
  /** 本地内存环形流缓冲窗口大小（默认 2000 条）。 */
  streamBufferSize?: number;
  onCancel?: (taskId: string, info: H2CancelInfo) => void | Promise<void>;
  onResumeStream?: (payload: unknown, ctx: H2RpcHandlerContext) => unknown | Promise<unknown>;
}

interface SseClient {
  streamId: string;
  res: {
    write: (s: string) => boolean;
    end: () => void;
    writeHead: (code: number, h: Record<string, string>) => unknown;
  };
  lastSeq: number;
  usesSource: boolean;
}

/**
 * HTTP 状态码映射（PigError.code → HTTP status）。
 */
export function httpStatusForPigCode(code: string): number {
  switch (code) {
    case 'PIG_INVALID_ARGUMENT':
    case 'PIG_SCHEMA_MISMATCH':
      return 400;
    case 'PIG_UNAUTHENTICATED':
      return 401;
    case 'PIG_FORBIDDEN':
      return 403;
    case 'PIG_NOT_FOUND':
      return 404;
    case 'PIG_VERSION_INCOMPATIBLE':
      return 426;
    case 'PIG_PRECONDITION_FAILED':
    case 'PIG_CONFLICT':
    case 'PIG_LEASE_LOST':
    case 'PIG_RESYNC_REQUIRED':
      return 409;
    case 'PIG_RESOURCE_EXHAUSTED':
      return 413;
    case 'PIG_RATE_LIMITED':
      return 429;
    case 'PIG_CANCELLED':
      return 499;
    case 'PIG_TIMEOUT':
      return 504;
    case 'PIG_CAPABILITY_UNAVAILABLE':
    case 'PIG_UPSTREAM_ERROR':
    case 'PIG_ENERGY_CONSTRAINT':
      return 503;
    default:
      return 500;
  }
}

export function isLoopbackAddress(addr?: string | null): boolean {
  if (!addr) return false;
  const s = addr.toLowerCase().trim();
  if (s === 'localhost' || s === '::1' || s === '0:0:0:0:0:0:0:1') return true;
  if (s.startsWith('127.') || s.startsWith('::ffff:127.')) return true;
  return false;
}

function extractAuthorityHostname(headers: IncomingHttpHeaders | Record<string, unknown>): string | undefined {
  const raw = (headers[':authority'] ?? headers.host) as string | string[] | undefined;
  const val = Array.isArray(raw) ? raw[0] : raw;
  if (!val) return undefined;
  if (val.startsWith('[')) {
    const end = val.indexOf(']');
    return end > 0 ? val.slice(1, end) : val;
  }
  const colon = val.indexOf(':');
  return colon >= 0 ? val.slice(0, colon) : val;
}

function pathMatchesExempt(exempt: string[] | undefined, pathname: string): boolean {
  if (!exempt || exempt.length === 0) return false;
  for (const p of exempt) {
    if (p === '*' || p === pathname) return true;
    if (p.endsWith('*') && pathname.startsWith(p.slice(0, -1))) return true;
  }
  return false;
}

/**
 * L2 RPC + 事件接收 + SSE 服务端（HTTPS/HTTP2 或 loopback/显式允许的 h2c）。
 *
 * 统一 RPC 约定：
 *  - POST /v1/rpc/<method> 请求体支持 PigEnvelope（取 .payload 为载荷并校验协商后的内联上限）或直接 JSON body。
 *  - 成功：HTTP 200 `{ ok: true, result }`
 *  - 失败：对应 HTTP 状态码 `{ ok: false, error: PigError }`
 *  - 非 loopback 默认强制 verifyRequest；handler 第三参同时含 envelope 字段与 { signal, authenticatedNodeId }。
 */
export class H2RpcServer {
  private readonly traceByResponse = new WeakMap<object, string>();
  readonly nodeId: string;
  readonly host: string;
  private readonly portOpt: number;
  private readonly handler?: H2RpcHandler;
  private readonly onRpc?: H2RpcHandler;
  private readonly handshakeInfo: Record<string, unknown>;
  private readonly onIngestEvents?: H2RpcServerOptions['onIngestEvents'];
  private readonly heartbeatMs: number;
  private readonly tls?: H2ServerTlsOptions;
  private readonly allowPlaintextH2C: boolean;
  private readonly verifyRequest?: H2VerifyRequestFn;
  private readonly requireAuthOpt?: boolean;
  private readonly authExemptPaths?: string[];
  private readonly maxInlineBytesOpt: number;
  private readonly preferredMinorOpt: number;
  private readonly supportedMajorsOpt: number[];
  private readonly supportedExtensionsOpt?: string[];
  private readonly streamSource?: H2StreamSource;
  private readonly streamBufferSize: number;
  private readonly onCancel?: H2RpcServerOptions['onCancel'];
  private readonly onResumeStream?: H2RpcServerOptions['onResumeStream'];

  private server?: Http2Server;
  private heartbeatTimer?: NodeJS.Timeout;
  private readonly sessions = new Set<Http2Session>();
  private readonly sseClients = new Map<string, Set<SseClient>>();
  private readonly streamSeq = new Map<string, number>();
  private readonly streamHistory = new Map<string, Array<{ seq: number; frame: string }>>();
  private readonly rpcHandlers = new Map<string, H2RpcHandler>();
  private readonly activeControllers = new Map<string, { controller: AbortController; taskId?: string }>();
  private activeRpcSeq = 0;
  private startPromise?: Promise<{ host: string; port: number; url: string }>;

  constructor(opts: H2RpcServerOptions) {
    this.nodeId = opts.nodeId ?? `node-${Math.random().toString(36).slice(2, 10)}`;
    this.host = opts.host ?? '127.0.0.1';
    this.portOpt = opts.port ?? 0;
    this.handler = opts.handler;
    this.onRpc = opts.onRpc;
    this.handshakeInfo = opts.handshakeInfo ?? {};
    this.onIngestEvents = opts.onIngestEvents;
    this.heartbeatMs = opts.heartbeatMs ?? HEARTBEAT_INTERVAL_MS;
    this.tls = opts.tls;
    this.allowPlaintextH2C = opts.allowPlaintextH2C ?? false;
    this.verifyRequest = opts.verifyRequest;
    this.requireAuthOpt = opts.requireAuth;
    this.authExemptPaths = opts.authExemptPaths;
    this.maxInlineBytesOpt = opts.maxInlineBytes ?? Number(this.handshakeInfo.maxInlineBytes ?? MAX_INLINE_BYTES);
    this.preferredMinorOpt = opts.preferredMinor ?? Number(this.handshakeInfo.preferredMinor ?? 0);
    this.supportedMajorsOpt =
      opts.supportedContractMajors ??
      (Array.isArray(this.handshakeInfo.supportedContractMajors)
        ? (this.handshakeInfo.supportedContractMajors as number[])
        : [1]);
    this.supportedExtensionsOpt =
      opts.supportedExtensions ??
      (Array.isArray(this.handshakeInfo.supportedExtensions)
        ? (this.handshakeInfo.supportedExtensions as string[])
        : undefined);
    this.streamSource = opts.streamSource ??
      (opts.onStreamSubscribe ? { subscribe: opts.onStreamSubscribe } : undefined);
    this.streamBufferSize = Math.max(1, Math.floor(opts.streamBufferSize ?? 2000));
    this.onCancel = opts.onCancel;
    this.onResumeStream = opts.onResumeStream;
  }

  /** 注册指定 RPC method 的处理器（如 cancel、task.resumeStream 或业务路由映射）。 */
  registerRpc(method: string, fn: H2RpcHandler): () => void {
    this.rpcHandlers.set(method, fn);
    return () => {
      if (this.rpcHandlers.get(method) === fn) this.rpcHandlers.delete(method);
    };
  }

  async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.startPromise) return this.startPromise;
    const hostLoopback = isLoopbackAddress(this.host);
    if (!this.tls && !hostLoopback && !this.allowPlaintextH2C) {
      throw new PigException(
        'PIG_UNAUTHENTICATED',
        `Refusing plaintext h2c on non-loopback host ${this.host}: configure tls or explicitly set allowPlaintextH2C:true (non-loopback requests still require verifyRequest)`,
        { retryable: false },
      );
    }

    this.startPromise = new Promise((resolve, reject) => {
      const onReq = (req: Http2ServerRequest, res: Http2ServerResponse) => {
        const rawTp = req.headers['traceparent'];
        this.traceByResponse.set(res, childTraceparent(typeof rawTp === 'string' ? rawTp : undefined));
        void this.onRequest(req, res).catch((err) => {
          const pe = toPigException(err);
          if (!res.headersSent) {
            this.writeJson(res, httpStatusForPigCode(pe.code), {
              ok: false,
              error: this.toErrorJson(pe),
            });
          } else {
            try {
              res.end();
            } catch {
              /* ignore */
            }
          }
        });
      };
      const server = (this.tls
        ? createSecureServer(this.tls as never, onReq)
        : createServer(onReq)) as unknown as Http2Server;
      this.server = server;
      let listening = false;
      server.on('session', (session) => {
        this.sessions.add(session);
        session.on('close', () => this.sessions.delete(session));
        session.on('error', () => undefined);
      });
      server.on('sessionError', () => undefined);
      server.on('streamError', () => undefined);
      server.on('error', (err) => {
        if (!listening) {
          this.startPromise = undefined;
          reject(err);
        }
      });

      this.heartbeatTimer = setInterval(() => {
        for (const set of this.sseClients.values()) {
          for (const client of set) {
            try {
              client.res.write(': ping\n\n');
            } catch {
              /* ignore broken pipe */
            }
          }
        }
      }, this.heartbeatMs);
      this.heartbeatTimer.unref();

      server.listen(this.portOpt, this.host, () => {
        listening = true;
        const addr = server.address();
        const port = typeof addr === 'object' && addr !== null ? addr.port : this.portOpt;
        resolve({ host: this.host, port, url: `${this.tls ? 'https' : 'http'}://${this.host}:${port}` });
      });
    });
    return this.startPromise;
  }

  async stop(): Promise<void> {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = undefined;
    }
    for (const active of this.activeControllers.values()) {
      try {
        active.controller.abort();
      } catch {
        /* ignore */
      }
    }
    this.activeControllers.clear();
    for (const set of this.sseClients.values()) {
      for (const client of set) {
        try {
          client.res.end();
        } catch {
          /* ignore */
        }
      }
    }
    this.sseClients.clear();

    const server = this.server;
    if (!server) return;
    const closed = new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    for (const session of this.sessions) {
      try {
        session.destroy();
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
    try {
      (server as unknown as { closeAllConnections?: () => void }).closeAllConnections?.();
    } catch {
      /* ignore */
    }
    await closed;
    this.server = undefined;
    this.startPromise = undefined;
  }

  private buildSseHeaders(): Record<string, string> {
    return {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache',
    };
  }

  private writeSseResyncFrame(
    res: { write: (s: string) => boolean; end: () => void; writeHead: (code: number, h: Record<string, string>) => unknown },
    streamId: string,
    lastSeq: number,
    message = 'Stream resume position outside available buffer window',
  ): void {
    res.writeHead(200, this.buildSseHeaders());
    const payload = {
      code: 'PIG_RESYNC_REQUIRED',
      resync_required: true,
      message,
      streamId,
      lastSeq,
    };
    res.write(`event: error\ndata: ${JSON.stringify(payload)}\n\n`);
    res.end();
  }

  /**
   * 打开一个 SSE 流并加入 streamId 广播组；每 15s（可配置）发送 `: ping\n\n` 心跳。
   * 若配置了 streamSource，直接从真实流源订阅并支持断流 lastSeq 补推与窗口越界 PIG_RESYNC_REQUIRED。
   */
  async openSseStream(
    streamId: string,
    req: { on: (ev: string, cb: () => void) => unknown; url?: string; headers?: Record<string, unknown>; stream?: { rstCode?: number } },
    res: {
      write: (s: string) => boolean;
      end: (body?: string) => void;
      writeHead: (code: number, h: Record<string, string>) => unknown;
      on?: (ev: string, cb: () => void) => unknown;
      writableEnded?: boolean;
    },
  ): Promise<void> {
    let lastSeq = 0;
    try {
      const u = new URL(req.url ?? '/', 'http://127.0.0.1');
      const rawLast = u.searchParams.get('lastSeq') ?? u.searchParams.get('lastReceivedChunkSeq');
      if (rawLast !== null && rawLast !== '') lastSeq = Number(rawLast) || 0;
      if (lastSeq === 0 && req.headers) {
        const h = (req.headers['last-event-id'] ?? req.headers['Last-Event-ID']) as string | undefined;
        if (h) {
          const tail = h.includes(':') ? h.slice(h.lastIndexOf(':') + 1) : h;
          lastSeq = Number(tail) || 0;
        }
      }
    } catch {
      /* ignore */
    }

    let closed = false;
    const subAc = new AbortController();
    let unsub: (() => void) | null = null;
    let ready = false;
    const pendingWrites: string[] = [];

    const rawWrite = (frame: string): boolean => {
      if (closed) return false;
      try {
        return res.write(frame);
      } catch {
        return false;
      }
    };

    const client: SseClient = {
      streamId,
      res: {
        write: rawWrite,
        end: () => {
          try {
            res.end();
          } catch {
            /* ignore */
          }
        },
        writeHead: (code, h) => res.writeHead(code, h),
      },
      lastSeq,
      usesSource: Boolean(this.streamSource),
    };

    const set = this.sseClients.get(streamId) ?? new Set<SseClient>();
    if (!this.sseClients.has(streamId)) this.sseClients.set(streamId, set);

    const cleanup = () => {
      if (closed) return;
      closed = true;
      try {
        subAc.abort();
      } catch {
        /* ignore */
      }
      if (unsub) {
        try {
          unsub();
        } catch {
          /* ignore */
        }
        unsub = null;
      }
      const current = this.sseClients.get(streamId);
      current?.delete(client);
      if (current && current.size === 0) this.sseClients.delete(streamId);
    };
    req.on('close', cleanup);
    res.on?.('close', cleanup);

    const emitLive = (chunk: unknown) => {
      if (closed) return;
      const seqFromChunk =
        chunk && typeof chunk === 'object' && typeof (chunk as { chunkSeq?: unknown }).chunkSeq === 'number'
          ? Number((chunk as { chunkSeq: number }).chunkSeq)
          : null;
      const seq = seqFromChunk !== null && seqFromChunk > 0
        ? seqFromChunk
        : (this.streamSeq.get(streamId) ?? 0) + 1;
      this.streamSeq.set(streamId, Math.max(this.streamSeq.get(streamId) ?? 0, seq));
      const data = JSON.stringify(chunk === undefined ? null : chunk);
      const frame = `id: ${streamId}:${seq}\nevent: pig.chunk\ndata: ${data}\n\n`;
      this.recordHistory(streamId, seq, frame);
      client.lastSeq = Math.max(client.lastSeq, seq);
      if (ready) rawWrite(frame);
      else pendingWrites.push(frame);
    };

    if (this.streamSource) {
      try {
        const subResult = this.streamSource.subscribe(streamId, lastSeq, emitLive, {
          signal: subAc.signal,
          taskId: streamId.split(':')[0],
        });
        const resolved = subResult && typeof (subResult as Promise<unknown>).then === 'function'
          ? await subResult
          : subResult;
        if (closed) {
          if (typeof resolved === 'function') {
            try {
              (resolved as () => void)();
            } catch {
              /* ignore */
            }
          }
          return;
        }
        unsub = typeof resolved === 'function' ? (resolved as () => void) : null;
      } catch (err) {
        const pe = toPigException(err);
        if (pe.code === 'PIG_RESYNC_REQUIRED') {
          this.writeSseResyncFrame(res, streamId, lastSeq, pe.message);
          cleanup();
          return;
        }
        res.writeHead(httpStatusForPigCode(pe.code), { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: this.toErrorJson(pe) }));
        cleanup();
        return;
      }
    } else {
      // 内存环形缓冲：先检查回放窗口越界
      const history = this.streamHistory.get(streamId) ?? [];
      const currentSeq = this.streamSeq.get(streamId) ?? 0;
      const oldestSeq = history.length > 0 ? history[0]!.seq : currentSeq + 1;
      if (lastSeq > 0 && ((history.length > 0 && lastSeq < oldestSeq - 1) || (history.length === 0 && lastSeq < currentSeq))) {
        this.writeSseResyncFrame(res, streamId, lastSeq);
        cleanup();
        return;
      }
      for (const item of history) {
        if (item.seq > lastSeq) pendingWrites.push(item.frame);
      }
    }

    set.add(client);
    res.writeHead(200, this.buildSseHeaders());
    rawWrite(': connected\n\n');
    for (const frame of pendingWrites.splice(0)) rawWrite(frame);
    ready = true;
  }

  private recordHistory(streamId: string, seq: number, frame: string): void {
    let history = this.streamHistory.get(streamId);
    if (!history) {
      history = [];
      this.streamHistory.set(streamId, history);
    }
    // 避免重复 seq 在环形缓冲重复占位
    if (history.length > 0 && history[history.length - 1]!.seq === seq) return;
    history.push({ seq, frame });
    if (history.length > this.streamBufferSize) history.shift();
  }

  /**
   * 向指定 streamId 的所有活跃 SSE 客户端广播 pig.chunk 帧，并写入环形历史缓冲。
   */
  pushStreamChunk(streamId: string, chunk: unknown): void {
    const seqFromChunk =
      chunk && typeof chunk === 'object' && typeof (chunk as { chunkSeq?: unknown }).chunkSeq === 'number'
        ? Number((chunk as { chunkSeq: number }).chunkSeq)
        : null;
    const seq = seqFromChunk !== null && seqFromChunk > 0
      ? seqFromChunk
      : (this.streamSeq.get(streamId) ?? 0) + 1;
    this.streamSeq.set(streamId, Math.max(this.streamSeq.get(streamId) ?? 0, seq));
    const data = JSON.stringify(chunk === undefined ? null : chunk);
    const frame = `id: ${streamId}:${seq}\nevent: pig.chunk\ndata: ${data}\n\n`;
    this.recordHistory(streamId, seq, frame);

    const set = this.sseClients.get(streamId);
    if (!set) return;
    for (const client of set) {
      // 通过 streamSource 直连的客户端已由 subscribe emit 收到帧，避免重复写
      if (client.usesSource) continue;
      try {
        client.res.write(frame);
        client.lastSeq = seq;
      } catch {
        /* ignore broken pipe */
      }
    }
  }

  private writeJson(
    res: { writeHead: (code: number, h: Record<string, string>) => unknown; end: (body: string) => unknown; headersSent?: boolean },
    status: number,
    body: unknown,
  ): void {
    if (res.headersSent) {
      try {
        (res as unknown as { end: () => void }).end();
      } catch {
        /* ignore */
      }
      return;
    }
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', traceparent: this.traceByResponse.get(res as object) ?? childTraceparent(undefined) });
    res.end(JSON.stringify(body));
  }

  private toErrorJson(pe: PigException): Record<string, unknown> {
    const err = pe as PigException & { toPigError?: () => Record<string, unknown> };
    if (typeof err.toPigError === 'function') return err.toPigError();
    return {
      code: pe.code,
      message: pe.message,
      retryable: Boolean((pe as unknown as { retryable?: boolean }).retryable),
    };
  }

  private readBody(req: { on: (ev: string, cb: (arg?: any) => void) => unknown }): Promise<{ text: string; tooLarge: boolean }> {
    return new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      let tooLarge = false;
      req.on('data', (chunk: Buffer | string) => {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        size += buf.length;
        if (size > MAX_BODY_BYTES) {
          tooLarge = true;
        } else if (!tooLarge) {
          chunks.push(buf);
        }
      });
      req.on('end', () => resolve({ text: Buffer.concat(chunks).toString('utf8'), tooLarge }));
      req.on('error', reject);
    });
  }

  private serverCapabilities(): Record<string, unknown> {
    return {
      nodeId: this.nodeId,
      supportedContractMajors: this.supportedMajorsOpt,
      preferredMinor: this.preferredMinorOpt,
      encodings: ['json'],
      maxInlineBytes: this.maxInlineBytesOpt,
      ...(this.supportedExtensionsOpt ? { supportedExtensions: this.supportedExtensionsOpt } : {}),
      timestamp: new Date().toISOString(),
      ...this.handshakeInfo,
    };
  }

  private extractClientCapsFromGet(url: URL): VersionHandshakeLike | null {
    const sp = url.searchParams;
    const hasAny =
      sp.has('contractVersion') || sp.has('supportedContractMajors') || sp.has('contractMajors') || sp.has('maxInlineBytes');
    if (!hasAny) return null;
    const caps: VersionHandshakeLike = {};
    const majorsRaw = sp.get('supportedContractMajors') ?? sp.get('contractMajors');
    if (majorsRaw) caps.supportedContractMajors = majorsRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n));
    if (sp.get('contractVersion')) caps.contractVersion = sp.get('contractVersion')!;
    if (sp.get('preferredMinor')) caps.preferredMinor = Number(sp.get('preferredMinor'));
    if (sp.get('maxInlineBytes')) caps.maxInlineBytes = Number(sp.get('maxInlineBytes'));
    if (sp.get('encodings')) caps.encodings = sp.get('encodings')!.split(',');
    if (sp.get('supportedExtensions')) caps.supportedExtensions = sp.get('supportedExtensions')!.split(',');
    return caps;
  }

  private async authenticateIfRequired(
    req: Http2ServerRequest,
    pathname: string,
    rawUrl: string,
    rawBody: string | undefined,
    parsedBody: unknown,
    envelope: unknown,
    res: Http2ServerResponse,
  ): Promise<{ ok: true; authenticatedNodeId?: string } | { ok: false }> {
    const remoteAddress = req.socket?.remoteAddress;
    const authorityHost = extractAuthorityHostname(req.headers);
    const isLocal =
      isLoopbackAddress(remoteAddress) && (!authorityHost || isLoopbackAddress(authorityHost));
    const protectedPath =
      pathname === '/v1/handshake' ||
      pathname.startsWith('/v1/rpc/') ||
      pathname.startsWith('/v1/stream/') ||
      pathname === '/v1/events:ingest';
    const exempt = pathMatchesExempt(this.authExemptPaths, pathname);
    const mustAuth =
      protectedPath &&
      !exempt &&
      (isLocal ? this.requireAuthOpt === true : true);

    const lowerHeaders: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(req.headers)) lowerHeaders[k.toLowerCase()] = v;
    const hasAuthHeaders =
      Boolean(lowerHeaders['x-pig-node'] || lowerHeaders['authorization']) ||
      Boolean((req.headers[':authority'] || '') && lowerHeaders['x-pig-sig']);
    const shouldVerify = Boolean(this.verifyRequest) && (mustAuth || hasAuthHeaders);

    if (mustAuth && !this.verifyRequest) {
      this.writeJson(res, 401, {
        ok: false,
        error: { code: 'PIG_UNAUTHENTICATED', message: 'Authentication required on non-loopback request (no verifyRequest configured)', retryable: false },
      });
      return { ok: false };
    }

    if (shouldVerify && this.verifyRequest) {
      let verdict: H2VerifyRequestResult;
      try {
        verdict = await this.verifyRequest(
          {
            method: req.method ?? 'GET',
            url: rawUrl,
            pathname,
            headers: req.headers,
            remoteAddress,
            rawBody,
            isLoopback: isLocal,
          },
          parsedBody,
          envelope,
        );
      } catch (err) {
        const pe = toPigException(err);
        this.writeJson(res, pe.code === 'PIG_FORBIDDEN' ? 403 : 401, {
          ok: false,
          error: { code: pe.code === 'PIG_FORBIDDEN' ? 'PIG_FORBIDDEN' : 'PIG_UNAUTHENTICATED', message: pe.message, retryable: false },
        });
        return { ok: false };
      }
      if (!verdict || verdict.ok !== true) {
        this.writeJson(res, 401, {
          ok: false,
          error: {
            code: 'PIG_UNAUTHENTICATED',
            message: verdict?.reason || 'Request authentication failed',
            retryable: false,
          },
        });
        return { ok: false };
      }
      return { ok: true, authenticatedNodeId: verdict.nodeId };
    }

    return { ok: true, authenticatedNodeId: undefined };
  }

  private async onRequest(
    req: Http2ServerRequest,
    res: Http2ServerResponse,
  ): Promise<void> {
    const method = req.method ?? 'GET';
    const rawUrl = req.url ?? '/';
    const url = new URL(rawUrl, 'http://127.0.0.1');
    const pathname = url.pathname;

    // GET 流订阅在鉴权通过后打开
    if ((method === 'GET' || method === 'POST') && pathname === '/v1/handshake') {
      let rawBody = '';
      let clientCaps: VersionHandshakeLike | null = null;
      if (method === 'POST') {
        const { text, tooLarge } = await this.readBody(req);
        if (tooLarge) {
          this.writeJson(res, 413, { ok: false, error: { code: 'PIG_RESOURCE_EXHAUSTED', message: 'Body too large', retryable: false } });
          return;
        }
        rawBody = text;
        if (text.trim()) {
          try {
            clientCaps = JSON.parse(text) as VersionHandshakeLike;
          } catch {
            clientCaps = null;
          }
        }
      } else {
        clientCaps = this.extractClientCapsFromGet(url);
      }
      const auth = await this.authenticateIfRequired(req, pathname, rawUrl, rawBody, clientCaps, null, res);
      if (!auth.ok) return;

      const caps = this.serverCapabilities() as VersionHandshakeLike;
      if (clientCaps) {
        try {
          const neg = negotiateVersion(caps, clientCaps, {
            requiredExtensions: Array.isArray((clientCaps as Record<string, unknown>).requiredExtensions)
              ? ((clientCaps as Record<string, unknown>).requiredExtensions as string[])
              : undefined,
          });
          this.writeJson(res, 200, {
            ...caps,
            negotiatedContractVersion: neg.contractVersion,
            maxInlineBytes: neg.maxInlineBytes,
            ...(neg.downgradeWarnings ? { downgradeWarnings: neg.downgradeWarnings } : {}),
          });
        } catch (err) {
          const pe = toPigException(err);
          this.writeJson(res, httpStatusForPigCode(pe.code), { ok: false, error: this.toErrorJson(pe) });
        }
        return;
      }

      this.writeJson(res, 200, caps);
      return;
    }

    if (method === 'GET' && pathname.startsWith('/v1/stream/')) {
      const auth = await this.authenticateIfRequired(req, pathname, rawUrl, undefined, undefined, null, res);
      if (!auth.ok) return;
      const streamId = decodeURIComponent(pathname.slice('/v1/stream/'.length));
      await this.openSseStream(streamId, req as never, res as never);
      return;
    }

    if (method === 'POST' && pathname === '/v1/events:ingest') {
      const { text, tooLarge } = await this.readBody(req);
      if (tooLarge) {
        const pe = new PigException('PIG_RESOURCE_EXHAUSTED', 'Request body exceeds 16MB hard limit', { retryable: false });
        this.writeJson(res, httpStatusForPigCode(pe.code), { ok: false, error: this.toErrorJson(pe) });
        return;
      }
      let body: { events?: unknown; consumerId?: unknown };
      try {
        body = JSON.parse(text || '{}') as { events?: unknown; consumerId?: unknown };
      } catch {
        this.writeJson(res, 400, { ok: false, error: { code: 'PIG_INVALID_ARGUMENT', message: 'Invalid JSON body', retryable: false } });
        return;
      }
      const auth = await this.authenticateIfRequired(req, pathname, rawUrl, text, body, null, res);
      if (!auth.ok) return;
      if (!Array.isArray(body.events)) {
        this.writeJson(res, 400, { ok: false, error: { code: 'PIG_INVALID_ARGUMENT', message: 'Expected { events: unknown[] }', retryable: false } });
        return;
      }
      const hdrSource = String(req.headers['x-pig-source'] ?? req.headers['source'] ?? '');
      const hdrSeqRaw = String(req.headers['x-pig-sequence'] ?? req.headers['sequence'] ?? '');
      const hdrSeq = hdrSeqRaw !== '' && Number.isFinite(Number(hdrSeqRaw)) ? Number(hdrSeqRaw) : undefined;
      const enrichedEvents = body.events.map((e) => {
        if (!e || typeof e !== 'object') return e;
        const obj = e as Record<string, unknown>;
        return {
          ...obj,
          ...(obj.source === undefined && hdrSource ? { source: hdrSource } : {}),
          ...(obj.sequence === undefined && hdrSeq !== undefined ? { sequence: hdrSeq } : {}),
        };
      });
      try {
        const ack = this.onIngestEvents
          ? await this.onIngestEvents(enrichedEvents, {
              consumerId: typeof body.consumerId === 'string' ? body.consumerId : undefined,
              authenticatedNodeId: auth.authenticatedNodeId,
              headers: req.headers,
            })
          : { deliveredEventIds: body.events.map((e) => (e as { id?: string })?.id).filter((x): x is string => typeof x === 'string') };
        const allFailed = ack && ack.ok === false && (ack.deliveredEventIds?.length ?? 0) === 0;
        res.writeHead(allFailed ? 503 : 200, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(ack));
      } catch (err) {
        const pe = toPigException(err);
        this.writeJson(res, httpStatusForPigCode(pe.code), { ok: false, error: this.toErrorJson(pe) });
      }
      return;
    }

    if (method === 'POST' && pathname.startsWith('/v1/rpc/')) {
      const rpcMethod = decodeURIComponent(pathname.slice('/v1/rpc/'.length));
      const { text, tooLarge } = await this.readBody(req);
      if (tooLarge) {
        this.writeJson(res, 413, { ok: false, error: { code: 'PIG_RESOURCE_EXHAUSTED', message: 'Request body exceeds 16MB hard limit', retryable: false } });
        return;
      }
      let parsed: unknown;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : {};
      } catch {
        this.writeJson(res, 400, { ok: false, error: { code: 'PIG_INVALID_ARGUMENT', message: 'Invalid JSON request body', retryable: false } });
        return;
      }

      let payload: unknown;
      let envelope: unknown;
      if (
        parsed !== null &&
        typeof parsed === 'object' &&
        'payload' in (parsed as Record<string, unknown>) &&
        ('kind' in (parsed as Record<string, unknown>) ||
          'messageId' in (parsed as Record<string, unknown>) ||
          'contractVersion' in (parsed as Record<string, unknown>))
      ) {
        envelope = parsed;
        payload = (parsed as Record<string, unknown>).payload;
      } else {
        payload = parsed;
        envelope = makeEnvelope({ method: rpcMethod, payload });
      }

      const auth = await this.authenticateIfRequired(req, pathname, rawUrl, text, payload, envelope, res);
      if (!auth.ok) return;

      const remoteAddress = req.socket?.remoteAddress;
      const controller = new AbortController();
      const activeKey = `rpc_${++this.activeRpcSeq}`;
      const taskIdFromPayload =
        payload && typeof payload === 'object' && typeof (payload as Record<string, unknown>).taskId === 'string'
          ? String((payload as Record<string, unknown>).taskId)
          : undefined;
      this.activeControllers.set(activeKey, { controller, taskId: taskIdFromPayload });
      let disconnectCancelSent = false;
      let responseCompleted = false;
      const sendRpcJson = (status: number, body: unknown) => {
        responseCompleted = true;
        this.writeJson(res, status, body);
      };
      const onEarlyClose = () => {
        // 注意：对端 RST_STREAM 时 Node 可能已将 res.writableFinished 置 true（尽管从未调用 res.end），
        // 因此只能用 responseCompleted（是否真正写过响应）与 res.writableEnded 判断。
        if (responseCompleted || disconnectCancelSent || res.writableEnded) return;
        disconnectCancelSent = true;
        controller.abort();
        if (this.onCancel) {
          void Promise.resolve(
            this.onCancel(taskIdFromPayload ?? activeKey, {
              taskId: taskIdFromPayload,
              source: 'stream_close',
              authenticatedNodeId: auth.authenticatedNodeId,
            }),
          ).catch(() => undefined);
        }
      };
      res.on('close', onEarlyClose);
      (req as unknown as { stream?: { on: (ev: string, cb: () => void) => unknown; rstCode?: number } }).stream?.on('close', () => {
        onEarlyClose();
      });

      try {
        const headerLimit = Number(req.headers['x-pig-max-inline-bytes']);
        const effectiveMax = Number.isFinite(headerLimit) && headerLimit > 0
          ? Math.min(this.maxInlineBytesOpt, headerLimit)
          : this.maxInlineBytesOpt;
        assertInlineSize(payload, effectiveMax);

        // 认证出的 callerNodeId 覆盖自报 payload.caller.nodeId，防主体伪造
        let effectivePayload = payload;
        if (auth.authenticatedNodeId && payload && typeof payload === 'object' && !Array.isArray(payload)) {
          const prevCaller = (payload as Record<string, unknown>).caller;
          const prevCallerObj = prevCaller && typeof prevCaller === 'object' ? (prevCaller as Record<string, unknown>) : {};
          effectivePayload = {
            ...(payload as Record<string, unknown>),
            caller: { ...prevCallerObj, nodeId: auth.authenticatedNodeId },
          };
          const envObj = envelope as Record<string, unknown>;
          const envCaller = envObj.caller && typeof envObj.caller === 'object' ? (envObj.caller as Record<string, unknown>) : {};
          envelope = { ...envObj, caller: { ...envCaller, nodeId: auth.authenticatedNodeId } };
        }

        const envObj = envelope && typeof envelope === 'object' ? (envelope as Record<string, unknown>) : {};
        const ctx: H2RpcHandlerContext = {
          ...envObj,
          signal: controller.signal,
          authenticatedNodeId: auth.authenticatedNodeId,
          callerNodeId: auth.authenticatedNodeId,
          remoteAddress,
          envelope,
        };

        // 内置取消方法映射（可被 registerRpc 覆盖）
        if ((rpcMethod === 'cancel' || rpcMethod === 'task.cancel') && !this.rpcHandlers.has(rpcMethod)) {
          const p = (effectivePayload && typeof effectivePayload === 'object' ? effectivePayload : {}) as Record<string, unknown>;
          const targetTaskId = String(p.taskId ?? '');
          let aborted = 0;
          for (const [k, item] of [...this.activeControllers.entries()]) {
            if (k !== activeKey && targetTaskId && item.taskId === targetTaskId) {
              item.controller.abort();
              this.activeControllers.delete(k);
              aborted++;
            }
          }
          if (this.onCancel) {
            await this.onCancel(targetTaskId, {
              taskId: targetTaskId || undefined,
              attemptId: typeof p.attemptId === 'string' ? p.attemptId : undefined,
              fencingToken: typeof p.fencingToken === 'number' || typeof p.fencingToken === 'string' ? p.fencingToken : undefined,
              reason: typeof p.reason === 'string' ? p.reason : undefined,
              source: 'rpc_cancel',
              authenticatedNodeId: auth.authenticatedNodeId,
              signal: controller.signal,
            });
          }
          sendRpcJson(200, { ok: true, result: { ok: true, cancelled: true, taskId: targetTaskId, abortedStreams: aborted } });
          return;
        }

        if (rpcMethod === 'task.resumeStream' && this.onResumeStream && !this.rpcHandlers.has(rpcMethod)) {
          const result = await this.onResumeStream(effectivePayload, ctx);
          if (!controller.signal.aborted) sendRpcJson(200, { ok: true, result });
          return;
        }

        const customHandler = this.rpcHandlers.get(rpcMethod);
        const fn = customHandler ?? this.handler ?? this.onRpc;
        if (!fn) {
          throw new PigException('PIG_NOT_FOUND', `No RPC handler for ${rpcMethod}`, { retryable: false });
        }
        const result = await fn(rpcMethod, effectivePayload, ctx);
        sendRpcJson(200, { ok: true, result });
      } catch (err) {
        const pe = toPigException(err);
        sendRpcJson(httpStatusForPigCode(pe.code), {
          ok: false,
          error: this.toErrorJson(pe),
        });
      } finally {
        this.activeControllers.delete(activeKey);
      }
      return;
    }

    this.writeJson(res, 404, {
      ok: false,
      error: { code: 'PIG_NOT_FOUND', message: `No route for ${method} ${pathname}`, retryable: false },
    });
  }
}
