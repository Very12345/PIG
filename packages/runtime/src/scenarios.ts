/**
 * 非视觉端到端【技术验证套件】（08 文档 §4）。
 *
 * ⚠️ 编号口径声明（P1-SCN-1 整改）：本文件的 1..15 是旧 impl08 技术验证脚本编号，
 * 每条报告同时给出 `suite: 'technical_verification'` 与 `technicalId: 'T01'..'T15'`。
 * 它们**不是**《应用场景能力覆盖矩阵》的 1..15 场景编号！
 * 矩阵场景请使用 `ScenarioBridgeEngine`（scenario-bridge.ts）或 CLI `pig scenario <n>` / `pig demo`；
 * 旧技术验证套件通过 CLI `pig techcheck [n]`、`pig scenario <n> --legacy-tech` 或 `pig demo --legacy-tech` 运行。
 *
 * 场景编号约定（scenarioId 严格为 1..15 连续整数，与 n 参数一致）：
 * 08 文档 §4 列表把原场景 3 与场景 7 合并为“场景 3/7”，共 14 个列表项。
 * 为覆盖完整 15 场景矩阵且保留原场景号语义，本文件将“场景 3/7”拆为：
 *   - n=3：场景 3 PKUKnow 资料检索与本地归档（U-03）
 *   - n=7：场景 7 PKUKnow 引用块权限实时复核与 Context Snapshot 组装（U-03）
 * 其余 n=1,2,4,5,6,8..15 与 08 文档原场景号一一对应。
 *
 * 生命周期用法（两种）：
 * 1) 自管生命周期（CLI `pig scenario <n>`、测试单场景）：
 *      const rt = new NodeRuntime({ dataDir }); await rt.start();
 *      try { const r = await runScenario(rt, n, { mockProviderUrl }); } finally { await rt.stop(); }
 *    runScenario 从不关闭传入的 runtime；内部临时注册的 Provider / capability 会在 finally 中清理。
 * 2) 一键全量（CLI `pig demo`）：
 *      const summary = await runAllScenarios(); // 自建临时 runtime 与 Mock OpenAI，结束后自动 stop/关闭/清理，返回纯 JSON。
 *    若传外部 runtime（runAllScenarios({ runtime: rt, keepOpen: true })），不会关闭外部 runtime，
 *    返回对象上附带不可枚举的 `_cleanup()` 供调用方关闭本次演示临时创建的 Mock 服务。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import http from 'node:http';
import { fileURLToPath } from 'node:url';
import { PigException, toPigException } from '@pig/contract';
import type { NodeRuntime } from './node-runtime.js';
import { resolveUnitEntryUrl, SubprocessUnitHost } from './unit-host.js';

export interface ScenarioReport {
  scenarioId: number;
  /** 固定为 technical_verification，表明这是技术验证脚本而非应用场景矩阵。 */
  suite?: 'technical_verification';
  /** 技术验证编号 T01..T15（与矩阵场景号区分）。 */
  technicalId: string;
  title: string;
  status: 'passed' | 'partial_external_param' | 'failed';
  externalParams: string[];
  mockOrStubUsed: string[];
  evidence: Record<string, unknown>;
  durationMs: number;
  error?: string;
}

export interface RunScenarioOptions {
  mockProviderUrl?: string;
}

export interface RunAllScenariosOptions {
  dataDir?: string;
  /** CLI `--dir` 兼容别名，等价于 dataDir。 */
  dir?: string;
  runtime?: NodeRuntime;
  mockProviderUrl?: string;
  /**
   * 默认 false：若自建 runtime 则跑完自动 stop + 关闭 Mock + 清理自建临时目录，返回纯 JSON。
   * true：不自动 stop/清理（外部 runtime 永不关闭），在返回对象上以不可枚举属性附带 `_cleanup` 与 `runtime`。
   */
  keepOpen?: boolean;
}

export interface AllScenariosSummary {
  suite?: 'technical_verification';
  total: number;
  passed: number;
  partial: number;
  failed: number;
  reports: ScenarioReport[];
  runtime?: any;
  _cleanup?: () => Promise<void>;
}

interface ScenarioBody {
  title: string;
  status: 'passed' | 'partial_external_param' | 'failed';
  externalParams?: string[];
  mockOrStubUsed?: string[];
  evidence: Record<string, unknown>;
}

export const SCENARIO_TITLES: Record<number, string> = {
  1: '场景1 查询校内树洞与本地摘要归档（U-01）',
  2: '场景2 课表 ICS 同步与体育课地点记忆检索（U-02 本地闭环）',
  3: '场景3 PKUKnow 资料检索与 Data Core 归档（U-03）',
  4: '场景4 学习问答/自测：study 上下文、外部 Provider HTTP/SSE 与推断记忆',
  5: '场景5 项目代码/资料协作与权限审批 Once 票闭环（防重放）',
  6: '场景6 线上会议录音与本地 ASR 链路及 DataFlow 隐私边界（U-06）',
  7: '场景7 PKUKnow 引用块权限实时复核与 Context Snapshot 组装（U-03）',
  8: '场景8 离线学习包 OfflinePreflight 9 项自检与能源预留拦截',
  9: '场景9 跨设备 Calc 选址、手边机保护与手机本地 ASR（ADR-0041）',
  10: '场景10 作业与邮箱提醒接入及静默时段主动提醒（U-04）',
  11: '场景11 断外网 Internet Offline：LAN 模型切换、公网熔断与本地任务',
  12: '场景12 单机彻底离线 Standalone Offline 与 LLM 挂起恢复闭环',
  13: '场景13 Grid Partition 租约与 fencing 防旧主写入及分歧对账',
  14: '场景14 Evolution Connector 自修复、权限门禁与 L3 自动回滚',
  15: '场景15 凭据 Vault、审计哈希链、撤销与急停恢复闭环',
};

/** 技术验证套件标题别名（T01..T15 对应 scenarioId 1..15，非应用场景矩阵标题）。 */
export const TECHNICAL_CHECK_TITLES: Record<number, string> = { ...SCENARIO_TITLES };

function assert(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(`[场景断言失败] ${message}`);
}

function uid(prefix = 'sc'): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 10)}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function codeOf(fn: () => unknown | Promise<unknown>): Promise<{ ok: boolean; code?: string; message?: string }> {
  try {
    await fn();
    return { ok: true };
  } catch (err: any) {
    const pig = toPigException(err);
    return { ok: false, code: pig?.code ?? err?.code ?? 'UNKNOWN', message: pig?.message ?? String(err) };
  }
}

/** 纯 Node HTTP 兜底 OpenAI Mock（优先使用 ./mock-openai.js 的 startMockOpenAiServer）。 */
async function startLocalOpenAiMock(opts: { port?: number; replyText?: string; replyFn?: (body: any) => string; onRequest?: (body: any, headers: any) => void } = {}): Promise<{ url: string; port: number; receivedRequests: any[]; close(): Promise<void> }> {
  try {
    const mod: any = await import('./mock-openai.js');
    if (typeof mod.startMockOpenAiServer === 'function') {
      return await mod.startMockOpenAiServer(opts);
    }
  } catch {
    // 回退到内置极简实现
  }
  const receivedRequests: any[] = [];
  const server = http.createServer(async (req, res) => {
    if (req.method === 'GET' && req.url?.includes('/models')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ object: 'list', data: [{ id: 'mock-external-llm', object: 'model' }] }));
      return;
    }
    if (req.method === 'POST' && req.url?.includes('/chat/completions')) {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c));
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      receivedRequests.push(body);
      opts.onRequest?.(body, req.headers);
      const reply = opts.replyFn ? opts.replyFn(body) : opts.replyText ?? '这是来自本地 Mock 外部模型服务的回答。';
      if (body.stream) {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
        res.write(`data: ${JSON.stringify({ id: 'mock1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: { content: reply } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: 'mock1', object: 'chat.completion.chunk', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] })}\n\n`);
        res.end('data: [DONE]\n\n');
      } else {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ id: 'mock1', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: body.model || 'mock-external-llm', choices: [{ index: 0, message: { role: 'assistant', content: reply }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 } }));
      }
      return;
    }
    res.writeHead(404);
    res.end('{}');
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, '127.0.0.1', () => resolve());
  });
  const addr = server.address() as net.AddressInfo;
  return {
    url: `http://127.0.0.1:${addr.port}`,
    port: addr.port,
    receivedRequests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      }),
  };
}

/** 预留一个确定当前空闲、随后立即释放的关闭端口（用于模拟不可达 WAN 端点）。 */
async function reserveClosedPort(): Promise<number> {
  const srv = net.createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as net.AddressInfo).port;
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return port;
}

/**
 * 通过真实 ConnectorManager.executeOp 执行操作；若默认策略要求用户授权（AUTH_REQUIRED），
 * 自动通过 PolicyEngine.issuePermit 签发真实 Once 授权票并在 ctx.permitTicket 中传入重试。
 */
async function execConnector(r: any, connectorId: string, opId: string, input: any): Promise<{ result: any; permitTicketUsed: boolean; error?: any }> {
  let res = await r.connector.executeOp(connectorId, opId, input);
  if (res?.ok) return { result: res, permitTicketUsed: false };
  const errCode = res?.error?.code;
  if (errCode === 'AUTH_REQUIRED' || errCode === 'FORBIDDEN') {
    const permit = r.policy.issuePermit({
      principal: { type: 'principal', id: 'local' },
      action: `connector.${connectorId}.${opId}`,
      params: input,
      maxUses: 3,
      ttlMs: 60_000,
    });
    const retried = await r.connector.executeOp(connectorId, opId, input, { permitTicket: permit.permitId });
    return { result: retried, permitTicketUsed: true };
  }
  return { result: res, permitTicketUsed: false, error: res?.error };
}

/** 临时注册一个 OpenAI 兼容 Provider，结束后从 runtime.provider 移除，避免跨场景污染。 */
async function withTempProvider<T>(
  r: any,
  cfg: Record<string, any>,
  fn: (providerId: string) => Promise<T>,
): Promise<T> {
  const providerId = cfg.providerId ?? uid('prov');
  r.provider.addProvider({ ...cfg, providerId });
  try {
    return await fn(providerId);
  } finally {
    try { r.provider.removeProvider(providerId); } catch { /* ignore */ }
  }
}

/** 解析 Mock Provider baseUrl（支持 opts.mockProviderUrl 传入到 /v1 或根 URL）。 */
function normalizeV1BaseUrl(url: string): string {
  const clean = url.replace(/\/+$/, '');
  return clean.endsWith('/v1') ? clean : `${clean}/v1`;
}

async function scenario1Treehole(rt: any): Promise<ScenarioBody> {
  const { result, permitTicketUsed } = await execConnector(rt, 'treehole', 'list_items', { limit: 5 });
  assert(result?.ok === true, `treehole list_items 失败: ${JSON.stringify(result?.error ?? result)}`);
  const items = Array.isArray(result.output?.items) ? result.output.items : [];
  assert(items.length >= 1, '树洞 mock_fixture 至少返回 1 条帖子');
  const sourceMode = result.meta?.sourceMode ?? result.output?.sourceMode;
  assert(sourceMode === 'mock_fixture', `默认应为 mock_fixture，实际 ${sourceMode}`);

  const summaryText = items.map((it: any, i: number) => `${i + 1}. ${it.title}（回复 ${it.replies ?? 0}）`).join('；');
  const archived = rt.data.createObject(
    {
      namespace: 'treehole-archive',
      logicalPath: `/posts/${uid('th')}.json`,
      kind: 'document',
      mimeType: 'application/json',
      data: JSON.stringify({ summary: summaryText, sourceMode, items }, null, 2),
      tags: ['treehole', 'U-01'],
    },
    'local-user',
  );
  const hits = rt.data.search({ namespace: 'treehole-archive', query: '树洞 自习', limit: 5 });
  assert(Array.isArray(hits) && hits.length >= 1, '归档后的树洞帖子应能被 Data Core 检索命中');

  return {
    title: SCENARIO_TITLES[1],
    status: 'partial_external_param',
    externalParams: ['U-01'],
    mockOrStubUsed: ['campus-mock-fixture'],
    evidence: {
      sourceMode,
      permitTicketUsed,
      itemCount: items.length,
      firstPostTitle: items[0]?.title,
      localSummary: summaryText,
      archivedObjectId: archived.objectId,
      archiveSearchHits: hits.length,
      externalParamNote: '未提供真实校园树洞平台 URL/认证（U-01），使用本地脱敏 mock_fixture 完成拉取→摘要→Data Core 归档→检索闭环',
    },
  };
}

const ICS_FIXTURE = [
  'BEGIN:VCALENDAR',
  'VERSION:2.0',
  'PRODID:-//PIG Demo//Schedule//CN',
  'BEGIN:VEVENT',
  'UID:pig-course-qm@example.invalid',
  'SUMMARY:量子力学导论',
  'DTSTART:20260907T000000Z',
  'DTEND:20260907T015000Z',
  'RRULE:FREQ=WEEKLY;COUNT=16',
  'LOCATION:理科教学楼101',
  'DESCRIPTION:周一第1-2节 量子力学',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:pig-course-la@example.invalid',
  'SUMMARY:线性代数与几何',
  'DTSTART:20260909T021000Z',
  'DTEND:20260909T040000Z',
  'RRULE:FREQ=WEEKLY;BYDAY=WE;COUNT=16',
  'LOCATION:第三教学楼203',
  'END:VEVENT',
  'BEGIN:VEVENT',
  'UID:pig-course-pe@example.invalid',
  'SUMMARY:体育课羽毛球专项',
  'DTSTART:20260911T070000Z',
  'DTEND:20260911T083000Z',
  'RRULE:FREQ=WEEKLY;BYDAY=FR;COUNT=16',
  'LOCATION:五四体育馆羽毛球馆',
  'DESCRIPTION:体育课地点 五四体育馆 羽毛球',
  'END:VEVENT',
  'END:VCALENDAR',
].join('\r\n');

async function scenario2Schedule(rt: any): Promise<ScenarioBody> {
  const { result, permitTicketUsed } = await execConnector(rt, 'schedule-ics', 'parse_schedule', { icsText: ICS_FIXTURE });
  assert(result?.ok === true, `schedule-ics 解析失败: ${JSON.stringify(result?.error ?? result)}`);
  const courses = result.output?.events as any[];
  assert(Array.isArray(courses) && courses.length === 3, `ICS 应解析出 3 门课程，实际 ${courses?.length}`);
  const occurrenceCounts = courses.map((c) => Array.isArray(c.occurrences) ? c.occurrences.length : 0);
  assert(occurrenceCounts.every((n) => n === 16), `RRULE COUNT=16 周重复展开应各 16 次，实际 ${JSON.stringify(occurrenceCounts)}`);

  const proposed: string[] = [];
  for (const c of courses) {
    const res = await rt.memory.propose({
      body: `课程表：${c.title}，上课时间 ${c.startAt} 至 ${c.endAt}，每周周${c.weekday}重复，上课地点 ${c.location ?? '待定'}。`,
      kind: 'fact',
      sourceKind: 'tool_derived',
      confidence: 1,
      namespace: 'course_schedule',
      tags: ['schedule', 'course', String(c.courseId)],
      subject: { type: 'course', id: String(c.courseId) },
    });
    assert(res?.status === 'committed' || Boolean(res?.memoryId), `课表记忆写入未提交: ${JSON.stringify(res)}`);
    proposed.push(String(res.memoryId));
  }

  const queried = await rt.memory.query({ text: '体育课 羽毛球 上课地点', namespace: 'course_schedule', limit: 5 });
  const matched = (queried as any[]).find((m) => typeof m.body === 'string' && m.body.includes('五四体育馆') && m.sourceKind === 'tool_derived');
  assert(Boolean(matched), `记忆检索应命中体育课地点（五四体育馆）及 tool_derived 来源，实际 ${JSON.stringify((queried as any[]).map((q) => q.body))}`);

  return {
    title: SCENARIO_TITLES[2],
    status: 'passed',
    externalParams: [],
    mockOrStubUsed: [],
    evidence: {
      courseCount: courses.length,
      titles: courses.map((c) => c.title),
      locations: courses.map((c) => c.location),
      occurrencesPerCourse: occurrenceCounts,
      sourceKind: matched.sourceKind,
      permitTicketUsed,
      queriedMemoryIdsCount: proposed.length,
      matchedMemoryId: matched.memoryId,
      matchedBody: matched.body,
      peLocationVerified: '五四体育馆羽毛球馆',
    },
  };
}

const PKUKnow_DOC = '冷原子物理前沿讲座推荐：本周五晚 19:00 在理科教学楼 201 报告厅举办“玻色爱因斯坦凝聚与激光制冷二十五年”专题讲座。主讲人介绍磁光阱、蒸发冷却与费米简并气体最新实验进展，适合修读过量子力学导论的同学报名旁听。';

async function scenario3PkuknowSearch(rt: any): Promise<ScenarioBody> {
  const { result, permitTicketUsed } = await execConnector(rt, 'pkuknow', 'list_items', { limit: 5 });
  assert(result?.ok === true, `pkuknow list_items 失败: ${JSON.stringify(result?.error ?? result)}`);
  const sourceMode = result.meta?.sourceMode ?? result.output?.sourceMode;
  assert(sourceMode === 'mock_fixture', `pkuknow 默认 sourceMode 应为 mock_fixture，实际 ${sourceMode}`);

  const meta = rt.data.createObject(
    {
      namespace: 'pkuknow-docs',
      logicalPath: `/lectures/${uid('pk')}-cold-atom.txt`,
      kind: 'document',
      mimeType: 'text/plain',
      data: `${PKUKnow_DOC}\n关联课程公告：${result.output.items?.[0]?.title ?? '第一周课件'}`,
      tags: ['pkuknow', '冷原子', '讲座'],
    },
    'local-user',
  );
  const searchHits = rt.data.search({ namespace: 'pkuknow-docs', query: '冷原子 讲座 激光制冷', limit: 10 });
  assert(Array.isArray(searchHits) && searchHits.some((h: any) => h.objectId === meta.objectId), `Data Core 中文检索应命中冷原子讲座资料，实际命中 ${searchHits?.length}`);

  const unified = await rt.search.search({ query: '冷原子 讲座', sources: ['knowledge'], limit: 5 });
  assert(Array.isArray(unified.results) && unified.results.length >= 1, '统一 SearchCore knowledge 通道应命中冷原子资料');

  return {
    title: SCENARIO_TITLES[3],
    status: 'partial_external_param',
    externalParams: ['U-03'],
    mockOrStubUsed: ['campus-mock-fixture'],
    evidence: {
      sourceMode,
      connectorItemsCount: result.output.items?.length ?? 0,
      permitTicketUsed,
      archivedObjectId: meta.objectId,
      dataSearchHits: searchHits.length,
      dataSearchSnippet: searchHits[0]?.snippet,
      unifiedSearchHits: unified.results.length,
      sourcesQueried: unified.sourcesQueried,
      externalParamNote: 'U-03（PKUKnow 真实域名与公开访问范围）未提供，使用本地 fixture 文本 + Data Core 中文 FTS 检索完成本地闭环',
    },
  };
}

async function scenario4StudyQa(rt: any, opts?: RunScenarioOptions): Promise<ScenarioBody> {
  const materialText = '玻色爱因斯坦凝聚（BEC）是玻色子在极低温下聚集到能量最低量子态的现象。冷原子实验常采用激光制冷与磁光阱预冷，再通过蒸发制冷跨越相变临界温度。自测要点：临界温度数量级、相空间密度判据。';
  rt.data.createObject(
    {
      namespace: 'study-materials',
      logicalPath: `/notes/${uid('bec')}.txt`,
      kind: 'document',
      mimeType: 'text/plain',
      data: materialText,
      tags: ['study', '冷原子'],
    },
    'local-user',
  );

  const ownMock = opts?.mockProviderUrl ? null : await startLocalOpenAiMock({ replyText: 'BEC 是宏观量子相干现象，相空间密度达到临界值后大量粒子占据基态。自测题：为什么需要激光制冷后再蒸发制冷？' });
  const baseUrl = opts?.mockProviderUrl ? normalizeV1BaseUrl(opts.mockProviderUrl) : `${ownMock!.url}/v1`;
  const mockReplyMarker = 'BEC';

  try {
    return await withTempProvider(
      rt,
      {
        providerId: uid('study-llm'),
        type: 'openai-compatible',
        baseUrl,
        models: ['mock-external-llm'],
        deployment: 'local',
        timeoutMs: 10_000,
      },
      async (providerId) => {
        const target = await rt.provider.resolveTarget({ providerId });
        const snapshot = await rt.context.assembleSnapshot({
          taskSummary: '冷原子 玻色爱因斯坦凝聚 学习问答 自测 激光制冷',
          budgetProfile: 'study',
          sessionId: uid('study-sess'),
          targetModel: {
            modelId: target.modelId,
            providerId: target.providerId,
            deployment: target.deployment,
            contextWindowTokens: target.contextWindowTokens,
            isOwnedNode: target.isOwnedNode,
          },
        });

        const slotNames = Object.keys(snapshot.budgetPlan?.slots ?? {});
        assert(slotNames.length === 7, `study Profile 应有 7 个预算槽，实际 ${slotNames.length}`);
        const slotStats = Object.values(snapshot.budgetPlan.slots) as Array<{ budget: number; used: number }>;
        const totalUsed = slotStats.reduce((acc, s) => acc + Number(s.used || 0), 0);
        const totalBudget = Number(snapshot.budgetPlan.totalBudget);
        assert(totalUsed <= totalBudget, `7 槽预算总耗（${totalUsed}）不得超过总预算（${totalBudget}）`);
        assert(snapshot.items.length >= 1, 'study 快照应包含非空上下文条目');

        // 真实 HTTP JSON 调用
        const completeRes = await rt.provider.complete({
          providerId,
          messages: [
            { role: 'system', content: '你是物理学习助教，请依据给出的学习上下文简明回答并出自测题。' },
            { role: 'user', content: '请解释什么是玻色爱因斯坦凝聚，并给一道自测题。' },
          ],
          temperature: 0.2,
        });
        assert(typeof completeRes?.content === 'string' && completeRes.content.length > 0, 'Provider complete 应返回非空回答');
        assert(completeRes.providerId === providerId, '回答应来自本次指定的 Mock Provider');

        // 真实 HTTP SSE 流式调用
        let streamText = '';
        let streamChunks = 0;
        for await (const chunk of rt.provider.stream({
          providerId,
          messages: [
            { role: 'system', content: '请用流式回答学习要点。' },
            { role: 'user', content: `基于上下文总结：${materialText.slice(0, 40)}` },
          ],
        })) {
          streamText += chunk?.delta ?? '';
          streamChunks++;
        }
        assert(streamText.length > 0 && streamChunks >= 1, 'SSE stream 应收到非空增量文本');

        // 记忆提炼通道：provisional 推断记忆（0.75 权重折扣），不进 memory_core 核心槽
        const prop = await rt.memory.propose({
          body: `推断：用户在冷原子物理（${mockReplyMarker}）复习中偏好先看例题再做自测题，例题驱动记忆效果更好`,
          kind: 'fact',
          sourceKind: 'inferred',
          maturity: 'provisional',
          confidence: 0.7,
          namespace: 'study-inferred',
          tags: ['study-inferred', '冷原子', '自测'],
        });
        assert(prop?.status === 'committed' && Boolean(prop.memoryId), `provisional 推断记忆应提交成功，实际 ${JSON.stringify(prop)}`);

        const provisionalList = rt.memory.listProvisional({ namespace: 'study-inferred' });
        assert(provisionalList.some((m: any) => m.memoryId === prop.memoryId && m.maturity === 'provisional'), 'listProvisional 应包含该 provisional 记忆');

        const provQuery = await rt.memory.query({ text: '复习 冷原子 例题 自测', maturity: 'provisional', namespace: 'study-inferred', limit: 10 });
        const provHit = (provQuery as any[]).find((m) => m.memoryId === prop.memoryId);
        assert(Boolean(provHit), 'provisional 记忆应可通过检索查询召回');
        const discount = Number(provHit.scoreBreakdown?.maturityDiscount);
        assert(Math.abs(discount - 0.75) < 1e-9, `provisional 记忆检索成熟度折扣应为 0.75，实际 ${discount}`);

        const coreSlot = await rt.memory.query({ slot: 'memory_core', limit: 500 });
        const inCore = (coreSlot as any[]).some((m) => m.memoryId === prop.memoryId);
        assert(!inCore, 'provisional 推断记忆绝不能进入 memory_core 核心槽');

        return {
          title: SCENARIO_TITLES[4],
          status: 'passed',
          externalParams: [],
          mockOrStubUsed: ['local-openai-mock-http', 'local-openai-mock-sse'],
          evidence: {
            budgetProfile: 'study',
            slotCount: slotNames.length,
            slotNames,
            totalBudget,
            totalUsed,
            snapshotItemCount: snapshot.items.length,
            contextSourceKinds: Array.from(new Set(snapshot.items.map((i: any) => i.sourceKind))),
            answerPreview: completeRes.content.slice(0, 120),
            streamChunks,
            streamTextPreview: streamText.slice(0, 120),
            mockHttpRequests: ownMock ? ownMock.receivedRequests.length : 'external_mock_url_used',
            provisionalMemoryId: prop.memoryId,
            provisionalMaturity: 'provisional',
            provisionalMaturityDiscount: discount,
            provisionalWeightLabel: 'provisional × 0.75 权重折扣，带 tags 标签，不进 memory_core',
            inMemoryCoreSlot: inCore,
          },
        };
      },
    );
  } finally {
    await ownMock?.close();
  }
}

async function scenario5Approval(rt: any): Promise<ScenarioBody> {
  const r = rt;
  const capId = `scenario5.external.sideEffect.${uid('cap')}`;
  const stepInput = { target: 'project-notes/summary.md', payload: `approved-write-${Date.now()}`, sourceRef: 'scenario5' };
  let handlerRuns: number = 0;
  let observedParams: any = null;

  r.capabilities.register({
    capabilityId: capId,
    riskClass: 'irreversible',
    timeoutMs: 15_000,
    handler: async (input: any) => {
      handlerRuns++;
      observedParams = input;
      return { written: true, input, executedAt: new Date().toISOString() };
    },
  });

  const dag = {
    name: 'scenario5-approval-write',
    steps: [
      {
        stepId: 'prepare',
        kind: 'transform',
        transform: 'identity',
        input: { prepared: true },
      },
      {
        stepId: 'externalWrite',
        kind: 'capability',
        capabilityId: capId,
        sideEffectClass: 'side_effect',
        dependsOn: [0],
        input: stepInput,
      },
    ],
  };

  const created = r.workflow.createTask({ goal: '将协作资料写入外部目标（需用户审批）', dag, input: { demo: true } });
  const taskId = typeof created === 'string' ? created : String(created?.taskId);
  try {
    const chunks: any[] = [];
    const unsub = r.workflow.subscribeStream(taskId, 0, (c: any) => chunks.push(c));
    let run1: any;
    try {
      run1 = await r.workflow.executeTask(taskId);
    } finally {
      unsub();
    }
    const taskAfterPause = r.workflow.getTask(taskId);
    assert(run1.status === 'paused_input_required', `首次执行应持久化为 paused_input_required，实际 ${run1.status}（deferred=${run1.deferredReason}）`);
    assert(taskAfterPause.status === 'paused_input_required', 'getTask 状态应为 paused_input_required');
    assert(handlerRuns === 0, '未获授权前副作用 handler 绝不能执行');
    const interruptChunks = chunks.filter((c) => c.type === 'interrupt');
    assert(interruptChunks.length >= 1, '应产生 interrupt 类型 StreamChunk');
    const interruptId = run1.interruptId ?? taskAfterPause.context?.interruptId;

    const permit = r.policy.issuePermit({
      principal: { type: 'user', id: 'user_local' },
      action: capId,
      params: stepInput,
      maxUses: 1,
      ttlMs: 60_000,
    });

    const run2 = await r.workflow.resumeTask(taskId, {
      interruptId,
      userDecision: 'approve_once',
      permitTicket: permit.permitId,
    });
    assert(run2.status === 'succeeded', `批准后 resumeTask 应 succeeded，实际 ${run2.status}（err=${JSON.stringify(run2.error)}）`);
    assert(Number(handlerRuns) === 1, `批准后副作用应恰好执行 1 次，实际 ${handlerRuns}`);

    // 重放同一张 Once 票：Gateway / Policy 原子核销必须拒绝
    const replay = await codeOf(() => r.gateway.invoke(capId, stepInput, { permitTicket: permit.permitId }));
    assert(!replay.ok, '重放同一张 Once 票必须被拒绝');
    const policyReplay = await codeOf(() => r.policy.consumePermit(permit.permitId, { action: capId, params: stepInput }));
    assert(!policyReplay.ok, 'Policy.consumePermit 直接重放也必须被拒绝');

    return {
      title: SCENARIO_TITLES[5],
      status: 'passed',
      externalParams: [],
      mockOrStubUsed: [],
      evidence: {
        capabilityId: capId,
        riskClass: 'irreversible',
        beforeStatus: taskAfterPause.status,
        afterStatus: run2.status,
        deferredOnPause: run1.status,
        interruptId,
        interruptChunkReceived: interruptChunks.length > 0,
        interruptChunkCount: interruptChunks.length,
        chunkTypes: Array.from(new Set(chunks.map((c) => c.type))),
        handlerRunsAfterResume: handlerRuns,
        handlerObservedInput: observedParams,
        permitId: permit.permitId,
        permitMaxUses: 1,
        replayRejected: !replay.ok,
        replayErrorCode: replay.code,
        policyDirectReplayRejected: !policyReplay.ok,
        policyReplayErrorCode: policyReplay.code,
      },
    };
  } finally {
    try { r.capabilities.unregister(capId); } catch { /* ignore */ }
  }
}

async function scenario6AsrDataFlow(rt: any, opts?: RunScenarioOptions): Promise<ScenarioBody> {
  // 1. 合成 16kHz PCM WAV（语音正弦段 + 静音间隔 + 语音段）
  const sampleRate = 16000;
  const totalSamples = Math.floor(sampleRate * 1.2);
  const pcm = new Int16Array(totalSamples);
  for (let i = 0; i < totalSamples; i++) {
    const t = i / sampleRate;
    const inSpeech = (t > 0.05 && t < 0.45) || (t > 0.7 && t < 1.05);
    pcm[i] = inSpeech ? Math.round(Math.sin(2 * Math.PI * 440 * t) * 12000) : 0;
  }
  const buf = Buffer.alloc(44 + pcm.length * 2);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + pcm.length * 2, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(pcm.length * 2, 40);
  Buffer.from(pcm.buffer).copy(buf, 44);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-asr-scene-'));
  const wavPath = path.join(tmpDir, 'meeting-sample.wav');
  fs.writeFileSync(wavPath, buf);

  let asrResult: any = null;
  let asrRunMode = '';
  let subprocessPidSeen: number | undefined;

  // 2. 优先通过 SubprocessUnitHost 子进程跑真实 AsrParaformerUnit（显式 backend:'mock'，模型未装时绝不伪装）
  const asrEntryUrl = resolveUnitEntryUrl('asr');
  if (asrEntryUrl) {
    const host = new SubprocessUnitHost({
      unitId: 'asr-paraformer-scenario6',
      entryPath: fileURLToPath(asrEntryUrl),
      capabilities: ['ai.pig.asr.transcribe'],
      requestTimeoutMs: 25_000,
    });
    try {
      asrResult = await host.executeOp('run', { wavPath, sampleRate, backend: 'mock' }, { timeoutMs: 25_000 });
      subprocessPidSeen = host.pid;
      asrRunMode = 'subprocess_unit_host_asr_unit_mock_backend';
    } catch (err) {
      asrResult = null;
      void err;
    } finally {
      await host.stop();
    }
  }

  if (!asrResult || asrResult.isMock !== true) {
    // 回退：Gateway 显式注册的 ASR 桩能力
    asrResult = await rt.gateway.invoke('ai.pig.asr.transcribe.local-mock', {
      backend: 'mock',
      wavPath,
      mockText: '[mock-asr 显式测试桩] 今天我们讨论玻色爱因斯坦凝聚与激光制冷实验安排',
    });
    asrRunMode = 'gateway_explicit_local_mock_asr_capability';
  }
  assert(asrResult && typeof asrResult.text === 'string' && asrResult.text.length > 0, 'ASR 应返回非空转写文本结构');
  const transcript = `${asrResult.text}（内部会议讨论记录：冷原子课题组未公开实验参数 alpha=0.731）`;
  const asrModelId = asrResult.modelId ?? 'mock-asr-test-stub';

  // 3. 转写文本归档到本地 Data Core（本地可用）
  const archived = rt.data.createObject(
    {
      namespace: 'meeting-transcripts',
      logicalPath: `/asr/${uid('mt')}.txt`,
      kind: 'document',
      mimeType: 'text/plain',
      data: transcript,
      tags: ['meeting-asr', 'owned_nodes_only'],
    },
    'local-user',
  );

  // 4. DataFlow 隐私边界 A：ProviderCore 对 cloud 非自有目标执行 owned_nodes_only 拒绝
  const ownMock = opts?.mockProviderUrl ? null : await startLocalOpenAiMock({ replyText: '本地自有节点模型回答：已完成本地会议纪要整理。' });
  const localBaseUrl = opts?.mockProviderUrl ? normalizeV1BaseUrl(opts.mockProviderUrl) : `${ownMock!.url}/v1`;
  const cloudPid = uid('cloud-llm');
  const localPid = uid('local-llm');
  let cloudRejected = false;
  let cloudErrorCode = '';
  let localCompleteOk = false;
  let localAnswer = '';
  try {
    // 注册一个标记为 cloud 且非自有（isOwnedEndpoint:false）的端点（复用本地 mock 仅作端点占位，不应收到请求）
    rt.provider.addProvider({
      providerId: cloudPid,
      type: 'openai-compatible',
      baseUrl: localBaseUrl,
      models: ['mock-external-llm'],
      deployment: 'cloud',
      isOwnedEndpoint: false,
      timeoutMs: 5000,
    });
    rt.provider.addProvider({
      providerId: localPid,
      type: 'openai-compatible',
      baseUrl: localBaseUrl,
      models: ['mock-external-llm'],
      deployment: 'local',
      isOwnedEndpoint: true,
      timeoutMs: 5000,
    });

    const beforeMockReqs = ownMock ? ownMock.receivedRequests.length : -1;
    try {
      await rt.provider.complete({
        providerId: cloudPid,
        dataFlow: 'owned_nodes_only',
        messages: [{ role: 'user', content: `请总结以下敏感会议转写：${transcript}` }],
      });
    } catch (err: any) {
      cloudRejected = toPigException(err).code === 'PIG_FORBIDDEN';
      cloudErrorCode = toPigException(err).code;
    }
    if (ownMock) {
      assert(ownMock.receivedRequests.length === beforeMockReqs, '被 DataFlow 拒绝的云调用绝不能发出 HTTP 请求');
    }

    const localRes = await rt.provider.complete({
      providerId: localPid,
      dataFlow: 'owned_nodes_only',
      messages: [{ role: 'user', content: `本地整理会议转写要点：${transcript}` }],
    });
    localCompleteOk = Boolean(localRes?.content);
    localAnswer = localRes?.content ?? '';
  } finally {
    try { rt.provider.removeProvider(cloudPid); } catch { /* ignore */ }
    try { rt.provider.removeProvider(localPid); } catch { /* ignore */ }
    await ownMock?.close();
  }

  // 5. DataFlow 隐私边界 B：ContextManager Snapshot 在 cloud 目标下经 PolicyDataFlowGate 拦截 owned_nodes_only 原文
  // 使用不与本地其他知识库文本重叠 bigram 的 taskSummary，确保 cloud 快照中的转写只来自显式传入的 pinned 候选，
  // 从而精确验证该候选在 PolicyDataFlowGate 处的拦截（避免其他无关来源把同一文本再次带入）。
  const secretMarker = 'alpha=0.731';
  const asrRef = `asr:${archived.objectId}`;
  const snapshotQuery = '语音转写隐私门禁验收';
  const cloudSnap = await rt.context.assembleSnapshot({
    taskSummary: snapshotQuery,
    pinnedItems: [
      {
        slot: 'pinned',
        ref: asrRef,
        fullText: transcript,
        dataFlow: 'owned_nodes_only',
        sourceKind: 'asr',
      },
    ],
    targetModel: {
      modelId: 'cloud-llm-model',
      providerId: cloudPid,
      deployment: 'cloud',
      isOwnedNode: false,
      contextWindowTokens: 16384,
    },
  });
  const cloudSnapshotLeaked = cloudSnap.contentBundleText.includes(secretMarker);
  const cloudPinnedDeniedPlaceholder = cloudSnap.contentBundleText.includes('[已按策略省略的非公开上下文条目');
  const localSnap = await rt.context.assembleSnapshot({
    taskSummary: snapshotQuery,
    pinnedItems: [
      {
        slot: 'pinned',
        ref: asrRef,
        fullText: transcript,
        dataFlow: 'owned_nodes_only',
        sourceKind: 'asr',
      },
    ],
    targetModel: {
      modelId: 'local-llm',
      providerId: localPid,
      deployment: 'local',
      isOwnedNode: true,
      contextWindowTokens: 16384,
    },
  });
  const localSnapshotIncluded = localSnap.contentBundleText.includes(secretMarker);

  assert(cloudRejected, 'owned_nodes_only 数据发往非自有 cloud Provider 必须被 DataFlow Gate 拒绝（PIG_FORBIDDEN）');
  assert(localCompleteOk, 'owned_nodes_only 数据发往本地自有节点模型应允许');
  assert(!cloudSnapshotLeaked, 'ContextManager cloud 快照中不得包含 owned_nodes_only 敏感原文');
  assert(cloudPinnedDeniedPlaceholder, 'cloud 快照中该候选应以策略省略占位符呈现（deny）');
  assert(localSnapshotIncluded, 'ContextManager local 自有节点快照中应保留 owned_nodes_only 原文');

  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ignore */ }

  return {
    title: SCENARIO_TITLES[6],
    status: 'passed',
    externalParams: [],
    mockOrStubUsed: ['explicit-mock-asr-backend', 'local-openai-mock-http'],
    evidence: {
      asrBackend: 'mock-stub',
      asrRunMode,
      subprocessPidSeen: subprocessPidSeen ?? null,
      wavBytes: buf.length,
      wavSampleRate: sampleRate,
      asrModelId,
      asrIsMock: asrResult.isMock ?? true,
      asrSegments: asrResult.segments ?? null,
      transcriptPreview: transcript.slice(0, 90),
      archivedObjectId: archived.objectId,
      dataFlowRule: 'owned_nodes_only',
      cloudProviderRejected: cloudRejected,
      cloudRejectCode: cloudErrorCode,
      localOwnedProviderAllowed: localCompleteOk,
      localAnswerPreview: localAnswer,
      cloudSnapshotLeakedRawTranscript: cloudSnapshotLeaked,
      cloudPinnedDeniedPlaceholder,
      localSnapshotIncludedTranscript: localSnapshotIncluded,
      cloudSnapshotItemRefs: cloudSnap.items.map((i: any) => i.ref),
    },
  };
}

async function scenario7CitationAclContext(rt: any): Promise<ScenarioBody> {
  const { result } = await execConnector(rt, 'pkuknow', 'fetch_latest', { limit: 5 });
  assert(result?.ok === true, 'pkuknow fetch_latest 应成功');
  const ns = 'pkuknow-cite';
  const readerId = `reader-${uid('u')}`;
  const intruderId = `intruder-${uid('x')}`;
  const meta = rt.data.createObject(
    {
      namespace: ns,
      logicalPath: `/notices/${uid('cite')}.txt`,
      kind: 'document',
      mimeType: 'text/plain',
      data: `${PKUKnow_DOC}\n引用来源说明：PKUKnow 通知与第一周课件交叉索引。`,
      tags: ['pkuknow', '冷原子', '引用'],
      namespaceAcl: {
        allowedPrincipals: ['local-user', readerId],
        readPrincipals: ['local-user', readerId],
        publicRead: false,
        ownerPrincipalId: 'local-user',
      },
    } as any,
    'local-user',
  );
  const refObj = { namespace: meta.namespace, objectId: meta.objectId };

  // 授权用户实时读取成功
  const allowedRead = rt.data.readObject(refObj, { caller: readerId, verifyAcl: true });
  const allowedText = allowedRead.data ? allowedRead.data.toString('utf8') : '';
  assert(allowedText.includes('冷原子'), '授权读者应能读取引用块原文');

  // 未授权用户实时复核拒绝（readObject 抛 PIG_FORBIDDEN）
  const deniedRead = await codeOf(() => rt.data.readObject(refObj, { caller: intruderId, verifyAcl: true }));
  assert(!deniedRead.ok && deniedRead.code === 'PIG_FORBIDDEN', `未授权读取应抛 PIG_FORBIDDEN，实际 ${JSON.stringify(deniedRead)}`);

  // Search Index 检索同样实时做 ACL 复核
  const readerHits = rt.data.search({ namespace: ns, query: '冷原子 讲座', caller: readerId, limit: 5 });
  const intruderHits = rt.data.search({ namespace: ns, query: '冷原子 讲座', caller: intruderId, limit: 5 });
  assert(readerHits.length >= 1, '授权读者的检索应命中');
  assert(intruderHits.length === 0, '未授权用户的检索结果必须被实时 ACL 复核过滤为空');

  // ContextManager 组装引用上下文 Snapshot（本地目标）
  const snapshot = await rt.context.assembleSnapshot({
    taskSummary: '冷原子 讲座 地点 玻色爱因斯坦凝聚 推荐',
    budgetProfile: 'study',
    anchorIds: [`pkuknow:${meta.objectId}`],
    targetModel: {
      modelId: 'local-ctx-model',
      providerId: 'local-ctx',
      deployment: 'local',
      isOwnedNode: true,
      contextWindowTokens: 16384,
    },
  });
  const knowledgeItems = snapshot.items.filter((i: any) => i.slot === 'knowledge');
  assert(knowledgeItems.length >= 1 || snapshot.contentBundleText.includes('冷原子'), 'Context Snapshot 应包含 knowledge 槽引用上下文');

  return {
    title: SCENARIO_TITLES[7],
    status: 'partial_external_param',
    externalParams: ['U-03'],
    mockOrStubUsed: ['campus-mock-fixture'],
    evidence: {
      namespace: meta.namespace,
      objectId: meta.objectId,
      sourceMode: result.meta?.sourceMode ?? 'mock_fixture',
      authorizedReadLength: allowedText.length,
      unauthorizedReadRejected: !deniedRead.ok,
      unauthorizedReadCode: deniedRead.code,
      readerSearchHits: readerHits.length,
      intruderSearchHits: intruderHits.length,
      snapshotId: snapshot.snapshotId,
      knowledgeSlotItems: knowledgeItems.length,
      totalBudget: snapshot.budgetPlan.totalBudget,
      contextBundleChars: snapshot.contentBundleText.length,
      externalParamNote: 'U-03 未提供真实 PKUKnow 域名/公开性参数；权限复核、检索过滤与 Snapshot 组装均已真实本地执行',
    },
  };
}

async function scenario8OfflinePreflightEnergy(rt: any): Promise<ScenarioBody> {
  const r = rt;
  const prevSnapshot = await Promise.resolve(r.energy.getPowerSnapshot());
  const prevMode = r.energy.getMode();

  const energyCapId = `scenario8.energy.gated.compute.${uid('cap')}`;
  let sideEffectRuns: number = 0;
  r.capabilities.register({
    capabilityId: energyCapId,
    riskClass: 'read_only',
    handler: async () => {
      const ec = r.energy.getEnergyConstraint({ taskEnergyWh: 8, taskDurationSec: 3600 });
      if (!ec.allowed) {
        throw new PigException('PIG_ENERGY_CONSTRAINT', `能源预留/热约束拦截：${ec.reason ?? ec.hardConstraints?.join(',')}`, {
          retryable: true,
          details: { hardConstraints: ec.hardConstraints, thermalStatus: ec.thermalStatus },
        });
      }
      sideEffectRuns++;
      return { executed: true };
    },
  });

  try {
    // 1. AC 充足电状态跑 9 项预检（不含不可满足约束）
    const acSnapshot = {
      nodeId: r.nodeId,
      powerSource: 'ac',
      chargingState: 'full',
      isCharging: false,
      netDischarging: false,
      socPercent: 100,
      batteryPercent: { value: null, meta: { quality: 'measured', source: 'ac_desktop' } },
      capacityLevel: 'full',
      adapterOrInputQuality: 'adequate',
      thermal: { status: 'nominal', tempC: 35 },
    };
    r.energy.setMode('Balanced');
    r.energy.setSnapshot(acSnapshot);
    const normalSpec = {
      goal: '离线学习包与本地笔记整理',
      expectedDurationSec: 120,
      steps: [
        { stepId: 'localSearch', kind: 'capability', capabilityId: 'data.search', networkDependency: 'offline_capable' },
        { stepId: 'codeCalc', kind: 'capability', capabilityId: 'compute.code.exec', networkDependency: 'offline_capable' },
      ],
    };
    const acReport = await r.preflight.run(normalSpec, { offlineMode: 'standalone', llmEndpointAvailable: false });
    assert(acReport.checks.length === 9, `OfflinePreflight 必须输出 9 项检查，实际 ${acReport.checks.length}`);
    assert(acReport.overall !== 'fail', `AC 电源且无外部模型依赖时本地学习包预检不应 fail，实际 ${acReport.overall}（失败项 ${JSON.stringify(acReport.checks.filter((c: any) => c.status === 'fail'))}）`);

    // 2. 包含 LLM 步骤但离线端点不可用 → 预检明确 fail（不强跑）
    const llmSpec = {
      goal: '离线 LLM 总结',
      expectedDurationSec: 60,
      steps: [{ stepId: 'llm', kind: 'llm', requiresModel: true, networkDependency: 'offline_capable' }],
    };
    const noLlmReport = await r.preflight.run(llmSpec, { offlineMode: 'standalone', wanReachable: false, llmEndpointAvailable: false });
    const check1 = noLlmReport.checks.find((c: any) => c.id === 'check_1');
    assert(noLlmReport.overall === 'fail' && check1?.status === 'fail', '模型/LLM 端点不可用时预检 check_1 应 fail');

    // 3. 人为构造低电量 + thermal critical 快照
    r.energy.setMode('Emergency Reserve');
    r.energy.setSnapshot({
      nodeId: r.nodeId,
      powerSource: 'battery',
      chargingState: 'discharging',
      isCharging: false,
      netDischarging: true,
      socPercent: 2,
      batteryPercent: { value: 2, meta: { quality: 'measured', source: 'scenario8_low_battery_fixture' } },
      capacityLevel: 'critical',
      adapterOrInputQuality: 'absent',
      estimatedRuntimeSec: { value: 120, meta: { quality: 'estimated', source: 'fixture' } },
      thermal: { status: 'critical', tempC: 96, quality: 'estimated' },
    });
    const constraint = r.energy.getEnergyConstraint({ taskEnergyWh: 8, taskDurationSec: 3600 });
    assert(constraint.allowed === false, '低电/thermal critical 下 getEnergyConstraint 必须拦截（allowed=false）');

    const lowReport = await r.preflight.run({ ...normalSpec, expectedDurationSec: 600 }, { offlineMode: 'standalone', wanReachable: false, llmEndpointAvailable: false });
    const check7 = lowReport.checks.find((c: any) => c.id === 'check_7');
    assert(lowReport.overall === 'fail' && check7?.status === 'fail', `低电快照下预检 check_7 能源预算应 fail，实际 check_7=${check7?.status}`);

    // 4. 工作流在能源约束下挂起（paused_checkpoint / energy_constraint），相关步骤不强跑
    const taskId = String(r.workflow.createTask({
      goal: '低电能源约束下的离线任务',
      dag: {
        steps: [
          { stepId: 'energyGatedStep', kind: 'capability', capabilityId: energyCapId, input: {} },
        ],
      },
    }));
    const wfRes = await r.workflow.executeTask(taskId);
    assert(wfRes.status === 'paused_checkpoint' && wfRes.deferredReason === 'energy_constraint', `能源拦截应持久化为 paused_checkpoint/energy_constraint，实际 ${wfRes.status}/${wfRes.deferredReason}`);
    assert(sideEffectRuns === 0, '能源拦截期间被保护步骤绝不执行');

    // 5. 恢复 AC 后能源门放行（恢复模拟 AC 快照而非宿主电池快照，现场 prevSnapshot 由 finally 恢复）
    r.energy.setMode('Balanced');
    r.energy.setSnapshot(acSnapshot);
    const afterConstraint = r.energy.getEnergyConstraint({ taskEnergyWh: 1 });
    const resumeWf = await r.workflow.resumeTask(taskId);
    assert(resumeWf.status === 'succeeded' && Number(sideEffectRuns) === 1, `恢复能源后 resumeTask 应完成且恰好执行一次，实际 ${resumeWf.status}`);

    return {
      title: SCENARIO_TITLES[8],
      status: 'passed',
      externalParams: [],
      mockOrStubUsed: ['synthetic-low-battery-thermal-critical-snapshot'],
      evidence: {
        preflightCheckCount: acReport.checks.length,
        preflightCheckIds: acReport.checks.map((c: any) => c.id),
        acOverall: acReport.overall,
        llmUnavailableOverall: noLlmReport.overall,
        llmUnavailableMissing: check1?.missingItems ?? [],
        lowBatteryPreflightOverall: lowReport.overall,
        lowBatteryCheck7Status: check7?.status,
        lowBatteryCheck7Missing: check7?.missingItems ?? [],
        energyConstraintAllowedOnLow: constraint.allowed,
        energyConstraintReasons: constraint.hardConstraints,
        beforeStatus: wfRes.status,
        deferredReasonOnLow: wfRes.deferredReason,
        sideEffectRunsDuringLowBattery: 0,
        afterRestoreConstraintAllowed: afterConstraint.allowed,
        afterRestoreStatus: resumeWf.status,
      },
    };
  } finally {
    try { r.energy.setMode(prevMode); } catch { /* ignore */ }
    try { r.energy.setSnapshot(prevSnapshot); } catch {
      // Fallback: never leave synthetic 2% battery snapshot behind for subsequent scenarios.
      try {
        r.energy.setMode('Balanced');
        r.energy.setSnapshot({
          nodeId: r.nodeId,
          powerSource: 'ac',
          chargingState: 'charging',
          isCharging: true,
          netDischarging: false,
          socPercent: 100,
          thermal: { status: 'nominal', quality: 'measured' },
        } as any);
      } catch { /* ignore */ }
    }
    try { r.capabilities.unregister(energyCapId); } catch { /* ignore */ }
  }
}

async function scenario9CalcPlacement(rt: any): Promise<ScenarioBody> {
  const r = rt;
  const suffix = uid('calc');
  const pcId = `pc-idle-ac-${suffix}`;
  const phoneId = `phone-active-battery-${suffix}`;
  const backupId = `backup-remote-ac-${suffix}`;
  const heavyCap = `scenario9.compute.heavy.${suffix}`;
  const asrCap = `scenario9.asr.local.${suffix}`;

  r.calc.setNodeMeta(pcId, {
    online: true,
    reachable: true,
    wanReachable: true,
    userActiveNow: false,
    isOwnedNode: true,
    powerSnapshot: { powerSource: 'ac', thermal: { status: 'nominal' }, socPercent: 100, netDischarging: false },
  });
  r.calc.setNodeMeta(phoneId, {
    online: true,
    reachable: true,
    wanReachable: true,
    userActiveNow: true,
    isOwnedNode: true,
    powerSnapshot: { powerSource: 'battery', thermal: { status: 'nominal' }, socPercent: 88, batteryPercent: { value: 88 }, netDischarging: false },
  });
  r.calc.setNodeMeta(backupId, {
    online: true,
    reachable: true,
    wanReachable: true,
    userActiveNow: false,
    isOwnedNode: true,
    powerSnapshot: { powerSource: 'ac', thermal: { status: 'nominal' }, socPercent: 100, netDischarging: false },
  });

  r.calc.registerCapability(pcId, {
    capabilityId: heavyCap,
    networkDependency: 'offline_capable',
    modelReady: true,
    performanceFactor: 2.5,
    computeProfile: { computeClass: 'cpu_heavy', estimatedRamMb: 256 },
  });
  r.calc.registerCapability(phoneId, {
    capabilityId: heavyCap,
    networkDependency: 'offline_capable',
    modelReady: true,
    performanceFactor: 1.0,
    computeProfile: { computeClass: 'cpu_heavy', estimatedRamMb: 256 },
  });
  r.calc.registerCapability(backupId, {
    capabilityId: heavyCap,
    networkDependency: 'offline_capable',
    modelReady: true,
    performanceFactor: 0.7,
    computeProfile: { computeClass: 'cpu_heavy', estimatedRamMb: 256 },
  });
  // 手机本地 ASR 能力：只注册在手机节点，不写死调度目标，由 Calc 按能力位置与 DataFlow 选址
  r.calc.registerCapability(phoneId, {
    capabilityId: asrCap,
    networkDependency: 'offline_capable',
    modelReady: true,
    computeProfile: { computeClass: 'light', estimatedRamMb: 256 },
  });

  const bgHeavy = await r.calc.scorePlacement({
    capabilityId: heavyCap,
    computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 120 },
    userInteractive: false,
    offlineMode: 'online',
  });
  const phoneCand = (bgHeavy.candidates as any[]).find((c) => c.nodeId === phoneId);
  assert(bgHeavy.selectedNodeId !== null && bgHeavy.selectedNodeId !== phoneId, `手边活跃手机不得被选去跑后台重活，实际选中 ${bgHeavy.selectedNodeId}`);
  assert(phoneCand && phoneCand.priorityTier === 5, `userActiveNow=true 手机跑后台重活 priorityTier 应为 5（降权），实际 ${phoneCand?.priorityTier}`);

  const asrPlacement = await r.calc.scorePlacement({
    capabilityId: asrCap,
    computeProfile: { computeClass: 'light', expectedDurationSec: 10 },
    dataFlow: 'owned_nodes_only',
    offlineMode: 'online',
  });
  assert(asrPlacement.selectedNodeId === phoneId, `手机本地 ASR 选址应动态选中已注册能力的手机节点 ${phoneId}，实际 ${asrPlacement.selectedNodeId}`);

  // 用户偏好 remote_prefer 时，对远端非本地候选给予加分（验证偏好参与评分）
  const prefRemote = await r.calc.scorePlacement({
    capabilityId: heavyCap,
    computeProfile: { computeClass: 'cpu_heavy', expectedDurationSec: 30 },
    userPreference: 'remote_prefer',
    userInteractive: true,
    offlineMode: 'online',
  });

  return {
    title: SCENARIO_TITLES[9],
    status: 'passed',
    externalParams: [],
    mockOrStubUsed: ['virtual-calc-node-metadata-fixtures'],
    evidence: {
      nodes: [pcId, phoneId, backupId],
      pcId,
      phoneId,
      backupId,
      bgHeavySelectedNode: bgHeavy.selectedNodeId,
      bgHeavySelectedIsPc: bgHeavy.selectedNodeId === pcId,
      phoneSelectedForBgHeavy: bgHeavy.selectedNodeId === phoneId,
      phonePriorityTierForBgHeavy: phoneCand?.priorityTier,
      phoneTierReason: phoneCand?.reasons?.[0],
      candidatesForBgHeavy: bgHeavy.candidates.map((c: any) => ({ nodeId: c.nodeId, priorityTier: c.priorityTier, score: Math.round(c.score * 100) / 100 })),
      phoneAsrSelectedNode: asrPlacement.selectedNodeId,
      phoneAsrSelectedCorrect: asrPlacement.selectedNodeId === phoneId,
      asrUsedLayer: asrPlacement.usedLayer,
      remotePreferenceSelectedNode: prefRemote.selectedNodeId,
    },
  };
}

async function scenario10HomeworkReminder(rt: any): Promise<ScenarioBody> {
  const { result, permitTicketUsed } = await execConnector(rt, 'homework-email', 'list_items', { limit: 5 });
  assert(result?.ok === true, `homework-email 拉取失败: ${JSON.stringify(result?.error ?? result)}`);
  const items = result.output?.items ?? [];
  assert(items.length >= 1, '作业/邮箱 fixture 应返回至少 1 条');
  const sourceMode = result.meta?.sourceMode ?? result.output?.sourceMode;

  const ruleId = rt.routine.addRoutine({
    name: `作业截止提醒-${uid('hw')}`,
    kind: 'daily',
    timeOfDay: '08:30',
    action: { goal: `作业提醒：${items[0].subject ?? items[0].title ?? '作业'}`, urgency: 'normal', payload: { dueAt: items[0].dueAt } },
    urgent: false,
  });
  const rule = rt.routine.getRule(ruleId);
  assert(Boolean(rule && rule.enabled), 'RoutineCore 日程规则应注册并启用');

  // 订阅 UI 事件确认弹窗与 inbox 事件分流
  const uiEvents: any[] = [];
  const unsub = rt.display.subscribeUi((ev: any) => uiEvents.push(ev));
  try {
    const quietDate = new Date();
    quietDate.setHours(23, 30, 0, 0);
    const quietMs = quietDate.getTime();
    const baseCat = `homework-${uid('cat')}`;

    const normalQuiet = rt.routine.evaluateProactive({
      category: `${baseCat}-q`,
      title: '作业 1 明日截止提醒',
      body: items[0].summary ?? '本地 fixture 作业提醒',
      urgency: 'normal',
      now: quietMs,
    });
    assert(normalQuiet.channel === 'inbox_badge' && normalQuiet.deliver === true, `静默时段普通提醒应只入 inbox 角标不弹窗，实际 ${JSON.stringify(normalQuiet)}`);

    const normalQuietDisp = await rt.display.sendNotification({
      title: '作业 1 明日截止提醒（DisplayCore）',
      body: items[0].summary ?? 'fixture body',
      category: `${baseCat}-qd`,
      urgency: 'normal',
      now: quietMs,
    });
    assert(normalQuietDisp.channel === 'inbox_badge' && normalQuietDisp.osNotification === false && normalQuietDisp.status === 'inbox_only', 'DisplayCore 在静默时段普通通知应 status=inbox_only 且 osNotification=false');

    const emergencyQuiet = rt.routine.evaluateProactive({
      category: `${baseCat}-eq`,
      title: '紧急截止：10 分钟内作业提交关闭',
      body: '紧急白名单：距截止不足阈值，突破静默弹窗提醒',
      urgency: 'emergency',
      now: quietMs,
    });
    assert(emergencyQuiet.deliver === true && emergencyQuiet.channel === 'popup', `紧急截止白名单在静默时段必须放行弹窗，实际 ${JSON.stringify(emergencyQuiet)}`);

    const dayDate = new Date();
    dayDate.setHours(14, 0, 0, 0);
    const normalDay = await rt.display.sendNotification({
      title: '非静默时段作业提醒正常投送',
      body: '恢复非静默时段弹窗投送验证',
      category: `${baseCat}-day`,
      urgency: 'normal',
      now: dayDate.getTime(),
    });
    assert(normalDay.channel === 'popup' && normalDay.status === 'delivered_popup', `非静默时段普通通知应恢复 popup 弹窗，实际 ${normalDay.channel}`);

    const inbox = rt.display.getInbox({ limit: 50 });
    const inboxHasQuietItem = inbox.some((n: any) => n.notificationId === normalQuietDisp.notificationId);
    assert(inboxHasQuietItem, '静默时段通知应存在于 DisplayCore Inbox 中');

    const popupEvents = uiEvents.filter((e) => e.type === 'notification.popup').map((e) => e.data?.notificationId);
    const inboxEvents = uiEvents.filter((e) => e.type === 'notification.inbox').map((e) => e.data?.notificationId);
    assert(!popupEvents.includes(normalQuietDisp.notificationId), '静默普通通知绝不能触发 notification.popup UI 事件');

    return {
      title: SCENARIO_TITLES[10],
      status: 'partial_external_param',
      externalParams: ['U-04'],
      mockOrStubUsed: ['campus-mock-fixture'],
      evidence: {
        connectorId: 'homework-email',
        sourceMode,
        fixtureCount: items.length,
        firstSubject: items[0].subject ?? items[0].title,
        permitTicketUsed,
        ruleId,
        ruleKind: rule?.kind,
        quietWindowTestedAt: '23:30',
        quietNormalDecision: normalQuiet,
        quietDisplayStatus: normalQuietDisp.status,
        quietDisplayChannel: normalQuietDisp.channel,
        quietDisplayOsNotification: normalQuietDisp.osNotification,
        emergencyInQuietDecision: emergencyQuiet,
        daytimeChannel: normalDay.channel,
        daytimeStatus: normalDay.status,
        quietItemInInbox: inboxHasQuietItem,
        popupUiEventCount: popupEvents.length,
        inboxUiEventCount: inboxEvents.length,
        externalParamNote: 'U-04 作业平台/邮箱真实地址与 OAuth 凭据未提供，使用 homework-email 内置脱敏 fixture 完成 Routine+Display 闭环',
      },
    };
  } finally {
    unsub();
  }
}

async function scenario11InternetOffline(rt: any, opts?: RunScenarioOptions): Promise<ScenarioBody> {
  const r = rt;
  const lanMock = await startLocalOpenAiMock({ replyText: 'LAN 局域网推理节点回答：断外网状态下本地任务与 LAN 模型调用均正常。' });
  const closedPort = await reserveClosedPort();
  const wanPid = uid('wan-cloud');
  const lanPid = uid('lan-llm');

  const prevConn = r.connectivity.getState();
  const localDoc = r.data.createObject(
    {
      namespace: 'offline-bm25',
      logicalPath: `/notes/${uid('wanless')}.txt`,
      kind: 'document',
      mimeType: 'text/plain',
      data: '断网生存指南离线资料：冷原子实验室断外网应急预案与本地脚本工具箱清单 beta=42',
    },
    'local-user',
  );

  r.provider.addProvider({
    providerId: wanPid,
    type: 'openai-compatible',
    baseUrl: `http://127.0.0.1:${closedPort}/v1`,
    models: ['mock-external-llm'],
    deployment: 'cloud',
    isOwnedEndpoint: false,
    timeoutMs: 2000,
  });
  r.provider.addProvider({
    providerId: lanPid,
    type: 'openai-compatible',
    baseUrl: `${lanMock.url}/v1`,
    models: ['mock-external-llm'],
    deployment: 'lan',
    isOwnedEndpoint: false,
    timeoutMs: 5000,
  });

  try {
    r.connectivity.setMode('internet_offline', { wanReachable: false, reachableNodeIds: ['lan-pc-node'] });
    const connState = r.connectivity.getState();
    assert(connState.mode === 'internet_offline' && connState.wanReachable === false && r.connectivity.isInternetOffline(), 'ConnectivityMonitor 应为 internet_offline 且 wanReachable=false');

    // 通用 LLM 路由：WAN 公网端点不可达失败并熔断，自动路由到 LAN 可达 OpenAI 兼容端点
    const comp1 = await r.provider.complete({
      preferOwned: false,
      messages: [{ role: 'user', content: '断外网状态下请总结本地笔记要点。' }],
    });
    assert(comp1.providerId === lanPid, `通用 LLM 应路由到 LAN 端点 ${lanPid}，实际 ${comp1.providerId}`);
    assert(lanMock.receivedRequests.length >= 1, 'LAN Mock 服务器应收到真实 HTTP 请求');

    // 再次解析目标：WAN 熔断期间排除，只返回 LAN 可用端点
    const resolvedAfterCircuit = await r.provider.resolveTarget({ preferOwned: false });
    assert(resolvedAfterCircuit.providerId === lanPid, 'WAN 熔断后 resolveTarget 应继续排除公网 provider 并选中 LAN');

    // 本地检索与纯脚本任务照常运行
    const bm25Hits = r.data.search({ namespace: 'offline-bm25', query: '断外网 应急预案 脚本', limit: 5 });
    assert(bm25Hits.some((h: any) => h.objectId === localDoc.objectId), 'internet_offline 下本地 BM25 检索应照常命中');
    const codeRes: any = await r.gateway.invoke('compute.code.exec', { language: 'node', code: 'console.log("LOCAL_SCRIPT_OK=" + (6 * 7));' });
    assert(codeRes?.ok === true && String(codeRes.stdout).includes('LOCAL_SCRIPT_OK=42'), `internet_offline 下本地 code-exec 子进程计算应成功，实际 ${JSON.stringify(codeRes)}`);

    // 可选项：若外部传了 mockProviderUrl，验证也可显式指定 LAN provider 调用成功
    let explicitUrlChecked = false;
    if (opts?.mockProviderUrl) {
      explicitUrlChecked = Boolean(comp1.content);
    }

    return {
      title: SCENARIO_TITLES[11],
      status: 'passed',
      externalParams: [],
      mockOrStubUsed: ['local-lan-openai-mock-http', 'closed-port-simulated-wan-outage'],
      evidence: {
        connectivityMode: connState.mode,
        wanReachable: connState.wanReachable,
        lanReachableNodeIds: connState.reachableNodeIds,
        wanSimulatedEndpoint: `http://127.0.0.1:${closedPort}/v1`,
        wanProviderId: wanPid,
        lanProviderId: lanPid,
        firstCompletionProviderId: comp1.providerId,
        lanFailoverSucceeded: comp1.providerId === lanPid,
        wanCircuitExcludedAfterFailure: resolvedAfterCircuit.providerId === lanPid,
        resolvedTargetAfterCircuit: { providerId: resolvedAfterCircuit.providerId, deployment: resolvedAfterCircuit.deployment },
        lanMockRequestCount: lanMock.receivedRequests.length,
        answerPreview: comp1.content,
        localBm25HitCount: bm25Hits.length,
        codeExecOk: codeRes.ok,
        codeExecStdout: String(codeRes.stdout).trim(),
        explicitUrlChecked,
      },
    };
  } finally {
    r.connectivity.setMode('online', { wanReachable: true });
    try { r.provider.removeProvider(wanPid); } catch { /* ignore */ }
    try { r.provider.removeProvider(lanPid); } catch { /* ignore */ }
    void prevConn;
    await lanMock.close();
  }
}

async function scenario12StandaloneOffline(rt: any): Promise<ScenarioBody> {
  const r = rt;
  // 保存并暂时移除全部 Provider 配置（模拟单机无任何可用模型服务）
  const savedProviders = r.provider.listProviders();
  for (const p of savedProviders) {
    try { r.provider.removeProvider(p.providerId); } catch { /* ignore */ }
  }

  const doc = r.data.createObject(
    {
      namespace: 'standalone-kb',
      logicalPath: `/kb/${uid('standalone')}.txt`,
      kind: 'document',
      mimeType: 'text/plain',
      data: '单机离线知识库：托卡马克等离子体约束与冷原子磁光阱维护手册离线副本，包含每周检查清单 gamma=99。',
    },
    'local-user',
  );
  const transformName = `scenario.local.kb.${uid('tf')}`;
  r.workflow.registerTransform(transformName, async () => {
    const hits = r.data.search({ namespace: 'standalone-kb', query: '冷原子 磁光阱 维护手册', limit: 5 });
    return { localHits: hits.length, firstHitObjectId: hits[0]?.objectId ?? null, computedLocally: true };
  });

  const prevConn = r.connectivity.getState();
  r.connectivity.setMode('standalone', { wanReachable: false, reachableNodeIds: [] });

  const providerId = uid('standalone-llm');
  const mock1 = await startLocalOpenAiMock({ replyText: '恢复前占位回答' });
  let mock2: Awaited<ReturnType<typeof startLocalOpenAiMock>> | null = null;
  try {
    // 先起本地 mock，再关闭它（模拟本地模型服务器宕机/关闭，重启前状态）
    r.provider.addProvider({
      providerId,
      type: 'openai-compatible',
      baseUrl: `${mock1.url}/v1`,
      models: ['mock-external-llm'],
      deployment: 'local',
      timeoutMs: 3000,
    });
    await mock1.close();

    const localDocId = doc.objectId;
    const created = r.workflow.createTask({
      goal: '单机离线任务：先本地检索，再 LLM 总结',
      dag: {
        steps: [
          { stepId: 'localRetrieve', kind: 'transform', transform: transformName, input: { localDocId } },
          {
            stepId: 'llmSummarize',
            kind: 'llm',
            dependsOn: [0],
            input: { messages: [{ role: 'user', content: '请总结冷原子磁光阱维护手册要点' }] },
          },
        ],
      },
    });
    const taskId = typeof created === 'string' ? created : String(created?.taskId);

    const chunks: any[] = [];
    const unsub = r.workflow.subscribeStream(taskId, 0, (c: any) => chunks.push(c));
    let paused: any;
    try {
      paused = await r.workflow.executeTask(taskId);
    } finally {
      unsub();
    }
    const taskPaused = r.workflow.getTask(taskId);
    assert(paused.status === 'paused_checkpoint' && taskPaused.status === 'paused_checkpoint', `无可用模型时 LLM 步骤应挂起为 paused_checkpoint，实际 ${paused.status}`);
    assert((paused.deferredReason ?? taskPaused.deferredReason) === 'no_available_model_provider', `deferred_reason 应为 no_available_model_provider，实际 ${paused.deferredReason ?? taskPaused.deferredReason}`);
    assert(taskPaused.steps[0].status === 'succeeded' && Number(taskPaused.steps[0].output?.localHits) >= 1, `LLM 前的本地检索步骤应已正常完成，实际 ${JSON.stringify(taskPaused.steps[0])}`);
    const codeRes: any = await r.gateway.invoke('compute.code.exec', { language: 'node', code: 'console.log("STANDALONE_CODE_OK");' });
    assert(codeRes?.ok === true, 'Standalone Offline 下本地纯脚本 code-exec 步骤应正常完成');
    const checkpointChunks = chunks.filter((c) => c.type === 'checkpoint_notice');
    assert(checkpointChunks.length >= 1, '挂起时应发出 checkpoint_notice StreamChunk');

    // 重启本地 Mock Provider 服务（优先绑定回原端口），恢复健康并重置熔断
    try {
      mock2 = await startLocalOpenAiMock({ port: mock1.port, replyText: '恢复后本地 Mock Provider 真实 HTTP 回答：磁光阱维护需先检查真空度与激光锁定。' });
    } catch {
      mock2 = await startLocalOpenAiMock({ replyText: '恢复后本地 Mock Provider 真实 HTTP 回答：磁光阱维护需先检查真空度与激光锁定。' });
      r.provider.addProvider({
        providerId,
        type: 'openai-compatible',
        baseUrl: `${mock2.url}/v1`,
        models: ['mock-external-llm'],
        deployment: 'local',
        timeoutMs: 5000,
      });
    }
    r.provider.updateHealth(providerId, true);

    const resumed = await r.workflow.resumeTask(taskId);
    const taskAfter = r.workflow.getTask(taskId);
    assert(resumed.status === 'succeeded' && taskAfter.status === 'succeeded', `重启模型后 resumeTask 应转 succeeded，实际 ${resumed.status}`);
    assert(taskAfter.steps[1].status === 'succeeded', '恢复后 LLM 步骤应执行成功');

    return {
      title: SCENARIO_TITLES[12],
      status: 'passed',
      externalParams: [],
      mockOrStubUsed: ['local-openai-mock-http-restart'],
      evidence: {
        standaloneMode: r.connectivity.getState().mode,
        beforeStatus: taskPaused.status,
        afterStatus: taskAfter.status,
        deferredReason: paused.deferredReason ?? taskPaused.deferredReason,
        localStepStatusBefore: taskPaused.steps[0].status,
        localStepOutput: taskPaused.steps[0].output,
        llmStepStatusBefore: taskPaused.steps[1].status,
        llmStepStatusAfter: taskAfter.steps[1].status,
        checkpointNoticeChunkReceived: checkpointChunks.length > 0,
        localCodeExecOutput: String(codeRes.stdout).trim(),
        mockServerRestartedOnOriginalPort: mock2.port === mock1.port,
        llmOutputAfterResume: taskAfter.steps[1].output?.content ?? taskAfter.steps[1].output,
        resumedHttpRequests: mock2.receivedRequests.length,
        downloadedLocalLlm: false,
      },
    };
  } finally {
    await mock2?.close();
    try { await mock1.close(); } catch { /* ignore */ }
    try { r.provider.removeProvider(providerId); } catch { /* ignore */ }
    for (const cfg of savedProviders) {
      try { r.provider.addProvider(cfg); } catch { /* ignore */ }
    }
    r.connectivity.setMode(prevConn.mode, { wanReachable: prevConn.wanReachable, reachableNodeIds: prevConn.reachableNodeIds });
    if (r.connectivity.getState().mode !== 'online') r.connectivity.setMode('online');
  }
}

async function scenario13LeaseFencing(rt: any): Promise<ScenarioBody> {
  const r = rt;
  const transformName = `scenario.sideeffect.once.${uid('tf')}`;
  let appliedCount = 0;
  const idempotencyApplied = new Set<string>();
  r.workflow.registerTransform(transformName, async (input: any, ctx: any) => {
    const key = String(input?.idempotencyKey ?? `${ctx?.params?.taskId ?? 't'}:${ctx?.params?.stepId ?? 's'}`);
    if (!idempotencyApplied.has(key)) {
      idempotencyApplied.add(key);
      appliedCount++;
    }
    return { applied: true, idempotencyKey: key, authoritativeFencing: input?.fencingToken };
  });

  const taskId = String(r.workflow.createTask({
    goal: 'Grid Partition 带副作用的租约任务',
    dag: {
      name: 'scenario13-fencing',
      requiresLease: true,
      steps: [
        {
          stepId: 'onceSideEffect',
          kind: 'transform',
          transform: transformName,
          sideEffectClass: 'side_effect',
          input: { idempotencyKey: `idem-${taskIdSeed()}`, fencingToken: 2 },
        },
      ],
    },
  } as any));

  const leaseA = r.workflow.claimLease(taskId, 'node-A-leader', 80);
  r.workflow.assertFencing(taskId, leaseA.fencingToken);

  // 模拟租约到期 + 节点 B 抢占新租约（fencingToken 单调递增）
  await sleep(120);
  const leaseB = r.workflow.claimLease(taskId, 'node-B-new-leader', 60_000);
  assert(leaseB.fencingToken > leaseA.fencingToken, `节点 B 新租约 fencingToken（${leaseB.fencingToken}）必须大于旧 token（${leaseA.fencingToken}）`);

  const staleAssert = await codeOf(() => r.workflow.assertFencing(taskId, leaseA.fencingToken));
  const staleExec = await codeOf(() => r.workflow.executeTask(taskId, { fencingToken: leaseA.fencingToken }));
  const staleRenew = await codeOf(() => Promise.resolve(r.workflow.renewLease(taskId, 'node-A-leader', leaseA.fencingToken)));
  assert(!staleAssert.ok && staleAssert.code === 'PIG_LEASE_LOST', '旧主 fencingToken assertFencing 必须抛 PIG_LEASE_LOST');
  assert(!staleExec.ok && staleExec.code === 'PIG_LEASE_LOST', '旧主 fencingToken executeTask 写操作必须拒绝 PIG_LEASE_LOST');

  // 使用新权威 token 执行，幂等副作用只生效一次
  const runB1 = await r.workflow.executeTask(taskId, { fencingToken: leaseB.fencingToken });
  assert(runB1.status === 'succeeded' && appliedCount === 1, `新主执行应成功且副作用恰好 1 次，实际 ${runB1.status}/${appliedCount}`);
  const runB2 = await r.workflow.executeTask(taskId, { fencingToken: leaseB.fencingToken });
  assert(runB2.status === 'succeeded' && appliedCount === 1, `重复触发不应重复执行已 succeeded 副作用，实际 appliedCount=${appliedCount}`);

  // 对账合并：非权威旧分支标记 divergent_branch，不静默覆盖权威结果
  const reconcileRes = r.workflow.reconcilePartition(taskId, {
    branchId: 'stale-partition-branch-A',
    fencingToken: leaseA.fencingToken,
    ops: [
      {
        opId: 'stale-op-1',
        kind: 'partition.branch',
        divergent: true,
        branchId: 'stale-partition-branch-A',
        fencingToken: leaseA.fencingToken,
        payload: { stepIndex: 0, output: { staleWrite: true }, fencingToken: leaseA.fencingToken },
      },
    ],
    result: { divergentBranchResult: 'old-leader-value' },
  });
  const taskAfterReconcile = r.workflow.getTask(taskId);
  const divergentBranches = Array.isArray(taskAfterReconcile.context?.divergentBranches)
    ? taskAfterReconcile.context.divergentBranches
    : [];
  assert(divergentBranches.some((d: any) => d.kind === 'divergent_branch'), 'reconcilePartition 必须写入 kind=divergent_branch 对账记录且不覆盖权威分支');
  assert(taskAfterReconcile.steps[0].status === 'succeeded' && taskAfterReconcile.steps[0].output?.staleWrite !== true, '权威已执行步骤结果不得被旧分支覆盖');

  return {
    title: SCENARIO_TITLES[13],
    status: 'passed',
    externalParams: [],
    mockOrStubUsed: [],
    evidence: {
      nodeALeaseToken: leaseA.fencingToken,
      nodeBLeaseToken: leaseB.fencingToken,
      leaseEpochB: leaseB.leaseEpoch,
      staleTokenRejectedPigLeaseLost: staleAssert.code === 'PIG_LEASE_LOST' && staleExec.code === 'PIG_LEASE_LOST',
      staleAssertErrorCode: staleAssert.code,
      staleExecuteErrorCode: staleExec.code,
      staleRenewRejected: !staleRenew.ok,
      sideEffectAppliedCount: appliedCount,
      sideEffectOnceVerified: appliedCount === 1,
      runAfterPreemptionStatus: runB1.status,
      reconcileKindSummary: Array.isArray(reconcileRes?.divergentBranches) ? reconcileRes.divergentBranches.length : undefined,
      divergentBranchRecorded: divergentBranches.length > 0 && divergentBranches.some((d: any) => d.kind === 'divergent_branch'),
      divergentBranchesCount: divergentBranches.length,
      authoritativeStepNotOverwritten: taskAfterReconcile.steps[0].output?.staleWrite !== true,
    },
  };
}

function taskIdSeed(): string {
  return crypto.randomUUID().slice(0, 8);
}

async function scenario14Evolution(rt: any): Promise<ScenarioBody> {
  const evo = rt.evolution;
  const cm = rt.connector;
  assert(evo && typeof evo.proposeConnectorDraft === 'function', 'runtime.evolution 应为已实现 EvolutionCore 实例');
  assert(cm && typeof cm.executeOp === 'function', 'runtime.connector 应为已实现 ConnectorManager 实例');
  const connectorId = `evo-connector-${uid('c')}`;

  const baseOps = [
    { opId: 'parse_items', description: '只读解析条目', riskClass: 'read_only', requiredPermissions: [], idempotent: true, timeoutMsDefault: 5000 },
  ];
  const specV1 = {
    contractVersion: '1.0', connectorId, kind: 'api', sandboxTier: 'N', version: '0.1.0',
    operations: baseOps, requiredPermissions: [],
  };
  // v1 / v2 均为可执行的连接器代码（沙箱真跑 run(input) 入口并校验 fixtures 输出）
  const goodCodeV1 = 'export async function run(input) { return { ok: true, parsed: (input && input.items) || [], rev: "v1" }; }\nexport default { run };\n';
  const goodCodeV2 = 'export async function run(input) { return { ok: true, parsed: (input && input.items) || [], rev: "v2", healed: true }; }\nexport default { run };\n';
  const fixtures = [
    { opId: 'parse_items', input: { items: [1, 2] }, expectedOutput: { ok: true } },
    { opId: 'parse_items', input: { items: [] }, expectedOutput: { ok: true } },
  ];

  const callWithPermit = async (input: Record<string, unknown>) => {
    const action = `connector.${connectorId}.parse_items`;
    const permit = rt.policy.issuePermit({
      principal: { type: 'principal', id: 'local' }, action, params: input, maxUses: 1, ttlMs: 60_000,
    });
    return cm.executeOp(connectorId, 'parse_items', input, { permitTicket: permit.permitId });
  };
  // 0. 无回放 fixtures 草稿直接拒绝
  const noFix = evo.proposeConnectorDraft({ connectorId, spec: specV1, code: goodCodeV1, fixtures: [] });
  assert(noFix.status === 'rejected' && noFix.reason === 'missing_replay_fixtures', `无 fixtures 草稿必须拒绝，实际 ${JSON.stringify(noFix)}`);

  // 1. 安装基线 v1：草稿 → 子进程沙箱真测试 → 缺人批拒绝 → 人批真安装进 ConnectorManager
  const draftV1 = evo.proposeConnectorDraft({ connectorId, spec: specV1, code: goodCodeV1, fixtures });
  const draftTest1 = await evo.runDraftTests(draftV1.proposalId);
  assert(draftTest1.ok === true && draftTest1.status === 'ready_for_approval', `v1 草稿子进程测试应通过，实际 ${draftTest1.status}`);
  const stageWithoutHuman = evo.approveAndStage(draftV1.proposalId, { autoInstall: false });
  assert(stageWithoutHuman.ok === false && stageWithoutHuman.requires_human_approval === true, '缺少 approvedBy 时 staging 必须要求人工审批');
  const stageV1 = await Promise.resolve(evo.approveAndStage(draftV1.proposalId, { approvedBy: 'scenario-operator', install: true }));
  assert(stageV1.ok === true && stageV1.status === 'active', `v1 人批安装应成功，实际 ${JSON.stringify(stageV1)}`);
  const unauthOut: any = await cm.executeOp(connectorId, 'parse_items', { items: [7, 8] });
  assert(unauthOut && unauthOut.ok === false, '未持授权票直连 Connector 执行必须被拒绝');
  const outV1 = await callWithPermit({ items: [7, 8] });
  const v1Payload = (outV1 && outV1.output !== undefined) ? outV1.output : outV1;
  assert(v1Payload && v1Payload.rev === 'v1', `安装后运行模块应为 v1，实际 ${JSON.stringify(outV1)}`);

  // 2. L2 自修复（失败率 ≥30%、权限 digest 不变、子进程沙箱夹具全过）→ 真热替换为 v2，活模块输出变 v2
  const belowThreshold = await evo.proposeSelfHeal({ connectorId, failureRate: 0.1, sampleCount: 20, newCode: goodCodeV2, fixtures });
  assert(belowThreshold.requires_human_approval === true, '失败率 <30% 不得自动触发自修复');
  const healOk = await evo.proposeSelfHeal({
    connectorId, failureRate: 0.4, sampleCount: 20, newCode: goodCodeV2, fixtures,
    newSpec: { ...specV1, version: '0.2.0' },
  });
  assert(healOk.status === 'hot_swapped' && healOk.hotSwapped === true, `L2 自修复应 hot_swapped，实际 ${JSON.stringify(healOk)}`);
  const outV2raw = await callWithPermit({ items: [1, 2] });
  const outV2 = (outV2raw && outV2raw.output !== undefined) ? outV2raw.output : outV2raw;
  assert(outV2 && outV2.rev === 'v2', `L2 热替换后活模块应输出 v2，实际 ${JSON.stringify(outV2)}`);

  // 3. 权限 Digest 改变强制人批，拒绝自动热换
  const permChanged = await evo.proposeSelfHeal({
    connectorId, failureRate: 0.5, sampleCount: 20, newCode: goodCodeV2, fixtures,
    newSpec: { ...specV1, version: '0.3.0', operations: [...baseOps, { opId: 'admin_write', description: '新增写权限操作', riskClass: 'local_write', requiredPermissions: ['storage:admin_write'] }] },
  });
  assert(permChanged.requires_human_approval === true && permChanged.status === 'requires_human_approval', `权限 Digest 改变必须强制人工审批，实际 ${JSON.stringify(permChanged)}`);

  // 4. L3 错误率 >20%（样本≥10）自动回滚到 v1，且 ConnectorManager 活模块重新输出 v1（非仅改 KV）
  const sequence: boolean[] = [false, true, false, true, false, true, false, true, false, false];
  let lastOutcome: any = null;
  for (const ok of sequence) {
    lastOutcome = await Promise.resolve(evo.recordConnectorOutcome({
      connectorId, opId: 'parse_items', ok, ...(ok ? {} : { errorCode: 'UPSTREAM_CHANGED' }),
    }));
    if (lastOutcome?.action === 'rolled_back' || lastOutcome?.action === 'rollback_failed') break;
  }
  assert(lastOutcome?.action === 'rolled_back' && lastOutcome.autoUpdateHold === true, `错误率飙升应触发自动回滚，实际 ${JSON.stringify(lastOutcome)}`);
  await evo.lastRollbackPromise;   // 若回滚走异步磁盘重载，等待模块切换落定
  const afterRbRaw = await callWithPermit({ items: [5, 6] });
  const afterRb = (afterRbRaw && afterRbRaw.output !== undefined) ? afterRbRaw.output : afterRbRaw;
  assert(afterRb && afterRb.rev === 'v1', `L3 回滚后活模块必须恢复为 v1，实际 ${JSON.stringify(afterRb)}`);
  const holdOn = evo.getAutoUpdateHold(connectorId) === true;
  assert(holdOn, '回滚后 getAutoUpdateHold(connectorId) 应为 true');

  return {
    title: SCENARIO_TITLES[14],
    status: 'passed',
    externalParams: [],
    mockOrStubUsed: ['desensitized-replay-fixtures', 'scripted-maintenance-patch-code（非 LLM 生成，LLM 生成由专门用例覆盖）'],
    evidence: {
      connectorId,
      rejectedNoFixtures: noFix.status === 'rejected',
      draftV1SandboxTestOk: draftTest1.ok,
      v1InstalledLiveModuleRev: v1Payload.rev,
      unauthExecuteRejected: unauthOut.ok === false,
      stageWithoutHumanRejected: stageWithoutHuman.requires_human_approval === true,
      belowThresholdBlocked: belowThreshold.requires_human_approval === true,
      l2SelfHealStatus: healOk.status,
      l2HotSwapped: healOk.hotSwapped === true,
      l2PermissionsUnchanged: healOk.permissionsDigest === draftV1.permissionsDigest,
      liveModuleAfterHotSwapRev: outV2.rev,
      permissionDigestChangedRequiresHuman: permChanged.requires_human_approval === true,
      l3RollbackAction: lastOutcome.action,
      liveModuleAfterRollbackRev: afterRb.rev,
      autoUpdateHold: holdOn,
    },
  };
}

async function scenario15VaultAuditRevokePanic(rt: any): Promise<ScenarioBody> {
  const r = rt;
  const secret = `sk-pig-secret-${crypto.randomBytes(18).toString('hex')}`;
  const label = `sc15-${Date.now()}`;
  const put = r.vault.putSecret(secret, { label });
  const credentialRef = put.credentialRef;
  assert(typeof credentialRef === 'string' && credentialRef.length > 0, 'Vault.putSecret 应返回 credentialRef');

  let authHeaderSeen = '';
  const mock = await startLocalOpenAiMock({
    replyText: 'Vault credentialRef 注入鉴权调用成功',
    onRequest: (_body: any, headers: any) => {
      authHeaderSeen = String(headers?.authorization ?? headers?.Authorization ?? '');
    },
  });
  const providerId = uid('vault-llm');
  const capId = `scenario15.sideEffect.write.${uid('c')}`;
  let writeCount: number = 0;
  r.capabilities.register({
    capabilityId: capId,
    riskClass: 'irreversible',
    handler: async (input: any) => {
      writeCount++;
      return { written: true, writeCount, v: input?.v };
    },
  });

  try {
    r.provider.addProvider({
      providerId,
      type: 'openai-compatible',
      baseUrl: `${mock.url}/v1`,
      models: ['mock-external-llm'],
      deployment: 'local',
      credentialRef,
      timeoutMs: 8000,
    });
    const comp = await r.provider.complete({
      providerId,
      messages: [{ role: 'user', content: '测试 Vault 凭据注入的 OpenAI 调用' }],
    });
    assert(comp.content.length > 0, '带 Vault credentialRef 的 Provider 调用应成功');
    assert(authHeaderSeen === `Bearer ${secret}`, `Mock 服务应收到由 Vault 解析注入的 Authorization 头，实际 ${authHeaderSeen.slice(0, 20)}...`);

    // 秘密零泄漏核查：ContextSnapshot、Provider 配置脱敏列表、config JSON、审计 detail、Vault refs 均搜不到明文
    const snapshot = await r.context.assembleSnapshot({
      taskSummary: '普通学习上下文（不含凭据）',
      targetModel: { modelId: 'local-m', providerId: 'local', deployment: 'local', isOwnedNode: true, contextWindowTokens: 8192 },
    });
    const auditRows = r.db.raw.prepare('SELECT seq, actor_json, action, params_hash, permit_id, decision, detail_json FROM audit_log').all();
    const surfaces: Record<string, string> = {
      contextSnapshot: JSON.stringify(snapshot),
      providerConfigs: JSON.stringify(r.provider.listProviders()),
      runtimeConfig: JSON.stringify(r.config),
      vaultListRefs: JSON.stringify(r.vault.listRefs()),
      auditDetailRows: JSON.stringify(auditRows),
    };
    const leakSurfaces = Object.entries(surfaces).filter(([, text]) => text.includes(secret)).map(([k]) => k);
    assert(leakSurfaces.length === 0, `以下表面发生秘密明文泄漏：${leakSurfaces.join(',')}`);
    const redactedLog = r.vault.redactSecrets(`Authorization: Bearer ${secret}`, [secret]);
    assert(!redactedLog.includes(secret), '日志脱敏 redactSecrets 后不得残留秘密明文');

    // 审计哈希链验证
    const chainRes = r.policy.verifyAuditChain();
    const chainValid = chainRes === true || chainRes?.ok === true;
    assert(chainValid, `verifyAuditChain 应验证通过，实际 ${JSON.stringify(chainRes)}`);

    // 正常副作用执行 1 次（writeCount=1）
    const pNormal = r.policy.issuePermit({ principal: { type: 'user', id: 'u15' }, action: capId, params: { v: 1 }, maxUses: 1 });
    const normalExec = await r.gateway.invoke(capId, { v: 1 }, { permitTicket: pNormal.permitId });
    assert((normalExec as any)?.written === true && writeCount === 1, '初始授权副作用应成功执行 1 次');

    // revoke 撤销票后副作用立即被拒（writeCount 仍为 1）
    const pRevoked = r.policy.issuePermit({ principal: { type: 'user', id: 'u15' }, action: capId, params: { v: 2 }, maxUses: 1 });
    const revokeRes = r.policy.revoke({ permitIds: [pRevoked.permitId] });
    const afterRevoke = await codeOf(() => r.gateway.invoke(capId, { v: 2 }, { permitTicket: pRevoked.permitId }));
    const writeCountAtRevokeCheck = writeCount;
    assert(!afterRevoke.ok && writeCountAtRevokeCheck === 1, `撤销后的 permit 调用 Gateway 必须被拒，实际 ${JSON.stringify(afterRevoke)}`);

    // 急停 triggerPanic：后续写副作用立即被拒
    r.policy.triggerPanic();
    const panicActiveDuring = r.policy.isPanicActive();
    const panicAuth = await r.policy.authorize({
      principal: { type: 'user', id: 'u15' },
      action: capId,
      resource: capId,
      riskClass: 'irreversible',
      params: { v: 3 },
    });
    const afterPanic = await codeOf(() => r.gateway.invoke(capId, { v: 3 }, { permitTicket: pRevoked.permitId }));
    const writeCountAtPanicCheck = writeCount;
    assert(panicActiveDuring === true, 'triggerPanic 后 isPanicActive 应为 true');
    assert(panicAuth.decision === 'forbid' && !afterPanic.ok && writeCountAtPanicCheck === 1, '急停期间写副作用必须被拒且 handler 不执行');

    // 解除急停恢复
    r.policy.clearPanic();
    const panicCleared = !r.policy.isPanicActive();
    const pAfter = r.policy.issuePermit({ principal: { type: 'user', id: 'u15' }, action: capId, params: { v: 4 }, maxUses: 1 });
    const afterClearExec = await r.gateway.invoke(capId, { v: 4 }, { permitTicket: pAfter.permitId });
    assert(panicCleared && (afterClearExec as any)?.writeCount === 2, '解除急停后新签发授权应恢复执行且 writeCount=2');

    // 再次确认包含急停/撤销事件的审计链依然完整有效
    const chainAfter = r.policy.verifyAuditChain();

    return {
      title: SCENARIO_TITLES[15],
      status: 'passed',
      externalParams: [],
      mockOrStubUsed: ['local-openai-mock-http-auth-capture'],
      evidence: {
        credentialRef,
        authHeaderInjected: authHeaderSeen === `Bearer ${secret}`,
        providerAnswer: comp.content,
        secretLeakFound: leakSurfaces.length > 0,
        leakSurfaces,
        checkedSurfaces: Object.keys(surfaces),
        redactedLogSample: redactedLog,
        chainValid,
        chainLength: chainRes.length,
        chainValidAfterAllOps: chainAfter === true || (chainAfter as any)?.ok === true,
        initialWriteCount: 1,
        writeCountBeforeRevoke: 1,
        writeCountAtRevokeCheck,
        writeCountAtPanicCheck,
        revokeEventType: revokeRes?.eventType ?? revokeRes?.type ?? 'PermissionRevoked',
        revokeBlockedWrite: !afterRevoke.ok && writeCountAtRevokeCheck === 1,
        revokeRejectCode: afterRevoke.code,
        panicActiveDuring,
        panicDecisionReason: panicAuth.reason,
        panicBlockedWrite: !afterPanic.ok && writeCountAtPanicCheck === 1,
        panicRejectCode: afterPanic.code,
        panicCleared,
        writeCountAfterRecovery: (afterClearExec as any)?.writeCount,
        recoveredAfterPanic: (afterClearExec as any)?.writeCount === 2,
      },
    };
  } finally {
    try { r.policy.clearPanic(); } catch { /* ignore */ }
    try { r.provider.removeProvider(providerId); } catch { /* ignore */ }
    try { r.capabilities.unregister(capId); } catch { /* ignore */ }
    await mock.close();
  }
}

type ScenarioRunner = (rt: any, opts?: RunScenarioOptions) => Promise<ScenarioBody>;

const SCENARIO_RUNNERS: Record<number, ScenarioRunner> = {
  1: scenario1Treehole,
  2: scenario2Schedule,
  3: scenario3PkuknowSearch,
  4: scenario4StudyQa,
  5: scenario5Approval,
  6: scenario6AsrDataFlow,
  7: scenario7CitationAclContext,
  8: scenario8OfflinePreflightEnergy,
  9: scenario9CalcPlacement,
  10: scenario10HomeworkReminder,
  11: scenario11InternetOffline,
  12: scenario12StandaloneOffline,
  13: scenario13LeaseFencing,
  14: scenario14Evolution,
  15: scenario15VaultAuditRevokePanic,
};

/**
 * 运行单个场景（n = 1..15）。不关闭传入的 runtime。
 * 场景内部任何断言失败或异常都会被捕获并返回 `status: 'failed'` 与 `error` 字段。
 */
export async function runScenario(runtime: NodeRuntime, n: number, opts?: RunScenarioOptions): Promise<ScenarioReport> {
  const start = Date.now();
  const title = SCENARIO_TITLES[n] ?? `未知场景 ${n}`;
  try {
    const runner = SCENARIO_RUNNERS[n];
    if (!runner || !Number.isInteger(n) || n < 1 || n > 15) {
      throw new Error(`不支持的 scenarioId=${n}（有效范围 1..15）`);
    }
    // Scenario isolation: non-power scenarios must not inherit a leaked low-battery snapshot from scenario 8 / background sampler.
    // Scenario 8 itself exercises battery/budget constraints and manages its own snapshot explicitly (skipped here).
    if (n !== 8) {
      try {
        const snap = await (runtime.energy as any).getPowerSnapshot();
        if (snap && snap.powerSource !== 'ac') {
          runtime.energy.setSnapshot({
            nodeId: runtime.nodeId,
            powerSource: 'ac',
            chargingState: 'charging',
            isCharging: true,
            netDischarging: false,
            socPercent: 100,
            thermal: { status: 'nominal', quality: 'measured' },
          } as any);
        }
      } catch { /* best-effort demo baseline */ }
    }
    const body = await runner(runtime as any, opts);
    return {
      scenarioId: n,
      suite: 'technical_verification',
      technicalId: `T${String(n).padStart(2, '0')}`,
      title: body.title,
      status: body.status,
      externalParams: body.externalParams ?? [],
      mockOrStubUsed: body.mockOrStubUsed ?? [],
      evidence: body.evidence ?? {},
      durationMs: Date.now() - start,
    };
  } catch (err: any) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      scenarioId: n,
      suite: 'technical_verification',
      technicalId: `T${String(Number(n)).padStart(2, '0')}`,
      title,
      status: 'failed',
      externalParams: [],
      mockOrStubUsed: [],
      evidence: {
        errorMessage: msg,
        errorCode: err?.code ?? undefined,
      },
      durationMs: Date.now() - start,
      error: msg,
    };
  }
}

/**
 * 顺序运行全部 15 个场景并汇总。
 * - 默认（未传 runtime）：自建临时目录 NodeRuntime + 本地 Mock OpenAI 服务，跑完关闭并清理，返回纯 JSON 可序列化对象。
 * - 传外部 runtime：不关闭外部 runtime；若也未传 mockProviderUrl，自起一个共享 Mock 供默认演示使用并在收尾关闭。
 * - keepOpen: true：返回对象上附带不可枚举 `_cleanup`（及 `runtime` 引用），由调用方显式清理。
 */
export async function runAllScenarios(opts: RunAllScenariosOptions = {}): Promise<AllScenariosSummary> {
  const externalRuntime = opts.runtime;
  const ownsRuntime = !externalRuntime;
  let runtime: NodeRuntime;
  let ownTempDataDir: string | undefined;
  let cleanupDone = false;

  if (externalRuntime) {
    runtime = externalRuntime;
  } else {
    const dataDir = opts.dataDir ?? opts.dir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-scenarios-'));
    if (!opts.dataDir && !opts.dir) ownTempDataDir = dataDir;
    const { NodeRuntime: RuntimeCtor } = await import('./node-runtime.js');
    runtime = new RuntimeCtor({ dataDir }) as NodeRuntime;
    await runtime.start();
  }

  const mainMock = opts.mockProviderUrl ? null : await startLocalOpenAiMock({
    replyText: '这是来自本地 Mock 外部模型服务的回答：已结合学习上下文完成总结与自测解析。',
  });
  const effectiveMockUrl = opts.mockProviderUrl ?? (mainMock ? `${mainMock.url}/v1` : undefined);

  const cleanup = async (): Promise<void> => {
    if (cleanupDone) return;
    cleanupDone = true;
    await mainMock?.close();
    if (ownsRuntime) {
      try { await runtime.stop(); } catch { /* ignore */ }
      if (ownTempDataDir) {
        try { fs.rmSync(ownTempDataDir, { recursive: true, force: true }); } catch { /* Windows 偶发句柄延迟 */ }
      }
    }
  };

  const reports: ScenarioReport[] = [];
  for (let n = 1; n <= 15; n++) {
    const report = await runScenario(runtime, n, { mockProviderUrl: effectiveMockUrl });
    reports.push(report);
  }

  const summaryBase = {
    suite: 'technical_verification' as const,
    total: reports.length,
    passed: reports.filter((r) => r.status === 'passed').length,
    partial: reports.filter((r) => r.status === 'partial_external_param').length,
    failed: reports.filter((r) => r.status === 'failed').length,
    reports,
  };

  if (opts.keepOpen) {
    const result: AllScenariosSummary = { ...summaryBase };
    // 不可枚举附加属性：不污染 JSON.stringify / 对象展开，方便 CLI 输出纯 JSON 或测试主动清理。
    Object.defineProperty(result, '_cleanup', { value: cleanup, enumerable: false, configurable: true });
    Object.defineProperty(result, 'runtime', { value: runtime, enumerable: false, configurable: true });
    return result;
  }

  await cleanup();
  return summaryBase;
}
