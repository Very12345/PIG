#!/usr/bin/env node
/**
 * 生成 PIG Runtime 本机 HTTP/SSE 与标准协议适配端点的 OpenAPI 3.1 规范文件。
 * 输出：docs/api/openapi.json（供前端、第三方 SDK 或 Swagger/Redoc 直接导入）
 */
import fs from 'node:fs';
import path from 'node:path';

const schema = (extra = {}) => ({ type: 'object', additionalProperties: true, ...extra });
const jsonBody = (required, props, example = undefined) => ({
  required: true,
  content: { 'application/json': { schema: schema({ required, properties: props }), ...(example ? { example } : {}) } },
});
const okResp = (desc = '成功') => ({
  description: desc,
  content: { 'application/json': { schema: { type: 'object' } } },
});
const errResps = {
  400: { description: '参数不合法（PigError）', content: { 'application/json': { schema: { $ref: '#/components/schemas/PigErrorResponse' } } } },
  403: { description: '权限拒绝或需要审批（PigError / decision=require_approval）', content: { 'application/json': { schema: { $ref: '#/components/schemas/PigErrorResponse' } } } },
  500: { description: '内部错误（PigError）', content: { 'application/json': { schema: { $ref: '#/components/schemas/PigErrorResponse' } } } },
};

function post(pathRef, summary, tags, body = undefined, extraResponses = {}) {
  const pathItem = typeof pathRef === 'string' ? (paths[pathRef] ||= {}) : pathRef;
  pathItem.post = { summary, tags, ...(body ? { requestBody: body } : {}), responses: { 200: okResp(), ...errResps, ...extraResponses } };
}
function get(pathRef, summary, tags, parameters = [], isSse = false) {
  const pathItem = typeof pathRef === 'string' ? (paths[pathRef] ||= {}) : pathRef;
  pathItem.get = {
    summary, tags,
    ...(parameters.length ? { parameters } : {}),
    responses: {
      200: isSse
        ? { description: 'SSE 事件流（含 : ping 15s 心跳；断线重连用 lastSeq 补传）', content: { 'text/event-stream': { schema: { type: 'string' } } } }
        : okResp(),
      ...errResps,
    },
  };
}

const paths = {};

get((paths['/health'] = {}), '本机健康检查（毫秒级同步路径）', ['系统'], [], false);
get('/v1/node/tls-cert', '节点 L2 TLS 自签公钥证书（公开只读，对端与 SAS 互信公钥比对后 pinning）', ['系统']);
get((paths['/v1/capabilities'] = {}), '列出已注册能力描述', ['能力']);
post('/v1/capabilities/invoke', '统一能力调用（经 CapabilityGateway 权限门控与 Once 票核销）', ['能力'],
  jsonBody(['capabilityId'], { capabilityId: { type: 'string' }, input: { type: 'object' }, permitTicket: { type: 'string' }, targetNodeId: { type: 'string' } },
    { capabilityId: 'compute.code.exec', input: { language: 'node', code: 'console.log(1+1)' } }),
  { 403: errResps[403] });

post('/v1/memory/propose', '提交记忆（走 Provisional 五护栏）', ['记忆'],
  jsonBody(['body'], { body: { type: 'string' }, kind: { type: 'string' }, sourceKind: { type: 'string', enum: ['user_stated', 'tool_derived', 'inferred', 'imported'] } }, { body: '喜欢量子光学', sourceKind: 'user_stated' }));
post('/v1/memory/query', '记忆混合检索（支持 channels: hybrid/vector/bm25、slot: memory_core）', ['记忆'],
  jsonBody([], { text: { type: 'string' }, query: { type: 'string' }, limit: { type: 'integer' }, channels: { type: 'string', enum: ['hybrid', 'vector', 'bm25'] }, slot: { type: 'string' } }, { text: '量子光学', limit: 5 }));
post('/v1/memory/feedback', '记忆反馈（确认/否定/编辑/墓碑）', ['记忆'], jsonBody([], { memoryId: { type: 'string' }, action: { type: 'string' } }));
post('/v1/memory/graph', '记忆图谱多跳遍历', ['记忆'], jsonBody([], { startEntityId: { type: 'string' }, entityIds: { type: 'array', items: { type: 'string' } } }));

post('/v1/context/snapshot', '组装 ContextSnapshot（7 槽预算与 DataFlow Gate）', ['上下文'], jsonBody([], { profile: { type: 'string' }, totalBudget: { type: 'integer' } }));
post('/v1/context/environment', '上报环境情境 Context Broker', ['上下文'], jsonBody([], {}));

post('/v1/data/objects', '创建 Data Core 数据对象（支持 dataBase64）', ['数据'], jsonBody([], { namespace: { type: 'string' }, kind: { type: 'string' }, dataBase64: { type: 'string' } }));
get('/v1/data/object', '按 ObjectRef 读取对象正文与元数据', ['数据'], [{ name: 'ref', in: 'query', required: true, schema: { type: 'string' } }]);
post('/v1/data/search', '全文检索（实时复核 ACL 与版本）', ['数据'], jsonBody(['query'], { query: { type: 'string' }, limit: { type: 'integer' } }));

post('/v1/tasks', '创建任务（run: true 后台、\'sync\' 同步等待、false 仅建单）', ['工作流'],
  jsonBody(['goal'], { goal: { type: 'string' }, dag: { type: 'array', items: { type: 'object' } }, run: { oneOf: [{ type: 'boolean' }, { type: 'string', enum: ['sync'] }] } }));
get('/v1/tasks', '列出任务', ['工作流']);
get('/v1/tasks/{taskId}', '查询任务详情与步骤状态', ['工作流'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }]);
post((paths['/v1/tasks/{taskId}/execute'] = {}), '执行任务 DAG', ['工作流']);
post((paths['/v1/tasks/{taskId}/resume'] = {}), '恢复挂起任务（权限批准可附 permitTicket）', ['工作流'], jsonBody([], { interruptId: { type: 'string' }, userDecision: { type: 'string' }, permitTicket: { type: 'string' } }));
post((paths['/v1/tasks/{taskId}/cancel'] = {}), '协作式取消任务', ['工作流']);

get((paths['/v1/stream/{taskId}'] = {}), '订阅任务流式事件（支持 lastSeq 断线补传）', ['流式'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'lastSeq', in: 'query', schema: { type: 'integer' } }], true);
get((paths['/v1/tasks/{taskId}/stream'] = {}), '任务流式事件别名端点', ['流式'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'lastSeq', in: 'query', schema: { type: 'integer' } }], true);
get((paths['/v1/ag-ui/stream/{taskId}'] = {}), 'AG-UI 标准事件流（SSE）', ['外部协议'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }], true);

get((paths['/v1/providers'] = {}), '列出已配置外部模型 Provider（脱敏）', ['模型'], [], false);
post('/v1/providers', '添加外部模型 Provider', ['模型'], jsonBody([], { providerId: { type: 'string' }, type: { type: 'string' }, baseUrl: { type: 'string' } }));
post('/v1/providers/probe', '探测 Provider 可用性', ['模型'], jsonBody([], { providerId: { type: 'string' } }));
get('/v1/providers/quota-ledger', '查询 Provider 日配额与显式价格成本账本（未定价项成本为 null 不伪造 $0）', ['模型'], [{ name: 'providerId', in: 'query', schema: { type: 'string' } }, { name: 'day', in: 'query', schema: { type: 'string' } }]);
post('/v1/providers/quota-policy', '设置 Provider 每日 token 配额上限与显式输入/输出单价（USD/百万 token）', ['模型'], jsonBody(['providerId'], { providerId: { type: 'string' }, modelId: { type: 'string' }, dailyTokenLimit: { type: ['number', 'null'] }, inputPerMillionUsd: { type: 'number' }, outputPerMillionUsd: { type: 'number' } }));

post('/v1/preflight', '离线 9 项预检报告', ['运维'], jsonBody([], { offlineMode: { type: 'string' } }));
get((paths['/v1/energy'] = {}), '当前电源快照与能源账本', ['运维']);
post('/v1/energy/report', '外部/手机电源遥测上报 PowerSnapshot', ['运维'], jsonBody([], { nodeId: { type: 'string' }, batteryPercent: { type: 'object' } }));
get((paths['/v1/policy/audit'] = {}), '查询审计哈希链与完整性校验结果', ['治理']);
post('/v1/policy/panic', '急停触发/解除（{ active: true|false }）', ['治理'], jsonBody([], { active: { type: 'boolean' } }));
post('/v1/policy/revocations', '本机签发者吊销令牌并跨机 gossip 广播（带 Ed25519 签发者签名）', ['治理'], jsonBody([], { tokenFingerprint: { type: 'string' }, subjectFingerprints: { type: 'array', items: { type: 'string' } }, tokenIssuerPubKey: { type: 'string' }, reason: { type: 'string' }, broadcast: { type: 'boolean' } }));
post('/v1/policy/revocations/gossip', 'SAS 互信节点撤销 gossip 接收端（校验签发者签名/防伪造/幂等落库，响应回带全量摘要双向收敛）', ['治理'], jsonBody(['records'], { records: { type: 'array', items: { type: 'object' } } }));
post('/v1/events:ingest', '批量接收远端 CloudEvents（Inbox 幂等去重，返回 deliveredEventIds）', ['事件'], jsonBody([], { events: { type: 'array', items: { type: 'object' } }, consumerId: { type: 'string' } }));

post((paths['/mcp'] = {}), 'MCP JSON-RPC 2.0 端点（initialize / tools/list / tools/call）', ['外部协议'], jsonBody([], { jsonrpc: { type: 'string' }, id: {}, method: { type: 'string' }, params: { type: 'object' } }));
post((paths['/v1/mcp'] = {}), 'MCP JSON-RPC 2.0 别名端点', ['外部协议'], jsonBody([], { jsonrpc: { type: 'string' }, method: { type: 'string' } }));
get('/mcp', 'MCP Streamable HTTP GET SSE 流（Accept: text/event-stream）', ['外部协议'], [], true);
get('/v1/mcp', 'MCP Streamable HTTP GET SSE 流别名', ['外部协议'], [], true);
post((paths['/a2a'] = {}), 'A2A JSON-RPC 2.0 端点（官方 1.0 SendMessage/GetTask/ListTasks/CancelTask 或 A2A-Version: 1.0；兼容 v0.3 message/send）', ['外部协议'], jsonBody([], { jsonrpc: { type: 'string' }, method: { type: 'string' } }));
get('/.well-known/agent-card.json', '官方 A2A 1.0 AgentCard 发现文档（protocolVersion 1.0）', ['外部协议']);
get('/.well-known/agent.json', 'AgentCard 发现文档兼容别名', ['外部协议']);
post((paths['/v1/a2a'] = {}), 'A2A JSON-RPC 2.0 别名端点', ['外部协议'], jsonBody([], { jsonrpc: { type: 'string' }, method: { type: 'string' } }));

// Fix GET+POST share on /v1/capabilities & /v1/providers (above overwrote or replaced pathItem cleanly)

// UI bridge endpoints (console, settings, floating pet)
get('/v1/ui/overview', '总控制台聚合概览', ['外部协议']);
post('/v1/ui/chat', '控制台/猪球对话（chat 或 agent 模式）', ['外部协议'], jsonBody(['message'], { message: { type: 'string' }, mode: { type: 'string' } }));
post('/v1/ui/demo-approval-task', '一键创建权限审批演示任务', ['外部协议']);
get('/v1/approvals', '列出挂起待审批的任务与精确参数', ['外部协议']);
post('/v1/approvals/resolve', '审批四按钮恢复/拒绝（签发 Once 票或 deny）', ['外部协议'], jsonBody(['taskId', 'decision'], { taskId: { type: 'string' }, decision: { type: 'string', enum: ['approve_once', 'approve_task', 'approve_persistent', 'deny'] } }));
get('/v1/display/inbox', '通知收件箱列表', ['外部协议']);
post('/v1/display/notify', '发送测试通知（经主动服务免打扰路由）', ['外部协议'], jsonBody([], { title: { type: 'string' }, body: { type: 'string' } }));
get('/v1/display/events', 'DisplayCore UI 事件 SSE 实时流（气泡/通知/换肤）', ['外部协议'], [], true);
get('/v1/pet/state', '读取悬浮球状态与皮肤', ['外部协议']);
post('/v1/pet/skin', '切换猪球皮肤（mecha / mochi）', ['外部协议'], jsonBody([], { skin: { type: 'string' } }));
post('/v1/pet/bubble', '推送猪球气泡消息到所有悬浮球窗口', ['外部协议'], jsonBody([], { text: { type: 'string' } }));
post('/v1/pet/chat', '猪球快捷对话（支持免模型本地指令）', ['外部协议'], jsonBody(['message'], { message: { type: 'string' } }));
get('/v1/models', '垂类模型目录、已安装与拉取任务进度', ['外部协议']);
post('/v1/models/pull', '显式启动垂类模型下载或本地文件导入', ['外部协议'], jsonBody([], { modelKey: { type: 'string' }, filePath: { type: 'string' } }));
get('/v1/routines', '自动化日程规则列表', ['外部协议']);
post('/v1/routines', '新建自动化日程规则', ['外部协议'], jsonBody([], {}));
post('/v1/routines/toggle', '启停日程规则', ['外部协议'], jsonBody([], { ruleId: { type: 'string' }, enabled: { type: 'boolean' } }));
get('/v1/settings', '读取脱敏系统配置与 UI 偏好', ['外部协议']);
post('/v1/settings', '合并保存非秘密系统配置与 UI 偏好', ['外部协议'], jsonBody([], {}));


get('/v1/mesh/topology', '组网拓扑实时探测（节点、链路、延迟）', ['外部协议']);
post('/v1/mesh/probe', '立即重新探测拓扑并广播事件', ['外部协议']);
post('/v1/mesh/nodes', '添加自定义组网节点', ['外部协议'], jsonBody([], {}));
post('/v1/mesh/remove-node', '移除组网节点', ['外部协议'], jsonBody([], {}));
post('/v1/mesh/test-link', '对目标节点执行真实链路/远程调用测试', ['外部协议'], jsonBody(['nodeId'], {}));
get('/v1/mesh/ssh-aliases', '读取本机 SSH config 可用别名', ['外部协议']);
get('/v1/mesh/demo', '三方模拟网格运行状态', ['外部协议']);
post('/v1/mesh/demo', '启动/停止三方模拟网格（子进程自动回收）', ['外部协议'], jsonBody([], { action: { type: 'string' } }));
get('/v1/wallpaper', '桌面壁纸叠加动画状态', ['外部协议']);
post('/v1/wallpaper', '开启/关闭壁纸接入动画并自动恢复', ['外部协议'], jsonBody([], { enabled: { type: 'boolean' } }));
post('/v1/wallpaper/preview', '生成壁纸叠加预览图（不改桌面）', ['外部协议']);
get('/v1/pet/history', '读取浮窗持久化聊天与审批历史', ['外部协议']);
post('/v1/pet/history', '追加或清空浮窗历史记录', ['外部协议'], jsonBody([], {}));

get('/v1/pet/radial-actions', '获取小猪右键圆环已注册动作', ['外部协议']);
post('/v1/pet/radial-actions', '注册/移除/执行圆环动作（供 Unit 与插件自动注册）', ['外部协议'], jsonBody([], {}));

// 保留仓库已维护的生态/插件/场景/Core/移动配对路由（不清空历史补充项）
const existingSpecFile = 'docs/api/openapi.json';
if (fs.existsSync(existingSpecFile)) {
  try {
    const prev = JSON.parse(fs.readFileSync(existingSpecFile, 'utf8'));
    for (const [p, item] of Object.entries(prev.paths || {})) {
      const target = (paths[p] ||= {});
      for (const m of ['get', 'post', 'put', 'patch', 'delete']) {
        if (item[m] && !target[m]) target[m] = item[m];
      }
    }
  } catch { /* 重新生成 */ }
}

// ui-api.ts / ecosystem-api.ts 明确路由补充（按源码 method 条件整理）
const explicitUiRoutes = [
  ['post', '/v1/display/mark-read', '标记通知已读'],
  ['post', '/v1/pet/vision', 'Pet 视觉识别指令'],
  ['get', '/v1/pet/activity', 'Pet 活跃 Core 活动记录'],
  ['get', '/v1/pet/orchestrator-events', 'Pet 编排器增量事件流拉取'],
  ['post', '/v1/pet/launch-app', 'Pet 打开本机应用'],
  ['post', '/v1/pet/floating-input', 'Pet 浮窗输入提交'],
  ['post', '/v1/pet/voice', 'Pet 语音对话（ASR + ChatCore + TTS）'],
  ['get', '/v1/chat/threads', '列出 ChatCore 会话线程'],
  ['get', '/v1/chat/messages', '读取指定线程聊天消息'],
  ['post', '/v1/chat/clear', '清空指定线程聊天消息'],
  ['get', '/v1/chat/personas', '列出可用对话人格预设'],
  ['post', '/v1/analysis/decompose', 'AnalysisCore 任务拆解'],
  ['post', '/v1/agent/delegate', '委派子 Agent 执行任务'],
  ['get', '/v1/agent/roles', '列出 Agent 角色'],
  ['post', '/v1/agent/roles', '创建或更新 Agent 角色'],
  ['get', '/v1/search', '联邦搜索查询（GET）'],
  ['post', '/v1/search', '联邦搜索查询（POST）'],
  ['post', '/v1/memory/extract', '从对话触发记忆抽取（带五护栏）'],
  ['post', '/v1/memory/extract/rollback', '按批次回滚记忆抽取'],
  ['get', '/v1/remote/tailscale', 'Tailscale 网络状态探测'],
  ['get', '/v1/remote/peers', '已配对/已知远端节点列表'],
  ['post', '/v1/remote/pair/hello', '创建 SAS 配对握手 hello'],
  ['post', '/v1/remote/pair/accept', '接受对端配对 hello 并生成证明'],
  ['post', '/v1/remote/pair/complete', '完成三步 SAS 配对并建立互信'],
  ['post', '/v1/remote/sync', '触发 DataCore 与指定对端同步'],
  ['post', '/v1/evolution/generate', 'Evolution 生成连接器候选包'],
  ['post', '/v1/evolution/propose', 'Evolution 提交候选包自修复/提案（需 shadow 门禁）'],
  ['post', '/v1/evolution/approve', 'Evolution 人批后热装 staging 版本'],
  ['post', '/v1/evolution/rollback', 'Evolution 异步回滚连接器版本'],
  ['get', '/v1/evolution/status', '查询 Evolution 状态与回滚指标'],
  ['post', '/v1/calc/placement', 'CalcCore 选址评分计算'],
  ['get', '/v1/calc/resources', '查询 Calc 注册节点与资源档案'],
  ['post', '/v1/calc/migrate', 'Calc 任务 checkpoint 迁移协调'],
  ['post', '/v1/energy/mode', '切换 Energy 工作模式'],
  ['post', '/v1/energy/constraints', '配置能源约束参数'],
  ['get', '/v1/setup/check', 'SetupCore 环境与初始化检查'],
  ['get', '/v1/setup/mobile-guidance', 'SetupCore 移动端部署引导信息'],
  ['get', '/v1/camera/support', '摄像头与抓帧后端支持探测'],
  ['post', '/v1/camera/capture-once', '摄像头单帧抓取（无硬件如实报错）'],
  ['post', '/v1/camera/stop', '停止摄像头采集会话'],
  ['post', '/v1/camera/snapshot', '摄像头快照归档到 DataCore'],
  ['post', '/v1/routines/conflicts', 'Routine 日程规则冲突检查'],
  ['post', '/v1/routines/tick', '手动触发一次 Routine 定时检查'],
  ['get', '/v1/routines/at', '查询指定时刻正在进行/排定的日程'],
  ['get', '/mobile', '移动/平板自适应 PWA 入口页面'],
  ['get', '/mobile/index.html', '移动 PWA index.html'],
];
for (const [method, route, summary] of explicitUiRoutes) {
  if (method === 'get') get(route, summary, ['多端与扩展']);
  else post(route, summary, ['多端与扩展'], jsonBody([], {}));
}
get('/mobile', '移动/平板自适应 PWA 入口页面', ['多端与扩展']);

// 从三个 HTTP 处理源码自动发现并补齐所有 pathname === '/...' 字面路由（合并并行分支后重跑本脚本即可同步新路由）
const sourceFiles = [
  'packages/runtime/src/http-server.ts',
  'packages/runtime/src/ui-api.ts',
  'packages/runtime/src/ecosystem-api.ts',
];
const methodOverride = {
  '/v1/search': ['get', 'post'],
  '/v1/agent/roles': ['get', 'post'],
  '/v1/pet/radial-actions': ['get', 'post'],
};
const tagForPath = (p) => {
  if (p.startsWith('/v1/chat')) return '对话';
  if (p.startsWith('/v1/plugins') || p.startsWith('/v1/mobile')) return p.startsWith('/v1/mobile') ? '移动配对' : '插件生态';
  if (p.startsWith('/v1/scenarios')) return '场景桥接';
  if (p.startsWith('/v1/cores')) return 'Core 可视化';
  return '多端与扩展';
};
for (const relFile of sourceFiles) {
  const src = fs.readFileSync(relFile, 'utf8').split(/\r?\n/);
  for (let i = 0; i < src.length; i++) {
    const line = src[i];
    if (!line.includes("pathname === '") && !line.includes('pathname === "')) continue;
    const lits = [...line.matchAll(/pathname\s*===\s*['"]([^'"]+)['"]/g)].map((m) => m[1]).filter((p) => p.startsWith('/') && !p.includes('*'));
    if (!lits.length) continue;
    const ctx = src.slice(i, i + 4).join(' ');
    let methods = methodOverride[lits[0]] || [...new Set([...ctx.matchAll(/method\s*===\s*['"](GET|POST|PUT|DELETE)['"]/g)].map((m) => m[1].toLowerCase()))];
    if (!methods.length) methods = ['post'];
    for (const route of lits) {
      for (const method of methods) {
        const target = (paths[route] ||= {});
        if (target[method]) continue;
        if (method === 'get') get(route, `自动同步路由 ${route}`, [tagForPath(route)]);
        else if (method === 'post') post(route, `自动同步路由 ${route}`, [tagForPath(route)], jsonBody([], {}));
        else target[method] = { summary: `自动同步路由 ${route}`, tags: [tagForPath(route)], responses: { 200: okResp(), ...errResps } };
      }
    }
  }
}

// 参数化路由模板补齐（ecosystem-api 正则匹配）
get('/v1/scenarios/{scenarioId}/bridge-plan', '场景桥接计划预演（支持 scenarioId 数字编号）', ['场景桥接'], [{ name: 'scenarioId', in: 'path', required: true, schema: { type: 'string' } }]);
get('/v1/cores/inspect/{coreId}', '指定 Core 内部领域数据查看', ['Core 可视化'], [{ name: 'coreId', in: 'path', required: true, schema: { type: 'string' } }]);
post('/v1/cores/inspect/{coreId}', '指定 Core 内部动作测试', ['Core 可视化'], jsonBody([], {}));
get('/v1/cores/config/{coreId}', '指定 Core 有效配置读取', ['Core 可视化'], [{ name: 'coreId', in: 'path', required: true, schema: { type: 'string' } }]);
post('/v1/cores/config/{coreId}', '保存指定 Core 配置并实时生效', ['Core 可视化'], jsonBody([], {}));
post('/v1/cores/config/{coreId}/reset', '重置指定 Core 配置为默认', ['Core 可视化'], jsonBody([], {}));

// 确保 SSE 端点契约（含 text/event-stream）
get((paths['/v1/stream/{taskId}'] = {}), '订阅任务流式事件（支持 lastSeq 断线补传）', ['流式'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'lastSeq', in: 'query', schema: { type: 'integer' } }], true);
get((paths['/v1/tasks/{taskId}/stream'] = {}), '任务流式事件别名端点', ['流式'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }, { name: 'lastSeq', in: 'query', schema: { type: 'integer' } }], true);
get((paths['/v1/ag-ui/stream/{taskId}'] = {}), 'AG-UI 标准事件流（SSE）', ['外部协议'], [{ name: 'taskId', in: 'path', required: true, schema: { type: 'string' } }], true);
get((paths['/v1/display/events'] = {}), 'DisplayCore UI 事件 SSE 实时流（气泡/通知/换肤）', ['外部协议'], [], true);

// Prune stale methods merged back from previous spec when http-server.ts has no such route:
if (paths['/v1/capabilities']) delete paths['/v1/capabilities'].post;

// 路径参数完整性：为每个 {param} 补齐 path parameter 声明，并按路径排序保证生成稳定
const paramRe = /\{([^}]+)\}/g;
for (const [route, item] of Object.entries(paths)) {
  const names = [...route.matchAll(paramRe)].map((m) => m[1]);
  if (!names.length) continue;
  for (const method of ['get', 'post', 'put', 'patch', 'delete']) {
    if (!item[method]) continue;
    const params = Array.isArray(item[method].parameters) ? [...item[method].parameters] : [];
    for (const name of names) {
      if (!params.some((p) => p.in === 'path' && p.name === name)) {
        params.push({ name, in: 'path', required: true, schema: { type: name === 'scenarioId' ? 'integer' : 'string' } });
      }
    }
    item[method].parameters = params;
  }
}
const sortedPaths = Object.fromEntries(Object.keys(paths).sort().map((k) => [k, paths[k]]));
const extraTags = ['多端与扩展', '对话', '插件生态', '场景桥接', 'Core 可视化', '移动配对'].map((name) => ({ name }));

const spec = {
  openapi: '3.1.0',
  info: {
    title: 'PIG Runtime Local HTTP, SSE & External Protocol API',
    version: '0.1.0',
    description: 'PIG 非视觉核心运行时本机 HTTP 接口规范。所有请求与响应均基于 JSON，错误统一返回 PigError（code/message/retryable/details）。',
  },
  servers: [{ url: 'http://127.0.0.1:17890', description: '本地默认端口（pig start --port 17890）' }],
  tags: [
    { name: '系统' }, { name: '能力' }, { name: '记忆' }, { name: '上下文' }, { name: '数据' },
    { name: '工作流' }, { name: '流式' }, { name: '模型' }, { name: '运维' }, { name: '治理' }, { name: '事件' }, { name: '外部协议' },
    ...extraTags,
  ],
  paths: sortedPaths,
  components: {
    schemas: {
      PigErrorResponse: {
        type: 'object',
        properties: {
          ok: { type: 'boolean' },
          error: {
            type: 'object',
            properties: {
              code: { type: 'string' },
              message: { type: 'string' },
              retryable: { type: 'boolean' },
              details: { type: 'object' },
            },
          },
        },
      },
    },
  },
};

// Ensure /v1/capabilities has both get and post cleanly
get('/v1/capabilities', '列出已注册能力描述', ['能力']);
get('/v1/providers', '列出已配置外部模型 Provider（脱敏）', ['模型']);

fs.mkdirSync('docs/api', { recursive: true });
fs.writeFileSync('docs/api/openapi.json', JSON.stringify(spec, null, 2) + '\n', 'utf8');
console.log(`OpenAPI 3.1 spec written to docs/api/openapi.json with ${Object.keys(paths).length} paths.`);
