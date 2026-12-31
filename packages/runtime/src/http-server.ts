/**
 * 本机 JSON + SSE HTTP/1.1 API 服务（node:http），CORS 开放本机调试，统一 PigError 映射。
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PigException, toPigException } from '@pig/contract';
import { makeFloatingRef, createSyncHttpHandler } from '@pig/data-core';
import { isTargetUrlAllowedForBinding } from '@pig/connector-core';
import { verifySignedHeaders } from './node-transport-auth.js';
import { isTrustedRevocationIssuer, revokeTokenAndGossipOnRuntime, relayNewRevocationRecords } from './revocation-gossip-sync.js';
import type { NodeRuntime } from './node-runtime.js';
import { McpServerBridge } from '@pig/adapter-mcp';
import { A2AJsonRpcAdapter, isA2aV1Method, a2aV1ErrorResponse, A2A_V1_ERROR_CODE } from '@pig/adapter-a2a';
import { AgUiStreamMapper, isAgUiPauseStatus } from '@pig/adapter-ag-ui';
import { handleUiHttpRequest } from './ui-api.js';
import { handleEcosystemHttpRequest, isLoopbackRequest, requiredScopeForRequest } from './ecosystem-api.js';

const STATUS_BY_CODE: Record<string, number> = {
  PIG_INVALID_ARGUMENT: 400,
  PIG_SCHEMA_MISMATCH: 400,
  PIG_UNAUTHENTICATED: 401,
  PIG_FORBIDDEN: 403,
  PIG_NOT_FOUND: 404,
  PIG_LEASE_LOST: 409,
  PIG_CONFLICT: 409,
  PIG_PRECONDITION_FAILED: 409,
  PIG_RATE_LIMITED: 429,
  PIG_RESOURCE_EXHAUSTED: 429,
  PIG_TIMEOUT: 504,
  PIG_CAPABILITY_UNAVAILABLE: 503,
  PIG_ENERGY_CONSTRAINT: 503,
  PIG_PLATFORM_UNSUPPORTED: 501,
  PIG_UPSTREAM_ERROR: 502,
  PIG_VERSION_INCOMPATIBLE: 400,
  PIG_RESYNC_REQUIRED: 409,
};

function statusForCode(code: string): number {
  return STATUS_BY_CODE[code] ?? 500;
}

function sendJson(res: http.ServerResponse, status: number, payload: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function assertJsonContentType(req: http.IncomingMessage): void {
  const rawCt = req.headers['content-type'];
  const ct = String(Array.isArray(rawCt) ? rawCt[0] : rawCt || '').split(';')[0].trim().toLowerCase();
  if (!ct || ct === 'application/json' || ct.endsWith('+json')) return;
  throw new PigException('PIG_INVALID_ARGUMENT', `Unsupported Content-Type '${ct}': expected application/json`, { retryable: false });
}

function cacheRawBody(req: http.IncomingMessage, raw: string): void {
  (req as any)._prefetchedRawBody = raw;
  const buf = Buffer.from(raw, 'utf8');
  // Preserve body for downstream handlers that iterate `for await (const ch of req)` (e.g. ui-api.ts).
  (req as any)[Symbol.asyncIterator] = async function* () { yield buf; };
}

async function readRawBody(req: http.IncomingMessage): Promise<string> {
  if ((req as any)._prefetchedRawBody !== undefined) return String((req as any)._prefetchedRawBody);
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total > 64 * 1024 * 1024) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Request body exceeds 64 MiB limit');
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  cacheRawBody(req, raw);
  return raw;
}

async function readJsonBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  assertJsonContentType(req);
  const raw = (await readRawBody(req)).trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (parsed === null || typeof parsed !== 'object') return { value: parsed };
    return parsed as Record<string, any>;
  } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Request body is not valid JSON');
  }
}

function isLoopbackOriginHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

/** Origin allowlist: loopback origins or exact same-host origin matching the request Host header. Never '*'. */
function isOriginAllowedForRequest(origin: string | undefined, req: http.IncomingMessage): boolean {
  if (!origin) return true;
  try {
    const u = new URL(origin);
    if (isLoopbackOriginHostname(u.hostname)) return true;
    const hostHeader = String(req.headers.host || '').toLowerCase();
    if (hostHeader && u.host.toLowerCase() === hostHeader) return true;
    return false;
  } catch {
    return false;
  }
}

function applyCorsHeaders(req: http.IncomingMessage, res: http.ServerResponse): void {
  const origin = req.headers.origin ? String(req.headers.origin) : '';
  res.setHeader('access-control-allow-methods', 'GET,POST,OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type,authorization,last-event-id,x-pig-node,x-pig-ts,x-pig-nonce,x-pig-sig');
  res.setHeader('vary', 'Origin');
  if (origin && isOriginAllowedForRequest(origin, req)) {
    res.setHeader('access-control-allow-origin', origin);
  }
}

function hasAnyNodeSigHeader(headers: http.IncomingHttpHeaders): boolean {
  return Boolean(headers['x-pig-node'] || headers['x-pig-ts'] || headers['x-pig-nonce'] || headers['x-pig-sig']);
}

function makeNodeCaller(nodeId: string): Record<string, unknown> {
  return { type: 'node', id: nodeId, principalType: 'node', principalId: nodeId, authenticatedNode: nodeId };
}

function makeDeviceCaller(devAuth: any): Record<string, unknown> {
  return {
    type: 'device',
    id: devAuth.deviceId,
    principalType: 'device',
    principalId: devAuth.deviceId,
    scopes: devAuth.scopes,
    deviceName: devAuth.name,
  };
}

function resolveHttpDataPrincipal(req: http.IncomingMessage, isLoopback: boolean, requestedCaller?: unknown): string | undefined {
  const nodeId = (req as any)._pigNodeAuth?.nodeId;
  if (nodeId) return 'core';
  const deviceId = (req as any)._pigDeviceAuth?.deviceId;
  if (deviceId) return `device:${deviceId}`;
  if (isLoopback) return requestedCaller ? String(requestedCaller) : undefined;
  return 'unauthenticated-remote';
}

function writeSseResyncError(res: http.ServerResponse, code: string, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = 200;
  res.setHeader('content-type', 'text/event-stream; charset=utf-8');
  res.setHeader('cache-control', 'no-cache');
  res.setHeader('connection', 'keep-alive');
  res.flushHeaders?.();
  res.write(`event: error\ndata: ${JSON.stringify({ code, type: 'resync_required', resync_required: true, message })}\n\n`);
  res.end();
}

function writeSseChunk(res: http.ServerResponse, chunk: any): void {
  if (res.writableEnded || res.destroyed) return;
  const seq = chunk?.chunkSeq ?? chunk?.seq;
  const lines: string[] = [];
  if (seq !== undefined && seq !== null) lines.push(`id: ${String(seq)}`);
  lines.push('event: pig.chunk');
  lines.push(`data: ${JSON.stringify(chunk)}`);
  res.write(lines.join('\n') + '\n\n');
}

export function createHttpApiServer(runtime: NodeRuntime): http.Server & { sseClients: Set<http.ServerResponse> } {
  const sseClients = new Set<http.ServerResponse>();
  let mcpBridge: McpServerBridge | undefined;
  let a2aAdapter: A2AJsonRpcAdapter | undefined;
  const ensureA2aAdapter = (): A2AJsonRpcAdapter => {
    if (!a2aAdapter) {
      a2aAdapter = new A2AJsonRpcAdapter({
        workflow: runtime.workflow,
        gateway: runtime.gateway,
        agent: (runtime as any).agent,
      });
    }
    return a2aAdapter;
  };

  const server = http.createServer(async (req, res) => {
    applyCorsHeaders(req, res);

    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const method = req.method || 'GET';
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    try {
      // ---- CSRF Origin guard: cross-site browser Origins / sec-fetch-site: cross-site cannot trigger writes ----
      const origin = req.headers.origin ? String(req.headers.origin) : '';
      const secFetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
      const isUnsafeMethod = method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS';
      if (isUnsafeMethod && ((origin && !isOriginAllowedForRequest(origin, req)) || secFetchSite === 'cross-site')) {
        sendJson(res, 403, {
          ok: false,
          error: { code: 'PIG_FORBIDDEN', message: '跨站 Origin 写请求被拒绝（CSRF 防护）：仅允许同源或本机 loopback 来源' },
        });
        return;
      }

      // ---- 双轨非回环鉴权门：节点签名轨 与 移动设备 Bearer 轨按凭证类型分流，不再一刀切互撞 ----
      const loopbackClient = isLoopbackRequest(req);
      const isLoopback = loopbackClient;
      const ma: any = (runtime as any).mobileAuth;
      const remoteCore: any = (runtime as any).remote;
      const allowRemoteExternalAdapters = Boolean((runtime.config as any)?.allowRemoteExternalAdapters);
      const publicMobilePair = pathname === '/v1/mobile/pair/confirm' || pathname === '/v1/mobile/pair/start';
      const publicStaticOrHealth = method === 'GET' && (pathname === '/health' || pathname === '/v1/node/tls-cert' || pathname === '/mobile' || pathname.startsWith('/mobile/'));
      const isExternalAdapterPath = pathname === '/mcp' || pathname === '/v1/mcp' || pathname === '/a2a' || pathname === '/v1/a2a';

      let verifiedNodeId: string | undefined;
      if (!loopbackClient && !publicMobilePair && !publicStaticOrHealth) {
        if (hasAnyNodeSigHeader(req.headers)) {
          // Track A: node Ed25519 signature. Verify once (nonce consumed once) and cache verdict for route handlers.
          const rawForSig = await readRawBody(req);
          const v = verifySignedHeaders(remoteCore, req.headers, method, pathname, rawForSig, { required: true });
          if (!v.ok || !v.nodeId) {
            sendJson(res, 401, {
              ok: false,
              error: { code: 'PIG_UNAUTHENTICATED', message: `节点签名验证失败：${v.reason || 'invalid_signature'}`, details: { reason: v.reason } },
            });
            return;
          }
          verifiedNodeId = v.nodeId;
          (req as any)._pigNodeVerify = v;
          (req as any)._pigNodeAuth = { nodeId: v.nodeId };
        } else if (isExternalAdapterPath || !pathname.startsWith('/v1/')) {
          // /mcp、/a2a and all non-/v1/ API/RPC paths never run bare on non-loopback.
          const authHeader = String(req.headers.authorization || '');
          const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
          const authInfo = ma ? ma.verifyToken(token) : { ok: false };
          if (!authInfo || !authInfo.ok) {
            sendJson(res, 401, {
              ok: false,
              error: { code: 'PIG_UNAUTHENTICATED', message: '非回环访问外部适配器/API 需要已验证节点签名，或开启 allowRemoteExternalAdapters 并持 admin 令牌' },
            });
            return;
          }
          if (!allowRemoteExternalAdapters) {
            sendJson(res, 403, {
              ok: false,
              error: { code: 'PIG_FORBIDDEN', message: '未配置 allowRemoteExternalAdapters，外部适配器与非标准 API 不对非回环开放' },
            });
            return;
          }
          if (!ma.hasScope(authInfo, 'admin')) {
            sendJson(res, 403, {
              ok: false,
              error: { code: 'PIG_FORBIDDEN', message: '外部适配器非回环访问需要 admin 权限作用域', details: { requiredScope: 'admin' } },
            });
            return;
          }
          (req as any)._pigDeviceAuth = authInfo;
        } else {
          // Track B: mobile device Bearer (no node signature headers).
          const authHeader = String(req.headers.authorization || '');
          const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
          const authInfo = ma ? ma.verifyToken(token) : { ok: false, reason: 'mobile_auth_unavailable' };
          if (!authInfo || !authInfo.ok) {
            sendJson(res, 401, {
              ok: false,
              error: { code: 'PIG_UNAUTHENTICATED', message: '局域网访问需要有效设备令牌或节点签名：请在电脑控制台「设备/配对」获取 6 位 SAS 码完成配对' },
            });
            return;
          }
          if (pathname.startsWith('/v1/data/sync/')) {
            sendJson(res, 403, {
              ok: false,
              error: { code: 'PIG_FORBIDDEN', message: '跨机数据同步必须携带已互信节点的私钥签名，手机令牌不可拉取全量同步数据' },
            });
            return;
          }
          // 与下游 readRawBody/readJsonBody/readBody 共享同一份 _prefetchedRawBody，确保 scope 判定与实际路由输入一致
          let parsedScopeBody: Record<string, any> | undefined;
          if (method !== 'GET' && method !== 'HEAD') {
            const rawScopeBody = await readRawBody(req);
            if (rawScopeBody.trim()) {
              try {
                const parsed = JSON.parse(rawScopeBody);
                parsedScopeBody = parsed !== null && typeof parsed === 'object' ? parsed as Record<string, any> : { value: parsed };
              } catch {
                // 非法 JSON 由下游路由统一返回 PIG_INVALID_ARGUMENT；此处不提前解析报错
                parsedScopeBody = undefined;
              }
            } else {
              parsedScopeBody = {};
            }
          }
          const requiredScope = requiredScopeForRequest(method, pathname, parsedScopeBody, url.searchParams);
          if (!ma.hasScope(authInfo, requiredScope)) {
            sendJson(res, 403, {
              ok: false,
              error: { code: 'PIG_FORBIDDEN', message: `当前设备权限不足：需要权限作用域 ${requiredScope}`, details: { requiredScope, scopes: authInfo.scopes } },
            });
            return;
          }
          (req as any)._pigDeviceAuth = authInfo;
        }
      } else if (loopbackClient) {
        // Optional Bearer on loopback binds real device identity when presented (does not require it).
        const authHeader = String(req.headers.authorization || '');
        const token = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
        if (token && ma) {
          const authInfo = ma.verifyToken(token);
          if (authInfo?.ok) (req as any)._pigDeviceAuth = authInfo;
        }
      }

      // 新生态接口（插件市场、场景桥接、Core 可视化与配置、移动配对/设备管理、/mobile PWA 静态资源）
      if (await handleEcosystemHttpRequest(runtime, req, res, method, pathname, url)) return;

      const requirePeerSig = !isLoopback || Boolean((runtime.config as any).requireSignedRemote);

      // DataCore cross-device HTTP sync routes (Merkle manifest / version DAG / CAS blob / proposal push)
      if (pathname.startsWith('/v1/data/sync/')) {
        const rawSync = method === 'GET' ? '' : await readRawBody(req);
        const cachedVerify = (req as any)._pigNodeVerify as { ok: boolean; nodeId?: string; reason?: string } | undefined;
        const v = cachedVerify
          ? cachedVerify
          : verifySignedHeaders((runtime as any).remote, req.headers, method, pathname, rawSync, { required: requirePeerSig });
        if (!v.ok || (requirePeerSig && !v.nodeId)) {
          throw new PigException('PIG_FORBIDDEN', `同步请求验签失败：${v.reason || 'missing_node_signature'}`, { details: { reason: v.reason || 'missing_node_signature' } });
        }
        let parsedBody: any = undefined;
        if (rawSync.trim()) {
          try { parsedBody = JSON.parse(rawSync); } catch { throw new PigException('PIG_INVALID_ARGUMENT', '同步请求 body 不是合法 JSON'); }
        }
        const syncHandler = createSyncHttpHandler(runtime.data, { supportsBinaryStream: true });
        // Authenticated SAS peer nodes act as the trusted grid 'core' principal for shared namespaces; never trust query/body principal spoofing.
        const syncPrincipal = v.nodeId ? 'core' : undefined;
        const out = await syncHandler({ method, url: req.url || pathname, body: parsedBody, headers: req.headers as Record<string, unknown>, principal: syncPrincipal });
        if (out.binaryBody) {
          res.statusCode = out.status;
          if (out.headers) {
            for (const [k, hv] of Object.entries(out.headers)) res.setHeader(k, hv);
          }
          res.end(out.binaryBody);
          return;
        }
        if (out.headers) {
          for (const [k, hv] of Object.entries(out.headers)) res.setHeader(k, hv);
        }
        sendJson(res, out.status, out.body);
        return;
      }

      // UI pages, embedded assets and UI bridge API (console, settings, floating pet)
      if (await handleUiHttpRequest(runtime, req, res, method, pathname, url, sseClients)) return;

      // Health heartbeat — deliberately zero-IO and non-blocking so child crashes never delay it.
      if (method === 'GET' && pathname === '/health') {
        const localAddr = String(req.socket.localAddress || '').replace(/^::ffff:/i, '');
        const l2Ep = typeof (runtime as any).getL2AdvertiseEndpoint === 'function' ? (runtime as any).getL2AdvertiseEndpoint(localAddr) : undefined;
        sendJson(res, 200, {
          ok: true,
          nodeId: runtime.nodeId,
          status: 'ok',
          timestamp: new Date().toISOString(),
          ...(l2Ep ? { l2Endpoint: l2Ep } : {}),
        });
        return;
      }

      // Public-key-only TLS identity certificate (no private material); peer pins via SAS-verified Ed25519 pubkey equality.
      if (method === 'GET' && pathname === '/v1/node/tls-cert') {
        const c = runtime.getNodeTlsCertificate();
        sendJson(res, 200, {
          ok: true,
          nodeId: runtime.nodeId,
          certPem: c.certPem,
          fingerprintSha256: c.fingerprintSha256,
          l2Transport: 'http2-tls',
        });
        return;
      }

      // Capabilities
      if (method === 'GET' && pathname === '/v1/capabilities') {
        const nodeId = url.searchParams.get('nodeId') || undefined;
        sendJson(res, 200, { capabilities: runtime.capabilities.list(nodeId ? { nodeId } : undefined) });
        return;
      }
      if (method === 'POST' && pathname === '/v1/capabilities/invoke') {
        const rawInvoke = await readRawBody(req);
        const cachedVerify = (req as any)._pigNodeVerify as { ok: boolean; nodeId?: string; reason?: string } | undefined;
        const devAuth = (req as any)._pigDeviceAuth;
        // Mobile Bearer already authenticated in the non-loopback gate: do NOT demand node private-key signature.
        const invokeSigRequired = cachedVerify ? false : Boolean((runtime.config as any).requireSignedRemote) && !devAuth && !isLoopback;
        const vSig = cachedVerify
          ? cachedVerify
          : verifySignedHeaders((runtime as any).remote, req.headers, method, pathname, rawInvoke, { required: invokeSigRequired });
        if (!vSig.ok || (invokeSigRequired && !vSig.nodeId)) {
          throw new PigException('PIG_FORBIDDEN', `远程调用验签失败：${vSig.reason || 'missing_node_signature'}`, { details: { reason: vSig.reason || 'missing_node_signature' } });
        }
        let body: any = {};
        try { body = rawInvoke.trim() ? JSON.parse(rawInvoke) : {}; } catch { throw new PigException('PIG_INVALID_ARGUMENT', 'Request body is not valid JSON'); }
        if (!body.capabilityId || typeof body.capabilityId !== 'string') {
          throw new PigException('PIG_INVALID_ARGUMENT', 'capabilityId is required');
        }
        // Verified node signature or mobile Bearer always overrides untrusted body.caller.
        const nodeId = verifiedNodeId || vSig.nodeId;
        const authedCaller = nodeId
          ? makeNodeCaller(nodeId)
          : (devAuth ? makeDeviceCaller(devAuth) : (isLoopback ? body.caller : undefined));
        const headerIdem = req.headers['idempotency-key'];
        const result = await runtime.gateway.invoke(body.capabilityId, body.input ?? {}, {
          targetNodeId: body.targetNodeId,
          caller: authedCaller,
          timeoutMs: body.timeoutMs,
          permitTicket: body.permitTicket,
          idempotencyKey: body.idempotencyKey ?? (Array.isArray(headerIdem) ? headerIdem[0] : headerIdem),
          fencingToken: body.fencingToken,
          riskClass: body.riskClass,
          taskId: body.taskId,
          attemptId: body.attemptId,
          signal: undefined,
        });
        if (result && typeof result === 'object') {
          const rObj = result as Record<string, any>;
          if (rObj.decision === 'require_approval' || rObj.status === 'require_approval') {
            sendJson(res, 200, {
              ok: false,
              result,
              details: rObj.details ?? rObj,
              ...(rObj.permissionRequest || rObj.details?.permissionRequest ? { permissionRequest: rObj.permissionRequest ?? rObj.details.permissionRequest } : {}),
            });
            return;
          }
        }
        sendJson(res, 200, { ok: true, result: result ?? null });
        return;
      }

      // Memory — caller 一律绑定服务端认证主体，不信任非本机自报 verifiedUserStated/sourceKind
      const httpCaller = verifiedNodeId || (req as any)._pigNodeAuth?.nodeId
        ? makeNodeCaller(verifiedNodeId || (req as any)._pigNodeAuth.nodeId)
        : ((req as any)._pigDeviceAuth
          ? makeDeviceCaller((req as any)._pigDeviceAuth)
          : { type: 'user', principalType: 'user', id: 'local-user', principalId: 'local-user', isLocal: true, isLocalUser: true });
      const localUserUiChannel = isLoopback && !verifiedNodeId && !(req as any)._pigNodeAuth && !(req as any)._pigDeviceAuth;

      if (method === 'POST' && pathname === '/v1/memory/propose') {
        const body = await readJsonBody(req);
        const { verifiedUserStated: _untrustedVus, permissionToken, caller: bodyCaller, ...restBody } = body;
        const rawKind = localUserUiChannel
          ? (restBody.sourceKind ?? 'user_stated')
          : (restBody.sourceKind && restBody.sourceKind !== 'user_stated' ? restBody.sourceKind : 'tool_derived');
        const candidate = {
          ...restBody,
          sourceKind: rawKind,
          subject: restBody.subject ?? { type: 'user', id: 'user_local' },
        };
        const ctx: Record<string, any> = {
          caller: localUserUiChannel && bodyCaller ? bodyCaller : httpCaller,
          actorContext: localUserUiChannel && bodyCaller ? bodyCaller : httpCaller,
          ...(localUserUiChannel && rawKind === 'user_stated' ? { verifiedUserStated: true } : {}),
          ...(body.sessionId ? { sessionId: String(body.sessionId) } : {}),
          ...(body.batchId ? { batchId: String(body.batchId) } : {}),
          ...(body.episodeId ? { episodeId: String(body.episodeId) } : {}),
        };
        const out = await runtime.memory.propose(candidate as any, ctx, permissionToken);
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/query') {
        const body = await readJsonBody(req);
        const { aclCheck: _ac, ...restQuery } = body;
        const queryCaller = !isLoopback || (req as any)._pigDeviceAuth || (req as any)._pigNodeAuth
          ? httpCaller
          : (body.caller ?? httpCaller);
        const out = await runtime.memory.query({ ...restQuery, caller: queryCaller });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/feedback') {
        const body = await readJsonBody(req);
        const { permissionToken, actorContext: _untrustedAc, ...fbInput } = body;
        const actor = localUserUiChannel && body.caller ? body.caller : httpCaller;
        const { caller: _bc, ...cleanFb } = fbInput;
        sendJson(res, 200, await runtime.memory.feedback(cleanFb as any, actor, permissionToken));
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/graph') {
        const body = await readJsonBody(req);
        const graphCaller = !isLoopback || (req as any)._pigDeviceAuth || (req as any)._pigNodeAuth
          ? httpCaller
          : (body.caller ?? httpCaller);
        sendJson(res, 200, await Promise.resolve(runtime.memory.graphQuery({ ...body, caller: graphCaller } as any)));
        return;
      }

      // Context
      if (method === 'POST' && pathname === '/v1/context/snapshot') {
        const body = await readJsonBody(req);
        const input = {
          targetModel: { modelId: 'default-local', providerId: 'local', deployment: 'local', contextWindowTokens: 32768 },
          ...body,
        };
        const snap = await runtime.context.assembleSnapshot(input as any, body.callerContext);
        sendJson(res, 200, snap);
        return;
      }
      if (method === 'POST' && pathname === '/v1/context/environment') {
        const body = await readJsonBody(req);
        const items = runtime.context.reportEnvironment(body);
        sendJson(res, 200, { ok: true, items });
        return;
      }

      // Data
      if (method === 'POST' && pathname === '/v1/data/objects') {
        const body = await readJsonBody(req);
        const { dataBase64, actor, ...rest } = body;
        const input: Record<string, unknown> = {
          kind: 'document',
          ...rest,
        };
        if (dataBase64 !== undefined && input.data === undefined) {
          input.data = Buffer.from(String(dataBase64), 'base64');
        }
        if (input.data === undefined && input.payload === undefined && input.carrier !== 'record_set') {
          input.data = '';
        }
        const meta = runtime.data.createObject(input as any, resolveHttpDataPrincipal(req, isLoopback, actor));
        sendJson(res, 200, { ...meta, ref: makeFloatingRef(meta.namespace, meta.objectId) });
        return;
      }
      if (method === 'GET' && pathname === '/v1/data/object') {
        const ref = url.searchParams.get('ref');
        if (!ref) throw new PigException('PIG_INVALID_ARGUMENT', 'query parameter ref is required');
        const callerPrincipal = resolveHttpDataPrincipal(req, isLoopback, url.searchParams.get('caller'));
        const result = runtime.data.readObject(ref, {
          ...(callerPrincipal ? { caller: callerPrincipal } : {}),
          ...(callerPrincipal || !isLoopback ? { verifyAcl: true } : {}),
        });
        const { data, ...rest } = result;
        sendJson(res, 200, {
          ...rest,
          ...(data ? { dataBase64: data.toString('base64'), text: data.toString('utf8') } : {}),
        });
        return;
      }
      if (method === 'POST' && pathname === '/v1/data/search') {
        const body = await readJsonBody(req);
        const searchCaller = resolveHttpDataPrincipal(req, isLoopback, body.caller ?? body.principal);
        const out = await Promise.resolve(runtime.data.search({ ...body, ...(searchCaller ? { caller: searchCaller } : {}) } as any));
        const results = Array.isArray(out) ? out : ((out as any)?.results ?? (out as any)?.items ?? []);
        sendJson(res, 200, { ok: true, results, items: results });
        return;
      }

      // Tasks / Workflow
      if (method === 'POST' && pathname === '/v1/tasks') {
        const body = await readJsonBody(req);
        const taskId: string = runtime.workflow.createTask({
          goal: String(body.goal ?? ''),
          dag: body.dag ?? body.steps ?? [],
          ...(body.input !== undefined ? { input: body.input } : {}),
          ...(body.taskId ? { taskId: body.taskId } : {}),
        });
        let runResult: any;
        if (body.run === 'sync') {
          runResult = await runtime.workflow.executeTask(taskId, body.executeOpts ?? {});
        } else if (body.run !== false) {
          setImmediate(() => {
            runtime.workflow.executeTask(taskId).catch((err: unknown) => {
              runtime.logger?.warn?.({ err, taskId }, 'background workflow executeTask failed');
            });
          });
        }
        const task = runtime.workflow.getTask(taskId);
        sendJson(res, 200, { taskId, task, ...(runResult ? { run: runResult } : {}) });
        return;
      }
      if (method === 'GET' && pathname === '/v1/tasks') {
        sendJson(res, 200, { ok: true, tasks: runtime.workflow.listTasks() });
        return;
      }

      // Mobile / external power telemetry report (feeds EnergyCore snapshot)
      if (method === 'POST' && pathname === '/v1/energy/report') {
        const body = await readJsonBody(req);
        const snap = await Promise.resolve(runtime.energy.setSnapshot(body));
        sendJson(res, 200, { ok: true, snapshot: snap });
        return;
      }

      // Standard protocol adapters over HTTP: MCP JSON-RPC (legacy) + official MCP Streamable HTTP (Accept: text/event-stream), A2A, AG-UI
      if ((pathname === '/mcp' || pathname === '/v1/mcp') && (method === 'POST' || method === 'GET')) {
        const acceptHeader = String(req.headers.accept || '');
        const useOfficialStreamableHttp = acceptHeader.includes('text/event-stream');
        if (method === 'GET' && !useOfficialStreamableHttp) {
          res.setHeader('Allow', 'POST, GET (Accept: text/event-stream)');
          sendJson(res, 405, { jsonrpc: '2.0', error: { code: -32600, message: 'Use POST for JSON-RPC or Accept: text/event-stream for Streamable HTTP SSE stream' }, id: null });
          return;
        }
        const body = method === 'POST' ? await readJsonBody(req) : undefined;
        const includeTestFixtures =
          url.searchParams.get('includeTestFixtures') === '1' || url.searchParams.get('includeTestFixtures') === 'true' ||
          body?.includeTestFixtures === true || body?.params?.includeTestFixtures === true ||
          Boolean((runtime.config as any)?.mcpIncludeTestFixtures);
        const caps = runtime.capabilities.list()
          .filter((c: any) => c && typeof c.capabilityId === 'string')
          .filter((c: any) => includeTestFixtures || (c.deliveryClass !== 'test_fixture' && !(Array.isArray(c.tags) && c.tags.includes('test_fixture'))))
          .map((c: any) => ({ capabilityId: c.capabilityId, description: c.description || c.capabilityId, inputSchema: c.inputSchema }));
        if (!mcpBridge) {
          mcpBridge = new McpServerBridge({
            capabilities: caps,
            gateway: { invoke: (id: string, input?: any, opts?: any) => runtime.gateway.invoke(id, input, opts) },
            serverInfo: { name: 'pig-mcp-bridge', version: '0.1.0' },
          });
        } else {
          mcpBridge.setCapabilities(caps);
        }
        const caller = verifiedNodeId
          ? makeNodeCaller(verifiedNodeId)
          : ((req as any)._pigDeviceAuth ? makeDeviceCaller((req as any)._pigDeviceAuth) : undefined);
        if (useOfficialStreamableHttp) {
          await mcpBridge.handleStreamableHttp(req, res, { ...(body !== undefined ? { body } : {}), caller });
          return;
        }
        const resp = await Promise.resolve(mcpBridge.handleJsonRpc(body as any, { caller }));
        if (resp === null || resp === undefined) {
          res.statusCode = 202;
          res.end();
          return;
        }
        sendJson(res, 200, resp);
        return;
      }
      if (method === 'GET' && (pathname === '/.well-known/agent-card.json' || pathname === '/.well-known/agent.json')) {
        const host = String(req.headers.host || url.host);
        const a2aUrl = `${url.protocol}//${host}/a2a`;
        sendJson(res, 200, ensureA2aAdapter().getAgentCardV1(a2aUrl));
        return;
      }
      if (method === 'POST' && (pathname === '/a2a' || pathname === '/v1/a2a')) {
        const body = await readJsonBody(req);
        // Reuse singleton adapter per HTTP server so taskCache is preserved across requests.
        const adapter = ensureA2aAdapter();
        const caller = verifiedNodeId
          ? makeNodeCaller(verifiedNodeId)
          : ((req as any)._pigDeviceAuth ? makeDeviceCaller((req as any)._pigDeviceAuth) : undefined);

        // Official A2A 1.0 negotiation (ADR-0018): A2A-Version: 1.0 or v1.0 PascalCase methods use v1.0 proto3 JSON wire;
        // missing/0.3 header + legacy methods keep v0.3 compat wire (same rule as @a2a-js/sdk ABSENT_HEADER_VERSION='0.3').
        const versionHeader = String(req.headers['a2a-version'] || '').trim();
        if (versionHeader && !['1.0', '1.0.0', '0.3', '0.3.0'].includes(versionHeader)) {
          const vr = a2aV1ErrorResponse(body?.id ?? null, A2A_V1_ERROR_CODE.VERSION_NOT_SUPPORTED, `Unsupported A2A-Version: ${versionHeader}`, 'VERSION_NOT_SUPPORTED');
          sendJson(res, 400, vr);
          return;
        }
        const legacyForced = versionHeader === '0.3' || versionHeader === '0.3.0';
        const useV1 = !legacyForced && (versionHeader === '1.0' || versionHeader === '1.0.0' || isA2aV1Method(body?.method));
        if (useV1) {
          const isStreamMethod = body?.method === 'SendStreamingMessage' || body?.method === 'SubscribeToTask';
          if (isStreamMethod) {
            res.statusCode = 200;
            res.setHeader('content-type', 'text/event-stream; charset=utf-8');
            res.setHeader('cache-control', 'no-cache');
            res.setHeader('connection', 'keep-alive');
            res.flushHeaders?.();
            for await (const env of adapter.handleV1Stream(body as any, { caller, streamTimeoutMs: Number(url.searchParams.get('timeoutMs') || 15000) || 15000 })) {
              if (res.writableEnded || res.destroyed) break;
              res.write(`data: ${JSON.stringify(env)}\n\n`);
            }
            res.end();
            return;
          }
          const v1Body = body?.method === 'GetExtendedAgentCard'
            ? { ...body, params: { ...(body?.params && typeof body.params === 'object' ? body.params : {}), url: `${url.protocol}//${String(req.headers.host || url.host)}/a2a` } }
            : body;
          const resp = await adapter.handleV1Request(v1Body as any, { caller });
          sendJson(res, 200, resp);
          return;
        }

        const resp = await Promise.resolve(adapter.handleRequest(body as any, { caller }));
        sendJson(res, 200, resp);
        return;
      }

      const aguiMatch = pathname.match(/^\/v1\/ag-ui\/stream\/([^/]+)$/);
      if (method === 'GET' && aguiMatch) {
        const taskId = decodeURIComponent(aguiMatch[1]);
        const task: any = runtime.workflow.getTask(taskId);
        const lastSeq = Number(url.searchParams.get('lastSeq') || 0) || 0;
        const mapper = new AgUiStreamMapper({
          threadId: task.sessionId || taskId,
          runId: task.attemptId || taskId,
          nativeInterrupt: url.searchParams.get('nativeInterrupt') === 'true' || url.searchParams.get('nativeInterrupt') === '1',
        });
        const pendingEvents: any[] = [];
        let live = false;
        const sendEvent = (ev: any): void => {
          // Standard SSE unnamed event (data-only) so native EventSource.onmessage receives all AG-UI frames.
          if (!res.writableEnded && !res.destroyed) res.write(`: ag-ui\ndata: ${JSON.stringify(ev)}\n\n`);
        };
        let sub: any;
        try {
          sub = runtime.workflow.subscribeStream(taskId, lastSeq, (chunk: any) => {
            try {
              for (const ev of mapper.mapChunk(chunk)) {
                if (!live) pendingEvents.push(ev);
                else sendEvent(ev);
              }
            } catch { /* malformed chunk ignored */ }
          });
        } catch (err) {
          const pig = toPigException(err);
          if (pig.code === 'PIG_RESYNC_REQUIRED' || pig.code === 'PIG_VERSION_INCOMPATIBLE') {
            writeSseResyncError(res, pig.code, pig.message);
            return;
          }
          throw err;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': connected\n\n');
        if (typeof (mapper as any).start === 'function') {
          for (const ev of (mapper as any).start() || []) sendEvent(ev);
        }
        for (const ev of pendingEvents.splice(0)) sendEvent(ev);
        live = true;
        if (!mapper.isFinished && isAgUiPauseStatus(task.status) && mapper.currentStatus !== task.status) {
          const curStatus = String(task.status);
          const reconnectChunk = curStatus === 'paused_checkpoint'
            ? { streamId: `${taskId}:${task.attemptId || ''}`, chunkSeq: 0, type: 'checkpoint_notice', taskId, status: curStatus, payload: { status: curStatus, deferredReason: task.deferredReason, checkpointRef: task.checkpointRef } }
            : { streamId: `${taskId}:${task.attemptId || ''}`, chunkSeq: 0, type: 'interrupt', taskId, status: curStatus, payload: { status: curStatus, interruptId: task.interruptId, reason: curStatus } };
          try {
            for (const ev of mapper.mapChunk(reconnectChunk as any)) sendEvent(ev);
          } catch { /* ignore reconnect snapshot mapping errors */ }
        }
        sseClients.add(res);
        let closed = false;
        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
        }, 15_000);
        pingTimer.unref?.();
        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          clearInterval(pingTimer);
          sseClients.delete(res);
          try {
            if (typeof sub === 'function') sub();
            else if (sub && typeof sub.unsubscribe === 'function') sub.unsubscribe();
          } catch { /* ignore */ }
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      const streamMatch =
        pathname.match(/^\/v1\/stream\/([^/]+)$/) || pathname.match(/^\/v1\/tasks\/([^/]+)\/stream$/);
      if (method === 'GET' && streamMatch) {
        const taskId = decodeURIComponent(streamMatch[1]);
        // Validate task exists before committing SSE headers (allows clean 404 JSON on missing task).
        runtime.workflow.getTask(taskId);
        const lastSeq = Number(url.searchParams.get('lastSeq') || 0) || 0;
        const buffered: unknown[] = [];
        let live = false;
        let sub: any;
        // Subscribe BEFORE writing 200 headers so window-overflow errors never degrade into silent EOF.
        try {
          sub = runtime.workflow.subscribeStream(taskId, lastSeq, (chunk: unknown) => {
            if (!live) buffered.push(chunk);
            else writeSseChunk(res, chunk);
          });
        } catch (err) {
          const pig = toPigException(err);
          if (pig.code === 'PIG_RESYNC_REQUIRED' || pig.code === 'PIG_VERSION_INCOMPATIBLE') {
            writeSseResyncError(res, pig.code, pig.message);
            return;
          }
          throw err;
        }

        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': connected\n\n');
        for (const chunk of buffered.splice(0)) writeSseChunk(res, chunk);
        live = true;

        sseClients.add(res);
        let closed = false;
        const pingTimer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
        }, 15_000);
        pingTimer.unref?.();
        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          clearInterval(pingTimer);
          sseClients.delete(res);
          try {
            if (typeof sub === 'function') sub();
            else if (sub && typeof sub.unsubscribe === 'function') sub.unsubscribe();
          } catch {
            // ignore unsubscribe errors
          }
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return;
      }

      // Uncertain side-effect manual reconciliation (W1-8 reconcileUncertainStep)
      if (method === 'POST' && (pathname === '/v1/workflow/reconcile-uncertain' || /^\/v1\/tasks\/([^/]+)\/reconcile-step$/.test(pathname))) {
        const body = await readJsonBody(req);
        const m = pathname.match(/^\/v1\/tasks\/([^/]+)\/reconcile-step$/);
        const taskId = m ? decodeURIComponent(m[1]!) : String(body.taskId || '');
        if (!taskId) throw new PigException('PIG_INVALID_ARGUMENT', 'taskId required');
        const stepIndex = Number(body.stepIndex ?? body.step_index);
        if (!Number.isInteger(stepIndex) || stepIndex < 0) throw new PigException('PIG_INVALID_ARGUMENT', 'non-negative integer stepIndex required');
        const rawRes = body.resolution ?? body.decision ?? body.action ?? body.status;
        const resolution: Record<string, any> = typeof rawRes === 'string'
          ? { decision: rawRes }
          : { ...(rawRes && typeof rawRes === 'object' ? rawRes as Record<string, unknown> : {}), ...(body.output !== undefined ? { output: body.output } : {}), ...(body.resume !== undefined ? { resume: body.resume } : {}) };
        if (!resolution.decision && !resolution.action && !resolution.userDecision && !resolution.status) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'resolution/decision required (succeeded | retry | failed)');
        }
        resolution.caller = verifiedNodeId || (req as any)._pigNodeAuth?.nodeId
          ? makeNodeCaller(verifiedNodeId || (req as any)._pigNodeAuth.nodeId)
          : ((req as any)._pigDeviceAuth ? makeDeviceCaller((req as any)._pigDeviceAuth) : undefined);
        const wf = runtime.workflow as any;
        if (typeof wf.reconcileUncertainStep !== 'function') {
          throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Workflow 不支持 reconcileUncertainStep');
        }
        const result = await wf.reconcileUncertainStep(taskId, stepIndex, resolution);
        sendJson(res, 200, { ok: true, result, task: runtime.workflow.getTask(taskId) });
        return;
      }

      const taskMatch = pathname.match(/^\/v1\/tasks\/([^/]+)(?:\/(execute|resume|cancel))?$/);
      if (taskMatch) {
        const taskId = decodeURIComponent(taskMatch[1]);
        const action = taskMatch[2];
        if (method === 'GET' && !action) {
          sendJson(res, 200, runtime.workflow.getTask(taskId));
          return;
        }
        if (method === 'POST' && action === 'execute') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.workflow.executeTask(taskId, body));
          return;
        }
        if (method === 'POST' && action === 'resume') {
          const body = await readJsonBody(req);
          sendJson(res, 200, await runtime.workflow.resumeTask(taskId, body));
          return;
        }
        if (method === 'POST' && action === 'cancel') {
          const body = await readJsonBody(req);
          await Promise.resolve(runtime.workflow.cancel(taskId, body));
          sendJson(res, 200, { ok: true, task: runtime.workflow.getTask(taskId) });
          return;
        }
      }

      // Providers
      if (method === 'GET' && pathname === '/v1/providers') {
        sendJson(res, 200, { ok: true, providers: runtime.provider.listProviders() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/providers') {
        const body = await readJsonBody(req);
        if (body.apiKey !== undefined || body.secret !== undefined) {
          const { apiKey, secret, ...cfg } = body;
          const added = await runtime.provider.addProviderWithSecret(cfg, apiKey ?? secret);
          sendJson(res, 200, { ok: true, provider: added });
        } else {
          const added = runtime.provider.addProvider(body);
          sendJson(res, 200, { ok: true, provider: added });
        }
        return;
      }
      if (method === 'POST' && pathname === '/v1/providers/probe') {
        const body = await readJsonBody(req);
        if (!body.providerId) throw new PigException('PIG_INVALID_ARGUMENT', 'providerId is required');
        sendJson(res, 200, { ok: true, result: await runtime.provider.probeProvider(String(body.providerId), body.timeoutMs) });
        return;
      }
      if (method === 'GET' && pathname === '/v1/providers/quota-ledger') {
        const providerId = url.searchParams.get('providerId') || undefined;
        const day = url.searchParams.get('day') || undefined;
        const pc: any = runtime.provider;
        const ledger = typeof pc.getProviderQuotaLedger === 'function' ? pc.getProviderQuotaLedger({ ...(providerId ? { providerId } : {}), ...(day ? { day } : {}) }) : [];
        sendJson(res, 200, { ok: true, ledger, usage: runtime.provider.getTokenUsage() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/providers/quota-policy') {
        const body = await readJsonBody(req);
        const providerId = String(body.providerId || '').trim();
        if (!providerId) throw new PigException('PIG_INVALID_ARGUMENT', 'providerId is required', { retryable: false });
        const pc: any = runtime.provider;
        pc.setProviderQuotaPolicy(providerId, {
          ...(body.modelId !== undefined ? { modelId: String(body.modelId) } : {}),
          ...(body.dailyTokenLimit !== undefined ? { dailyTokenLimit: body.dailyTokenLimit === null ? null : Number(body.dailyTokenLimit) } : {}),
          ...(body.inputPerMillionUsd !== undefined ? { inputPerMillionUsd: Number(body.inputPerMillionUsd) } : {}),
          ...(body.outputPerMillionUsd !== undefined ? { outputPerMillionUsd: Number(body.outputPerMillionUsd) } : {}),
        });
        const status = typeof pc.getProviderDailyQuotaStatus === 'function' ? pc.getProviderDailyQuotaStatus(providerId) : undefined;
        sendJson(res, 200, { ok: true, providerId, quotaStatus: status });
        return;
      }

      // ADR-0013 Tier-1 runtime-managed browser tab bridge (loopback bridge server separate from admin management routes)
      if (method === 'GET' && pathname === '/v1/browser/tab-bridge') {
        sendJson(res, 200, { ok: true, ...runtime.getBrowserTabBridgeStatus() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/browser/tab-bridge/start') {
        const body = await readJsonBody(req);
        const st = await runtime.startBrowserTabBridge({
          allowedDomains: Array.isArray(body.allowedDomains) ? body.allowedDomains.map(String) : [],
          ...(body.port !== undefined ? { port: Number(body.port) } : {}),
          ...(body.defaultTtlMs !== undefined ? { defaultTtlMs: Number(body.defaultTtlMs) } : {}),
          ...(body.maxTtlMs !== undefined ? { maxTtlMs: Number(body.maxTtlMs) } : {}),
          ...(Array.isArray(body.allowedExtensionOrigins) ? { allowedExtensionOrigins: body.allowedExtensionOrigins.map(String) } : {}),
        });
        sendJson(res, 200, { ok: true, ...st });
        return;
      }
      if (method === 'POST' && pathname === '/v1/browser/tab-bridge/grants') {
        const body = await readJsonBody(req);
        const mgr = runtime.getBrowserTabBridgeManager();
        const grant = mgr.grant({
          tabId: Number(body.tabId),
          origin: String(body.origin || ''),
          ...(body.ttlMs !== undefined ? { ttlMs: Number(body.ttlMs) } : {}),
        });
        sendJson(res, 200, { ok: true, ...grant });
        return;
      }
      if (method === 'POST' && pathname === '/v1/browser/tab-bridge/revoke') {
        const body = await readJsonBody(req);
        const revoked = runtime.getBrowserTabBridgeManager().revoke(String(body.bindingId || ''));
        sendJson(res, 200, { ok: true, revoked });
        return;
      }
      if (method === 'POST' && pathname === '/v1/browser/tab-bridge/stop') {
        const stopped = await runtime.stopBrowserTabBridge();
        sendJson(res, 200, { ok: true, stopped, active: false });
        return;
      }

      // External MCP server management (F-07 manager exposed over main HTTP with strict field whitelist and no secret echo)
      if (method === 'GET' && pathname === '/v1/mcp/external-servers') {
        sendJson(res, 200, { ok: true, servers: runtime.getMcpExternalManager().listServers() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/mcp/external-servers/connect') {
        const body = await readJsonBody(req);
        const transport = body.transport === 'stdio' ? 'stdio' : body.transport === 'streamable-http' ? 'streamable-http' : '';
        if (!transport) throw new PigException('PIG_INVALID_ARGUMENT', "transport must be 'streamable-http' or 'stdio'", { retryable: false });
        if (transport === 'streamable-http') {
          let u: URL;
          try { u = new URL(String(body.url || '').trim()); } catch {
            throw new PigException('PIG_INVALID_ARGUMENT', 'valid url is required for streamable-http transport', { retryable: false });
          }
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            throw new PigException('PIG_INVALID_ARGUMENT', 'streamable-http url must use http or https scheme', { retryable: false });
          }
        }
        if (transport === 'stdio' && !String(body.command || '').trim()) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'command is required for stdio transport', { retryable: false });
        }
        const headers: Record<string, string> = {};
        if (body.headers && typeof body.headers === 'object' && !Array.isArray(body.headers)) {
          for (const [k, v] of Object.entries(body.headers as Record<string, unknown>)) {
            if (/cookie/i.test(k)) {
              throw new PigException('PIG_INVALID_ARGUMENT', `header '${k}' is not accepted; use accessToken or OAuth vault credentials`, { retryable: false });
            }
            if (typeof v !== 'string') throw new PigException('PIG_INVALID_ARGUMENT', 'header values must be strings', { retryable: false });
            headers[k] = v.slice(0, 4096);
          }
        }
        const accessToken = body.accessToken !== undefined && body.accessToken !== null ? String(body.accessToken) : undefined;
        const oauthRaw = body.oauth && typeof body.oauth === 'object' && !Array.isArray(body.oauth) ? (body.oauth as Record<string, unknown>) : undefined;
        const oauth = oauthRaw
          ? {
              ...(oauthRaw.redirectUrl !== undefined ? { redirectUrl: String(oauthRaw.redirectUrl) } : {}),
              ...(oauthRaw.scope !== undefined ? { scope: String(oauthRaw.scope) } : {}),
              ...(oauthRaw.clientName !== undefined ? { clientName: String(oauthRaw.clientName) } : {}),
              ...(oauthRaw.autoLoopback !== undefined ? { autoLoopback: oauthRaw.autoLoopback === true } : {}),
            }
          : undefined;
        try {
          const info = await runtime.connectExternalMcpServer({
            serverId: String(body.serverId || '').trim(),
            transport,
            ...(body.url !== undefined ? { url: String(body.url) } : {}),
            ...(body.command !== undefined ? { command: String(body.command) } : {}),
            ...(Array.isArray(body.args) ? { args: body.args.map(String) } : {}),
            ...(Object.keys(headers).length ? { headers } : {}),
            ...(accessToken ? { accessToken } : {}),
            ...(oauth && Object.keys(oauth).length ? { oauth } : {}),
            ...(body.timeoutMs !== undefined ? { timeoutMs: Number(body.timeoutMs) } : {}),
          });
          sendJson(res, 200, { ok: true, server: info });
        } catch (err: unknown) {
          if (err instanceof PigException && err.code === 'PIG_INVALID_ARGUMENT') throw err;
          let msg = String((err as Error)?.message || err || 'external MCP connect failed');
          if (accessToken) msg = msg.split(accessToken).join('[redacted]');
          throw new PigException('PIG_UPSTREAM_ERROR', `External MCP connect failed: ${msg.slice(0, 240)}`, { retryable: true });
        }
        return;
      }
      if (method === 'POST' && pathname === '/v1/mcp/external-servers/disconnect') {
        const body = await readJsonBody(req);
        const serverId = String(body.serverId || '').trim();
        if (!serverId) throw new PigException('PIG_INVALID_ARGUMENT', 'serverId is required', { retryable: false });
        const disconnected = await runtime.disconnectExternalMcpServer(serverId);
        sendJson(res, 200, { ok: true, serverId, disconnected });
        return;
      }

      // Preflight, energy, policy, events
      if (method === 'POST' && pathname === '/v1/preflight') {
        const body = await readJsonBody(req);
        const { opts: preflightOpts, ...spec } = body;
        sendJson(res, 200, await runtime.preflight.run(spec as any, preflightOpts));
        return;
      }
      if (method === 'GET' && pathname === '/v1/energy') {
        sendJson(res, 200, {
          snapshot: await Promise.resolve(runtime.energy.getPowerSnapshot()),
          budget: await Promise.resolve(runtime.energy.getBudgetState()),
        });
        return;
      }
      if (method === 'GET' && pathname === '/v1/energy/mode-schedules') {
        const e: any = runtime.energy;
        sendJson(res, 200, {
          ok: true,
          schedules: e.getModeSchedules(),
          mode: e.getMode(),
          manualHoldMs: e.getModeManualHoldMs(),
          manualHoldUntilMs: e.getManualHoldUntilMs(),
          lastScheduleRuleId: e.getLastScheduleRuleId(),
        });
        return;
      }
      if (method === 'POST' && pathname === '/v1/energy/mode-schedules') {
        const body = await readJsonBody(req);
        const e: any = runtime.energy;
        if (!Array.isArray(body.schedules)) throw new PigException('PIG_INVALID_ARGUMENT', 'schedules array is required', { retryable: false });
        const out = e.setModeSchedules(body.schedules, {
          ...(body.applyNow !== undefined ? { applyNow: body.applyNow === true } : {}),
          ...(body.intervalMs !== undefined ? { intervalMs: Number(body.intervalMs) } : {}),
        });
        sendJson(res, 200, { ok: true, ...out, mode: e.getMode() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/energy/mode-schedules/apply') {
        const body = await readJsonBody(req);
        const e: any = runtime.energy;
        const out = e.applyModeSchedule({
          ...(body.atMs !== undefined ? { atMs: Number(body.atMs) } : {}),
          ...(body.sceneTag !== undefined ? { sceneTag: String(body.sceneTag) } : {}),
          ...(body.powerSource !== undefined ? { powerSource: String(body.powerSource) } : {}),
          ...(body.ignoreManualHold === true ? { ignoreManualHold: true } : {}),
        });
        sendJson(res, 200, { ok: true, ...out, mode: e.getMode() });
        return;
      }
      if (method === 'GET' && pathname === '/v1/display/documents/relay-outbox') {
        const status = url.searchParams.get('status');
        const lim = url.searchParams.get('limit');
        const items = runtime.getDisplayPeerRelayOutbox().list({
          ...(status ? { status } : {}),
          ...(lim ? { limit: Number(lim) } : {}),
        });
        sendJson(res, 200, { ok: true, items });
        return;
      }
      if (method === 'POST' && pathname === '/v1/display/documents/relay-enqueue') {
        const body = await readJsonBody(req);
        const rec = runtime.getDisplayPeerRelayOutbox().enqueue(String(body.peerBaseUrl ?? ''), String(body.action ?? ''), (body.body ?? {}) as Record<string, unknown>, {
          ...(body.allowInsecureHttp !== undefined ? { allowInsecureHttp: body.allowInsecureHttp === true } : {}),
          ...(body.maxAttempts !== undefined ? { maxAttempts: Number(body.maxAttempts) } : {}),
          ...(body.backoffBaseMs !== undefined ? { backoffBaseMs: Number(body.backoffBaseMs) } : {}),
        });
        sendJson(res, 200, { ok: true, ...rec });
        return;
      }
      if (method === 'POST' && pathname === '/v1/display/documents/relay-flush') {
        const body = await readJsonBody(req);
        const out = await runtime.getDisplayPeerRelayOutbox().flush({
          ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
          ...(body.force !== undefined ? { force: body.force === true } : {}),
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (method === 'GET' && pathname === '/v1/display/documents') {
        const id = url.searchParams.get('id');
        if (id !== null) {
          const doc = runtime.display.getDocument(id);
          if (!doc) throw new PigException('PIG_NOT_FOUND', `Document '${id}' not found`, { retryable: false });
          sendJson(res, 200, { ok: true, document: doc });
        } else {
          sendJson(res, 200, { ok: true, documents: runtime.display.listDocuments({ includeClosed: url.searchParams.get('includeClosed') === 'true' }) });
        }
        return;
      }
      if (method === 'POST' && pathname === '/v1/display/documents/open') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, document: runtime.display.pushDocument(body as any) });
        return;
      }
      if (method === 'POST' && pathname === '/v1/display/documents/patch') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, document: runtime.display.patchDocument(String(body.documentId || ''), { baseRev: Number(body.baseRev), ops: body.ops }) });
        return;
      }
      if (method === 'POST' && pathname === '/v1/display/documents/replace') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, document: runtime.display.replaceDocument(String(body.documentId || ''), { baseRev: Number(body.baseRev), content: String(body.content ?? '') }) });
        return;
      }
      if (method === 'POST' && pathname === '/v1/display/documents/close') {
        const body = await readJsonBody(req);
        sendJson(res, 200, { ok: true, document: runtime.display.closeDocument(String(body.documentId || ''), { ...(body.baseRev !== undefined ? { baseRev: Number(body.baseRev) } : {}) }) });
        return;
      }

      if (method === 'GET' && pathname === '/v1/deployment-policy') {
        sendJson(res, 200, { ok: true, policy: runtime.getDeploymentPolicy() });
        return;
      }
      if (method === 'GET' && pathname === '/v1/deployment-policy/plan') {
        const out = await runtime.applyDeploymentPolicy({ dryRun: true });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/deployment-policy/apply') {
        const body = await readJsonBody(req);
        const out = await runtime.applyDeploymentPolicy({
          ...(body.dryRun !== undefined ? { dryRun: body.dryRun !== false } : {}),
          ...(body.approvedBy !== undefined ? { approvedBy: String(body.approvedBy) } : {}),
          ...(Array.isArray(body.candidatePluginIds) ? { candidatePluginIds: body.candidatePluginIds.map(String) } : {}),
        });
        sendJson(res, 200, out);
        return;
      }

      if (method === 'GET' && pathname === '/v1/deployment-policy/data-replicas') {
        sendJson(res, 200, runtime.applyDataReplicaPolicy({ dryRun: true }));
        return;
      }
      if (method === 'POST' && pathname === '/v1/deployment-policy/data-replicas') {
        const body = await readJsonBody(req);
        const out = runtime.applyDataReplicaPolicy({
          ...(body.dryRun !== undefined ? { dryRun: body.dryRun !== false } : {}),
          ...(Array.isArray(body.namespaces) ? { namespaces: body.namespaces.map(String) } : {}),
          ...(body.approvedBy !== undefined ? { approvedBy: String(body.approvedBy) } : {}),
        });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/deployment-policy/placement-score') {
        const body = await readJsonBody(req);
        const out = await runtime.scoreDeploymentPlacement(body as Record<string, unknown> & { capabilityId: string });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'POST' && pathname === '/v1/deployment-policy') {
        const body = await readJsonBody(req);
        const policy = runtime.setDeploymentPolicy(body);
        sendJson(res, 200, { ok: true, policy });
        return;
      }

      if (method === 'GET' && pathname === '/v1/memory/pending-edges') {
        const namespace = url.searchParams.get('namespace');
        const limRaw = url.searchParams.get('limit');
        const items = (runtime.memory as any).listPendingEdges({
          ...(namespace ? { namespace } : {}),
          ...(limRaw !== null && limRaw !== '' ? { limit: Number(limRaw) } : {}),
          caller: httpCaller,
        });
        sendJson(res, 200, { ok: true, items });
        return;
      }
      if (method === 'POST' && pathname === '/v1/memory/pending-edges/reextract') {
        const body = await readJsonBody(req);
        const out = await runtime.reextractPendingMemoryEdges({
          ...(body.namespace !== undefined ? { namespace: String(body.namespace) } : {}),
          ...(body.limit !== undefined ? { limit: Number(body.limit) } : {}),
          ...(body.approvedBy !== undefined ? { approvedBy: String(body.approvedBy) } : {}),
          caller: httpCaller,
        });
        sendJson(res, 200, out);
        return;
      }
      if (method === 'GET' && pathname === '/v1/observability/otlp') {
        sendJson(res, 200, { ok: true, ...runtime.getOtlpTraceExporterStatus() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/observability/otlp/start') {
        const body = await readJsonBody(req);
        const out = await runtime.startOtlpTraceExporter({
          endpoint: String(body.endpoint ?? ''),
          enabled: body.enabled === true,
          ...(body.serviceName !== undefined ? { serviceName: String(body.serviceName) } : {}),
          ...(body.serviceInstanceId !== undefined ? { serviceInstanceId: String(body.serviceInstanceId) } : {}),
          ...(body.maxQueueSize !== undefined ? { maxQueueSize: Number(body.maxQueueSize) } : {}),
          ...(body.batchSize !== undefined ? { batchSize: Number(body.batchSize) } : {}),
          ...(body.flushIntervalMs !== undefined ? { flushIntervalMs: Number(body.flushIntervalMs) } : {}),
          ...(body.timeoutMs !== undefined ? { timeoutMs: Number(body.timeoutMs) } : {}),
          ...(body.allowInsecureHttp !== undefined ? { allowInsecureHttp: body.allowInsecureHttp === true } : {}),
          ...(body.headers && typeof body.headers === 'object' ? { headers: body.headers as Record<string, string> } : {}),
          ...(body.pattern !== undefined ? { pattern: String(body.pattern) } : {}),
          ...(body.approvedBy !== undefined ? { approvedBy: String(body.approvedBy) } : {}),
        });
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (method === 'POST' && pathname === '/v1/observability/otlp/stop') {
        const out = await runtime.stopOtlpTraceExporter();
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (method === 'GET' && pathname === '/v1/account-bindings') {
        const reg = runtime.getAccountBindingRegistry();
        const id = url.searchParams.get('accountId');
        if (id !== null) {
          const b = reg.get(id);
          if (!b) throw new PigException('PIG_NOT_FOUND', `AccountBinding '${id}' not found`, { retryable: false });
          sendJson(res, 200, { ok: true, binding: b });
        } else {
          const connectorId = url.searchParams.get('connectorId');
          sendJson(res, 200, { ok: true, bindings: reg.list(connectorId ? { connectorId } : undefined) });
        }
        return;
      }
      if (method === 'POST' && pathname === '/v1/account-bindings') {
        const body = await readJsonBody(req);
        const binding = runtime.getAccountBindingRegistry().create(body as Record<string, unknown>);
        sendJson(res, 200, { ok: true, binding });
        return;
      }
      if (method === 'POST' && pathname === '/v1/account-bindings/update') {
        const body = await readJsonBody(req);
        const accountId = typeof body.accountId === 'string' ? body.accountId : '';
        const patch = body.patch;
        if (!accountId || !patch || typeof patch !== 'object' || Array.isArray(patch)) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'accountId and object patch are required', { retryable: false });
        }
        const binding = runtime.getAccountBindingRegistry().update(accountId, patch as Record<string, unknown>);
        sendJson(res, 200, { ok: true, binding });
        return;
      }
      if (method === 'POST' && pathname === '/v1/account-bindings/delete') {
        const body = await readJsonBody(req);
        const accountId = typeof body.accountId === 'string' ? body.accountId : '';
        if (!accountId) throw new PigException('PIG_INVALID_ARGUMENT', 'accountId is required', { retryable: false });
        const deleted = runtime.getAccountBindingRegistry().delete(accountId);
        sendJson(res, 200, { ok: true, deleted });
        return;
      }
      if (method === 'POST' && pathname === '/v1/account-bindings/check-target') {
        const body = await readJsonBody(req);
        const accountId = typeof body.accountId === 'string' ? body.accountId : '';
        if (!accountId) throw new PigException('PIG_INVALID_ARGUMENT', 'accountId is required', { retryable: false });
        const b = runtime.getAccountBindingRegistry().get(accountId);
        if (!b) throw new PigException('PIG_NOT_FOUND', `AccountBinding '${accountId}' not found`, { retryable: false });
        const check = isTargetUrlAllowedForBinding(b, String(body.targetUrl || ''));
        sendJson(res, 200, {
          ok: true,
          allowed: check.ok,
          ...(check.reason ? { reason: check.reason } : {}),
          ...(check.host ? { host: check.host } : {}),
        });
        return;
      }

      if (method === 'GET' && pathname === '/v1/energy/autonomy-ladder') {
        sendJson(res, 200, { ok: true, ...runtime.getEnergyAutonomyStatus() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/energy/autonomy-ladder/start') {
        const body = await readJsonBody(req);
        const ctrl = runtime.startEnergyAutonomy({
          ...(body.thresholds && typeof body.thresholds === 'object' ? { thresholds: body.thresholds } : {}),
          ...(body.subscribeSnapshots !== undefined ? { subscribeSnapshots: body.subscribeSnapshots === true } : {}),
        });
        sendJson(res, 200, { ok: true, ...ctrl.getStatus() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/energy/autonomy-ladder/stop') {
        const stopped = runtime.stopEnergyAutonomy();
        sendJson(res, 200, { ok: true, stopped, ...runtime.getEnergyAutonomyStatus() });
        return;
      }
      if (method === 'POST' && pathname === '/v1/energy/autonomy-ladder/evaluate') {
        const body = await readJsonBody(req);
        const ctrl = runtime.getEnergyAutonomyController();
        const out = await ctrl.evaluateNow({ ...(body.atMs !== undefined ? { atMs: Number(body.atMs) } : {}) });
        sendJson(res, 200, { ok: true, status: out });
        return;
      }

      if (method === 'GET' && pathname === '/v1/policy/audit') {
        const rows = runtime.db.raw
          .prepare('SELECT * FROM audit_log ORDER BY seq ASC LIMIT 2000')
          .all() as unknown as Array<Record<string, unknown>>;
        const verification = runtime.policy.verifyAuditChain();
        sendJson(res, 200, { ok: true, entries: rows, audit: rows, verification });
        return;
      }
      if (method === 'POST' && pathname === '/v1/policy/panic') {
        const body = await readJsonBody(req);
        if (body.active) runtime.policy.triggerPanic();
        else runtime.policy.clearPanic();
        sendJson(res, 200, { ok: true, active: runtime.policy.isPanicActive() });
        return;
      }
      // EventBus DLQ 管理与历史区间补洞（W2-EV 可选方法存在时才开放）
      if (method === 'GET' && pathname === '/v1/events/dlq') {
        const evBus = runtime.events as any;
        if (typeof evBus.listDlq !== 'function') throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'EventBus 不支持 listDlq');
        const opts: Record<string, unknown> = {};
        if (url.searchParams.has('limit')) opts.limit = Number(url.searchParams.get('limit'));
        if (url.searchParams.get('type')) opts.type = url.searchParams.get('type');
        if (url.searchParams.get('consumerId')) opts.consumerId = url.searchParams.get('consumerId');
        const rows = await Promise.resolve(evBus.listDlq(opts));
        sendJson(res, 200, { ok: true, items: Array.isArray(rows) ? rows : (rows?.items ?? []), dlq: Array.isArray(rows) ? rows : (rows?.items ?? rows) });
        return;
      }
      if (method === 'POST' && pathname === '/v1/events/dlq/replay') {
        const evBus = runtime.events as any;
        if (typeof evBus.replayDlq !== 'function') throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'EventBus 不支持 replayDlq');
        const body = await readJsonBody(req);
        const out = await Promise.resolve(evBus.replayDlq(body));
        sendJson(res, 200, { ok: out?.ok !== false, result: out });
        return;
      }
      if (method === 'POST' && pathname === '/v1/events:missing') {
        const evBus = runtime.events as any;
        if (typeof evBus.getPublishedRange !== 'function') throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'EventBus 不支持 getPublishedRange');
        const body = await readJsonBody(req);
        const rangeRes = await Promise.resolve(evBus.getPublishedRange(String(body.source || ''), Number(body.fromSeq || 0), Number(body.toSeq || 0)));
        const events = Array.isArray(rangeRes) ? rangeRes : (Array.isArray(rangeRes?.events) ? rangeRes.events : []);
        sendJson(res, 200, { ok: true, events });
        return;
      }
      // T-14: signed cross-node capability token revocation gossip (issuer signature + SAS peer transport auth)
      if (method === 'POST' && pathname === '/v1/policy/revocations/gossip') {
        if (!isLoopback && !verifiedNodeId) {
          sendJson(res, 401, { ok: false, error: { code: 'PIG_UNAUTHENTICATED', message: 'Revocation gossip requires SAS node signature headers' } });
          return;
        }
        const body = await readJsonBody(req);
        const senderNodeId = verifiedNodeId ?? (typeof body.senderNodeId === 'string' && body.senderNodeId.length <= 128 && body.senderNodeId ? body.senderNodeId : 'loopback');
        const out = runtime.policy.applyRevocationGossip(body.records ?? [], {
          senderNodeId,
          isIssuerTrusted: (pub: string) => isTrustedRevocationIssuer(runtime, pub),
        });
        if (out.accepted > 0 && Array.isArray(body.records)) {
          const acceptedSet = new Set(out.acceptedRecordIds || []);
          const newRecs = (body.records as Array<{ recordId?: string }>).filter((r): r is { recordId: string } => Boolean(r && typeof r.recordId === 'string' && acceptedSet.has(r.recordId)));
          const excludeIds = [senderNodeId, ...(typeof body.senderNodeId === 'string' ? [body.senderNodeId] : [])];
          void relayNewRevocationRecords(runtime, newRecs as any, { excludePeerNodeIds: excludeIds }).catch(() => undefined);
        }
        sendJson(res, 200, {
          ok: out.rejected.length === 0 || out.accepted > 0,
          ...out,
          records: runtime.policy.exportRevocationGossip().slice(-2000),
        });
        return;
      }
      if (method === 'POST' && pathname === '/v1/policy/revocations') {
        if (!isLoopback) {
          const devAuth = (req as any)._pigDeviceAuth;
          if (!devAuth || !runtime.mobileAuth?.hasScope?.(devAuth, 'admin')) {
            sendJson(res, 403, { ok: false, error: { code: 'PIG_FORBIDDEN', message: 'Local token revocation requires loopback or admin device scope' } });
            return;
          }
        }
        const body = await readJsonBody(req);
        const out = await revokeTokenAndGossipOnRuntime(runtime, body as any);
        sendJson(res, 200, { ok: true, ...out });
        return;
      }
      if (method === 'POST' && pathname === '/v1/events:ingest') {
        const body = await readJsonBody(req);
        const devAuthEv = (req as any)._pigDeviceAuth;
        // Bind inbox consumerId to authenticated identity so remote callers cannot rotate consumerId to bypass dedup.
        const consumerId = verifiedNodeId
          ? `node:${verifiedNodeId}`
          : (devAuthEv?.deviceId
            ? `device:${devAuthEv.deviceId}`
            : (isLoopback ? (body.consumerId ? String(body.consumerId) : undefined) : 'http-remote-ingest'));
        const out: any = await Promise.resolve(runtime.events.ingestRemote(body.events ?? [], consumerId));
        if (out && out.ok === false && Array.isArray(out.deliveredEventIds) && out.deliveredEventIds.length === 0) {
          sendJson(res, 503, { ok: false, deliveredEventIds: [], result: out, error: { code: 'PIG_UPSTREAM_ERROR', message: '事件远端入库全部失败', retryable: true } });
          return;
        }
        sendJson(res, 200, { ok: true, deliveredEventIds: out.deliveredEventIds, result: out });
        return;
      }

      throw new PigException('PIG_NOT_FOUND', `Route not found: ${method} ${pathname}`);
    } catch (err) {
      const pig = toPigException(err);
      const status = statusForCode(pig.code);
      if (!res.headersSent) {
        const details = (pig as any).details;
        sendJson(res, status, {
          ok: false,
          error: pig.toPigError(),
          ...(details !== undefined ? { details } : {}),
          ...(details?.permissionRequest ? { permissionRequest: details.permissionRequest } : {}),
        });
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  }) as http.Server & { sseClients: Set<http.ServerResponse> };

  server.sseClients = sseClients;
  return server;
}

export class RuntimeHttpServer {
  readonly runtime: NodeRuntime;
  readonly server: http.Server & { sseClients: Set<http.ServerResponse> };
  url = '';
  host = '';
  port = 0;

  constructor(runtime: NodeRuntime) {
    this.runtime = runtime;
    this.server = createHttpApiServer(runtime);
  }

  async start(port = 0, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    if (this.server.listening) {
      return { host: this.host || host, port: this.port, url: this.url };
    }
    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => reject(err);
      this.server.once('error', onError);
      this.server.listen(port, host, () => {
        this.server.off('error', onError);
        resolve();
      });
    });
    const addr = this.server.address() as AddressInfo;
    this.host = host;
    this.port = addr.port;
    this.url = `http://${host}:${addr.port}`;
    return { host, port: addr.port, url: this.url };
  }

  async stop(): Promise<void> {
    for (const res of [...this.server.sseClients]) {
      try {
        res.end();
      } catch {
        // ignore already closed sockets
      }
    }
    this.server.sseClients.clear();
    (this.server as any).closeAllConnections?.();
    if (!this.server.listening) return;
    await new Promise<void>((resolve) => {
      this.server.close(() => resolve());
      (this.server as any).closeAllConnections?.();
    });
    this.url = '';
  }
}
