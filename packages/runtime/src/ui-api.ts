/**
 * ui-api.ts — 总控制台 / 设置 / 悬浮球 Pet 的静态资源与后端桥接 API。
 * 零外部 CDN，全部数据来自真实 NodeRuntime 组件与持久化存储。
 */
import fs from 'node:fs';
import path from 'node:path';
import type http from 'node:http';
import { PigException, toPigException } from '@pig/contract';
import { UI_ASSETS } from './ui-bundle.js';
import { stripPlaintextSecrets } from './setup-core.js';
import { handleMeshApi, appendPetHistory } from './mesh-api.js';
import { decidePetChatRoute, runExternalPetTurn } from './pet-agent-router.js';

type RuntimeLike = Record<string, any>;

function isLoopbackReq(req: http.IncomingMessage): boolean {
  const addr = req.socket?.remoteAddress || '';
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1' || addr.startsWith('127.');
}

function requestCaller(rt: RuntimeLike, req: http.IncomingMessage, requestedCaller?: unknown): Record<string, any> {
  const nodeId = (req as any)._pigNodeAuth?.nodeId || (req as any)._pigNodeVerify?.nodeId;
  if (nodeId) return { type: 'node', id: nodeId, principalType: 'node', principalId: nodeId, authenticatedNode: nodeId };
  const dev = (req as any)._pigDeviceAuth;
  if (dev) return { type: 'device', id: dev.deviceId, principalType: 'device', principalId: dev.deviceId, scopes: dev.scopes, deviceName: dev.name };
  if (isLoopbackReq(req)) {
    if (requestedCaller && typeof requestedCaller === 'object') return requestedCaller as Record<string, any>;
    return { type: 'user', id: typeof requestedCaller === 'string' ? requestedCaller : 'local-user', principalType: 'user', principalId: typeof requestedCaller === 'string' ? requestedCaller : 'local-user', isLocal: true };
  }
  return { type: 'remote', id: 'unauthenticated-remote', principalType: 'device', principalId: 'unauthenticated-remote' };
}

function requestDataPrincipal(req: http.IncomingMessage): string | undefined {
  const nodeId = (req as any)._pigNodeAuth?.nodeId;
  if (nodeId) return 'core';
  const dev = (req as any)._pigDeviceAuth;
  if (dev?.deviceId) return `device:${dev.deviceId}`;
  if (isLoopbackReq(req)) return undefined;
  return 'unauthenticated-remote';
}

function ensureCoreBridgeWiring(rt: RuntimeLike): void {
  try {
    if (rt.chat) {
      if (rt.context && typeof rt.chat.setContext === 'function' && !rt.chat.getContext?.()) rt.chat.setContext(rt.context);
      if (rt.display && typeof rt.chat.setDisplay === 'function') rt.chat.setDisplay(rt.display);
      if (rt.pet && typeof rt.chat.setPet === 'function') rt.chat.setPet(rt.pet);
      if (rt.config?.dataFlow && typeof rt.chat.setDataFlowDefault === 'function') rt.chat.setDataFlowDefault(String(rt.config.dataFlow));
    }
    if (rt.search) {
      if (typeof rt.search.setGateway === 'function' && rt.gateway && (rt.search as any).gateway !== rt.gateway) rt.search.setGateway(rt.gateway, rt.capabilities);
      if (typeof rt.search.setConnectorManager === 'function' && rt.connector) rt.search.setConnectorManager(rt.connector);
    }
    if (rt.camera && !(rt.camera as any).__uiSinkWired) {
      if (typeof rt.camera.setEventSink === 'function') {
        rt.camera.setEventSink({ events: rt.events, display: rt.display });
        (rt.camera as any).__uiSinkWired = true;
      }
    }
    if (rt.pet && rt.display && typeof rt.pet.setDisplay === 'function') rt.pet.setDisplay(rt.display);
  } catch { /* wiring best effort */ }
}

function sendJson(res: http.ServerResponse, status: number, data: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  res.statusCode = status;
  res.setHeader('content-type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(data));
}

async function readBody(req: http.IncomingMessage): Promise<Record<string, any>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' ? v : {};
  } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', '请求体不是合法 JSON');
  }
}

const uiSettingsPath = (rt: RuntimeLike): string => path.join(rt.dataDir, 'ui-settings.json');

/**
 * Bohr 密钥自动同步：用户会不定期更新 BOHR_123_API_KEY（在环境变量或 D:\Code\.dsh\.env / .credentials.yaml）。
 * 每次模型调用前（5s 缓存）检查文件修改时间/指纹；若发现新 Key，写回 Vault 原 credentialRef 并刷新 Provider 配置，
 * 保证小猪与后端始终用最新 Key，无需手动重启。
 */
let lastBohrSyncMs = 0;
let lastBohrKeyHash = '';

function readBohrKeyFromDisk(): { key: string; sig: string } | null {
  if (process.env.BOHR_123_API_KEY) {
    return { key: process.env.BOHR_123_API_KEY, sig: 'env' };
  }
  const files = [path.join('D:/Code/.dsh', '.env'), path.join('D:/Code/.dsh', '.credentials.yaml')];
  for (const f of files) {
    try {
      if (!fs.existsSync(f)) continue;
      const txt = fs.readFileSync(f, 'utf8');
      const m = txt.match(/["']?BOHR_123_API_KEY["']?\s*[:=]\s*["']?([^"'\n,}\s#]+)/);
      if (m) {
        const st = fs.statSync(f);
        return { key: m[1], sig: `${f}:${st.mtimeMs}:${m[1].length}` };
      }
    } catch { /* ignore */ }
  }
  return null;
}

async function syncBohrKey(rt: RuntimeLike, force = false): Promise<boolean> {
  const now = Date.now();
  if (!force && now - lastBohrSyncMs < 5000) return false;
  lastBohrSyncMs = now;
  const found = readBohrKeyFromDisk();
  if (!found || !found.key) return false;
  if (!force && found.sig === lastBohrKeyHash) return false;
  lastBohrKeyHash = found.sig;

  const providers = (rt.provider.listProviders() || []) as Array<Record<string, any>>;
  const targets = providers.filter((p) => String(p.baseUrl || '').includes('bohrium.com') && p.providerId);
  for (const p of targets) {
    try {
      await rt.provider.addProviderWithSecret({
        providerId: p.providerId,
        type: p.type || 'openai-compatible',
        baseUrl: p.baseUrl,
        models: (p.models || []).map((m: any) => (typeof m === 'string' ? m : m.id)),
        defaultModel: p.defaultModel,
        deployment: p.deployment || 'cloud',
        credentialRef: p.credentialRef,
        enabled: p.enabled !== false,
      }, found.key);
    } catch { /* best effort per provider */ }
  }
  return targets.length > 0;
}

function isAuthOrQuotaError(e: unknown): boolean {
  const msg = String((e as any)?.message || e || '');
  return /401|402|plan_exhausted|unauthorized|invalid_api_key|insufficient/i.test(msg);
}

function readUiSettings(rt: RuntimeLike): Record<string, any> {
  try {
    const p = uiSettingsPath(rt);
    if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch { /* ignore */ }
  return { skin: 'mecha' };
}

function writeUiSettings(rt: RuntimeLike, next: Record<string, any>): void {
  const p = uiSettingsPath(rt);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  const tmp = p + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
  fs.renameSync(tmp, p);
}

// In-memory progress jobs for vertical model pulls
const modelJobs = new Map<string, Record<string, any>>();

function getApprovalItems(rt: RuntimeLike): Array<Record<string, any>> {
  const paused = rt.workflow.listTasks({ status: 'paused_input_required' }) || [];
  const out: Array<Record<string, any>> = [];
  for (const row of paused) {
    try {
      const t = rt.workflow.getTask(row.taskId);
      const pi = t?.context?.pendingInterrupt;
      const interruptId = pi?.interruptId ?? t?.context?.interruptId;
      const stepIndex = pi?.stepIndex ?? (t.steps || []).find((s: any) => s.status !== 'succeeded' && s.status !== 'skipped')?.stepIndex;
      const step = (t.steps || []).find((s: any) => s.stepIndex === stepIndex) ?? (t.steps || [])[0];
      out.push({
        taskId: t.taskId,
        goal: t.goal,
        status: t.status,
        interruptId,
        stepIndex,
        stepId: pi?.stepId ?? step?.stepId,
        capabilityId: step?.capabilityId ?? pi?.permissionRequest?.action ?? '',
        permissionRequest: pi?.permissionRequest ?? null,
        params: step?.input ?? {},
        createdAt: pi?.createdAt ?? t.createdAt,
      });
    } catch { /* skip malformed */ }
  }
  return out;
}

async function resolveApproval(rt: RuntimeLike, body: Record<string, any>): Promise<Record<string, any>> {
  const taskId = String(body.taskId || '');
  const rawDecision = body.decision ?? body.userDecision;
  if (typeof rawDecision !== 'string' || !['approve_once', 'approve_task', 'approve_persistent', 'deny'].includes(rawDecision)) {
    throw new PigException('PIG_INVALID_ARGUMENT', '显式 decision（approve_once / approve_task / approve_persistent / deny）必填', { retryable: false });
  }
  const decision: string = rawDecision;
  if (!taskId) throw new PigException('PIG_INVALID_ARGUMENT', 'taskId 必填');
  const t = rt.workflow.getTask(taskId);
  if (t.status !== 'paused_input_required') {
    throw new PigException('PIG_CONFLICT', `任务当前状态为 ${t.status}，不能重复审批`, { details: { status: t.status } });
  }
  const pi = t.context?.pendingInterrupt;
  const interruptId = pi?.interruptId ?? t.context?.interruptId;
  const stepIndex = pi?.stepIndex;
  const step = (t.steps || []).find((s: any) => s.stepIndex === stepIndex) ?? (t.steps || []).find((s: any) => s.status === 'queued');
  const action = step?.capabilityId || pi?.permissionRequest?.action || pi?.stepId || 'workflow.step';
  const params = step?.input ?? {};

  if (decision === 'deny') {
    const r = await rt.workflow.resumeTask(taskId, { interruptId, userDecision: 'deny' });
    return { ok: true, decision, status: r.status, result: r };
  }

  const maxUses = 1;
  const permit = rt.policy.issuePermit({
    principal: { type: 'user', id: 'local-ui-user' },
    action,
    params,
    maxUses,
    ttlMs: 300_000,
  });

  // Real Task/Persistent grant for subsequent calls (createdAt required by GrantSpecSchema); immediate resume uses Once permit.
  let grantId: string | undefined;
  let grantCreated = false;
  let grantError: string | undefined;
  if (decision === 'approve_task' || decision === 'approve_persistent') {
    const candidateGrantId = `ui_${decision}_${Date.now().toString(36)}_${globalThis.crypto.randomUUID().slice(0, 8)}`;
    try {
      rt.policy.addGrant({
        grantId: candidateGrantId,
        principalPattern: '*',
        capability: action,
        resource: '*',
        duration: decision === 'approve_persistent' ? 'Persistent' : 'Task',
        createdAt: new Date().toISOString(),
        ...(decision === 'approve_task' ? { taskId } : {}),
      } as any);
      grantId = candidateGrantId;
      grantCreated = true;
    } catch (err: any) {
      grantId = undefined;
      grantCreated = false;
      grantError = String(err?.message ?? err);
    }
  }

  const r = await rt.workflow.resumeTask(taskId, {
    interruptId,
    userDecision: 'approve_once',
    permitTicket: permit.permitId,
  });
  return {
    ok: true,
    decision,
    permitId: permit.permitId,
    ...(grantId ? { grantId } : {}),
    ...(decision === 'approve_task' || decision === 'approve_persistent' ? { grantCreated, ...(grantError ? { grantError } : {}) } : {}),
    status: r.status,
    result: r,
  };
}

/** 本地免模型意图识别：返回 null 表示需要交给通用 LLM。 */
async function tryLocalIntent(rt: RuntimeLike, text: string, opts?: { localUser?: boolean }): Promise<Record<string, any> | null> {
  const msg = text.trim();
  if (/^(记住|帮我记一下|记一下)\s*[:：]\s*/.test(msg)) {
    const body = msg.replace(/^(记住|帮我记一下|记一下)\s*[:：]\s*/, '').trim();
    if (!body) return null;
    const ctx = opts?.localUser
      ? { caller: { type: 'user', id: 'local-user', principalType: 'user', principalId: 'local-user', isLocal: true }, verifiedUserStated: true }
      : { caller: { type: 'user', id: 'local-user', principalType: 'user', principalId: 'local-user' } };
    const r = await rt.memory.propose({ body, kind: 'fact', sourceKind: 'user_stated' }, ctx);
    return {
      handled: 'memory_add',
      text: r.status === 'committed'
        ? `好嘞，我已经把「${body}」记进长期记忆啦！`
        : `这次没直接入库：${r.reasonCode || r.reason || '被记忆护栏拦截'}`,
      detail: r,
    };
  }
  if (/(电量|电源|在充电吗|续航)/.test(msg) && msg.length < 40) {
    const snap: any = await Promise.resolve(rt.energy.getPowerSnapshot());
    const pct = snap?.batteryPercent?.value;
    const quality = snap?.batteryPercent?.meta?.quality || 'unknown';
    const source = snap?.powerSource || 'unknown';
    let textOut: string;
    if (pct !== null && pct !== undefined) {
      textOut = `本机当前电量 ${pct}%（数据来源：${quality === 'measured' ? '系统实测' : quality}，电源：${source === 'ac' ? '外接电源' : source === 'battery' ? '电池供电' : source}）。`;
    } else {
      textOut = source === 'ac'
        ? `当前正使用外接电源供电${snap?.metadata?.noBattery || snap?.batteryPresent === false ? '（本机未检测到电池/台式机供电）' : ''}，电池电量读数不可用（不伪造 100%）。`
        : `电源状态暂为未知（quality=${quality}），未获取到可信电量数值。`;
    }
    return { handled: 'energy_query', text: textOut, detail: snap };
  }
  if (/(有几条.*(审批|权限|待批)|有什么要我批)/.test(msg)) {
    const list = getApprovalItems(rt);
    return {
      handled: 'approvals_query',
      text: list.length
        ? `现在有 ${list.length} 件事等你拍板哦！点开悬浮窗下方的「审批」按钮就能处理。`
        : '现在没有等你审批的事项，一切清清爽爽～',
      detail: list,
    };
  }
  if (/^(查一下|搜一下|找找).*[:：]?/.test(msg) || /^查/.test(msg)) {
    const q = msg.replace(/^(查一下|搜一下|找找)[:：]?\s*/, '').trim();
    if (q) {
      // 走 SearchCore 跨源联邦检索（知识库 + 记忆 + Connector），不可用时回退本地记忆
      const s = (rt as any).search;
      if (s && typeof s.search === 'function') {
        try {
          const fr: any = await s.search({ query: q, limit: 6 });
          const items = fr?.results || [];
          if (items.length) {
            return {
              handled: 'federated_search',
              text: `跨源检索「${q}」找到 ${items.length} 条结果（源：${(fr.sourcesQueried || []).join('/')}）：\n` +
                items.slice(0, 5).map((it: any, i: number) => {
                  const md = it.metadata || {};
                  const prov = Boolean(md.provisional || md.maturity === 'provisional' || md.label === '[未确认假设]' || it.provisional);
                  const snippetText = String(it.snippet || it.body || it.text || '').replace(/\s+/g, ' ').trim();
                  const titleText = String(it.title || '').replace(/\s+/g, ' ').trim();
                  const rawContent = (snippetText || titleText || String(it.objectId || it.id || '')).slice(0, 90);
                  const label = prov && !rawContent.includes('[未确认假设]') ? `${rawContent} [未确认假设]` : rawContent;
                  return `${i + 1}. ${label}`;
                }).join('\n'),
              detail: fr,
            };
          }
        } catch { /* fallback to memory query below */ }
      }
      const hits = await rt.memory.query({ text: q, limit: 3 });
      const arr = Array.isArray(hits) ? hits : [];
      return {
        handled: 'memory_query',
        text: arr.length
          ? `我在记忆里找到 ${arr.length} 条相关内容：\n` + arr.map((m: any, i: number) => `${i + 1}. ${m.maturity === 'provisional' ? '[未确认假设] ' : ''}${m.body}`).join('\n')
          : `记忆库和本地知识库暂时没找到和「${q}」有关的内容。你可以对我说“记住：……”让我记下来。`,
        detail: arr,
      };
    }
  }
  if (/(状态怎么样|系统状态|你还好吗)/.test(msg) && msg.length < 30) {
    return {
      handled: 'system_status',
      text: `PIG 节点运行正常（${rt.nodeId}）。已接入 ${rt.provider.listProviders().length} 个外部模型服务，能力注册表里共有 ${rt.capabilities.list().length} 项能力。`,
    };
  }
  return null;
}


function ensureUiCapabilities(rt: RuntimeLike): void {
  try {
    const has = new Set(rt.capabilities.list().map((c: any) => c.capabilityId));
    if (!has.has('ui.notify.bubble')) {
      rt.capabilities.register({
        capabilityId: 'ui.notify.bubble',
        nodeId: rt.nodeId,
        riskClass: 'read_only',
        description: '发送猪球气泡与通知（供日程规则动作调用）',
        handler: async (input: any) => {
          const text = String(input?.text || '日程提醒');
          rt.display?.emitUiEvent?.('pet.bubble', { text, durationMs: 8000 });
          try { await rt.display?.sendNotification?.({ title: 'PIG 日程提醒', body: text, category: 'schedule', urgency: 'normal' }); } catch { /* ignore */ }
          return { sent: true, text };
        },
      });
    }
    if (!has.has('ui.demo.highRiskWrite')) {
      rt.capabilities.register({
        capabilityId: 'ui.demo.highRiskWrite',
        nodeId: rt.nodeId,
        riskClass: 'irreversible',
        description: 'UI 审批演示用高危写操作（写入本地副作用日志，验证 Once 票只执行一次）',
        handler: async (input: any) => {
          const line = JSON.stringify({ ...input, at: new Date().toISOString() }) + '\n';
          fs.appendFileSync(path.join(rt.dataDir, 'ui-demo-effects.log'), line, 'utf8');
          return { executed: true, logFile: 'ui-demo-effects.log', bytes: Buffer.byteLength(line) };
        },
      });
    }
  } catch { /* registration best effort */ }
}

// 插件 / Unit 圆环动作内存注册表（随进程生命周期；Unit 启动时调用 POST /v1/pet/radial-actions 注册即可自动出现在小猪右键）
const petRadialPlugins = new Map<string, any>();

function buildPetRadialItems(runtime: any): any[] {
  const items: any[] = [
    {
      id: 'voice_call', label: '语音通话', kind: 'voice', icon: 'voice', capabilityId: null,
      placeholder: true, unitState: '占位单元（待语音通话 Unit 实装）',
      hint: '语音通话圆环已就位！语音通话 Unit 目前还是占位单元，等它正式注册进来就能直接语音聊啦～',
    },
  ];
  for (const it of petRadialPlugins.values()) items.push(it);
  // 自动发现能力注册表里打了 pet-radial 标签的能力（Unit / 插件无需改 UI 代码即可挂载）
  const caps = runtime.capabilities?.list?.() || [];
  const seen = new Set(items.map(i => i.id));
  for (const c of caps) {
    const cid = String(c.capabilityId || '');
    const tags: string[] = Array.isArray(c.tags) ? c.tags : [];
    const isRadial = Boolean(c.petRadial) || tags.includes('pet-radial') || cid.startsWith('pet.radial.');
    if (isRadial && cid && !seen.has(`cap:${cid}`)) {
      seen.add(`cap:${cid}`);
      items.push({
        id: `cap:${cid}`, label: String(c.displayName || c.name || c.title || cid).slice(0, 10),
        kind: 'capability', icon: 'star', capabilityId: cid, params: c.petRadialParams || {}, placeholder: false,
      });
    }
  }
  return items.slice(0, 8);
}


export async function handleUiHttpRequest(
  runtime: RuntimeLike,
  req: http.IncomingMessage,
  res: http.ServerResponse,
  method: string,
  pathname: string,
  url: URL,
  sseClients: Set<http.ServerResponse>,
): Promise<boolean> {
  // 1. Static UI pages & assets (served from embedded UI_ASSETS so works inside bundled cli.mjs too)
  const pageMap: Record<string, string> = {
    '/': 'index.html',
    '/index.html': 'index.html',
    '/console': 'index.html',
    '/settings': 'index.html',
    '/pet': 'pet.html',
    '/pet.html': 'pet.html',
    '/model': 'assets/quadruped.html',
    '/model.html': 'assets/quadruped.html',
    '/ui/styles.css': 'styles.css',
    '/ui/app.js': 'app.js',
    '/ui/pet.css': 'pet.css',
    '/ui/pet.js': 'pet.js',
    '/ui/markdown.js': 'markdown.js',
    '/ui/wordmark.js': 'wordmark.js',
    '/sw.js': 'sw.js',
    '/manifest.webmanifest': 'manifest.webmanifest',
  };
  if (method === 'GET' && pageMap[pathname]) {
    const asset = UI_ASSETS[pageMap[pathname]];
    if (asset) {
      res.statusCode = 200;
      res.setHeader('content-type', asset.contentType);
      res.setHeader('cache-control', 'no-cache');
      if (asset.base64) res.end(Buffer.from(asset.body, 'base64'));
      else res.end(asset.body, 'utf8');
      return true;
    }
  }
  if (method === 'GET' && pathname.startsWith('/ui/assets/')) {
    const name = pathname.slice('/ui/assets/'.length);
    const asset = UI_ASSETS[`assets/${name}`];
    if (asset) {
      res.statusCode = 200;
      res.setHeader('content-type', asset.contentType || 'image/png');
      res.setHeader('cache-control', 'public, max-age=3600');
      res.end(Buffer.from(asset.body, 'base64'));
      return true;
    }
  }

  // Mesh topology, SSH nodes, desktop wallpaper & pet persistent history
  if (await handleMeshApi(runtime, req, res, method, pathname, url)) return true;

  // Only UI-prefixed JSON API or explicitly mapped UI endpoints below
  if (pathname.startsWith('/v1/ui/') || pathname.startsWith('/v1/display/') || pathname.startsWith('/v1/pet/') ||
      pathname.startsWith('/v1/approvals') || pathname.startsWith('/v1/models') || pathname.startsWith('/v1/routines') ||
      pathname.startsWith('/v1/chat') || pathname.startsWith('/v1/search') || pathname.startsWith('/v1/analysis') ||
      pathname.startsWith('/v1/agent') || pathname.startsWith('/v1/memory/extract') || pathname.startsWith('/v1/remote') ||
      pathname.startsWith('/v1/evolution') || pathname.startsWith('/v1/calc') || pathname.startsWith('/v1/energy/') ||
      pathname.startsWith('/v1/setup') || pathname.startsWith('/v1/camera') || pathname.startsWith('/v1/cores') ||
      pathname === '/v1/settings' || pathname === '/v1/ui/demo-approval-task') {
    ensureUiCapabilities(runtime);
    ensureCoreBridgeWiring(runtime);
    try {
      // SSE stream of DisplayCore UI events（按 screenId 过滤定向事件；未指定 screenId 只收广播）
      if (method === 'GET' && pathname === '/v1/display/events') {
        const screenId = url.searchParams.get('screenId') || (req.headers['x-pig-screen-id'] ? String(req.headers['x-pig-screen-id']) : '') || undefined;
        res.statusCode = 200;
        res.setHeader('content-type', 'text/event-stream; charset=utf-8');
        res.setHeader('cache-control', 'no-cache');
        res.setHeader('connection', 'keep-alive');
        res.flushHeaders?.();
        res.write(': connected\n\n');
        sseClients.add(res);
        const sendEv = (ev: any): void => {
          if (!res.writableEnded && !res.destroyed) {
            res.write(`event: ui\ndata: ${JSON.stringify(ev)}\n\n`);
          }
        };
        const unsub = runtime.display?.subscribeUi
          ? runtime.display.subscribeUi((ev: any) => sendEv(ev), screenId ? { screenId } : undefined)
          : () => {};
        const timer = setInterval(() => {
          if (!res.writableEnded && !res.destroyed) res.write(': ping\n\n');
        }, 15_000);
        timer.unref?.();
        const cleanup = (): void => {
          clearInterval(timer);
          sseClients.delete(res);
          try { unsub(); } catch { /* ignore */ }
        };
        req.on('close', cleanup);
        res.on('close', cleanup);
        return true;
      }

      if (method === 'GET' && pathname === '/v1/ui/overview') {
        const tasks = runtime.workflow.listTasks() || [];
        const counts: Record<string, number> = {};
        for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
        sendJson(res, 200, {
          ok: true,
          nodeId: runtime.nodeId,
          time: new Date().toISOString(),
          connectivity: runtime.connectivity?.getState?.() ?? null,
          energy: await Promise.resolve(runtime.energy?.getPowerSnapshot?.() ?? null),
          providersCount: runtime.provider.listProviders().length,
          capabilitiesCount: runtime.capabilities.list().length,
          modelsInstalledCount: runtime.modelStore?.listInstalled?.().length ?? 0,
          modelsCatalogCount: runtime.modelStore?.listCatalog?.().length ?? 0,
          tasksSummary: counts,
          pendingApprovalsCount: getApprovalItems(runtime).length,
          routineCount: (runtime.routine?.listRules?.() || []).length,
          panicActive: Boolean(runtime.policy?.isPanicActive?.()),
          memoryCount: (() => {
            try { return Number(runtime.memoryDb?.raw?.prepare('SELECT COUNT(*) AS c FROM memory_items WHERE status != ?').get('tombstoned')?.c ?? 0); }
            catch { return 0; }
          })(),
        });
        return true;
      }

      if (method === 'GET' && pathname === '/v1/display/inbox') {
        sendJson(res, 200, { ok: true, inbox: runtime.display?.getInbox?.({ unreadOnly: url.searchParams.get('unread') === '1' }) ?? [] });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/display/mark-read') {
        const body = await readBody(req);
        if (body.all) {
          for (const m of (runtime.display?.getInbox?.({ unreadOnly: true }) ?? [])) {
            try { (runtime.display as any)?.markRead?.(m.notificationId || m.id); } catch { /* ignore */ }
          }
          sendJson(res, 200, { ok: true, markedAll: true });
        } else {
          const ok = Boolean((runtime.display as any)?.markRead?.(String(body.notificationId || body.id || '')));
          sendJson(res, 200, { ok });
        }
        return true;
      }
      if (method === 'POST' && pathname === '/v1/display/notify') {
        const body = await readBody(req);
        const r = await runtime.display.sendNotification({
          title: body.title || 'PIG 猪伙伴提醒',
          body: body.body || '',
          category: body.category || 'general',
          urgency: body.urgency || 'normal',
        });
        sendJson(res, 200, { ok: true, result: r });
        return true;
      }

      // 宠物右键圆环任务：核心只保留前端“换肤”，其余由 Unit / 插件注册自动出现
      if (pathname === '/v1/pet/radial-actions') {
        if (method === 'GET') {
          sendJson(res, 200, { ok: true, items: buildPetRadialItems(runtime) });
          return true;
        }
        if (method === 'POST') {
          const body = await readBody(req);
          if (body.action === 'invoke') {
            const item = buildPetRadialItems(runtime).find((it: any) => it.id === String(body.id || ''));
            if (!item) { sendJson(res, 404, { ok: false, error: { message: '该圆环动作未注册' } }); return true; }
            if (item.placeholder || !item.capabilityId) {
              sendJson(res, 200, { ok: true, placeholder: true, hint: item.hint || `「${item.label}」单元正在接入中，注册对应 Unit 后即可使用。` });
              return true;
            }
            try {
              const out = await (runtime as any).gateway.invoke(item.capabilityId, item.params || {}, { timeoutMs: 25000 });
              sendJson(res, 200, { ok: true, result: out, summaryText: `已完成「${item.label}」` });
            } catch (err: any) {
              sendJson(res, 200, { ok: false, summaryText: `「${item.label}」执行未完成：${String(err?.message || err).slice(0, 60)}` });
            }
            return true;
          }
          if (body.action === 'remove' && body.id) {
            petRadialPlugins.delete(String(body.id));
            sendJson(res, 200, { ok: true, items: buildPetRadialItems(runtime) });
            return true;
          }
          if (!body.id || !body.label) { sendJson(res, 400, { ok: false, error: { message: '需要 id 与 label' } }); return true; }
          petRadialPlugins.set(String(body.id), {
            id: String(body.id), label: String(body.label).slice(0, 12), kind: body.kind ? String(body.kind) : 'plugin',
            icon: body.icon ? String(body.icon) : 'star', capabilityId: body.capabilityId ? String(body.capabilityId) : null,
            params: body.params && typeof body.params === 'object' ? body.params : {},
            placeholder: Boolean(body.placeholder) || !body.capabilityId,
            hint: body.hint ? String(body.hint).slice(0, 200) : `已触发「${String(body.label).slice(0, 12)}」`,
          });
          sendJson(res, 200, { ok: true, items: buildPetRadialItems(runtime) });
          return true;
        }
      }

      if (method === 'GET' && pathname === '/v1/pet/state') {
        sendJson(res, 200, { ok: true, ...readUiSettings(runtime), pendingApprovalsCount: getApprovalItems(runtime).length });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/pet/skin') {
        const body = await readBody(req);
        const skin = body.skin === 'mochi' ? 'mochi' : 'mecha';
        const next = { ...readUiSettings(runtime), skin, updatedAt: new Date().toISOString() };
        writeUiSettings(runtime, next);
        runtime.display?.emitUiEvent?.('pet.skin', { skin });
        sendJson(res, 200, { ok: true, skin });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/pet/bubble') {
        const body = await readBody(req);
        const text = String(body.text || '').slice(0, 500);
        const durationMs = Number(body.durationMs || 5000);
        runtime.display?.emitUiEvent?.('pet.bubble', { text, durationMs });
        try { await runtime.pet?.bubble?.(text, durationMs); } catch { /* adapter optional */ }
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/pet/vision') {
        const body = await readBody(req);
        const image = String(body.image || '').trim();
        if (!image.startsWith('data:image/')) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'image 必须是 data:image/... 的 base64 图片');
        }
        const prompt = String(body.prompt || '请看看我圈出来的这片屏幕区域，告诉我里面是什么、重点是什么。').slice(0, 1000);
        const providers = runtime.provider.listProviders().filter((p: any) => p.enabled !== false);
        if (!providers.length) {
          sendJson(res, 200, { ok: true, offline: true, answer: '还没配置外部大模型，暂时看不了图片哦。' });
          return true;
        }
        const buildVisionMessages = () => ([
          { role: 'system', content: '你是 PIG 桌宠小猪。用户用鼠标圈出了屏幕的一块区域给你看。请直接、简洁、温暖地用中文回答（150 字以内），说清楚里面有什么/文字要点是什么，不要编造看不清的内容。' },
          { role: 'user', content: [
            { type: 'text', text: prompt },
            { type: 'image_url', image_url: { url: image } },
          ] },
        ]);
        try {
          await syncBohrKey(runtime, true);
          const callOnce = () => runtime.provider.complete({
            messages: buildVisionMessages() as any,
            maxTokens: 700,
            temperature: 0.5,
            timeoutMs: 60_000,
          });
          let resLlm: any;
          try {
            resLlm = await callOnce();
          } catch (e1) {
            if (!isAuthOrQuotaError(e1)) throw e1;
            await syncBohrKey(runtime, true);
            resLlm = await callOnce();
          }
          const answer = String(resLlm.content || resLlm.text || '').trim() || '我看到了，但没读出具体内容～';
          runtime.display?.emitUiEvent?.('pet.bubble', { text: answer.slice(0, 120), durationMs: 8000 });
          sendJson(res, 200, { ok: true, mode: 'vision', answer, modelId: resLlm.modelId, providerId: resLlm.providerId });
        } catch (e) {
          const pe = toPigException(e);
          sendJson(res, 200, { ok: false, offline: false, error: pe.code, message: pe.message });
        }
        return true;
      }

      // Pet Core 活动 / 编排事件增量拉取（桌面猪轮询驱动 Core 专属动作与气泡）
      if (method === 'GET' && pathname === '/v1/pet/activity') {
        const activity = (runtime.gateway as any)?.getActivity?.() ?? { busy: false, active: [] };
        sendJson(res, 200, { ok: true, activity });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/pet/orchestrator-events') {
        const sinceSeq = Number(url.searchParams.get('sinceSeq') || 0);
        const limit = Number(url.searchParams.get('limit') || 50);
        const out = (runtime.pet as any)?.drainEvents?.(sinceSeq, limit) ?? { events: [], lastSeq: sinceSeq };
        sendJson(res, 200, { ok: true, ...out });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/pet/launch-app') {
        const body = await readBody(req);
        const out = await (runtime.pet as any).launchApp(String(body.appId || body.target || ''));
        sendJson(res, out.ok === false ? 400 : 200, { ok: out.ok !== false, result: out });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/pet/floating-input') {
        const body = await readBody(req);
        const arg = body.userInput !== undefined || body.prompt !== undefined
          ? { prompt: String(body.prompt ?? body.text ?? ''), ...(body.userInput !== undefined ? { userInput: String(body.userInput) } : {}) }
          : String(body.text || '');
        const out = await (runtime.pet as any).floatingInput(arg);
        sendJson(res, 200, { ok: out?.ok !== false, result: out });
        return true;
      }
      // 语音通话统一入口：优先走官方语音插件 speech.voice_turn（同一语音模型实例驱动多脚本能力）并返回 TTS WAV
      if (method === 'POST' && pathname === '/v1/pet/voice') {
        const body = await readBody(req);
        try {
          const pe: any = (runtime as any).pluginEcosystem;
          if (pe) {
            try { await pe.ensureEnabled('official.speech-suite', { approvedBy: 'voice-gateway' }); } catch { /* try existing registration below */ }
          }
          const capRec = (runtime.capabilities as any).resolve('speech.voice_turn', (runtime as any).nodeId);
          if (capRec) {
            const pluginOut: any = await (runtime as any).gateway.invoke('speech.voice_turn', {
              audioBase64: body.audioBase64, wavPath: body.wavPath, text: body.text,
              threadId: body.threadId, personaId: body.personaId,
            }, { timeoutMs: 180_000 });
            if (pluginOut && pluginOut.ok !== false) {
              const transcript = String(pluginOut.transcript || '').trim();
              const reply = String(pluginOut.reply || '').trim();
              if (transcript && reply) runtime.display?.emitUiEvent?.('pet.bubble', { text: reply.slice(0, 120), durationMs: 7000 });
              sendJson(res, 200, {
                ok: true, transcript, reply,
                threadId: pluginOut.threadId || body.threadId || null,
                audioBase64: pluginOut.audioBase64 || null,
                audioFormat: pluginOut.audioFormat || 'wav',
                ttsUnavailable: Boolean(pluginOut.ttsUnavailable),
                via: 'official.speech-suite/speech.voice_turn',
                modelInstanceId: pluginOut.modelInstanceId,
              });
              return true;
            }
          }
        } catch (e) {
          const pe = toPigException(e);
          if (pe.code !== 'PIG_CAPABILITY_UNAVAILABLE') {
            sendJson(res, 200, { ok: false, error: pe.code, transcript: '', reply: '', message: pe.message.slice(0, 140) });
            return true;
          }
          // 语音模型/ASR 不可用时继续走下方兜底以给出明确转写失败原因
        }
        let transcript = String(body.text || '').trim();
        try {
          if (!transcript) {
            transcript = await (runtime as any).transcribeWav({ wavPath: body.wavPath, audioBase64: body.audioBase64 });
          }
        } catch (e) {
          const pe = toPigException(e);
          sendJson(res, 200, { ok: false, error: pe.code, transcript: '', reply: '', message: `语音识别未就绪：${pe.message.slice(0, 80)}` });
          return true;
        }
        if (!transcript) {
          sendJson(res, 200, { ok: true, transcript: '', reply: '', message: 'empty_transcript' });
          return true;
        }
        try {
          await syncBohrKey(runtime);
          const callChat = () => (runtime as any).chat.chat({
            threadId: body.threadId || undefined, text: transcript, personaId: body.personaId || undefined, maxTokens: 512,
            ...(body.dataFlow !== undefined ? { dataFlow: body.dataFlow } : {}),
          });
          let out: any;
          try { out = await callChat(); }
          catch (e1) { if (!isAuthOrQuotaError(e1)) throw e1; await syncBohrKey(runtime, true); out = await callChat(); }
          runtime.display?.emitUiEvent?.('pet.bubble', { text: String(out.reply || '').slice(0, 120), durationMs: 7000 });
          void (runtime as any).memoryExtractor?.maybeAutoExtract?.({
            threadId: out.threadId,
            messages: (runtime as any).chat.getThreadMessages(out.threadId, 60),
            sourceRef: out.userObjectRef || (runtime as any).chat.getLastMessageRef?.(out.threadId, 'user') || undefined,
          })?.catch?.(() => {});
          sendJson(res, 200, { ok: true, transcript, reply: out.reply, threadId: out.threadId, emotionTone: out.emotionTone, via: 'fallback.chat-core' });
        } catch (e) {
          const pe = toPigException(e);
          sendJson(res, 200, { ok: false, error: pe.code, transcript, reply: '', message: pe.message });
        }
        return true;
      }

      if (method === 'POST' && (pathname === '/v1/pet/chat' || pathname === '/v1/ui/chat' || pathname === '/v1/chat')) {
        const body = await readBody(req);
        const images: string[] = Array.isArray(body.images) ? body.images.map(String).filter((s: string) => s.length > 0) : [];
        const files: Array<{ name?: string; text?: string }> = Array.isArray(body.files) ? body.files : [];
        const message = String(body.message || body.text || '').trim() || (images.length ? '请描述并解读我发给你的图片内容。' : '');
        if (!message) throw new PigException('PIG_INVALID_ARGUMENT', 'message 或 images 至少提供一个');

        // 模式 1：有界 ReAct Agent（支持角色 roleId 与多 Agent 委派）
        if (body.mode === 'agent') {
          try {
            const r = await runtime.agent.runTask({ goal: message, roleId: body.roleId, maxTurns: Number(body.maxTurns || 6) } as any);
            runtime.display?.emitUiEvent?.('pet.bubble', { text: String(r.answer || r.status).slice(0, 200), durationMs: 6000 });
            sendJson(res, 200, { ok: true, mode: 'agent', ...r, answer: r.answer || r.status, offline: false });
          } catch (e) {
            const pe = toPigException(e);
            if (pe.code === 'PIG_CAPABILITY_UNAVAILABLE') {
              sendJson(res, 200, { ok: true, mode: 'agent', status: 'paused_checkpoint', offline: true, answer: '现在没有可用的外部模型服务，我已经把任务先存好挂起了；配置好模型后可以接着跑哦。' });
            } else throw e;
          }
          return true;
        }

        // 模式 2：AnalysisCore 真任务拆解（可选直接交 Workflow 执行）
        if (body.mode === 'plan' || body.mode === 'decompose') {
          const availCaps = runtime.capabilities.list().map((c: any) => c.capabilityId);
          const dec = await (runtime.analysis as any).decomposeTask({ text: message, availableCapabilities: availCaps });
          if (body.run === true && Array.isArray(dec.steps) && dec.steps.length) {
            const dag = dec.steps.map((st: any) => ({
              stepId: st.id, title: st.title, dependsOn: st.dependsOn || [],
              kind: st.kind === 'approval' ? 'approval' : (st.kind === 'llm' ? 'llm' : (st.kind === 'transform' ? 'transform' : 'capability')),
              sideEffectClass: st.sideEffectClass && st.sideEffectClass !== 'none' ? st.sideEffectClass : 'readonly',
              computeProfile: st.computeProfile ?? dec.computeProfile,
              ...(st.capabilityId && st.kind === 'capability'
                ? { capabilityId: st.capabilityId, input: { text: st.title, goal: message, computeProfile: st.computeProfile ?? dec.computeProfile } }
                : (st.kind === 'transform'
                  ? { input: { text: st.title, template: st.title, computeProfile: st.computeProfile ?? dec.computeProfile }, params: { template: st.title } }
                  : { prompt: st.title, ...(st.kind !== 'llm' ? { input: { text: st.title, goal: message, computeProfile: st.computeProfile ?? dec.computeProfile } } : {}) })),
            }));
            const taskId = runtime.workflow.createTask({ goal: message, dag, input: { text: message, computeProfile: dec.computeProfile } } as any);
            const runR = await runtime.workflow.executeTask(taskId, {});
            sendJson(res, 200, { ok: true, mode: 'plan_run', decomposition: dec, taskId, status: (runR as any)?.status || 'submitted', answer: `已拆解为 ${dec.steps.length} 步并提交执行，任务状态：${(runR as any)?.status || 'running'}` });
            return true;
          }
          sendJson(res, 200, { ok: true, mode: 'plan', decomposition: dec, answer: dec.steps.map((s: any, i: number) => `${i + 1}. ${s.title}`).join('\n') });
          return true;
        }

        // 本地快速意图（记住：/ 电量 / 跨源查一下 / 审批）——图片存在时跳过纯文本意图直走多模态
        if (!images.length) {
          const local = await tryLocalIntent(runtime, message, { localUser: isLoopbackReq(req) && !(req as any)._pigDeviceAuth && !(req as any)._pigNodeAuth });
          if (local) {
            // 本地意图回复也记入 ChatCore 会话（保持多轮上下文连续与线程 persona）
            let threadId: string | undefined = body.threadId;
            let userObjectRef: string | null = null;
            try {
              const chatSvc = (runtime as any).chat;
              const tidStr = chatSvc.createThread({ threadId: threadId || undefined, ...(body.personaId ? { personaId: body.personaId } : {}), title: message.slice(0, 24) });
              threadId = String(tidStr || threadId || '');
              if (threadId) {
                const u = typeof chatSvc.appendMessageWithRef === 'function'
                  ? chatSvc.appendMessageWithRef({ threadId, role: 'user', content: message })
                  : { objectRef: null };
                userObjectRef = u.objectRef ?? chatSvc.getLastMessageRef?.(threadId, 'user') ?? null;
                chatSvc.appendMessage({ threadId, role: 'assistant', content: local.text });
              }
            } catch { threadId = threadId || undefined; }
            runtime.display?.emitUiEvent?.('pet.bubble', { text: local.text.slice(0, 140), durationMs: 6000 });
            if (threadId) {
              void (runtime as any).memoryExtractor?.maybeAutoExtract?.({
                threadId,
                messages: (runtime as any).chat.getThreadMessages(threadId, 60),
                ...(userObjectRef ? { sourceRef: userObjectRef } : {}),
              })?.catch?.(() => {});
            }
            sendJson(res, 200, { ok: true, mode: 'local_intent', threadId, offline: false, answer: local.text, handled: local.handled, detail: local.detail });
            return true;
          }
        }

        // 外部智能体路由（显式点名 Codex/Claude/OpenCode/Kimi 或明确代码/文件/系统执行任务时走真实外部智能体）
        if (!images.length) {
          const extDecision = decidePetChatRoute(body, message);
          if (extDecision.route === 'external') {
            const extResult = await runExternalPetTurn(runtime, body, extDecision, requestCaller(runtime, req, body.caller));
            sendJson(res, 200, extResult);
            return true;
          }
        }

        // 主链路：ChatCore.chat —— 人格 + 多轮历史 + 记忆召回 + DataCore 权威消息 + 多模态附件
        const filesContext = files.length
          ? '\n\n用户随消息附带的文件内容：\n' + files.map((f, i) => `附件${i + 1}《${f.name || '文件'}》：\n${String(f.text || '').slice(0, 3500)}`).join('\n')
          : '';
        const llmText = message + filesContext;
        try {
          await syncBohrKey(runtime);
          const completeWithRetry = async (req: any) => {
            try {
              return await runtime.provider.complete(req);
            } catch (e1) {
              if (!isAuthOrQuotaError(e1)) throw e1;
              await syncBohrKey(runtime, true);
              return runtime.provider.complete(req);
            }
          };
          // 真实 vision 能力判断（不伪造 supportsVision:true），同时保留 Bohr Key 401/额度刷新重试
          const providerBridge: Record<string, any> = {
            complete: completeWithRetry,
          };
          if (typeof runtime.provider.resolveTarget === 'function') providerBridge.resolveTarget = runtime.provider.resolveTarget.bind(runtime.provider);
          if (runtime.provider.supportsVision !== undefined) {
            providerBridge.supportsVision = typeof runtime.provider.supportsVision === 'function'
              ? runtime.provider.supportsVision.bind(runtime.provider)
              : runtime.provider.supportsVision;
          }
          if (runtime.provider.capabilities) providerBridge.capabilities = runtime.provider.capabilities;
          const out = await (runtime as any).chat.chat({
            threadId: body.threadId || undefined,
            text: llmText,
            images: images.length ? images : undefined,
            personaId: body.personaId || undefined,
            model: body.model,
            dataFlow: body.dataFlow,
            caller: requestCaller(runtime, req, body.caller),
            maxTokens: Number(body.maxTokens || 1024),
            provider: providerBridge,
          });
          runtime.display?.emitUiEvent?.('pet.bubble', { text: String(out.reply).slice(0, 120), durationMs: 7000 });
          // 后台节流自动抽取长期记忆：sourceRef 传刚写入用户消息的 Pinned pig:// ObjectRef
          const extractRef = out.userObjectRef || (runtime as any).chat.getLastMessageRef?.(out.threadId, 'user') || undefined;
          void (runtime as any).memoryExtractor?.maybeAutoExtract?.({
            threadId: out.threadId,
            messages: (runtime as any).chat.getThreadMessages(out.threadId, 60),
            ...(extractRef ? { sourceRef: extractRef } : {}),
          })?.catch?.(() => {});
          sendJson(res, 200, {
            ok: true, mode: images.length ? 'chat_vision' : 'chat', offline: false,
            answer: out.reply, reply: out.reply, threadId: out.threadId, emotionTone: out.emotionTone,
            historyUsed: out.historyUsed, imagesFallback: out.imagesFallback,
            ...(out.objectRef ? { objectRef: out.objectRef } : {}),
            ...(out.userObjectRef ? { userObjectRef: out.userObjectRef } : {}),
          });
        } catch (e) {
          const pe = toPigException(e);
          if (pe.code === 'PIG_CAPABILITY_UNAVAILABLE') {
            const ans = '外部模型端点暂时不可用（可能未配置或网络离线）。本地记忆、搜索、日程和审批功能照常可用；你也可以先对我说“记住：……”。';
            sendJson(res, 200, { ok: true, mode: 'chat', offline: true, answer: ans, error: pe.message });
            return true;
          }
          sendJson(res, 200, { ok: false, mode: 'chat', error: pe.code, message: pe.message, answer: `这次对话出错了（${pe.code}）：${pe.message.slice(0, 80)}` });
        }
        return true;
      }

      if (method === 'POST' && pathname === '/v1/ui/demo-approval-task') {
        const taskId = runtime.workflow.createTask({
          goal: '【审批演示】向外部云同步协作资料摘要',
          dag: [{ stepId: 'syncExt', kind: 'capability', capabilityId: 'ui.demo.highRiskWrite', input: { artifact: 'notes-summary-v1', target: 'external-cloud-demo' } }],
        });
        const r = await runtime.workflow.executeTask(taskId, {});
        sendJson(res, 200, { ok: true, taskId, status: r.status });
        return true;
      }

      if (method === 'GET' && pathname === '/v1/approvals') {
        sendJson(res, 200, { ok: true, items: getApprovalItems(runtime) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/approvals/resolve') {
        const body = await readBody(req);
        if (body.sessionId && !body.taskId) {
          const rawDecision = body.decision ?? body.userDecision;
          if (typeof rawDecision !== 'string' || !['approve_once', 'approve_task', 'approve_persistent', 'deny'].includes(rawDecision)) {
            throw new PigException('PIG_INVALID_ARGUMENT', '显式 decision（approve_once / approve_task / approve_persistent / deny）必填', { retryable: false });
          }
          const decision = rawDecision;
          const r = await runtime.agent.resumeAgentTask(String(body.sessionId), {
            userDecision: decision,
            ...(body.interruptId ? { interruptId: String(body.interruptId) } : {}),
            ...(body.permitTicket ? { permitTicket: body.permitTicket } : {}),
            caller: requestCaller(runtime, req),
          });
          sendJson(res, 200, { ok: true, decision, status: r?.status, result: r });
          return true;
        }
        const result = await resolveApproval(runtime, body);
        try {
          const tInfo = runtime.workflow.getTask(String(body.taskId || ''));
          appendPetHistory(runtime, { role: 'approval', decision: body.decision, status: result.status, taskId: String(body.taskId), text: `${body.decision === 'deny' ? '已拒绝' : '已批准'}「${String(tInfo?.goal || '').slice(0, 36)}」→ 结果：${result.status === 'succeeded' ? '已完成' : result.status === 'rejected' ? '已拒绝' : result.status === 'failed' ? '未成功' : '已处理'}` });
          const logP = path.join(runtime.dataDir, 'pet-approval-log.json');
          const prev = fs.existsSync(logP) ? JSON.parse(fs.readFileSync(logP, 'utf8')) : [];
          prev.push({ taskId: String(body.taskId), goal: tInfo?.goal || '', decision: body.decision, status: result.status, ts: new Date().toISOString() });
          fs.writeFileSync(logP, JSON.stringify(prev.slice(-50), null, 2), 'utf8');
        } catch { /* history non-fatal */ }
        runtime.display?.emitUiEvent?.('pet.bubble', {
          text: body.decision === 'deny' ? '好，这件请求我已经帮你拒绝啦。' : `审批已执行，任务状态：${result.status}`,
          durationMs: 5000,
        });
        sendJson(res, 200, result);
        return true;
      }

      if (method === 'GET' && pathname === '/v1/models') {
        const catalog = runtime.modelStore?.listCatalog?.() ?? [];
        const installed = runtime.modelStore?.listInstalled?.() ?? [];
        sendJson(res, 200, { ok: true, catalog, installed, jobs: Array.from(modelJobs.values()) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/models/pull') {
        const body = await readBody(req);
        const modelKey = String(body.modelKey || '');
        if (!modelKey) throw new PigException('PIG_INVALID_ARGUMENT', 'modelKey 必填');
        const jobId = `job_${Date.now().toString(36)}`;
        const job: Record<string, any> = { jobId, modelKey, status: 'running', loadedBytes: 0, startedAt: new Date().toISOString() };
        modelJobs.set(jobId, job);
        setImmediate(async () => {
          try {
            if (body.filePath) {
              const r = runtime.modelStore.importFromFile(modelKey, String(body.filePath), { sha256: body.sha256 });
              job.status = 'done'; job.result = r;
            } else {
              const r = await runtime.modelStore.pull(modelKey, {
                timeoutMs: 300_000,
                onProgress: (info: any) => { job.loadedBytes = info.loadedBytes || 0; job.totalBytes = info.totalBytes; },
              });
              job.status = 'done'; job.result = r;
            }
            job.finishedAt = new Date().toISOString();
            runtime.display?.emitUiEvent?.('pet.bubble', { text: `垂类模型 ${modelKey} 已经准备好啦！`, durationMs: 5000 });
          } catch (err) {
            job.status = 'failed';
            job.error = String((err as Error)?.message || err);
            job.finishedAt = new Date().toISOString();
          }
        });
        sendJson(res, 200, { ok: true, job });
        return true;
      }

      if (method === 'GET' && pathname === '/v1/routines') {
        sendJson(res, 200, { ok: true, rules: runtime.routine?.listRules?.() ?? [] });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/routines') {
        const body = await readBody(req);
        const id = runtime.routine.addRoutine(body);
        sendJson(res, 200, { ok: true, ruleId: id });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/routines/toggle') {
        const body = await readBody(req);
        runtime.routine.enableRule(String(body.ruleId || body.id), Boolean(body.enabled));
        sendJson(res, 200, { ok: true });
        return true;
      }

      // ---------------- Official Core management & capability endpoints ----------------
      if (method === 'GET' && pathname === '/v1/cores/status') {
        const caps = runtime.capabilities.list() as any[];
        const cItem = (name: string, entry: string, pkg: string, instance: any, note: string) => ({
          name, deliveryClass: 'official_core', entry, package: pkg, instantiated: Boolean(instance), status: instance ? 'active' : 'unavailable', note,
        });
        const cores = [
          cItem('Setup Core', 'setup', '@pig/runtime', runtime.setup, '初始化/环境自检/Termux/ADB 引导/自启动'),
          cItem('Remote Core', 'remote', '@pig/runtime', runtime.remote, 'SAS 公钥指纹配对/防重放签名/Tailscale/UDP 局域网发现'),
          cItem('Provider Core（含内置 Router）', 'provider', '@pig/provider-core', runtime.provider, '协议/SSE/熔断/Vault 注钥/候选回退；额度费用账本为明确边界'),
          cItem('Calc Core', 'calc', '@pig/calc-core', runtime.calc, '硬约束+L1/L2 选址/本机资源探测/能量预留与 checkpoint 任务迁移'),
          cItem('Energy Core', 'energy', '@pig/energy-core', runtime.energy, 'power-pc 真采样/原子预留防超卖/能耗 EWMA/能源硬红线抛错'),
          cItem('Agent Core', 'agent', '@pig/agent-core', runtime.agent, '角色实体/生命周期/受控多 Agent 委派/权限挂起恢复'),
          cItem('Analysis Core', 'analysis', '@pig/runtime', runtime.analysis, '需求算力画像 + LLM/Zod 校验与确定性任务步骤拆解'),
          cItem('Chat Core', 'chat', '@pig/runtime', runtime.chat, '人格/多轮历史/多模态图片/DataCore 消息版本权威'),
          cItem('Memory Core（含 Skill 子模块）', 'memory', '@pig/memory-core', runtime.memory, '冲突/五护栏/RRF/图遍历 + 对话 LLM 自动提取器 MemoryExtractor'),
          cItem('Evolution Core', 'evolution', '@pig/evolution-core', runtime.evolution, 'LLM 生成 Connector + 子进程沙箱夹具测试 + 热替换与真实回滚'),
          cItem('Data Core', 'data', '@pig/data-core', runtime.data, 'CAS/Object 版本 DAG/Merkle/三路合并/跨机 HTTP 同步协议'),
          cItem('Search Core', 'search', '@pig/runtime', runtime.search, '知识+记忆+Connector 跨源联邦、URL 规范化去重与 RRF'),
          cItem('Workflow Core', 'workflow', '@pig/workflow-core', runtime.workflow, 'DAG/租约 fencing/审批挂起恢复（官方能力执行）'),
          cItem('Routine Core', 'routine', '@pig/routine-core', runtime.routine, '定时器已在 Runtime 启动/纯提醒真投递/cron/日程冲突'),
          cItem('Life Core（Routine 子模块）', 'routine.evaluateProactive', '@pig/routine-core', runtime.routine, '免打扰/冷却/每小时频率抑制'),
          cItem('Display Core', 'display', '@pig/display-core', runtime.display, '通知收件箱/免打扰分流/UI 事件 SSE（Web 界面承载投送与可视化）'),
          cItem('Pet Core', 'pet', '@pig/runtime', runtime.pet, '编排气泡增量事件/软件语音链/应用启动权限门控；硬件适配为可选边界'),
          cItem('Camera Core', 'camera', '@pig/runtime', runtime.camera, '帧缓冲/隐私指示/空闲自动休眠/ffmpeg 或 OpenCV 后端诚实探测'),
        ];
        const testFixtureCaps = caps.filter((c) => c.deliveryClass === 'test_fixture').map((c) => ({ capabilityId: c.capabilityId, deliveryClass: 'test_fixture', description: '仅用于测试/演示链路的显式桩（非产品真实能力）' }));
        const officialPlugins = caps.filter((c) => c.deliveryClass === 'official_plugin' || c.deliveryClass === 'unit').map((c) => ({ capabilityId: c.capabilityId, deliveryClass: c.deliveryClass, riskClass: c.riskClass }));
        sendJson(res, 200, {
          ok: true,
          classificationNote: 'official_core/official_plugin/unit 为官方产品实现；test_fixture 仅为测试/演示桩；mock_fixture 为未配真实地址的外部连接器回放数据；LLM/ASR/向量模型权重属外部可替换执行资源，不计作 Core 实现。',
          cores, testFixtures: testFixtureCaps, officialPlugins,
          lifecycleModules: (runtime.lifecycle as any)?.list?.() ?? undefined,
        });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/chat/threads') {
        sendJson(res, 200, { ok: true, threads: (runtime as any).chat.listThreads(Number(url.searchParams.get('limit') || 50)) });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/chat/messages') {
        const tid = String(url.searchParams.get('threadId') || '');
        if (!tid) throw new PigException('PIG_INVALID_ARGUMENT', 'threadId required');
        sendJson(res, 200, { ok: true, messages: (runtime as any).chat.getThreadMessages(tid, Number(url.searchParams.get('limit') || 100)) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/chat/clear') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, ...((runtime as any).chat.clearThread(String(body.threadId || ''))) });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/chat/personas') {
        sendJson(res, 200, { ok: true, personas: (runtime as any).chat.getPersonaPresets() });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/analysis/decompose') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await (runtime.analysis as any).decomposeTask(body) });
        return true;
      }
      if ((method === 'POST' && pathname === '/v1/search') || (method === 'GET' && pathname === '/v1/search')) {
        const body = method === 'GET' ? {} : await readBody(req);
        const q = method === 'GET' ? String(url.searchParams.get('q') || url.searchParams.get('query') || '') : String(body.query || body.q || '');
        if (!q) throw new PigException('PIG_INVALID_ARGUMENT', 'query/q required');
        let sources: string[] | undefined;
        if (method === 'GET') {
          const rawSources = [...url.searchParams.getAll('sources'), ...url.searchParams.getAll('source')];
          if (rawSources.length) sources = rawSources.flatMap(s => s.split(',')).map(s => s.trim()).filter(Boolean);
        } else if (Array.isArray(body.sources)) {
          sources = body.sources.map(String).filter(Boolean);
        } else if (typeof body.sources === 'string' && body.sources.trim()) {
          sources = body.sources.split(',').map(s => s.trim()).filter(Boolean);
        }
        const rawLimit = method === 'GET' ? url.searchParams.get('limit') : body.limit;
        const limitNum = rawLimit !== undefined && rawLimit !== null && rawLimit !== '' ? Number(rawLimit) : undefined;
        const limit = limitNum !== undefined && Number.isFinite(limitNum) && limitNum > 0 ? Math.min(100, Math.floor(limitNum)) : undefined;
        let allowedPurposes: string[] | undefined;
        const rawPurposes = method === 'GET' ? url.searchParams.get('allowedPurposes') : body.allowedPurposes;
        if (Array.isArray(rawPurposes)) allowedPurposes = rawPurposes.map(String).filter(Boolean);
        else if (typeof rawPurposes === 'string' && rawPurposes.trim()) allowedPurposes = rawPurposes.split(',').map(s => s.trim()).filter(Boolean);
        const queryExpand = method === 'GET'
          ? (url.searchParams.has('queryExpand') ? url.searchParams.get('queryExpand') !== 'false' && url.searchParams.get('queryExpand') !== '0' : undefined)
          : (typeof body.queryExpand === 'boolean' ? body.queryExpand : undefined);
        const requestedCaller = method === 'GET' ? (url.searchParams.get('caller') || undefined) : body.caller;
        const caller = requestCaller(runtime, req, requestedCaller);
        if (typeof runtime.search?.setGateway === 'function' && runtime.gateway && runtime.search.gateway !== runtime.gateway) runtime.search.setGateway(runtime.gateway, runtime.capabilities);
        const out = await (runtime.search as any).search({
          query: q,
          ...(sources && sources.length ? { sources } : {}),
          ...(limit !== undefined ? { limit } : {}),
          caller,
          ...(allowedPurposes?.length ? { allowedPurposes } : {}),
          ...(queryExpand !== undefined ? { queryExpand } : {}),
        });
        sendJson(res, 200, { ok: true, ...out });
        return true;
      }
      if (pathname === '/v1/agent/roles') {
        if (method === 'GET') { sendJson(res, 200, { ok: true, roles: (runtime.agent as any).listRoles() }); return true; }
        if (method === 'POST') { const body = await readBody(req); sendJson(res, 200, { ok: true, role: (runtime.agent as any).upsertRole(body) }); return true; }
      }
      if (method === 'POST' && pathname === '/v1/agent/delegate') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await (runtime.agent as any).delegate(body) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/agent/resume') {
        const body = await readBody(req);
        const sessionId = String(body.sessionId || body.agentSessionId || '');
        if (!sessionId) throw new PigException('PIG_INVALID_ARGUMENT', 'sessionId required');
        const userDecision = String(body.userDecision ?? body.decision ?? '').trim();
        if (!userDecision) throw new PigException('PIG_INVALID_ARGUMENT', '显式 userDecision（approve_once / approve_task / approve_persistent / deny）必填');
        sendJson(res, 200, {
          ok: true,
          result: await (runtime.agent as any).resumeAgentTask(sessionId, {
            userDecision,
            ...(body.interruptId !== undefined ? { interruptId: String(body.interruptId) } : {}),
            ...(body.permitTicket !== undefined ? { permitTicket: body.permitTicket } : {}),
            ...(body.extraInput !== undefined ? { extraInput: String(body.extraInput) } : {}),
            caller: requestCaller(runtime, req),
          }),
        });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/memory/extract') {
        const body = await readBody(req);
        const me = (runtime as any).memoryExtractor;
        const out = Array.isArray(body.messages)
          ? await me.extractFromMessages(body.messages, { sourceRef: body.sourceRef, episodeId: body.episodeId })
          : await me.extractFromThread((runtime as any).chat, String(body.threadId || ''));
        sendJson(res, 200, { ok: true, result: out });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/memory/extract/rollback') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await Promise.resolve((runtime as any).memoryExtractor.rollbackBatch(String(body.batchId || ''), body.permissionToken, requestCaller(runtime, req))) });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/remote/tailscale') {
        sendJson(res, 200, { ok: true, result: (runtime.remote as any).detectTailscale() });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/remote/peers') {
        sendJson(res, 200, { ok: true, peers: (runtime.remote as any).getPeers(), discoveredLan: Array.from((runtime as any).discoveredLanPeers?.values?.() || []) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/remote/pair/hello') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, hello: (runtime.remote as any).createPairingHello(body) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/remote/pair/accept') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, ack: (runtime.remote as any).acceptPairingHello(body.hello || body, body.opts) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/remote/pair/complete') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: (runtime.remote as any).completePairing(body.ack || body) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/remote/sync') {
        const body = await readBody(req);
        const peerUrl = String(body.peerUrl || body.endpointUrl || '').trim();
        if (!peerUrl) throw new PigException('PIG_INVALID_ARGUMENT', 'peerUrl required');
        const out = await (runtime.data as any).syncWithPeer(peerUrl, { namespace: body.namespace || 'default', mode: body.mode || 'both' });
        sendJson(res, 200, { ok: true, result: out });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/evolution/generate') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await (runtime.evolution as any).generateConnectorPackage(body) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/evolution/propose') {
        const body = await readBody(req);
        const out = await Promise.resolve((runtime.evolution as any).proposeConnectorDraft(body));
        sendJson(res, 200, { ok: true, result: out });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/evolution/approve') {
        const body = await readBody(req);
        const loopback = isLoopbackReq(req);
        const devAuth = (req as any)._pigDeviceAuth;
        let approvedBy: string;
        if (loopback && !devAuth) {
          // loopback 本机管理界面用户操作：允许显式指定审批人，但默认标 user_ui_local（绝不写 user_ui）
          approvedBy = typeof body.approvedBy === 'string' && body.approvedBy.trim() && body.approvedBy !== 'user_ui'
            ? body.approvedBy.trim()
            : 'user_ui_local';
        } else {
          const isAdmin = Boolean(devAuth && ((runtime as any).mobileAuth?.hasScope?.(devAuth, 'admin') || devAuth.scopes?.includes('admin')));
          const hasPermit = Boolean(body.permitTicket || body.approvalTicket);
          if (!isAdmin && !hasPermit) {
            throw new PigException('PIG_FORBIDDEN', '非本机请求审批 Evolution 提案需要 admin 权限作用域或有效审批票');
          }
          approvedBy = typeof body.approvedBy === 'string' && body.approvedBy.trim() && body.approvedBy !== 'user_ui'
            ? body.approvedBy.trim()
            : `admin_device:${devAuth?.deviceId || (req as any)._pigNodeAuth?.nodeId || 'authenticated'}`;
        }
        const out = await Promise.resolve((runtime.evolution as any).approveAndStage(String(body.proposalId || ''), {
          approvedBy, autoInstall: Boolean(body.autoInstall), ...(body.install !== undefined ? { install: body.install } : {}),
        }));
        sendJson(res, 200, { ok: out?.ok !== false, result: out });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/evolution/rollback') {
        const body = await readBody(req);
        const out = await Promise.resolve((runtime.evolution as any).rollback(String(body.connectorId || body.proposalId || '')));
        sendJson(res, 200, { ok: out?.ok !== false, result: out });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/evolution/status') {
        sendJson(res, 200, { ok: true, connectors: (runtime.connector as any).listConnectors(), deliveryClass: 'official_core' });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/calc/placement') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, placement: await (runtime.calc as any).scorePlacement(body) });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/calc/resources') {
        sendJson(res, 200, { ok: true, resources: await (runtime.calc as any).probeLocalResources() });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/calc/migrate') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await (runtime.calc as any).migrateTask(String(body.taskId || ''), String(body.toNodeId || ''), body.opts || {}) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/energy/mode') {
        const body = await readBody(req);
        await Promise.resolve((runtime.energy as any).setMode(body.mode));
        sendJson(res, 200, { ok: true, budget: await Promise.resolve((runtime.energy as any).getBudgetState()) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/energy/constraints') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, constraint: await Promise.resolve((runtime.energy as any).getEnergyConstraint(body)) });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/setup/check') {
        sendJson(res, 200, { ok: true, report: (runtime.setup as any).checkEnvironment() });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/setup/mobile-guidance') {
        sendJson(res, 200, { ok: true, guidance: (runtime.setup as any).mobileBootstrapGuidance() });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/camera/support') {
        const camSvc = (runtime.camera as any);
        sendJson(res, 200, { ok: true, support: camSvc.getBackendSupport?.({ probe: true }) ?? null, indicator: camSvc.getIndicatorState?.() });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/camera/start') {
        const body = await readBody(req);
        const camSvc = (runtime.camera as any);
        const sid = typeof camSvc.startCaptureAuthorized === 'function'
          ? await camSvc.startCaptureAuthorized({ ...body, source: String(body.source || 'default'), caller: requestCaller(runtime, req) })
          : camSvc.startCapture({ ...body, source: String(body.source || 'default'), caller: requestCaller(runtime, req) });
        sendJson(res, 200, { ok: true, sessionId: sid, indicator: camSvc.getIndicatorState?.() });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/camera/capture-once') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await (runtime.camera as any).captureOnce({ ...body, caller: requestCaller(runtime, req) }) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/camera/stop') {
        const body = await readBody(req);
        (runtime.camera as any).stopCapture(String(body.sessionId || ''));
        sendJson(res, 200, { ok: true });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/camera/snapshot') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, result: await (runtime.camera as any).saveSnapshot(String(body.sessionId || ''), body.namespace || body.dir || 'captures', {
          authorized: Boolean(body.authorized),
          ...(body.fileName !== undefined ? { fileName: body.fileName } : {}),
          ...(body.namespace !== undefined ? { namespace: body.namespace } : {}),
          ...(body.local !== undefined ? { local: body.local } : {}),
          ...(requestDataPrincipal(req) ? { caller: requestDataPrincipal(req) } : {}),
        }) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/routines/conflicts') {
        const body = await readBody(req);
        sendJson(res, 200, { ok: true, conflicts: (runtime.routine as any).findConflicts(body) });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/routines/tick') {
        sendJson(res, 200, { ok: true, result: await (runtime.routine as any).tick() });
        return true;
      }
      if (method === 'GET' && pathname === '/v1/routines/at') {
        const ts = url.searchParams.get('ts') || String(Date.now());
        sendJson(res, 200, { ok: true, schedule: (runtime.routine as any).scheduleAt(Number.isFinite(Number(ts)) ? Number(ts) : ts) });
        return true;
      }

      if (method === 'GET' && pathname === '/v1/settings') {
        const cfgFile = path.join(runtime.dataDir, 'pig.config.json');
        let cfg: Record<string, any> = {};
        try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { /* ignore */ }
        const clean = stripPlaintextSecrets(cfg);
        sendJson(res, 200, {
          ok: true,
          config: clean,
          ui: readUiSettings(runtime),
          panicActive: Boolean(runtime.policy?.isPanicActive?.()),
          connectivity: runtime.connectivity?.getState?.() ?? null,
          energy: await Promise.resolve(runtime.energy?.getPowerSnapshot?.() ?? null),
        });
        return true;
      }
      if (method === 'POST' && pathname === '/v1/settings') {
        const body = await readBody(req);
        const cfgFile = path.join(runtime.dataDir, 'pig.config.json');
        let cfg: Record<string, any> = {};
        try { if (fs.existsSync(cfgFile)) cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8')); } catch { /* ignore */ }
        const allowedTop = ['dataFlow', 'deployment', 'life', 'quietHours', 'energyMode', 'ownedNodesOnly', 'proactiveEnabled'];
        let liveEmbedding: Record<string, unknown> | undefined;
        if (body.embedding !== undefined) {
          if (!body.embedding || typeof body.embedding !== 'object' || Array.isArray(body.embedding)) {
            throw new PigException('PIG_INVALID_ARGUMENT', 'embedding 必须是配置对象');
          }
          // 本机加载路径只允许原值回送。磁盘和运行实例可能有不同的本地配置，分别保留。
          const savedEmbedding: Record<string, unknown> = { ...body.embedding };
          const nextEmbedding = { ...savedEmbedding };
          for (const key of ['modelDir', 'modulePath']) {
            if (Object.hasOwn(savedEmbedding, key) && savedEmbedding[key] !== cfg.embedding?.[key]) {
              throw new PigException('PIG_FORBIDDEN', 'embedding.' + key + ' 只能在本机配置');
            }
            if (cfg.embedding?.[key] !== undefined) savedEmbedding[key] = cfg.embedding[key];
            if (runtime.config?.embedding?.[key] !== undefined) nextEmbedding[key] = runtime.config.embedding[key];
            else delete nextEmbedding[key];
          }
          cfg.embedding = savedEmbedding;
          liveEmbedding = nextEmbedding;
        }
        for (const k of allowedTop) {
          if (body[k] !== undefined) cfg[k] = body[k];
        }
        const clean = stripPlaintextSecrets(cfg);
        fs.writeFileSync(cfgFile + '.tmp', JSON.stringify(clean, null, 2), { encoding: 'utf8', mode: 0o600 });
        fs.renameSync(cfgFile + '.tmp', cfgFile);
        // 同步更新运行实例 runtime.config 与 Core setter，使设置立即生效
        if (runtime.config && typeof runtime.config === 'object') {
          for (const k of allowedTop) if (body[k] !== undefined) (runtime.config as any)[k] = body[k];
          if (liveEmbedding) runtime.config.embedding = liveEmbedding;
        }
        if (body.energyMode !== undefined) {
          try { await Promise.resolve((runtime.energy as any).setMode(body.energyMode)); } catch { /* ignore */ }
        }
        if (body.quietHours && typeof body.quietHours === 'object' && body.quietHours.start && body.quietHours.end) {
          const qh = { start: String(body.quietHours.start), end: String(body.quietHours.end) };
          try {
            if (typeof (runtime.routine as any).setQuietHours === 'function') (runtime.routine as any).setQuietHours(qh);
            else (runtime.routine as any).quietHours = qh;
          } catch { /* ignore */ }
          try { (runtime.display as any)?.setQuietHours?.(qh); } catch { /* ignore */ }
        }
        if (typeof body.proactiveEnabled === 'boolean') {
          try { if (runtime.routine) (runtime.routine as any).proactiveEnabled = body.proactiveEnabled; } catch { /* ignore */ }
        }
        if (body.dataFlow !== undefined) {
          try { (runtime.chat as any)?.setDataFlowDefault?.(typeof body.dataFlow === 'string' ? body.dataFlow : undefined); } catch { /* ignore */ }
        }
        if (body.life && typeof body.life === 'object') {
          try { (runtime.life as any)?.configure?.(body.life); (runtime.routine as any)?.configureLife?.(body.life); } catch { /* ignore */ }
        }
        if (body.deployment !== undefined || body.ownedNodesOnly !== undefined) {
          try { (runtime.provider as any)?.configureRuntimeOptions?.({ deployment: body.deployment, ownedNodesOnly: body.ownedNodesOnly }); } catch { /* ignore */ }
        }
        if (body.ui && typeof body.ui === 'object') {
          const cur = readUiSettings(runtime);
          writeUiSettings(runtime, { ...cur, ...body.ui });
        }
        sendJson(res, 200, { ok: true, config: clean });
        return true;
      }
    } catch (err) {
      const pe = toPigException(err);
      const statusMap: Record<string, number> = {
        PIG_INVALID_ARGUMENT: 400,
        PIG_UNAUTHENTICATED: 401,
        PIG_FORBIDDEN: 403,
        PIG_NOT_FOUND: 404,
        PIG_CONFLICT: 409,
        PIG_PRECONDITION_FAILED: 409,
        PIG_LEASE_LOST: 409,
        PIG_RATE_LIMITED: 429,
        PIG_RESOURCE_EXHAUSTED: 429,
        PIG_TIMEOUT: 504,
        PIG_CAPABILITY_UNAVAILABLE: 503,
        PIG_ENERGY_CONSTRAINT: 503,
        PIG_UPSTREAM_ERROR: 502,
      };
      sendJson(res, statusMap[pe.code] || 500, { ok: false, error: pe.toPigError() });
      return true;
    }
  }

  return false;
}
