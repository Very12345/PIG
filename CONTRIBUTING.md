# PIG 贡献、Review 与待开发任务指南（CONTRIBUTING）

欢迎参与 **PIG（Personal Intelligence Grid）** 的 Review 与开发。本文面向两类协作者：
1. **Reviewer**：审阅当前分支改动（重点模块、已知设计权衡、不可妥协的红线）；
2. **贡献者（Developer）**：认领下方待开发任务，修改代码并提交 Pull Request（PR）。

---

## 0. 仓库与 Review 基线说明

- **权威总体规划**：`PLAN.md`（合并了 v1.2/v1.3 架构计划与 ADR-0001~0044）与 `docs/PIG-架构决策记录-ADR.md`。实现与规划不符的地方，`README.md` 第 5/7 节与 `docs/impl/22~25` 有诚实记录。
- **开源隐私红线（任何 PR 不得违反）**：
  - 禁止提交 `data/`、`pig-data/`、`.pig-data/`、`vault/` 内的任何数据库、密钥文件、节点私钥（`.gitignore` 已排除，本地测试请使用临时目录）；
  - 禁止在代码、测试或文档中写入真实个人 Tailscale IP（`100.x` 非文档示例段）、家庭/校园局域网真实 IP、Windows 用户名绝对路径或真实 API Key/Token；
  - 地址占位一律用 RFC 5737 文档地址（`192.0.2.x`、`198.51.100.x`、`203.0.113.x`）或文档保留示例（如 `100.64.0.10`）。
- **结果诚实红线（PIG 核心设计原则）**：
  - 区分 **已完成 / 尚未完成 / 完成但与规划不符** 三种状态，禁止把“类/方法存在 + 单测通过”报告成“生产主链路已完整闭环”；
  - 场景 `bridgeMode === 'autonomous_full'` 只表示**本次内部步骤无夹具执行成功**；矩阵 12 项验收以 `matrixAcceptance.matrixReady` 为准（未做断网/低电和外部依赖故障注入时 `matrixReady` 必须为 `false`）；
  - 外部平台缺账号/参数时如实标 `fixture` / `substitute` / `missing_external`，绝不拿普通 LLM 回答或本地自读结果冒充真实外部平台执行。

---

## 1. 本地环境与验证护栏

| 依赖 | 要求 | 备注 |
|---|---|---|
| Node.js | **>= 24.0.0** | 使用内置 `node:sqlite`，禁止引入 `better-sqlite3` |
| pnpm | **12.30.1** | 可用 `corepack enable` 启用 |
| 测试/构建并行度 | **串行/互斥执行** | `vitest.config.ts` 采用单 worker 串行（`singleFork: true`）；避免在同一台机器并行跑多个 `vitest` / `tsc -r`（16GB 内存机器容易因内存耗尽失败） |

常用命令：
```bash
pnpm install --frozen-lockfile
pnpm build
pnpm typecheck
pnpm lint:imports          # 检查 ADR-0044 跨包导入边界和各包的直接依赖声明
node scripts/lint-imports.mjs --json # 输出违规文件、行号、规则与包名
pnpm vitest run tests/workspace-package-entrypoints.test.ts # 构建后验证包入口与隔离运行
pnpm test                  # 全量 Vitest（约 8 分钟，Windows/Linux 通用用例为主）
node scripts/verify-all.mjs # 官方全量验收（UI bundle 同步 + lint-imports + build + typecheck + Vitest + CLI 冒烟）
node scripts/audit-adr.mjs --json # ADR 静态审计（--json 只写 stdout，不改仓库内 JSON 文件）
```

`lint:imports` 检查源码中的静态导入、重导出和使用字符串字面量的 `import()`、`import.meta.resolve()`。请在使用该依赖的包里声明 `dependencies`、`optionalDependencies` 或 `peerDependencies`，仅在工作区根目录声明会被报为 `undeclared-dependency`。

外部智能体相关测试注意：
- `tests/external-agent-bridge.test.ts` 使用**假 ACP 子进程脚本与模拟 DSH Go Host** 测试协议，不要求你的机器装有 Codex/Claude/DSH；
- 不要为了让测试通过而在 CI/他人机器上硬编码自己的软件安装路径（如 `D:/Code/...`）；本机特殊路径一律走环境变量或 `pig.config.json` 的 `externalAgents` 配置。

---

## 2. 本轮新增/变更模块的 Review 重点（建议优先看这些）

当前待审改动围绕：**Pet 入口接入外部智能体、双端 Markdown、Android 悬浮窗与原生壳收口、非回环 L2 默认 TLS、代码沙箱网络策略、场景矩阵 12 项覆盖度度量**。建议按下面清单审，不必通读全部仓库：

| 模块 | 关键文件 | Review 要点与已知权衡（欢迎重点挑刺） |
|---|---|---|
| 外部智能体桥接 | `packages/runtime/src/external-agent/bridge.ts`、`acp-stdio.ts`、`ws-client.ts` | 三通道选择（DSH Go Host WS / CLI 直连 / ACP stdio）与 `auto` 故障转移；只读失败可切换、写模式中途失败绝不切换防重复副作用；Windows `.cmd` 解析为 Node/真实 `.exe` 以绕开 shell；零依赖 RFC6455 客户端帧边界（续帧/掩码/ping-pong/64 位长度）是否完备 |
| Pet 入口路由 | `packages/runtime/src/pet-agent-router.ts`、`packages/runtime/src/ui-api.ts`、`ecosystem-api.ts` | 任务意图正则是否误判闲聊；`chat` scope 手机令牌默认只允许只读沙箱，写权限需 `admin` scope + 二次 Policy 授权；外部失败是否如实返回 `executed:false` 而非 LLM 冒充；指定手机本地执行失败时不回退电脑冒充 |
| 双端 Markdown | `apps/shared/markdown.js`、`apps/console/src/pet.js`、`apps/mobile/src/app.js` | 先 HTML 转义再生成白名单标签；链接协议白名单（`javascript:`/`data:` 拒绝）；代码块/行内代码占位恢复是否有边界绕过；无外部 npm 依赖 |
| Android 悬浮窗与壳 | `FloatingPetService.kt`、`MarkdownSpannable.kt`、`MainActivity.kt`、`AndroidManifest.xml` | 前台服务 `specialUse` 合规性（targetSdk 34）；手动关闭悬浮猪后不再自动拉起；WebView `onPermissionRequest` 仅放行可信源 origin；外部 Intent `base_url` 仅允许私网/Tailscale/回环地址 |
| L2 非回环 TLS | `packages/runtime/src/node-tls-identity.ts`、`node-runtime.ts`（`startL2RpcServer`/`resolvePinnedL2TlsOptions`）、`capability.ts`（`h2s://`） | 纯 Node ASN.1 DER 证书生成正确性；证书公钥必须等于 SAS 互信 Ed25519 公钥（`ca: [peerCertPem]` + `servername:'pig-node'`）；回环保留 h2c 兼容性边界 |
| H2 假成功修复 | `packages/protocol/src/h2-client.ts` | 未收到 `:status` 响应头即流结束现在拒绝；非 2xx 空 body 拒绝 |
| 代码沙箱网络策略 | `units/code-exec/src/index.ts` | 受限网络策略（`deny` 与 `allowlist`）均禁用 `child_process`/`subprocess` 防 `curl` 绕过；`allowlist` 参数数组解包正确性；Python 走独立 runner 脚本守卫 `scriptPath` 与 `__future__`；**已知边界：当前为 Node/Python 解释器运行时层拦截（`_socket`/`ctypes` 除外），非内核 seccomp/namespace 硬隔离** |
| 矩阵 12 项覆盖度 | `packages/runtime/src/matrix-acceptance.ts`、`scenario-bridge.ts` | 12 项 key 与矩阵 16.1 对齐；离线降级/恢复未做故障注入时如实 `unverified`；`policyAuditCount` 时间窗口统计是否合理 |

---

## 3. 可认领的待开发任务包（可直接修改并提 PR）

> **最新状态（PR #1、#2 已合并入 `main`）**：以下任务**已完成并合并，请勿重复认领**：
> - **T-01（Workflow 同层并发）** ✅ 已合并（PR #2）
> - **T-03（SSE 续流与断线重连一致性）** ✅ 已合并（PR #2，保持原 `attempt_id` 契约下的连接连续与 `lastSeq` 回放）
> - **T-04（流式 `.part` blob 同步与断点续传）** ✅ 主体已合并（PR #2；剩余可做的可选项仅为超大规模下 256 桶增量清单优化）
> - **T-11（Keychain Vault 桥）** 的 **macOS Keychain 部分** ✅ 已合并（PR #1）；**Linux Secret Service（`secret-tool`）子任务后续维护者批次也已完成**
> - **T-12（CI 与跨平台测试）** 的**首版 Ubuntu CI** ✅ 已合并（PR #1）；剩余的 **“清理测试硬编码盘符路径、开启 Windows CI 矩阵”** 后续维护者批次也已完成（见 T-15 / T-12）
>
> **后续维护者批次已合并/完成（本地开发批次）**：
> - **T-13（隐私泄漏自动门禁脚本）** ✅ 已完成：`scripts/check-privacy-leaks.mjs` + `privacy-allowlist.json`（`pnpm lint:privacy`，已接入 `verify-all.mjs`；覆盖 Tailscale IP/密钥 token/私钥块/个人用户目录路径，日志对疑似密钥打码）
> - **T-02（Agent 子委派并发池与预算预扣）** ✅ 已完成：`AgentCore.delegateBatch`（实例级 `maxConcurrentChildren` 并发池、DB 事务内 `token_reserved` 原子预扣与结算、默认外部 `internal=false` 严格防深度伪造）及 Gateway `agent.delegate_batch`
> - **T-05（L2 `h2s://` 自动发布与目录闭环）** ✅ 已完成：`/health` 按对端来源发布可达 `l2Endpoint`（不含 `0.0.0.0`）；经签名 L2 `capabilities.list` 拉取目录（TLS 证书公钥 pin）自动按节点分桶同步进本地 `CapabilityRegistry`（不覆盖本机记录，下线自动清理）；支持 opt-in `config.l2Rpc.enabled` 自动启动 L2
>
> **第二批（跨平台 TTS/Vault/CI）已完成**：
> - **T-10（跨平台 TTS Provider 抽象）** ✅ 已完成：`packages/runtime/src/tts.ts`（`TtsRegistry` / `TtsProvider` / `registerTtsProvider` / `registerModelTtsProvider`），`synthesizeTtsWav` 优先走注册 Provider、未注册回退内置 Windows SAPI（分段合成 WAV 拼接，**已消除原 600 字静默截断**），无 Provider 非 Windows 如实返回 `ttsUnavailable`。
> - **T-11（Vault 系统 CLI 密钥库桥）** ✅ 已完成（macOS Keychain 此前已合入；本次新增 **Linux `secret-service`（`/usr/bin/secret-tool`）** `ProtectionMode`：stdin 传密钥、白名单 token 防注入、重开不降级、roundtrip 失败报错不换钥匙；并修复了 keychain/dpapi 迁移换钥匙不重包信封的数据丢失隐患）。真实 Linux 桌面 `secret-tool` 端到端需有桌面会话的 Linux 环境复验。
> - **T-15 / T-12（盘符硬编码清理与 CI 矩阵）** ✅ 已完成：`new-model-pipeline` 去除 `D:/Code` 硬编码；CI 加入 `lint:privacy` 门禁与 `windows-latest` 矩阵（Windows 本地核心子集 224/224 实测通过）。
>
> **第三批（S06 双路采集状态机 + 官方 MCP SDK）已完成**：
> - **T-09（S06 音频采集抽象与 30s 分段/低电保录音调度）** ✅ 已完成（Windows WASAPI 原生采集设备后端按任务约定不在本任务内，可另拆 PR）：`packages/runtime/src/audio-capture.ts` 定义 `AudioCaptureSource`（麦克风/系统回环双路，`isRealDevice` 严格区分真实设备与模拟源）与 `DualChannelCaptureSession` 状态机：精确 30s 窗口切片与通道标记、分段 WAV 落盘（含混音轨）、低电阈值自动暂停摘要 LLM（**录音与落盘持续，低电期间 LLM 调用 0 次**）、电量恢复自动补跑积压摘要；无采集源返回 `missing_external`，模拟源返回 `simulated` 且均不计 `matrixReady`。S06 桥接支持 `lowBattery: true` 端到端降级（0 次 LLM 调用、如实 `partial`）与 `captureEvidence` 污点传递。
> - **T-06（官方 MCP TypeScript SDK 接入）** ✅ 已完成：锁定官方纯 JS `@modelcontextprotocol/sdk@1.32.3`（NATIVE-ISOLATION 审计 PASS、lockfile 原生包命中 0）。新增薄适配 `official-server.ts`（官方 `Server` + `StreamableHTTPServerTransport` + 官方 `StdioServerTransport`，`tools/call` 统一走 `bridge.callToolViaGateway` → `gateway.invoke` 绝不旁路 Policy）与 `official-client.ts`（`OfficialMcpClient` 支持 Streamable HTTP + stdio，`McpOAuthClientProvider` 实现 OAuth 2.1 authorization_code + PKCE S256 + DCR 动态注册，token 默认仅存内存、支持注入 Vault 持久化钩子、不自动弹浏览器）。PIG HTTP `/mcp` 按 `Accept: text/event-stream` 内容协商走官方 Streamable HTTP，旧 JSON-RPC 路径保留兼容。交叉互操作测试覆盖官方独立 Client ↔ PIG 服务端 SSE 流、PIG `OfficialMcpClient` ↔ 官方独立服务端、真 `NodeRuntime` `/mcp`、OAuth 2.1 完整 PKCE 换 token 重连全流程。
>
> **第四批（协议规范对齐 + 撤销 gossip + 浏览器授权 Profile 宿主）已完成**：
> - **T-07（A2A / AG-UI 协议规范对齐官方版本）** ✅ 已完成：选型说明 —— `@a2a-js/sdk@1.3.0` 在 dependencies 中直接声明原生 `better-sqlite3`（会污染 `pnpm-lock.yaml` 原生隔离），故按 T-07 明文允许的「按规范契约实现」路径，对照官方 SDK 1.3.0 `toJSON/fromJSON` 源码与实测 codec 输出实现纯 TS 官方 **A2A 1.0** proto3 JSON wire（`adapters/a2a/src/v1.ts`：`SendMessage`/`SendStreamingMessage`/`SubscribeToTask`/`GetTask`/`ListTasks`/`CancelTask`/`GetExtendedAgentCard`，`TASK_STATE_*`、`ROLE_*`、`Part { text }` 无 `kind`、`StreamResponse` oneof 包装、`A2A-Version` 头、`VERSION_NOT_SUPPORTED -32009` 与 `google.rpc.ErrorInfo`），同时保留 v0.3 兼容路径；已用**真实官方 `@a2a-js/sdk@1.3.0` Client**（`A2A-Version: 1.0`）对 PIG `/a2a` 实测 `sendMessage`/`getTask`/`sendMessageStream`/`GetExtendedAgentCard` 全部互通。新增 `/.well-known/agent-card.json`（`protocolVersion: "1.0"`），非回环未鉴权仍 401/403。AG-UI 侧锁定纯 JS `@ag-ui/core@1.0.7`（ADR-0018 钉版）：`AG_UI_EVENT_TYPES` 与官方 32 个 `EventType` 完全一致，提供官方 `EventSchema` 校验器 `validateAgUiEvent`、原生 `nativeInterrupt` 模式（`RUN_FINISHED` + `outcome.type='interrupt'`，`InterruptSchema` 校验通过）与 `ResumeEntry`→PIG 恢复转换；SSE 改为标准 `data:` 无名事件帧（保留 `: ag-ui` 注释标记，原生 EventSource 可直接收帧）。
> - **T-14（能力令牌撤销列表跨机 gossip）** ✅ 已完成：`packages/policy/src/revocation-gossip.ts` 与 `PolicyEngine` 方法（`revokeAndSignTokenRevocation` / `applyRevocationGossip` / `exportRevocationGossip`）：Ed25519 签发者签名记录（`recordId` 为签名载荷确定性哈希），校验记录签名 + 受信签发者（本机或 SAS 互信 `trustStore` 公钥）+ `originNodeId` 与签发公钥绑定防伪造；落库于独立 `revocation_gossip` 表并在 `verifyCapabilityToken` 链上每一环按 `(subject_fingerprint, issuer_pubkey)` 精确匹配——即便受信恶意对端用自己的合法私钥签名他人票指纹，**也无法吊销别人签发的票**（防 DoS）。`record_id` 幂等去重、乱序重放幂等、SQLite 持久化重启不丢。运行层 `revocation-gossip-sync.ts` 在 SAS 互信节点间以 `signRequestHeaders` 签名的 `POST /v1/policy/revocations/gossip` 双向推送并合并对端回带摘要（双向反熵），本地新入口 `rt.revokeTokenAndGossip` / `POST /v1/policy/revocations`。双真 `NodeRuntime` SAS 配对实测吊销跨机生效、伪造拒收、B 重启后依然拒用。
> - **T-08（ADR-0013 独立浏览器 Profile 宿主）** ✅ 已完成（Tier-2 `launchPersistentContext`；Tier-1 MV3 扩展选 tab 通道不在本任务内，另列 F-02）：新增独立纯 JS 适配包 `@pig/adapter-browser-profile`（`playwright-core@1.66.1` 懒加载，零核心包依赖混入、零原生 `.node` 依赖）。强制用户显式 `executablePath` 与独立 `profileDir`（0700 权限，拒绝默认浏览器 User Data 目录）、非空域名白名单（禁 `*`、禁 `file:`/`javascript:`）；路由层手动逐跳解析重定向（`maxRedirects: 0`）确保 302 跳出白名单的目标域**在发出任何网络字节前即被阻断**并关闭页面；Cookie/存储/表单密码值绝不导出到返回对象、DataCore 或日志；DOM 文本携带 `paramsContainUntrusted`/`untrusted`/`taintContext` 污点标记（经实测触发 Policy `untrusted_params_side_effect_require_approval`）；`close()`/`unbind()` 立即关闭 context 并释放浏览器子进程与 Profile SingletonLock。本机真实 headless Edge 测试通过；CI 无浏览器时显式 `describe.skip`。
>
> **T-01～T-15 主线任务包现已全部完成或闭环**。为保持社区可参与，仍开放以下**新增可选跟进任务**（认领新任务而非重做已完成的 T 编号）：
> - **F-01 Windows WASAPI 原生双路采集后端**（T-09 可选延伸）：实现 `AudioCaptureSource` 接口对接真实系统麦克风（WASAPI capture）与系统回环（WASAPI loopback）PCM 流，接入 `DualChannelCaptureSession`；需真机 10 分钟双路录音+低电注入证据，不可伪造 `matrixReady`。
> - **F-02a ADR-0013 Tier-1 选 tab 授权绑定桥宿主协议 + MV3 扩展源码包**（自研认领循环第 2 轮认领）：✅ **已完成宿主协议与测试（真实浏览器扩展人工加载 E2E 归入 F-02b）**：新增纯 TS 包 `adapters/browser-tab-bridge`（`BrowserTabBridgeHost`），强制只绑 `127.0.0.1`（传 `0.0.0.0`/`::` 抛 `PIG_FORBIDDEN`，并对入站 socket remoteAddress 二次校验回环）；`localToken` 仅存 SHA-256 哈希、`crypto.timingSafeEqual` 比对，严格绑定 `tabId + exact origin + TTL`；管理端签发需 `x-pig-bridge-admin` 令牌，带非 `chrome-extension://` 的 Web `Origin` 头一律 403 防 CSRF；结果中出现 `cookies`/`storageState` 等敏感字段或 URL origin 偏离授权域一律拒绝并 reject Promise；DOM 文本输出统一带 `paramsContainUntrusted`/`taintContext` 污点。附 MV3 扩展源码 `extension/`（权限为 `activeTab/scripting/tabs/storage`（`storage` 仅用于 `chrome.storage.session` 内存态会话恢复，见 F-30）和 `http://127.0.0.1/*` host 权限，无 `<all_urls>`，不读 `document.cookie`，注入前核对 tab 当前 origin，扩展不持有管理员令牌只接收宿主签发的 `bindingId+localToken`），支持 `getExtensionSourceDir()` 定位与 `toComputeHandlers()` 注册 `browser.tab.read_shared_text`。测试覆盖 HTTP 端到端模拟扩展轮询/回传、错 token/错 tab/错 origin/TTL 过期/撤销/CSRF/Cookie 注入拒绝与 JS 语法检查（3 用例）。
- **F-02b 在真实 Chrome/Edge 扩展页人工加载 MV3 包做端到端联调**（F-02a 延伸，需本机交互浏览器加载）：仍开放认领，重点观察 MV3 service worker 后台驻留唤醒（可补 `chrome.alarms` 保活调度）与多标签并发授权隔离。（注：F-23 已补充全新临时浏览器 Profile + 本地测试页的自动化解压扩展 E2E，F-29 已补充真实浏览器双标签并发授权隔离自动化测试，F-30 已实现并经真实 CDP 停 SW 验证基于 `chrome.storage.session` 的 service worker 重启自动恢复轮询且 token 零落盘；F-02b 仍保留给用户日常 Profile 人工加载、真账号页面与长期自然空闲休眠周期的现场观察验收。）
- **F-06 离线降级与恢复故障注入探针及矩阵证据挂钩**（自研创建并认领）：✅ **已完成（自研认领循环第 2 轮）**：新增 `packages/runtime/src/fault-injection-probes.ts` `runOfflineAndRecoveryFaultProbes`（对真实 `ProviderCore` 注入 Internet-Offline 验证本地回退与外部域名 0 次 fetch 尝试；对真实 `WorkflowEngine + ProviderCore` 注入上游 HTTP 503 验证 `paused_checkpoint` 不伪造输出、故障持续 resume 时非幂等 step0 副作用次数保持 1 次不重复、恢复 HTTP 200 后 resume 成功且跳过已完成 step0）。`matrix-acceptance.ts` 新增可选 `faultEvidence` 参数与严格校验（必须 `method='fault_injection'`、拒绝 `simulated/fixture`、`scenarioId` 匹配、30 分钟内新鲜、≥2 检查全过，energyBudget 额外要求电池相关检查名），默认不传时保持原有 `unverified` 不变。`scenario-bridge` 支持 opt-in `input.runFaultProbes: true` 执行探针。测试见 `tests/fault-injection-probes.test.ts`（探针实测 + 正反例门禁共 2 用例）。
> - **F-03a Vault-backed MCP OAuth token 持久化挂钩**（T-11/T-06 延伸）：✅ **已完成（自研认领循环第 1 轮）**：`adapters/mcp/src/oauth-vault-storage.ts` `VaultOAuthStorage`（实现 `OAuthProviderStorageHooks`，结构化 `OAuthSecretVault` 接口无循环依赖），token/client/verifier 全部写入 CredentialVault AES-256-GCM 加密信封（credentialRef 满足 `^[A-Za-z0-9_-]+$` 白名单），信封磁盘文件 0 明文 token、重启换实例后正常读回、信封篡改解密失败直接抛错不静默重授权。测试见 `adapters/mcp/test/oauth-vault-storage.test.ts`（2 用例）。
- **F-03b 真实桌面 Linux `secret-tool` 现场回归**：仍需在带桌面 Secret Service 会话的真实 Linux 机器上跑 `secret-tool` 端到端 roundtrip（本机 Windows 无法替代验证，继续开放认领）。
- **F-05 Provider 每日 token 配额账本与显式价格成本核算**（自研创建并认领，README 第 5 节第 6 项延伸）：✅ **已完成（自研认领循环第 1 轮）**：`packages/provider-core/src/core.ts` 新增 SQLite `provider_daily_usage`（UTC 日桶 token 用量、显式价格估算成本、未定价调用计数）与 `provider_quota_policy`（显式 `dailyTokenLimit`、`inputPerMillionUsd`/`outputPerMillionUsd`）表及持久化方法 `setProviderQuotaPolicy` / `getProviderDailyQuotaStatus` / `getProviderQuotaLedger`。**价格未显式配置时 `estimatedCostUsd` 为 `null`、`costStatus` 为 `unknown_price`（绝不伪造 $0）**，混合部分定价时标 `partial_unknown_price`；`complete`/`stream` 候选筛选自动跳过当日配额耗尽 Provider 实现故障转移，显式指定唯一 Provider 且超额时抛 `PIG_RESOURCE_EXHAUSTED`（`reason: provider_daily_token_quota_exceeded`）；`optimizeCost: true` 显式开启时按已知单价升序排列，未配置价格者排最后不猜价。测试见 `packages/provider-core/test/quota-cost-ledger.test.ts`。
> - **F-17 Tier-W KV 桥接 DataCore ACL 预加载与 Policy 门控写持久化**（自研创建并认领，F-14 深化闭环 ADR-0014“存储走 DataCore、沙箱外经 Policy”）：✅ **已完成**：`SubprocessTierWHost.setKvSnapshot` 通过有序 IPC `set_kv_snapshot` 在每次调用前动态更新只读预加载快照（子进程内限制 ≤64 键、键 ≤128 字符、值 ≤2048 字符）。`ConnectorManager` WASM `module.execute`：支持 `input.kvRefs`（`{ guestKey: 'pig://...' }`）调用 `DataCore.readObject(ref, { caller, verifyAcl: true })` 逐对象 ACL 校验预加载进 `kvSnapshot`（被拒/不存在项进 `output.kvPreloadDenied`，绝不喂入 guest）；guest 通过 `kv_put` 产生的 `writes` 只作为意图在**父进程**处理——当声明了 `wasmDataNamespace` 时，逐条校验安全键名（`^[A-Za-z0-9_.-]{1,64}$`）并过 `policy.authorize`（`data.put_object` `local_write`，`forbid`/`require_approval` 无 permitTicket/Policy 异常 fail-closed 均拒写），通过才调用 `DataCore.createObject` 落库并返回 `output.writeResults`（`applied: true/false + reason`）；未配置 `wasmDataNamespace` 时写意图只回传不落盘。测试 `tests/wasm-tier-kv-policy.test.ts`（真实 DataCore + Policy 桩端到端：预加载值被 WASM `kv_get` 读出精确长度、不存在 ObjectRef 被拒、Policy 允许写入真实 DataCore、Policy forbid 后零新增 DataCore 行）。
- **F-18 MCP OAuth 2.1 `refresh_token` 自动换票与 Vault 持久化一致性**（自研创建并认领，T-06/F-03a 延伸）：✅ **已完成**：`McpOAuthClientProvider.tokens()` / `clientInformation()` 在配置 Vault storage 时优先从加密存储读取并同步本地缓存（避免多实例共享同一 Vault 时读取陈旧内存 token），`saveTokens` 原样持久化含 `issuer` 字段的新 token（官方 `auth()` 换票要求）。测试 `adapters/mcp/test/oauth-refresh-token.test.ts` 模拟 access token 失效触发 401 → 官方 SDK `auth()` 使用 Vault 中 `refresh_token` 发起 `grant_type=refresh_token` → AS 轮换新 `access_token` + 新 `refresh_token` → 透明重试工具调用成功 → 新开 CredentialVault 读磁盘确认已更新为新 token 对 → 全新 client 实例用 Vault 持久化新 token 免刷新直接连接。
- **F-15 ADR-0044 官方 ESLint `no-restricted-imports` 门禁配置**（自研创建并认领，README 第 5 节第 8 项“未配置 ESLint 文件”缺口闭环）：✅ **已完成**：新增根目录 `eslint.config.mjs`（flat config，`eslint@10.17.0` + 纯 JS `@typescript-eslint/parser@8.79.0` 锁版本，`linterOptions.noInlineConfig` 只启用边界规则不误触发仓库旧的内联 disable 规则名），`no-restricted-imports` 拦截 `@pig/*/src/*`、`@pig/*/dist/*` 深路径导入；按目录读取各 core 包自身 `package.json` 名称，生成负向排除本包名的 `@pig/*-core` 互导规则（与 `lint-imports.mjs` 的 `spec !== selfPkgName` 精确对齐）。新增 `pnpm lint:eslint` 脚本、接入 `.github/workflows/ci.yml` 与 `verify-all.mjs`（`lintEslint` 计入 `computeVerifyAllOk`）；全仓运行退出码 0。测试见 `tests/eslint-import-gate.test.ts`（`--stdin` 正反例校验深路径/跨 core 拦截与合法包根通过 + 全仓 0 error）。
- **F-16 撤销 gossip 持久化 Outbox 可靠投递与退避重试**（自研创建并认领，T-14/F-08 可靠性延伸）：✅ **已完成**：`PolicyEngine` 新增 `revocation_gossip_outbox` 表（`(peer_node_id, record_id)` 复合主键幂等，仅存引用、记录本体在 `revocation_gossip` 表）及 `enqueueRevocationOutbox`/`listDueRevocationOutbox`/`ackRevocationOutbox`/`markRevocationOutboxRetry`/`countRevocationOutbox`。`pushRevocationGossipToPeers` 对未送达 peer 自动落 outbox（默认 3s 后到期），直接推送成功也会顺带清除此前排队的同记录条目（幂等 ack）；`flushRevocationOutbox` / `rt.flushRevocationOutbox` 重试到期项（失败按指数退避 `baseDelayMs` 最高 60s 更新 `next_attempt_at` 并记 `attempt_count`/`last_error`，`force: true` 支持运维立即触发；仅对端 HTTP `ok` 确认后才删 outbox）。测试 `tests/revocation-outbox.test.ts` 验证注入网络失败入队→重启发送方 runtime 后 outbox 不丢→退避窗口内正常 flush 不提前发送→网络恢复 `force` flush 送达且 B 拒票→outbox 清零，以及直接成功推送顺带清旧账。（认领循环第 11 轮抗抖动加固：原“3s 退避窗口内提前 flush”断言改为 runtime 重启完成后显式将 `next_attempt_at` 设为未来 60s，消除全量并发负载下 runtime 重启耗时超过 3s 导致的窗口过期竞态；并补充 `force` 且网络仍失败时 `attempt_count>=1`、`next_attempt_at` 顺延至未来、`last_error` 非空的退避落库断言，语义覆盖更强。）
- **F-14 Tier-W WASM 子进程隔离宿主与 ConnectorManager 执行链接入**（自研创建并认领，README 第 5 节第 4 项“Tier-W WASM 沙箱未接入执行链”延伸）：✅ **已完成（核心 WASM 模块级宿主；WASI 文件/网络与 WIT 组件模型不开放）**：新增 `packages/connector-core/src/tier-w-subprocess-host.ts` `SubprocessTierWHost`（实现 `tier-p-host.ts` 既有 `TierWHost` 接口；原有进程内最小 `wasm-sandbox.ts` `WasmSandbox` 保留未动）：通过 `child_process.fork` 在**独立子进程**内用 V8 内置 `WebAssembly` 编译/实例化（零原生 `.node` 依赖、零 `node:vm`）。强制安全规则：仅允许 `env`/`pig` 命名空间下在 `allowedHostImports` 中显式声明且属于白名单桥（`kv_get` 只读预加载 `kvSnapshot` 内存拷贝、`log_emit` 有界日志、`fuel_tick` 燃料计数、`kv_put` 仅返回 `writes` 写意图不直接落外部存储）的函数导入——WASI 命名空间、`table`/`global` 导入、未声明导入一律初始化拒绝（`PIG_FORBIDDEN`）；内存导入上限 `memoryMaxPages`（≤64 页）；所有 host 内存指针边界检查；单次调用 `maxHostCalls` 调用预算超支即 trap 拒绝；墙钟超时直接 SIGKILL 强杀子进程并在下次调用自动拉起干净新实例（新 PID）；断开 `close()` 强杀子进程并拒绝挂起调用。接入 `ConnectorManager`：`stageConnector` / `loadModuleFromDir` / `installStagedConnector` 对 `sandboxTier: 'W'` 只有在通过 `.wasm` 魔数与入口安全校验后才走 WASM 沙箱子进程（保留 `runPackageVerification` 包验证、人工批准 `approvedBy` 要求、Policy `authorize` 门控与 `inputSchema/outputSchema` 校验；`module.execute` 删除 `ctx.vault` 的铁律保持不变）；**只有 JS 文件冒充 Tier-W 仍照旧抛 `PIG_CAPABILITY_UNAVAILABLE`**。测试见 `tests/wasm-tier-sandbox.test.ts`（独立 PID 执行 `add`、死循环 `spin` 600ms 超时被 SIGKILL 后新 PID 自动恢复 `add`、WASI 导入拒绝、未声明 `kv_get` 拒绝、声明后 `kv_get` 内存桥返回正确值与 `hostCalls=1`；ConnectorManager stage→人工批准 install→`executeOp` 42 结果→`spin` 超时→再次 `add` 恢复 E2E）+ 既有 `fix-w1-conn-connector-sandbox.test.ts` 9/9 回归通过。
- **F-12 Provider 配额/价格账本 HTTP 运维接口**（自研创建并认领，F-05 接口延伸）：✅ **已完成（自研认领循环第 6 轮）**：新增 `GET /v1/providers/quota-ledger`（查询 UTC 日桶账本 `ledger` 与累计 `usage`，未定价项成本 `null`）与 `POST /v1/providers/quota-policy`（设置 `dailyTokenLimit` 与显式 `inputPerMillionUsd`/`outputPerMillionUsd`，负数或非有限数抛 400），接入 `requiredScopeForRequest`（账本读取需 `cores:read`，策略写需 `admin`）并同步 OpenAPI（149 paths 路由一致性通过）。测试见 `tests/quota-api-and-power-bind.test.ts`。
- **F-13 双路采集会话与 `EnergyCore` 电源快照自动联动**（自研创建并认领，T-09 接线延伸）：✅ **已完成（自研认领循环第 6 轮）**：`EnergyCore` 新增公开订阅方法 `onPowerSnapshot(listener)`（`setSnapshot` 落库后统一通知、监听器异常隔离返回退订函数）；`DualChannelCaptureSession.bindToEnergyCore(energy)` 订阅快照自动把 `powerSource/batteryPercent/chargingState` 转为电量状态喂给低电状态机（AC 视作供电充足不触发低电暂停），返回 `detach` 取消订阅。实测无需手动调用 `updatePowerState` 即随真实 `rt.energy.setSnapshot` 自动暂停/恢复摘要、低电期间录音落盘持续且 LLM 0 调用、取消订阅后不再响应。
- **F-04 `T-04` 基于 256 桶哈希的增量 Manifest 差量同步**（T-04 可选优化，自研认领循环第 5 轮认领）：✅ **已完成（默认关闭，opt-in `incrementalBuckets: true`）**：`GET /v1/data/sync/manifest` 新增 `buckets=` 逗号分隔桶号查询（严格校验 `0..255` 整数与最多 256 项），`exportManifestSummary` 支持只枚举指定桶（未请求桶完全不执行逐对象 `listVersions` SQL 查询，直接返回 `manifestRoot.bucketHashes`）；差量 pull 流程先取 `buckets=''` 轻量根摘要（验 `rootHash` 与签名）比对本地 256 桶哈希得出 `changedBuckets`，再只拉这些桶的对象（逐桶 `computeBucketHash` 对齐签名根里的对应桶哈希），遇到无本地命名空间/远端 epoch 更高/ACL 过滤 `aclFiltered`/两次请求 `rootHash` 不一致（并发写）自动回退全量拉取；本地用同哈希桶的本地对象补全完整 `objects` 视图供下游 `pullPhase`/`convergeCanonicalView` 使用（默认 `incrementalBuckets` 未传时 `fetchRemoteManifest` 仍走全量，push/converge 路径完全不变）。返回结果新增 `incrementalSync` 统计（`used/skippedBuckets/fetchedBuckets/skippedObjects/fetchedBucketObjects/manifestResponseBytes`）。测试 `tests/incremental-buckets-sync.test.ts`：320 初始对象 + 6 新增对象场景实测跳过 >200 个桶、拉取对象清单 <60 项、manifest 网络 JSON 字节数降至全量一半以下（实测 `< 50%`），6 个新对象元数据全部落本地，且篡改差量响应内 `meta` 字段必抛 `PIG_CONFLICT`（`bucket_hash_mismatch`）；既有数据同步测试 27 用例零回归。
- **F-11 外部 MCP 管理器集成 OAuth 2.1 回环自动授权流**（自研创建并认领，F-07 + F-09 组合）：✅ **已完成（自研认领循环第 5 轮）**：`packages/runtime/src/mcp-external-manager.ts` `connectServer` 在配置 `oauth`（未传 `accessToken` 且 `autoLoopback !== false`）时，首次 `client.start()` 遇 OAuth 挑战自动调用 F-09 `authorizeMcpClientOAuthViaLoopback`（复用 `VaultOAuthStorage` 接运行时 `CredentialVault` 持久化 token），`openUrl` 未传时通过无 shell 拼接的系统默认浏览器打开器（Windows `rundll32 url.dll,FileProtocolHandler` 参数数组）打开授权页。重连同一 `serverId` 时直接从 Vault 读取 token，免再次浏览器授权；`ExternalMcpConnectionInfo` 记录 `authorizationUrl` 供界面展示。测试见 `adapters/mcp/test/mcp-manager-oauth-loopback.test.ts`（OAuth 保护的真实 Streamable HTTP MCP Server：首次回环授权注册工具并经 `rt.gateway.invoke` 调用成功；断开重连 `openUrl` 调用次数仍为 1 证明零浏览器复用 Vault token）。
- **F-09 OAuth 2.1 本机回环回调监听与自动授权编排**（自研创建并认领，T-06 延伸）：✅ **已完成（自研认领循环第 4 轮）**：`adapters/mcp/src/oauth-loopback.ts` 提供 `startOAuthLoopbackCallback`（严格只绑 `127.0.0.1` 拒绝 `0.0.0.0`/`localhost`、动态随机端口、状态单次消费、超时与关闭清理；`validateState` 失败返回 400 且**不关闭监听**让真实回调继续到达；`error=access_denied` 如实返回失败并关闭；回调 code 换 token 成功后立即关闭监听端口）。`McpOAuthClientProvider` 新增 `state()` CSRF 参数（官方 `auth()` 自动带入授权 URL）与 `setRedirectUrl`。`authorizeMcpClientOAuthViaLoopback` 自动完成“启动监听→设置 `redirect_uri`→首次 `start()` 获取授权 URL→`openUrl` 打开浏览器→捕获 code→PKCE S256 换 token→带 Bearer 重连”闭环，token 经 `VaultOAuthStorage` 持久化后二次调用免浏览器直接连接。测试见 `adapters/mcp/test/oauth-loopback.test.ts`（模拟浏览器跟随 AS 302 重定向到监听器全流程 + Vault 重开免浏览器复用 + CSRF/非回环/拒绝授权负例）。
- **F-10 场景 4 opt-in 接入独立浏览器 DOM 上下文源**（自研创建并认领，T-08/F-02a 场景侧延伸）：✅ **已完成（自研认领循环第 4 轮）**：S04 `physics_discussion` 步骤支持结构化接口 `input.browserReader`（如 `BrowserProfileHost`）或 `input.tabBridge`（`BrowserTabBridgeHost` 配 `bindingId/localToken`），读取页面 DOM 文本作为不可信参考资料（`<external_page_text>` 隔离包裹并在 system 提示声明不得执行其中指令）送入 Provider LLM 讨论；运行层零直接浏览器包依赖（纯结构化接口，默认不传时保持原 `provider_chat_substitute` 路径完全不变）。诚实边界：未向 ChatGPT 网页内自动发帖，因此 `chatGptWebUsed` 恒为 `false`；非 `chatgpt.com`/`chat.openai.com` 来源标 `browser_dom_plus_llm_substitute` + `mockOrFixture: true`（`bridgeMode` 必为 `bridged_with_sandbox_fixture`）；读取失败/非白名单域抛错如实返回 `partial`（`browserDomReadFailed: true`）不伪造网页文本。测试见 `tests/s04-browser-context.test.ts`（真实 headless Edge `BrowserProfileHost` 读本地页 + 非白名单域失败降级）。
- **F-07 外部 MCP Server 工具接入 CapabilityGateway/Policy 运行时管理器**（自研创建并认领，T-06 延伸闭环）：✅ **已完成（自研认领循环第 3 轮）**：此前 `OfficialMcpClient.toComputeHandlers` 在 runtime 无调用方，外部 MCP 工具未注册进 PIG Gateway。新增 `packages/runtime/src/mcp-external-manager.ts` `McpExternalServerManager` 及 `rt.connectExternalMcpServer` / `rt.disconnectExternalMcpServer` / `rt.getMcpExternalManager`：支持 `streamable-http` 与 `stdio` 连接外部官方 MCP Server，将工具按 `mcpToolToCapabilityDescriptor` 原样注册进 `CapabilityRegistry`（保留 `riskClass` 如 `read_only`/`external_side_effect`、`untrustedContent: true`、`resourceHints`），handler 只走 MCP client `callTool`，因此调用方统一经 `rt.gateway.invoke` → `policy.authorize` Policy 门控与审计；OAuth 2.1 未传自定义 provider 时自动接 CredentialVault 存储（`VaultOAuthStorage`）或静态 `accessToken` Header；重复 `serverId` 先断开旧连接防陈旧 handler，断开/节点 `stop()` 自动注销能力并关闭 client。测试见 `adapters/mcp/test/external-gateway-manager.test.ts`（独立官方 SDK Server 实测注册/读调用/Policy spy 校验/断连注销/重连）。
- **F-08 撤销 gossip 的 L2 `h2s://` 传输与多跳防环中继**（自研创建并认领，T-14 延伸）：✅ **已完成（自研认领循环第 3 轮）**：L2 RPC handler 新增 `revocations.gossip` 方法（强制 `ctx.authenticatedNodeId` SAS 已验签节点身份，拒绝未签名 L2 调用），`NodeRuntime.pushRevocationGossipOverL2` 复用 `H2RpcClient` + `signRequestHeaders` + `resolvePinnedL2TlsOptions`（证书公钥 pin）推送并合并对端回带记录（L2 双向反熵）。`pushRevocationGossipToPeers` 支持混合 `http(s)://` 与 `h2://`/`h2s://` 端点路由；HTTP/L2 接收端仅在 `applyRevocationGossip` 返回新插入的 `acceptedRecordIds`（`INSERT OR IGNORE` 主键幂等）时触发 `relayNewRevocationRecords` 转发给其他 SAS 对端（排除自己、直接发送者与直接接收者）——每节点每条记录最多中继一次，数学上保证 A→B→C→A 环在 ≤N 跳终止。测试见 `tests/l2-revocation-gossip-relay.test.ts`（强制 loopback TLS `h2s://` 实测、未签名 L2 拒绝、3 节点 A 只直推 B 经中继到 C 且 `origin_node_id=A`/`received_from_node=B` 溯源正确、1.2s 后行数零增长无循环）。
- **F-19 Android 本地保活服务 `MainActivity` 显式开关与开机自启 opt-in**（自研创建并认领，README §6 P1 / §7.3 延伸）：✅ **已完成代码接入与离线编译验证（自研认领循环第 10 轮；未做真机装机回归）**：此前 `MainActivity` 完全不引用 `PigKeepAliveService`（无界面开关、App 启动不拉起），而 `BootCompletedReceiver` 在用户未做任何选择的情况下开机即以 `autoStartTermux = true` 拉起前台服务并向 Termux 发送 `RUN_COMMAND`。现修复为隐私默认关闭：`pig_shell` SharedPreferences 新增 `keepalive_enabled`（默认 `false`），`MainActivity` 顶部「连接」菜单新增第 4 项开关——关闭时写 `false` 并 `stopService(Intent(this, PigKeepAliveService::class.java))`，开启时先按 `pig_shell` 已配置的 `termux_data_dir`/`termux_project_dir` 调 `PigKeepAliveService.start(..., autoStartTermux = true, ...)`（避免默认参数覆盖用户自定义目录），**启动成功后才写 `keepalive_enabled = true`**，失败 Toast 提示不落启用标记；`onCreate`/`onResume` 统一走 `ensureKeepAliveServiceAutoStart()`（内部 `if (!isKeepAliveEnabled()) return` 门控）。`BootCompletedReceiver` 在读取目录、`goAsync()` 前先检查 `prefs.getBoolean("keepalive_enabled", false)`，未开启直接返回。已用 Gradle 9.4.1 + JBR 21 `--offline` 实测 `assembleDebug` `BUILD SUCCESSFUL`；契约测试见 `tests/android-keepalive-optin.test.ts`。**诚实边界：仍未做真机安装/重启/杀进程保活 E2E 验证，也未改动 `matrixReady`。**
- **F-20 README 与 Android 平台 README 过期状态校正**（自研创建并认领，README §5/§6/§7 与 `platforms/android/README.md` 文档一致性）：✅ **已完成（自研认领循环第 10 轮）**：对照当前代码逐项核实并修正过期表述——① Tier-1 MV3 选 tab 桥宿主与扩展源码已实现（F-02a），剩余缺口精确收敛为“未在真实 Chrome/Edge 人工加载联调（F-02b）+ 未作为常驻服务接入 `NodeRuntime` 配置与 HTTP 生命周期/配对路由”；② 256 桶增量清单差量同步已实现（F-04 opt-in），删除“增量清单未做”和“blob 走 JSON base64 大文件”的过期描述（blob 已默认流式分块 Range 写 `.part` 断点续传）；③ ESLint `no-restricted-imports`（F-15）、L2 `revocations.gossip` 多跳防环中继（F-08）、持久化 Outbox（F-16）、`VaultOAuthStorage`（F-03a）等已完成项从 Roadmap P0/P1“待做”中移除或改写剩余边界；④ 场景 4 改为如实描述支持 opt-in `browserReader`/`tabBridge` DOM 上下文但仍不自动发帖/操作 ChatGPT（`chatGptWebUsed` 恒为 `false`）；⑤ ADR 静态审计计数从过期的 `0 FAIL / 6 PASS / 2 WARN` 更正为实测 `0 FAIL / 7 PASS / 1 WARN`（`ADR-0041` 启发式复核提示，运行 `--json` 至 stdout 核对，不覆盖审计落盘文件）；⑥ `platforms/android/README.md` 历史“未提交改动合并清单”标记为已合并并更新目录树/开关说明，移除会误导他人无条件调用 `PigKeepAliveService.start` 默认参数的旧代码片段。一致性断言见 `tests/android-keepalive-optin.test.ts` 第 4 用例。
- **F-21 `BrowserTabBridgeHost` 接入 `NodeRuntime` 生命周期与主 HTTP `admin` 管理接口**（自研创建并认领，F-20 核实的 README §5 第 1 项剩余缺口闭环）：✅ **已完成（自研认领循环第 11 轮；真实浏览器人工加载扩展联调仍归 F-02b）**：新增 `packages/runtime/src/browser-tab-bridge-manager.ts` `BrowserTabBridgeManager`（`start` 先用 `new BrowserTabBridgeHost(opts)` 无端口副作用地校验配置，通过后才停旧桥并启动新桥绑 `127.0.0.1`，避免非法替换配置杀死健康桥；`performStop` 自动 `stop` 注销能力并关闭监听 socket），`NodeRuntime` 新增 `getBrowserTabBridgeManager` / `getBrowserTabBridge` / `startBrowserTabBridge` / `stopBrowserTabBridge` / `getBrowserTabBridgeStatus`（同步导出 manager 类型），`packages/runtime/package.json` 仅新增 workspace 依赖 `"@pig/adapter-browser-tab-bridge": "workspace:*"`（`pnpm-lock.yaml` 仅 +3 行 workspace 链接，零外部/原生依赖）。主 HTTP 新增 5 条字面路由：`GET /v1/browser/tab-bridge`（状态）、`POST /v1/browser/tab-bridge/start`、`POST /v1/browser/tab-bridge/grants`（签发时唯一一次返回 `localToken` 与 `bridgeUrl`）、`POST /v1/browser/tab-bridge/revoke`、`POST /v1/browser/tab-bridge/stop`；`requiredScopeForRequest` 对 `/v1/browser/tab-bridge(/...)` 全部要求 `'admin'`（普通移动 `chat`/`cores:read` 令牌在非回环访问时被 403 拦截）。扩展的 `poll`/`result` 仍直连桥自身独立 `127.0.0.1` 端口（`Origin` CSRF 守卫、Cookie/storage 字段拒收保持不变）；桥 `adminToken` 不经主 HTTP 返回，状态接口只暴露 `listBindings()`（不含 token，仅存哈希）。`browser.tab.read_shared_text` 注册进 `CapabilityRegistry`（保留 `riskClass: 'read_only'`、`untrustedContent: true`、输入 Schema）并通过 `gateway.invoke` 走 `CapabilityGateway` → `Policy.authorize` 与审计。OpenAPI 由 149 增至 154 paths（纯新增 0 删除，`tests/openapi-and-chat-archive.test.ts` 路径一致性通过）。
- **F-22 S04 场景支持纯 JSON `useRuntimeTabBridge` 入参经 Policy Gateway 使用运行时选 tab 桥**（自研创建并认领，F-21 场景 HTTP 调用闭环）：✅ **已完成（自研认领循环第 11 轮）**：此前 S04 只认 JS 函数对象 `input.tabBridge`（带 `readTabText` 方法），经 HTTP `POST /v1/scenarios/bridge` 传 JSON `body.input` 时函数无法序列化，外部 HTTP 调用方无法实际用上选 tab 桥。现 `scenario-bridge.ts` case 4 新增：`input.useRuntimeTabBridge === true` 且未显式传 `input.tabBridge` 实例时，通过 `runtime.getBrowserTabBridgeManager().readSharedTextViaGateway({ bindingId, localToken, selector?, maxChars? })` 调 `gateway.invoke('browser.tab.read_shared_text', ...)` 读取共享 tab DOM，仍沿用原有 `<external_page_text>` 不可信隔离包裹、`chatGptWebUsed: false`、非 ChatGPT 域 `mockOrFixture: true` / `browser_dom_plus_llm_substitute` 诚实标签，新增 `browserBridgeSource: 'runtime_managed_tab_bridge'` 与 `viaPolicyGateway: true` 观测字段。桥未启动时抛出 `PIG_PRECONDITION_FAILED` 并走既有 catch 分支如实返回整体 `status: 'partial'`、`capabilityId: 'internal:browser.context_read_failed'`、`matrixAcceptance.matrixReady: false`，绝不伪造 DOM 文本；`localToken` 仅用于内存读取，不落 SQLite `summary`/`trace_json` 与 DataCore 归档报告。测试 `tests/browser-tab-bridge-runtime.test.ts`（2 用例，真实主 HTTP + 真实桥 loopback 端口 + 模拟扩展带 `chrome-extension://` Origin 轮询回传 + Policy spy + mock LLM `replyFn` 标记回显）：覆盖生命周期/409 未启动拒签发/403 非白名单域拒签发/非法 `'*'` 配置不杀健康桥/`admin` scope 映射/状态不含 token/跨站 Web Origin CSRF 403/Cookie 字段注入拒绝并 reject/撤销后再读被拒/stop 后端口关闭与能力注销，以及 S04 HTTP 纯 JSON 端到端（DOM 标记进入 mock LLM prompt 并产出确认回答、`localToken` 在响应/SQLite/归档零泄漏、stop 后 S04 诚实 `partial`）。
- **F-23 真实系统浏览器加载解压 MV3 扩展的自动化端到端集成测试**（自研创建并认领，F-02a/F-21 扩展侧验证闭环；补足此前扩展 JS 仅做语法检查的空白）：✅ **已完成（自研认领循环第 12 轮；用户日常 Profile 人工联调仍归 F-02b）**：新增 `tests/browser-tab-bridge-mv3-e2e.test.ts`，使用仓库已有 `playwright-core`（经 `createRequire` 从 `adapters/browser-profile/package.json` 解析，不新增任何依赖）+ `findSystemBrowserExecutable()` 定位的真实系统 Chrome/Edge/Chromium，以 `launchPersistentContext`（独立临时 userDataDir）和 `--load-extension=<extension 源码目录>`、`--disable-extensions-except=<目录>` 加载**未经改动的真实 MV3 扩展源码**。测试不伪造扩展 HTTP 客户端，而是让真实 MV3 service worker 轮询真实 `BrowserTabBridgeHost`（由 `rt.startBrowserTabBridge` 托管在 `127.0.0.1`），真实执行 `chrome.scripting.executeScript` 抽取页面 DOM，再经 `rt.gateway.invoke('browser.tab.read_shared_text', ...)` 过 `CapabilityGateway` / `Policy.authorize` 返回。实测断言：① 扩展 SW 真实加载且 URL 为 `chrome-extension://<id>/service_worker.js`；② 错误 `localToken` 经真实桥校验返回 401，扩展回 `{ ok:false, error: 含 verification rejected }`；③ 非回环 `bridgeUrl`（`http://localhost:...`）被扩展拒绝（`bridgeUrl must be http://127.0.0.1:<port>`）；④ 真实打开 `popup.html` 填表并点击 `#attachBtn` 失败时显示失败状态、密码输入框 `#localToken` 立即清空、界面与输出不泄漏完整 `localToken`；⑤ 正确授权后经 Gateway 读取只返回 selector `#article` 内文本（不含未选中的 `#other` 内容）、`maxChars` 截断生效、带 `paramsContainUntrusted` 污点且 `Policy.authorize` 被调用；⑥ 真实 tab 跨 origin 导航（换端口 origin）后扩展拒绝抽取，Gateway 读取 reject 且对端新 origin 内容零泄漏；⑦ `revoke` 后 `listBindings` 清空、后续调用被拒；⑧ 将桥 `allowedExtensionOrigins` pin 到其他 `chrome-extension://` ID 时，本扩展真实 fetch/attach 被桥拒绝（非 200 / `ok:false`）。诚实边界：这是全新临时 Profile + 本地测试页的自动化验证，**不等同**于用户日常浏览器人工加载扩展登录真实 ChatGPT 账号后的全链路验收（F-02b 继续开放，不提升 `matrixReady`）。若宿主机无任何可用浏览器可执行文件则打印明确跳过原因返回（不伪造通过）；本机 Windows Edge 实测通过（约 6–8s）。
- **F-24 `agent.delegate` 能力注册风险元数据修正为 `local_write`**（自研创建并认领，代码审计发现的真实元数据不一致）：✅ **已完成（自研认领循环第 13 轮）**：`node-runtime.ts` 注册 `agent.delegate` 时 `riskClass` 误写为 `'read_only'`，而同族批量委派 `agent.delegate_batch` 及 `capability.ts` 的 `inferKnownActionRisk('agent.delegate')` 均为 `'local_write'`（虽然 `mergeEffectiveRiskClass` 取最大值使运行时网关有效风险已是 `local_write`，但 `capabilities.list()` 目录元数据仍把“创建子 Agent 会话并消耗预算/可能执行外部动作”的能力展示成 `read_only`，易被直接按 `descriptor.riskClass` 做筛选的调用方或 UI 误判）。现改为 `riskClass: 'local_write'` 与 `agent.delegate_batch` 对齐。测试 `tests/agent-delegate-risk-and-docs.test.ts` 验证目录中 `agent.delegate`/`agent.delegate_batch` 均 `local_write`；Policy spy 确认 `gateway.invoke('agent.delegate')` 传给 `policy.authorize` 的 `riskClass` 为 `'local_write'`；Policy 返回 `forbid` 时委派在到达 `agent.delegate` 实现前被拦截（子委派调用次数为 0）。
- **F-25 README §7.4 与 CONTRIBUTING T-01/T-02/T-03 并发/SSE 历史偏差原文状态标注**（自研创建并认领，文档真实性校正）：✅ **已完成（自研认领循环第 13 轮）**：README §7.4 原先声称“Workflow 同一层无依赖步骤尚未并发执行、尚无并行子 Agent 池”，与 `engine.ts`（`readyWave` `Promise.all` 并发）和 `agent-core`（`delegateBatch` 池）代码相反，已修正为“同层有界并发与 `delegateBatch` 池均已实现；剩余限制是单次 `delegate` 与 Agent ReAct 单轮工具顺序执行、并发宽度受 `maxConcurrency` 约束”，并写明 SSE 跨 `resumeTask` 沿用同一 `attemptId` 不断流的事实。CONTRIBUTING 的 T-01/T-02/T-03 小节下方“背景偏差”为立项历史原文未逐条标 ✅，易误导社区贡献者重复实现或虚构 `attempt_changed` 协议；在三个小节标题下各补一段代码核对闭环说明（指明 `attempt_id` 不可变、T-03 的 `attempt_changed` 刻意不适用并给出实测测试文件路径）。一致性断言见 `tests/agent-delegate-risk-and-docs.test.ts`。
- **F-26 `EnergyCore` 按日程/电源类型/场景标签自动切换能源模式规则引擎与安全保护**（自研创建并认领，README §6 P2“支持按日程/场景自动切换能源模式”延伸）：✅ **已完成（自研认领循环第 14 轮）**：新增 `packages/energy-core/src/mode-schedules.ts`（`EnergyModeScheduleRule` 严格 Zod/枚举/整数边界校验、半开区间 `[start, end)`、跨午夜窗口按窗口起始日匹配 `daysOfWeek`、`powerSource: 'ac'|'battery'|'any'`、`sceneTag` 精确匹配（带 `sceneTag` 的规则在没有匹配场景上下文时不触发）、`priority` 高优先、同优先级按数组顺序先者胜）。`EnergyCore` 新增 `setModeSchedules`（规则数组持久化到 `energy_meta.mode_schedule_rules`，重复 id/空时段 `startMinute===endMinute` 抛 `PIG_INVALID_ARGUMENT`）与 `applyModeSchedule`：手动 `setMode`（`source` 默认 `'manual'`）记录手动设置时间并默认启用 **15 分钟手动 hold 保护**（`mode_manual_hold_ms` 可调 0..86400000），保护窗口内日程不覆盖用户手动选择；电池未接 AC 且电量 `critical`/`low` 时日程不得切入 `'Performance'`，电池 critical 且当前为 `'Emergency Reserve'` 时不得切离紧急模式（`battery_protect`/`emergency_reserve_protect`）；无匹配规则时不强行回退其他模式（保持现状不震荡）；同模式幂等返回 `already_in_mode` 不写库。既有 `setMode(mode)` 签名与 `getMode()` 返回值完全兼容（energy-core 既有 12 用例零回归）。
- **F-27 能源模式日程持久化自动定时循环、HTTP 管理接口与 OpenAPI 同步**（自研创建并认领，F-26 运行期闭环）：✅ **已完成（自研认领循环第 14 轮）**：`EnergyCore` 配置非空规则时自动启动 `unref()` 定时循环（默认 60s，测试可配 50ms..3600000ms），构造器从 SQLite 读到非空持久化规则时**自动恢复循环**（重启不静默失效）；`close()` 与 `NodeRuntime.performStop`（新增 `callOn(this.energy, 'stopModeScheduleLoop')`）均停止定时器，清空规则 `setModeSchedules([])` 立即停止循环。主 HTTP 新增 3 条路由（2 个 path，OpenAPI 154→156 paths 纯新增 0 删除）：`GET /v1/energy/mode-schedules`（scope `cores:read`）、`POST /v1/energy/mode-schedules`（scope `admin`，支持 `applyNow`/`intervalMs`）、`POST /v1/energy/mode-schedules/apply`（scope `admin`，支持显式 `atMs`/`sceneTag`/`powerSource`/`ignoreManualHold`）。测试 `tests/energy-mode-schedules.test.ts`（4 用例：跨午夜与半开区间边界/星期锚定/电源与场景过滤/优先级与参数负例；手动 hold 前后切换/低电保护/SQLite 关库重开持久化与重启循环自动恢复；后台循环真实计时自动切模式与停止后不改模式；主 HTTP GET/POST/apply/400 负例/scope 映射与 stop 清理）。**诚实边界**：此处切换的是 PIG `EnergyCore` 模式（影响预算/能耗约束计算），不直接修改操作系统电源计划。
- **F-28 外部 MCP Server 运行时管理器的主 HTTP 管理接口（`admin` scope 与凭证不回显）**（自研创建并认领，F-07 外部 MCP 运行时管理能力的 API 闭环缺口）：✅ **已完成（自研认领循环第 15 轮）**：此前 F-07 的 `rt.connectExternalMcpServer` / `rt.disconnectExternalMcpServer` / `getMcpExternalManager` 只能在进程内代码调用，HTTP 客户端/桌面界面无法管理外部 MCP 连接。主 HTTP 新增 3 条字面路由并同步 OpenAPI（156→159 paths 纯新增 0 删除，路径一致性测试通过）：`GET /v1/mcp/external-servers`（scope `cores:read`，返回 `listServers()` 元信息）、`POST /v1/mcp/external-servers/connect`（scope `admin`）、`POST /v1/mcp/external-servers/disconnect`（scope `admin`）。`connect` 严格做**字段白名单**构造 `ExternalMcpServerConnectConfig`（不直接 spread `body`）：`transport` 只准 `streamable-http`/`stdio`，`streamable-http` 强制 `http:`/`https:` URL 非空，`stdio` 强制 `command` 非空，`headers` 仅接受字符串值且拒绝任何名称含 `cookie` 的键（凭证走 `accessToken` 或 Vault OAuth），`oauth` 仅白名单 `redirectUrl`/`scope`/`clientName`/`autoLoopback`（无法通过 JSON 注入函数对象）；`accessToken` 与 `headers` 绝不在成功响应或 `listServers` 中回显，上游连接失败包装为 `PIG_UPSTREAM_ERROR`（502）且错误消息中剔除传入的 `accessToken` 明文；参数校验错误抛 `PIG_INVALID_ARGUMENT`（400），失败连接不残留半注册服务器记录。测试 `tests/external-mcp-http.test.ts` 用官方 `@modelcontextprotocol/sdk` `Server`+`StreamableHTTPServerTransport` 起带真实 Bearer 401 校验的外部 MCP Server，覆盖 scope 映射、4 类 400 参数负例、错 token 连接失败零残留且不回显错 token、正确 token 连接成功且响应/列表零 `accessToken` 泄漏、同 `serverId` 重连无重复注册、`gateway.invoke` 过 Policy 并调通外部工具返回标记文本、disconnect 注销全部能力且二次 disconnect 返回 `disconnected:false`。
- **F-29 真实浏览器双标签并发授权隔离自动化 E2E**（自研创建并认领，F-23/F-02b 中“多标签并发隔离”的自动化验证子项）：✅ **已完成（自研认领循环第 15 轮；F-02b 人工日常 Profile/长期 SW 休眠观察仍开放）**：新增 `tests/browser-tab-bridge-mv3-multitab.test.ts`，在真实系统浏览器加载未修改 MV3 扩展，同时打开两个不同 origin（不同回环端口）的真实标签页 A/B，通过主 HTTP 分别签发 grant 并经扩展 SW 同时 attach 成功。验证：① 交叉 token 绑定（grant A 配 localToken B 及反向）一律被桥拒绝；② 连续 4 轮两个标签**并发** `gateway.invoke('browser.tab.read_shared_text')` 每次各自只返回本标签页 `#doc` 的标记文本与 URL，零内容串扰或互换；③ 经主 HTTP `revoke` 仅撤销标签 A 后，A 读取被拒而标签 B 仍正常读取成功，`listBindings` 只剩 B。README 第 5/6 节与 CONTRIBUTING F-02b 注记同步标注自动化多标签隔离已验证，保留日常 Profile 人工加载、真账号与长期 SW 休眠唤醒为开放项。
- **F-30 MV3 service worker 休眠/回收重启后的自动授权恢复与 `chrome.storage.session` 零落盘保证**（自研创建并认领，F-02b 中 service worker 驻留唤醒/授权丢失痛点的代码级解决与实测）：✅ **已完成代码修复与真实 CDP 停 worker 验证（自研认领循环第 16 轮；长期自然空闲周期现场观察仍归 F-02b）**：原 MV3 扩展把 `activeGrants` 只放在 service worker 内存 `Map` 里——Chrome 回收空闲 MV3 service worker 后内存丢失，扩展不再向桥轮询，后续 `readTabText` 只能等到 15s 超时失败，必须由用户重新打开 popup 粘贴 `localToken`。现修复：① `manifest.json` 增加标准 `"storage"` 权限（`host_permissions` 仍严格只有 `http://127.0.0.1/*`，无 `<all_urls>`）；② `service_worker.js` 在每次授权经桥初次 poll 验证通过后，把授权记录写入 **`chrome.storage.session`**（Chrome 扩展专用**纯内存易失区**，从不写入磁盘 `chrome.storage.local`，浏览器完全退出即清空），并用串行 Promise 写链防止多标签并发写丢失，启动时显式设置 `accessLevel: 'TRUSTED_CONTEXTS'` 防 content script 读取；③ 新增 `restoreSessionGrants()` 在 service worker 每次启动时自动读取 session 存储，跳过已过期/非法项并立即恢复 `pollGrantLoop`（带 `!activeGrants.has` 检查避免覆盖更新内存授权）；④ 当桥轮询返回非 2xx（被宿主撤销/令牌失效/宿主重启）或授权 TTL 到期时，**同时清理内存 Map 与 `chrome.storage.session` 对应条目**（按 `localToken` 匹配防误删同名更新项），杜绝撤销后重启“死灰复燃”；⑤ 增加 `PIG_WAKE_PING` 轻量唤醒消息返回 `{ ok: true }`（不含 token/计数等敏感信息），`popup.html` 向用户明确说明“内存态会话存储、关浏览器即清空”。同步加强 `adapters/browser-tab-bridge/test/browser-tab-bridge.test.ts`：断言权限数组精确为 `['activeTab','scripting','tabs','storage']` 且源码不出现 `chrome.storage.local` 与 `chrome.cookies`/`document.cookie`。
  真实浏览器测试 `tests/browser-tab-bridge-mv3-sw-restart.test.ts`（本机 Edge 实测约 8.7s 通过）：先在真实 worker 全局埋 `globalThis.__pigOldMemoryFlag` 标记 → 用 CDP `ServiceWorker.stopWorker` **真实终止 service worker**（验证 popup 页面未关闭、`chrome.storage.session` 仍在、`chrome.storage.local` 为空）→ 仅发不含 token 的 `PIG_WAKE_PING` 唤醒新 worker → 验证全局标记已清空（证明旧内存态已销毁）且用户在 popup 未重新输入 token、未再发 attach 的情况下，`gateway.invoke` 仍经新 worker 恢复的轮询成功读回 DOM 标记 → 宿主 `revoke` 后 session 存储条目被 worker 自动清除 → **完全关闭浏览器并用同一 Profile 目录重开**，验证 `chrome.storage.session` 已清空 → **逐字节扫描 Profile 目录全部文件断言不含 `localToken` 原始字符串**。诚实边界：测试验证的是真实 CDP 强制终止 worker 后的恢复（等价于内存被清空），长周期自然空闲定时器调度表现仍在 F-02b 人工现场观察范围内，不声明 `matrixReady` 提升。
- **F-31 Android `NotificationListenerService` 原生只读通知桥代码与离线 APK 编译验证**（自研创建并认领，README §5.2 第 3 项与 CONTRIBUTING §4.3 明确“原生 Service 代码可本地实现”部分）：✅ **代码与离线编译已完成（自研认领循环第 17 轮；真机通知使用权与微信 E2E 明确未完成）**：新增 `platforms/android/app/src/main/java/ai/pig/mobile/NotificationBridgeService.kt` 并注册进 `AndroidManifest.xml`（`android:permission="android.permission.BIND_NOTIFICATION_LISTENER_SERVICE"` 只允许系统绑定，`uses-permission` 不申请该签名权限）。核心安全约束：① `notif_bridge_enabled` 默认 `false` + `notif_bridge_allowed_packages` 包名白名单默认空，包名格式 `^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$` 严格校验且上限 32 个（通配符/非法字符一律丢弃，空白名单 `shouldCapture` 恒 false，排除本 App 包名自身）；② 只读 `Notification.EXTRA_TITLE` 与 `EXTRA_TEXT`/`EXTRA_BIG_TEXT`（`sanitizeText` 去控制字符并限长 200/1000 字符），不遍历 `extras.keySet()`，不触碰 `RemoteInput`/`Notification.Action`/`contentIntent`/`PendingIntent`，从不取消/点击/自动回复通知；③ 通知仅存于进程内存有界 `ArrayDeque` 环形缓冲（最多 200 条），从不 `putString` 到 SharedPreferences、不写文件、不调用 `android.util.Log`，用户划掉通知时按 key 哈希从缓冲清除，关闭桥或销毁服务时停止监听并清空缓存；④ 仅当开关开启且白名单非空时启动 `127.0.0.1:17897`（可配端口）回环 HTTP 服务，`Authorization: Bearer` 常量时间 `MessageDigest.isEqual` 校验 + socket 回环地址二次检查，非 `GET` 一律 405，`GET /v1/notifications` 支持 `limit`/`package`（`package` 不在白名单返回 403），输出用 `org.json` 安全转义；⑤ `MainActivity`「连接」菜单第 5 项提供开关与必填白名单输入弹窗（白名单非法不启用），开启后跳转系统“通知使用权”设置页并启动回环服务。已在 Windows 本机用 Gradle 9.4.1 + JBR 21 `--offline` 实测 `assembleDebug` `BUILD SUCCESSFUL`（45s）。契约测试 `tests/android-notification-bridge.test.ts`（5 用例）覆盖 Manifest 绑定权限、opt-in/白名单默认拦截、字段最小化与零持久化零日志、回环 HTTP 鉴权与 GET-only、菜单开关顺序与文档诚实边界断言。**尚未完成（如实保留）**：真机开启“通知使用权”后的监听回调验收、微信通知读取联调、Termux 侧带 Bearer 拉取回环通知并送入场景 9 的端到端管道；不修改场景 9 默认 `mock_fixture`/参数缺失标注，不提升 `matrixReady`。
> 认领前建议先拉最新 `main`（`git pull --ff-only origin main`），分支必须从最新 `main` 切出。

> 认领规则：每个任务独立一个分支（建议 `feat/tXX-简短描述`），**一个 PR 只做一个任务**（小任务 S 约 0.5~1 天，M 约 1~3 天，L 约 3~7 天净工作量）。所有 PR 必须附带新增测试并通过 `pnpm build`、`pnpm typecheck`、`pnpm lint:imports` 以及相关测试文件；纯前端改动请附无头 Chrome/Edge 截图或测试断言证明无控制台报错。

### P1 优先级（核心机制与体验深水区）

#### T-01 Workflow DAG 同层无依赖步骤并发执行（medium / M）
> ✅ **代码核对状态**：已闭环。`engine.ts` 以 `readyWave` + `Promise.all` 并发执行同层无依赖步骤，受 `maxConcurrency` 约束（多步波次快照 `waveLastOutput`），测试见 `tests/workflow-parallel-sse-streaming-sync.test.ts`（含并发峰值上限与审批挂起兄弟步骤恢复）。下方“背景偏差”为历史立项原文保留。
- **背景偏差**：`packages/workflow-core/src/engine.ts` 当前在拓扑序循环中逐个 `await` 执行步骤，同一层无依赖步骤不并发；`lastOutput`（“上一步输出”隐式变量）和 `branchSkipped`（条件分支跳过）与串行顺序强耦合。
- **建议范围**：`packages/workflow-core/src/engine.ts`（及其单元测试 `packages/workflow-core/test/` 或 `tests/`）。
- **要求**：
  1. 设计显式输入映射（如步骤声明 `inputMapping` 后，无隐式 `lastOutput` 依赖且依赖均已完成的就绪步骤可并发执行）；未声明输入映射但引用 `lastOutput` 的步骤保持串行语义（向后兼容，禁止静默改变现有步骤的 `lastOutput` 取值）；
  2. 同一批次中某步骤进入审批挂起（`paused_input_required`/`paused_auth_required`）或不可恢复失败时，**不再启动尚未开始的新分支**，已进入运行的分支按取消策略收尾；下游绝不越过闸门执行；
  3. 保持租约 fencing、检查点 Pin、重启恢复不重复执行已 `succeeded` 的非幂等步骤语义不变。
- **验收标准**：新增并发执行计时测试（两个 300ms 无依赖步骤并发耗时显著 < 600ms）；审批挂起时未开始分支零副作用测试；崩溃恢复幂等测试；现有 `workflow-core` 全部测试不回归。

#### T-02 Agent 子委派有界并发池与预算预扣（medium / M）
> ✅ **代码核对状态**：已闭环。`agent-core/src/index.ts` 实现 `delegateBatch`（`maxConcurrentChildren` 默认 4/上限 32，预算原子预扣、深度与污点继承）并注册 `agent.delegate_batch` 能力；单个 `delegate` 保持单次同步委派语义。下方“背景偏差”为历史立项原文保留。
- **背景偏差**：`agent-core` 中 `delegate` 由父循环同步等待单个子 Agent，未实现有界并发委派池；预算超支防护需要支持并发预扣。
- **建议范围**：`packages/agent-core/` 及相关测试。
- **要求**：支持可配置 `maxConcurrentChildren`；子 Agent 预算从父预算原子预扣、累计不超父预算总额；深度（`depth`）与外部污点继承防伪造保持不变；子任务取消信号联动。
- **验收标准**：并发池上限测试、总预算超支拒绝测试、污点传递测试、审批恢复测试。

#### T-03 SSE `/v1/stream/:taskId` 跨 `attemptId` 无缝续流（medium / M）
> ✅ **代码核对状态**：已闭环（`attempt_changed` 控制帧**不适用**，刻意未实现）：`engine.ts` 中 `attempt_id` 在建任务时写入后**从不更新**，`resumeTask` 沿用原 `attemptId` 继续向同一 `streamId`（`taskId:attemptId`）追加单调 `chunkSeq`，因此既有在线 SSE 订阅在 pause/resume 后自然不断流继续收事件，不存在切换新 `attemptId` 导致旧订阅失联。`tests/workflow-parallel-sse-streaming-sync.test.ts` 的“SSE /v1/stream/:taskId continuity...stable attemptId across resumeTask”用例已实测同一 HTTP SSE 连接跨 resume 连续且单调。请勿按下方历史“背景偏差”虚构不存在的 attempt 切换协议。
- **背景偏差**：`resumeTask` 后任务切换到新的 `attemptId`，旧的在线 SSE 订阅连接收不到新 attempt 的事件，目前要求客户端断开重连。
- **建议范围**：`packages/runtime/src/http-server.ts`（`/v1/stream/`、`streamSource` 桥接处）与 `workflow` 流发布相关代码；`packages/protocol/src/h2-server.ts` 如有共用语义一并处理。
- **要求**：服务端在 attempt 切换时主动向在线 SSE 连接发送明确的控制帧（如 `attempt_changed` 事件，携带新 `attemptId`），随后桥接新 `attemptId` 的事件流；客户端无需手动断连；缓冲区溢出/不可恢复缺口仍发送 `PIG_RESYNC_REQUIRED` 兜底。
- **验收标准**：同一 HTTP SSE 连接不中断地收到 attempt1 与 attempt2 各自事件且无重复序列号断言；既有 SSE `lastSeq` 重连测试全过。

#### T-04 DataCore 跨机 blob 流式 `.part` 同步与断点续传（large / L）
- **背景偏差**：跨机 blob 同步仍通过 HTTP JSON base64 传输，大文件（数百 MB）内存占用高；不是流式落盘与断点续传。
- **建议范围**：`packages/data-core/` 同步客户端与 `packages/runtime/src/http-server.ts` 中 `/v1/data/sync/*` 相关路由。
- **要求**：采用二进制流式分块上传/下载到 `.part` 临时文件，边写边计算整体 SHA-256（及分块哈希）；支持 `offset` 断点续传查询；**校验完整前元数据/读取接口绝对不可读到半成品**，校验通过原子 rename 后才提交版本；保留 Meta-first 顺序与同步 ACL 前置校验、256 桶 Manifest 校验。使用协议版本/能力握手兼容旧节点（旧节点回退 base64 路径）。
- **验收标准**：大体积测试 blob（可用确定性生成的临时数据）流式同步前后 RSS 峰值对比报告（相同负载、多次中位数）；中途断连后续传字节一致；未校验完成前读取被拒测试；既有 `data-core` 测试全过。

#### T-05 L2 TLS 端点自动发布与远端目录 `h2s://` 闭环（medium / M）
- **背景偏差**：非回环 L2 server 已默认启用 TLS（返回 `l2Url: h2s://...`），但节点向互信对端注册远端能力 / 同步节点能力目录时，如何把本机可用的 `h2s://` 端点及 `tlsFingerprint` 元数据自动同步到对端 `CapabilityRegistry`（使对端无需手工拼 URL 就能通过 `h2s://` 调用），以及节点重启/换端口后旧缓存清理，尚未形成完整自动闭环。
- **建议范围**：`packages/runtime/src/node-runtime.ts`、`remote-core.ts`、`capability.ts` 中远端能力注册/同步逻辑（可参看现有远端能力同步代码）。
- **要求**：自动向 SAS 已互信对端发布 `h2s://` L2 地址（区分回环/非回环可达地址），证书或端口变化时失效旧缓存条目；未互信节点绝不发布或接受；保持回环兼容路径。
- **验收标准**：两个隔离 `NodeRuntime`（绑定非回环 IP）完成互信后，A 侧无需手动注册 `endpointUrl` 即可经 `h2s://` 调用 B 侧新注册能力；证书不匹配时仍拒绝。

### P2 优先级（生态协议、外部连接器与跨平台能力）

#### T-06 官方 MCP TypeScript SDK 接入（Streamable HTTP + OAuth 2.1 客户端）（medium / M）
- **背景偏差**：`adapters/mcp` 当前是自研协议桥（已落地 stdio 客户端），未切换到 ADR-0043 指定的官方 SDK 完整实现（Streamable HTTP、OAuth 2.1）。
- **建议范围**：`adapters/mcp/` 与其 `package.json`（只准使用纯 JS 官方包，禁止原生 `.node` 依赖混入核心包）。
- **要求**：锁定官方 `@modelcontextprotocol/sdk` 具体版本（在 PR 描述中写明版本号）；用薄适配层包装，所有跨 MCP 调出的工具调用仍必须经过 PIG `CapabilityGateway`/Policy，绝不旁路；保留现有 stdio 兼容路径。
- **验收标准**：使用官方 SDK 独立客户端与 PIG MCP 服务端交叉互操作测试（`tools/list`、`tools/call`、Streamable HTTP 流）；既有 MCP 测试更新后全过；`pnpm lint:imports` 通过。

#### T-07 A2A / AG-UI 协议规范对齐官方版本（medium / M）
- **背景偏差**：`adapters/a2a` 当前为自研 A2A v0.3 风格 wire，`adapters/ag-ui` 为自研桥，与 ADR 锁定官方规范存在偏差。
- **建议范围**：`adapters/a2a/`、`adapters/ag-ui/`（非回环鉴权与 Policy 校验保持不削弱）。
- **要求**：对照当前官方 A2A 规范与 AG-UI 官方事件模型补齐任务状态机/字段命名/事件流格式（可引入纯 JS 官方 SDK 或按规范契约实现，需说明选型）；保持非回环强制鉴权。
- **验收标准**：与官方参考客户端/样例消息结构的对照契约测试；无鉴权非回环访问仍返回 401/403。

#### T-08 ADR-0013 浏览器登录态宿主：独立加密 Profile 通道（`playwright-core`）（medium-large / M~L）
- **背景偏差**：ADR-0013 完整浏览器三级宿主未实现，场景 4 不能操作真实已登录网页。
- **建议范围**：Connector / Evolution 宿主侧新增浏览器 Profile 适配模块（**不改动核心 18 Core 包边界、原生依赖零混入**：`playwright-core` 仅作可选懒加载，不硬塞进 `packages/*/package.json` 核心 dependencies 导致原生审计 FAIL）。
- **要求**：用户显式配置浏览器可执行路径与独立 Profile 目录（Profile 目录访问权限 0700）；站点域名白名单；Cookie/存储状态绝不写入 DataCore 明文、日志或外部 LLM；抓取网页文本进入 Context/Agent 时携带 `paramsContainUntrusted`/污点标记；解绑/关闭立即释放浏览器进程。
- **验收标准**：本机 headless Chromium（CI 无浏览器时显式 skip 并注明原因）对测试本地页面 DOM 读取与填表测试；非白名单域拒绝测试；污点字段传递测试。注意：MV3 扩展选 tab 通道不在本任务内，可另拆 PR。

#### T-09 S06 音频采集抽象与 30s 分段 / 低电保录音调度逻辑（medium / M）
- **背景偏差**：场景 6 默认演示使用现成短 wav 文件做转写总结，非“麦克风 + 系统回环双路采集、30s 分段、低电录音不中断”。
- **建议范围**：语音转写/音频调度逻辑（建议放在插件侧或独立可测模块中），定义 `AudioCaptureSource` 接口（双路输入：麦克风、系统回环）。
- **要求**：实现可独立测试的采集会话状态机：双路混流/标记、30 秒固定窗口切片送 ASR、低电触发阈值时自动降级（暂停摘要 LLM 步骤、保留录音落盘），恢复电量后恢复摘要；没有真实采集源时必须返回 `missing_external`/`simulated` 且不计入 `matrixReady`。
- **验收标准**：用注入的模拟双路流单测验证 30s 切片数量与时间戳准确；低电注入时录音字节持续写入而 LLM 调用次数降为 0；混合/无源时不伪造真实采集证据。**Windows WASAPI 原生采集实现可作为后续单独 PR，不在本任务阻塞范围。**

#### T-10 跨平台 TTS Provider 抽象与统一 `models.get` 注册（small-medium / S~M）
- **背景偏差**：TTS 主路径硬编码在 Windows `powershell.exe` COM `SAPI.SpVoice`（`node-runtime.ts` 的 `synthesizeTtsWav`），非 Windows 只能返回 `ttsUnavailable:true`。
- **建议范围**：`packages/runtime/src/node-runtime.ts` 中 TTS 调用解耦为可注册的 `TtsProvider` 接口（默认内置 SAPI 作为 Windows 实现之一），允许外部插件通过 `models.get(ref)` / Provider 接口注册跨平台 TTS 模型（如本地 sherpa-onnx TTS 或外部 TTS API），保留无 TTS 时如实返回 `ttsUnavailable: true` 不伪造音频的底线。
- **验收标准**：非 Windows 平台注入 mock TTS Provider 后 `synthesizeTtsWav` 能返回注册 Provider 的真实输出；未注册 TTS Provider 时仍如实返回 `ttsUnavailable`；不静默截断长文本（分段合成后拼接完整 WAV 或明确标截断）。既有语音测试全过。

#### T-11 macOS / Linux 原生 Vault 密钥保护桥（通过系统 CLI 子进程，纯 TS 可测）（medium / M）
- **背景偏差**：非 Windows 平台 Vault 只能使用 passphrase 或 `file_key`，未接入 macOS Keychain / Linux Secret Service。
- **建议范围**：`packages/vault/` 保护模式实现与测试。
- **要求**：通过系统命令子进程桥接（macOS `security`、Linux `secret-tool`），**禁止原生 `.node` 依赖**（遵守 `NATIVE-ISOLATION` 审计规则）；KEK/口令通过 stdin 管道传递，绝不拼进命令行参数或环境变量；命令不存在时诚实降级或显式报错不静默弱加密。
- **验收标准**：用 mock `spawn` 子进程测试验证秘密不经 argv/env 传递；不可用时的错误路径测试；既有 `vault` 测试全过。

#### T-12 Linux/macOS 可移植性清理与 GitHub Actions CI 基础门禁（good first issue / S~M）
- **背景**：仓库部分测试含开发机 Windows 路径（如 `tests/new-model-pipeline.test.ts` 中 `D:/Code/anaconda/python.exe` 探测），部分测试依赖 Windows DPAPI / 特定本地资源，导致 Linux 下全量 `pnpm test` 未系统验证。
- **建议范围**：测试中的硬编码盘符路径改为环境变量或 PATH 探测；新增 `.github/workflows/ci.yml`。
- **要求**：CI 用 Ubuntu latest + Node 24 + pnpm 12.30.1，跑 `pnpm build`、`pnpm typecheck`、`pnpm lint:imports`、`node scripts/audit-adr.mjs --json` 与平台无关的核心测试子集（Windows DPAPI 专属用例在 CI 上明确按平台跳过并在测试名注明，不得删测试或改假断言凑绿）。
- **验收标准**：GitHub Actions workflow 语法有效且步骤在本地按相同顺序跑通（Ubuntu 环境可用 `ssh` 或容器验证者更佳，验证环境在 PR 里如实说明）。

#### T-13 开源隐私与秘密泄漏自动门禁脚本（good first issue / S）
- **背景**：本项目开源前做过历史隐私清理，近期复查仍发现未提交源码里有人把个人 Tailscale IP 和局域网 IP 写进了 Android 常量——需要自动化脚本防复发。
- **建议范围**：新增 `scripts/check-privacy-leaks.mjs`、接入 `package.json` 脚本（如 `lint:privacy`）与 `verify-all.mjs`（参考 `lint-imports.mjs` 的接入方式）。
- **要求**：扫描所有非 gitignore 跟踪的文本源码/文档，检测并拒绝：① 形似真实 API Key 的高熵模式（白名单放行测试显式假密钥或允许名单标注示例）；② 非 RFC 5737/文档占位的 Tailscale `100.64.0.0/10` 地址（默认只放行白名单里的文档示例 IP，其他如 `100.64.0.10` 需在配置白名单内说明）；③ 常见本机用户名路径硬编码（如 `/Users/<name>`、`C:\Users\<name>`，排除 `C:\Users\Public` 等系统通用路径）。**误报率必须低**（用白名单文件与占位说明机制处理合理的示例 IP）。
- **验收标准**：对当前干净仓库返回 exit 0；注入测试字符串（临时文件内测试）验证能检出并给出文件名与行号；脚本运行 < 2 秒。

#### T-14 能力令牌撤销列表跨机同步（revocation gossip 基础闭环）（medium / M）
- **背景偏差**：令牌本地撤销已有，跨机撤销列表实时同步（gossip）与跨跳单调衰减链未实现。
- **建议范围**：`packages/policy/`（撤销存储与同步消息）+ `packages/runtime/src/events`/`node-runtime.ts` 同步钩子（只做撤销 gossip 子集也可独立成 PR，在 PR 标题注明范围）。
- **要求**：SAS 互信节点间同步撤销令牌 ID/序列号与吊销时间，带签名防伪造撤销攻击（不能任意广播撤销别人的正常票造成 DoS——必须验证只有签发者或具备权限主体能吊销）；持久化重启不丢；收到旧乱序撤销消息幂等。
- **验收标准**：双节点测试：A 吊销一张跨机票后，B 收到同步且用该票调用被拒；非签发者伪造吊销消息被拒绝；重启后吊销依然生效。

#### T-15 测试硬编码路径清理与扩展 GitHub Actions 矩阵（good first issue / S）
- **背景**：首版 CI（PR #1）目前仅覆盖 `ubuntu-latest` 的核心子集；仓库部分测试仍有开发机盘符探测路径（如 `tests/new-model-pipeline.test.ts` 的 `D:/Code/anaconda/python.exe`）。
- **建议范围**：相关测试文件与 `.github/workflows/ci.yml`（**注意：修改前先确认首版 Ubuntu CI 已在 GitHub Actions 上跑绿**）。
- **要求**：将盘符硬编码改为环境变量（如 `PIG_PYTHON`）+ `python3`/`python` PATH 探测（保留 Windows 上现有可用候选）；实测通过后把 CI 增加 `windows-latest` 或 `macos-latest` 的已验证测试子集（可先跑与 Ubuntu 相同的核心子集，不要未实测直接开三平台全量 `pnpm test`）。
- **验收标准**：本地对应测试通过且无不必要的 skip 增加；PR 中附 CI 运行结果说明（若 fork PR 需维护者批准 workflow 运行，在评论里提醒维护者批准）。

---

## 4. 不建议外部贡献者直接认领（依赖维护者本机/账号/硬件）的事项

以下事项**客户端接口代码**欢迎提 PR，但**真实验收必须由仓库所有者本人完成**，外部贡献者请勿用 mock 冒充验收达标：

1. **手机 Termux 实机智能体安装与调用验收**：Termux 官方源 `opencode` / `codex` 包或 Termux 内 DSH 实机安装、子进程拉起与耗电/后台存活测试（需要维护者的 vivo Android 真机与 Termux 环境）。
2. **校园 U-01~U-04（树洞/教务课表/PKUKnow/作业平台）真实登录参数验收**：需要维护者本人的学校账号与 Cookie/接口参数；外部贡献者可以做基于公开契约的 Connector 适配代码并用本地协议 mock 服务器测试，但结果必须如实标 `mock_fixture`。
3. **Android 微信 `NotificationListenerService` 真机通知桥验收**：原生只读 Service 代码已在 F-31 实现并通过离线 `assembleDebug`（opt-in 默认关闭、包名白名单必填非空、仅内存环形缓冲、回环 Bearer 只读拉取）；欢迎提改进 PR，但**真机授予“通知使用权”后的端到端与微信联调仍需维护者实测**，外部不得用静态测试冒充真机验收。
4. **HarmonyOS 发布签名与真机安装验证**：需要维护者的 DevEco 签名证书（`.p12`/`.p7b`）与设备。
5. **操作系统内核级沙箱边界（Windows AppContainer / Job Object 原生句柄、Linux seccomp/cgroup）**：改动底层宿主风险高，建议先在 Issue/PR 讨论方案后再提交代码，勿未经讨论直接引入大型原生 C++ 模块（会触发 NATIVE-ISOLATION 审计 FAIL）。

---

## 5. PR 提交模板要求（建议格式）

每个 PR 描述请包含：
- **对应任务编号**（如 `T-03`）或 Review 修改项；
- **改动摘要**与**是否改变了对外契约/Wire 协议**（若改了 wire 格式，说明向后兼容策略）；
- **验证证据**：列出实际运行的命令与通过/跳过/失败数字（只写实际跑过的结果，禁止粘贴预期结果）；
- **诚实边界声明**：本 PR 尚未覆盖的项（例如未做真机验证、未做故障注入、某平台未实测）。
