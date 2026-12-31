# PIG Android 原生保活壳与本地能力桥（ADR-0010 / ADR-0041 / ADR-0042）

本目录提供 PIG 移动端 Android 原生壳的源码工程（Kotlin + Gradle KTS，纯 Android SDK 框架组件，不依赖外部 UI 库）。

> **真实构建与装机状态（修正 V-4 文档矛盾，2026-12-27 Wave 2）**：
> - **本机已完成真实 Debug APK 编译**：使用 `D:/Code/Android/Sdk`（`platforms/android-35`、`build-tools/35.0.0`）、Android Studio JBR（JDK 21）、Gradle 9.4.1 + AGP 9.2.0 + Kotlin 2.2.10 离线构建 `assembleDebug` 多次 `BUILD SUCCESSFUL`，产物为 `app/build/outputs/apk/debug/app-debug.apk`（包名 `ai.pig.mobile`，debug 签名）。验证记录见 `docs/impl/android-apk-build-verification.json`，Wave 2 修复后亦在隔离 worktree 重新实测编译通过。
> - **后续提交记录显示已做过 vivo V2458A 真机安装测试**：提交 `dfe56e1`（`feat(android): install PIG app on vivo V2458A device...`）与提交 `b13346c`（一键安装脚本）证明本机后续确有连接 vivo V2458A 真机并安装测试的记录。因此 README 早期写的“当前 `adb devices` 无设备、未做真机安装运行截图”**已过时**（那是 2026-12-25 首次编译时刻的状态，不是后续现状）；同时 `docs/impl/21-*.md`（`impl21:117`）所称“Android 无 SDK、APK 未编译、仍是源码骨架”也**早已过时**。
> - **当前源码与验证说明**：Wave 2 合并清单中的文件选择器、麦克风授权、悬浮球改造与保活服务均已合入主线；F-19 在主线 `MainActivity.kt` 接入保活显式开关（默认关闭）并让 `BootCompletedReceiver` 尊重该开关，完成 Kotlin 编译与静态契约测试，**未在真机上重测合并后的完整壳行为**（详见文末“历史合并清单执行状态与当前剩余事项”）。

## 职责与设计边界（与当前真实代码一致）

1. **双层分工与跨 UID 边界（ADR-0010 / v1.3 §14.2，P1-AND-1 修正后）**：
   - 原生壳（APK UID `ai.pig.mobile`）在用户显式开启保活开关后负责前台服务保活、WakeLock 滚动续期、开机自启与健康监管、电源遥测采集、本地 ASR 回环服务（默认关闭保活自启）；Termux（UID `com.termux`）内运行 Node Runtime。
   - **跨 UID 现实**：原生壳与 Termux 是不同 Linux UID，原生侧**没有** Termux 子进程的 Java `Process` 句柄，也没有直接 stdio/UDS 句柄继承（计划书同 UID UDS/stdio 形态在当前 Termux 外部共存方案下不成立；`scripts/deploy-phone-mesh-node.py` 走 shell UID `/data/local/tmp` 又是另一条游离路径）。
   - **真实桥接机制（`TermuxCommandBridge.kt`）**：通过 Termux 官方 `com.termux.app.RUN_COMMAND` Intent 发送，参数用 `String[]` 传递：
     - 命令形式为 `bash -lc <固定脚本常量> pig-launch <projectDir> <dataDir> <port> ...`，脚本内只引用 `"$1"` / `"$2"` / `"$@"`，**绝不把路径或参数拼接进 shell 脚本字符串**；确需单值转义时用 `shSingleQuote`（`'` → `'\''`）。
     - **项目根与数据目录分离且与 `scripts/termux/setup-termux.sh` 三处统一**：
       - 项目根 `projectDir` 默认 `/data/data/com.termux/files/home/pig`（脚本 `$HOME/pig`，含 `apps/cli/dist/cli.js` 或 `cli.mjs`）；
       - 数据目录 `dataDir`（`--dir` / `--data-dir`）默认 `/data/data/com.termux/files/home/pig-data`（脚本 `$HOME/pig-data`），同时用于存放 `node.pid`、`pig-node.log`、`pig-launch.log`。
       - 脚本先检查 CLI 入口文件存在，不存在立即非零退出（`exit 2`）并写日志，**不盲目 `cd` 后 `nohup` 假装启动**。
     - **健康确认**：`sendRunCommand` 仅表示广播已发出；`launchAndVerify` 会带超时（默认 45s）与间隔（1.5s）轮询 `http://127.0.0.1:<port>/health`，**校验 HTTP 200 且 JSON `ok:true`**（并记录 `nodeId`）后才判定运行成功；超时返回失败结果并给出排查日志命令。
2. **保活服务、健康监管与 WakeLock（`PigKeepAliveService.kt` / `BootCompletedReceiver.kt`）**：
   - `PigKeepAliveService` 内建 Handler 定期健康监控（默认每 15s 探测 `/health`）：连续失败达到阈值（3 次）后重新走 Termux RUN_COMMAND 拉起并做健康确认；失败重试采用指数退避（30s → 60s → 120s…上限 10min）防风暴。`onStartCommand` 返回 `START_STICKY`，被系统重启时恢复监控；`termuxBackendHealthy` 只有健康确认通过才置 `true`，不会一次拉起永久锁死。
   - `PARTIAL_WAKE_LOCK` 不再只拿一次固定 10h 到期裸奔：每次申请为 **1h 分段超时**，服务 Handler 每 **30min** 检查 `isHeld` 并续期，`onDestroy` 正确 `release`。
   - `BootCompletedReceiver` 开机先读取 `pig_shell` 中的 `keepalive_enabled`（默认 `false`），**仅在用户显式开启时**继续读取目录配置并在 `goAsync()` 预算内对启动前台服务失败做最多 3 次有限重试（间隔 2s），后续后端可用性由保活服务持续健康监控兜底；未开启时开机广播直接返回，不在后台自动发送 Termux `RUN_COMMAND`。
   - **MainActivity 保活开关与自启（F-19 已接入）**：`MainActivity` 顶部「连接」菜单新增第 4 项「开启/关闭本地保活与 Termux 自动拉起」开关（对应 `pig_shell.keepalive_enabled`），默认关闭。开启成功后立即调用 `PigKeepAliveService.start(...)`（先读取 `pig_shell` 中已配置的 `termux_data_dir` / `termux_project_dir`，避免默认参数覆盖用户自定义目录），并在后续 App `onCreate`/`onResume` 时按该开关自启；关闭时写入 `false` 并 `stopService`。**尚未在真机上验证开机自启与保活链路**。
3. **本地垂类 ASR 能力桥（`ai.pig.asr.transcribe`，P1-AND-2 修正后）**：
   - `SherpaAsrBridge.kt` **不再声明自定义 JNI `external` 方法**（官方 `libsherpa-onnx-jni.so` 只导出 `com.k2fsa.sherpa.onnx.*` 的 JNI 符号，不导出 `ai.pig.mobile.*` 符号）。改为在运行时通过**反射**调用官方 sherpa-onnx AAR 的 `OfflineRecognizer` / `OfflineRecognizerConfig` / `OfflineModelConfig` / `OfflineParaformerModelConfig` / `FeatureConfig` API（类名、无参构造、setter 与 `OfflineRecognizer(null, config)` / `createStream` / `acceptWaveform` / `decode` / `getResult` / `release` 已用官方 `sherpa-onnx-1.13.4` AAR `javap` 核对）。
   - 编译期不依赖未声明的 AAR 类，因此未放入 AAR 时工程照常编译；运行时 `System.loadLibrary("sherpa-onnx-jni")` 捕获 `Throwable`，并暴露 `isBackendAvailable()` 与诚实的 `lastInitError`。仅在 `.int8.onnx`（优先 `model.int8.onnx`）与 `tokens.txt` 都存在且反射创建成功后才可用；缺失时返回明确不可用原因，**绝不抛 `UnsatisfiedLinkError` 崩溃**。
   - `PigKeepAliveService` 启动时在后台线程实例化 `SherpaAsrBridge` 与 `LoopbackAsrHttpServer`（销毁时正确 `close()`/`stop()`）。回环 HTTP 服务只绑 `127.0.0.1`（默认端口 `17895`）、校验 `Authorization: Bearer <token>`（`MessageDigest.isEqual` 常量时间比较）；token 从 Intent `EXTRA_ASR_AUTH_TOKEN` 或 `pig_shell` 的 `asr_auth_token` 读取，缺失时用 `SecureRandom` 生成并持久化，**无硬编码密钥**。桥不可用时不会启动伪造 `modelReady` 的服务，`getCapabilityRegistrationPayload()` 的 `modelReady` 如实反映 `bridge.isReady`。
   - 电源遥测桥（`PowerTelemetryBridge.kt`）：由 `PigKeepAliveService` 实例化并每 60s 调度上报；读取电池广播生成 `PowerSnapshot` JSON，POST 到配置的 `<power_report_url>/v1/energy/report`（若 URL 已以该路径结尾则不重复拼接）。上报 URL 从 Intent `EXTRA_POWER_REPORT_URL` 或 `pig_shell` 的 `power_report_url` 读取，**默认空字符串不上报**；Bearer 从 `EXTRA_POWER_BEARER_TOKEN` / `power_bearer_token` 读取，非空才附 `Authorization` 头。
4. **模型边界（ADR-0040）**：本工程**不打包任何本地通用大模型权重或推理引擎**；唯一原生推理接口是 `sherpa-onnx` 的 Paraformer ASR（垂类小模型），`.so`/AAR 与模型文件均需用户显式提供。

## 目录结构与职责

```
platforms/android/
├── build.gradle.kts          # buildscript 固定 AGP 9.2.0 / Kotlin 2.2.10（settings/根脚本，沿用现状）
├── settings.gradle.kts
├── gradle.properties         # android.builtInKotlin=false / newDsl=false 兼容独立 Kotlin 插件（入库文件，勿写密码）
├── README.md
└── app/
    ├── build.gradle.kts      # release 签名配置从环境变量/keystore.properties/local.properties 读取
    └── src/main/
        ├── AndroidManifest.xml
        └── java/ai/pig/mobile/
            ├── MainActivity.kt             # WebView 容器（文件选择/麦克风授权/悬浮猪开关/本地保活 opt-in 开关）
            ├── FloatingPetService.kt       # 系统级悬浮球
            ├── NodeEndpoint.kt             # 节点地址候选与自动寻找
            ├── PigKeepAliveService.kt      # 前台保活 + WakeLock 滚动续期 + 健康监管退避拉起 + ASR/电源桥启停
            ├── TermuxCommandBridge.kt      # RUN_COMMAND 位置参数启动脚本 + /health JSON 健康确认
            ├── BootCompletedReceiver.kt    # 开机拉起保活服务（尊重 keepalive_enabled opt-in + 有限重试）
            ├── NotificationBridgeService.kt # 只读通知监听桥（opt-in 默认关闭 + 包名白名单 + 回环 Bearer 拉取；未做真机验收）
            ├── SherpaAsrBridge.kt          # Paraformer ASR：反射调用官方 sherpa-onnx AAR API（无自定义 JNI 符号）
            ├── LoopbackAsrHttpServer.kt    # 127.0.0.1 回环 + 常量时间 Bearer 校验的最小 HTTP ASR 服务
            └── PowerTelemetryBridge.kt     # 电池遥测读取与 /v1/energy/report 上报（Bearer 可配置）
```

## 构建与签名说明（诚实状态）

### 本机环境（自定义目录，未设系统 `ANDROID_HOME`）
- Android SDK：`D:\Code\Android\Sdk`（`platforms/android-35`、`build-tools/35.0.0`、`platform-tools/adb.exe`）
- JDK：`D:\Code\Android Studio\jbr`（Android Studio 自带 JBR）
- Gradle 发行版：`D:\Code\GradleDist\gradle-9.4.1`；依赖缓存 `GRADLE_USER_HOME=D:\Code\GradleHome`
- 工程 `local.properties` 写 `sdk.dir=D:/Code/Android/Sdk`（已加入 `.gitignore` 不入库）。

### Debug 构建（已实测 `BUILD SUCCESSFUL`）
在仓库根目录通过全局互斥锁运行（离线 `--offline`、`--no-daemon` 已写入 `D:/Work/PIG/tmp/run-android-gradle.mjs`）：
```bash
node D:/Work/PIG/tmp/global-test-mutex.mjs D:/Work/PIG/tmp/run-android-gradle.mjs <worktree-or-main>/platforms/android assembleDebug
```
也可在本机 PowerShell 中直接执行：
```powershell
$env:ANDROID_HOME = 'D:\Code\Android\Sdk'
$env:ANDROID_SDK_ROOT = 'D:\Code\Android\Sdk'
$env:JAVA_HOME = 'D:\Code\Android Studio\jbr'
$env:GRADLE_USER_HOME = 'D:\Code\GradleHome'
& 'D:\Code\GradleDist\gradle-9.4.1\bin\gradle.bat' -p '<worktree-or-main>\platforms\android' assembleDebug --no-daemon --offline
```

### Release 签名配置（防密码硬编码与签名冲突）

- `app/build.gradle.kts` 按以下优先级读取 `storeFile` / `storePassword` / `keyAlias` / `keyPassword`：
  1. 环境变量：`PIG_STORE_FILE`、`PIG_STORE_PASSWORD`、`PIG_KEY_ALIAS`、`PIG_KEY_PASSWORD`；
  2. `platforms/android/keystore.properties` 或 `platforms/android/app/keystore.properties`（**自行创建、绝不入库**；仓库当前 `.gitignore` 已忽略 `*.keystore`，建议同时在本地 `.git/info/exclude` 加 `keystore.properties`）；
  3. 已 gitignore 的 `platforms/android/local.properties`、用户级 `~/.gradle/gradle.properties` 或命令行 `-PstoreFile=...` 等 Gradle properties。
- **四项齐全**且 `storeFile` 文件存在时：挂载 `signingConfigs.create("releaseSigning")` 并赋给 `release`；若配置了路径但文件不存在，构建立即报明确错误。
- **未配置完整签名**时：**不写死任何密码、不挂 debug 签名伪造已签名 release**。实测离线 `assembleRelease` 产出 `app/build/outputs/apk/release/app-release-unsigned.apk`，`apksigner verify` 报 `DOES NOT VERIFY`（未签名）。
  - **未签名的 release APK 不可直接安装或覆盖安装**，需先用 `apksigner` 或自己的 keystore 签名。
  - 已安装 debug 签名 APK 的手机若改用另一把 release 密钥覆盖安装会报 `INSTALL_FAILED_UPDATE_INCOMPATIBLE`，须先卸载旧包（注意备份本地配置）再安装。
  - 为兼容本机离线缓存未预置 lint-gradle 工具依赖的情况，`lint { checkReleaseBuilds = false }` 关闭了 release 打包强制 `lintVital`；release 构建前建议手动跑 `lintDebug`。

### 原生 ASR `.so` / AAR 接入
- 将官方 `sherpa-onnx` AAR 中的 `jni/arm64-v8a/libsherpa-onnx-jni.so` 与 `libsherpa-onnx-c-api.so` 放到 `app/src/main/jniLibs/arm64-v8a/`（或在 `app/build.gradle.kts` 的 `dependencies` 添加官方 AAR 文件依赖）。
- 将 Paraformer 模型（如 `model.int8.onnx` 和 `tokens.txt`）放入应用私有目录 `filesDir/models/asr-paraformer-zh-int8/`（或通过 `PigKeepAliveService.EXTRA_ASR_MODEL_DIR` / `pig_shell` 的 `asr_model_dir` 指定其他路径）。
- Termux 端配置：在 `~/.termux/termux.properties` 加 `allow-external-apps = true` 并执行 `termux-reload-settings`（APK 需声明 `com.termux.permission.RUN_COMMAND` 权限，Manifest 中已声明）。PIG 环境安装用 `scripts/termux/setup-termux.sh`（默认装到 `$HOME/pig`、数据目录 `$HOME/pig-data`）。

## 历史合并清单执行状态与当前剩余事项

> 早期 Wave 2 文档中的“用户未提交文件合并清单”**已全部在主线合并完成**，以下保留核对后的真实现状（勿再按旧清单重复插入代码）：

1. **`PetChatActivity` 与 `FloatingPetService` 一致性**：`PetChatActivity.kt` 已移除，`AndroidManifest.xml` 不再声明该 Activity，`FloatingPetService` 使用原生 `AlertDialog` 弹审批，无悬空引用。
2. **`MainActivity` 启动保活服务（已完成，F-19 改为显式 opt-in）**：`MainActivity` 已在「连接」菜单提供保活开关并调用 `PigKeepAliveService.start(...)`（读取 `pig_shell` 已配置的 `termux_data_dir`/`termux_project_dir`，`autoStartTermux = true`）。**请勿无条件在 `onCreate` 调 `PigKeepAliveService.start` 默认参数**：既绕过用户隐私开关，也会用默认目录覆盖 `pig_shell` 中自定义目录。开机自启统一由 `BootCompletedReceiver` 检查 `keepalive_enabled` 后执行。若需配置端口或拉起偏好，可写 `pig_shell` SharedPreferences（`runtime_port` / `termux_project_dir` / `termux_data_dir`）或附带 `EXTRA_PORT`。
3. **`MainActivity` WebView 文件选择与麦克风权限链路（P1-MOB-1，已完成）**：`webChromeClient` 已重写 `onShowFileChooser`（多选 `Uri[]` 回传与取消清理）与 `onPermissionRequest`（仅可信源 + `RECORD_AUDIO`/`CAMERA` 运行时授权），`AndroidManifest.xml` 已声明相应权限；同时保留 `PigNativeBridge` 与单页 `/mobile/`。
4. **Android 12+ 后台启动 FGS 与待真机验证项**：
   - `AndroidManifest.xml` 已声明 `.PigKeepAliveService`（`specialUse` FGS）与 `BootCompletedReceiver`（`BOOT_COMPLETED`）及 `BOOT_COMPLETED` 权限。
   - 若后台拉起 FGS 遇 `ForegroundServiceStartNotAllowedException`，引导用户关闭电池优化并允许自启动。
   - **仍未完成**：F-19 保活开关与开机 opt-in 链路的真机装机/重启/杀进程回归验证（本轮仅做静态契约测试与 `assembleDebug` 编译验证）。

## 三种移动端使用方式

1. **手机浏览器 / PWA 访问电脑上的 PIG（最快，免编译 APK）**：
   - 电脑上执行 `node apps/cli/dist/cli.js start --dir ./data --host 0.0.0.0 --port 17890`，CLI 输出 `lanUrls`（局域网访问地址）。
   - 手机与电脑连同一 Wi-Fi（Windows 防火墙首次弹窗允许 Node 专用网络访问），手机浏览器打开 `http://<电脑局域网IP>:17890/console`。
   - 界面已针对手机窄屏做响应式适配，并带 `manifest.webmanifest` + Service Worker：在手机 Chrome「添加到主屏幕」后可全屏当 App 使用（局域网 HTTP 非安全上下文时 Service Worker 自动跳过，不影响网页功能）。
2. **手机本地原生 App（本工程 `MainActivity.kt` + Termux 后端）**：
   - 手机已装 Termux（F-Droid 同源版本）并运行 `scripts/termux/setup-termux.sh` 安装到 `$HOME/pig`、初始化 `$HOME/pig-data`、开启 `allow-external-apps = true`。
   - 安装 `app-debug.apk` 后，在 App 顶部「连接」菜单选择「开启本地保活与 Termux 自动拉起」启动 `PigKeepAliveService`（默认关闭；开启后下次开机会由 `BootCompletedReceiver` 自动拉起），保活服务会探测 `127.0.0.1:17890/health`、必要时通过 Termux RUN_COMMAND 拉起 Node，并提供 WebView `/mobile/` 单页与系统级悬浮球。
   - 也可直接连接局域网 PC 的地址（App 内「连接」菜单手动指定地址或配对码）。
3. **系统级原生悬浮猪球（`FloatingPetService.kt`）**：
   - 使用 Android `WindowManager` `TYPE_APPLICATION_OVERLAY` 浮在其他 App 上方；打包原画抠图 `mecha_front.png` / `mochi1.png`（`PixelFormat.TRANSLUCENT`），可拖动换位、双击打开对话/控制台，轮询 `/v1/approvals` 弹原生 `AlertDialog` 批准一次并核销 Once 执行票。
