# PIG 总体规划书（合并定稿）

**项目全称**：PIG — Personal Intelligence Grid（个人智能网格）  
**版本**：v2.0 合并定稿（2026-12-27）  
**本文档地位**：PIG 的**唯一总体计划书**。本文将原始《PIG 完整总体计划书与后续设计交接文档 v1.2》、总体架构修订稿 v1.3、`ADR-0001~0044` 全部已确认与推荐决策、模型边界修订（ADR-0040/0041）以及后续用户拍板的实施红线合并为一份统一执行基线，并替代根目录早期的 Swarm WP0~WP4 文档对齐执行计划（旧 `PLAN.md` v1.0）。  
**历史存档说明**：`docs/PIG-总体架构-v1.2.md`、`docs/PIG-总体架构-v1.3.md` 与 `GOAL.md` 保留作历史过程记录，文首已标注“已合并”，不再作为独立计划执行入口；各专项细节设计与 44 条 ADR 的完整论证仍保留在 `docs/` 对应专项文档与 `docs/PIG-架构决策记录-ADR.md` 中作为本计划的附件参考。

**决策优先级裁决顺序**（从高到低）：
1. 用户明确拍板的已确认决策（v1.2 第十九部分“已确定/已明确要求”项、ADR 中标记“已确认”的条目、ADR-0040 模型边界、ADR-0041 算力位置不写死）；
2. 已确认的结构性边界关闭决议（ADR-0001~0006、0012、0036、0039~0042）；
3. 标记为“推荐（自动代定，可推翻）”的基线参数与工程默认值（ADR-0013~0035、0042~0044 等）——保留“可推翻”性质，不得伪装成用户已逐字拍板；
4. 待议事项与外部待填参数（`U-01~U-06`、各专项待议项）——**必须如实保持待议/未配置状态，不得伪造已确认或已接入**。

---

## 第一部分：项目愿景与设计原则

### 1.1 PIG 是什么
PIG（Personal Intelligence Grid）是一个**跨设备、模块化、开放式、可持续演进的个人智能环境**。它不是单一聊天机器人或单一 Agent 框架，而是由多个独立设备节点（Node）、领域能力模块（Core）、可组合计算组件（Unit）、外部应用连接器（Connector）、数据资源与插件生态通过统一契约组成。不同设备拥有不同操作系统、算力、能源状态和运行环境，在统一能力接口下协同工作，统一连接：
- 不同设备上的计算资源；
- AI 服务商、模型、外部端点与订阅（不设 Account Core，账号与秘密由 Connector `AccountBinding`（`connector-core` `AccountBindingRegistry` 已实现 F-46：仅存 `credentialRef` 元数据与精确域名白名单，禁止明文秘密字段，经 Vault `withCredentialProxy` 在目标主机校验通过后宿主侧代注入并自动脱敏；F-56 已把 `AccountBindingRegistry` 接入 `NodeRuntime.getAccountBindingRegistry()`（共享 runtime SQLite `db` 与真实 `CredentialVault`，跨实例/重启持久化）并新增主 HTTP 元数据管理路由：`GET /v1/account-bindings`（`?accountId=` 单查或 `?connectorId=` 过滤，`cores:read`）与 `POST /v1/account-bindings` / `/update` / `/delete`（`admin`），以及纯本地 URL 白名单预检 `POST /v1/account-bindings/check-target`（`cores:read`，不解密秘密、不发网络请求）；HTTP 只收发元数据，绝不开放任意 URL 的远端秘密代注入/解密接口，OpenAPI 171→175 paths）+ Credential Vault + Provider Core 管理）；
- 个人文件、知识、长期记忆与技能；
- 各类智能体及其持久任务；
- 外部应用、网站、CLI 与自动化流程；
- 跨设备信息展示、悬浮宠物与语音交互；
- 个人日程、信息获取与主动服务；
- 插件生态与受控自我演进；
- 多设备电力、续航与算力分配。

最终目标：PIG 在授权范围内理解当前环境、记住重要信息（并严格区分事实与推测）、选择合适的设备与工具、离线自治、持续扩展能力，并始终由用户掌控。

### 1.2 九条核心设计原则
1. **原子化与模块化**：Core、Unit、Plugin 责任边界清晰；不为抽象而无限拆模块，也不允许单一模块包揽一切。
2. **跨设备协作**：设备是独立 Node，可加入或离开 Grid，通过统一接口协作，不要求所有能力集中在一台设备上。
3. **高度可定制**：用户自主选择安装哪些 Core/Unit/Plugin，配置资源、设备、权限和运行策略。
4. **开放生态**：允许官方、社区、用户与 Evolution Core 创建、发布、维护插件，但必须经过来源信任、权限与沙箱门禁。
5. **自我演进（受控）**：Evolution Core 能发现能力缺口、研究接口、生成/修复插件与工作流提案；但绝不无审批自动改写生产权限或自行新建 Core。
6. **离线优先**：本地能力不依赖云端持续在线；断网时 Node 尽量独立运行，重要任务具备离线预检、能源预留、检查点与恢复机制。
7. **能源感知**：调度必须同时考虑供电类型、电量、功耗估算、设备温度、充电质量与任务截止期限。
8. **用户控制**：默认开放优先（已授权范围内低风险只读零弹窗），但用户保留对敏感数据出境、外部副作用、资源消耗和不可逆行为的最终控制权，并有一键急停。
9. **场景驱动**：重要场景反向追溯到 Core、Unit、Connector、协议、平台、权限、能源预算和可验证验收标准；未按 12 项证据链实测前不得标“已实现”。

### 1.3 非目标
PIG 不追求：万能单一 Agent；所有设备安装完整系统；所有设备同一 Runtime；所有功能强行单一通信协议；每个小功能都升为 Core；不必要的重型分布式集群框架；让 Agent 无限修改底层架构；用繁琐权限牺牲基本可用性；在能源/算力/数据不可用时承诺任务必然完成；**本地内置/预下载通用 LLM 底座**（见 ADR-0040）。

---

## 第二部分：核心概念、分层与 Core 体系

### 2.1 核心概念
| 概念 | 定义与边界 |
|---|---|
| Grid | 用户授权的一组 Node 构成的整体个人智能网络 |
| Node | 独立设备或独立运行环境，拥有自己的身份密钥与本地持久状态 |
| Runtime | Node 上承载 Core 实例、Unit Host、Plugin Host、横向服务与网关的执行环境 |
| Core | Grid 级逻辑领域子系统，可在特定 Node 上有 Core Instance 部署/合并部署 |
| Unit | 实现具体可执行能力（如代码执行、ASR、Embedding、电源采集）的可组合组件 |
| Plugin | 生命周期、权限、签名与分发单位，包含 Manifest、权限声明和注入脚本/连接器逻辑；**Plugin ≠ Unit**（一个插件可提供多个脚本用途或包装多个 Unit/能力） |
| Connector | 面向外部应用/平台/数据源的连接器组件，遵循 `ConnectorContract` |
| Package Manager / Plugin Registry | 负责包验签、版本、依赖 lock、原子切换、权限差集与回滚的横向设施 |

### 2.2 四种协作/部署模式与部署策略
- 支持 **Standalone（单机）**、**Local Grid（局域网自有节点）**、**Federated（可信多节点）**、**Replicated（多副本数据/状态）** 等部署形态；`Deployment Policy` 决定各 Core 实例、默认安装 Unit 与模型文件、数据副本数、自动安装白名单与能源策略（F-41 已提供 `deployment-policy.ts` Zod 模型、四种模式预设、不变量与 ADR-0040 垂类模型白名单校验、SQLite 持久化（并支持从 `pig.config.json` 的 `deployment.policy` 或普通 `deployment` 字段种子读取，优先级为运行时显式 `setDeploymentPolicy` 落库 > 配置文件种子 > 默认 `standalone` 模板；配置内 `policy` 违反不变量时 fail-loud 抛 `PIG_INVALID_ARGUMENT`）、`energyPolicy.reservePercent` 真实联动与 `isCoreEnabledInPolicy`/`evaluateAutoInstallPermission` 决策函数及 `GET/POST /v1/deployment-policy` 接口）。默认预装模板只是部署配置，不是架构禁令。**显式编排执行器（F-43，默认 dry-run）**：`planDeploymentActions` 与 `NodeRuntime.applyDeploymentPolicy`（HTTP `GET /v1/deployment-policy/plan` 只读预览 `cores:read`、`POST /v1/deployment-policy/apply` `admin`）已实现——默认 `dryRun: true` 零副作用只输出计划；显式 `dryRun: false` 必须提供非空 `approvedBy` 审计身份（缺失抛 `PIG_INVALID_ARGUMENT`），只对策略白名单内的候选调用 `pluginEcosystem.ensureEnabled` 做本地 bundled 包安装/启用并逐项按 `{ ok, enabled }` 真实结果记账，非白名单候选一律跳过。剩余诚实边界：模型权重绝不自动下载（`modelPresence` 未探测时如实报 `null`），`defaultUnitIds` 自动安装与按 `enabledCoreIds` 自动启停 Core 实例的编排未接入（`informationalCoreExclusions` 仅作信息提示不杀 Core 进程）。 `defaultUnitIds` 计划可见性已由 F-57 补齐（此前字段在 Schema 定义后在 plan/apply 零引用）：`planDeploymentActions` 输出 `plan.units`（`BUNDLED_UNIT_PACKAGE_IDS` 精确 5 个 `@pig/unit-*` 本地内置包，`present` 未探测为 `null` 绝不猜测；已在本地的标 `already_present_noop`，内置未确认的标 `plan_local_bundled_unit_config`，外部非内置 Unit 走 `evaluateAutoInstallPermission` 校验 `autoInstallAllowlist` 与 `allowNetworkAutoInstall`——未放行标 `skip_denied_by_policy`，放行的外部 Unit 也仅标 `plan_external_unit_install`），`applyDeploymentPolicy` 额外返回 `unitResults`/`unitSummary` 且 Unit 的 `applied` 恒为 `false`（绝不下载外部 Unit 包、绝不把 Unit ID 传给插件 `ensureEnabled`、绝不伪造已安装或已启动）。 `energyPolicy.preferLocalCompute` 与 `minBatteryPercentForCompute` 接线已由 F-58 落地：`CalcCore.scorePlacement` 新增可选 `preferLocalCompute`（映射 `local_first` 加分，显式 `userPreference` 优先）与 `minBatteryPercentForCompute`（仅对非 AC 且实测 `soc` 低于阈值的候选返回 `rejected.reason='deployment_min_battery_for_compute'`；AC 节点豁免、`soc` 未知不乱拒；不传字段的既有调用零行为变化），`NodeRuntime.scoreDeploymentPlacement` 从 `getDeploymentPolicy().energyPolicy` 自动注入两项策略值并返回 `appliedEnergyPolicy`，新增只读 HTTP `POST /v1/deployment-policy/placement-score`（`cores:read`），OpenAPI 175→176 paths。 本地模型/Unit 存在性探测默认值已由 F-59 接入 `applyDeploymentPolicy` 与 HTTP `/plan`：`NodeRuntime.probeDeploymentModelPresence` 经 `mapDeploymentModelIdToCatalogKeys`（严格同模型映射，`bge-m3`/`Xenova/bge-m3`↔catalog `bge-m3` key、`paraformer`/`paraformer-zh-int8`↔paraformer catalog key，显式排除 `bge-small-en` 等异构变体串配）调用 `ModelStore.isInstalled`（检查 `manifest.lock.json` 且 `checkModelComplete` 必需文件全部在盘）给出真实布尔 `present`；`probeRuntimeUnitPresence` 按 runtime 实际配置的 Unit 宿主集合给出 `present`（仅表示 Unit 宿主已配置，不等同模型权重已装）；显式传 `opts.presentModelIds`/`presentUnitIds` 仍优先覆盖，返回 `localPresenceProbe` 标明来源（`model_store_isInstalled`/`runtime_unit_hosts`/`caller_supplied`），Unit `applied` 仍恒为 `false` 不触发安装。 `dataReplicaCount` 与 DataCore 存储策略的接线已由 F-68 补齐（此前只在校验不变量中出现，未传给 DataCore）：新增纯计划器 `planNamespaceReplicaPolicies` 与 `NodeRuntime.applyDataReplicaPolicy(opts)`（`dryRun` 默认 `true` 只读预览并标明命名空间是否存在与当前 `replicaCount`；`dryRun:false` 在 `approvedBy` 非空 **且显式传入非空 `namespaces` 数组（1..50，绝不默认全量改写所有命名空间）** 时才逐命名空间调真实 `DataCore.setNamespaceStoragePolicy(ns, { replicaCount })` 并回读核验 `matchesTarget`，使对象的 `localStorageStatusDetail.desiredReplicaCount` 与 `resolveStoragePolicy` 继承值真实反映策略值，重启持久化；目录级/Object override 优先级仍高于命名空间默认；同时 `applyDeploymentPolicy` 返回只读 `dataReplicaPlan`）。新增 HTTP `GET /v1/deployment-policy/data-replicas`（`cores:read` 只读预览）与 `POST /v1/deployment-policy/data-replicas`（`admin`，默认 `dryRun:true`），OpenAPI 181→182 paths。注意 `replicaCount` 设置的是期望副本数目标，**不等于**自动后台跨机拉取 blob 填满副本（实际完成副本数 `persistentReplicaCount` 仍按真实 placement 行统计，不伪造）。

### 2.3 18 个 Core 定稿职责表（v1.3 §4.1 合并定稿）
| # | Core | 领域职责 | 明确不管的事 | 初期部署形态 |
|---|---|---|---|---|
| 1 | **Setup Core** | 安装、初始化、密钥/身份引导、环境自检（Cedar/Node/SQLite/libc/Termux/ADB 引导）、自启动与 Platform Profile | 运行期权限审批（Policy） | 每 Node 按需，Runtime 自带基础引导 |
| 2 | **Remote Core** | 网络组网、UDP/Tailscale 发现、SAS 配对与用户确认互信、可达端点地址簿、连接管理与签名防重放 | 业务数据语义 | 各 Node Runtime 内置 |
| 3 | **Provider Core**（含内置路由模块） | AI 服务商、模型目录、模型端点健康/熔断、Token 用量累计、候选回退与 DataFlow 过滤路由策略 | 凭据明文保管（Vault）；外部价格账本未接前不伪造计费 | 联网主力或各 Node 本地缓存配置 |
| 4 | **Calc Core** | 计算能力发现、任务算力画像匹配、执行位置选择、任务启停与检查点迁移协调 | 决定电量能否用（Energy 给约束） | 参与调度的 Node 本地实例协作 |
| 5 | **Energy Core** | 汇总 PowerSnapshot、能耗区间估算与 EWMA 自校准、能源预算账本、红线与软/硬约束、能源模式 | 直接替 Calc 选全部位置（与 Calc 双向接口协作） | **每 Node 本地必须有自治实例** |
| 6 | **Agent Core** | Agent 角色与生命周期、有界 ReAct 循环、任务分派与受控子 Agent 委派、多 Agent 预算汇总与污点继承 | 自改权限规则、绕过网关直执行高风险工具 | 交互主力或任务执行 Node |
| 7 | **Analysis Core** | 需求理解、前置一次任务拆解、输出结构化 `TaskComputeProfile` 与依赖 DAG 提案 | 具体工具执行 | 随 Agent 逻辑同进程内部模块或独立服务 |
| 8 | **Chat Core** | 纯聊天多轮会话线程（Session History 消息索引）、人格配置、情绪标签交流、经 Context/DataFlow 门控的模型对话 | 长期记忆权威表（Memory） | 交互 Node |
| 9 | **Memory Core**（含 Skill 子模块） | 长期记忆（提取、冲突、五护栏、晋升、BM25+向量 RRF 检索、`memory_ops` 合并）；Skill 索引卡、草稿推荐与效果统计 | Skill 包分发（Plugin Registry）、Knowledge 原文存储（Data Core） | 权威指定托管 Node + 本地写/合并 |
| 10 | **Evolution Core** | 能力缺口分析、接口研究、生成/修复 Connector 等草稿（及提案级 Unit/Workflow/Skill 草稿）、沙箱 fixtures 与 shadow 测试、热装提案、监控回滚 | 生产运行容器（Runtime）、自行签发权限、自行新建 Core、无 shadow 自动热换 | 算力与存储充裕的主力 Node（离线分区无它不影响已装插件） |
| 11 | **Data Core** | Namespace、Manifest 权威元数据、Object 存取与版本 DAG、256 桶 Merkle、Placement、Pin、安全 GC、离线合并、Search Index 协调、ACL | 记忆陈述语义（Memory）、对话线程语义（Chat） | Namespace 指定权威托管 Node + 各 Node 副本/本地实例 |
| 12 | **Search Core** | 跨源联邦检索编排（本地索引 + 动态 Connector/插件搜索源）、超时隔离、URL 规范化去重、RRF 排序与来源引用、实时 ACL | 写特定站点爬虫（Connector 做）、长期兴趣权威存储（Memory 做） | 按需与调用方同 Node 或共享实例 |
| 13 | **Workflow Core** | 通用确定性任务管线/DAG/状态机、步骤重试超时、租约 fencing、定时/事件触发、审批与认证挂起、副作用 `uncertain` 保护 | 用户日程语义（Routine 做）、主动打扰判断（Life 做） | 各 Node 可跑本地执行器；权威定义可存 Data Core |
| 14 | **Routine Core** | 个人日程、课程作息/日历、周期规则、免打扰时段、提醒投递（调 Workflow 或 Display） | 自实现通用 DAG 执行器 | 本地优先，跨设备同步规则 |
| 15 | **Life Core**（初期合并于 Routine） | 用户活动状态感知、主动服务时机判断（`ProactiveTrigger`）、频率抑制与白名单裁决 | 直接执行外部副作用、绕过静默时段 | 初期作为 Routine Core 内独立子模块（保留接口） |
| 16 | **Display Core** | 通知收件箱与分级投递、UI 事件流与目标屏幕路由、审批卡片契约、跨设备文稿展示接口、状态可视化数据 | 模型推理、消息源认证 | 每个有交互界面的 Node 本地实例 |
| 17 | **Pet Core**（可选） | 宠物交互编排（语音输入/通话、悬浮输入、动作语义映射、应用唤起）经 `PetAdapter` 驱动软硬件 | 电机底层裸指令直发（必须过独立安全门控） | 软件悬浮 Pet 先行；硬件走 Device Connector 适配 |
| 18 | **Camera Core**（可选） | 摄像头会话、显式采集开关、帧获取、隐私可见指示与空闲休眠生命周期 | 长期视觉特征画像决策（Analysis/Agent） | 摄像头所在且授权开启的 Node |

**明确不设立的 Core（ADR-0012/0035/0036/0001）**：不设 `Account Core`（账号元数据归 Connector `AccountBinding`，秘密归 Vault，AI 订阅归 Provider）；初期不独立设 `Router Core`（归 Provider Core 内置路由模块）；不设 `Context Core`（Context Manager 为 Runtime 横向服务）；不设 `Integration Core`（Connector 框架在 Runtime，业务归各领域 Core）；不设独立 `Skill Core`（Skill 子模块归 Memory Core）。新建 Core 必须论证独立领域模型与权威状态，记 ADR 并经用户批准。

### 2.4 横向基础服务与依赖单向规则
横向服务（Runtime 内置，非 Core）：`Context Manager`、`Event System`（Outbox/Inbox/DLQ）、`Protocol Adapters`（MCP/A2A/AG-UI）、`Policy Engine`（Cedar + Grant + Permit）、`Capability Registry` 与 `Capability Gateway`、`Credential Vault`、`Package Manager`、本地 Observability/审计。每个 Node 本地保有最低限度实例以保证 Standalone Offline 可用。

依赖规则：
- 箭头方向 A → B 表示 A 经公开接口/事件依赖 B，禁止反向私有依赖与跨 Core 直连私有表；跨 Core/跨模块执行统一走 `CapabilityGateway`（带输入 Schema 校验、真实风险合并、Policy 门控、审计与超时）。
- Policy Engine 位于最底层，自身不回调上层业务（可通过事件回调广播吊销与急停）；Data Core 不反向调用 Memory/Agent 内部逻辑；Energy 与 Calc 通过接口交换约束与实测能耗反馈。
- 代码包单向依赖：`contract` 零内部依赖；Core 包之间禁止直接 import 实现类（用 `@pig/contract` 端口接口注入）；`runtime` 负责总装配。

---

## 第三部分：模型边界与垂类计算（ADR-0040 / 0041 / 0042，已确认红线）

1. **通用 LLM/VLM 只走外部 Provider（ADR-0040）**：PIG 代码库不存在本地通用 LLM/VLM 推理逻辑、GGUF 下载地址或打包脚本，也不负责启动本地大模型进程。通用对话、推理、摘要用 `provider-core` 调用户已有的外部 OpenAI 兼容 HTTP/SSE 端点、Anthropic `/v1/messages` 适配或用户授权的浏览器会话。支持 Web 会话时也必须经 Connector 接口与用户授权。
2. **本地只运行垂域专用小模型（ADR-0042）**：首版仅允许 **ASR（Paraformer，`sherpa-onnx`）** 与 **Embedding（`Xenova/bge-m3` 1024 维，`pooling:'cls', normalize:true`）**；**OCR 仅交付接口契约包**（`units/ocr-contract`，零模型零引擎依赖，选型待议）。本地哈希向量开发回退必须使用独立 `modelId`（如 `pig-deterministic-hash-1024`）显式标注，绝不冒充神经向量。
3. **离线无模型行为**：外网断开时优先路由到局域网可达且符合 DataFlow 的用户已配置模型端点；单机彻底离线且无任何可用模型端点时，需要 LLM 的 Workflow/Agent 步骤持久化为 `paused_checkpoint`（`deferred_reason: 'no_available_model_provider'`），如实报告不伪造回答、不临时下载本地 LLM；本地 BM25/关键词检索、本地日程、脚本计算和已安装的 ASR/Embedding 照常执行。
4. **算力位置不写死（ADR-0041）**：代码不得硬编码“手机禁止跑 ASR/Embedding”等规则。垂类模型统一以 Compute Unit 注册到 Capability Registry，由 **Calc Core 按已装 Unit/模型、算力、Energy 约束、数据本地化与可达性动态选址**。原生 ONNX 推理跑在独立子进程 Unit Host 而非 `worker_threads`，保护主 Runtime 不被原生段错误击垮。
5. **DataFlow 标签统一**：废弃旧 `local_models_only` 标签，统一使用 **`owned_nodes_only`**（数据仅限本机或已验证的自有受信 Node/端点处理，禁止发往外部第三方云 API）。会议录音、微信通知、个人电子书等敏感内容（U-06）默认严格 `owned_nodes_only`。

---

## 第四部分：统一协议与外部协议适配（ADR-0017~0022）

1. **唯一内部语义权威**：所有跨边界消息用 TypeScript + Zod（`zod@4.6.7`）定义 `PigEnvelope`/Contract Schema 与 `PigError`，携带 `contractVersion`；错误码、事件类型等枚举采用开放字符串校验（已知常量 + 未知值兜底分支），关键语义必须放在稳定主字段而非扩展字段。
2. **分层传输**：
   - **L0（Node 进程内）**：必须经 `CapabilityGateway`（输入/输出 Schema、Policy、Permit、超时、审计）——同进程不等于免检。
   - **L1（本机前端/CLI/子进程 ↔ Runtime）**：本机 HTTP/1.1 JSON + SSE（默认 `127.0.0.1:17890`），以及子进程 stdio/IPC JSON-RPC 帧（插件、Unit Host、Tier-P）。绑定非回环地址必须显式配置并强制认证。
   - **L2（跨 Node）**：目标为 HTTPS / HTTP/2（`node:http2`）+ SSE（当前工程同时支持明文 h2c 传输体配合应用层 Ed25519 请求签名；非回环必须验签，绑定非回环明文需显式开启并强制认证）。支持取消消息（`AbortSignal`/`PIG_CANCELLED`）、版本握手（主版本不符返回 `PIG_VERSION_INCOMPATIBLE`；协商 `maxInlineBytes` 默认 256KB，超限传 `ObjectRef` 不内联大文件）、流式 `chunkSeq`/`lastReceivedChunkSeq` 续传与窗口越界 `resync_required` 对账。
3. **外部协议适配边界（ADR-0018）**：
   - **MCP**：仅作工具/资源接口；PIG 暴露 MCP Server 默认对非回环关闭，开启须用户授权配置并强制节点签名或管理级令牌鉴权，绝不无认证裸露；目标完整支持 Streamable HTTP 与 OAuth 2.1 子集（已接入官方 `@modelcontextprotocol/sdk` 的 stdio 与 Streamable HTTP 客户端，支持 OAuth 2.1 PKCE 回环自动授权流、Vault 加密 token 持久化与 refresh_token 自动换票，见 T-06/F-03a/F-09/F-11/F-18）。
- **A2A**：只用于边界对接外部独立 Agent，不作为 PIG 内部 Node 间 RPC；对外适配须保持 taskId/contextId 绑定一致与真实取消/恢复。A2A v1 状态映射保真与 `pigStatus` 防伪已由 F-73 补齐：修复此前 `taskToA2aV1` 把 `pigStatus` 写在顶层 `Task.metadata` 而 `a2aV1TaskToPig` 只读 `status.metadata` 导致 `paused_checkpoint` 往返退化为 `running`、以及 `a2aV1StateToPig` 盲信 `metadata.pigStatus`（可注入任意状态或在 `TASK_STATE_WORKING` 上伪造 `succeeded`/`cancelled` 终态）的问题；现 `a2aV1StateToPig` 要求 `pigStatus` 属于 canonical `TASK_STATES` 且与 wire state 一致（`PIG_TO_V1_STATE[cand] === wireState`），全部 9 个 PIG canonical 状态精确往返，`status.metadata.pigStatus` 中的合法暂停提示优先于 `'working'` 别名冗余值；`handleV1Stream` 在存在有效 `pigStatus` 覆盖提示时向 `statusUpdate.metadata.pigStatus`（官方字段）下发提示，`SubscribeToTask` 变更检测同时比较解析后的 PIG 状态使 `running → paused_checkpoint`（同为 `TASK_STATE_WORKING`）也能触发 `statusUpdate`。**诚实剩余**：A2A 1.0 枚举无 `paused_checkpoint` 专属值，wire 仍为 `TASK_STATE_WORKING` + 显式 `metadata.pigStatus`/`downgradeWarnings` 降级提示（未携带提示的外部标准客户端仍按标准理解为工作中）；`SendStreamingMessage` 当前为执行完成后快照序列下发而非实时增量流，`SubscribeToTask` 为 150ms 轮询且超时静默结束。
   -     - **AG-UI**：Display/UI 事件经 AG-UI Adapter 映射兼容前端，内部保留完整 PIG 事件与跨屏/审批语义（取消、失败、挂起不得误映射为运行完成）。挂起映射保真已由 F-50 补齐并修正：引擎 `persistCheckpointPause` 实际只发 `checkpoint_notice`（携带 `status: 'paused_checkpoint'`、`deferredReason`）而不发 `interrupt`/`end` chunk，此前 AG-UI mapper 把它仅当 `STATE_SNAPSHOT` 导致 `lastStatus` 不更新、`nativeInterrupt=true` 也不发 interrupt outcome；现 `checkpoint_notice` 带暂停状态时（非暂停的普通 checkpoint 通知仍原样单发 `STATE_SNAPSHOT`）更新 `lastStatus`，`nativeInterrupt=false` 时同时下发 `CUSTOM pig.task.status`（`status=paused_checkpoint` 等），`nativeInterrupt=true` 时下发官方 `RUN_FINISHED(outcome.type='interrupt')`（`reason` 取真实 `deferredReason` 如 `energy_constraint`/`waiting_partition` 而非笼统 `human_approval`），`AgUiStreamMapper` 终态收尾与尾随无 `status` 的 `end` 去重且绝不补发伪 `RUN_FINISHED`；`mapRunEnd` 对 `paused_*`/`uncertain`/`running`/`queued`/`unknown` 等非 `succeeded` 状态一律不映射为普通 `RUN_FINISHED` 成功，`http-server.ts` 的 `/v1/ag-ui/stream/:taskId` 在 `lastSeq` 断线重连且任务当前处于暂停态时也补发一次当前暂停状态/interrupt outcome（避免只收到裸 `RUN_STARTED` 误判仍在运行）。
   - **CloudEvents**：内部事件信封采用 CloudEvents 1.0 兼容字段（`id/source/specversion/type/subject/time/data` + `traceparent` 等扩展）。**OpenTelemetry / Trace Context**：内部已传播 W3C `traceparent`（F-44/F-45：`EventBus.publish` 未传时自动生成、合法值原样传播、非法值净化；`H2RpcClient` 出站请求携带合法 `traceparent` 头，`H2RpcServer` JSON 响应回传同源 traceId 的新子 span `traceparent` 头，签名计算在其之前不受影响）；OTLP 外发导出器已由 F-60 实现（`packages/events/src/otlp-exporter.ts` 的 `OtlpTraceExporter`，默认 `enabled: false` 零 OTLP 外发——必须显式 `enabled: true` 并显式调用 `start()` 定时器或 `flush()` 才会发出 OTLP/HTTP JSON POST；`attachEventBus` 在 disabled 时不订阅）：支持从事件 `traceparent` 解析映射 `traceId`/`parentSpanId` 并铸造新 `spanId`（非法/缺失 `traceparent` 铸造新非零 traceId、不写 `parentSpanId`），输出标准 `resourceSpans`/`scopeSpans`/`spans` 结构（`kind: 1`、`startTimeUnixNano`/`endTimeUnixNano` 十进制纳秒字符串），**绝不把 `event.data` 正文或自定义 headers（如 Authorization）导出到 span 属性/请求体**；端点安全上禁内嵌 userinfo、非回环明文 http 默认拒绝（需显式 `allowInsecureHttp: true`），有界队列满时丢弃计数 `droppedQueueFull`，单飞 `flush`、HTTP 非 2xx/超时/网络错只在 `failedSpans`/`exportErrors`/`lastError`（header 值脱敏）计数而不抛给事件发布方，且只有 2xx 才计入 `exportedSpans`；纯 planner/映射函数 `cloudEventToOtlpSpan`/`buildOtlpTracePayload`/`normalizeOtlpEndpoint` 已导出。自动外发到外部遥测服务默认保持关闭（需用户显式配置 collector URL 并开启 `enabled`）。运行时生命周期与运维接口已由 F-61 接入：`NodeRuntime.startOtlpTraceExporter` 要求显式 `enabled: true` 与非空 `approvedBy`（审计发布人）并在构造校验新配置通过后才替换旧实例（非法新配置不会杀死健康旧导出器），`stopOtlpTraceExporter` 先退订再停定时器做最终 flush 并保存 `lastOtlpStats`，`performStop` 自动清理活跃导出器；主 HTTP 提供 `GET /v1/observability/otlp`（`cores:read` 状态与统计，绝不返回 headers）与 `POST /v1/observability/otlp/start` / `POST /v1/observability/otlp/stop`（均 `admin`，默认事件匹配 `pattern` 为 `ai.pig.*`），OpenAPI 176→179 paths。
4. **跨机身份认证与防重放（ADR-0019）**：Node 长期 Ed25519 密钥对绑定 `nodeId`（私钥由 Vault/文件加密保护）；首次配对使用 **6 位 SAS 码**双端核对，**用户确认后才写入互信表**（防自动中间人）；HTTP/签名请求绑定 `method + pathname + bodyHash + ts + nonce + nodeId`，时间窗 ±120s，`nonce` 在 SQLite 持久防重放；验签通过后强制使用认证出的 `nodeId` 作为调用主体，不信任 body 中的 `caller`。
5. **移动设备与细粒度授权**：局域网非回环访问 API 必须持有有效凭证（互信节点签名或配对签发的设备 `Bearer Token`）；设备 Token 只存 SHA-256 哈希、明文仅在配对确认成功时返回一次（SAS 必填，5 分钟有效期、错 5 次锁定、按 `pairingId` 隔离防锁死他人）。提供细粒度 scope（`chat/voice/memory:read/memory:write/approvals:*/scenarios:run/plugins:*/cores:read` 等），写接口与高副作用模式必须匹配更高 scope；HTTP 安全上禁止裸 `CORS *`、拒绝跨站 `Origin` 写请求与 `text/plain` 简单请求 CSRF。

---

## 第五部分：权限、凭据与审计（ADR-0012、0023~0028、0038）

1. **8 授权维度 × 4 时效**：Capability、Resource、Operation（参数级约束）、Node、Duration、Data Flow、Resource Limit（配额账本）、Purpose × `Once / Task / Session / Persistent`（支持 TTL 时长的 Grant）。Grant 匹配必须在 Node、时效次数、用途、域名/路径边界（如 `good.com` 不匹配 `good.com.evil.org`）与配额上全部生效；配额账本在 SQLite 事务中预扣，超额拒绝或转审批。
2. **Cedar 策略内核（ADR-0023）**：`@cedar-policy/cedar-wasm`（`/nodejs`）真实求值，隐式默认拒绝，`forbid` 高于一切 `permit`/Grant/Permit；用户持久授权结合 Grant 与模板化约束，策略库持久化在本地 SQLite 重启不丢，求值支持 Namespace/目录父链 `resourceParents`。Grant 不能覆盖显式 `forbid`。
3. **风险三档四态与 AI 修正（ADR-0027）**：决策为 `auto_allow / policy_allow / require_approval / forbid`。风险 = 静态基线（`read_only:120 / local_write:350 / external_side_effect:580 / irreversible:800`）+ 确定性加成（敏感度、不可逆性、爆炸半径、预算余量、外部污点等）+ 有界 AI 修正（`intentAlignment` 与截断在 `[-100,+300]` 的 `suggestedRiskDelta`）。AI 超时/故障时低风险照常放行，中高风险与带污点副作用保守转审批。防疲劳：拒绝冷却（默认 10 分钟）与每分钟打断上限（主链申请接口已具备，持续接入审批面板）。
4. **ExecutionPermit（ADR-0024）**：Ed25519 签名执行票绑定 `principal/action/aud/canonicalParamsHash(RFC 8785 JCS)/scopeConstraints/expiresAt/maxUses`；执行前重算实际参数规范化哈希核对（先规范化：路径 realpath、URL 含 userinfo 区分、NFC、JCS），Once 票在 SQLite 事务中原子核销防并发双花（跨进程实测严格单胜者）；使用执行器规范化参数执行防 TOCTOU。跨机签发票携带 `issuerPubKey` 并结合互信签发者白名单验签与防重放。
5. **能力令牌与污点（ADR-0025 / 0019）**：目标为 Ed25519 令牌链单调衰减（子 ⊆ 父）与跨插件 `effectiveScope` 交集（已提供交集辅助函数，并实现跨跳证明链逐跳 Ed25519 验签——根公钥钉扎、链链接核对与能力/时效/aud 逐跳衰减校验，见 policy `engine.ts` 与 T-14）；**外部污点跟踪（`paramsContainUntrusted`）**已接入 Agent 会话与 Policy：网页/邮件/外部文档工具结果带污点，后续非只读副作用强制升档为 `require_approval`（F-76 修复 `detectExternalToolTaint` 只匹配无属性 `<untrusted_external_data>` 而漏检标准带 `source` 属性包装标签导致污点未传入后续副作用调用的问题）；F-76 同时为 `<untrusted_external_data>` 与 `<untrusted_tool_result>` 的正文内嵌标签标记做 `&lt;` 中和、为 `tool` 属性做 XML 转义，防止不可信内容经闭合标签或工具名引号逃逸不可信块（属提示层隔离加固，与 Policy 污点审批纵深配合而非替代）。
6. **Credential Vault（ADR-0012/0026）**：AES-256-GCM DEK/KEK 信封加密。Windows 默认真实 DPAPI 保护主密钥（自检失败如实降级记录 `vaultProtection` 原因）；非 Windows 支持口令 `passphrase`（Argon2id）、显式 `file_key` 及系统 CLI 子进程保护的 macOS Keychain（`security`）/Linux Secret Service（`secret-tool`）模式（不走 D-Bus 原生模块；Linux 真桌面 Secret Service 会话现场 E2E 仍为 F-03b 开放项）。秘密只经 `credentialRef` 引用；凭据目标主机固定白名单（禁止调用参数覆盖服务器地址盗秘密），返回前剥离 `Set-Cookie`/`Authorization` 并做秘密字符串扫描脱敏；插件只能读取本插件归属秘密，卸载清理私有凭据；支持 Vault 内部代签接口（`signWithCredential`）。
7. **离线专用 Task 权限票（ADR-0038）**：离线预检通过后 Policy 可签发绑定 `taskId/attemptId`、动作集合 `actions`/`resourceScope` 资源约束与保守工期的 Task 时效票（多步任务不锁死单一参数哈希），避免长任务中途普通短 TTL 票过期。
8. **审计、撤销与急停（ADR-0028）**：`audit_log` append-only + `prevHash` 哈希链（字段含 actor、action、`paramsHash`、`permitId`、`decision`、detail 内 `policyBundleHash`、命中策略 ID、AI 理由，附 `verifyAuditChain` 验证）。撤销授权与急停立即在本地生效并触发事件钩子：广播 `ai.pig.permission.revoked` 同步他机吊销表，取消关联运行中 Workflow 任务；急停期间非交互写与代码执行一律拒绝（Gateway 纵深防御即便误标只读也拦截）。

---

## 第六部分：Event System 与可靠投递（ADR-0020）

1. **语义**：不承诺跨网络传输 exactly-once，采用**至少一次投递 + 消费端幂等去重（逻辑效果一次）**；提供 `withInboxTx` 使内部 SQLite 业务写与 Inbox 完成标记同事务提交。
2. **Inbox**：业务 handler 成功后才原子写入 `delivered` 标记（绝不在业务执行前先占完成坑）；失败指数退避重试（默认 3 次）后入持久 DLQ；启动时 `recoverPendingDeliveries()` 恢复未完成的 pending 投递。外部不能靠伪造不同 `consumerId` 绕过同一订阅的 `eventId` 去重。
3. **Outbox**：业务状态与待发事件同事务入 Outbox；后台自动投递器支持目标 URL 路由、10s 请求超时与单飞锁安全释放、跨节点签名头注入、指数退避与重试上限进 DLQ。`onIngest` 业务处理失败时不返回成功 ACK（HTTP 全失败返回 503），防止发送方误标已送达。
4. **DLQ 与空洞补拉**：提供 `listDlq` / `replayDlq`（含 HTTP 管理接口）与基于 `source + sequence` 的 `getMissingRanges` / `requestMissingEvents` 区间空洞登记和补拉接口。DLQ 重试/重放一致性已由 F-75 加固：`retryInbox` 对 `'dlq'` 行先原子重置 `'pending'` 再真实派发（此前 `deliverSubscription` 遇 `'dlq'` 直接返回导致永久空转失败）；`replayDlq` 对 inbox 条目不再预删 `event_dlq`（交由投递成功确认 `markInboxDeliveredTx` 原子清除），无活跃匹配订阅的条目原样保留在 DLQ 并计入 `skippedNoSubscriber`（修复此前先删 DLQ 再发现无订阅导致“DLQ 消失 + 永久 pending 孤儿”）；`listDlq` 补齐 `id`/`type` 过滤（HTTP `?type=` 生效）；`replayDlq` 严格拒绝未知 filter 键与空 `{}`/无目标字段的隐式全量重放（须显式传目标字段或 `{ all: true }`，防 `{ id: ... }` 被忽略后静默重放全库上万条 DLQ）。

---

## 第七部分：Data Core 数据体系（ADR-0029~0034）

1. **Object 与身份**：`objectId`（ULID 终身身份）与 `versionId`（`sha256:<hex>` 内容哈希）分离；物理分 `blob`（内容寻址 CAS、原子落盘）与 `record_set`（领域 SQLite 权威不双写，Data Core 登记 Manifest/ACL/版本与统一寻址）。`ObjectRef` 分 Pinned `pig://<ns>/<objectId>@<versionId>` 与 Floating `pig://<ns>/<objectId>`；Floating 消费返回 `resolvedVersion`，审计/记忆溯源存 Pinned。`logicalPath` 只是到 `objectId` 的路径映射（重命名不改身份）。记忆条目以 `record_set` 登记于 `memories` Namespace（提供 `recordResolver` 返回领域条目），Search 生成的记忆 `pig://` 引用可直接打开。
2. **Namespace 单写者、Merkle 与 Meta-first**：
   - 每 Namespace 指定 `authoritativeNodeId` + 任期 `epoch`，单调递增 `manifestCommitSeq`；非权威节点离线写进 `pending_changes` 队列（本地立即可见但不伪造推进 canonical seq），恢复后重放合并。
   - 对象按首字节分 **256 个 Merkle 桶**，`ManifestRoot` 含 `manifestCommitSeq/epoch/prevCommitHash/bucketHashes[256]` 并由权威 Ed25519 签名。
   - 同步流程：验签 ManifestRoot 与逐桶哈希 → **Meta-first 先把对象元数据与版本 DAG 落库（立即可见文件列表）** → 默认只拉缺失的 **head 正文 blob**（历史版本按需 `includeHistoryBlobs`）并校验 CAS SHA-256；正文暂拉不到保留元数据与 `pendingBlobs` 而不崩溃。支持 `getAuthHeaders` 注入出站节点签名。
   - **权威迁移防脑裂**：`transferAuthority` 校验 Ed25519 证书签名与目标追平序列；同步 push 路径强制 `baseEpoch` fencing 拒旧 epoch；收到更高 epoch 的有效 ManifestRoot/证书时旧权威自动降级，未发本地分支转 `pending_changes` 重走合并。
3. **Placement、Pin 与 GC**：Placement Registry 记录 `(namespace, versionId, nodeId)` 的角色（`primary/replica/cache`）与状态（`complete/partial/unverified/corrupt`），同步交换多节点 Placement；存储策略三级继承（Object > 目录 > Namespace 默认，六级角色）真正驱动本地 role 与 Pin 行为；损坏 blob 隔离为 `.corrupt` 并支持从健康副本修复。任务输入与检查点必须持 `ObjectPin` 租约。安全 GC 用可达性标记 + 5 条件检查（head/保留窗、无 Pin/retention、无冲突分支、过墓碑期、确认在线他机持久副本或本地仅为非唯一 Cache；**绝不删唯一原件**）。Pinned 简写引用解析成完整哈希后参与 retention。
4. **ACL 只收紧不放大**：子对象继承 Namespace ACL，`aclOverride`（含 `readPrincipals/writePrincipals` 与 `allowedPrincipals`）只允许收紧；`object:write` 与 `namespace:admin` 严格区分；读、写、搜索、反向链接与同步全链正向检查内部 ACL 并叠加 Policy 外部否决钩子；跨 Namespace 引用不放大权限，`backlinks` 按目标 ACL 过滤；HTTP 入口的 caller/actor 一律绑定已认证凭证主体而非请求参数自报。
5. **离线三路合并与冲突不喂事实**：版本 DAG 找 LCA 三方合并（记录 `[ours, theirs]`）：文本 diff3（保留 `conflictAlternatives` 双纯净版并标 `conflicted`）、JSON Pointer 字段级三值合并（F-80 修复 `mergeJson3` 多处严重数据损坏 bug：① `childrenMap` 缺祖先链链接导致非空嵌套普通对象子树在合并中被整棵静默丢弃成 `{}`；② 对象子段重复 `escapeSeg` 双转义导致键含 `/`/`~` 时值变 `{}`；③ `obj[k]=` 触发 `__proto__` setter 丢键并污染原型，现改 `Object.defineProperty`；④ 按数字子段正则误判普通数字键对象为数组，现按 flatten 记录的真实容器 `object`/`array` 类型重建；⑤ 父标量替换与子键编辑碰撞时静默丢父值，现产出明确结构化冲突槽并记入 `mergeConflicts` 标 `conflicted`）、领域表走 `memory_ops` 重放、二进制双版本保留交人裁决、删除遇并发修改默认恢复防误删。`conflicted` 对象默认不进普通搜索与 Context 事实源（显式查询时带 `conflictWarning`），解决冲突后回到 `clean`。
6. **Search Index 与 Data 分离**：FTS5（中文 bigram）与向量分库存储在独立索引目录；Blue-Green 游标重建；查询返回前实时核对当前 ACL、生命周期与 `conflictStatus`；向量按 `embeddingModelId` 隔离表存储（异步嵌入完成后事务写入，可 `flushPendingEmbeddings()` 等待，`DataCore.flushPendingEmbeddings()` 已透传）。异步嵌入回写版本围栏与上层元数据保真已由 F-52 修正：① 此前异步 `embedFn` Promise 回写 `embeddings_<hash>` 时只校验 `chunks.object_id` 不校验 `indexed_version_id`，旧版本慢嵌入后到会经 `INSERT OR REPLACE` 静默覆盖新版本向量（而 `chunks.indexed_version_id` 仍是新版，查询层 `stale_index` 防线无法发现）——现回写 SQL 同时读取 `indexed_version_id` 并要求 `row.indexed_version_id === versionId`（对象已换版或 chunk 已删除则丢弃该迟到向量）；② `SearchCore` 跨源检索的 knowledge 命中此前 `metadata` 只保留 `{objectId, namespace}` 丢弃冲突标记与 DataFlow，现 `metadata` 保留 `conflict`/`conflictStatus`/`conflictWarning`/`stale_index`/`dataFlow`（取自 `r.dataFlow ?? r.meta?.dataFlow ?? r.meta?.attrs?.dataFlow`），并支持可选 `includeConflicted` 透传给 `dataCore.search`（默认仍不传、底层默认排除冲突对象的保守语义不变）。`knowledgeSource` 保留冲突标记与 DataFlow。

---

## 第八部分：Memory Core（含 Skill）与 Context Manager（ADR-0001~0006）

1. **长期记忆权威**：`memory.db` 的 `memory_items`（含双时间、HLC、`provenance`）+ append-only `memory_ops` 日志 + `memory_edges` 1:1 关系表同一事务写入；Markdown 仅为只读导出投影。向量在事务外计算，`memory_vectors` 按 `model_id` 隔离，FTS（中文 bigram BM25）+ 向量 RRF（`1/(60+rank)`）融合。
2. **图谱模型**：`memory_items.body` 负责“读”完整陈述，`memory_edges`（subject/predicate/object/polarity/qualifiers）负责“找”；8 类核心实体与谓词表 Zod 校验；**无可靠三元组时不伪造关系边**，纯 `body` 降级并标 `pending_edges` 待补抽；`graphQuery` 默认剔除 `contested` 并支持 caller/ACL 过滤（F-81 修复默认实例级命名空间读 `aclCheck` 返回 `true` 会顺带置 `aclExplicitlyApproved` 而跳过 `restricted` 专属门的漏洞——现仅显式 `q.aclCheck` 放行才视为受限显式授权，默认 ACL 仍作普通读 AND 门；并修复 `queryCoreSlot` 对异步 Promise ACL 判决 fail-open 返回条目的漏洞，统一为同步方法 fail-closed）。`pending_edges` 后台补抽闭环已由 F-62 补齐（此前有 `listPendingEdges` 供列出但缺写回 API）：`MemoryCore.applyExtractedEdgeForMemory(memoryId, { edge } | { predicate, objectLiteral, ... })` 复用 `normalizeEdge` 本体现念严格校验，在同步 `db.tx` 内原子写 `memory_edges`、补登实体、更新 `memory_items` 的 `pending_edges=0`/`rev+1`/新 HLC 并记录 `edge_backfill` 审计 op——**不新建重复记忆、不改 `body`、不提升 `maturity`/`confidence`**（补边不是新证据），且对已存在可靠边或非 pending/墓碑/取代项返回 `not_pending` 不覆盖，对缺对象值的输入返回 `no_reliable_edge` 保留待补抽、对非法谓词抛 `PIG_INVALID_ARGUMENT` 零写入；批量编排 `reextractPendingEdges(extractFn, { namespace?, limit?, batchId? })` 在事务外逐个 `await` 调用方注入的异步抽取器（支持 LLM/网络，绝不在 SQLite 事务内 `await`），如实汇总 `scanned/attempted/applied/noReliableEdge/failed/skipped` 与逐项状态。多 Agent 共享按 `subject`（`user/peer/project/agent_role`）+ Namespace ACL 控制，不按 Agent 各建私有库。 运行时真实 LLM 补抽与受控 HTTP 入口已由 F-66 接入（并为批量方法补可选 `skip` 预过滤与 `skippedByFilter` 计数）：`NodeRuntime.reextractPendingMemoryEdges(opts)` 强制要求非空 `approvedBy`，默认用真实 `provider.complete`（提示中列出真实 `CORE_PREDICATES` 枚举、要求严格 JSON 三元组或无关系时输出 `{none:true}`，支持剥离 markdown 代码围栏与对象 `res.text`/`res.content` 解析）产出候选三元组并交 `normalizeEdge` 二次本体硬校验——幻觉谓词直接计入 `failed` 且原项保持待补抽，`{none:true}`/解析失败返回 `null` 计入 `noReliableEdge` 绝不造边；支持调用方传 `extractFn` 自定义确定性抽取，并统一跳过 `sensitivity='restricted'` 的条目（记 `skippedByFilter`）**不把受限正文发给外部 LLM**。新增主 HTTP `GET /v1/memory/pending-edges`（`memory:read`）与 `POST /v1/memory/pending-edges/reextract`（`memory:write`），OpenAPI 179→181 paths；仍无自动定时触发，需显式调用。F-82 补齐这两个 HTTP 端点的调用方权限过滤：`GET /v1/memory/pending-edges` 与 `POST /reextract` 现传入认证 `httpCaller`（`listPendingEdges` 新增可选 `caller` 做普通读 ACL + `restricted` 门过滤，内部不传 `caller` 语义不变；`reextractPendingMemoryEdges` 传 `caller` 时在调用 LLM 前按 `policy.checkAccess(..., 'write')` 过滤无写权限命名空间条目并计入 `skippedByFilter`）；并修正 LLM 围栏剥离正则（修复 `s`/`[sS]` 字符笔误与非锚定提取围栏内 JSON）。 `edge_backfill` 跨节点增量同步已由 F-67 闭环：`MemoryCore.mergeRemoteOps` 的 `topoSortOps` fold 循环新增 `edge_backfill` 分支（`sanitizeRemoteEdge` 本体谓词与客体校验 + 因果墓碑保护 + 按确定性 fold 序写 `state.edge` 并复用尾部 `pendingEdges` 重算与 `upsertEntityIfMissing`），补抽的边可经既有增量 ops 同步真实传播到对端并清除对端 `pending_edges`，乱序投递确定收敛，伪造/非法谓词 op 安全忽略不污染既有边。
3. **推断记忆五护栏（ADR-0005 Provisional-by-default）**：
   - 生命周期 `status`（`active/superseded/tombstoned`）与成熟度 `maturity`（`confirmed/provisional/contested`）解耦；推断写入默认 `active + provisional`（权重 ×0.75，带 `[未确认假设]` 标签与来源置信度）。
   - **护栏 1 来源可信与黑名单**：健康诊断、财务账户、身份凭证、密钥、敏感政治宗教、权限意愿、对外承诺等黑名单禁止仅凭推断持久化；**非用户调用方（Agent/Plugin/Tool）自报 `sourceKind:'user_stated'` 一律降级为 `inferred + provisional`**，严格模式下 `user_stated` 必须 Host 端验证用户通道设置 `verifiedUserStated`；`inferred` 永不 supersede `confirmed`。
   - **护栏 2 槽位隔离**：`provisional` 不进常驻 `memory_core` 槽。
   - **护栏 3 半衰期休眠**：preference 默认 21 天半衰期，权重低于 0.2 休眠不默认召回但保留可查（事件/客观事实靠 `validTo` 管理）。
   - **护栏 4 晋升门槛**：按真实来源 `sessionId`（非随机新 episodeId）计 ≥3 个独立 Episode、跨 ≥2 自然日且无反例（覆盖 provisional 反例）才可晋升 `confirmed`；或用户显式 feedback 确认立即晋升。
   - **护栏 5 否定防再推断**：用户否定写 tombstone + `suppression_rules`，无新真实 `user_stated` 证据不得再自动推断生效。
   - 并发矛盾进 `conflictGroupId`（`contested`）不注入；`rollbackBatch` 一键回滚批次（回滚 add 产生 tombstone 合并到副本也同步删除，回滚 delete 产生带因果后继的 restore 并清旧墓碑，合并按因果依赖而非永久墓碑）。
4. **Skill 子模块**：负责从经验记忆提炼 Skill 草稿（含 `whenToUse`、输入契约与步骤概要）交 Evolution 测试打包（Skill 包分发归 Plugin Registry），维护 `skill_index_cards` 索引卡与 `recordSkillOutcome` 成败统计，按情境推荐排序；外部 Skill 内容视为数据/规程参考而非系统高优先级指令，执行必须过权限门控。
5. **Context Manager（Runtime 横向本地服务，ADR-0006）**：内部四部分：
   - `Context Broker`：短 TTL 当前情境视图与跨设备 Anchor，通过 Event System 双向分发（过滤密码/保险库窗口）；
   - `Source Adapters`：从 Memory/Data/Search/Skill/Workflow 公开接口取数（5 源超时降级，真实失败记 `unavailableSources` 不吞成空数组）；
   - `Policy & DataFlow Gate`：调真实 `PolicyEngine.authorize`（装配 `policyGate`），返回真实可审计的 `policyDecisionId`；条目 `dataFlow` 缺省时对非 owned/local 目标默认拒绝（与 `@pig/contract` 对齐），`restricted` 与 `allowedPurposes` 字段完整保留；外部来源自动标 `isUntrustedExternal` 并用 `<untrusted_external_data>` 包裹；
   - `Context Assembler`：7 槽预算（`pinned / env_live / task_state / memory_core / memory_recall / knowledge / skills`）、`full → summary → ref_only` 逐级降层（**redact 条目各层只用脱敏后文本**，禁止用未脱敏原文兜底）、无 `rev` 动态项不误伤冷却、产出深冻结不可变 `ContextSnapshot`（带精确版本/rev 引用与哈希）。
   - 默认同步组装路径零 LLM 调用（可离线）。Chat、Workflow LLM、Analysis、MemoryExtractor 与场景桥接在调模型前尊重 DataFlow 与 Context 门控，U-06 默认 `owned_nodes_only`。

---

## 第九部分：Calc 与 Energy 联合调度、离线保障（ADR-0007~0011、0041）

1. **PowerSnapshot**：字段含供电类型、充电状态、`netDischarging`（插电倒扣电仍算耗电）、电量与可用能量/满充容量 Wh（计入健康比）、放电功率、预计剩余时间、`adapterOrInputQuality`（识别 USB 慢充/倒扣电）、系统节电开关、`capacityLevel`、热状态与系统负载；每个数值带 `measured/estimated/unknown` 精度标记、`collectedAt` 与 `expiresAt`（默认 60s）。**缺失/采集异常标 `unknown`，绝不伪造 100% 或伪装 AC 满电**；过期快照在约束/预算路径触发重采或对保障任务拒用。
2. **能耗估算与账本（ADR-0007）**：输出 `min / expected / conservative` 区间；按 `computeClass` 功率档先验估算，执行后按 `unit/model/规模/硬件` 签名做 EWMA 自校准（样本 <5 标低置信）；预检与预留按 **`conservative`** 卡线。每 Node 账本 `E_allocatable = max(0, E_now - E_reserve - E_committed)`，预留支持事务内防超卖、`ttlMs` 与运行期续约（`renewReservation` / `renewTaskReservation`），完成原子差额结算入历史校准；电量 `unknown` 的电池设备不接保障型预留。
3. **用户确认的六层调度优先级（ADR-0008，从高到低）**：
   1. **安全与权限硬红线**（过热 critical、权限红线，公式/AI 不可绕过）；
   2. **用户体验与手边设备保护**（Context Broker/`userActiveNow` 2 分钟窗口判断，默认不往用户手边活跃机派后台重活）；
   3. **联系用户保底**（重要任务无法保证完成、需突破常规边界或规则摆不平冲突时，**至少通过 Display 发一次通知联系用户**）；
   4. **核心保电与电量约束**（默认扣 20% `reservePercent` 最低保留电，Battery Saver 保持更高储备）；
   5. **闲置插电优先**（派给非活跃、供电充足 `adequate` 的插电节点；USB 慢充/倒扣电不当免费 AC）；
   6. **特殊情况优先完成**（逼近 `latestStartTime = deadline - t_conservative - margin` 或 `priorityAutoTask` 时阶梯放宽省电软权重，在用户预设 `allowUserDeviceDuringActive` 授权内才放宽手边设备保护，动用保留电须预设或确认，不静默透支）。
4. **A-B 三层算法（ADR-0011）**：
   - L0：Analysis 前置一次产出 `TaskComputeProfile`（供 Calc 读取，不在每步调 LLM）；
   - L1：确定性硬门槛过滤 + `Cost = w_t(T_queue+T_run) + w_e*E_from_battery + w_d*T_data_transfer + w_r*RiskScore - w_u*UserBonus` 评分与五模式权重（Balanced / Performance / Battery Saver / Emergency Reserve / Offline Completion），常规零 LLM；按日程时间窗（含跨午夜/星期起始日规则）/电源类型/场景标签配置自动切模式已实现（F-26/F-27：优先级仲裁、持久化规则与重启恢复定时循环、手动模式 hold 与低电安全保护，`EnergyCore.setModeSchedules` 与 `/v1/energy/mode-schedules` HTTP 接口）；
   - L2：仅在规则冲突/有约束候选接近时由智能体（注入的 `llmRanker`）参考六层原则裁决 Top-K，2s 超时回退 L1，Policy 终审红线，结果持久化到 `calc_l2_decisions` 审计表。生产装配已注入真实 `createProviderLlmRanker`。
5. **迁移三级（当前主打 L2 检查点迁移）**：L1 排队改派；L2 检查点跨机迁移（拉 DataCore 检查点 Object、递增 `fencingToken` 先停旧确认再启新）；L3 活进程热迁移不承诺。跨机重启时核对 `attemptId/fencingToken`（不盲吞取消失败）。
6. **三种离线状态与防抖（ENERGY-009）**：正交量 `wanReachable` 与 `partitionView` 映射 `Internet Offline`（外网断、LAN 内自有模型端点可用、公网 API 快速失败熔断）/ `Grid Partition`（分区独立运行，不可达能力临时不可用，依赖远端独有数据挂起 `waiting_partition` 不空转）/ `Standalone Offline`。`ConnectivityMonitor` 带默认可用探针与定时轮询，**连续 3 次或约 20s 窗口失败才判不可达**，恢复先进入 `reconciling` 对账成功后再回在线调度。依赖不可达远端节点的 Workflow 步骤挂起已由 F-49 落地：步骤支持 `targetNodeId`（或 `step.params.targetNodeId` / `input.targetNodeId`）并透传至 `gateway.invoke` 的 `opts.targetNodeId`（修复了此前步骤目标节点字段不透传网关的断链），引擎经 `setConnectivityStateProvider` 感知连接状态——在 `grid_partition`/`standalone` 下目标远端不在 `reachableNodeIds` 中或 `reconciling` 下目标为远端时，**在发起网关/远端调用前**即以 `deferredReason='waiting_partition'`、`phase='waiting_partition'` 持久暂停至 `paused_checkpoint`（写检查点、步骤回 `queued`、零远端调用不空转，本地步骤不受影响继续自治执行）；`ConnectivityMonitor` 对账成功回到 `online` 后由既有恢复链自动续跑，且 `grid_partition` 内可达对端视图变化也会精准唤醒 `waiting_partition` 任务（仍不可达者本地预检直接回挂、零网络请求）；调用发出后才断连的纯只读/纯本地步骤遇 `PIG_CAPABILITY_UNAVAILABLE` 且分区不可达时同样转 `waiting_partition`（避免重试风暴），非纯副作用步骤遇调度后失败绝不盲重跑或标 `waiting_partition`。
7. **OfflinePreflight 9 项全部代码化（v1.3 §13.2）**：① 模型文件存在且 SHA-256 过 + LLM 端点在目标离线状态下可达（区分 local/lan/cloud，按 capabilityId 自动映射 ASR/Embedding 模型）→ ② 输入 `pig://` 本地 `Primary/Replica` 或有有效 Pin → ③ Skill/Plugin 经真实 Registry/版本/签名检查（不自信调用方自报）→ ④ 平台 Runtime/Unit 与所需磁盘自检 → ⑤ 静态调用链无 `online_only`（即便当前 online 但任务 `must_offline` 也查）→ ⑥ 内存/磁盘/算力门槛（不足判 fail）→ ⑦ 保守能耗 ≤ `E_allocatable` 且 `t_cons` 不超供电时长（异常不静默 pass，可选真预留）→ ⑧ 长任务必须具备检查点（未知判 fail 待确认）→ ⑨ `now + queue + t_cons <= deadline`（用真实队列估计）。报告带短有效期（默认 5 分钟）与结构化 `ticketInput`；Workflow 通过 `preflightRunner` 在 `must_offline` 启动前强制执行，失败返回 `rejected` 不“先跑跑看”；通过后签 ADR-0038 Task 票。模型完整性用 `checkModelComplete` 校验 catalog 必需文件齐全。
8. **分区防重与副作用（ADR-0009 / §13.3）**：纯只读与纯本地任务不抢副作用租约；外部副作用须有效租约 + `fencingToken`（定期按 `leaseTtl/3` 续约，`assertFencing` 同时检查 `lease_expires_at` 过期拒用）。幂等键为 `sha256(taskId:stepIndex)` 透传至 Handler/远端并设 `Idempotency-Key` 头。**外部副作用超时或回执丢失绝不自动盲重发**：步骤持久标 `uncertain`、任务转 `paused_input_required`（`phase:'awaiting_reconcile'`），经 `reconcileUncertainStep`（含 HTTP API）人工/自动核对后续跑或重试；`reconcilePartition` 合并已确认纯本地步骤并核对所有副作用类型。
9. **运行期能源自治目标（§13.4）**：已具备过热/低电硬约束拦截、放电速率重算（Wh 口径）与 `onRecalibrate` 回调入口、Workflow 遇 `PIG_ENERGY_CONSTRAINT` 持久暂停与网络/AC 恢复时 `resumeDeferredTasks` 自动续跑。五步保障阶梯运行期控制器（`EnergyAutonomyController`）已实现（F-34/F-35，默认 opt-in 手动开启：`POST /v1/energy/autonomy-ladder/start` 或 `rt.startEnergyAutonomy`，避免未启用时改变既有预算/通知行为）：按 dwell 严格依次 ① 迁移外发（自定义 `migrateOffload` 钩子或 `runtime.migrateNonUrgentTasks` 优先；默认后端 `EnergyOffloadCoordinator` 已接入真实 `CalcCore.migrateTask` L2 检查点迁移链——仅迁出本节点、`checkpointRef` 非空、`riskClass === 'read_only'` 的非终态 Calc 任务，目标取自 `scorePlacement` 非本机候选，受监督异步执行并仅在迁移真实完成落目标后才计入 `cumulativeMigrated`，支持 `waitForOffloads()` 收敛等待）→ ② 倒计时通知接电源（写真实 `DisplayCore.sendNotification`，按级只发一次防刷屏并记 `plugInDeadlineMs`）→ ③ 弹性降载（双管齐下：在 `EnergyCore.getBudgetState` 非 AC 分支叠加额外保护储备真实压缩 `E_allocatable` 收紧准入，同时通过 `WorkflowEngine.setDynamicConcurrencyCapProvider` 每波次动态把 ready wave 并发上限压到 `loadShedMaxConcurrentSteps`（默认 2，可配 1..64）真实降低运行期并发步数峰值，支持 `applyLoadShedding` 钩子；AC 恢复或 `stop()` 自动清除上限还原）→ ④ 顺延候选与硬期限风险报告（基于 `workflow.listTasks()` 真实 `queued` 任务计算非硬期限候选与逼近截止风险清单并写 Display 通知）→ ⑤ 保护性超时暂停（开启 `EnergyCore` 非 AC 自治硬暂停约束，非交互/非用户强制调用经 `assertEnergyAllowed` 抛原生 `PIG_ENERGY_CONSTRAINT`，`interactive`/`userForced` 等关键调用仍 bypass；Workflow 自身走检查点暂停落 DataCore）→ AC 接入或电量恢复到回差阈值后清除全部 hold 并自动调 `resumeDeferredTasks({ deferredReason: 'energy_constraint' })` 续跑无需手动重发（已经真实运行中 Workflow 端到端测试验证）。**仍列为持续深化项**：模型内部 batch 张量尺寸/垂类计算档位参数级降载（Workflow 并发步数上限维度已由 F-36/F-37 覆盖）（跨机 Calc 检查点只读任务默认迁移后端已由 F-38 接入）；系统原生 OS 充电/拔电事件推送（当前仍依赖电源快照轮询与 `setSnapshot` 上报）。

---

## 第十部分：Workflow、Agent、Routine/Life、Display、Pet、Camera

1. **任务状态机与持久化**：9+ 态（`queued/running/paused_checkpoint/paused_input_required/paused_auth_required/succeeded/failed/cancelled/rejected`，步骤级另有 `uncertain`）；`wf_steps`（即逻辑 `task_steps`，含 `side_effect_class` `readonly | pure_local | side_effect` 等）与 `wf_ops`（即逻辑 `task_ops`）表持久化，完成步骤重启不重跑。支持整体 `deadline`（到期默认转 `paused_checkpoint` 或按无检查点转超时失败）、非零默认步骤超时、`paused_auth_required`（识别 `AUTH_REQUIRED/AUTH_EXPIRED`，重新授权后续跑）、审批挂起匹配 `interruptId` + Once 票恢复。检查点写 DataCore `workflow_checkpoints` Object 并 `Pin` 生成 Pinned `ObjectRef`；`inputRefs` 持 Pin。启动时 `recoverIncompleteTasks` 恢复遗留 `running` 任务（未确认外部副作用转 `uncertain` 绝不盲重跑）。支持 `condition` 分支剪枝、步骤失败/挂起立即停止下游。模板插值原型链安全已由 F-70 加固：`template.ts` 路径取值（`walkPath`）与根键（`rootMap`/`outputs` 头键）统一改为**自有属性（`hasOwnProperty`）查找并拒绝 `__proto__`/`prototype`/`constructor` 段**（此前可经 `{{input.constructor}}`/`{{input.constructor.constructor}}` 读到继承的 Object/Function 构造器引用或 `{{__proto__...}}` 原型属性）；`interpolateInput` 与插件 IPC 清洗函数 `cleanForIpc` 改用 `Object.defineProperty` 创建自有数据属性（不再用 `out[k] = v` 赋值触发原生 `__proto__` setter 篡改对象原型），普通 `__proto__` 键仍作为数据键无损保留且全局原型不受污染。
2. **触发与权威定义**：Workflow 支持 `scheduleTrigger`（cron/interval/event 持久触发表与定时器）、`attachEventBus` 事件订阅触发；`saveWorkflowDefinition`/`getWorkflowDefinition` 将权威定义写 DataCore Object（本地 SQLite 作执行缓存）。cron 计算标准已由 F-79 收敛到共享 `@pig/storage` 的 `nextCronOccurrenceMs`（`routine-core` 与 `workflow-core` 统一使用单一实现：POSIX DOM/DOW 双方受限时取 OR、星期 `7` 周日别名、字段范围/步长/列表严格前置校验毫秒级拒绝非法 cron）；`scheduleTrigger` 修改 cron 表达式或类型时立即重算 `nextRunAt`（仅在表达式未变时保留原触发点，不再更新周期后仍等旧时间点）。
3. **Agent Core**：有界 ReAct 循环（`response_format: json_object` 工具协议）、内置角色与自定义 `agent_roles`、受控子 Agent `delegate`（深度由内部会话深度计算不可外部伪造、同步等待子 Agent 完成）；`budget.maxTokens` 写累计预算列，子委派消耗 Token 逐级累加回父会话预算，支持 `maxToolCalls` 硬上限；未指定工具白名单时默认安全只读工具集（可接 `filterToolsByPolicy` 过滤可见工具）；工具输出用 `<untrusted_tool_result>` 包裹并继承外部污点。`resumeAgentTask` **必须显式 `userDecision` 批准**（且匹配 `interruptId`）才执行挂起工具，缺省决定保持等待。提供 `closeSession` 终止会话与级联子会话。
4. **Routine 与 Life**：`startTimer` 定时 tick 具备单飞防重入锁；仅 `succeeded` 工作流/成功通知记 `delivered:true` 并推进 `next_run_at`；`paused` 保持规则启用待复查不吞 once；失败按重试间隔顺延；`once` 仅成功后禁用。支持 `cron` 参与 `findConflicts`/`scheduleAt`，跨天 `once` 不重复计数；日程规则带 `rev`/`hlc` 支持 `exportRulesForSync`/`importRulesFromSync` 合并及 DataCore 对象登记。`proactiveEnabled` 只控制主动打扰裁决，**绝不停止日程主定时器**。Life 支持 `updateEnvironmentContext` / `environmentProvider` 感知用户活跃/会议状态，`ProactiveTrigger` 通过 `onProactiveTrigger` 与 CloudEvent 发出供下游消费，冷却时间防未来时间戳负差。F-77 修正 5 段 cron 为标准 POSIX/Vixie 语义：仅当 DOM 与 DOW 同时非 `*` 限制时取 OR（此前恒用 AND），星期 `7` 视为周日；新增 5 字段语法/范围/步长前置校验与 `fromMs` 校验（非法值、`*/0`、倒序/越界区间、空段毫秒级抛 `PIG_INVALID_ARGUMENT`，不再空转一年），`daysOfWeek` 写入前校验并把 `7` 归一为 `0`（修复 `daysOfWeek:[7]` 不匹配而静默回退明日执行），非法规则零落库（暂不支持英文月份/星期缩写及 Quartz `L/W/#` 扩展语法）。
5. **Display Core**：通知持久化与未读/标已读、优先级与 Life 裁决分流、审批四按钮卡片（Once / Task / Persistent 时长均生效——F-78 修复此前 `approve_task`/`approve_persistent` 因 `addGrant` 漏传必填 `createdAt` 被静默 catch 而从未落库 Grant、只退化发 Once 票的缺陷，现分别真实创建 `duration:'Task'`+`taskId` 绑定与 `duration:'Persistent'` Grant 并如实返回 `grantCreated`；修复 Grant 账本把 Persistent 也绑死首个 `taskId` 的 bug 及缺 `taskId` 调用绕过绑定的漏洞；workflow 调网关补齐 `taskId` 上下文；`/v1/approvals/resolve` 严格校验 decision 白名单，缺失或非法值返回 400 不再默认 `approve_once`）、UI 事件订阅与 `screenId` 目标屏幕过滤（SSE `?screenId=` 过滤定向事件）；`osNotification` 只在真实接入 `osNotifier` 时标 `true`（未接 OS 系统弹窗时如实标 `false` 与 `osNotificationRequested`）；动作卡无 handler 时如实返回 `ok:false` 不假装完成。跨设备文稿展示接口已在 Display Core 与 HTTP/SSE 层实现（F-47/F-48：`pushDocument`/`patchDocument`/`replaceDocument`/`closeDocument`/`getDocument`/`listDocuments`，SQLite 持久化，`insert/delete/replace` 字符区间增量 patch 在事务内原子应用、`baseRev` 乐观并发冲突抛 `PIG_CONFLICT` 且零事件、关闭后拒绝修改；经 `emitUiEvent` 的 `targetScreens` 定向发 `document.open`/`document.patch`/`document.replace`/`document.close`，`/v1/display/events?screenId=` 仅向目标屏 SSE 下发；主 HTTP 提供 `GET /v1/display/documents` 与 `/open`/`patch`/`replace`/`close` 路由，scope 区分 `cores:read`/`admin`）。跨机签名客户端中继已由 F-69 提供：`NodeRuntime.relayDisplayDocumentToPeer(peerBaseUrl, action, body, opts)`（及纯函数 `relayDisplayDocumentToPeer`）用本节点 Ed25519 私钥对原始序列化 body 字节串签名生成 `X-Pig-*` 头（`signRequestHeaders`），POST 到对端既有 `/v1/display/documents/open|patch|replace|close`（action 严格限定 4 个映射路径不可拼接任意路径），走对端既有非回环 Track A 节点签名门禁（信任库公钥 + 120s 时间窗 + nonce 防重放一次消费）无需手机令牌；`redirect: 'error'` 防跨域重定向泄露签名包，对端非 2xx（如 409 `PIG_CONFLICT`、401 `PIG_UNAUTHENTICATED`）如实映射为本地类型化异常绝不返回 `ok:true`；URL 禁内嵌 userinfo，非回环 http 默认需显式 `allowInsecureHttp`（签名保证完整性与来源但不加密正文）。断网持久化补投已由 F-72 提供可选持久化发件箱 `DisplayPeerRelayOutbox`（SQLite 表 `display_relay_outbox` 存于 runtime.db，仅持久化 URL/动作/body 等中继参数、不存任何秘密 header）：`enqueue` 先做 URL/动作/参数严格校验再落盘（只排队不立即发送），`flush` **仅由调用方显式手动触发（无后台自动定时器）**，支持到期 `next_attempt_at` 退避窗口（非 `force` 时绝不提前重试）或 `force:true` 强制补投；网络/上游可重试失败按指数退避（封顶 10min）排到 `maxAttempts` 后进 `dead` 死信，而 `PIG_CONFLICT`（409 版本冲突）/`PIG_INVALID_ARGUMENT`/`PIG_UNAUTHENTICATED`/`PIG_FORBIDDEN` 或 `retryable:false` 立即停入终态 `failed` 绝不盲重试或覆盖对端新内容；跨 `NodeRuntime.stop()`/重启持久保留并可由新实例续投成功（并发 `flush` 已由 F-83 加实例单飞锁合并共享同一在途 pass，防止慢发送期间被并发 pass 重复投递及陈旧失败结果覆盖已 `'delivered'` 状态）。主 HTTP 提供 `GET /v1/display/documents/relay-outbox`（`cores:read`）、`POST /v1/display/documents/relay-enqueue` 与 `/relay-flush`（均 `admin`），OpenAPI 182→185 paths。**诚实剩余**：Web 前端专门的富阅读器 UI 视图组件尚未新写（后端通道、版本与 patch 契约已就绪；仅允许 `text/plain`/`text/markdown` 类型以避免 HTML 脚本注入）。
6. **Pet Core 与桌面小猪**：`PetAdapter` 定义 `voice.in/out`、`ui.floatingInput`、`motion.play`、`app.launch`、`state.report`；软件 Pet 的 `floatingInput` 走真实用户输入队列（无输入时如实返回等待状态，不回显 prompt 冒充用户输入）；硬件运动无论调用方是否传 `cmd.hardware` 标志，只要是硬件适配器就强制过 `pet.hardware.motion` 权限与 `speed<=0.6/force<=0.5` 安全限制，动作 ID 做语义映射校验。桌面 Python 原生透明宠物通过 `/v1/pet/activity`、`/v1/pet/orchestrator-events?sinceSeq=`、`/v1/display/inbox` 真实驱动动画、角标与审批；语音链路走插件 ASR + ChatCore + TTS WAV（含 VAD 切句，长文本 TTS 分段拼接不丢字）。
7. **Camera Core**：显式 `authorized === true`（不得默认 true）+ 开启时过 `policy.authorize` + `camera.indicator.changed` 实时事件进 EventBus/Display SSE 作为可见隐私指示；默认内存环形帧缓冲不落原图，`saveSnapshot` 须显式授权落 DataCore `Object`；空闲超时自动休眠；抓帧后端用异步 `spawn`（不 `spawnSync` 阻塞主循环）并做防重入；停机 `close()` 关闭会话与定时器。

---

## 第十一部分：Evolution、Connector 与插件生态（ADR-0013~0016）

1. **Evolution 职责与安全边界**：
   - 发现能力缺口（结合已安装能力目录而非纯硬编码表）、研究外部接口（官方 API/RSS/ICS/导出 → 公开文档与 `__NEXT_DATA__`/JSON-LD 内嵌 JSON → 授权会话请求观察 → DOM → 最后选择器自动化；`researchInterface` 自带 SSRF 内网拦截与逐跳重定向校验）；
   - 生成 Connector 代码时必须附带 Manifest/Contract、权限与风险声明、脱敏录制测试 fixtures；支持 Connector 代码生成及 `Unit`/`Workflow` 结构化提案草稿（标 `draft:true, executable:false` 不直接执行）与 `Skill` 草稿卡（与 Memory 子模块联动）；
   - **沙箱测试门禁**：候选代码在独立 OS 子进程 + 干净 env 白名单 + 超时强杀下运行 fixtures（绝不使用 `node:vm` 或 `new Function`）；
   - **L2 自修复严格条件**：必须有 `shadowRun` 影子双跑达到配置次数（默认 3）通过、原+新 fixtures 全过、代码自算的权限 Digest（含规范化 `baseUrl`/域名与对象型权限）完全不变、仅限只读 `operations`、无有效 `autoUpdateHold`，才可用结构化 `autoApproval` 白名单策略热换；**未注入 `shadowRun` 或域名/权限变化一律返回 `requires_human_approval`**。版本强制 patch 递增不覆盖旧稳定目录，保留最近 3 版；
   - **L3 监控回滚**：只对真实 `crashed` 累计连续崩溃计数，错误率按滚动窗口计算；回滚为 async 等待真实切回并核对 active version 后才报成功，并锁 `autoUpdateHold` 防震荡；
   - **权限天花板**：Evolution 绝不自行签发 Policy 权限、不改安全策略库、不碰生产凭据明文、不自建 Core；`rollback` 等破坏性动作不可被伪造 `approvedBy` 绕过（HTTP 审批必须绑定本机或已认证管理身份，且异步 `await` 回滚结果）。
2. **Connector Contract 与沙箱分级（ADR-0014）**：
   - `ConnectorContract` 声明 `operations`（输入/输出 JSON Schema，运行时强校验）、`permissions`、`rateLimit`（识别标准 `maxCalls`/`windowMs`）、`events`（`pollIntervalMs` 支持数字或 `{min,max,default}`，支持轮询/`subscribe` 启停生命周期）与 `networkDependency`。
   - 当前落地隔离：**内置 5 个官方审计连接器（白名单 ID）**允许 Tier-N 主进程加载；**所有外部/非白名单及 Evolution 生成的 Connector 一律强制 `sandboxTier='P'` 走 `TierPConnectorHost` 独立子进程**（stdio NDJSON JSON-RPC、干净 env、支持 `ctx.signal` 取消、超时/崩溃保留真实 code 与非幂等 `uncertainOutcome`，宿主 HTTP 代理按 `baseUrl`/`allowedHosts` 白名单逐跳校验并代注入绑定凭据、不暴露 Vault 实例）。`Tier-W` WASM 能力沙箱类已有基础原型，完整 WASM 连接器生态按 ADR-0043 推迟到开放不可信第三方阶段前建设（当前明确拒绝未就绪 Tier-W 声明而不伪装执行）。
   - 持久化：热装连接器目录不可变，`installed/<id>.json` 与 DB 版本一致；重启后 `loadPersisted()`（或首次懒加载）恢复执行模块，回滚回写元数据。
3. **插件包与来源信任（ADR-0015）**：规划标准格式 `.pigpkg`（含 `manifest`、文件 SHA-256 `checksums.json`、SBOM 等），签名 payload 绑定规范化 Manifest + **文件哈希根（`checksumsSha256`）**，防篡改者同时替换文件和外部 checksums。信任锚分级：`Official`（公钥钉扎）、`Community`（TOFU 文件持久化，换公钥必须人工确认轮换——F-84 修复 `persistTofuToDisk` 用 `obj[k]=v` 导致 `'__proto__'` keyId 指纹被原型 setter 吞掉不落盘、重启后新公钥被误当首次信任接受的漏洞，现用 `Object.defineProperty` 写自有数据属性；并修复 `normalizeChecksums` 同名原型键文件哈希丢失，现规范化函数已导出）、`AI Generated / Private`（本机私钥自签并标 `local_ai_generated`）；含撤销列表检查。外部无签名包仅在人工批准或严格白名单自动审批下安装，安装链先做静态扫描（禁 `eval`/`new Function`/未声明子进程调用）与验签。
4. **`pig-plugin.json` 官方/目录插件生态与沙箱**：
   - 支持安装、启用、禁用、卸载、回滚、权限差集审批；`version` 严格字符白名单防路径穿越，脚本/模型 realpath 防 symlink 逃逸；**先复制到 staging，权限未批准存 `.pending/<version>` 绝不触碰现役目录**，批准（`approvePendingInstall` 或 `enable({approvePending:true})`）后原子切换；回滚保持原启停状态，保留 ≤3 版本，升级 enable 失败自动回滚旧版。
   - **子进程沙箱运行**：`entry.mjs`、能力脚本与模型入口全部在每个插件**独立子进程**中加载执行（主进程零 `import()` 插件脚本）；禁用/卸载时终止子进程（AbortController 中止在途请求、`model.dispose()`、`entry.deactivate()`），超时 SIGKILL。
   - **RPC 白名单 `ctx`**：脚本拿到的是 IPC 代理对象而非宿主对象引用。`ctx.getConfig()` 仅含本插件配置（secret 字段由主进程解密本插件 credentialRef 对应值）；`ctx.getSecret(ref)` 只允许本插件命名空间或本插件 secret 关联 ref，跨插件/Provider 秘密一律 `PIG_FORBIDDEN`；卸载删除插件私有秘密；`ctx.services` 暴露白名单异步代理方法（`provider.complete`、`memory.query`、`dataCore.*`、`chat.chat`、`routine.*`、`workflow.*`、`gateway.invoke`、受控 `fetch` 与语音 `transcribeWav/ttsSynthesize` 等）并在主进程校验插件权限和携带 `pluginId` caller（如 `dataCore` 写需 `data:write`）。`ctx.models.get(ref)` 在子进程内按 ref 单例缓存，使同一插件多个脚本共享同一模型会话实例。注册能力带 `pluginId` 属主标签，**禁止覆盖内置 Core 或其他插件同名能力**，禁用时只注销本插件记录。
5. **官方插件（6 个已交付）**：
   - `official.speech-suite`：同一 Paraformer ASR 模型会话 + SAPI TTS + VAD，提供 `speech.transcribe`（语音输入）、`speech.voice_turn`（VAD 分段识别通话，TTS 分段拼接 WAV 完整播放）、`speech.transcribe_file`（会议/文件转写，摘要默认 `owned_nodes_only`，安全读取 WAV 路径，返回合法 `pig://` 引用）；
   - `official.feishu`：Webhook HMAC-SHA256 卡片/文本与自建应用 tenant_access_token（缓存按 appId+secret 指纹隔离），固定 `cfg.baseUrl` 防 `input` 覆盖盗 `appSecret` 与跨域重定向泄露，拉群消息按最新倒序，未配置如实报 `PIG_PLUGIN_NOT_CONFIGURED`；
   - `official.email`：纯 Node TLS/net SMTP + IMAP（正确处理 `{n}` literal），固定配置主机，非回环强制 TLS/STARTTLS 不降级明文登录、取最新未读与 UID 游标、CRLF 防注入、支持显式 `.eml` 沙箱夹具并标 `local_fixture`；
   - `official.ics-calendar`：导入/URL 拉取/同步 Routine/导出，TZID 跨时区与夏令时不漂移、序数 `BYDAY`/`EXDATE`/`COUNT`/`UNTIL` 支持、幂等规则 ID 同步；
   - `official.rss-reader`：RSS/Atom 解析、关键词兴趣排序，URL 安全抓取防 SSRF 与秘密回显；
   - `official.web-clipper`：正文提取写 DataCore（`pig://` 引用、`local_write` 风险）与可选 LLM 摘要（标 `llmSummary`），SSRF 与重定向防护。

---

## 第十二部分：跨平台 Runtime、移动端与用户交互（ADR-0010、0037）

1. **总体路线**：TypeScript First, Native When Necessary。Windows/Linux 以 Node.js（>=24）为主；Android 采用 **原生 Android 宿主壳（Kotlin） + Linux-like/Termux 执行环境**双层结构（ADR-0010 用户选定 B 方向），同应用 UID 沙箱协同为目标；HarmonyOS 采用 ArkTS/ArkUI 与原生桥单独适配，不假设移植 Termux。Rust 仅必要时做系统桥，Python 用于计算/视觉 Unit。
2. **Android 两层边界**：原生壳负责前台服务类型与 WakeLock 分段续期、后端拉起与健康心跳/退避重启监管、电源/热/电池遥测、通知监听桥（原生只读代码已接入 F-31，真机通知使用权授权与微信联调未完成）与 Keystore；Linux-like 层（Termux 参考）运行 Node 领域服务、Unit 与脚本。Shell 不充当 PIG Runtime、不拥有 Core 权威状态；调用 Shell 用固定脚本+位置参数（禁拼接用户路径进 shell 串）并先验证 CLI 文件存在与 `/health` 返回 `ok:true` 才算拉起成功。Termux 与 Termux:API 必须同源签名（都用 F-Droid 版）。跨 UID 外部 Termux 限制用健康探测监管并如实说明（无直接 Java Process 句柄）。
3. **Runtime Contract 与 Platform Profile**：统一 9 域（Lifecycle、Unit Loader、Permission、Storage、Network、Event、Task、Resource、IPC）。Platform Profile 必含 `libc`（glibc/bionic）、`backgroundExecution`、`vaultProtection`、`termuxSignatureMatch`、`testedAccelerators`（只列实测通过项），Unit 启动前按 Profile 匹配（已通过 `platform-profile.ts` Zod 契约与 `SubprocessUnitHost` fork 前强校验实现 F-39/F-40：声明 `platformRequirements` 的 Unit 在 libc/vaultProtection/backgroundExecution/requiredAccelerators 任一不符时抛 `PIG_PLATFORM_UNSUPPORTED` 且绝不 fork 子进程，`vaultProtection: 'unknown'` 与未测加速器一律不满足要求，未声明约束的既有 Unit 保持完全兼容；`libc` 支持 glibc/musl/bionic 快速文件系统探测）。Tier-P 插件子进程宿主的启动前 Platform Profile 门禁已由 F-63 补齐对称闭环（与 Unit 共用同一 `evaluatePlatformProfileMatch`）：`PluginSandboxHost` 支持 `platformRequirements`/`platformProfile` 选项并在 `fork` 前判定，不符时在 fork 前抛 `PIG_PLATFORM_UNSUPPORTED`（`details.reason='platform_profile_mismatch'`），子进程未启动、`pid` 未分配、入口模块顶层副作用零执行、`resourceLimits` 启动计划亦未应用；`plugin-ecosystem` 支持插件通过 `manifest.platformRequirements` 或 `manifest.sandbox.platformRequirements` 声明（优先级显式选项 > 顶层 manifest > `manifest.sandbox`），不传时保持原默认启动行为完全兼容。Tier-P **Connector** 子进程宿主（`TierPConnectorHost`）的资源硬限额已由 F-64 补齐：新增纯模块 `connector-core/src/posix-rlimits.ts`（`validatePosixRlimits` 仅允许 `maxCpuSeconds`/`maxFileSizeBytes`/`maxOpenFiles` 三个通用命令 rlimit 键——任意命令含 Node/Python 均适用且不碰 V8 虚拟地址空间，未知键如 `maxMemoryBytes`/`maxHeapMb` 一律 `PIG_INVALID_ARGUMENT`；`planPosixRlimitCommand` 生成 `prlimit --cpu=... --fsize=... --nofile=... -- <command> <args...>` 包装命令），在 `TierPConnectorHost.ensureStarted` 的 `spawn` 前调用（非 Linux 或缺 `/usr/bin/prlimit` 时同步抛 `PIG_PLATFORM_UNSUPPORTED` 且绝不 spawn，子进程副作用零发生）；`ConnectorManager` 自动从连接器清单 `resourceLimits` 或 `sandbox.resourceLimits` 解析传入，不传时保持原 `direct_spawn` 直接启动（子进程 PID 与宿主 `proc.pid` 一致、stdio 管道不变），`getResourceLimitsStatus()` 如实报告机制。Tier-P Connector 的启动前 Platform Profile 门禁 `platformRequirements` 也已由 F-65 补齐（在 `connector-core/src/connector-platform-profile.ts` 提供自包含同语义 Zod/匹配纯模块，不反向依赖 runtime、符合 ADR-0044 依赖方向）：`TierPConnectorHost` 在 `spawn` 前按「先画像匹配、后 rlimit 命令计划、最后 `spawn`」顺序执行，画像不符抛 `PIG_PLATFORM_UNSUPPORTED`（`reason: 'platform_profile_mismatch'`），子进程从未启动且资源计划不应用；`ConnectorManager` 从清单 `platformRequirements`/`sandbox.platformRequirements` 透传（显式选项优先）。至此 Unit、Tier-P 插件、Tier-P Connector 三类 Node 子进程宿主均已具备可选的画像门禁与资源限额门禁。Unit 子进程硬资源限额已由 F-51 以 opt-in `resourceLimits` 补齐一层（`SubprocessUnitHostOptions.resourceLimits`）：`maxHeapMb` 全平台可调（替换原硬编码 `--max-old-space-size=1024`，仍为默认值 1024 不破坏兼容），`maxCpuSeconds`/`maxFileSizeBytes`/`maxOpenFiles` 为 Linux POSIX rlimit（经 `/usr/bin/prlimit` 包装 `fork` 保留 IPC 通道，刻意不用 `RLIMIT_AS` 以免撑爆 V8 虚拟内存 cage 预留）；非 Linux 请求 POSIX rlimit 或 `prlimit` 二进制缺失时在 `fork` 前抛 `PIG_PLATFORM_UNSUPPORTED` 绝不静默降级忽略，未知配置键/越界数值直接 `PIG_INVALID_ARGUMENT`；`getResourceLimitsStatus()` 如实报告实际生效机制（`v8_heap_only` 或 `prlimit_exec_wrapper`）。Tier-P 插件沙箱宿主已由 F-53 复用同一 `planUnitProcessResourceLaunch`/`validateUnitResourceLimits` 接入 `resourceLimits`（`PluginSandboxHostOptions.resourceLimits` 或插件 `manifest.resourceLimits` / `manifest.sandbox.resourceLimits`，优先级显式选项 > 顶层 manifest > manifest.sandbox；不传时保持原默认 `--max-old-space-size=512` 且不启用 `prlimit` 完全兼容；非 Linux 请求 POSIX rlimit 同样在 `fork` 前 `PIG_PLATFORM_UNSUPPORTED` fail-closed），`plugin-ecosystem.ts` 启用插件时自动透传声明的限额。`code-exec` Python 沙箱已由 F-54 补齐 `resourceLimits`（`CodeExecInput.resourceLimits`：`.strict()` 对象拒绝未知键，字段 `maxMemoryBytes`→`RLIMIT_AS`、`maxCpuSeconds`→`RLIMIT_CPU`、`maxFileSizeBytes`→`RLIMIT_FSIZE`、`maxOpenFiles`→`RLIMIT_NOFILE`；通过内部环境变量传给 Python 沙箱启动器（同时启用 `networkPolicy` 守卫时用 `pig-sandbox-runner.py`；未启用网络守卫但传了 `resourceLimits` 时自动挂载独立的 `pig-rlimit-runner.py` 纯限额启动器，不附带网络 monkey-patch——修复了首版仅在 networkPolicy 非 unrestricted 时才挂载 runner 导致 unrestricted 模式下限额环境变量无人读取的问题），在 `_pig_main` **exec 用户脚本之前**用标准库 `resource.setrlimit` 同时设置 soft/hard 限额，模块导入后、`RLIMIT_AS` 最后施加；Windows 或 `language:'node'` 传 `resourceLimits` 在 `spawn` 前分别抛 `PIG_PLATFORM_UNSUPPORTED` / `PIG_INVALID_ARGUMENT`，绝不静默忽略；Python `resource` 模块或对应 rlimit 常量缺失时以退出码 86 + stderr 标记 fail-closed 退出且不被解释器回退误判为 runner 启动失败）。
4. **平台能力矩阵摘要**：Windows/Linux 本地离线计算可达度高；Android（Termux/原生壳）本地垂类 ASR 与 CPU 计算可达（中~高，后台重载受 ROM 保活与散热限制；加速器 NPU/GPU 未实测不声明可用）；HarmonyOS 本地 Runtime 与重载性能待目标 SDK/真机实测，当前 ArkTS 客户端以远端连接体验为主。平台 Runtime 能力以实测 Platform Profile 为准，不写死设备禁令。
5. **交互入口与移动 PWA**：入口包括 `/console` Web 总控制台（含 Core 中心拓扑/内部视图/实时配置、场景桥接 Studio、插件市场）、`/settings`、`/pet` 悬浮球、`/mobile/` 移动/平板自适应 PWA（手机大触控 Tab、平板分栏、浏览器 16k WAV 录音语音输入与语音通话、附件图片、审批四按钮、插件与场景管理、SAS 配对与 scope 展示、SW 只缓存静态壳）、桌面 Python 原生透明桌宠、Android Kotlin 壳（悬浮球与网页/原生交互）、HarmonyOS ArkTS 客户端。统一内部 UI 事件契约并经 AG-UI Adapter 映射。

---

## 第十三部分：15 个应用场景与验收硬纪律

15 个原始场景全部保留。下表为合并后的目标映射（可达性分级以真机/真实接口验收为准）：

| # | 场景 | 核心模块组合 | 所需 Connector / Unit | 目标离线/降级能力与外部参数 |
|---|---|---|---|---|
| 1 | 查询校内树洞 | Search、Agent、Data、Context | 树洞 API 或 Browser Connector（`U-01`） | 离线查本地缓存快照并标时间；未配源明确 `mock_fixture` |
| 2 | 查询体育课地点 | Search、Routine、Data | 课表 ICS 导入或教务 Connector（`U-02`） | 已同步课表离线可查（含单双周/调休规则） |
| 3 | PKUKnow 讲座推荐 | Search、Memory、Analysis、Routine | PKUKnow Connector（`U-03`）/RSS | 离线用已缓存讲座与兴趣推荐 |
| 4 | ChatGPT 网页版辅助物理讨论 | Agent、Chat、Display、Context、Vault | Browser Connector（扩展共享 tab / 专用 Profile） | 无授权浏览器会话时明确标替代/非 full；离线换局域网模型或挂起 |
| 5 | 解题和调配计算资源 | Analysis、Agent、Calc、Energy、Data | CodeExec 沙箱 Unit、外部 LLM Provider | 纯脚本计算离线可跑；跨机选址结果真正作为执行目标 |
| 6 | 会议录音转写总结 | Data、Analysis、Memory、Workflow、Display | 音频采集（含回环）Unit、Paraformer ASR Unit | 本地录音+ASR 可离线；摘要默认 `owned_nodes_only`；10 分钟实测需真实录音 |
| 7 | 推荐冷原子讲座 | Search、Memory、Routine、Analysis | PKUKnow/院系网页/RSS 多源 Connector | 图谱主题关联推荐，离线缓存可推 |
| 8 | 平板电子书辅助学习 | Display、Data、Context、Agent | PIG 阅读视图/解析；第三方分享降级 | 本地书与笔记离线可检索；讲解默认 `owned_nodes_only` |
| 9 | 微信消息摘要和浮窗 | 通知 Connector、Agent、Display、Memory | Android NotificationListener 桥 / 系统通知 | 仅通知栏可见文本（不 Hook）；默认规则摘要与 `owned_nodes_only` |
| 10 | 作业网站和邮件接入 | Connector、Vault、Workflow、Routine | Email（IMAP/OAuth）+ 作业平台 Connector | 配真实 IMAP 时不走本地 `.eml` 假夹具；已提交核对需作业平台接口 |
| 11 | 电脑写作、平板展示 | Data、Display、Remote | 内部 Data Sync + Display | 局域网内断外网可用；需真实平板节点回执才算跨屏闭环 |
| 12 | 摄像头辅助学习 | Camera、Analysis、Agent、Display | CameraCapture Unit + 可达视觉 Provider | 显式授权与指示；图像讲解默认 `owned_nodes_only`（无本地通用 VLM） |
| 13 | 活动感知与主动提醒 | Life、Routine、Event System、Display | OS 活动/空闲输入或 Context Broker 信号 | 本地离线独立运行；合成时间戳测试不算真实感知验收 |
| 14 | 离线计算任务 | Calc、Energy、Data、Agent、Workflow | 本地计算 Unit + 检查点 + Task 权限票 | 核心场景：9 项预检 + 预留 + fencing + 恢复自动续跑 |
| 15 | 多设备算力分配 | Calc、Energy、Registry、Data | Power Monitor Unit、原生壳、计算 Unit | 加速器实测前按 CPU；分区各自自治 |

**场景验收 12 项硬纪律**：触发方式、需要的上下文、能力需求、Core/Unit 依赖、Connector、平台与 Node 要求、权限、正常执行链、离线降级、能源预算、恢复机制、可验证验收标准。每个场景必须实际跑通 12 项证据链并在网络/电源故障组合下回归（含抓包验证隐私不出境）才能标“已实现”；`autonomous_full` 仅允许在 `status==='succeeded'`、无任何 mock/fixture/hash-fallback/样例替身且满足 DataFlow 时授予。

---

## 第十四部分：Monorepo 工程结构与硬性代码规范

1. **28 个 pnpm workspace 包**（`pnpm-workspace.yaml`：`apps/*`、`packages/*`、`adapters/*`、`units/*`）：
   - `apps/cli`（`pig` 命令行）；`packages/contract`、`storage`、`policy`、`vault`、`events`、`protocol`（L1 基础层）；`data-core`、`memory-core`、`provider-core`、`energy-core`、`calc-core`、`workflow-core`、`agent-core`、`routine-core`、`display-core`、`connector-core`、`evolution-core`（Core 包）；`context`（横向 Context Manager）；`agent-core` 等组合在 Runtime；`runtime`（NodeRuntime 总装配、Gateway、UnitHost、插件子进程宿主、HTTP/SSE 服务、Core 模块实现）；`adapters/{mcp,ag-ui,a2a}`；`units/{ocr-contract,code-exec,power-pc,embedding-bge,asr-paraformer}`。
2. **版本锁定（ADR-0043）**：Node `>=24`（`node:sqlite` 内置可用），TypeScript `5.9.3`（`strict:true`、`verbatimModuleSyntax:true`、`NodeNext`）、`pnpm@12.30.1`、`vitest@5.1.2`、`zod@4.6.7`、`@cedar-policy/cedar-wasm@4.16.0`、`hash-wasm@4.13.0`、`pino@10.4.0`、`esbuild@0.28.2`。外部锁定但尚未按需引入的库（如 `@modelcontextprotocol/sdk`、`@a2a-js/sdk`、`@ag-ui/core`、`playwright-core`）在对应子系统完整落地时按其官方 SDK 隔离接入；`koffi` 已由 Windows PowerShell .NET DPAPI 真实桥替代。
3. **依赖与导入规范（ADR-0044）**：ESM（`"type":"module"`），相对导入必须带 `.js` 后缀，跨包只 import 根入口 `@pig/xxx`；各 Core 包之间禁止直接 import 实现类（通过 `@pig/contract` 端口接口构造函数注入，`runtime` 负责拓扑装配与显式注入）；ESLint `no-restricted-imports` 自动护栏已通过 `eslint.config.mjs` 接入 `pnpm lint:eslint`、`verify-all.mjs` 与 GitHub Actions CI（F-15 已闭环，与 `scripts/lint-imports.mjs` 双门禁并行；此处原「列入后续补充项」表述为过期文本，已按代码核实修正）。
4. **数据库与事务铁律**：只用内置 `node:sqlite`（`DatabaseSync`，WAL、`foreign_keys=ON`、`busy_timeout`），封装支持嵌套 SAVEPOINT 的同步 `tx(fn)`，**`tx` 内严禁 `await`**（网络/LLM/ONNX 在事务外完成后再进同步事务写）。数据库文件拆分：`runtime.db`（任务、租约、Outbox/Inbox/DLQ、Permit 核销、审计链、Provider 用量、插件安装与移动配对等）、`memory.db`（`memory_items/edges/ops`、FTS、向量）、`manifest.db`（Data Core 元数据、版本 DAG、Placement、Manifest 桶与 Pin），跨库用 `memory_ops`/Outbox 操作补偿，不做跨文件假事务。
5. **原生依赖隔离（§3.3）**：核心包与 CLI 的 `dependencies`/`optionalDependencies` 严禁 `.node` 原生包（无 `better-sqlite3`/`koffi`/`sharp` 等）。`sherpa-onnx-node` 与 `@huggingface/transformers` 仅作为垂类 Unit 隔离私有/可选运行时（或隔离 `.poc-cache` 运行时目录）在子进程中懒加载，未安装或模型未就绪如实报 `PIG_CAPABILITY_UNAVAILABLE`。
6. **权威进程边界**：只有 Runtime 主进程直连权威 SQLite 文件；Unit Host 与插件子进程**绝不打开权威 `.db`**（Unit Host 提供 `ctx.hostCall` RPC 通道请主进程读写）；子进程环境使用干净白名单 env（不继承宿主 API Key/Token 变量），非幂等副作用 `idempotent:false` 崩溃不盲重放（标记 `uncertainOutcome` 与 `atMostOncePause`）。
7. **测试纪律**：使用 Vitest；持久化测试落**临时真实目录 SQLite 文件**（禁止用内存库冒充持久化测试）；LLM 测试默认用本地 OpenAI 兼容 Mock HTTP 服务器验证真实网络与 SSE/熔断协议；外部 LLM、真实 ASR、真实 BGE 联调脚本独立运行并保留验证 JSON（测试假密钥值允许，严禁真实凭据写入仓库）。

---

## 第十五部分：实施路线与阶段门禁（合并协调版）

协调说明：v1.2 将 Context/Memory 实施放在 Phase 4，而设计任务书将其列为任务一；ADR-PEND-01 已关闭（ADR-0039），工程上将**最小原子记忆与本地 Context 组装前移至 Phase 1~2 与 Runtime 同步落地**，完整护栏/图谱随后扩展。

| 阶段 | 目标内容 | 出口门禁 |
|---|---|---|
| **Phase 0** 契约与基础底座 | Contract/Zod/PigError、Ed25519 节点身份与 Vault、SQLite 封装/迁移/JCS/HLC、Capability Registry/Gateway、模型目录与 ModelStore、Platform Profile | 契约单测、Vault 加密往返与 DPAPI 自检、原生依赖零混入 |
| **Phase 1** 单 Node 最小闭环 | NodeRuntime 装配、Policy Cedar+Grant+Permit+审计链、Event Outbox/Inbox、最小 Data/Memory/Context、Provider（OpenAI 兼容/Anthropic）与无模型离线挂起、CLI/HTTP 控制台 | 本地真实 SQLite 与 Mock LLM 端到端通过；急停与 Once 防重实测 |
| **Phase 2** 跨设备 Grid 与连接生态 | Remote SAS 配对确认互信与签名防重放、L2 传输与流恢复、Data Merkle/Meta-first/epoch 同步、Unit Host 子进程隔离与迁移协调、MCP/A2A/AG-UI Adapter | 双机非回环签名调用、同步 ACL 与脑裂防双主测试通过 |
| **Phase 3** 能源感知与离线保障 | Power Monitor（Windows/Linux/移动上报）、Energy 区间估算与账本预留、Calc 六层+A-B、Connectivity 防抖、OfflinePreflight 9 项 + ADR-0038 票、副作用 `uncertain` | 三种离线状态故障注入、低电/慢充拒绝与恢复续跑测试 |
| **Phase 4** 完整 Context/Memory/Workflow 协同 | 五护栏调优、图谱补抽与冲突处理、Context `policyGate` 全主链接入、Workflow 触发器/分支/检查点 Pin、Agent 委派预算与污点 | 隐私出境抓包检查、污染记忆防固化与回滚测试 |
| **Phase 5** 插件沙箱、安全来源与 Connector 生态 | 插件子进程沙箱与 RPC 代理、包签名根与 TOFU/撤销、Evolution 真生成与 shadow 门禁、6 官方插件协议完善；浏览器 Profile 授权桥与 Tier-W 按开放第三方节奏建设 | 外部插件主进程零执行证明、跨插件秘密隔离测试 |
| **Phase 6** 移动端 Node 与多端体验 | 移动/平板 PWA、细粒度设备 scope、Android 原生壳+Termux 受控监管与 JNI 垂类桥、HarmonyOS 原生客户端与目标 SDK 验证 | 非回环强制鉴权与 scope 越权测试、真机安装与后台保活实测 |
| **Phase 7** 离线多设备智能与主动服务 | 跨分区租约 Authority、能量自治五步阶梯完善、真实 OS 活动感知接入 Life、15 场景真实参数验收 | 矩阵 15 场景 12 项证据链逐项达标（外部未给的如实保持分级） |
| **Phase 8** 受控自我演进常态化 | Evolution 搜插件/研究/生成/修复闭环常态化、持续健康监控与自动回滚治理 | 权限变更必人批、回滚可靠性与震荡锁测试 |

---

## 第十六部分：六要素汇总与 ADR 索引

### 16.1 六要素总览（对应 v1.2 §21.4 要求）
1. **已确认决策**：Node 独立与 Core Grid 级逻辑归属；不设 Account/Context/Integration/Skill Core；Memory Core（内含 Skill 子模块）SQLite + `memory_ops` 权威与 1:1 图谱；Provisional-by-default 五护栏；Context Manager 为每 Node 本地横向四组件服务；Cedar + 8 维权限 + Once Permit + Vault；Energy/Calc 六层优先级与三种离线状态；Evolution 生成与持续维护 Connector；**ADR-0040 通用 LLM 只走外部 Provider、本地只跑 ASR/Embedding 垂类小模型**；**ADR-0041 设备计算能力不写死由 Calc 决定**；Android 原生壳+Termux 双层路线（ADR-0010）。
2. **推荐设计（自动代定，可推翻）**：具体默认阈值（`reservePercent=0.2`、`maxInlineBytes=256KB`、拒绝冷却 10 分钟、TTL/半衰期数值、版本保留 3 版）、RRF 参数、L2 冲突触发阈值、插件子进程 RPC 接口形状、包格式字段细节（详见各专项设计与 ADR-0013~0035、0042~0044）。
3. **待议事项（外部参数/用户偏好）**：
   - `U-01` 校内树洞具体平台/网址与登录方式；
   - `U-02` 课表来源（教务网址或 ICS/Excel 导出方式）；
   - `U-03` PKUKnow 实际访问地址与公开详情可见性；
   - `U-04` 作业平台网址/类型与邮箱服务商（IMAP/OAuth 支持）；
   - `U-05` 机械猪球是纯软件宠物还是实体硬件及通信协议；
   - `U-06` 会议录音、微信摘要、个人电子书是否允许发往指定云端模型（**当前默认严格 `owned_nodes_only`**，用户可按需显式放开）；
   - OCR 具体模型包选型（当前仅契约）、微信通知原文默认保留小时数（建议 24~72h）、Life 主动提醒默认开启范围。
4. **不能确认的技术限制（诚实登记）**：Windows 无原生瞬时瓦数功率接口（用剩余时间趋势/估算标 estimated）；能耗估算永远有误差区间；不支持幂等键的外部发送在“发出后断网丢回执”时无法单方面绝对保证零重复（故暂停标 `uncertain` 交人核对）；普通 OS 子进程非 seccomp/低权限用户硬隔离；分区断网期间已持短期令牌无法全球瞬间撤回（靠短 TTL）；外部封闭平台验证码不可绕过、微信只能拿系统通知栏文本、第三方阅读器选区受沙箱限制；Android ROM 杀后台/幽灵进程清理不可完全对抗、合盖休眠唤醒不准；L3 活进程热迁移不承诺；跨机 GC 宁保守滞后也不删唯一原件。
5. **实现依赖**：Node.js >=24（内置 `node:sqlite`/`crypto`）、`pnpm@12.30.1`、依赖包（`zod`、`@cedar-policy/cedar-wasm`、`hash-wasm`、`pino`）；可选垂类推理运行时（隔离私有依赖 `sherpa-onnx-node`、`@huggingface/transformers`）与模型文件（Paraformer int8 ONNX + tokens、bge-m3 ONNX + tokenizer/config）；桌面 Python 宠物可选 Pillow/NumPy；外部 OpenAI 兼容/Anthropic 模型端点与密钥（存 Vault）；Android 原生构建需 Android SDK/Gradle JDK，HarmonyOS 需 DevEco Studio SDK 24。
6. **验收方法**：`pnpm -r --sort build` 与 `typecheck` 全 0；`node scripts/verify-all.mjs` 全量 Vitest + CLI 冒烟（`ok:true` 才合格）；`node scripts/audit-adr.mjs` 静态检查（不得以陈旧 PASS 替代源码实跑）；本机隔离实例的非回环安全黑盒探针（`/mcp` 鉴权、跨机签名、移动端 scope、插件子进程与秘密隔离、急停拦截）；各场景按 12 项清单实测留证，验证报告写清测试时间、commit 与失败项，不引用过期测试数字背书新代码。

### 16.2 ADR-0001~0044 速查索引（详细论证见 `docs/PIG-架构决策记录-ADR.md`）
| ADR | 主题 | 状态基线 |
|---|---|---|
| 0001 | 统一 `Memory Core` 命名，内分 Memory/Skill，不设独立 Skill Core | 已确认 |
| 0002 | 记忆权威为 SQLite `memory_items` + `memory_ops`（非 Markdown/Git） | 已确认 |
| 0003 | 记忆 1:1 关系图谱建模与主表一体化、8 类实体本体 | 已确认方向 |
| 0004 | 多 Agent 记忆按 `subject` + Namespace ACL 共享 | 已确认 |
| 0005 | 推断记忆直接生效 + Provisional 五护栏 | 已确认 |
| 0006 | Context Manager 为 Node 本地横向服务，四组件双角色结构 | 已确认 |
| 0007 | 能耗区间估算（min/expected/conservative）+ EWMA 自校准 | 已确认 |
| 0008 | 六层调度优先级（用户体验优先替代单纯 A/B/C） | 已确认原则 |
| 0009 | 分区防重：租约+fencing、副作用分级、不盲重发 | 已确认 |
| 0010 | Android 原生宿主服务壳 + Termux 执行环境协同 | 已确认（B 方向） |
| 0011 | Calc/Energy 确定性 L1 与智能体 L2 的 A-B 三层结合 | 已确认方向 |
| 0012 | 不设 Account Core；Connector `AccountBinding` + 横向 Vault | 已确认 |
| 0013 | 浏览器登录态三级安全策略（MV3 tab 绑定/独立 Profile/API 优先） | 推荐（宿主代码已实现：BrowserTabBridgeHost/BrowserProfileHost 与运行时管理均已落地，F-55 支持 opt-in `browserTabBridge.autoStart`；日常 Profile 真账号人工联调仍待现场） |
| 0014 | Connector Contract 与 Tier-W/Tier-P/Tier-N 分级、禁 `node:vm` | 推荐（分期实施） |
| 0015 | 插件包签名根、Official/TOFU/自签信任锚与权限增量人批 | 推荐 |
| 0016 | Evolution 生成 Connector 闭环、fixtures 门禁、shadow 与回滚天花板 | 推荐 |
| 0017 | 统一 PIG Contract，L0/L1/L2/L3 分离，256KB 内联上限 | 推荐 |
| 0018 | MCP/A2A/AG-UI/CloudEvents/OTel 采用边界（外部适配不替内部 RPC） | 推荐 |
| 0019 | 跨 Node Ed25519 身份、SAS 互信与每跳权限凭证验证 | 推荐 |
| 0020 | Outbox/Inbox + 至少一次投递 + 幂等去重 + DLQ | 推荐 |
| 0021 | 任务状态同步、流式 `lastSeq` 续传、`resync_required`、持久中断 | 推荐 |
| 0022 | SemVer 主版本拒绝直连、开放枚举、有损降级须警告且安全不可降级 | 推荐 |
| 0023 | Cedar WASM 策略内核与 `forbid` 优先 | 推荐 |
| 0024 | 参数哈希 ExecutionPermit、规范化前置与原子核销防 AI 绕过（F-71 修复 `normalizeParamsInternal` 对 `__proto__` 键赋值致键丢失、不同 payload 参数哈希碰撞成 `{}` 的原型赋值漏洞；普通参数规范化与哈希结果完全不变；F-74 修正本地网关 Once 票核销顺序为「策略与 Permit 非消费预检 → 能源硬约束预检 → 原子核销 Once 票 → 执行器运行」，能源拦截零副作用不再烧票且并发防双花不变） | 推荐 |
| 0025 | 能力令牌单调衰减与跨插件权限交集、外部污点防提示注入 | 推荐 |
| 0026 | Credential Vault DEK/KEK 分层与代理注入、秘密零暴露 | 推荐 |
| 0027 | 三档风险四态决策、临时权限申请与防弹窗疲劳 | 推荐 |
| 0028 | 审计哈希链、撤销广播与急停取消 | 推荐 |
| 0029 | 统一 Object 外壳（blob / record_set）、objectId 与 versionId 分离 | 推荐 |
| 0030 | Namespace 单写者 epoch、256 桶 Merkle 清单与 Meta-first 同步 | 推荐 |
| 0031 | 离线三路合并分治，`conflicted` 不当无争议事实 | 推荐 |
| 0032 | Placement 三级策略继承、Pin 租约与 5 条件安全 GC | 推荐 |
| 0033 | Manifest 与 Search Index 物理分离、实时 ACL 与蓝绿重建 | 推荐 |
| 0034 | 跨 Namespace ACL 只收紧不放大、Memory/Data `record_set` 关系 | 推荐 |
| 0035 | 初期不独立设 Router Core，路由归 Provider Core | 推荐 |
| 0036 | Memory/Skill、Context、Event/Policy、Routine/Workflow/Life 边界定论 | 已确认结构边界 |
| 0037 | 主动服务、语音/音频、Pet 硬件门控与 Camera 隐私边界 | 推荐（红线） |
| 0038 | 离线长任务 Task 时效权限票（多步资源约束） | 推荐 |
| 0039 | 正式关闭 ADR-PEND-01（Account Core 与阶段协调问题） | 已确认 |
| 0040 | **通用 LLM 只走外部 Provider，本地只跑垂类小模型；`owned_nodes_only`** | **用户已确认红线** |
| 0041 | **设备计算能力不写死，垂类模型在哪台跑由 Calc 决定** | **用户已确认红线** |
| 0042 | 垂类选型锁定 bge-m3 + Paraformer，OCR 仅契约待定，子进程跑 ONNX | 推荐基线 |
| 0043 | 代码技术栈与核心依赖版本锁定，沙箱分期 | 推荐基线（部分实现按安全演进调整） |
| 0044 | Monorepo 结构、`node:sqlite` 事务禁 await、CJK bigram+RRF、ModelStore 管理 | 推荐基线 |

---

## 附：专项设计附件索引（均为 `PLAN.md` 的领域细目参考，不替代本总计划）

- `docs/PIG-协议体系与统一Contract设计.md`
- `docs/PIG-智能权限与风险门控设计.md`
- `docs/PIG-DataCore深度设计.md`
- `docs/PIG-Context与Memory架构专项设计.md`
- `docs/PIG-Calc与Energy联合调度设计.md`
- `docs/PIG-离线计算与能源保障设计.md`
- `docs/PIG-Evolution与Connector设计.md`
- `docs/PIG-应用场景能力覆盖矩阵.md`
- `docs/PIG-架构决策记录-ADR.md`
- `docs/PIG-技术选型与代码实现方案.md`
- 工程规格与验收：`docs/impl/00`~`10`、`docs/impl/22-任务计划书与实际实现不符审计报告.md`、`docs/impl/25-整改实施与最终验收报告.md`
- 当前完成状态、未做项、现存问题与配置方法：见根目录 **`README.md`**。
