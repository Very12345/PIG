/**
 * 新生态 HTTP 接口（Lead 集成层）：
 * - 官方插件市场与热插拔管理、配置（secret 进 Vault）
 * - 基线 15 场景桥接计划与执行、历史运行记录
 * - Core 拓扑、内部状态可视化、分 Core 有效配置
 * - 移动设备 SAS 配对、设备令牌与细粒度作用域管理
 * - /mobile 自适应 PWA 静态托管
 */
import os from 'node:os';
import http from 'node:http';
import { PigException, toPigException } from '@pig/contract';
import type { NodeRuntime } from './node-runtime.js';
import { MOBILE_ASSETS } from './mobile-bundle.js';

const STATUS_MAP: Record<string, number> = {
  PIG_INVALID_ARGUMENT: 400,
  PIG_SCHEMA_MISMATCH: 400,
  PIG_PLUGIN_NOT_CONFIGURED: 400,
  PIG_UNAUTHENTICATED: 401,
  PIG_FORBIDDEN: 403,
  PIG_NOT_FOUND: 404,
  PIG_PRECONDITION_FAILED: 409,
  PIG_CONFLICT: 409,
  PIG_CAPABILITY_UNAVAILABLE: 503,
  PIG_ENERGY_CONSTRAINT: 503,
  PIG_TIMEOUT: 504,
  PIG_RATE_LIMITED: 429,
  PIG_RESOURCE_EXHAUSTED: 429,
  PIG_UPSTREAM_ERROR: 502,
};

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body ?? null));
}

function statusForFailure(out: any, fallback = 400): number {
  const code = out?.code || out?.error?.code;
  if (typeof code === 'string' && STATUS_MAP[code]) return STATUS_MAP[code];
  return fallback;
}

function assertJsonContentType(req: http.IncomingMessage): void {
  const rawCt = req.headers['content-type'];
  const ct = String(Array.isArray(rawCt) ? rawCt[0] : rawCt || '').split(';')[0].trim().toLowerCase();
  if (!ct || ct === 'application/json' || ct.endsWith('+json')) return;
  throw new PigException('PIG_INVALID_ARGUMENT', `不支持 Content-Type '${ct}'：JSON 接口要求 application/json`, { retryable: false });
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  assertJsonContentType(req);
  if ((req as any)._prefetchedRawBody !== undefined) {
    const rawCached = String((req as any)._prefetchedRawBody).trim();
    if (!rawCached) return {};
    try {
      const v = JSON.parse(rawCached);
      return v && typeof v === 'object' ? v as Record<string, any> : { value: v };
    } catch {
      throw new PigException('PIG_INVALID_ARGUMENT', '请求体不是合法 JSON');
    }
  }
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const ch of req) {
    total += (ch as Buffer).length;
    if (total > 32 * 1024 * 1024) throw new PigException('PIG_INVALID_ARGUMENT', '请求体过大（上限 32MB）');
    chunks.push(Buffer.from(ch as Uint8Array));
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v as Record<string, any> : { value: v };
  } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', '请求体不是合法 JSON');
  }
}

export function isLoopbackRequest(req: http.IncomingMessage): boolean {
  const addr = String(req.socket?.remoteAddress || '');
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr === '';
}

const INSPECT_READ_ONLY_ACTIONS = new Set(['get', 'list', 'query', 'get_config', 'status', 'inspect']);

/** 合并后的 inspect 参数是否属于纯只读视图（未识别 action 与 refreshTailscale=true 均按非只读处理）。 */
export function isReadOnlyInspectParams(params: Record<string, any> | undefined): boolean {
  const p = params || {};
  if (p.refreshTailscale === true) return false;
  const action = typeof p.action === 'string' ? p.action.trim() : '';
  return !action || INSPECT_READ_ONLY_ACTIONS.has(action);
}

/** 计算局域网移动设备访问 HTTP 路由所需的 scope；返回 'admin' 表示默认不开放给普通移动令牌。 */
export function requiredScopeForRequest(
  method: string,
  pathname: string,
  body?: Record<string, any>,
  query?: URLSearchParams,
): string {
  const m = method.toUpperCase();
  if (pathname.startsWith('/v1/mobile/pair/')) return 'admin';
  if (pathname.startsWith('/v1/mobile/devices')) return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/providers/quota-ledger') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/providers/quota-policy') return 'admin';
  if (pathname === '/v1/browser/tab-bridge' || pathname.startsWith('/v1/browser/tab-bridge/')) return 'admin';
  if (pathname === '/v1/deployment-policy') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/deployment-policy/plan') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/deployment-policy/apply') return 'admin';
  if (pathname === '/v1/deployment-policy/placement-score') return 'cores:read';
  if (pathname === '/v1/deployment-policy/data-replicas') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/account-bindings') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/account-bindings/update' || pathname === '/v1/account-bindings/delete') return 'admin';
  if (pathname === '/v1/account-bindings/check-target') return 'cores:read';
  if (pathname === '/v1/observability/otlp') return 'cores:read';
  if (pathname === '/v1/observability/otlp/start' || pathname === '/v1/observability/otlp/stop') return 'admin';
  if (pathname === '/v1/energy/autonomy-ladder') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname.startsWith('/v1/energy/autonomy-ladder/')) return 'admin';
  if (pathname === '/v1/energy/mode-schedules' || pathname.startsWith('/v1/energy/mode-schedules/')) {
    return m === 'GET' ? 'cores:read' : 'admin';
  }
  if (pathname === '/v1/mcp/external-servers' || pathname.startsWith('/v1/mcp/external-servers/')) {
    return m === 'GET' ? 'cores:read' : 'admin';
  }
  if (pathname === '/v1/chat' || pathname.startsWith('/v1/pet/chat') || pathname.startsWith('/v1/ui/chat')) {
    if (m === 'GET') return 'chat';
    const mode = body && typeof body.mode === 'string' ? body.mode : '';
    if (mode === 'agent') return 'admin';
    if (mode === 'external_agent') return body?.allowWrite === true ? 'admin' : 'chat';
    if (body?.allowWrite === true) return 'admin';
    if ((mode === 'plan' || mode === 'decompose') && body?.run === true) return 'admin';
    const msg = String(body?.message || body?.text || '');
    if (/^(记住|帮我记一下|记一下)\s*[:：]\s*/.test(msg)) return 'memory:write';
    return 'chat';
  }
  if (pathname.startsWith('/v1/chat/')) return 'chat';
  if (pathname.startsWith('/v1/pet/voice')) return 'voice';
  if (pathname === '/v1/capabilities/invoke') return requiredScopeForCapability(String(body?.capabilityId || ''));
  if (pathname.startsWith('/v1/memory/query') || pathname.startsWith('/v1/memory/graph')) return 'memory:read';
  if (pathname === '/v1/memory/pending-edges') return m === 'GET' ? 'memory:read' : 'memory:write';
  if (pathname === '/v1/memory/pending-edges/reextract') return 'memory:write';
  if (pathname.startsWith('/v1/memory/')) return 'memory:write';
  if (pathname.startsWith('/v1/approvals')) {
    if (m === 'GET' && pathname === '/v1/approvals') return 'approvals:read';
    return pathname.endsWith('/resolve') ? 'approvals:decide' : 'approvals:read';
  }
  if (pathname.startsWith('/v1/scenarios/')) {
    if (m === 'GET' && (pathname.endsWith('/bridge-plan') || pathname === '/v1/scenarios/catalog' || pathname === '/v1/scenarios/runs')) return 'cores:read';
    return 'scenarios:run';
  }
  if (pathname === '/v1/capabilities') return 'cores:read';
  if (pathname === '/v1/ui/demo-approval-task') return 'scenarios:run';
  if (pathname.startsWith('/v1/plugins/')) return m === 'GET' ? 'plugins:read' : 'plugins:manage';
  if (pathname.startsWith('/v1/cores/inspect/')) {
    const queryParams: Record<string, any> = {};
    if (query) for (const [k, v] of query.entries()) queryParams[k] = v;
    const merged = { ...queryParams, ...(body && typeof body === 'object' ? body : {}) };
    return isReadOnlyInspectParams(merged) ? 'cores:read' : 'admin';
  }
  if (pathname === '/v1/cores/status' || pathname === '/v1/cores/topology') return 'cores:read';
  if (pathname.startsWith('/v1/cores/config')) return 'admin';
  if (pathname === '/v1/energy' || pathname === '/v1/remote/tailscale' || pathname.startsWith('/v1/display/inbox')) return 'cores:read';
  if (pathname === '/v1/display/documents') return m === 'GET' ? 'cores:read' : 'admin';
  if (pathname === '/v1/display/documents/relay-outbox') return 'cores:read';
  if (pathname.startsWith('/v1/display/documents/')) return 'admin';
  if (pathname === '/v1/display/notify') return 'admin';
  if (pathname === '/v1/display/mark-read') return 'approvals:read';
  if (pathname.startsWith('/v1/data/sync/')) return 'admin';
  if (pathname === '/v1/data/objects' || (pathname.startsWith('/v1/data/') && m !== 'GET' && pathname !== '/v1/data/search')) {
    return 'memory:write';
  }
  if (pathname.startsWith('/v1/data/search') || pathname.startsWith('/v1/data/object')) return 'memory:read';
  if (pathname.startsWith('/v1/camera/')) return m === 'GET' ? 'cores:read' : 'media:camera';
  return 'admin';
}

/** 局域网设备经能力网关调用时的细粒度 scope（防止拿到普通 chat token 就能任意执行命令）。 */
export function requiredScopeForCapability(capabilityId: string): string {
  const c = String(capabilityId || '');
  if (/^(speech\.|ai\.pig\.asr\.)/.test(c)) return 'voice';
  if (c === 'memory.propose' || c === 'memory.feedback' || c === 'data.put_object') return 'memory:write';
  if (/^(memory\.|data\.read_object|data\.search)/.test(c)) return 'memory:read';
  if (/^(search\.query|analysis\.decompose|model\.complete$|ai\.pig\.llm\.complete$)/.test(c)) return 'chat';
  if (/^(feishu\.|mail\.|rss\.|ics\.|web\.)/.test(c)) return 'plugins:manage';
  return 'admin';
}

export function computeLanBaseUrls(port: number): { lanBaseUrls: string[]; lanMobileUrls: string[] } {
  const urls: string[] = [];
  for (const infos of Object.values(os.networkInterfaces())) {
    for (const ni of infos || []) {
      if (ni.family === 'IPv4' && !ni.internal && !ni.address.startsWith('169.254.')) {
        urls.push(`http://${ni.address}:${port}`);
      }
    }
  }
  return { lanBaseUrls: urls, lanMobileUrls: urls.map((u) => `${u}/mobile/`) };
}


/** 把 CoreInspector 返回的数据补齐前端专用可视化面板读取的别名字段（保留全部原始字段）。 */
function normalizeInspectForUi(coreId: string, data: any): Record<string, any> {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return { result: data };
  const out: Record<string, any> = { ...data };
  const toObjMap = (arr: any): Record<string, number> => {
    if (!arr || typeof arr !== 'object') return {};
    if (Array.isArray(arr)) {
      const m: Record<string, number> = {};
      for (const it of arr) {
        const k = String(it?.value ?? it?.key ?? it?.name ?? '');
        if (k) m[k] = Number(it?.count ?? it?.n ?? 0);
      }
      return m;
    }
    return arr as Record<string, number>;
  };
  if (coreId === 'memory') {
    const d = data.distributions || {};
    out.items = Array.isArray(data.items) ? data.items : (data.recent || data.recent30 || []);
    out.conflicts = Array.isArray(data.conflicts) ? data.conflicts : (data.conflictGroups || []);
    out.distributions = {
      ...d,
      byKind: toObjMap(d.byKind || d.kind),
      byMaturity: toObjMap(d.byMaturity || d.maturity),
      bySourceKind: toObjMap(d.bySourceKind || d.sourceKind),
      byStatus: toObjMap(d.byStatus || d.status),
    };
  } else if (coreId === 'data') {
    if (data.blobCas) out.blobs = { count: data.blobCas.files ?? data.blobCas.tableBlobCount ?? 0, totalBytes: data.blobCas.bytes ?? data.blobCas.tableBytes ?? 0 };
    if (Array.isArray(data.recentObjects)) {
      out.recentObjects = data.recentObjects.map((o: any) => ({ ...o, versionHash: o.versionHash || o.versionId || o.head, ref: o.ref || (o.namespace && o.objectId ? `pig://${o.namespace}/${o.objectId}` : undefined) }));
    }
  } else if (coreId === 'evolution') {
    out.plugins = Array.isArray(data.plugins) ? data.plugins : (data.installedPlugins || []);
    const props = Array.isArray(data.proposals) ? data.proposals : [];
    const cols: Record<string, any[]> = { draft: [], ready_for_approval: [], active: [], rolled_back: [], staged: [], test_failed: [] };
    for (const p of props) {
      const st = String(p.status || 'draft');
      if (!cols[st]) cols[st] = [];
      cols[st].push(p);
    }
    const rawPipe = data.pipeline;
    out.pipeline = (Array.isArray(rawPipe) || !rawPipe || Object.keys(rawPipe).length === 0) ? cols : { ...cols, ...rawPipe };
  } else if (coreId === 'calc') {
    if (Array.isArray(data.nodeMeta) && Array.isArray(data.nodes)) {
      out.nodes = data.nodeMeta.map((nm: any) => {
        const found = data.nodes.find((n: any) => n.nodeId === nm.nodeId);
        return { ...nm, capabilityCount: nm.capabilityCount ?? found?.capabilityCount ?? 0 };
      });
    }
  } else if (coreId === 'energy') {
    if (data.snapshot && typeof data.snapshot === 'object') {
      const th = data.snapshot.thermal;
      out.snapshot = {
        ...data.snapshot,
        temperatureC: data.snapshot.temperatureC ?? th?.tempC ?? null,
        quality: data.snapshot.batteryPercent?.meta?.quality || data.snapshot.quality || 'unknown',
      };
    }
    if (Array.isArray(data.history)) {
      out.history = data.history.map((h: any) => (typeof h === 'number' ? h : { ...h, value: h?.avgWatts ?? h?.avg_watts ?? h?.ewmaWatts ?? h?.powerW ?? h?.value ?? 0 }));
    }
  } else if (coreId === 'life') {
    if (!Array.isArray(data.proactiveLog)) {
      const bc = data.byChannel || {};
      const merged: any[] = [];
      for (const k of Object.keys(bc)) {
        const samples = Array.isArray(bc[k]?.samples) ? bc[k].samples : (Array.isArray(bc[k]) ? bc[k] : []);
        for (const s of samples) merged.push({ ...s, channel: s.channel || k });
      }
      out.proactiveLog = merged;
    }
  }
  return out;
}

/** 供 http-server 在主路由前调用；已处理返回 true，否则返回 false。 */
export async function handleEcosystemHttpRequest(
  runtime: NodeRuntime,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // 1) /mobile 移动/平板自适应 PWA 静态壳（公开静态资源，接口鉴权由 http-server 层控制）
  if (method === 'GET' && (pathname === '/mobile' || pathname === '/mobile/' || pathname.startsWith('/mobile/'))) {
    const key = (pathname === '/mobile' || pathname === '/mobile/' || pathname === '/mobile/index.html')
      ? 'index.html'
      : pathname.slice('/mobile/'.length);
    const asset = MOBILE_ASSETS[key];
    if (!asset) {
      sendJson(res, 404, { ok: false, error: { code: 'PIG_NOT_FOUND', message: `mobile asset not found: ${key}` } });
      return true;
    }
    res.statusCode = 200;
    res.setHeader('content-type', asset.contentType);
    res.setHeader('cache-control', key === 'index.html' || key.endsWith('.js') ? 'no-cache' : 'public, max-age=3600');
    if (key === 'sw.js') res.setHeader('service-worker-allowed', '/mobile/');
    if (asset.base64) res.end(Buffer.from(asset.body, 'base64'));
    else res.end(asset.body, 'utf8');
    return true;
  }

  const relevantPrefixes = [
    '/v1/plugins', '/v1/scenarios', '/v1/cores/topology', '/v1/cores/inspect/', '/v1/cores/config', '/v1/mobile/',
  ];
  if (!relevantPrefixes.some((p) => pathname === p || pathname.startsWith(p))) return false;

  try {
    const pe: any = (runtime as any).pluginEcosystem;
    const sb: any = (runtime as any).scenarioBridge;
    const ci: any = (runtime as any).coreInspector;
    const cc: any = (runtime as any).coreConfig;
    const ma: any = (runtime as any).mobileAuth;
    const loopback = isLoopbackRequest(req);
    const port = Number((runtime as any).httpPort || url.port || 17890);

    // ---------- 移动设备配对与权限管理 ----------
    if (pathname === '/v1/mobile/pair/start' && method === 'POST') {
      if (!loopback) {
        sendJson(res, 403, { ok: false, error: { code: 'PIG_FORBIDDEN', message: '发起 SAS 配对码只能在电脑本机控制台操作（防止局域网任意设备自行发码配对）' } });
        return true;
      }
      const body = await readBody(req);
      const r = ma.startPairing(body || {});
      const lan = computeLanBaseUrls(port);
      sendJson(res, 200, { ok: true, ...r, ...lan });
      return true;
    }
    if (pathname === '/v1/mobile/pair/confirm' && method === 'POST') {
      const body = await readBody(req);
      try {
        const r = ma.confirmPairing(body || {});
        sendJson(res, 200, { ok: true, ...r });
      } catch (e) {
        const peErr = toPigException(e);
        sendJson(res, peErr.code === 'PIG_FORBIDDEN' ? 403 : 400, { ok: false, error: { code: peErr.code, message: peErr.message } });
      }
      return true;
    }
    if (pathname === '/v1/mobile/devices' && method === 'GET') {
      const authHeader = String(req.headers.authorization || '');
      const bearer = authHeader.toLowerCase().startsWith('bearer ') ? authHeader.slice(7).trim() : '';
      const currentAuth = bearer ? ma.verifyToken(bearer) : { ok: true, type: 'local_loopback', scopes: ['admin'] };
      const lan = computeLanBaseUrls(port);
      sendJson(res, 200, { ok: true, devices: ma.listDevices(), currentAuth, ...lan });
      return true;
    }
    if (pathname === '/v1/mobile/devices/revoke' && method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: ma.revokeDevice(String(body.deviceId || '')) });
      return true;
    }
    if (pathname === '/v1/mobile/devices/scopes' && method === 'POST') {
      const body = await readBody(req);
      sendJson(res, 200, { ok: ma.updateScopes(String(body.deviceId || ''), Array.isArray(body.scopes) ? body.scopes.map(String) : []) });
      return true;
    }

    // ---------- 官方插件市场与配置 ----------
    if (pathname === '/v1/plugins/catalog' && method === 'GET') {
      sendJson(res, 200, { ok: true, plugins: await pe.listCatalog() });
      return true;
    }
    if (pathname === '/v1/plugins/install' && method === 'POST') {
      const body = await readBody(req);
      const devAuth = (req as any)._pigDeviceAuth;
      // Never trust a raw client-supplied approvedBy string on non-loopback requests as proof of permission approval.
      const explicitConsent = body.approvePermissions === true;
      const approver = loopback
        ? (body.approvedBy || 'local_console_user')
        : (explicitConsent ? `device:${devAuth?.deviceId || 'remote'}` : undefined);
      const out = await pe.install(
        { pluginId: body.pluginId, dir: body.dir },
        {
          approvedBy: approver,
          autoEnable: body.autoEnable !== false,
          autoApprovePermissions: loopback ? body.autoApprovePermissions : false,
        },
      );
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/ensure' && method === 'POST') {
      const body = await readBody(req);
      const out = await pe.ensureEnabled(String(body.pluginId || 'official.speech-suite'), { approvedBy: body.approvedBy || 'api-ensure' });
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/approve-pending' && method === 'POST') {
      const body = await readBody(req);
      const devAuth = (req as any)._pigDeviceAuth;
      const out = await pe.approvePendingInstall(String(body.pluginId || ''), {
        approvedBy: loopback ? (body.approvedBy || 'local_console_user') : `device:${devAuth?.deviceId || 'remote'}`,
      });
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/enable' && method === 'POST') {
      const body = await readBody(req);
      const devAuth = (req as any)._pigDeviceAuth;
      const out = await pe.enable(String(body.pluginId || ''), {
        approvedBy: loopback ? (body.approvedBy || 'api-user') : (body.approvePending === true ? `device:${devAuth?.deviceId || 'remote'}` : undefined),
        approvePending: body.approvePending === true,
      });
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/disable' && method === 'POST') {
      const body = await readBody(req);
      const out = await pe.disable(String(body.pluginId || ''));
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/uninstall' && method === 'POST') {
      const body = await readBody(req);
      const out = await pe.uninstall(String(body.pluginId || ''));
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/rollback' && method === 'POST') {
      const body = await readBody(req);
      const out = await pe.rollback(String(body.pluginId || ''));
      sendJson(res, out?.ok === false ? statusForFailure(out) : 200, { ...out, ok: out?.ok !== false });
      return true;
    }
    if (pathname === '/v1/plugins/config' && method === 'GET') {
      const pluginId = String(url.searchParams.get('pluginId') || '');
      if (!pluginId) throw new PigException('PIG_INVALID_ARGUMENT', 'pluginId query required');
      const cfg = pe.getConfig(pluginId);
      const schema = pe.getConfigSchema(pluginId);
      sendJson(res, 200, { ok: true, pluginId, config: cfg, values: cfg, schema, fields: schema });
      return true;
    }
    if (pathname === '/v1/plugins/config' && method === 'POST') {
      const body = await readBody(req);
      const pluginId = String(body.pluginId || '');
      if (!pluginId) throw new PigException('PIG_INVALID_ARGUMENT', 'pluginId required');
      const patch = body.config || body.patch || Object.fromEntries(Object.entries(body).filter(([k]) => k !== 'pluginId'));
      const updated = await pe.updateConfig(pluginId, patch);
      sendJson(res, 200, { ok: true, pluginId, config: updated, values: updated });
      return true;
    }

    // ---------- 基线场景桥接 Studio ----------
    if (pathname === '/v1/scenarios/catalog' && method === 'GET') {
      sendJson(res, 200, { ok: true, scenarios: await sb.listCatalog() });
      return true;
    }
    if (pathname === '/v1/scenarios/runs' && method === 'GET') {
      sendJson(res, 200, { ok: true, runs: await sb.listRuns(Number(url.searchParams.get('limit') || 30)) });
      return true;
    }
    const planMatch = pathname.match(/^\/v1\/scenarios\/(\d+)\/bridge-plan$/);
    if (planMatch && method === 'GET') {
      // GET bridge-plan is strictly read-only: never install/enable plugins on a safe method.
      const plan = await sb.planBridge(Number(planMatch[1]), { autoEnsurePlugins: false });
      const bindings = Array.isArray(plan?.capabilityBindings) ? plan.capabilityBindings : [];
      sendJson(res, 200, {
        ok: true, ...plan,
        mappings: bindings.map((m: any) => ({ ...m, ready: m.available !== false })),
        steps: plan?.plannedSteps || [],
        externalParams: plan?.externalParamsNeeded || [],
        missingExternalParams: plan?.externalParamsNeeded || [],
      });
      return true;
    }
    if (pathname === '/v1/scenarios/bridge' && method === 'POST') {
      const body = await readBody(req);
      const out = await sb.executeBridge(Number(body.scenarioId), body.input || {}, {
        autoEnsurePlugins: body.autoEnsurePlugins !== false,
        caller: body.caller,
      });
      sendJson(res, 200, { ok: out.status !== 'failed', ...out });
      return true;
    }

    // ---------- Core 可视化与有效配置 ----------
    if (pathname === '/v1/cores/topology' && method === 'GET') {
      const t = ci.getTopology();
      sendJson(res, 200, { ok: true, ...t });
      return true;
    }
    const inspMatch = pathname.match(/^\/v1\/cores\/inspect\/([^/]+)$/);
    if (inspMatch && (method === 'GET' || method === 'POST')) {
      const rawCoreId = decodeURIComponent(inspMatch[1]);
      const aliasMap: Record<string, string> = {
        'routine.evaluateProactive': 'life', 'Life Core': 'life', 'Memory Core': 'memory', 'Data Core': 'data',
        'Workflow Core': 'workflow', 'Provider Core': 'provider', 'Energy Core': 'energy', 'Calc Core': 'calc',
      };
      const coreId = aliasMap[rawCoreId] || rawCoreId;
      const qParams: Record<string, any> = {};
      for (const [k, v] of url.searchParams.entries()) qParams[k] = v;
      const bodyParams = method === 'POST' ? await readBody(req) : {};
      const params = { ...qParams, ...bodyParams };
      if (!isReadOnlyInspectParams(params) && method !== 'POST') {
        throw new PigException('PIG_FORBIDDEN', '该 inspect action 非只读，必须使用 POST 请求执行', {
          retryable: false,
          details: { reason: 'inspect_action_requires_post', requiredMethod: 'POST', action: typeof params.action === 'string' ? params.action : undefined },
        });
      }
      const rawData = await ci.inspectCore(coreId, params);
      const data = normalizeInspectForUi(coreId, rawData);
      sendJson(res, 200, { ok: true, coreId, ...data, data });
      return true;
    }
    if (pathname === '/v1/cores/config' && method === 'GET') {
      sendJson(res, 200, { ok: true, configs: cc.list() });
      return true;
    }
    const cfgMatch = pathname.match(/^\/v1\/cores\/config\/([^/]+?)(\/reset)?$/);
    if (cfgMatch && method === 'POST') {
      const coreId = decodeURIComponent(cfgMatch[1]);
      if (cfgMatch[2] === '/reset') {
        const r = await cc.reset(coreId);
        sendJson(res, r && r.ok === false ? statusForFailure(r) : 200, r);
      } else {
        const body = await readBody(req);
        const patch = (body && typeof body.patch === 'object' && body.patch !== null) ? body.patch : body;
        const r = await cc.update(coreId, patch);
        sendJson(res, r && r.ok === false ? statusForFailure(r) : 200, r);
      }
      return true;
    }

    sendJson(res, 404, { ok: false, error: { code: 'PIG_NOT_FOUND', message: `未匹配生态接口: ${method} ${pathname}` } });
    return true;
  } catch (err) {
    const pe = toPigException(err);
    sendJson(res, STATUS_MAP[pe.code] || 500, { ok: false, error: pe.toPigError() });
    return true;
  }
}
