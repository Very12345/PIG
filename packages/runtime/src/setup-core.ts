/**
 * SetupCore — v1.3 §4.1 Setup Core（安装初始化、密钥引导、环境自检、自启动预览/安装）。
 * 非视觉模块，归属 Runtime 装配。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';

export interface EnvCheckItem { name: string; ok: boolean; detail: string }
export interface EnvCheckReport {
  ok: boolean;
  nodeVersion: string;
  platform: string;
  arch: string;
  checks: EnvCheckItem[];
  libc?: string;
  vaultProtection?: Record<string, unknown> | null;
  cedarWasm?: boolean;
  platformProfile?: Record<string, unknown>;
}

export interface VaultIdentity {
  publicKeyPem: string;
  privateKeyPem: string;
  credentialRef: string;
  source: 'vault' | 'identity_file' | 'generated';
}

/** Optional environment checks report real presence but do not fail core environment readiness. */
const OPTIONAL_ENV_CHECKS = new Set(['crypto_argon2_or_fallback', 'termux', 'termuxApi', 'adb']);

export function stripPlaintextSecrets(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(v => stripPlaintextSecrets(v));
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      const kn = k.replace(/[-_\s]/g, '').toLowerCase();
      if (['apikey', 'secret', 'password', 'token', 'privatekeypem', 'privatekey', 'authorization', 'accesstoken'].includes(kn) || kn.includes('password')) continue;
      Object.defineProperty(out, k, { value: stripPlaintextSecrets(v), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

function readPemPairFromSecret(raw: unknown): { privateKeyPem: string; publicKeyPem: string } | null {
  try {
    let privCandidate: unknown;
    if (Buffer.isBuffer(raw)) privCandidate = raw.toString('utf8');
    else if (typeof raw === 'string') privCandidate = raw;
    else if (raw && typeof raw === 'object') {
      const r = raw as Record<string, unknown>;
      if (r.type === 'Buffer' && Array.isArray(r.data)) {
        privCandidate = Buffer.from(r.data as number[]).toString('utf8');
      } else if (typeof r.privateKeyPem === 'string') privCandidate = r.privateKeyPem;
      else if (typeof r.privateKey === 'string') privCandidate = r.privateKey;
      if (privCandidate && typeof privCandidate !== 'string' && privCandidate !== undefined) {
        const b = Buffer.isBuffer(privCandidate) ? privCandidate : Buffer.from(String(privCandidate), 'utf8');
        privCandidate = b.toString('utf8');
      }
    }
    if (typeof privCandidate !== 'string' || !privCandidate.includes('PRIVATE KEY')) return null;
    const keyObj = crypto.createPrivateKey(privCandidate);
    const privateKeyPem = keyObj.export({ type: 'pkcs8', format: 'pem' }).toString();
    const publicKeyPem = crypto.createPublicKey(keyObj).export({ type: 'spki', format: 'pem' }).toString();
    return { privateKeyPem, publicKeyPem };
  } catch {
    return null;
  }
}

/**
 * Load or create a shared Ed25519 node identity in Vault (credentialRef from config or 'node-identity').
 * Vault values are stored as JSON-safe { privateKeyPem, publicKeyPem, kind } strings so putSecret/getSecret round-trips losslessly.
 * Also aligns <dataDir>/node-identity.json (used by NodeRuntime) with the Vault identity.
 */
export function loadOrCreateVaultIdentity(vault: any, dataDir?: string): VaultIdentity {
  let credentialRef = 'node-identity';
  const dir = dataDir ? path.resolve(dataDir) : undefined;
  if (dir) {
    try {
      const cfgPath = path.join(dir, 'pig.config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
        if (typeof cfg.nodeIdentityCredentialRef === 'string' && cfg.nodeIdentityCredentialRef.trim()) {
          credentialRef = cfg.nodeIdentityCredentialRef.trim();
        }
      }
    } catch {
      // fall back to default ref
    }
  }

  if (vault && typeof vault.getSecret === 'function') {
    try {
      const raw = vault.getSecret(credentialRef);
      const pair = readPemPairFromSecret(raw);
      if (pair) {
        if (dir) writeIdentityFileBestEffort(dir, pair);
        return { ...pair, credentialRef, source: 'vault' };
      }
    } catch {
      // missing or unreadable entry — try identity file / generate below
    }
  }

  if (dir) {
    try {
      const file = path.join(dir, 'node-identity.json');
      if (fs.existsSync(file)) {
        const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
        const pair = readPemPairFromSecret(saved);
        if (pair) {
          if (vault && typeof vault.putSecret === 'function') {
            vault.putSecret(
              { ...pair, kind: 'ed25519-node-identity' },
              { credentialRef, label: 'PIG Node Ed25519 Identity' },
            );
          }
          return { ...pair, credentialRef, source: 'identity_file' };
        }
      }
    } catch {
      // generate fresh below
    }
  }

  const kp = crypto.generateKeyPairSync('ed25519');
  const privateKeyPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const publicKeyPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const pair = { privateKeyPem, publicKeyPem };
  if (vault && typeof vault.putSecret === 'function') {
    vault.putSecret(
      { ...pair, kind: 'ed25519-node-identity' },
      { credentialRef, label: 'PIG Node Ed25519 Identity' },
    );
  }
  if (dir) writeIdentityFileBestEffort(dir, pair);
  return { ...pair, credentialRef, source: 'generated' };
}

function writeIdentityFileBestEffort(dir: string, pair: { privateKeyPem: string; publicKeyPem: string }): void {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'node-identity.json');
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const normalized = JSON.stringify({ publicKeyPem: pair.publicKeyPem, privateKeyPem: pair.privateKeyPem }, null, 2);
    if (existing.trim() !== normalized) {
      fs.writeFileSync(file, normalized, { mode: 0o600 });
    }
  } catch {
    // best effort mirror for NodeRuntime file reader
  }
}

export class SetupCore {
  readonly deliveryClass = 'official_core' as const;
  private nodeId?: string;
  private vault?: any;

  constructor(opts: { nodeId?: string; vault?: any } = {}) {
    this.nodeId = opts.nodeId;
    this.vault = opts.vault;
  }

  ensureNodeIdentity(vault?: any, dataDir?: string): VaultIdentity {
    return loadOrCreateVaultIdentity(vault ?? this.vault, dataDir);
  }

  async runInit(opts: { dataDir: string; applyAutostart?: boolean }): Promise<Record<string, unknown>> {
    const dir = path.resolve(opts.dataDir);
    for (const sub of ['', 'models', 'units', 'blobs', 'vault', 'backups', 'manifest']) {
      fs.mkdirSync(path.join(dir, sub), { recursive: true });
    }
    let identityRef = 'node-identity';
    if (this.vault) {
      const identity = loadOrCreateVaultIdentity(this.vault, dir);
      identityRef = identity.credentialRef;
    } else {
      // 无 Vault 时不把私钥写进配置文件，仅生成引用占位
      identityRef = 'node-identity';
    }

    const cfgPath = path.join(dir, 'pig.config.json');
    let cfg: Record<string, unknown> = {};
    if (fs.existsSync(cfgPath)) {
      try { cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')); } catch { cfg = {}; }
    }
    if (typeof cfg.nodeIdentityCredentialRef === 'string' && cfg.nodeIdentityCredentialRef.trim()) {
      identityRef = cfg.nodeIdentityCredentialRef.trim();
    }
    const lifeCfg = ((cfg.life as Record<string, unknown>) || {});
    const deployCfg = ((cfg.deployment as Record<string, unknown>) || {});
    const quietHours = (cfg.quietHours as { start: string; end: string }) || (lifeCfg.quietHours as { start: string; end: string }) || { start: '23:00', end: '08:00' };
    const energyMode = String(cfg.energyMode || deployCfg.energyMode || 'Balanced');
    const merged = {
      nodeId: (cfg.nodeId as string) || this.nodeId || `node_${crypto.randomBytes(6).toString('hex')}`,
      version: 1,
      listen: { host: '127.0.0.1', port: 17890, ...((cfg.listen as object) || {}) },
      nodeIdentityCredentialRef: identityRef,
      quietHours,
      energyMode,
      deployment: { reservePercent: 0.2, ...deployCfg, energyMode },
      life: { maxProactivePerHour: 4, ...lifeCfg, quietHours },
      providers: Array.isArray(cfg.providers) ? cfg.providers : [],
      peers: Array.isArray(cfg.peers) ? cfg.peers : [],
    };
    // 防御：递归剔除明文秘密字段 + .tmp 原子写 + 0o600 权限
    const clean = stripPlaintextSecrets(merged) as Record<string, unknown>;
    const tmpCfg = cfgPath + '.tmp';
    fs.writeFileSync(tmpCfg, JSON.stringify(clean, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
    try { fs.chmodSync(tmpCfg, 0o600); } catch { /* best effort */ }
    fs.renameSync(tmpCfg, cfgPath);

    let autostart: Record<string, unknown> | undefined;
    if (opts.applyAutostart) {
      autostart = this.installAutostart({ dataDir: dir, apply: true });
    }
    return { ok: true, dataDir: dir, configPath: cfgPath, nodeId: merged.nodeId, identityCredentialRef: identityRef, autostart };
  }

  private resolveAutostartCliPath(explicit?: string): string {
    if (explicit && explicit.trim()) return path.resolve(explicit);
    const isCliScript = (p: unknown): p is string => {
      if (typeof p !== 'string' || !p.trim()) return false;
      const base = path.basename(p).toLowerCase();
      if (base.startsWith('vitest') || p.includes(`${path.sep}vitest${path.sep}`)) return false;
      if (!/^[\w-]*cli\.(?:mjs|cjs|js)$/.test(base)) return false;
      try { return fs.existsSync(p) && fs.statSync(p).isFile(); } catch { return false; }
    };
    if (isCliScript(process.argv[1])) return path.resolve(process.argv[1]);
    const candidates = [
      path.resolve(process.cwd(), 'apps/cli/dist/cli.mjs'),
      path.resolve(process.cwd(), 'apps/cli/dist/cli.js'),
    ];
    for (const c of candidates) {
      try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
    }
    return candidates[0];
  }

  private resolveAutostartPort(dataDir: string, explicit?: number): number {
    if (typeof explicit === 'number' && Number.isInteger(explicit) && explicit > 0 && explicit <= 65535) return explicit;
    try {
      const cfgPath = path.join(path.resolve(dataDir), 'pig.config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
        const p = Number(cfg?.listen?.port);
        if (Number.isInteger(p) && p > 0 && p <= 65535) return p;
      }
    } catch { /* fallback default fixed port */ }
    return 17890;
  }

  installAutostart(opts: { dataDir: string; nodeExe?: string; cliPath?: string; apply?: boolean; port?: number }): Record<string, unknown> {
    const nodeExe = opts.nodeExe || process.execPath;
    const cliPath = this.resolveAutostartCliPath(opts.cliPath);
    const port = this.resolveAutostartPort(opts.dataDir, opts.port);
    const startCmd = `"${nodeExe}" "${cliPath}" start --dir "${path.resolve(opts.dataDir)}" --port ${port}`;
    if (process.platform === 'win32') {
      const regArgs = ['add', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run', '/v', 'PIGGrid', '/t', 'REG_SZ', '/d', startCmd, '/f'];
      if (opts.apply) {
        const r = spawnSync('reg', regArgs, { encoding: 'utf8', shell: false, timeout: 15000 });
        return {
          applied: !r.error && r.status === 0,
          platform: 'win32',
          method: 'HKCU_Run',
          detail: (r.stderr || r.stdout || r.error?.message || '').trim(),
          ...(r.status !== 0 || r.error ? { stderr: (r.stderr || r.error?.message || '').toString() } : {}),
        };
      }
      return { applied: false, dryRun: true, platform: 'win32', method: 'HKCU_Run', command: `reg ${regArgs.join(' ')}` };
    }
    if (process.platform === 'linux') {
      const unit = `[Unit]\nDescription=PIG Personal Intelligence Grid Node\n\n[Service]\nExecStart=${startCmd}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`;
      const unitDir = path.join(os.homedir(), '.config', 'systemd', 'user');
      const unitPath = path.join(unitDir, 'pig-grid.service');
      if (opts.apply) {
        fs.mkdirSync(unitDir, { recursive: true });
        fs.writeFileSync(unitPath, unit, 'utf8');
        const reload = spawnSync('systemctl', ['--user', 'daemon-reload'], { encoding: 'utf8', timeout: 15000 });
        if (reload.error || reload.status !== 0) {
          const stderr = (reload.stderr || reload.error?.message || '').toString();
          return {
            applied: false, platform: 'linux', method: 'systemd_user', unitPath,
            step: 'daemon-reload', exitCode: reload.status, stderr, detail: stderr,
          };
        }
        const enable = spawnSync('systemctl', ['--user', 'enable', 'pig-grid.service'], { encoding: 'utf8', timeout: 15000 });
        const stderr = (enable.stderr || enable.error?.message || '').toString();
        const ok = !enable.error && enable.status === 0;
        return {
          applied: ok, platform: 'linux', method: 'systemd_user', unitPath,
          step: ok ? 'enabled' : 'enable', exitCode: enable.status,
          stdout: (enable.stdout || '').toString(), stderr, detail: stderr || (enable.stdout || '').toString(),
        };
      }
      return { applied: false, dryRun: true, platform: 'linux', method: 'systemd_user', unitPath, content: unit };
    }
    if (process.platform === 'darwin') {
      const label = 'com.pig.grid';
      const plistDir = path.join(os.homedir(), 'Library', 'LaunchAgents');
      const plistPath = path.join(plistDir, `${label}.plist`);
      const escapeXml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      const args = [nodeExe, cliPath, 'start', '--dir', path.resolve(opts.dataDir), '--port', String(port)];
      const plist = `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0">\n<dict>\n  <key>Label</key>\n  <string>${label}</string>\n  <key>ProgramArguments</key>\n  <array>\n${args.map(a => `    <string>${escapeXml(a)}</string>`).join('\n')}\n  </array>\n  <key>RunAtLoad</key>\n  <true/>\n  <key>KeepAlive</key>\n  <true/>\n</dict>\n</plist>\n`;
      if (opts.apply) {
        fs.mkdirSync(plistDir, { recursive: true });
        fs.writeFileSync(plistPath, plist, 'utf8');
        const load = spawnSync('launchctl', ['load', '-w', plistPath], { encoding: 'utf8', timeout: 15000 });
        const ok = !load.error && load.status === 0;
        const stderr = (load.stderr || load.error?.message || '').toString();
        return {
          applied: ok, platform: 'darwin', method: 'launchd_LaunchAgents', plistPath, label,
          exitCode: load.status, stderr, detail: stderr || (load.stdout || '').toString(),
        };
      }
      return { applied: false, dryRun: true, platform: 'darwin', method: 'launchd_LaunchAgents', plistPath, content: plist };
    }
    return { applied: false, dryRun: true, platform: process.platform, note: 'autostart not auto-applied on this platform' };
  }

  checkEnvironment(): EnvCheckReport {
    const checks: EnvCheckItem[] = [];
    const major = Number(process.versions.node.split('.')[0]);
    checks.push({ name: 'node_version>=24', ok: major >= 24, detail: process.version });

    try {
      const db = new DatabaseSync(':memory:');
      db.exec('CREATE VIRTUAL TABLE t_fts USING fts5(content)');
      db.prepare('INSERT INTO t_fts(content) VALUES (?)').run('hello');
      const row = db.prepare('SELECT count(*) AS c FROM t_fts WHERE t_fts MATCH ?').get('hello') as { c: number };
      db.close();
      checks.push({ name: 'node_sqlite_fts5', ok: Number(row.c) === 1, detail: 'DatabaseSync FTS5 query ok' });
    } catch (e) {
      checks.push({ name: 'node_sqlite_fts5', ok: false, detail: String((e as Error)?.message || e) });
    }

    checks.push({
      name: 'crypto_argon2_or_fallback',
      ok: typeof (crypto as any).argon2Sync === 'function',
      detail: typeof (crypto as any).argon2Sync === 'function' ? 'built-in argon2Sync available' : 'will use hash-wasm fallback',
    });

    // Mobile / Termux / ADB environment probes (informational; absence does not fail core report.ok).
    const termuxVersion = process.env.TERMUX_VERSION || '';
    const prefix = process.env.PREFIX || '';
    const isTermux = Boolean(termuxVersion || prefix.includes('com.termux'));
    checks.push({
      name: 'termux',
      ok: isTermux,
      detail: isTermux
        ? `Termux runtime detected (TERMUX_VERSION=${termuxVersion || 'n/a'}, PREFIX=${prefix || 'n/a'})`
        : `Not running inside Termux (process.platform=${process.platform}, PREFIX=${prefix || 'unset'})`,
    });

    let termuxApiOk = false;
    let termuxApiDetail = '';
    try {
      const r = spawnSync('sh', ['-c', 'command -v termux-battery-status'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      const found = String(r.stdout || '').trim();
      termuxApiOk = !r.error && r.status === 0 && Boolean(found);
      termuxApiDetail = termuxApiOk
        ? `termux-battery-status found at ${found} (requires Termux:API companion app with matching signature)`
        : `termux-battery-status not found (${(r.stderr || r.error?.message || 'command -v exit ' + String(r.status)).toString().trim()})`;
    } catch (e) {
      termuxApiDetail = `termux-battery-status probe failed: ${(e as Error)?.message || String(e)}`;
    }
    checks.push({ name: 'termuxApi', ok: termuxApiOk, detail: termuxApiDetail });

    let adbOk = false;
    let adbDetail = '';
    try {
      const r = spawnSync('adb', ['version'], { encoding: 'utf8', timeout: 5000, windowsHide: true });
      adbOk = !r.error && r.status === 0;
      adbDetail = adbOk
        ? String(r.stdout || '').trim().split('\n')[0]
        : (r.error?.message || r.stderr || `adb version exited with ${String(r.status)}`).toString().trim();
    } catch (e) {
      adbDetail = `adb probe failed: ${(e as Error)?.message || String(e)}`;
    }
    checks.push({ name: 'adb', ok: adbOk, detail: adbDetail || 'adb not available' });

    // Cedar WASM 可用性真实探测（PolicyEngine 直接依赖 @cedar-policy/cedar-wasm/nodejs isAuthorized）。
    let cedarWasmOk = false;
    let cedarWasmDetail = '';
    try {
      const req = createRequire(import.meta.url);
      const cedar = req('@cedar-policy/cedar-wasm/nodejs') as { isAuthorized?: (input: unknown) => { type?: string; response?: { decision?: string } } };
      if (typeof cedar?.isAuthorized !== 'function') {
        cedarWasmDetail = 'cedar-wasm module loaded but isAuthorized missing';
      } else {
        const probe = cedar.isAuthorized({
          principal: { type: 'User', id: 'env-probe' },
          action: { type: 'Action', id: 'read' },
          resource: { type: 'PigResource', id: 'env-probe' },
          context: {},
          policies: { staticPolicies: { probe_permit: 'permit(principal, action, resource);' } },
          entities: [],
        });
        cedarWasmOk = probe?.type === 'success' && probe.response?.decision === 'allow';
        cedarWasmDetail = cedarWasmOk
          ? `cedar-wasm isAuthorized ok (decision=${probe.response?.decision})`
          : `cedar-wasm probe unexpected result: ${JSON.stringify(probe).slice(0, 200)}`;
      }
    } catch (e) {
      cedarWasmDetail = `cedar-wasm load/probe failed: ${(e as Error)?.message || String(e)}`;
    }
    checks.push({ name: 'cedar_wasm', ok: cedarWasmOk, detail: cedarWasmDetail });

    // libc 探测：不调用 process.report.getReport()（在 Windows 打开子进程句柄较多时遍历 libuv handles 会同步阻塞数十秒）；
    // Linux 直接探测 musl loader / glibc 库文件或 ldd --version（1.5s 超时上限），其余平台按运行时如实标注。
    let libc = '';
    if (process.platform === 'linux') {
      try {
        const libEntries = fs.readdirSync('/lib');
        const muslFiles = libEntries.filter((f) => f.startsWith('ld-musl-'));
        if (muslFiles.length > 0) libc = 'musl';
      } catch { /* ignore */ }
      if (!libc) {
        try {
          const glibcPaths = ['/lib/x86_64-linux-gnu/libc.so.6', '/lib/aarch64-linux-gnu/libc.so.6', '/lib64/libc.so.6', '/usr/lib/libc.so.6'];
          if (glibcPaths.some((p) => fs.existsSync(p))) libc = 'glibc';
        } catch { /* ignore */ }
      }
      if (!libc) {
        try {
          const r = spawnSync('ldd', ['--version'], { encoding: 'utf8', timeout: 1500, windowsHide: true });
          const first = String(r.stdout || r.stderr || '').split('\n')[0].trim();
          libc = first ? first.slice(0, 80) : 'linux-unknown-libc';
        } catch { libc = 'linux-unknown-libc'; }
      }
    } else {
      libc = process.platform === 'win32' ? 'win32-ucrt/msvc' : process.platform === 'darwin' ? 'darwin-libsystem' : process.platform;
    }
    checks.push({ name: 'libc', ok: true, detail: libc });

    let vaultProtectionInfo: Record<string, unknown> | null = null;
    try {
      const v = this.vault as { vaultProtection?: () => Record<string, unknown>; getProtectionMeta?: () => Record<string, unknown> } | undefined;
      if (v && typeof v.vaultProtection === 'function') vaultProtectionInfo = v.vaultProtection();
      else if (v && typeof v.getProtectionMeta === 'function') vaultProtectionInfo = v.getProtectionMeta();
    } catch { vaultProtectionInfo = null; }

    const platformProfile = {
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      libc,
      vaultProtection: vaultProtectionInfo,
      cedarWasm: cedarWasmOk,
      termuxSignatureMatch: isTermux ? 'unverified_requires_apk_cert_check' : null,
      testedAccelerators: [],
    };

    return {
      ok: checks.every(c => c.ok || OPTIONAL_ENV_CHECKS.has(c.name)),
      nodeVersion: process.version,
      platform: process.platform,
      arch: process.arch,
      checks,
      libc,
      vaultProtection: vaultProtectionInfo,
      cedarWasm: cedarWasmOk,
      platformProfile,
    };
  }

  /**
   * Real, executable guidance for Termux:API signature consistency and ADB keep-alive setup.
   * This function NEVER executes adb shell modifications or installs APKs; it returns commands and
   * explicitly marks steps requiring manual user confirmation or a connected device.
   */
  mobileBootstrapGuidance(): Record<string, unknown> {
    return {
      deliveryClass: 'official_core' as const,
      executed: false,
      requiresDeviceConnected: true,
      manualConfirmationRequired: true,
      termuxApi: {
        title: 'Termux 与 Termux:API 签名一致性引导（防止 Android signature mismatch 拒绝安装）',
        rule: 'Termux 主应用与所有 Termux:* 插件（Termux:API、Termux:Boot、Termux:Tasker 等）必须来自同一发布来源并使用同一签名证书：要么全部 F-Droid 版，要么全部 GitHub Releases 版，严禁混装。',
        officialSources: [
          { source: 'GitHub Releases（官方）', urls: ['https://github.com/termux/termux-app/releases', 'https://github.com/termux/termux-api/releases'], note: '两个 APK 都从 termux GitHub Releases 下载同一发布系列（含 app + api 配套包）' },
          { source: 'F-Droid（官方收录源）', urls: ['https://f-droid.org/packages/com.termux/', 'https://f-droid.org/packages/com.termux.api/'], note: '在 F-Droid 客户端内同时安装 Termux 与 Termux:API；不要与 GitHub 版交叉安装' },
        ],
        signatureCheckCommands: [
          '# 在电脑或 Termux 内使用 Android SDK build-tools 的 apksigner 对比证书 SHA-256 指纹是否完全一致：',
          'apksigner verify --print-certs termux-app.apk',
          'apksigner verify --print-certs termux-api.apk',
          '# 若更换来源（如 GitHub 换 F-Droid），先备份 ~/storage 或 termux-backup 数据，卸载旧签名应用后重装同一来源套装（签名不同无法覆盖升级）',
        ],
        termuxInsideCommands: [
          'pkg update -y',
          'pkg install -y termux-api coreutils termux-tools',
          '# 验证 Termux:API 桥（需用户手动授权 Android 电池权限）',
          'termux-battery-status',
        ],
        manualNotes: [
          '首次运行 termux-battery-status 若失败，需在 Android 系统设置中允许 Termux:API 自启动与电池后台权限。',
          'PIG 不会自动安装或替换 APK，所有安装/卸载动作均需用户在手机上手动确认。',
        ],
      },
      adbKeepAlive: {
        title: 'ADB 保活配置序列（需 USB/无线调试已连接且用户确认设备序列号）',
        preflightCommands: ['adb devices -l'],
        commands: [
          { cmd: 'adb shell settings put global stay_on_while_plugged_in 3', purpose: '插电时保持唤醒（AC/USB 充电常亮防休眠）', manualConfirm: true },
          { cmd: 'adb shell dumpsys deviceidle whitelist +com.termux', purpose: '将 com.termux 加入 Doze 电池优化白名单（支持 +包名 语法的 Android 版本）', manualConfirm: true },
          { cmd: 'adb shell cmd appops set com.termux RUN_IN_BACKGROUND allow', purpose: '允许 Termux 后台运行 appops', manualConfirm: true },
          { cmd: 'adb shell cmd appops set com.termux WAKE_LOCK allow', purpose: '允许 Termux 持有 WakeLock', manualConfirm: true },
          { cmd: 'adb shell dumpsys deviceidle whitelist', purpose: '只读核对白名单输出包含 com.termux', manualConfirm: false },
        ],
        onDeviceManualSteps: [
          '在 Termux 内执行 termux-wake-lock 获取唤醒锁（通知栏可见 Termux wake lock held）。',
          '在 Android 设置 → 应用 → Termux / Termux:API → 电池中手动选择「不优化 / 不受限制」（部分 ROM 如 MIUI/ColorOS/HarmonyOS 还需手动允许「自启动」）。',
          '部分厂商定制系统不支持 dumpsys deviceidle whitelist +包名 命令，若返回权限或用法错误需改用系统电池设置界面手动添加，不要当作已成功执行。',
        ],
        postCheckCommands: [
          'adb shell settings get global stay_on_while_plugged_in',
          'adb shell dumpsys deviceidle whitelist | grep com.termux',
          'termux-battery-status   # 在 Termux 会话内运行',
        ],
      },
    };
  }
}
