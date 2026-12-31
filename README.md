# PIG — Personal Intelligence Grid

[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](./LICENSE)
[![CI](https://github.com/Very12345/PIG/actions/workflows/ci.yml/badge.svg)](https://github.com/Very12345/PIG/actions/workflows/ci.yml)

PIG（Personal Intelligence Grid，个人智能网格）是一个跨设备、模块化、能源感知、离线自治并具备受控自我演进能力的个人智能基础设施。它把多台设备组织为独立协同的 **Node**，通过统一的 **18 个 Core**、可组合 **Unit**、外部 **Connector** 与沙箱化 **Plugin** 接入模型、数据、长期记忆、权限和工作流。

- **唯一权威总体规划**：[PLAN.md](./PLAN.md)（已合并原 v1.2 总体计划书、v1.3 架构修订与 ADR-0001~0044 决策）
- **架构决策记录**：[docs/PIG-架构决策记录-ADR.md](./docs/PIG-架构决策记录-ADR.md)
- **最新官方全量验收报告**：[docs/impl/verification-report.json](./docs/impl/verification-report.json)（历史整改总结：[docs/impl/25-整改实施与最终验收报告.md](./docs/impl/25-整改实施与最终验收报告.md)）
- **想帮忙 Review / 认领任务提 PR？** 见 [CONTRIBUTING.md](./CONTRIBUTING.md)：14 个已拆分好难度、改动范围和验收标准的待开发任务（T-01～T-14），以及本轮改动的 Review 重点。
- **发布说明**：仓库**只提供源码与配置方法，不随附预编译 Release 安装包**（GitHub 原测试 Release 与标签已在开源隐私清理时移除）。

![PIG Web 控制台概览](./docs/screenshots/ui-console-overview.png)

![场景桥接 Studio](./docs/screenshots/ui-console-scenarios.png)

---

## 目录

1. [仓库结构与架构概览](#1-仓库结构与架构概览)
2. [环境要求与源码快速开始](#2-环境要求与源码快速开始)
3. [详细配置方法](#3-详细配置方法)
   - [3.1 主配置文件 `pig.config.json`](#31-主配置文件-pigconfigjson)
   - [3.2 外部 LLM Provider 配置（通用对话/推理）](#32-外部-llm-provider-配置通用对话推理)
   - [3.3 本地垂类小模型配置（ASR / Embedding）](#33-本地垂类小模型配置asr--embedding)
   - [3.4 Core 运行参数与能源模式配置](#34-core-运行参数与能源模式配置)
   - [3.5 官方插件配置](#35-官方插件配置)
   - [3.6 局域网监听、节点互信与手机配对](#36-局域网监听节点互信与手机配对)
   - [3.7 桌面小猪、Android 与 HarmonyOS 构建配置](#37-桌面小猪android-与-harmonyos-构建配置)
4. [已完成（经代码与测试验证）](#4-已完成经代码与测试验证)
5. [尚未完成](#5-尚未完成)
6. [后续规划（Roadmap）](#6-后续规划roadmap)
7. [当前存在的问题（诚实清单）](#7-当前存在的问题诚实清单)
8. [测试验证与安全使用须知](#8-测试验证与安全使用须知)
9. [隐私与开源清理说明](#9-隐私与开源清理说明)
10. [许可证](#10-许可证)

---

## 1. 仓库结构与架构概览

PIG 采用 TypeScript First、Native When Necessary 的 pnpm Monorepo（28 个 workspace 包）：

```text
apps/
  cli/                # pig 命令行（init / start / provider / model / memory / task / preflight / scenario / demo）
packages/
  contract/           # Zod 契约、PigEnvelope、PigError、端口接口、DataFlow/权限类型
  storage/            # node:sqlite 封装（WAL、SAVEPOINT 同步事务）、迁移、JCS、HLC
  policy/             # Cedar WASM 策略、GrantManager、ExecutionPermit、风险分级、审计哈希链
  vault/              # AES-256-GCM DEK/KEK 凭据库（Windows DPAPI / passphrase / file_key）
  events/             # CloudEvents 风格事件、Outbox/Inbox/DLQ、幂等消费与空洞补拉
  protocol/           # L1 HTTP/SSE 与 L2 节点签名传输、流式续传、取消与版本握手
  data-core/          # Object/blob/record_set、256 桶 Merkle、Meta-first 同步、ACL、Pin/GC、合并
  memory-core/        # memory_items + memory_ops 权威、1:1 图谱、五护栏、BM25+向量 RRF、Skill 子模块
  context/            # 本地横向 Context Manager（Broker / Adapters / Policy&DataFlow Gate / Assembler）
  provider-core/      # 外部 OpenAI 兼容 / Anthropic Provider、内置路由模块、熔断与 Token 用量
  calc-core/          # 六层优先级 + L1 确定性评分 + L2 LLM 裁决、检查点迁移、TaskComputeProfile
  energy-core/        # PowerSnapshot、能耗区间估算与 EWMA、预算账本与预留、五模式与离线约束
  workflow-core/      # 持久 DAG/状态机、租约 fencing、检查点 Pin、uncertain 副作用保护、触发器
  agent-core/         # 有界 ReAct、子 Agent 委派预算与污点继承、审批恢复
  routine-core/       # 日程/周期规则、Life 主动服务子模块（ProactiveTrigger）
  display-core/       # 通知收件箱、审批卡契约、屏幕路由与 UI 事件
  connector-core/     # Connector Contract、Tier-P 子进程宿主、凭据/网络代理、Evolution 接口桥
  evolution-core/     # 接口研究、Connector/Unit/Skill/Workflow 草稿生成、fixtures/shadow 门禁、回滚
  runtime/            # NodeRuntime 总装配、CapabilityGateway、UnitHost、插件子进程沙箱、HTTP 服务
adapters/             # mcp / ag-ui / a2a 外部协议适配桥
units/                # ocr-contract（仅契约）、code-exec、power-pc、embedding-bge、asr-paraformer
platforms/
  android/            # Kotlin 原生 Android 宿主壳（Gradle 工程）
  harmonyos/          # ArkTS / ArkUI HarmonyOS 客户端工程
design/               # 小猪形象、3D/分层素材与生成脚本
scripts/              # 构建、验证、审计、Android/Termux/HarmonyOS 辅助脚本
tests/                # Vitest 单元、集成与安全回归测试
docs/                 # 专项设计附件、ADR、实施与验收报告、干净 UI 截图
```

![Core 拓扑视图](./docs/screenshots/ui-console-cores.png)

![官方插件市场](./docs/screenshots/ui-console-plugins.png)

**对话与外部智能体（桌面 Pet 与移动 PWA 均支持 Markdown 渲染）**：

![桌面 Pet 外部智能体与 Markdown 对话](./docs/screenshots/pet-markdown-live-verified.png)

![移动 PWA Markdown 对话实测](./docs/screenshots/ui-mobile-markdown-live-verified.png)

---

## 2. 环境要求与源码快速开始

### 2.1 基础环境
| 依赖 | 要求 | 说明 |
|---|---|---|
| Node.js | **>= 24.0.0**（实测 v24.22.1） | 必须使用内置 `node:sqlite`，不依赖 `better-sqlite3` |
| pnpm | **12.30.1**（`packageManager` 锁定） | 可用 `corepack enable` 或 `npm i -g pnpm@12.30.1` |
| TypeScript | 5.9.3（开发依赖自带） | `pnpm install` 自动安装 |
| 操作系统 | Windows 10/11（主力验证平台）、Linux | macOS 未做完整真机回归 |

可选组件：
- **桌面 Python 小猪**：Python 3.10+，安装 `Pillow`、`numpy`（Windows 透明置顶窗口与动画播放；不装不影响 Web/CLI）。
- **本地垂类模型推理**：`sherpa-onnx-node`（ASR）与 `@huggingface/transformers`（Embedding）在隔离运行时按需懒加载；不装时相关能力如实返回未就绪，不会崩溃主进程。
- **Android 构建**：JDK 21、Android SDK（见 `platforms/android/README.md`）。
- **HarmonyOS 构建**：DevEco Studio 与 HarmonyOS SDK API 24。

### 2.2 安装、构建与验证
```bash
# 1. 安装依赖（严格按 lockfile）
pnpm install --frozen-lockfile

# 2. 构建全部包（等价于 pnpm -r --sort build）
pnpm build

# 3. 检查跨包导入边界、直接依赖声明和类型
pnpm lint:imports
pnpm typecheck

# 4. 单元与集成测试
pnpm test

# 或者一键跑官方全量验收（同步 UI + lint:imports + build + typecheck + Vitest + CLI 冒烟）
node scripts/verify-all.mjs
```

### 2.3 初始化与启动后端
```bash
# 初始化数据目录（默认生成 ./data/pig.config.json 与 Vault 目录）
node apps/cli/dist/cli.js init --dir ./data

# 启动本地后端（默认仅监听本机回环 127.0.0.1:17890）
node apps/cli/dist/cli.js start --dir ./data --host 127.0.0.1 --port 17890
```

启动后可访问的入口：
| 地址 | 用途 |
|---|---|
| `http://127.0.0.1:17890/console` | Web 总控制台（概览、Core 中心、场景 Studio、插件市场、权限与任务） |
| `http://127.0.0.1:17890/settings` | 设置页 |
| `http://127.0.0.1:17890/pet` | Web 悬浮小猪 |
| `http://127.0.0.1:17890/mobile/` | 手机 / 平板自适应 PWA（支持语音输入、附件、审批、插件与场景） |
| `http://127.0.0.1:17890/model` | 四足小猪 3D 内嵌预览 |

常用 CLI 命令（均支持 `--dir <数据目录>`）：
```bash
pnpm pig -- help                        # 或通过 node apps/cli/dist/cli.js 调用
node apps/cli/dist/cli.js provider list --dir ./data
node apps/cli/dist/cli.js model pull <modelKey> --dir ./data
node apps/cli/dist/cli.js preflight --dir ./data
node apps/cli/dist/cli.js health --dir ./data
node apps/cli/dist/cli.js scenario run <编号1~15> --dir ./data
node apps/cli/dist/cli.js demo --dir ./data
```

---

## 3. 详细配置方法

### 3.1 主配置文件 `pig.config.json`
初始化后位于 `<dataDir>/pig.config.json`（例如 `data/pig.config.json`）。默认结构如下（来自 `packages/runtime/src/setup-core.ts`）：

```json
{
  "nodeId": "<自动生成的节点ID>",
  "version": 1,
  "listen": { "host": "127.0.0.1", "port": 17890 },
  "nodeIdentityCredentialRef": "node-identity",
  "quietHours": { "start": "23:00", "end": "08:00" },
  "energyMode": "Balanced",
  "deployment": { "reservePercent": 0.2, "energyMode": "Balanced" },
  "life": {
    "maxProactivePerHour": 4,
    "quietHours": { "start": "23:00", "end": "08:00" }
  },
  "providers": [],
  "peers": []
}
```

字段说明：
- `listen.host`：默认 `127.0.0.1` 只允许本机访问；改成 `0.0.0.0` 可开放局域网/手机访问，但**非回环请求会强制鉴权**（见 3.6）。
- `energyMode`：`Balanced` / `Performance` / `Battery Saver` / `Emergency Reserve` / `Offline Completion`。
- `deployment.reservePercent`：电池最低保留电量比例（默认 `0.2` 即 20%）。
- `quietHours` 与 `life.maxProactivePerHour`：Life 主动提醒静默时段与每小时主动次数上限。
- `providers` / `peers`：Provider 配置列表与互信节点列表（推荐用 CLI `provider add` 或控制台维护，会自动同步到运行实例）。
- **安全约束**：配置文件和 API 返回的配置视图中**只保存 `credentialRef`（凭据引用），绝不保存明文 API Key/密码**；写入配置时明文 `apiKey` 字段会被剥离并转入 Vault。

### 3.2 外部 LLM Provider 配置（通用对话/推理）
按照 ADR-0040，**PIG 不内置本地通用大模型**；对话、推理、总结全部通过 Provider Core 调用外部模型服务（云端 API，或你自己在局域网/其他机器部署的 OpenAI 兼容服务）。

#### 方式 A：CLI 添加（推荐，密钥进 Vault）
先设置环境变量（以 PowerShell 为例）：
```powershell
$env:MY_LLM_API_KEY = "你的真实API密钥"
# 永久保存到用户环境变量可用：setx MY_LLM_API_KEY "你的真实API密钥"（重开终端生效）
```
然后添加 Provider：
```bash
# OpenAI 兼容云端服务（支持 /v1/chat/completions 与 SSE 流式）
node apps/cli/dist/cli.js provider add --dir ./data \
  --provider-id my-llm \
  --type openai-compatible \
  --base-url https://api.example.com/v1 \
  --model your-model-id \
  --deployment cloud \
  --api-key-env MY_LLM_API_KEY

# 查看已配置 Provider（不会打印明文 Key）
node apps/cli/dist/cli.js provider list --dir ./data
```

参数说明（`apps/cli/src/cli.ts` 实测参数）：
- `--provider-id`：自定义唯一 ID（重复添加同 ID 会更新）。
- `--type`：`openai-compatible`（默认，兼容 OpenAI/vLLM/Ollama 兼容端点/各类网关）或 `anthropic`（Anthropic `/v1/messages` 适配）。
- `--base-url`：服务基础地址（OpenAI 兼容通常以 `/v1` 结尾）。
- `--model`：默认模型 ID（可多次指定或按配置扩展模型列表）。
- `--deployment`：`cloud`（外部云）或 `lan`（局域网/自有受信端点）。**注意**：`deployment: 'lan'` 是允许处理 `owned_nodes_only` 数据的前提；普通 `cloud` Provider 默认不会收到会议/电子书等 `owned_nodes_only` 内容。
- 密钥传入三选一：`--api-key-env <环境变量名>`（推荐）、`--api-key <明文>`（会立即写入 Vault，不落 JSON）或不传（无鉴权本地端点）。
- 也可直接在 Web 控制台「模型 / Provider」界面添加。

#### 局域网自建模型端点示例
如果你在另一台电脑跑了 vLLM / Ollama / LM Studio 等 OpenAI 兼容服务：
```bash
node apps/cli/dist/cli.js provider add --dir ./data \
  --provider-id home-vllm \
  --type openai-compatible \
  --base-url http://192.168.1.50:8000/v1 \
  --model qwen-local \
  --deployment lan
```
这样断外网但局域网仍通时，PIG 仍可把 LLM 请求路由到 `home-vllm`；若单机彻底离线且无任何模型端点，需要 LLM 的步骤会如实挂起为 `paused_checkpoint`，不会伪造回答或自动下载本地大模型。

局域网对端发生分区（`grid_partition`）或对账期（`reconciling`）时，指定了 `targetNodeId`（步骤字段、`params.targetNodeId` 或 `input.targetNodeId`）且目标对端不可达的 Workflow 步骤会在**发起远端调用前**以 `deferredReason="waiting_partition"` 挂起到带检查点的 `paused_checkpoint`（不空转重试、不产生远端副作用），不依赖该对端的本地步骤照常执行；`ConnectivityMonitor` 对账成功恢复 `online` 或分区可达对端视图补齐时自动续跑，仍不可达的对端只触发本地预检回挂而不发网络请求。非纯副作用在请求发出后的失败仍按 `uncertain`/失败语义处理，绝不盲目重发。

### 3.3 本地垂类小模型配置（ASR / Embedding）
本地只允许垂域专用小模型（语音转写 ASR、向量嵌入 Embedding），OCR 仅有接口契约。**模型不会静默下载**，需手动拉取或本地导入：

```bash
# 方式 1：按内置模型目录拉取（存入 <dataDir>/models，带 SHA-256 校验与断点续传）
node apps/cli/dist/cli.js model pull <modelKey> --dir ./data

# 方式 2：从本地文件导入并指定 SHA-256 校验
node apps/cli/dist/cli.js model pull asr-paraformer --dir ./data \
  --file /path/to/model.int8.onnx --sha256 <sha256hex>
```

| 垂类能力 | 模型与文件 | 运行时与配置 |
|---|---|---|
| 语音识别 ASR | Paraformer 中文/中英模型：`model.int8.onnx` + `tokens.txt` | `sherpa-onnx-node` 在**独立子进程**懒加载并单例复用，供 `official.speech-suite` 插件调用 |
| 文本向量 Embedding | `Xenova/bge-m3`（1024 维，`pooling:'cls', normalize:true`） | `embedding.backend` 设为 `'transformers'`（生产神经向量）或 `'hash-fallback'`（开发回退，模型 ID 明确标为 `pig-deterministic-hash-1024`，不冒充神经向量） |
| OCR | **未装模型** | `units/ocr-contract` 只提供接口契约包，选型待议 |

`pnpm build` 编译 ASR 和 Embedding 的子进程入口，`pnpm package:release` 将它们打入绿色包，启用本地推理还需另装模型权重和推理库。

在本机 `pig.config.json` 中用 `embedding.modelDir` 指定模型目录，用 `embedding.modulePath` 指定 Transformers.js 模块文件。两项均接受本机路径或 `file:` URL，相对路径按启动时的工作目录解析，`POST /v1/settings` 不能修改这两项。

其他说明：
- 国内网络拉取 HuggingFace 模型可设置镜像环境变量：`PIG_HF_ENDPOINT=https://hf-mirror.com`。
- 垂类模型在哪台设备上执行**不写死**（ADR-0041）：它们注册为标准 Compute Unit，由 Calc Core 根据各 Node 是否安装模型、负载与能源约束选择本机或远端 Node 执行。

### 3.4 Core 运行参数与能源模式配置
- **Web 控制台**：打开 `http://127.0.0.1:17890/console` → 「Core 中心」，可查看各 Core 部署/内部结构拓扑，并对支持配置的 Core 实时修改参数。
- **HTTP 接口**：`GET /v1/cores/config` 查看当前配置；`POST /v1/cores/config` 提交更新（持久化到 `<dataDir>/core-configs.json` 并应用到运行中的 Core 实例）。
- **能源模式切换**：支持五种模式 `Balanced`（默认均衡）、`Performance`（性能优先）、`Battery Saver`（省电优先）、`Emergency Reserve`（应急保电）、`Offline Completion`（离线任务保障完成）。可通过 Core 配置接口或 `pig.config.json` 的 `energyMode` 指定默认值。

### 3.5 官方插件配置
仓库内置 6 个官方插件，在 Web 控制台「插件市场」或移动 PWA「插件」页安装/启用/配置，也可调用 `/v1/plugins/*` 接口：

| 插件 ID | 功能 | 关键配置项与行为 |
|---|---|---|
| `official.speech-suite` | 语音输入、VAD 语音通话、文件/会议录音转写 | 需先安装 Paraformer 模型文件；摘要默认 `owned_nodes_only` |
| `official.feishu` | 飞书自定义机器人 Webhook 卡片/文本 + 自建应用消息 | `webhookUrl`（可选 `webhookSecret`）或 `appId` + `appSecret`；可配 `baseUrl`（仅允许飞书官方域名白名单）；未配置时如实报 `PIG_PLUGIN_NOT_CONFIGURED` |
| `official.email` | SMTP 发信 + IMAP 收信 | `smtpHost/smtpPort/username/password`、`imapHost/imapPort`；非回环强制 TLS/STARTTLS；secret 字段存 Vault。仅在显式开启本地夹具模式时使用目录下 `.eml` 文件并标 `local_fixture`，不冒充真实邮箱 |
| `official.ics-calendar` | ICS 日历导入、订阅同步、导出 | 本地 `.ics` 文件路径或 HTTPS 订阅 URL（带 SSRF 防护）；同步到 Routine Core |
| `official.rss-reader` | RSS/Atom 抓取与兴趣排序 | 订阅源 URL 列表与兴趣关键词；SSRF 与重定向防护 |
| `official.web-clipper` | 网页正文剪藏到 Data Core + 可选摘要 | 目标 URL；正文写 Data Core 返回 `pig://` 引用；LLM 摘要受 DataFlow 门控 |

插件安全说明：
- 插件脚本在**独立子进程**中执行，不能读取主进程内存或其他插件的凭据；`secret` 类型字段加密存 Vault，界面只回显掩码。
- 外部/目录安装的第三方插件需要权限审批（`approvePending`）后才会从 `.pending` 切换到现役目录；插件声明的权限变化必须重新批准。

### 3.6 局域网监听、节点互信与手机配对
默认 `127.0.0.1` 只服务本机。若要让手机或另一台电脑访问：

1. **后端以局域网模式启动**：
   ```bash
   node apps/cli/dist/cli.js start --dir ./data --host 0.0.0.0 --port 17890
   ```
   Windows 防火墙提示时**仅勾选“专用网络”**，不要对公共网络开放 17890。
2. **非回环访问控制（自动生效）**：
   - 非回环 `/v1/*` 请求必须携带 `Authorization: Bearer <设备token>` 或**互信节点的 Ed25519 请求签名**（绑定 `method + path + bodyHash + timestamp + nonce`）。
   - 非回环访问 `/mcp` 和 `/a2a` **默认拒绝（401/403）**；只有请求带互信节点签名，或你在配置中显式设置 `allowRemoteExternalAdapters: true` 并提供管理级 token 才放行。
   - 跨站 `Origin` 写请求与无 `application/json` 的 CSRF 简单请求会被拦截。
   - 外部智能体写权限（`agent.external.invoke` 的 `allowWrite: true`）在 `CapabilityGateway` 按 `local_write` 风险统一过 Policy 与 Once Permit 校验（参数哈希绑定完整 `input`），handler 内部不再重复直调 `policy.authorize`；ACP 与 DSH Go Host 的子工具权限请求只自动放行已核销 Permit 的 `scopeConstraints.allowedToolKinds` 声明且在 `cwd` 目录范围内的 `allow_once` 选项（未声明时默认仅含 `read`/`edit`/`search`/`think`，命令执行需 Permit 显式声明 `execute`，不自动选择 `allow_always`）。`pig agents run` 支持 `--permit-ticket` 传入已签发票据。
3. **手机配对流程（SAS 双端核对）**：
   - 在本机（回环）调用 `POST http://127.0.0.1:17890/v1/mobile/pair/start` 获取 `pairingId` 与 **6 位 SAS 验证码**（5 分钟有效）。
   - 手机浏览器打开 `http://<电脑局域网IP>:17890/mobile/`，在配对界面输入该 SAS 码确认（对应 `POST /v1/mobile/pair/confirm`，请求体须带 `sasCode`）。
   - 确认成功后服务端签发设备 `Bearer Token`（**明文只返回这一次**，本地只存 SHA-256 哈希），手机端自动保存在浏览器本地存储中。
   - Token 带细粒度 **scope**（如 `chat`、`voice`、`memory:read`、`memory:write`、`approvals:read`、`approvals:write`、`scenarios:run`、`plugins:read`、`plugins:manage`、`cores:read` 等）；读取接口与写入/管理接口分别校验对应 scope，越权调用返回 403。非回环请求的 scope 统一按实际解析的 JSON body、query 与请求路径共同判定，`/v1/chat` 与 `/v1/pet/chat` 等聊天路径判定结果一致。
   - `/v1/cores/inspect/:coreId` 的非只读 `action`（含未识别 `action` 及 `refreshTailscale: true`）只允许经 `POST` 执行且非回环需要 `admin` scope；携带此类 `action` 的 `GET` 一律返回 `403 PIG_FORBIDDEN`（本机回环同样拒绝），需改为 `POST` 并使用具备 `admin` scope 的凭据。
   - 互信节点之间通过各自 `nodeId` + Ed25519 公钥与 SAS 用户确认后写入 `peers` 互信表，跨机调用能力与数据同步不依赖手机 token。
4. **跨机数据同步地址**：在节点配置/对等节点（`peers`）中填写对方可达的 `http://<IP>:17890` 基础地址即可走签名同步通道；建议仅在可信局域网或 Tailscale 私网内开放。

### 3.7 桌面小猪、Android 与 HarmonyOS 构建配置

#### 桌面 Python 原生透明小猪（Windows）
- 一键脚本（会自动检查/拉起本地后端并启动透明置顶宠物）：
  - `start-pig-desktop.cmd`（完整桌面模式，内部调用 `scripts/windows/start-pig-desktop.ps1`）
  - `start-transparent-pet.cmd`（纯透明宠物模式）
- 如本机有多个 Python，可设置环境变量 `PIG_PYTHON` 指定带 `Pillow`/`numpy` 的解释器路径。
- 宠物会轮询后端 `/v1/pet/activity`、`/v1/pet/orchestrator-events`、`/v1/display/inbox` 展示真实运行状态、审批角标与气泡。

#### Android 原生壳（Kotlin）
详细步骤与未合并补丁清单见 [platforms/android/README.md](./platforms/android/README.md)。要点：
1. 在 `platforms/android/local.properties`（已被 `.gitignore` 忽略，**不要提交**）写入本机 SDK 路径：
   ```properties
   sdk.dir=D:/Code/Android/Sdk
   ```
   或设置环境变量 `ANDROID_HOME`、`JAVA_HOME`（JDK 21）、`GRADLE_USER_HOME`。
2. 使用 Gradle 编译 Debug 包：
   ```bash
   cd platforms/android
   ./gradlew assembleDebug
   ```
   产物在 `platforms/android/app/build/outputs/apk/debug/app-debug.apk`（本项目不发布预编译 Release APK）。
3. **Termux 执行环境准备**：在 Android 设备安装 **F-Droid 版 Termux 与 Termux:API**（必须同签名源），参考 `scripts/termux/setup-termux.sh` 准备 Node.js 与运行目录。原生壳与 Termux 的协同细节及当前限制见第 7 节。

#### HarmonyOS 客户端（ArkTS）
- 需要安装 DevEco Studio 与 HarmonyOS SDK（API 24）。
- 可用脚本构建未签名 HAP 包：
  ```bash
  node scripts/build-harmony-hap.mjs
  ```
- 未签名 HAP 不能直接安装到真机；真机调试需在 DevEco Studio 中配置你自己的签名证书（`.p12`/`.p7b` 已在 `.gitignore` 忽略，切勿提交）。

---

## 4. 已完成（经代码与测试验证）

以下能力均有实际代码实现并通过了最近一次全量测试与集成验证（具体数字以 `docs/impl/verification-report.json` 为准）：

1. **统一契约与运行时底座**：29 个 workspace 包全量 TypeScript 编译与 typecheck 通过；基于 `node:sqlite` 的真实文件数据库（WAL + SAVEPOINT 事务）与 `contract` Zod 校验；Ed25519 节点身份与请求签名。
2. **权限与安全（本轮重点整改项）**：
   - Cedar WASM 策略内核（`forbid` 优先、隐式拒绝）+ 8 维 Grant 与配额账本 + Ed25519 `ExecutionPermit`（参数哈希绑定、Once 原子核销防重放、跨机签发票验签）；
   - Vault 信封加密（Windows 真实 DPAPI、macOS Keychain、Linux Secret Service `secret-tool` 保护主密钥，支持 passphrase/file_key，凭据目标域名固定防外泄、秘密回显剥离）；
   - 非回环 `/mcp`、`/a2a` 强制鉴权，节点签名与手机 Bearer 双轨分流（互信节点跨机调用不再被手机 token 门误拦）；CSRF/Origin 防护与细粒度设备 scope；
   - `read_only` 不再绕过 Policy 与急停；急停拦截代码执行并广播吊销与任务取消；外部工具污点（`paramsContainUntrusted`）触发非只读操作强制审批。
3. **插件与 Connector 沙箱**：插件脚本、能力与模型入口全部在**独立子进程**执行，主进程不直接 `import` 插件代码；通过白名单 RPC `ctx` 代理服务，跨插件/外部 Vault 秘密读取返回 `PIG_FORBIDDEN`；权限差集审批（未批准不切换现役目录）、版本保留与回滚、属主能力注销保护。非白名单 Connector 强制走 `Tier-P` 子进程宿主与 Host 白名单网络代理。
4. **Data Core**：`objectId/versionId` 分离、256 桶 Merkle 与签名 Manifest、`epoch` 单写者防脑裂与 pending 重放、Meta-first 同步与 blob SHA-256 校验、Placement/Pin/GC 保护、ACL 只收紧不放大并绑定已认证身份、三路合并与 `conflicted` 不喂普通检索（F-52 另修复异步嵌入迟到覆盖新版本向量的竞态并为 `SearchCore` 知识命中保留冲突/索引过期/DataFlow 元数据）。
5. **Memory 与 Context**：`memory_items + memory_ops` 权威、1:1 图谱与 `pending_edges` 诚实降级、来源信任防伪造（非用户自报 `user_stated` 降级 provisional）、五护栏与因果墓碑合并；Context 7 槽预算、真实 `policyGate` 与 DataFlow 门控（`owned_nodes_only`）、redact 各层只输出脱敏文本、不可变 Snapshot。
6. **Calc / Energy / 离线与工作流**：PowerSnapshot 缺失标 `unknown`、保守区间估算与账本预留、六层优先级与 L2 LLM 排序真实注入、OfflinePreflight 9 项检查与 ADR-0038 Task 票；Workflow 持久状态机、租约续约 fencing、检查点 Pin、外部副作用超时/丢失标 `uncertain` 并暂停等待人工核对（绝不盲重发）；跨机 `compute.code.exec` 真实执行与超时树杀。
7. **插件生态与场景桥接**：6 个官方插件（speech-suite、feishu、email、ics-calendar、rss-reader、web-clipper）真实协议实现与安全修正；15 个场景在 `/console` 场景 Studio 与 CLI 可统一调度，诚实区分 `autonomous_full` 与替代/夹具模式。
8. **多端与桌宠**：Web 控制台（Core 拓扑/内部视图/实时配置、插件市场）、移动/平板 PWA（quad4 壳、语音输入与通话、SAS 配对）、Windows 桌面四足/分层小猪与 3D 查看器；Android Debug APK 可真实 Gradle 编译，HarmonyOS 未签名 HAP 可脚本编译。
9. **近期完成的主线任务与官方验收**：`CONTRIBUTING.md` 中 T-01～T-15 任务包均已完成或闭环，包括：Agent 子委派有界并发池与原子预算预扣（T-02）、L2 `h2s://` 自动发布与目录同步（T-05）、官方 `@modelcontextprotocol/sdk@1.32.3` Streamable HTTP + OAuth 2.1（T-06）、A2A 1.0 契约与官方 `@ag-ui/core@1.0.7` AG-UI 事件模型对齐（T-07）、ADR-0013 独立浏览器 Profile 宿主（T-08）、S06 双路 30s 分段与低电保录音状态机（T-09）、跨平台 TTS Provider 与分段拼接不截断（T-10）、macOS/Linux Vault 桥（T-11）、隐私泄漏自动门禁与 CI 双系统矩阵（T-12/T-13/T-15）、签发者签名跨机撤销 gossip（T-14）。最近一次（含自研认领循环第 1~9 轮）在 Windows 上运行 `node scripts/verify-all.mjs` 结果为 **`ok: true`**（UI 同步 0、build 0、typecheck 0、`lint:imports`/`lint:eslint`/`lint:privacy` 全 0、CLI 冒烟 0，Vitest **765 通过 / 0 失败 / 0 跳过**，共 765 项，耗时约 564s），报告见 `docs/impl/verification-report.json`；CI 工作流已配置 `ubuntu-latest` + `windows-latest` 矩阵（含 `lint:imports`、`lint:privacy`、ADR 审计与核心测试子集），具体云端运行状态以推送后 GitHub Actions 结果为准。后续改动请以重新运行 `node scripts/verify-all.mjs` 的结果与最新 CI 状态为准。

---

## 5. 尚未完成

以下功能**尚未实现或未达到计划书完整标准**，使用时请勿当成已完成能力：

1. **ADR-0013 Tier-1 MV3 浏览器扩展选 tab 共享通道的联调与常驻接入**：Tier-2 独立 Profile 宿主（`adapters/browser-profile`，`launchPersistentContext`、0700 目录权限、域名白名单逐跳重定向拦截、DOM 污点标记）已实现；Tier-1 宿主协议包 `adapters/browser-tab-bridge`（`BrowserTabBridgeHost`，`tabId+origin+TTL+token` 绑定、不导 Cookie、回环绑定与本地令牌哈希校验）与 MV3 扩展源码包（`extension/`）也已实现（F-02a）。**运行时接入已完成（F-21/F-22）**：`BrowserTabBridgeManager` 已接入 `NodeRuntime`（`performStop` 自动关闭并注销能力），主 HTTP 提供需 `admin` 作用域的管理接口（`GET /v1/browser/tab-bridge`、`POST /v1/browser/tab-bridge/start|grants|revoke|stop`；扩展自身仍直连独立的 `127.0.0.1` 桥端口，`adminToken` 不经主 HTTP 下发，`localToken` 仅在签发时返回一次），`browser.tab.read_shared_text` 注册进 `CapabilityRegistry` 并经 `CapabilityGateway` 过 Policy 与审计；S04 支持纯 JSON `input.useRuntimeTabBridge: true`（配 `bindingId`/`localToken`）经运行时桥走 Gateway 读取页面 DOM。**真实浏览器解压扩展自动化 E2E 已通过（F-23）**：测试使用系统安装的 Chrome/Edge/Chromium（Playwright `launchPersistentContext` + `--load-extension`）在真实浏览器中加载 `extension/` 解压包，实测了真实 MV3 service worker 的 `PIG_ATTACH_TAB_GRANT` 校验轮询与 `chrome.scripting.executeScript` DOM 抽取、经 `rt.gateway.invoke`（Policy 门控）读取与 selector/maxChars 约束、跨源导航拒绝、`popup.html` 真实按钮点击失败清空密码框、错误 token/非回环 bridgeUrl/扩展 Origin pin 拒绝与撤销清理（`tests/browser-tab-bridge-mv3-e2e.test.ts`）。**多标签并发隔离自动化验证也已通过（F-29）**：在真实浏览器中同时绑定两个不同 origin 的标签页做并发 Gateway 读取、交叉 token 拒绝与单标签独立撤销测试（`tests/browser-tab-bridge-mv3-multitab.test.ts`），未见跨标签内容串扰。**service worker 重启恢复与 token 零落盘（F-30）**：授权仅存于易失内存态 `chrome.storage.session`（不写磁盘 local storage、浏览器退出即清空），service worker 被回收重启后自动恢复桥轮询，宿主撤销或到期时同步清除 session 条目（已经真实 CDP `ServiceWorker.stopWorker` 验证，测试见 `tests/browser-tab-bridge-mv3-sw-restart.test.ts`）。**剩余缺口**：① 自动化测试用的是全新临时浏览器 Profile 与本地测试页，尚未在用户日常 Chrome/Edge 配置文件中人工加载并做真账号端到端联调与长期自然空闲休眠周期现场观察（F-02b 继续开放）；② 桥启动默认仍采用显式按需调用管理接口（未配置 `autoStart: true` 时**默认绝不随 Runtime 启动自动拉起监听端口**）；为便于固定受管部署已新增 F-55 opt-in 配置项 `browserTabBridge.autoStart`（写入 `pig.config.json` 的 `browserTabBridge` 段或通过 `NodeRuntime({ config: { browserTabBridge } })` 传入，显式 `opts.config` 优先；`autoStart: true` 时必须给非通配符域名白名单 `allowedDomains` 且强制只绑 `127.0.0.1`，非法配置启动前 `PIG_INVALID_ARGUMENT` fail-closed；停止时注销能力并关闭端口）。注意即便开启 `autoStart`，**重启后历史标签页授权绑定也不自动复活**，仍需显式签发 grant 与 token。场景 4 已支持 opt-in 传入浏览器宿主读取页面 DOM 作为不可信参考上下文（非 ChatGPT 域名或仅读上下文未自动发帖时如实标 `chatGptWebUsed: false` / `bridged_with_sandbox_fixture`），默认未接入浏览器宿主时仍明确降级；S06 实时双路采集目前也仅完成 `DualChannelCaptureSession` 状态机与 30s/低电逻辑，原生 WASAPI 双路采集设备后端尚未接入（真实双路未覆盖时场景 6 输入标 `sampleAudioFixture`/`simulated` 不冒充真实采集）。
2. **外部平台专用 Connector 与账号参数**：
   - 校内树洞、教务课表系统、PKUKnow、学校作业平台的专用登录与接口适配（对应 `U-01`~`U-04`）未预置真实站点参数，需用户填写地址/导出文件或使用通用接口；
   - 机械猪实体硬件 BLE/串口协议（`U-05`）未定义，当前 Pet 主要为软件桌宠与通用 `PetAdapter` 接口；
   - Android `NotificationListenerService` 原生只读通知桥**代码已接入**（`NotificationBridgeService.kt` 与 Manifest `BIND_NOTIFICATION_LISTENER_SERVICE` 声明、主界面「连接」菜单第 5 项显式开关与必填包名白名单弹窗，默认关闭、白名单为空绝不采集、不读 Action/RemoteInput、仅存内存环形缓冲、仅回环 Bearer 只读 GET `/v1/notifications` 拉取，`assembleDebug` 离线编译通过，见 F-31）；；纯 TS 回环拉取客户端（`fetchAndroidBridgeNotifications`）与场景 9 纯 JSON 入参 `input.androidNotificationBridge: { bridgeUrl, bearerToken, packageNames }` 管道也已实现（F-32/F-33：严格只准 `http://127.0.0.1:<port>` 拒绝非回环/凭据 URL、401/超时/形状异常如实抛错且**失败绝不回退内置假通知**、Bearer 不回显不落归档；桥来源标 `sourceMode: 'android_bridge_loopback_pull'` 并保守保留非 `autonomous_full` 与 `physicalDeviceSourceVerified: false`）。但**尚未在真机上开启“通知使用权”并接入微信完成端到端验收**，且 `127.0.0.1` 桥端口只在手机本机可达（要求场景 9 的 runtime 运行在手机 Termux 内同机调用，或运维侧显式配置 `adb forward`/本机端口转发），因此仍不能声明微信通知栏自动读取已真实验收。
3. **Android 原生壳深层集成**：
   - 当前 Kotlin 壳以 WebView + 悬浮窗 + 保活服务框架为主，尚未完成把完整 Node Runtime 内嵌进 APK 并在应用内直接拉起；
   - Termux 跨 UID 外部监管依赖 Android `specialUse` 前台服务 + Termux `RUN_COMMAND` 广播拉起，且本地保活/开机自启已改为用户在 `MainActivity` 连接菜单显式开启后才生效（`pig_shell.keepalive_enabled` 默认 `false`），跨 UID 直接拉起 Node 子进程未达到 ADR-0010 的同 UID 无缝自启形态（详见 `platforms/android/README.md`）；
   - NPU/GPU 硬件加速未做真机实测适配，不声明加速器可用。
4. **WASM Tier-W 边界说明**：`sandboxTier: "W"` 且入口为有效 `.wasm` 二进制的 Connector 现已接入 `SubprocessTierWHost` 沙箱子进程执行链（白名单 Host Function ABI、内存页上限、Host 调用预算与超时强杀重启，不授予 Vault/直接 WASI 网络文件能力）；声明 Tier-W 但只有 JS 入口的包仍显式拒绝。尚未支持完整 WASI/Component Model（WIT）组件导入（如 guest 直接调用 WASI HTTP），宿主桥能力限于内置白名单 ABI。协议适配方面：MCP 已接入官方 `@modelcontextprotocol/sdk@1.32.3`（Streamable HTTP + OAuth 2.1 PKCE 客户端 + 官方 Server/Client，旧 JSON-RPC 兼容路径保留）；AG-UI 已对齐官方 `@ag-ui/core@1.0.7` 事件模型并通过官方 `EventSchema` 校验（F-50 修正暂停保真：`checkpoint_notice` 携带 `paused_checkpoint` 时同步更新流状态并下发暂停状态或官方 interrupt outcome，`nativeInterrupt` 下 interrupt `reason` 如实使用 `energy_constraint`/`waiting_partition` 等 `deferredReason`，`mapRunEnd` 对挂起/非终态 `end` 绝不伪造普通 `RUN_FINISHED` 完成，`/v1/ag-ui/stream/:taskId` 在 `lastSeq` 重连时补发当前暂停态）；A2A 已按官方 1.0 proto3 JSON 规范契约实现对齐（因 `@a2a-js/sdk@1.3.0` 依赖原生 `better-sqlite3` 未直接引入该包，已用官方 1.3.0 Client 实测互通），旧 v0.3 wire 作为兼容保留；F-73 补齐 A2A v1 `paused_checkpoint` 往返保真（修复顶层 `metadata.pigStatus` 反序列化漏读导致的暂停变 `running`）与 `pigStatus` 白名单+wire 状态一致性校验（防垃圾注入与运行中伪造 `succeeded` 终态），`SubscribeToTask` 与 `statusUpdate` 同步携带暂停提示。
5. **分布式协调深水区**：跨分区独立的 `Lease Authority` 服务实例未单独部署。DataCore 跨机 blob 已支持默认开启的流式分块 Range 下载写入 `.part` 断点续传与原子改名（旧对端回退 JSON base64），SSE 续流已在原 `attempt_id` 契约下支持 `lastSeq` 回放连续性；256 桶增量清单差量同步已实现（F-04，opt-in `incrementalBuckets: true`，默认仍为全量清单拉取）。
6. **Provider 商业账单与动态价格目录未接入**：本地 token 累计账本、UTC 日桶配额账本（`dailyTokenLimit` 耗尽自动故障转移）与**用户显式配置单价**的成本估算/按需 `optimizeCost` 排序及对应 HTTP 运维接口（`/v1/providers/quota-ledger`、`/v1/providers/quota-policy`）已实现（价格未配置时成本为 `null` 标 `unknown_price`，绝不伪造 $0）；各云厂商订阅套餐额度/账单接口拉取、实时动态单价与按总价多目标自动优化仍未接入。
7. **HarmonyOS 真机验证与上架签名**：当前 HAP 仅未签名编译通过，未在真机或模拟器完成端到端运行验证，也未配置发布签名。
8. **工程规范补充项**：ADR-0044 依赖边界已由双门禁强制执行：零依赖自研 `scripts/lint-imports.mjs`（5 条规则）与官方 ESLint `eslint.config.mjs`（`no-restricted-imports` 深路径与跨 Core 互导，接入 `pnpm lint:eslint`、CI 与 `verify-all.mjs`）；ESLint 其余代码风格规则未启用。Vault 的 macOS Keychain 与 Linux Secret Service（`/usr/bin/secret-tool`）保护模式均已实现（另有 Windows DPAPI、passphrase、file_key），其中 Linux `secret-tool` 真桌面会话端到端尚需在带桌面环境的 Linux 机器上现场复验。

---

## 6. 后续规划（Roadmap）

按优先级与依赖关系分三档推进（对应 `PLAN.md` 第十五部分 Phase 5~8 的剩余工作）：

### P0 — 安全闭环与隐私红线补强（优先）
- ADR-0013 Tier-1 MV3 选 tab 桥宿主（`BrowserTabBridgeHost`）已完成 `NodeRuntime` 生命周期托管、`admin` 作用域管理 HTTP 接口与 S04 纯 JSON `useRuntimeTabBridge` Policy Gateway 链路（F-21/F-22），并已在真实系统浏览器加载解压 MV3 扩展完成自动化端到端与双标签并发隔离测试（F-23/F-29）；后续在用户日常 Chrome/Edge 配置文件人工加载 MV3 扩展完成真账号联调与长期 service worker 休眠唤醒观察（F-02b）。
- 接入 OS 级子进程资源与权限硬隔离：`SubprocessUnitHost` 已支持 opt-in `resourceLimits`（F-51：`maxHeapMb` 全平台 V8 堆上限硬约束；Linux 下 `maxCpuSeconds`/`maxFileSizeBytes`/`maxOpenFiles` 经 `prlimit` 施加内核 rlimit 并在非 Linux 或缺 `prlimit` 时 spawn 前 fail-closed 拒绝）；同一 `resourceLimits` 已由 F-53 接入 Tier-P 插件子进程宿主（支持插件 `manifest.resourceLimits` 或 `manifest.sandbox.resourceLimits` 声明，默认仍 `--max-old-space-size=512` 无 prlimit），`code-exec` Python 沙箱也已由 F-54 支持 `resourceLimits`（POSIX `resource.setrlimit` 施加内存/CPU/文件尺寸/fd 限额，Windows 传该选项在 spawn 前 `PIG_PLATFORM_UNSUPPORTED` fail-closed），Tier-P Connector 子进程宿主也已由 F-64 支持 3 个通用 POSIX rlimit（`prlimit` 包装命令、清单 `resourceLimits` 透传、非 Linux fail-closed）；Tier-P 插件与 Connector 子进程的启动前 Platform Profile 画像门禁 `platformRequirements` 亦已由 F-63/F-65 支持（与 Unit 对齐，可选开启、默认不额外限制）；Windows Job Object/AppContainer、Linux cgroup/seccomp/namespace 强隔离选项仍属后续项。
- 能力令牌跨跳单调衰减链、跨机撤销 gossip（T-14）、L2 `h2s://` `revocations.gossip` 多跳防环中继（F-08）与持久化 Outbox 退避重试（F-16）均已实现；后续可做更大规模对端压力测试。
- ESLint `no-restricted-imports` 与 CI/`verify-all.mjs` 静态依赖边界门禁已落地（F-15）；ADR 审计剩余 1 个 `ADR-0041` 平台 API 引用启发式 WARN，可在不硬编码设备限制的前提下细化审计规则消除。

### P1 — 场景真实闭环与多端原生能力
- 提供 `U-01`~`U-04` 外部参数后实现树洞、课表、讲座、作业平台与真实邮箱 OAuth/IMAP 的专用 Connector 与端到端验收；明确 `U-06` 隐私偏好开关界面。
- Android 原生剩余：WebView 文件选择、麦克风运行时权限、Termux 受控拉起、`PigKeepAliveService` 在 `MainActivity` 的用户显式开关/开机自启（F-19）与 `NotificationBridgeService` 原生只读通知桥代码（F-31）均已接入并编译通过；仍需在真机上完成装机回归与通知使用权授权后微信通知链路验收、打通 Termux 回环拉取到场景 9 的管道，并评估完整 Node Runtime 内嵌 APK 方案。
- HarmonyOS 在 DevEco 模拟器/真机完成签名安装、SAS 配对、聊天/语音/审批闭环测试。
- 推进原生 WASAPI 双路硬件采集后端（实现 `AudioCaptureSource` 且 `isRealDevice: true`）接入 S06（F-01，接口与 `DualChannelCaptureSession` 已就绪）、ADR-0013 MV3 扩展在真实浏览器人工加载联调（F-02b）与真实桌面 Linux `secret-tool` 现场复验（F-03b）。Vault-backed OAuth token 存储（F-03a/F-18）与 MV3 选 tab 桥代码（F-02a）已完成。

### P2 — 生态开放、能源精算与自我演进常态化
- 建设 Tier-W WASM 能力沙箱（Host Function 白名单代理）后再开放不可信第三方插件市场；完善 `.pigpkg` SBOM 与社区 Registry 信任链。
接入系统原生电源事件推送（充电/拔电/休眠唤醒，当前仍靠快照轮询/`setSnapshot` 上报）与五步阶梯的模型内部 batch 张量参数级降载深化（Workflow 并发步数上限弹性降载已由 F-36/F-37 实现；Calc 检查点只读任务默认迁移后端已由 F-38 接入 `CalcCore.migrateTask`）。五步能源自治阶梯控制器（`EnergyAutonomyController`）已实现并接入 `EnergyCore` 真实预算/约束与 `WorkflowEngine` 检查点暂停/自动续跑链（F-34/F-35，默认 opt-in 开启：`/v1/energy/autonomy-ladder` 管理接口；第 1 步默认调用 `EnergyOffloadCoordinator`（严格限本节点+检查点+只读风险 Calc 任务走真实 L2 迁移，仅完成后计迁移数）、第 2 步真实 Display 通知防刷屏、第 3 步同时压缩非 AC 可分配能量预算 `E_allocatable` 与 Workflow ready wave 实际并发峰值上限（F-36/F-37）、第 4 步报告真实顺延候选与硬期限风险、第 5 步非交互任务触发 `PIG_ENERGY_CONSTRAINT` 检查点暂停并在 AC 恢复后自动续跑）。按日程（支持跨午夜时段与星期起始日锚定）/电源类型（AC/电池）/场景标签自动切换能源模式已实现（F-26/F-27：优先级仲裁、手动模式默认 15min hold 保护、低电禁切 Performance 与 Emergency Reserve 保护、规则持久化且重启后自动恢复 `unref` 定时循环、HTTP `admin` 管理接口 `/v1/energy/mode-schedules`）；规则窗口外不强行回退模式（保持当前模式不震荡）。
- 接入 Provider 真实价格/配额目录与多目标成本优化；跨分区独立 Lease Authority 与在线实例高可用协调。
- Evolution 在严格 shadow 与权限不变前提下扩展对 Workflow/Skill/Unit 提案的自动化测试与热更新覆盖。

---

## 7. 当前存在的问题（诚实清单）

以下问题在当前代码库中**仍然存在**，请在部署和依赖相关功能前知悉：

1. **场景 4 仍不能自动发帖或代操作你已登录的 ChatGPT 网页版**：Tier-2 `BrowserProfileHost` 与 Tier-1 `BrowserTabBridgeHost` 代码均已实现，S04 也已支持 opt-in 通过 `input.browserReader` 或 `input.tabBridge`（配 `bindingId`/`localToken`）读取页面 DOM 文本作为不可信参考上下文喂给模型讨论；但仍不会自动登录 ChatGPT、向网页内自动发帖或代你点击操作，`chatGptWebUsed` 恒为 `false`。未传浏览器桥且未配置外部模型 Provider 时，该场景仍走 `provider_chat_substitute` 降级路径并如实标注非 `full`。
2. **15 个场景中多数校园/社交/硬件场景仍是“桥接就绪 + 外部参数待填”**：没有真实树洞/教务/PKUKnow/作业平台账号与接口参数时，对应场景返回 `mock_fixture` 或明确缺失项说明；Android 原生通知桥（`NotificationBridgeService`）虽已写好代码，但未做真机授权与微信通知联调、且尚未自动接入场景 9 输入管道时，同样不能算场景 9 真实验收。
3. **Android 原生壳的剩余限制（部分已修代码、待真机验证）**：代码层已补齐 `WebChromeClient` 文件选择器与 `onPermissionRequest` 可信源麦克风授权、`RECORD_AUDIO`/`CAMERA` 权限声明、悬浮小猪前台服务化（`FloatingPetService`）与打开 App 自动拉起（手动关闭除外），且 Debug APK 可编译通过；管理 Termux Node 的 `PigKeepAliveService` 现已在 `MainActivity`「连接」菜单提供显式开关并在开启后随 App 启动自启（默认关闭，`BootCompletedReceiver` 仅在 `keepalive_enabled=true` 时于开机拉起）。但**上述保活/开机自启链路与整体壳行为尚未在本次改动后完成真机装机回归验证**，完整 Node Runtime 也未内嵌进 APK。若 APK 内网页能力异常，手机自带浏览器直接访问 `http://<电脑IP>:17890/mobile/` 可作为备选。
4. **Workflow / Agent 并发的剩余边界（早期“Workflow 全串行、无 Agent 并发池”表述已过期修正）**：Workflow 同一拓扑波次（`dependsOn` 均已完成）的无依赖步骤已按 `maxConcurrency` 有界并发执行（`Promise.all` 运行 ready wave，多步波次用 `waveLastOutput`/`waveSnapshotResults` 快照隔离 `lastOutput`，波内有兄弟步骤审批挂起时仍先持久化已成功兄弟输出并在 resume 时跳过重跑，测试见 `tests/workflow-parallel-sse-streaming-sync.test.ts`）；Agent 也已具备有界并发委派池 `delegateBatch`（`maxConcurrentChildren` 默认 4、上限 32，预算原子预扣，能力 `agent.delegate_batch`）。**仍存在的限制**：单次 `delegate` 调用与 Agent ReAct 主循环每轮工具调用仍为顺序同步等待（保证审批中断、预算与污点记账的顺序语义）；工作流并发宽度受 `maxConcurrency` 参数与单进程执行预算约束。SSE `/v1/stream/:taskId` 在 `resumeTask` 后沿用同一 `attemptId`（`attempt_id` 建任务后不可变）与单调 `chunkSeq`，同一在线 SSE 连接可跨暂停/resume 持续接收（已有同文件 SSE 跨 resume 不断连测试覆盖）。
5. **沙箱隔离强度的边界**：Tier-P 插件与 Unit 子进程目前主要依赖“独立进程 + 干净环境变量 + 白名单 RPC 代理”（Unit 可通过 `resourceLimits` 额外开启 V8 堆上限与 Linux `prlimit` CPU/文件尺寸/fd 内核限额，但默认不启用），未默认施加 Windows 低完整性级别/AppContainer 或 Linux seccomp/namespace 强内核隔离；恶意原生代码若被直接编译进白名单原生模块仍拥有宿主用户权限。`node:vm` 已禁用。
6. **跨机同步与大数据传输的剩余效率边界**：DataCore blob 已默认使用流式分块 Range 下载写入 `.part` 断点续传与原子改名（仅对端过旧不支持 Range 时回退 JSON base64），256 桶增量清单差量同步也已实现（F-04，opt-in `incrementalBuckets: true`，默认关闭）。剩余不足是：大并发/超大规模跨机同步吞吐尚未做压测；默认未开启增量清单时全量 `listVersions` 枚举在十万级以上对象规模下仍有开销。
7. **租约与状态一致性仍存在人工兜底环节**：外部邮件/消息等不支持幂等键的平台在网络闪断时可能已发出但客户端未收到确认——PIG 选择保守标 `uncertain` 并暂停，需要人工到发件箱核实后点“已发出/重试”（这是防重复发送的设计取舍，不是自动无感恢复）。跨机多分区同时写入非记忆类复杂结构仍依赖冲突人工裁决。
8. **模型与离线体验限制**：
   - 普通外部云模型在默认 `owned_nodes_only` 策略下收不到会议录音转写、微信摘要和个人电子书原文；若你希望用云端大模型总结会议，必须显式调整 DataFlow/策略（存在隐私外发风险，需自行权衡）。纯离线且无局域网模型端点时，LLM 步骤只会挂起等待恢复。
   - Embedding 在未安装/未拉取 bge-m3 或使用 `hash-fallback` 时，语义检索退化为确定性哈希向量（效果远不如神经向量，且会明确标注 `pig-deterministic-hash-1024`）；ASR 识别质量受 Paraformer 模型文件与录音采样质量影响。
9. **能耗估算为近似值**：PC 与 Android 缺乏统一精确到进程的瞬时功率计，`PowerSnapshot` 的功率/剩余时间部分是趋势估算（已标 `estimated`），长时间高负载或电池老化下保守预留 `E_cons` 可能偏保守或需 EWMA 积累校准；系统休眠时 JS 定时器不可靠，唤醒后补跑依赖恢复扫描。
10. **HarmonyOS 与桌面运行环境限制**：HarmonyOS HAP 未签名、未真机跑通；桌面 Python 宠物依赖 Windows 透明分层窗口与 Pillow/NumPy，在部分高 DPI 多显示器缩放或远程桌面会话下可能出现坐标偏移或帧率下降。
11. **线上运行进程不会自动热加载新代码**：如果你是从旧版本升级或刚拉取代码，已在后台运行的 `node apps/cli/dist/cli.js start` 进程内存中仍是旧逻辑，**必须重启后端进程**才能加载新构建的 `dist`。
12. **ADR 静态审计存在 1 个非阻断 WARN**：`scripts/audit-adr.mjs` 当前实测为 `0 FAIL / 7 PASS / 1 WARN`（`ADR-0041`“算力位置不写死”规则对 OS 原生接口/客户端文案中的平台引用与少量同行启发式提示，非阻断），按诚实原则保留未硬凑全 PASS。

---

## 8. 测试验证与安全使用须知

### 8.1 测试验证
- 全量测试会启动多个临时 Runtime 实例、子进程沙箱和监听随机端口的 HTTP 服务器。若并行跑多个重型构建/测试任务导致端口或 CPU 争抢，请串行运行 `node scripts/verify-all.mjs`。
- 最近一次权威验收报告位于 `docs/impl/verification-report.json`；`scripts/verify-all.mjs` 每次运行会在本地生成 `docs/impl/last-vitest-output.txt`（该日志含本机临时路径与用户名，已被 `.gitignore` 忽略，不会提交）。

### 8.2 安全使用须知（部署前必读）
- **不要提交或分享你的数据目录**：`data/`、`.pig-data/`、`logs/`、`.env*`、`*.key`、`*.pem`、`*.p12`、`*.keystore`、`local.properties` 均已在 `.gitignore` 中排除。运行后的 `data/vault` 存有你加密后的 API Key 与节点私钥，分享备份前务必排除。
- **不要把后端直接暴露到公网**：`--host 0.0.0.0` 只建议在可信家庭/校园专用网段或 Tailscale 私网使用。虽然非回环接口有强制鉴权，但当前开发态 L2 跨机链路默认可在应用层签名保护下走 HTTP（未默认强制 TLS 证书 pinning），对公网暴露应自行在前面套 HTTPS 反向代理或仅走 Tailscale。
- **妥善保管设备 Token 与 SAS**：SAS 码 5 分钟内有效，只在确认是你自己的设备时输入；手机遗失后可在本机撤销对应移动设备 Token。
- **插件来源**：只安装你信任来源的插件；安装第三方插件时仔细核对申请的权限（网络访问、数据读写、凭据引用）与目标域名。

---

## 9. 隐私与开源清理说明

本仓库在转为公开前执行了全量隐私审查与 Git 历史重写，措施包括：
- **从历史彻底清除**：所有包含桌面聊天侧栏（个人会话标题与用户名）、本地用户路径，以及拍到桌面微信联系人昵称、群名和聊天内容的全屏实拍/圈选截图，连同包含本机绝对路径的运行日志，从当前树和**全部历史提交**中移除（不只删除最新版本文件）。
- **文本与源码脱敏**：将历史文档、验证 JSON 与 Kotlin 源码中的个人 Tailscale 私网 IP、局域网 IP、手机 ADB 序列号和 Windows 用户名统一替换为 RFC 5737 文档保留地址或示例占位符。
- **旧 Release 与远端缓存清理**：原私有仓库中的测试 Release（其 APK 内嵌了个人 Tailscale IP）与旧标签已随远端仓库重建一并删除；开源仓库不包含任何 Release 二进制资产，不包含 `.env`、Vault 密钥文件或本地 `data/` 数据。
- **凭据核验结论**：历史与当前代码中所有形似 `sk-...` 的字符串经逐条核查均为单元测试中的虚构测试值（如 `sk-live-super-secret-123456`），**未发现真实 API Key、GitHub Token 或私钥泄露**。

---

## 10. 许可证

本项目基于 **[MIT License](./LICENSE)** 开源（`Copyright (c) 2026 Very12345`）。

你可以自由使用、复制、修改、合并、发布、分发及商用本软件，但须在软件副本或实质部分中保留上述版权声明与许可声明。软件按“原样”提供，不附带任何明示或默示担保。
