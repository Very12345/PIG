#!/usr/bin/env node
/**
 * 生成 PIG 绿色单文件发行包（自包含 Cedar WASM 资源、子进程宿主脚本、6 个官方插件源码目录，脱离源码仓库可直接运行）。
 * 默认输出（可用 --out-dir / --outDir 或环境变量 PIG_PACKAGE_OUT_DIR 改到临时目录）：
 *   release/pig-green/                  （解压即用的绿色目录）
 *   release/pig-0.1.0-green-win-x64.zip （zip 发行包）
 * 报告默认写 docs/impl/release-package-report.json（可用 --report 或 PIG_PACKAGE_REPORT 指定）。
 * 自动验证：把 zip 解压到系统临时目录的全新陌生路径，脱离仓库执行 init / start --once-check --port 0 /
 * memory add/query / 矩阵 scenario 5 / techcheck 6，并检查 6 个官方插件目录、GET /v1/plugins/catalog ≥6、/mobile/ 当前缓存版本与 /model。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { execFileSync, spawnSync, spawn } from 'node:child_process';

const root = process.cwd();
const argv = process.argv.slice(2);
const argValue = (name) => {
  const idx = argv.indexOf(name);
  if (idx >= 0 && argv[idx + 1] && !argv[idx + 1].startsWith('--')) return argv[idx + 1];
  const eq = argv.find((a) => a.startsWith(`${name}=`));
  return eq ? eq.slice(name.length + 1) : undefined;
};
const releaseDir = path.resolve(argValue('--out-dir') || argValue('--outDir') || process.env.PIG_PACKAGE_OUT_DIR || path.join(root, 'release'));
const reportPath = path.resolve(argValue('--report') || process.env.PIG_PACKAGE_REPORT || path.join(root, 'docs/impl/release-package-report.json'));
const greenDir = path.join(releaseDir, 'pig-green');
const zipPath = path.join(releaseDir, 'pig-0.1.0-green-win-x64.zip');

fs.mkdirSync(releaseDir, { recursive: true });
// 打包前重新执行 bundle-cli（内嵌当前 packages/runtime/src/mobile-bundle.ts 与 UI，并复制 unit/plugin 子进程脚本）
const { bundledUnits } = await import('./bundle-cli.mjs');

fs.rmSync(greenDir, { recursive: true, force: true });
fs.mkdirSync(greenDir, { recursive: true });
fs.copyFileSync(path.join(root, 'dist-bundle/cli.mjs'), path.join(greenDir, 'cli.mjs'));
fs.copyFileSync(path.join(root, 'dist-bundle/unit-host-child.mjs'), path.join(greenDir, 'unit-host-child.mjs'));
const pluginChildBundle = path.join(root, 'dist-bundle/plugin-host-child.mjs');
if (fs.existsSync(pluginChildBundle)) fs.copyFileSync(pluginChildBundle, path.join(greenDir, 'plugin-host-child.mjs'));
for (const name of bundledUnits) {
  const dest = path.join(greenDir, 'node_modules', name);
  fs.mkdirSync(dest, { recursive: true });
  for (const file of ['package.json', 'index.mjs']) {
    fs.copyFileSync(path.join(root, 'dist-bundle/node_modules', name, file), path.join(dest, file));
  }
}

// 复制全部官方插件目录（manifest、adapters、lib、scripts 等运行时动态 import 文件）
const officialPluginsSrc = path.join(root, 'plugins/official');
fs.mkdirSync(path.join(greenDir, 'plugins'), { recursive: true });
fs.cpSync(officialPluginsSrc, path.join(greenDir, 'plugins/official'), {
  recursive: true,
  filter: (src) => path.basename(src) !== '.DS_Store',
});
const expectedPluginDirs = fs.readdirSync(officialPluginsSrc, { withFileTypes: true })
  .filter((d) => d.isDirectory() && fs.existsSync(path.join(officialPluginsSrc, d.name, 'pig-plugin.json')))
  .map((d) => d.name)
  .sort();

fs.mkdirSync(path.join(greenDir, 'scripts/windows'), { recursive: true });
const psSrc = path.join(root, 'scripts/windows/start-pig-desktop.ps1');
if (fs.existsSync(psSrc)) fs.copyFileSync(psSrc, path.join(greenDir, 'scripts/windows/start-pig-desktop.ps1'));
// Bundle native Python 3D desktop pet runtime + published quadruped a_fold frames so desktop pet works out of the zip
for (const pyName of ['desktop-pet-minimal.py', 'pig3d_player.py', 'pigbot_rig.py', 'pigbot_face.py']) {
  const src = path.join(root, 'scripts/windows', pyName);
  if (fs.existsSync(src)) fs.copyFileSync(src, path.join(greenDir, 'scripts/windows', pyName));
}
{
  const setsToBundle = ['a', 'b'].flatMap(sk => [`${sk}_fold`, `${sk}_fold_az50`, `${sk}_fold_az90`, `${sk}_fold_az135`, `${sk}_fold_az175`, `${sk}_fold_turn`]);
  for (const setName of setsToBundle) {
    const srcSet = path.join(root, 'design/assets/pig3d/frames', setName);
    const dstSet = path.join(greenDir, 'design/assets/pig3d/frames', setName);
    fs.mkdirSync(dstSet, { recursive: true });
    if (!fs.existsSync(srcSet)) continue;
    for (const entry of fs.readdirSync(srcSet)) {
      const sfp = path.join(srcSet, entry);
      if (fs.statSync(sfp).isDirectory()) {
        fs.cpSync(sfp, path.join(dstSet, entry), { recursive: true });
      } else if (entry === 'frames_meta.json' || entry === 'meta.json' || entry === 'ready.txt') {
        fs.copyFileSync(sfp, path.join(dstSet, entry));
      }
    }
  }
}
const cutSrc = path.join(root, 'design/assets/pigbot-v2/cut');
if (fs.existsSync(cutSrc)) fs.cpSync(cutSrc, path.join(greenDir, 'design/assets/pigbot-v2/cut'), { recursive: true });
fs.writeFileSync(path.join(greenDir, 'start-desktop.cmd'), [
  '@echo off',
  'chcp 65001 >nul',
  'powershell.exe -NoProfile -ExecutionPolicy Bypass -File ' + String.fromCharCode(34) + '%~dp0scripts' + String.fromCharCode(92) + 'windows' + String.fromCharCode(92) + 'start-pig-desktop.ps1' + String.fromCharCode(34) + ' %*',
  '',
].join(String.fromCharCode(13, 10)), 'utf8');

// Copy real cedar-wasm package folder (bundle-externalized WASM engine)
const cedarSrc = fs.realpathSync(path.join(root, 'node_modules/@cedar-policy/cedar-wasm'));
const cedarDst = path.join(greenDir, 'node_modules/@cedar-policy/cedar-wasm');
fs.cpSync(cedarSrc, cedarDst, { recursive: true, dereference: true });

fs.writeFileSync(path.join(greenDir, 'start-pig.cmd'), [
  '@echo off',
  'chcp 65001 >nul',
  'set "DIR=%~dp0"',
  'set "DATA_DIR=%DIR%data"',
  'set /a PORT=17890',
  'if "%~1"=="" goto run',
  'set "PORT=%~1"',
  ':run',
  'echo Starting PIG Node Runtime at http://127.0.0.1:%PORT% (data: %DATA_DIR%)',
  'node "%DIR%cli.mjs" start --dir "%DATA_DIR%" --port %PORT%',
  'pause',
  ''].join('\r\n'), 'utf8');

fs.writeFileSync(path.join(greenDir, 'README-快速开始.md'), `# PIG 绿色便携版（非视觉核心 Runtime）

## 运行前提
- 仅需系统已安装 **Node.js >= 24.0.0**（包含内置 node:sqlite、FTS5、argon2）。无需 pnpm，无需源码仓库。

## 快速启动
双击 \`start-pig.cmd\`，或在终端执行：
\`\`\`bash
node cli.mjs init --dir ./data
node cli.mjs start --dir ./data --port 17890
\`\`\`
启动后健康检查：\`curl http://127.0.0.1:17890/health\`。

## 内置图形界面（本包已内嵌，离线可用）
- **总控制台**：浏览器打开 http://127.0.0.1:17890/console （总览、对话与任务、审批中心、记忆库、自动化日程）
- **系统设置**：http://127.0.0.1:17890/settings （外部模型 Provider 与 Vault 凭据、垂类模型下载、急停与隐私、主题字号与猪球皮肤）
- **悬浮球 Pet 页**：http://127.0.0.1:17890/pet （双皮肤猪球：默认机械猪球、可切白团子小猪；弹窗审批、气泡与快捷指令）
- 也可双击本目录 \`start-desktop.cmd\` 一键拉起后端并同时打开控制台和无边框悬浮球小窗。

## 常用命令
- 添加外部大模型（Key 加密存入 Vault，配置只存 credentialRef）：
  \`node cli.mjs provider add --dir ./data --type openai-compatible --base-url <OpenAI兼容URL> --model <模型名> --api-key <你的Key>\`
- 记忆读写：
  \`node cli.mjs memory add --dir ./data --body "喜欢冷原子物理"\`
  \`node cli.mjs memory query --dir ./data --q "冷原子"\`
- 运行《应用场景能力覆盖矩阵》单场景或全部 15 个场景桥接：
  \`node cli.mjs scenario 5\` 或 \`node cli.mjs demo\`
- 运行旧 impl08 技术验证套件 T01..T15（非矩阵编号）：
  \`node cli.mjs techcheck\` 或 \`node cli.mjs demo --legacy-tech\`
- 离线 9 项预检：
  \`node cli.mjs preflight --dir ./data\`

## 边界提醒（ADR-0040）
本包不内置任何本地通用 LLM。未配置可用外部模型时，依赖 LLM 的任务会如实挂起（paused_checkpoint）等待恢复；本地检索、纯脚本计算与预检照常离线运行。场景桥接含夹具或缺外部参数时 bridgeMode 返回 bridged_with_sandbox_fixture，不冒充 autonomous_full。
`, 'utf8');

// Create zip via PowerShell Compress-Archive (preserves node_modules folder layout)
if (fs.existsSync(zipPath)) fs.rmSync(zipPath);
execFileSync('powershell.exe', [
  '-NoProfile', '-NonInteractive', '-Command',
  `Compress-Archive -LiteralPath '${greenDir.replace(/'/g, "''")}' -DestinationPath '${zipPath.replace(/'/g, "''")}' -Force`,
], { stdio: 'inherit' });

const zipSha256 = crypto.createHash('sha256').update(fs.readFileSync(zipPath)).digest('hex');
const zipSizeBytes = fs.statSync(zipPath).size;

// Expected mobile shell cache name/version from current mobile-bundle.ts (never hardcode quad1/quad3)
const mobileBundleSrc = fs.readFileSync(path.join(root, 'packages/runtime/src/mobile-bundle.ts'), 'utf8');
const cacheNameMatch = mobileBundleSrc.match(/CACHE_NAME\s*=\s*['"]([^'"]+)['"]/);
const expectedCacheName = cacheNameMatch ? cacheNameMatch[1] : '';
const expectedCacheSuffix = expectedCacheName.replace(/^pig-mobile-shell-/, '');
const assetVerMatch = mobileBundleSrc.match(/styles\.css\?v=([A-Za-z0-9_-]+)/);
const expectedHtmlVer = assetVerMatch ? assetVerMatch[1] : expectedCacheSuffix;

const verifyTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-zip-verify-'));
let smokeResults = [];
let ok = true;
let extractedOfficialManifestCount = 0;
let pluginCatalogCount = 0;
let observedMobileHtmlVersion = '';
try {
  execFileSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-Command',
    `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${verifyTmp.replace(/'/g, "''")}' -Force`,
  ], { stdio: 'inherit' });
  const extractedRoot = path.join(verifyTmp, 'pig-green');
  const extractedCli = path.join(extractedRoot, 'cli.mjs');
  const runCwd = path.join(verifyTmp, 'cwd-outside');
  fs.mkdirSync(runCwd);

  // 0) 解包后官方插件 manifest 与伴生子进程脚本齐全性
  const missingManifests = expectedPluginDirs.filter((d) => !fs.existsSync(path.join(extractedRoot, 'plugins/official', d, 'pig-plugin.json')));
  extractedOfficialManifestCount = expectedPluginDirs.length - missingManifests.length;
  const childScriptsOk = fs.existsSync(path.join(extractedRoot, 'unit-host-child.mjs')) && fs.existsSync(path.join(extractedRoot, 'plugin-host-child.mjs'));
  const pluginFilesOk = expectedPluginDirs.length >= 6 && missingManifests.length === 0 && childScriptsOk;
  smokeResults.push({ cmd: 'extracted plugins/official manifests >=6 & child scripts', code: pluginFilesOk ? 0 : 1, ok: pluginFilesOk, preview: `count=${extractedOfficialManifestCount}, missing=${missingManifests.join(',') || 'none'}, childScriptsOk=${childScriptsOk}` });
  if (!pluginFilesOk) ok = false;

  const dataDir = path.join(verifyTmp, 'test-data');
  for (const args of [
    ['init', '--dir', dataDir],
    ['start', '--dir', dataDir, '--once-check', '--port', '0'],
    ['memory', 'add', '--dir', dataDir, '--body', '绿色发行包离线验证冷原子记忆'],
    ['memory', 'query', '--dir', dataDir, '--q', '冷原子'],
  ]) {
    const r = spawnSync(process.execPath, [extractedCli, ...args], { cwd: runCwd, encoding: 'utf8', timeout: 120_000 });
    smokeResults.push({ cmd: args.join(' '), code: r.status, ok: r.status === 0, preview: (r.stdout || r.stderr).slice(0, 240) });
    if (r.status !== 0) ok = false;
  }

  // 矩阵场景 5（解题和调配计算资源）冒烟，核验 scenarioId=5 且标题含“计算”，不是旧权限票脚本
  const s5 = spawnSync(process.execPath, [extractedCli, 'scenario', '5', '--dir', path.join(verifyTmp, 'scen5-data')], { cwd: runCwd, encoding: 'utf8', timeout: 180_000 });
  let s5Json = null;
  try { s5Json = JSON.parse(String(s5.stdout || '').trim()); } catch {
    try { s5Json = JSON.parse(String(s5.stdout || '').slice(String(s5.stdout || '').indexOf('{'), String(s5.stdout || '').lastIndexOf('}') + 1)); } catch { /* ignore */ }
  }
  const s5Title = String(s5Json?.title || s5Json?.scenarioTitle || '');
  const s5Ok = s5.status === 0 && Number(s5Json?.scenarioId) === 5 && s5Title.includes('计算') && ['autonomous_full', 'bridged_with_sandbox_fixture'].includes(s5Json?.bridgeMode);
  smokeResults.push({
    cmd: 'scenario 5 (matrix S05 解题和调配计算资源)',
    code: s5Ok ? 0 : 1,
    ok: s5Ok,
    preview: `exit=${s5.status} scenarioId=${s5Json?.scenarioId} title=${s5Title} status=${s5Json?.status} bridgeMode=${s5Json?.bridgeMode}${s5Ok ? '' : ' err=' + String(s5.stderr || s5.stdout).slice(0, 200)}`,
  });
  if (!s5Ok) ok = false;

  // T06 使用显式测试后端，只验证解压后的 ASR 子进程入口，不能以 Gateway 兜底或模型推理代替。
  const t6 = spawnSync(process.execPath, [extractedCli, 'techcheck', '6', '--dir', path.join(verifyTmp, 'tech6-data')], {
    cwd: runCwd, encoding: 'utf8', timeout: 120_000,
  });
  let t6Json;
  try { t6Json = JSON.parse(t6.stdout); } catch { /* 下方保留子进程错误输出 */ }
  const evidence = t6Json?.evidence;
  const t6Ok = t6.status === 0 && t6Json?.status === 'passed' && t6Json.technicalId === 'T06'
    && evidence?.asrRunMode === 'subprocess_unit_host_asr_unit_mock_backend'
    && evidence.asrIsMock === true && evidence.subprocessPidSeen > 0;
  smokeResults.push({
    cmd: 'techcheck 6 (ASR subprocess entry, mock backend)',
    code: t6Ok ? 0 : 1,
    ok: t6Ok,
    preview: t6Ok ? evidence.asrRunMode : String(t6.error || t6Json?.error || t6.stderr || t6.stdout).slice(0, 240),
  });
  if (!t6Ok) ok = false;

  // Verify embedded HTTP endpoints from extracted green zip in a clean directory (cwd outside repo & package)
  const net = await import('node:net');
  const port = await new Promise((resolve) => {
    const probe = net.createServer();
    probe.listen(0, '127.0.0.1', () => { const pt = probe.address().port; probe.close(() => resolve(pt)); });
  });
  const srv = spawn(process.execPath, [extractedCli, 'start', '--dir', path.join(verifyTmp, 'viewer-data'), '--port', String(port)], { cwd: runCwd, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    let viewerOk = false;
    let serverUp = false;
    for (let i = 0; i < 120; i++) {
      await new Promise(r => setTimeout(r, 250));
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`);
        if (r.status === 200) { serverUp = true; break; }
      } catch { /* retry */ }
    }
    for (let i = 0; i < 40 && serverUp; i++) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/model`);
        if (r.status === 200) {
          const t = await r.text();
          viewerOk = t.toLowerCase().includes('<!doctype html>') && t.length > 1000000 && !t.includes('__PAYLOAD__');
          break;
        }
      } catch { await new Promise(r => setTimeout(r, 250)); }
    }
    smokeResults.push({ cmd: 'http GET /model (embedded quadruped viewer)', code: viewerOk ? 0 : 1, ok: viewerOk, preview: viewerOk ? '200 OK embedded viewer served from green zip' : 'viewer check failed' });
    if (!viewerOk) ok = false;

    // /v1/plugins/catalog 必须能看到 >=6 个官方插件
    try {
      const r = await fetch(`http://127.0.0.1:${port}/v1/plugins/catalog`);
      const j = await r.json();
      const list = Array.isArray(j) ? j : (j?.plugins || j?.catalog || j?.items || j?.scenarios || []);
      pluginCatalogCount = Array.isArray(list) ? list.length : 0;
      const catOk = r.status === 200 && pluginCatalogCount >= 6;
      smokeResults.push({ cmd: 'http GET /v1/plugins/catalog >=6', code: catOk ? 0 : 1, ok: catOk, preview: `HTTP ${r.status}, count=${pluginCatalogCount}` });
      if (!catOk) ok = false;
    } catch (e) {
      smokeResults.push({ cmd: 'http GET /v1/plugins/catalog >=6', code: 1, ok: false, preview: String(e?.message || e) });
      ok = false;
    }

    // /mobile/ HTML 必须包含当前 mobile-bundle.ts 的缓存版本后缀（而非旧 quad1）
    try {
      const r = await fetch(`http://127.0.0.1:${port}/mobile/`);
      const html = await r.text();
      observedMobileHtmlVersion = (html.match(/styles\.css\?v=([A-Za-z0-9_-]+)/) || [])[1] || '';
      const swRes = await fetch(`http://127.0.0.1:${port}/mobile/sw.js`);
      const swText = await swRes.text();
      const htmlVerOk = r.status === 200 && Boolean(expectedCacheSuffix) && (html.includes(`?v=${expectedHtmlVer}`) || html.includes(expectedCacheSuffix));
      const swOk = swRes.status === 200 && expectedCacheName ? swText.includes(expectedCacheName) : false;
      const bundleHasCache = expectedCacheName ? fs.readFileSync(extractedCli, 'utf8').includes(expectedCacheName) : false;
      const mobileOk = htmlVerOk && swOk && bundleHasCache;
      smokeResults.push({ cmd: 'http GET /mobile/ & /mobile/sw.js current cache version', code: mobileOk ? 0 : 1, ok: mobileOk, preview: `expectedCache=${expectedCacheName}, htmlVer=${observedMobileHtmlVersion}, htmlOk=${htmlVerOk}, swOk=${swOk}, bundleHasCache=${bundleHasCache}` });
      if (!mobileOk) ok = false;
    } catch (e) {
      smokeResults.push({ cmd: 'http GET /mobile/ & /mobile/sw.js current cache version', code: 1, ok: false, preview: String(e?.message || e) });
      ok = false;
    }
  } finally {
    try { srv.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise((r) => setTimeout(r, 400));
  }
} finally {
  try { fs.rmSync(verifyTmp, { recursive: true, force: true }); } catch { /* ignore */ }
}

const summary = {
  generatedAt: new Date().toISOString(),
  greenDir: path.relative(root, greenDir).startsWith('..') ? greenDir : path.relative(root, greenDir),
  zipPath: path.relative(root, zipPath).startsWith('..') ? zipPath : path.relative(root, zipPath),
  zipSizeBytes,
  zipSizeMB: Math.round((zipSizeBytes / 1048576) * 100) / 100,
  zipSha256,
  officialPluginDirsExpected: expectedPluginDirs,
  extractedOfficialManifestCount,
  pluginCatalogCount,
  mobileCacheName: expectedCacheName,
  mobileHtmlVersionObserved: observedMobileHtmlVersion,
  isolatedZipSmokeOk: ok,
  smokeResults: smokeResults.map(s => ({ cmd: s.cmd, code: s.code, ok: s.ok, preview: s.preview })),
};
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, JSON.stringify(summary, null, 2) + '\n', 'utf8');
console.log(JSON.stringify(summary, null, 2));
process.exit(ok ? 0 : 1);
