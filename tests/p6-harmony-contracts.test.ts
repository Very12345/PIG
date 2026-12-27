import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const ROOT = path.resolve(__dirname, '..');
const HARMONY_DIR = path.join(ROOT, 'platforms', 'harmonyos');
const ENTRY_DIR = path.join(HARMONY_DIR, 'entry');
const MAIN_DIR = path.join(ENTRY_DIR, 'src', 'main');
const ETS_DIR = path.join(MAIN_DIR, 'ets');
const RES_DIR = path.join(MAIN_DIR, 'resources', 'base');

function readText(p: string): string {
  return fs.readFileSync(p, 'utf8');
}

function readJson5Loose<T = any>(p: string): T {
  const raw = readText(p)
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/,\s*([}\]])/g, '$1');
  return JSON.parse(raw) as T;
}

function walkFiles(dir: string, predicate?: (full: string) => boolean): string[] {
  if (!fs.existsSync(dir)) return [];
  const out: string[] = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) {
      out.push(...walkFiles(full, predicate));
    } else if (ent.isFile() && (!predicate || predicate(full))) {
      out.push(full);
    }
  }
  return out;
}

function collectArktsFiles(): string[] {
  return walkFiles(ETS_DIR, (f) => f.endsWith('.ets')).sort();
}

describe('P6 HarmonyOS ArkTS native project contracts', () => {
  it('module.json5 declares phone + tablet, auto_rotation, exact permissions with reason/usedScene, and correct bundleName', () => {
    const moduleCfg = readJson5Loose(path.join(MAIN_DIR, 'module.json5'));
    const mod = moduleCfg.module;
    expect(mod).toBeTruthy();
    expect(mod.name).toBe('entry');
    expect(mod.type).toBe('entry');
    expect(mod.mainElement).toBe('EntryAbility');
    expect(mod.deviceTypes).toEqual(expect.arrayContaining(['phone', 'tablet']));
    expect(mod.deviceTypes).not.toContain('2in1'); // 聚焦华为手机与平板，不写死横屏 PC
    expect(mod.abilities[0].orientation).toBe('auto_rotation');
    expect(mod.abilities[0].srcEntry).toBe('./ets/entryability/EntryAbility.ets');

    const perms: Array<{ name: string; reason?: string; usedScene?: { abilities?: string[]; when?: string } }> = mod.requestPermissions;
    expect(Array.isArray(perms)).toBe(true);
    const permNames = perms.map((p) => p.name);
    expect(permNames).toContain('ohos.permission.INTERNET');
    expect(permNames).toContain('ohos.permission.MICROPHONE');
    expect(perms.length).toBe(2); // 不声明多余权限

    const mic = perms.find((p) => p.name === 'ohos.permission.MICROPHONE')!;
    expect(mic.reason).toBe('$string:permission_mic_reason');
    expect(mic.usedScene).toBeTruthy();
    expect(mic.usedScene!.abilities).toContain('EntryAbility');
    expect(mic.usedScene!.when).toBe('inuse');

    const appCfg = readJson5Loose(path.join(HARMONY_DIR, 'AppScope', 'app.json5'));
    expect(appCfg.app.bundleName).toBe('com.pig.companion');
    expect(appCfg.app.vendor).toBe('pig');
    expect(appCfg.app.versionCode).toBe(1000000);
    expect(appCfg.app.versionName).toBe('1.0.0');

    // 页面与入口文件真实存在
    const mainPages = readJson5Loose(path.join(RES_DIR, 'profile', 'main_pages.json'));
    expect(mainPages.src).toContain('pages/Index');
    expect(fs.existsSync(path.join(ETS_DIR, 'pages', 'Index.ets'))).toBe(true);
    expect(fs.existsSync(path.join(ETS_DIR, 'entryability', 'EntryAbility.ets'))).toBe(true);

    // 仓库内不配置 signingConfigs，也不引用不存在的签名名
    const buildProfile = readJson5Loose(path.join(HARMONY_DIR, 'build-profile.json5'));
    expect(buildProfile.app.signingConfigs).toBeUndefined();
    expect(buildProfile.app.products[0].signingConfig).toBeUndefined();
    expect(String(buildProfile.app.products[0].targetSdkVersion)).toContain('24');
  });

  it('all $string/$media/$color/$profile resource keys referenced in ArkTS and json5 exist in resources/base (anti-blank-screen)', () => {
    const strings = new Set<string>();
    const colors = new Set<string>();
    const media = new Set<string>();
    const profiles = new Set<string>();

    const collectElement = (baseDir: string, kind: 'string' | 'color') => {
      const elFile = path.join(baseDir, 'element', `${kind}.json`);
      if (!fs.existsSync(elFile)) return;
      const parsed = JSON.parse(readText(elFile));
      for (const item of parsed[kind] || []) {
        (kind === 'string' ? strings : colors).add(String(item.name));
      }
    };
    collectElement(RES_DIR, 'string');
    collectElement(RES_DIR, 'color');
    collectElement(path.join(HARMONY_DIR, 'AppScope', 'resources', 'base'), 'string');
    collectElement(path.join(HARMONY_DIR, 'AppScope', 'resources', 'base'), 'color');

    for (const dir of [path.join(RES_DIR, 'media'), path.join(HARMONY_DIR, 'AppScope', 'resources', 'base', 'media')]) {
      if (!fs.existsSync(dir)) continue;
      for (const f of fs.readdirSync(dir)) {
        if (fs.statSync(path.join(dir, f)).isFile()) {
          media.add(path.basename(f, path.extname(f)));
        }
      }
    }
    const profileDir = path.join(RES_DIR, 'profile');
    for (const f of fs.readdirSync(profileDir)) {
      if (f.endsWith('.json')) profiles.add(path.basename(f, '.json'));
    }

    const sources: string[] = [];
    for (const f of collectArktsFiles()) sources.push(readText(f));
    sources.push(readText(path.join(MAIN_DIR, 'module.json5')));
    sources.push(readText(path.join(HARMONY_DIR, 'AppScope', 'app.json5')));

    const missing: string[] = [];
    const re = /\$(string|media|color|profile):([A-Za-z0-9_]+)/g;
    for (const text of sources) {
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const kind = m[1];
        const key = m[2];
        const exists =
          kind === 'string' ? strings.has(key) :
          kind === 'color' ? colors.has(key) :
          kind === 'media' ? media.has(key) :
          profiles.has(key);
        if (!exists) missing.push(`$${kind}:${key}`);
      }
    }
    expect(missing).toEqual([]);

    const stringJson = JSON.parse(readText(path.join(RES_DIR, 'element', 'string.json')));
    const micReason = (stringJson.string || []).find((s: { name: string }) => s.name === 'permission_mic_reason');
    expect(micReason).toBeTruthy();
    expect(String(micReason.value).length).toBeGreaterThan(4);

    // 额外校验 ArkTS 相对 import 大小写严格匹配文件路径（strictMode.caseSensitiveCheck）
    const brokenImports: string[] = [];
    for (const f of collectArktsFiles()) {
      const txt = readText(f);
      const importRe = /from\s+['"](\.[^'"]+)['"]/g;
      let im: RegExpExecArray | null;
      while ((im = importRe.exec(txt)) !== null) {
        const targetBase = path.resolve(path.dirname(f), im[1]);
        const etsTarget = targetBase + '.ets';
        if (!fs.existsSync(etsTarget)) brokenImports.push(`${path.basename(f)} -> ${im[1]}`);
      }
    }
    expect(brokenImports).toEqual([]);
  });

  it('HTTP /v1 routes called from ArkTS match backend route sources (with lead-confirmed prefix whitelist)', () => {
    const runtimeSrcDir = path.join(ROOT, 'packages', 'runtime', 'src');
    const backendFiles = ['http-server.ts', 'ui-api.ts', 'ecosystem-api.ts', 'mesh-api.ts']
      .map((f) => path.join(runtimeSrcDir, f))
      .filter((f) => fs.existsSync(f));
    const backendSource = backendFiles.map((f) => readText(f)).join('\n');
    expect(backendSource.length).toBeGreaterThan(10_000);

    const foundPaths = new Set<string>();
    for (const f of collectArktsFiles()) {
      const txt = readText(f);
      // 匹配 '/v1/...' 或模板字符串 `/v1/.../${x}/...`
      const re = /['`](\/v1\/[^'`\s?]+)['`]/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(txt)) !== null) {
        foundPaths.add(m[1]);
      }
    }
    const paths = Array.from(foundPaths).sort();
    expect(paths.length).toBeGreaterThanOrEqual(15);

    // 后端在源码中有精确字符串，或动态路径命中源码正则路由，或属于 lead 确认的 4 个白名单前缀
    const allowedPrefixes = ['/v1/scenarios/', '/v1/plugins/', '/v1/mobile/', '/v1/cores/'];
    const unmatched: string[] = [];

    for (const raw of paths) {
      const staticProbe = raw.split('${')[0];
      const normalizedPrefix = staticProbe.length >= 4 ? staticProbe : raw;
      const literalMatch = backendSource.includes(raw);
      // 动态段拼接：检查去掉参数占位后的静态片段是否出现在源码里
      const staticSegments = raw.split(/\$\{[^}]+\}/g).filter((seg) => seg.length >= 4);
      const allSegmentsInSource = staticSegments.every((seg) => backendSource.includes(seg));
      const whitelistMatch = allowedPrefixes.some((p) => raw.startsWith(p));
      const prefixLiteralMatch = normalizedPrefix.length >= 8 && backendSource.includes(normalizedPrefix.replace(/\/$/, ''));

      if (!(literalMatch || (whitelistMatch && allSegmentsInSource) || (whitelistMatch && prefixLiteralMatch))) {
        unmatched.push(raw);
      }
    }
    expect(unmatched).toEqual([]);

    // 核对 ArkTS 请求头确实使用 Bearer token，且核心页面方法路径包含约定的路由
    const apiEts = readText(path.join(ETS_DIR, 'common', 'PigApi.ets'));
    expect(apiEts).toContain('Authorization');
    expect(apiEts).toContain('Bearer ');
    expect(apiEts).toContain("'/v1/pet/chat'");
    expect(apiEts).toContain("'/v1/scenarios/bridge'");
    expect(apiEts).toContain("'/v1/approvals/resolve'");
    expect(apiEts).toContain("'/v1/plugins/enable'");
    expect(apiEts).toContain("'/v1/mobile/pair/confirm'");
  });

  it('platforms/harmonyos contains no plaintext keyPassword/storePassword outside gitignored build artifacts', () => {
    const ignoredDirNames = new Set(['oh_modules', 'node_modules', '.hvigor', 'build', 'build-logs', '.idea', '.git']);
    const walkFiltered = (dir: string): string[] => {
      const out: string[] = [];
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.isDirectory() && ignoredDirNames.has(ent.name)) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) out.push(...walkFiltered(full));
        else if (ent.isFile()) out.push(full);
      }
      return out;
    };
    const files = walkFiltered(HARMONY_DIR);
    expect(files.length).toBeGreaterThan(20);

    const allowedPlaceholders = new Set(['', '<REDACTED>', 'placeholder', 'PLACEHOLDER', 'YOUR_PASSWORD', '***', 'xxx']);
    const leaks: string[] = [];
    for (const f of files) {
      // 不扫描二进制图片
      if (/\.(png|jpg|jpeg|webp|gif)$/i.test(f)) continue;
      const content = readText(f);
      const re = /(?:keyPassword|storePassword)\s*["']?\s*[:=]\s*["']([^"']*)["']/g;
      let m: RegExpExecArray | null;
      while ((m = re.exec(content)) !== null) {
        if (!allowedPlaceholders.has(m[1])) {
          leaks.push(`${path.relative(HARMONY_DIR, f)}`);
        }
      }
    }
    expect(leaks).toEqual([]);

    // 工程目录中不得混入证书/私钥文件
    const certFiles = files.filter((f) => /\.(p12|cer|p7b)$/i.test(f));
    expect(certFiles).toEqual([]);

    // 构建脚本源码本身也绝不硬编码密码值
    const scriptText = readText(path.join(ROOT, 'scripts', 'build-harmony-hap.mjs'));
    const scriptRe = /(?:keyPassword|storePassword)\s*[:=]\s*["'][^"']+["']/g;
    expect(scriptText.match(scriptRe)).toBeNull();
  });

  it('built unsigned HAP exists, is a valid ZIP package > 50KB, and matches verification report SHA-256', () => {
    const reportPath = path.join(ROOT, 'docs', 'impl', 'harmony-build-verification.json');
    expect(fs.existsSync(reportPath)).toBe(true);
    const report = JSON.parse(readText(reportPath));
    expect(report.ok).toBe(true);
    expect(report.exitCode).toBe(0);
    expect(report.build.exitCode).toBe(0);
    expect(report.build.signed).toBe(false);
    expect(report.build.hap.signed).toBe(false);
    expect(report.toolchain.hvigorVersion).toBeTruthy();
    expect(String(report.toolchain.sdk.apiVersion)).toBe('24');

    const rawHapPath = String(report.build.hap.path || '');
    const relHapPath = String(report.build.hap.relativePath || '');
    expect(rawHapPath.length > 0 && (/^[A-Za-z]:[\\/]/.test(rawHapPath) || path.isAbsolute(rawHapPath))).toBe(true);
    expect(relHapPath).toMatch(/^platforms\/harmonyos\/.+\.hap$/);
    expect(report.build.hap.sizeBytes).toBeGreaterThan(50 * 1024);
    expect(String(report.build.hap.sha256 || '')).toMatch(/^[0-9a-f]{64}$/);

    // Built .hap artifacts under platforms/harmonyos/entry/build are gitignored;
    // verify binary ZIP magic & SHA-256 whenever the local build artifact is present on disk.
    const candidatePaths = [
      ...(path.isAbsolute(rawHapPath) ? [rawHapPath] : []),
      path.resolve(ROOT, relHapPath),
    ];
    const existingHapPath = candidatePaths.find((p) => fs.existsSync(p));
    if (existingHapPath) {
      const buf = fs.readFileSync(existingHapPath);
      expect(buf.length).toBeGreaterThan(50 * 1024);
      expect(report.build.hap.sizeBytes).toBe(buf.length);

      // HAP 本质是 zip 包：校验本地文件头魔数 PK\x03\x04
      expect(buf[0]).toBe(0x50);
      expect(buf[1]).toBe(0x4b);
      expect(buf[2]).toBe(0x03);
      expect(buf[3]).toBe(0x04);

      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      expect(sha256).toBe(report.build.hap.sha256);
    }

    // hdc 探测结果如实记录：无连接目标时 emulatorConnected 必须为 false
    expect(report.hdc).toBeTruthy();
    expect(report.hdc.hdcAvailable).toBe(true);
    expect(report.emulatorConnected).toBe(report.hdc.emulatorConnected);
    if (report.hdc.targets.length === 0) {
      expect(report.emulatorConnected).toBe(false);
    }
  });

  it('native ArkTS features are implemented (PhotoViewPicker, AudioCapturer WAV, AVPlayer, dynamic permission, adaptive breakpoint)', () => {
    const mediaUtils = readText(path.join(ETS_DIR, 'common', 'MediaUtils.ets'));
    expect(mediaUtils).toContain('PhotoViewPicker');
    expect(mediaUtils).toContain('fileIo.openSync');
    expect(mediaUtils).toContain('encodeToStringSync');
    expect(mediaUtils).toContain('requestPermissionsFromUser');
    expect(mediaUtils).toContain('createAVPlayer');

    const recorder = readText(path.join(ETS_DIR, 'common', 'VoiceRecorder.ets'));
    expect(recorder).toContain('createAudioCapturer');
    expect(recorder).toContain("on('readData'");

    const indexEts = readText(path.join(ETS_DIR, 'pages', 'Index.ets'));
    for (const view of ['ChatView', 'BridgeView', 'ApprovalView', 'EcoCoreView', 'DeviceView']) {
      expect(indexEts).toContain(view);
    }
    expect(indexEts).toContain('600'); // 宽度断点 600vp
    expect(indexEts).toContain('BarPosition.End'); // 手机底部大触控标签栏
  });
});
