/**
 * PluginEcosystemManager — 统一官方插件生态热插拔运行时（插件契约 v1，W1-3 安全沙箱版）。
 *
 * - 目录契约：plugins/official/<short-name>/pig-plugin.json（manifestVersion: 1）
 * - 脚本契约：ESM `.mjs` 导出 `export async function run(input, ctx)`（只在独立子进程执行）
 * - 模型契约：ESM `.mjs` 导出 `createModel({ ref, getConfig, services, ... })`，同一插件子进程内按 ref 单例缓存
 * - 安装目录：<dataDir>/plugins/<safePluginId>/<version>/；未批准包只进 `.pending/<version>`，审批后原子切换
 * - 状态文件：<dataDir>/plugin-registry.json；配置：<dataDir>/plugin-configs/<safePluginId>.json
 * - 安全边界（P0-3 ~ P0-7）：子进程隔离 + 白名单 env + RPC ctx 代理 + Secret 命名空间 + 权限/签名审批 + 能力属主保护
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PigException } from '@pig/contract';
import { PluginSandboxHost } from './plugin-sandbox-host.js';
import { resolvePluginResourceLimits } from './process-resource-limits.js';
import { resolvePluginPlatformRequirements } from './platform-profile.js';
import type { PluginHostServiceSurface } from './plugin-sandbox-host.js';

export interface PluginManifestModel {
  ref: string;
  role?: string;
  entry: string;
  sharedBy?: string[];
  description?: string;
  [key: string]: any;
}

export interface PluginManifestCapability {
  capabilityId: string;
  script: string;
  riskClass?: string;
  description?: string;
  modelRef?: string;
  timeoutMs?: number;
  defaultConfig?: Record<string, any>;
  [key: string]: any;
}

export interface PluginConfigField {
  key: string;
  label?: string;
  type: string;
  default?: any;
  [key: string]: any;
}

export interface PigPluginManifest {
  manifestVersion: number;
  pluginId: string;
  name: string;
  version: string;
  kind?: string;
  deliveryClass?: string;
  description?: string;
  defaultEnabled?: boolean;
  permissions?: string[];
  models?: PluginManifestModel[];
  configSchema?: PluginConfigField[];
  capabilities: PluginManifestCapability[];
  entry?: string;
  allowedHosts?: string[];
  networkHosts?: string[];
  [key: string]: any;
}

export interface CapabilityConflictInfo {
  capabilityId: string;
  existingPluginId?: string | null;
  deliveryClass?: string;
  reason: string;
}

export interface PluginRegistryEntry {
  pluginId: string;
  version: string;
  activeVersion: string;
  versions: string[];
  previousVersions: string[];
  enabled: boolean;
  pendingVersion?: string;
  pendingPermissionDiff?: string[];
  pendingRequestedAt?: string;
  capabilityConflicts?: CapabilityConflictInfo[];
  installedAt: string;
  updatedAt: string;
  permissionSnapshot: {
    permissions: string[];
    capabilityRisks: Record<string, string>;
  };
}

interface RegistryFileShape {
  version: number;
  plugins: Record<string, PluginRegistryEntry>;
}

interface ActivePluginState {
  version: string;
  dir: string;
  manifest: PigPluginManifest;
  capabilityIds: string[];
  handlers: Map<string, (input: any, invokeCtx?: any) => Promise<any>>;
  activationToken: string;
  stopped: boolean;
  host: PluginSandboxHost;
  bridgeToken?: string;
}

export interface PluginVerifyPackageInput {
  dir: string;
  manifest: PigPluginManifest;
  isBundled: boolean;
  sourceType: 'bundled' | 'external';
}

export type PluginVerifyPackageResult = boolean | { ok: boolean; error?: string };

export interface PluginEcosystemManagerOptions {
  dataDir: string;
  nodeId?: string;
  vault: any;
  capabilities: any;
  gateway?: any;
  runtimeServices?: Record<string, any>;
  bundledDir?: string;
  /** 外部包安装验签钩子（默认：内置官方包放行；外部显式携带 signature.json / manifest.signature 时做 Ed25519 校验）。 */
  verifyPackageFn?: (input: PluginVerifyPackageInput) => PluginVerifyPackageResult | Promise<PluginVerifyPackageResult>;
  /** 测试或受信本机代理显式允许回环 fetch（默认关闭）。 */
  allowLoopbackFetch?: boolean;
  allowPrivateNetworkFetch?: boolean;
  serviceFetchTimeoutMs?: number;
}

const VERSION_RE = /^[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;
const MAX_RETAINED_VERSIONS = 3;

const RISK_ORDER: Record<string, number> = {
  read_only: 0,
  readonly: 0,
  pure_local: 0,
  local_write: 1,
  side_effect: 1,
  external_side_effect: 2,
  external: 2,
  irreversible: 3,
};

/** 子进程可调用的 services 命名空间方法白名单（绝不包含 vault / policy / ACL 管理或删除内部状态方法）。 */
const SERVICE_NAMESPACE_METHODS: Record<string, string[]> = {
  provider: ['complete'],
  memory: ['query'],
  dataCore: [
    'createObject', 'newVersion', 'search', 'getMeta', 'getObjectMeta',
    'readObject', 'resolveRef', 'listVersions', 'getVersion',
  ],
  chat: ['chat'],
  routine: ['listRules', 'getRules', 'addRoutine'],
  gateway: ['invoke'],
  workflow: ['createTask', 'executeTask', 'getTask'],
};
const TOP_LEVEL_SERVICE_FUNCTIONS = ['fetch', 'transcribeWav', 'asrTranscribe', 'ttsSynthesize', 'chatComplete'];

function riskRank(riskClass: unknown): number {
  return RISK_ORDER[String(riskClass || 'read_only').toLowerCase()] ?? 1;
}

function normalizeRiskClass(riskClass: unknown): string {
  const r = String(riskClass || 'read_only').toLowerCase();
  if (r === 'read_only' || r === 'readonly' || r === 'pure_local') return 'read_only';
  if (r === 'local_write' || r === 'side_effect') return 'local_write';
  if (r === 'external_side_effect' || r === 'external') return 'external_side_effect';
  if (r === 'irreversible') return 'irreversible';
  return 'read_only';
}

function isValidVersion(version: unknown): version is string {
  return typeof version === 'string' && VERSION_RE.test(version) && !version.includes('..');
}

function safePluginDirName(pluginId: string): string {
  const cleaned = String(pluginId || '')
    .replace(/\.\./g, '_')
    .replace(/[^a-zA-Z0-9._-]/g, '_')
    .replace(/^\.+/, '_');
  return cleaned || 'plugin';
}

function isValidPluginId(pluginId: unknown): pluginId is string {
  return (
    typeof pluginId === 'string' &&
    pluginId.length > 0 &&
    pluginId.length <= 160 &&
    !pluginId.includes('..') &&
    !/[\\/]/.test(pluginId) &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/.test(pluginId)
  );
}

function isInsideDir(parentDir: string, candidate: string): boolean {
  const parent = path.resolve(parentDir);
  const target = path.resolve(candidate);
  return target === parent || target.startsWith(parent + path.sep);
}

function realpathOrResolve(p: string): string {
  try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

function atomicWriteJson(filePath: string, data: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, filePath);
}

function readJsonFileSafe(filePath: string): any | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

function compareSemver(a: string, b: string): number {
  const pa = String(a || '').split('-')[0]!.split('.').map((x) => parseInt(x, 10) || 0);
  const pb = String(b || '').split('-')[0]!.split('.').map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return String(a).localeCompare(String(b));
}

function hasPermission(manifest: PigPluginManifest, candidates: string[]): boolean {
  const granted = manifest.permissions || [];
  for (const cand of candidates) {
    if (cand.endsWith('*')) {
      const prefix = cand.slice(0, -1);
      if (granted.some((g) => String(g).startsWith(prefix))) return true;
    } else if (granted.includes(cand)) {
      return true;
    }
  }
  return false;
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '0.0.0.0' || h === '::' || h.startsWith('127.') || h.startsWith('::ffff:127.');
}

function isLinkLocalHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h.startsWith('169.254.') || h.startsWith('fe80:') || h.startsWith('::ffff:169.254.') || h === 'metadata.google.internal';
}

function isPrivateHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (/^10\./.test(h) || /^192\.168\./.test(h) || /^172\.(1[6-9]|2\d|3[01])\./.test(h)) return true;
  if (h.startsWith('fc') || h.startsWith('fd')) return true;
  return false;
}

export function reviveJsonBuffers(v: any): any {
  if (!v || typeof v !== 'object') return v;
  if (v.type === 'Buffer' && Array.isArray(v.data)) return Buffer.from(v.data);
  if (Array.isArray(v)) return v.map(reviveJsonBuffers);
  const out: Record<string, any> = {};
  for (const [k, val] of Object.entries(v)) {
    Object.defineProperty(out, k, { value: reviveJsonBuffers(val), enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function canonicalJson(value: any): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

export class PluginEcosystemManager {
  readonly dataDir: string;
  readonly nodeId: string;
  readonly vault: any;
  readonly capabilities: any;
  readonly gateway?: any;
  readonly bundledDir: string;
  readonly registryPath: string;
  readonly configsDir: string;
  readonly pluginsRoot: string;
  private readonly runtimeServices: Record<string, any>;
  private readonly active = new Map<string, ActivePluginState>();
  private readonly conflictsByPlugin = new Map<string, CapabilityConflictInfo[]>();
  private readonly verifyPackageFn?: PluginEcosystemManagerOptions['verifyPackageFn'];
  private readonly allowLoopbackFetch: boolean;
  private readonly allowPrivateNetworkFetch: boolean;
  private readonly serviceFetchTimeoutMs: number;
  /** logical private ref `plugin:<pluginId>:<key>` -> underlying vault credentialRef (in addition to label lookup). */
  private readonly privateRefMap = new Map<string, string>();
  private disposed = false;
  private syncBridgeServer?: http.Server;
  private syncBridgeUrl?: string;
  private syncBridgeStarting?: Promise<string>;
  private readonly syncBridgeTokens = new Map<string, { manifest: PigPluginManifest; surface: PluginHostServiceSurface }>();

  constructor(opts: PluginEcosystemManagerOptions) {
    if (!opts || !opts.dataDir) throw new Error('PluginEcosystemManager requires opts.dataDir');
    if (!opts.vault) throw new Error('PluginEcosystemManager requires opts.vault');
    if (!opts.capabilities) throw new Error('PluginEcosystemManager requires opts.capabilities');
    this.dataDir = path.resolve(opts.dataDir);
    this.nodeId = opts.nodeId || opts.capabilities.localNodeId || 'local';
    this.vault = opts.vault;
    this.capabilities = opts.capabilities;
    this.gateway = opts.gateway;
    this.runtimeServices = { ...(opts.runtimeServices || {}) };
    // Never expose raw vault/policy in service surface, even though NodeRuntime injects them in runtimeServices.
    delete (this.runtimeServices as any).vault;
    delete (this.runtimeServices as any).policy;
    this.runtimeServices.fetch = globalThis.fetch.bind(globalThis);
    this.bundledDir = opts.bundledDir ? path.resolve(opts.bundledDir) : this.resolveBundledDir();
    this.registryPath = path.join(this.dataDir, 'plugin-registry.json');
    this.configsDir = path.join(this.dataDir, 'plugin-configs');
    this.pluginsRoot = path.join(this.dataDir, 'plugins');
    this.verifyPackageFn = opts.verifyPackageFn;
    this.allowLoopbackFetch = Boolean(opts.allowLoopbackFetch);
    this.allowPrivateNetworkFetch = Boolean(opts.allowPrivateNetworkFetch);
    this.serviceFetchTimeoutMs = opts.serviceFetchTimeoutMs ?? 30_000;
    fs.mkdirSync(this.configsDir, { recursive: true });
    fs.mkdirSync(this.pluginsRoot, { recursive: true });
  }

  private resolveBundledDir(): string {
    const candidates: string[] = [path.resolve(process.cwd(), 'plugins/official')];
    let cur = path.resolve(process.cwd());
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(cur, 'plugins/official'));
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
    try {
      let mdir = path.dirname(fileURLToPath(import.meta.url));
      for (let i = 0; i < 8; i++) {
        candidates.push(path.join(mdir, 'plugins/official'));
        const next = path.dirname(mdir);
        if (next === mdir) break;
        mdir = next;
      }
    } catch { /* ignore */ }
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isDirectory()) return c;
      } catch { /* ignore */ }
    }
    return candidates[0]!;
  }

  private readRegistry(): RegistryFileShape {
    const raw = readJsonFileSafe(this.registryPath);
    if (!raw || typeof raw !== 'object' || typeof raw.plugins !== 'object' || !raw.plugins) {
      return { version: 1, plugins: {} };
    }
    return { version: 1, plugins: raw.plugins };
  }

  private writeRegistry(reg: RegistryFileShape): void {
    atomicWriteJson(this.registryPath, reg);
  }

  private pluginInstallRoot(pluginId: string): string {
    const root = path.resolve(this.pluginsRoot, safePluginDirName(pluginId));
    if (!isInsideDir(this.pluginsRoot, root) || root === path.resolve(this.pluginsRoot)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `invalid plugin install root for ${pluginId}`);
    }
    return root;
  }

  private versionDir(pluginId: string, version: string): string {
    if (!isValidVersion(version)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `invalid manifest.version (must match ${VERSION_RE} and not contain '..'): ${String(version)}`);
    }
    const root = this.pluginInstallRoot(pluginId);
    const dir = path.resolve(root, version);
    if (!isInsideDir(root, dir) || dir === root) {
      throw new PigException('PIG_FORBIDDEN', `versionDir escapes plugin install root: ${version}`);
    }
    return dir;
  }

  private pendingDir(pluginId: string, version: string): string {
    if (!isValidVersion(version)) throw new PigException('PIG_INVALID_ARGUMENT', `invalid pending version: ${String(version)}`);
    const pendRoot = path.join(this.pluginInstallRoot(pluginId), '.pending');
    const dir = path.resolve(pendRoot, version);
    if (!isInsideDir(pendRoot, dir) || dir === pendRoot) {
      throw new PigException('PIG_FORBIDDEN', `pending dir escapes plugin install root: ${version}`);
    }
    return dir;
  }

  private configPath(pluginId: string): string {
    return path.join(this.configsDir, `${safePluginDirName(pluginId)}.json`);
  }

  private readRawConfig(pluginId: string): Record<string, any> {
    const raw = readJsonFileSafe(this.configPath(pluginId));
    return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  }

  private isBundledSourceDir(dir: string): boolean {
    try {
      if (!fs.existsSync(this.bundledDir)) return false;
      const realBundled = fs.realpathSync(this.bundledDir);
      const realDir = fs.realpathSync(dir);
      return realDir !== realBundled && isInsideDir(realBundled, realDir);
    } catch {
      return false;
    }
  }

  private loadManifestFromDir(dir: string): { ok: true; manifest: PigPluginManifest; dir: string } | { ok: false; error: string } {
    try {
      const resolvedDir = path.resolve(dir);
      const manifestPath = path.join(resolvedDir, 'pig-plugin.json');
      if (!fs.existsSync(manifestPath)) return { ok: false, error: `pig-plugin.json not found in ${resolvedDir}` };
      const realRoot = fs.realpathSync(resolvedDir);
      const checkFileInside = (rel: string, label: string): string | null => {
        if (typeof rel !== 'string' || !rel) return `${label} path is required`;
        const abs = path.resolve(resolvedDir, rel);
        if (!isInsideDir(resolvedDir, abs) || abs === resolvedDir) {
          return `${label} path escapes plugin dir: ${rel}`;
        }
        if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) {
          return `${label} missing: ${rel}`;
        }
        let realFile: string;
        try { realFile = fs.realpathSync(abs); } catch { return `${label} realpath failed: ${rel}`; }
        if (!isInsideDir(realRoot, realFile) || realFile === realRoot) {
          return `${label} realpath escapes plugin dir (symlink escape): ${rel}`;
        }
        return null;
      };
      if (fs.existsSync(manifestPath) && fs.realpathSync(manifestPath) !== path.join(realRoot, 'pig-plugin.json') && !isInsideDir(realRoot, fs.realpathSync(manifestPath))) {
        return { ok: false, error: 'pig-plugin.json realpath escapes plugin dir' };
      }
      const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as PigPluginManifest;
      if (manifest.manifestVersion !== 1) return { ok: false, error: `unsupported manifestVersion: ${manifest.manifestVersion}` };
      if (!isValidPluginId(manifest.pluginId)) return { ok: false, error: `invalid pluginId: ${String(manifest.pluginId)}` };
      if (!isValidVersion(manifest.version)) {
        return { ok: false, error: `invalid manifest.version: ${String(manifest.version)} (expected ${VERSION_RE} without '..')` };
      }
      if (!Array.isArray(manifest.capabilities) || manifest.capabilities.length === 0) {
        return { ok: false, error: 'manifest.capabilities must be a non-empty array' };
      }
      const capIds = new Set<string>();
      for (const cap of manifest.capabilities) {
        if (!cap || typeof cap.capabilityId !== 'string' || !cap.capabilityId) {
          return { ok: false, error: 'each capability requires capabilityId' };
        }
        if (capIds.has(cap.capabilityId)) {
          return { ok: false, error: `duplicate capabilityId in manifest: ${cap.capabilityId}` };
        }
        capIds.add(cap.capabilityId);
        if (typeof cap.script !== 'string' || !cap.script) {
          return { ok: false, error: `capability ${cap.capabilityId} requires script` };
        }
        const err = checkFileInside(cap.script, `script ${cap.script}`);
        if (err) return { ok: false, error: err };
      }
      for (const m of manifest.models || []) {
        if (!m || typeof m.ref !== 'string' || typeof m.entry !== 'string') {
          return { ok: false, error: 'invalid models entry in manifest' };
        }
        const err = checkFileInside(m.entry, `model entry ${m.ref}`);
        if (err) return { ok: false, error: err };
      }
      if (manifest.entry !== undefined) {
        const err = checkFileInside(String(manifest.entry), 'manifest entry');
        if (err) return { ok: false, error: err };
      } else if (fs.existsSync(path.join(resolvedDir, 'entry.mjs'))) {
        const err = checkFileInside('entry.mjs', 'entry');
        if (err) return { ok: false, error: err };
      }
      return { ok: true, manifest, dir: resolvedDir };
    } catch (err) {
      return { ok: false, error: String((err as Error)?.message || err) };
    }
  }

  private findBundledDirForPlugin(pluginIdOrShort: string): string | undefined {
    if (!fs.existsSync(this.bundledDir)) return undefined;
    const target = String(pluginIdOrShort || '');
    if (!target) return undefined;
    if (isValidPluginId(target)) {
      const direct = path.join(this.bundledDir, target);
      if (fs.existsSync(path.join(direct, 'pig-plugin.json'))) return direct;
    }
    const entries = fs.readdirSync(this.bundledDir, { withFileTypes: true });
    let shortMatch: string | undefined;
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const dir = path.join(this.bundledDir, e.name);
      const mp = path.join(dir, 'pig-plugin.json');
      if (!fs.existsSync(mp)) continue;
      const m = readJsonFileSafe(mp);
      if (!m) continue;
      if (m.pluginId === target) return dir;
      if (e.name === target) return dir;
      const shortId = String(m.pluginId || '').split('.').pop();
      if (target === shortId || target === `official.${shortId}`) shortMatch = dir;
    }
    return shortMatch;
  }

  private resolveManifestForPlugin(pluginId: string): { manifest: PigPluginManifest; dir: string; installed: boolean } | undefined {
    const reg = this.readRegistry();
    const entry = reg.plugins[pluginId];
    if (entry) {
      const v = entry.activeVersion || (!entry.pendingVersion ? entry.version : '');
      if (v) {
        try {
          const dir = this.versionDir(pluginId, v);
          const loaded = this.loadManifestFromDir(dir);
          if (loaded.ok) return { manifest: loaded.manifest, dir, installed: true };
        } catch { /* fall through to bundled */ }
      }
    }
    const bundled = this.findBundledDirForPlugin(pluginId);
    if (bundled) {
      const loaded = this.loadManifestFromDir(bundled);
      if (loaded.ok) return { manifest: loaded.manifest, dir: loaded.dir, installed: false };
    }
    return undefined;
  }

  private snapshotPermissions(manifest: PigPluginManifest): { permissions: string[]; capabilityRisks: Record<string, string> } {
    const capabilityRisks: Record<string, string> = {};
    for (const c of manifest.capabilities || []) capabilityRisks[c.capabilityId] = normalizeRiskClass(c.riskClass);
    return { permissions: [...(manifest.permissions || [])], capabilityRisks };
  }

  private computePermissionDiff(manifest: PigPluginManifest, prev?: { permissions: string[]; capabilityRisks: Record<string, string> }): string[] {
    const oldPerms = new Set(prev?.permissions || []);
    const diff: string[] = [];
    for (const p of manifest.permissions || []) {
      if (!oldPerms.has(p)) diff.push(p);
    }
    const oldRisks = prev?.capabilityRisks || {};
    for (const c of manifest.capabilities || []) {
      const oldRisk = oldRisks[c.capabilityId];
      const newRisk = normalizeRiskClass(c.riskClass);
      if (oldRisk !== undefined && riskRank(newRisk) > riskRank(oldRisk)) {
        diff.push(`risk:${c.capabilityId}:${newRisk}`);
      } else if (oldRisk === undefined && !prev && riskRank(newRisk) >= riskRank('local_write')) {
        diff.push(`risk:${c.capabilityId}:${newRisk}`);
      }
    }
    return Array.from(new Set(diff));
  }

  /** 审批通过后才调用的原子目录切换；stagingDir 必须位于本插件安装根内。 */
  private promoteStagedDir(pluginId: string, version: string, stagingDir: string): string {
    const destDir = this.versionDir(pluginId, version);
    const installRoot = this.pluginInstallRoot(pluginId);
    if (!isInsideDir(installRoot, stagingDir)) {
      throw new PigException('PIG_FORBIDDEN', 'staging dir must be inside plugin install root');
    }
    fs.mkdirSync(installRoot, { recursive: true });
    if (fs.existsSync(destDir)) {
      const oldBackup = path.join(installRoot, `.backup-${version}-${crypto.randomBytes(4).toString('hex')}`);
      fs.renameSync(destDir, oldBackup);
      try {
        fs.renameSync(stagingDir, destDir);
      } catch (err) {
        try { fs.renameSync(oldBackup, destDir); } catch { /* ignore */ }
        throw err;
      }
      try { fs.rmSync(oldBackup, { recursive: true, force: true }); } catch { /* ignore */ }
    } else {
      fs.renameSync(stagingDir, destDir);
    }
    return destDir;
  }

  private makeStagingCopy(pluginId: string, version: string, srcDir: string): string {
    const installRoot = this.pluginInstallRoot(pluginId);
    fs.mkdirSync(installRoot, { recursive: true });
    const staging = path.join(installRoot, `.staging-${version}-${crypto.randomBytes(5).toString('hex')}`);
    try {
      fs.cpSync(srcDir, staging, { recursive: true, dereference: true });
      const checked = this.loadManifestFromDir(staging);
      if (!checked.ok) {
        throw new PigException('PIG_INVALID_ARGUMENT', `staged plugin failed manifest/path verification: ${checked.error}`);
      }
      if (checked.manifest.version !== version || checked.manifest.pluginId !== pluginId) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'staged plugin identity/version mismatch');
      }
      return staging;
    } catch (err) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }
  }

  private pruneVersions(pluginId: string, entry: PluginRegistryEntry, priority: string[]): void {
    const activeV = entry.activeVersion;
    const candidates: string[] = [];
    const seen = new Set<string>();
    for (const v of [...priority, ...entry.versions]) {
      if (!isValidVersion(v) || seen.has(v)) continue;
      seen.add(v);
      try {
        if (fs.existsSync(path.join(this.versionDir(pluginId, v), 'pig-plugin.json'))) candidates.push(v);
      } catch { /* ignore */ }
    }
    // Keep active first, then priority order; overflow sorted by semver desc (oldest pruned first).
    const head = candidates.filter((v) => v === activeV || priority.includes(v));
    const tail = candidates.filter((v) => !head.includes(v)).sort((a, b) => compareSemver(b, a));
    const merged = [...head, ...tail];
    const kept = merged.slice(0, MAX_RETAINED_VERSIONS);
    const removed = candidates.filter((v) => !kept.includes(v) && v !== activeV);
    for (const v of removed) {
      try {
        const dir = this.versionDir(pluginId, v);
        if (dir !== this.versionDir(pluginId, activeV)) fs.rmSync(dir, { recursive: true, force: true });
      } catch { /* ignore */ }
    }
    entry.versions = kept;
    entry.previousVersions = Array.from(new Set(entry.previousVersions || []))
      .filter((v) => v !== activeV && kept.includes(v) && isValidVersion(v));
  }

  private async verifyPackageSource(
    dir: string,
    manifest: PigPluginManifest,
    isBundled: boolean,
    extraHooks?: { verifyPackageFn?: PluginEcosystemManagerOptions['verifyPackageFn'] },
  ): Promise<{ ok: boolean; error?: string }> {
    const hook = extraHooks?.verifyPackageFn || this.verifyPackageFn;
    if (hook) {
      try {
        const r = await hook({ dir, manifest, isBundled, sourceType: isBundled ? 'bundled' : 'external' });
        if (r === true) return { ok: true };
        if (r && typeof r === 'object' && r.ok === true) return { ok: true };
        return { ok: false, error: (r && typeof r === 'object' && r.error) || 'package signature/verification failed' };
      } catch (err) {
        return { ok: false, error: `verifyPackageFn threw: ${String((err as Error)?.message || err)}` };
      }
    }
    if (isBundled) return { ok: true };
    // Default external verification: unsigned local dirs are subject to permission approval; if a signature is
    // supplied, verify Ed25519 signature over canonical manifest (or package payload).
    const sigFile = path.join(dir, 'signature.json');
    const sigDoc = fs.existsSync(sigFile) ? readJsonFileSafe(sigFile) : manifest.signature;
    if (sigDoc) {
      try {
        const signatureB64 = String(sigDoc.signature || sigDoc.sig || '');
        const publicKeyPem = String(sigDoc.publicKey || sigDoc.publicKeyPem || '');
        if (!signatureB64 || !publicKeyPem) return { ok: false, error: 'signature.json missing signature or publicKey' };
        const payloadObj = { ...manifest } as Record<string, any>;
        delete payloadObj.signature;
        const payload = typeof sigDoc.payload === 'string'
          ? Buffer.from(sigDoc.payload, 'utf8')
          : Buffer.from(canonicalJson(payloadObj), 'utf8');
        const ok = crypto.verify(null, payload, crypto.createPublicKey(publicKeyPem), Buffer.from(signatureB64, 'base64'));
        return ok ? { ok: true } : { ok: false, error: 'package Ed25519 signature verification failed' };
      } catch (err) {
        return { ok: false, error: `package signature error: ${String((err as Error)?.message || err)}` };
      }
    }
    return { ok: true };
  }

  async listCatalog(): Promise<Array<Record<string, any>>> {
    const reg = this.readRegistry();
    const bundledManifests = new Map<string, { manifest: PigPluginManifest; dir: string }>();
    if (fs.existsSync(this.bundledDir)) {
      for (const e of fs.readdirSync(this.bundledDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const dir = path.join(this.bundledDir, e.name);
        if (!fs.existsSync(path.join(dir, 'pig-plugin.json'))) continue;
        const loaded = this.loadManifestFromDir(dir);
        if (loaded.ok) bundledManifests.set(loaded.manifest.pluginId, { manifest: loaded.manifest, dir });
      }
    }

    const allIds = new Set<string>([...bundledManifests.keys(), ...Object.keys(reg.plugins)]);
    const out: Array<Record<string, any>> = [];
    for (const pluginId of allIds) {
      const bundled = bundledManifests.get(pluginId);
      const entry = reg.plugins[pluginId];
      const resolved = this.resolveManifestForPlugin(pluginId);
      let pendingManifest: PigPluginManifest | undefined;
      if (entry?.pendingVersion) {
        try {
          const pl = this.loadManifestFromDir(this.pendingDir(pluginId, entry.pendingVersion));
          if (pl.ok) pendingManifest = pl.manifest;
        } catch { /* ignore */ }
      }
      const manifest = bundled?.manifest || resolved?.manifest || pendingManifest;
      if (!manifest) continue;
      const installed = Boolean(entry && entry.activeVersion);
      const activeVersion = entry?.activeVersion || (!entry?.pendingVersion ? entry?.version : undefined);
      const caps = (manifest.capabilities || []).map((c) => ({
        capabilityId: c.capabilityId,
        riskClass: normalizeRiskClass(c.riskClass),
        description: c.description || '',
        ...(c.modelRef ? { modelRef: c.modelRef } : {}),
      }));
      let registeredCount = 0;
      for (const c of caps) {
        try {
          const rec = this.resolveLocalCapability(c.capabilityId);
          if (rec && rec.pluginId === pluginId) registeredCount++;
        } catch { /* ignore */ }
      }
      const conflicts = this.conflictsByPlugin.get(pluginId) || entry?.capabilityConflicts;
      out.push({
        pluginId: manifest.pluginId,
        name: manifest.name,
        version: resolved?.manifest.version || bundled?.manifest.version || manifest.version,
        kind: manifest.kind || 'capability-suite',
        description: manifest.description || '',
        deliveryClass: manifest.deliveryClass || 'official_plugin',
        defaultEnabled: manifest.defaultEnabled !== false,
        permissions: manifest.permissions || [],
        configSchema: manifest.configSchema || [],
        models: manifest.models || [],
        capabilities: caps,
        bundledAvailable: Boolean(bundled),
        installed,
        ...(entry && activeVersion ? { installedVersion: entry.version } : {}),
        enabled: Boolean(entry?.enabled),
        ...(activeVersion ? { activeVersion } : {}),
        ...(entry?.pendingVersion ? { pendingVersion: entry.pendingVersion, requiresApproval: true } : {}),
        ...(conflicts && conflicts.length ? { capabilityConflicts: conflicts } : {}),
        hasUpdate: Boolean(bundled && entry && activeVersion && compareSemver(bundled.manifest.version, activeVersion) > 0),
        registeredCapabilitiesCount: registeredCount,
      });
    }
    out.sort((a, b) => String(a.pluginId).localeCompare(String(b.pluginId)));
    return out;
  }

  async install(
    source: { pluginId?: string; dir?: string },
    opts: {
      approvedBy?: string;
      autoEnable?: boolean;
      autoApprovePermissions?: boolean;
      verifyPackageFn?: PluginEcosystemManagerOptions['verifyPackageFn'];
      allowLoopback?: boolean;
    } = {},
  ): Promise<{
    ok: boolean; pluginId: string; version?: string; requiresApproval?: boolean;
    permissionDiff?: string[]; status?: string; error?: string; activeVersion?: string; enabled?: boolean;
  }> {
    void opts.allowLoopback;
    let srcDir = '';
    let resolvedByBundledId = false;
    try {
      if (source?.dir) {
        srcDir = path.resolve(source.dir);
      } else if (source?.pluginId) {
        const found = this.findBundledDirForPlugin(source.pluginId);
        if (!found) {
          return { ok: false, pluginId: source.pluginId, error: `bundled plugin not found: ${source.pluginId} in ${this.bundledDir}` };
        }
        srcDir = found;
        resolvedByBundledId = true;
      } else {
        return { ok: false, pluginId: '', error: 'install requires source.dir or source.pluginId' };
      }
    } catch (err) {
      return { ok: false, pluginId: source?.pluginId || '', error: String((err as Error)?.message || err) };
    }

    const loaded = this.loadManifestFromDir(srcDir);
    if (!loaded.ok) {
      return { ok: false, pluginId: source?.pluginId || '', error: (loaded as any).error };
    }
    const manifest = loaded.manifest;
    const pluginId = manifest.pluginId;
    const version = manifest.version;
    const isBundled = (resolvedByBundledId || this.isBundledSourceDir(loaded.dir)) && this.isBundledSourceDir(loaded.dir);

    const ver = await this.verifyPackageSource(loaded.dir, manifest, isBundled, { verifyPackageFn: opts.verifyPackageFn });
    if (!ver.ok) {
      return { ok: false, pluginId, version, status: 'verification_failed', error: ver.error || 'package verification failed' };
    }

    const reg = this.readRegistry();
    const existing = reg.plugins[pluginId];
    const hasInstalledActive = Boolean(existing?.activeVersion && isValidVersion(existing.activeVersion) && fs.existsSync(path.join(this.versionDir(pluginId, existing.activeVersion), 'pig-plugin.json')));
    const isFirstInstall = !hasInstalledActive;

    let prevSnapshot: { permissions: string[]; capabilityRisks: Record<string, string> } | undefined =
      hasInstalledActive ? existing?.permissionSnapshot : undefined;
    if (hasInstalledActive && existing && !prevSnapshot) {
      const prevManifest = this.resolveManifestForPlugin(pluginId);
      if (prevManifest) prevSnapshot = this.snapshotPermissions(prevManifest.manifest);
    }
    const permissionDiff = this.computePermissionDiff(manifest, prevSnapshot);
    const explicitlyApproved = Boolean(opts.approvedBy && String(opts.approvedBy).trim()) || opts.autoApprovePermissions === true;
    const bundledAutoApproved = isBundled && opts.autoApprovePermissions !== false;
    const approved = permissionDiff.length === 0 || bundledAutoApproved || explicitlyApproved;

    // P0-6: 权限未批准只写 staging / .pending 目录，绝不触碰现役版本目录与 activeVersion。
    if (!approved) {
      try {
        const staging = this.makeStagingCopy(pluginId, version, loaded.dir);
        const pendDir = this.pendingDir(pluginId, version);
        fs.rmSync(pendDir, { recursive: true, force: true });
        fs.mkdirSync(path.dirname(pendDir), { recursive: true });
        fs.renameSync(staging, pendDir);
      } catch (err) {
        return { ok: false, pluginId, version, error: `failed to stage pending plugin: ${String((err as Error)?.message || err)}` };
      }
      const now = new Date().toISOString();
      if (existing) {
        existing.pendingVersion = version;
        existing.pendingPermissionDiff = permissionDiff;
        existing.pendingRequestedAt = now;
        existing.updatedAt = now;
        reg.plugins[pluginId] = existing;
      } else {
        reg.plugins[pluginId] = {
          pluginId,
          version,
          activeVersion: '',
          versions: [],
          previousVersions: [],
          enabled: false,
          pendingVersion: version,
          pendingPermissionDiff: permissionDiff,
          pendingRequestedAt: now,
          installedAt: now,
          updatedAt: now,
          permissionSnapshot: { permissions: [], capabilityRisks: {} },
        };
      }
      this.writeRegistry(reg);
      return {
        ok: false,
        pluginId,
        version,
        ...(existing?.activeVersion ? { activeVersion: existing.activeVersion } : {}),
        requiresApproval: true,
        permissionDiff,
        status: 'requires_approval',
        error: `插件权限需要显式批准后才能安装/切换：${permissionDiff.join(', ')}`,
      };
    }

    return this.commitApprovedInstall({
      pluginId,
      version,
      manifest,
      srcDir: loaded.dir,
      existing,
      permissionDiff,
      approvedBy: opts.approvedBy,
      autoEnable: opts.autoEnable,
      isFirstInstall,
    });
  }

  private async commitApprovedInstall(params: {
    pluginId: string;
    version: string;
    manifest: PigPluginManifest;
    srcDir: string;
    existing?: PluginRegistryEntry;
    permissionDiff: string[];
    approvedBy?: string;
    autoEnable?: boolean;
    isFirstInstall: boolean;
  }): Promise<{ ok: boolean; pluginId: string; version: string; status: string; error?: string; enabled?: boolean; permissionDiff?: string[] }> {
    const { pluginId, version, manifest, srcDir, existing, permissionDiff, approvedBy, autoEnable, isFirstInstall } = params;
    const now = new Date().toISOString();
    const prevActive = existing?.activeVersion && existing.activeVersion !== version ? existing.activeVersion : undefined;
    const wasEnabled = Boolean(existing?.enabled && this.active.has(pluginId)) || Boolean(existing?.enabled);
    let previousVersions = (existing?.previousVersions || []).filter((v) => v !== version && isValidVersion(v));
    if (prevActive && prevActive !== version && !previousVersions.includes(prevActive)) {
      previousVersions.unshift(prevActive);
    }
    const shouldEnable =
      autoEnable === true ||
      (autoEnable !== false &&
        (approvedBy ? true : isFirstInstall ? manifest.defaultEnabled !== false : Boolean(existing?.enabled)));

    const prevActiveDir = prevActive ? this.versionDir(pluginId, prevActive) : undefined;
    try {
      const staging = this.makeStagingCopy(pluginId, version, srcDir);
      this.promoteStagedDir(pluginId, version, staging);
    } catch (err) {
      return { ok: false, pluginId, version, status: 'error', error: String((err as Error)?.message || err) };
    }
    // Approved promotion: remove matching pending staging record if present.
    try { fs.rmSync(this.pendingDir(pluginId, version), { recursive: true, force: true }); } catch { /* ignore */ }

    const entry: PluginRegistryEntry = {
      pluginId,
      version,
      activeVersion: version,
      versions: [...new Set([version, ...(existing?.versions || [])])],
      previousVersions,
      enabled: false,
      installedAt: existing?.installedAt || now,
      updatedAt: now,
      permissionSnapshot: this.snapshotPermissions(manifest),
    };
    this.pruneVersions(pluginId, entry, [version, ...(prevActive ? [prevActive] : [])]);
    const reg = this.readRegistry();
    reg.plugins[pluginId] = entry;
    this.writeRegistry(reg);

    try {
      if (wasEnabled || existing?.enabled || this.active.has(pluginId)) {
        await this.teardownActive(pluginId, true);
      }
      if (shouldEnable) {
        const en = await this.enable(pluginId, { approvedBy });
        if (!en.ok) throw new Error(en.error || 'enable after install failed');
        return { ok: true, pluginId, version, ...(permissionDiff.length ? { permissionDiff } : {}), status: 'enabled', enabled: true };
      }
      return { ok: true, pluginId, version, ...(permissionDiff.length ? { permissionDiff } : {}), status: 'installed', enabled: false };
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      // Automatic rollback to previous active version directory on failed upgrade activation.
      if (prevActive && prevActiveDir && fs.existsSync(path.join(prevActiveDir, 'pig-plugin.json'))) {
        try {
          const r2 = this.readRegistry();
          r2.plugins[pluginId] = { ...entry, version: prevActive, activeVersion: prevActive, enabled: false };
          this.writeRegistry(r2);
          await this.enable(pluginId, { approvedBy: 'plugin-ecosystem-auto-rollback' });
        } catch { /* ignore rollback failure */ }
      }
      return { ok: false, pluginId, version, status: 'error', enabled: false, error: msg };
    }
  }

  /** 显式批准并完成此前 requiresApproval 的 pendingVersion 激活（P0-5 / P0-6 真 pending 流程）。 */
  async approvePendingInstall(
    pluginId: string,
    optsOrApprovedBy: string | { approvedBy?: string; autoEnable?: boolean } = {},
  ): Promise<{ ok: boolean; pluginId: string; version?: string; enabled?: boolean; status?: string; error?: string }> {
    try {
      const opts = typeof optsOrApprovedBy === 'string' ? { approvedBy: optsOrApprovedBy } : (optsOrApprovedBy || {});
      const approvedBy = opts.approvedBy || 'plugin-ecosystem-explicit-approval';
      const reg = this.readRegistry();
      const entry = reg.plugins[pluginId];
      if (!entry) return { ok: false, pluginId, error: `plugin not installed: ${pluginId}` };
      const pv = entry.pendingVersion;
      if (!pv) return { ok: false, pluginId, error: 'no pendingVersion awaiting approval' };
      const pendDir = this.pendingDir(pluginId, pv);
      let srcDir = pendDir;
      if (!fs.existsSync(path.join(pendDir, 'pig-plugin.json'))) {
        // Fall back to source version dir if pending folder was removed but same version dir staged.
        const cand = this.versionDir(pluginId, pv);
        if (!fs.existsSync(path.join(cand, 'pig-plugin.json'))) {
          return { ok: false, pluginId, error: `pending package directory missing for version ${pv}` };
        }
        srcDir = cand;
      }
      const loaded = this.loadManifestFromDir(srcDir);
      if (!loaded.ok || loaded.manifest.pluginId !== pluginId || loaded.manifest.version !== pv) {
        return { ok: false, pluginId, error: `pending package manifest invalid: ${!loaded.ok ? loaded.error : 'identity mismatch'}` };
      }
      const wasEnabled = Boolean(entry.enabled && this.active.has(pluginId)) || Boolean(entry.enabled);
      const prevActive = entry.activeVersion || undefined;
      const isFirstInstall = !prevActive;
      const res = await this.commitApprovedInstall({
        pluginId,
        version: pv,
        manifest: loaded.manifest,
        srcDir: loaded.dir,
        existing: entry,
        permissionDiff: entry.pendingPermissionDiff || [],
        approvedBy,
        autoEnable: opts.autoEnable !== undefined ? opts.autoEnable : (wasEnabled ? true : isFirstInstall ? loaded.manifest.defaultEnabled !== false : false),
        isFirstInstall,
      });
      return { ok: res.ok, pluginId, version: pv, ...(res.enabled !== undefined ? { enabled: res.enabled } : {}), status: res.status, ...(res.error ? { error: res.error } : {}) };
    } catch (err) {
      return { ok: false, pluginId, error: String((err as Error)?.message || err) };
    }
  }

  private resolveCanonicalPluginId(pluginId: string): string {
    const reg = this.readRegistry();
    if (reg.plugins[pluginId]) return pluginId;
    const bundled = this.findBundledDirForPlugin(pluginId);
    if (bundled) {
      const loaded = this.loadManifestFromDir(bundled);
      if (loaded.ok) return loaded.manifest.pluginId;
    }
    return pluginId;
  }

  private resolveLocalCapability(capId: string): any | undefined {
    if (typeof this.capabilities.resolveExact === 'function') {
      return this.capabilities.resolveExact(capId, this.nodeId);
    }
    return this.capabilities.resolve(capId, this.nodeId);
  }

  async enable(
    pluginId: string,
    opts: { approvedBy?: string; approvePending?: boolean } = {},
  ): Promise<{ ok: boolean; pluginId: string; enabled: boolean; error?: string; code?: string; requiresApproval?: boolean; conflicts?: CapabilityConflictInfo[] }> {
    let createdState: ActivePluginState | undefined;
    try {
      if (!isValidPluginId(pluginId)) {
        return { ok: false, pluginId: String(pluginId), enabled: false, error: `invalid pluginId: ${String(pluginId)}` };
      }
      pluginId = this.resolveCanonicalPluginId(pluginId);
      if (opts.approvePending) {
        const ap = await this.approvePendingInstall(pluginId, {
          approvedBy: opts.approvedBy || 'plugin-ecosystem-enable-approval',
          autoEnable: false,
        });
        if (!ap.ok) return { ok: false, pluginId, enabled: false, error: ap.error || 'pending approval failed' };
      }
      let reg = this.readRegistry();
      let entry = reg.plugins[pluginId];
      if (!entry || !entry.activeVersion) {
        if (entry?.pendingVersion) {
          return {
            ok: false,
            pluginId,
            enabled: false,
            requiresApproval: true,
            error: `plugin has unapproved pendingVersion ${entry.pendingVersion}; call approvePendingInstall() or enable(..., { approvePending: true })`,
          };
        }
        const found = this.findBundledDirForPlugin(pluginId);
        if (!found) return { ok: false, pluginId, enabled: false, error: `plugin not installed: ${pluginId}` };
        // Only bundled official sources auto-approve inside install via isBundled.
        const ins = await this.install({ pluginId: found && String(pluginId) }, { approvedBy: opts.approvedBy, autoEnable: false });
        if (!ins.ok) return { ok: false, pluginId, enabled: false, error: ins.error || 'install failed' };
        reg = this.readRegistry();
        entry = reg.plugins[pluginId];
      }
      if (!entry) return { ok: false, pluginId, enabled: false, error: `plugin not installed: ${pluginId}` };
      const version = entry.activeVersion || entry.version;
      const dir = this.versionDir(pluginId, version);
      const loaded = this.loadManifestFromDir(dir);
      if (!loaded.ok) throw new Error((loaded as any).error);
      const manifest = loaded.manifest;

      // P0-7: 预检能力属主冲突，拒绝劫持内置/其他插件能力，冲突在 catalog 可见。
      const conflicts: CapabilityConflictInfo[] = [];
      for (const cap of manifest.capabilities) {
        const existing = this.resolveLocalCapability(cap.capabilityId);
        if (existing && existing.pluginId !== pluginId) {
          conflicts.push({
            capabilityId: cap.capabilityId,
            existingPluginId: existing.pluginId ?? null,
            deliveryClass: existing.deliveryClass,
            reason: `capability ${cap.capabilityId} already registered by ${existing.pluginId || existing.deliveryClass || 'core'}`,
          });
        }
      }
      if (conflicts.length > 0) {
        this.conflictsByPlugin.set(pluginId, conflicts);
        const rNow = this.readRegistry();
        if (rNow.plugins[pluginId]) {
          rNow.plugins[pluginId].capabilityConflicts = conflicts;
          rNow.plugins[pluginId].enabled = false;
          rNow.plugins[pluginId].updatedAt = new Date().toISOString();
          this.writeRegistry(rNow);
        }
        return {
          ok: false,
          pluginId,
          enabled: false,
          code: 'PIG_CAPABILITY_CONFLICT',
          error: conflicts.map((c) => c.reason).join('; '),
          conflicts,
        };
      }

      // 若已启用，先卸载旧 handler 并停旧子进程保证幂等热切换。
      if (this.active.has(pluginId)) {
        await this.teardownActive(pluginId, true);
      }

      this.conflictsByPlugin.delete(pluginId);
      const configSnapshot = this.resolvePluginConfig(pluginId, manifest);
      const entryMjs = path.join(dir, 'entry.mjs');
      const hasEntry = Boolean(manifest.entry) || fs.existsSync(entryMjs);
      const entryPath = manifest.entry ? path.resolve(dir, manifest.entry) : entryMjs;
      const token = `${version}:${Date.now()}:${crypto.randomBytes(4).toString('hex')}`;
      const serviceSurface = this.buildServiceSurface();
      const syncBridgeUrl = await this.ensureSyncBridge().catch(() => undefined);
      const bridgeToken = crypto.randomBytes(24).toString('hex');
      this.syncBridgeTokens.set(bridgeToken, { manifest, surface: serviceSurface });

      const state: ActivePluginState = {
        version,
        dir,
        manifest,
        capabilityIds: [],
        handlers: new Map(),
        activationToken: token,
        stopped: false,
        host: undefined as unknown as PluginSandboxHost,
        bridgeToken,
      };
      const host = new PluginSandboxHost({
        pluginId,
        pluginDir: dir,
        manifest: manifest as unknown as Record<string, any>,
        nodeId: this.nodeId,
        hasEntry,
        entryPath,
        serviceSurface,
        ...(syncBridgeUrl ? { env: { PIG_SYNC_B_URL: syncBridgeUrl, PIG_SYNC_B_TOKEN: bridgeToken } } : {}),
        defaultTimeoutMs: 120_000,
        resourceLimits: resolvePluginResourceLimits(manifest as unknown as Record<string, unknown>),
        platformRequirements: resolvePluginPlatformRequirements(manifest as unknown as Record<string, unknown>),
        onServiceCall: async (ns, method, args) => {
          if (state.stopped || this.active.get(pluginId) !== state) {
            throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} is disabled`);
          }
          return this.dispatchServiceCall(manifest, ns, method, args);
        },
        onFetch: async (url, init, meta) => {
          if (state.stopped || this.active.get(pluginId) !== state) {
            throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} is disabled`);
          }
          return this.handleProxiedFetch(manifest, url, init, meta.allowLoopback);
        },
        onGetConfig: () => this.resolvePluginConfig(pluginId, manifest),
        onSetConfig: async (patch) => {
          if (state.stopped) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} is disabled`);
          await this.updateConfig(pluginId, patch);
          return this.resolvePluginConfig(pluginId, manifest);
        },
        onPutSecret: (value, label) => {
          if (state.stopped) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} is disabled`);
          return Promise.resolve(this.handlePluginPutSecret(pluginId, value, label));
        },
        onGetSecret: (ref) => {
          if (state.stopped) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} is disabled`);
          return Promise.resolve(this.handlePluginGetSecret(pluginId, ref, manifest));
        },
      });
      state.host = host;
      createdState = state;
      this.active.set(pluginId, state);

      const initInfo = await host.initialize(configSnapshot);
      if (initInfo.entryError) console.warn(`[plugin-ecosystem] optional entry load failed for ${pluginId}: ${initInfo.entryError}`);
      if (initInfo.activateError) console.warn(`[plugin-ecosystem] optional entry activate failed for ${pluginId}: ${initInfo.activateError}`);

      for (const cap of manifest.capabilities) {
        const scriptPath = path.resolve(dir, cap.script);
        if (!isInsideDir(dir, scriptPath)) throw new Error(`script escapes plugin dir: ${cap.script}`);
        const realScript = fs.realpathSync(scriptPath);
        if (!isInsideDir(fs.realpathSync(dir), realScript)) throw new Error(`script symlink escapes plugin dir: ${cap.script}`);
        const riskClass = normalizeRiskClass(cap.riskClass);
        const perms = manifest.permissions || [];
        const requiredPermissions = riskClass === 'read_only'
          ? []
          : (perms.length ? [...perms] : [`plugin:${pluginId}:${cap.capabilityId}`]);
        const netDep = hasPermission(manifest, ['network:external', 'network:internal', 'network:*'])
          ? (riskClass === 'read_only' ? 'online_optional' : 'online_optional')
          : 'offline_capable';
        const timeoutMs = cap.timeoutMs || 120_000;
        const handler = async (input: any, invokeCtx?: any) => {
          if (state.stopped || this.active.get(pluginId) !== state || state.activationToken !== token) {
            throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} capability ${cap.capabilityId} is disabled`);
          }
          const runCfg = this.resolvePluginConfig(pluginId, manifest, cap.defaultConfig);
          return state.host.runCapability({
            capabilityId: cap.capabilityId,
            scriptPath,
            input: input ?? {},
            config: runCfg,
            ...(cap.modelRef ? { defaultModelRef: cap.modelRef } : {}),
            timeoutMs,
            ...(invokeCtx?.signal ? { signal: invokeCtx.signal } : {}),
          });
        };
        this.capabilities.register({
          capabilityId: cap.capabilityId,
          nodeId: this.nodeId,
          handler,
          riskClass,
          requiredPermissions,
          networkDependency: netDep,
          deliveryClass: manifest.deliveryClass || 'official_plugin',
          pluginId,
          pluginVersion: version,
          description: cap.description || '',
          timeoutMs,
          ...(cap.inputSchema ? { inputSchema: cap.inputSchema } : {}),
        });
        state.capabilityIds.push(cap.capabilityId);
        state.handlers.set(cap.capabilityId, handler);
      }

      const r2 = this.readRegistry();
      if (r2.plugins[pluginId]) {
        r2.plugins[pluginId].enabled = true;
        delete r2.plugins[pluginId].capabilityConflicts;
        r2.plugins[pluginId].updatedAt = new Date().toISOString();
        this.writeRegistry(r2);
      }
      return { ok: true, pluginId, enabled: true };
    } catch (err) {
      const msg = String((err as Error)?.message || err);
      if (createdState && createdState.host) {
        try { await this.teardownActive(pluginId, false); } catch { try { createdState.host.killNow(); } catch { /* ignore */ } }
      }
      const reg = this.readRegistry();
      if (reg.plugins[pluginId]) {
        reg.plugins[pluginId].enabled = false;
        this.writeRegistry(reg);
      }
      return { ok: false, pluginId, enabled: false, error: msg };
    }
  }

  private async teardownActive(pluginId: string, callDeactivate: boolean): Promise<void> {
    const state = this.active.get(pluginId);
    if (!state) return;
    // 立即使闭包失效并从 active 移除，新调用立刻失败；在途调用由 host.stop 拒绝/终止子进程。
    state.stopped = true;
    this.active.delete(pluginId);
    for (const capId of state.capabilityIds) {
      try {
        const rec = this.resolveLocalCapability(capId);
        // 只注销带本 pluginId 标签且 handler 仍属于本实例的记录，绝不碰同名 Core/他插件记录。
        if (rec && rec.pluginId === pluginId && rec.handler === state.handlers.get(capId)) {
          this.capabilities.unregister(capId, this.nodeId);
        }
      } catch { /* ignore */ }
    }
    state.capabilityIds = [];
    state.handlers.clear();
    if (state.bridgeToken) this.releaseBridgeToken(state.bridgeToken);
    try { await state.host.stop(callDeactivate ? 1500 : 600); } catch { state.host.killNow(); }
  }

  private releaseBridgeToken(bridgeToken: string): void {
    this.syncBridgeTokens.delete(bridgeToken);
    if (this.syncBridgeTokens.size === 0 && this.syncBridgeServer) {
      const srv = this.syncBridgeServer;
      this.syncBridgeServer = undefined;
      this.syncBridgeUrl = undefined;
      try { srv.close(); } catch { /* ignore */ }
      try { (srv as any).closeAllConnections?.(); } catch { /* ignore */ }
    }
  }

  async disable(pluginId: string): Promise<{ ok: boolean; pluginId: string; enabled: boolean; error?: string }> {
    try {
      await this.teardownActive(pluginId, true);
      const reg = this.readRegistry();
      if (reg.plugins[pluginId]) {
        reg.plugins[pluginId].enabled = false;
        reg.plugins[pluginId].updatedAt = new Date().toISOString();
        this.writeRegistry(reg);
      }
      return { ok: true, pluginId, enabled: false };
    } catch (err) {
      return { ok: false, pluginId, enabled: false, error: String((err as Error)?.message || err) };
    }
  }

  async ensureEnabled(
    pluginId: string,
    opts: { approvedBy?: string } = {},
  ): Promise<{ ok: boolean; pluginId: string; enabled: boolean; error?: string }> {
    try {
      const reg = this.readRegistry();
      const entry = reg.plugins[pluginId];
      if (!entry || !entry.activeVersion) {
        // Only bundled packages can be resolved by pluginId here (isBundled auto-approves).
        const found = this.findBundledDirForPlugin(pluginId);
        if (!found) return { ok: false, pluginId, enabled: false, error: `plugin not installed: ${pluginId}` };
        const ins = await this.install({ pluginId }, { approvedBy: opts?.approvedBy, autoEnable: true });
        if (!ins.ok) return { ok: false, pluginId, enabled: false, error: ins.error || 'auto install failed' };
      }
      const cur = this.readRegistry().plugins[pluginId];
      if (cur?.enabled && this.active.has(pluginId)) {
        return { ok: true, pluginId, enabled: true };
      }
      return await this.enable(pluginId, { approvedBy: opts?.approvedBy });
    } catch (err) {
      return { ok: false, pluginId, enabled: false, error: String((err as Error)?.message || err) };
    }
  }

  async uninstall(pluginId: string): Promise<{ ok: boolean; pluginId: string; error?: string }> {
    try {
      await this.disable(pluginId);
      const rawCfg = this.readRawConfig(pluginId);
      const schema = this.getConfigSchema(pluginId);
      const secretRefs = new Set<string>();
      for (const f of schema) {
        if (f.type !== 'secret') continue;
        const r = rawCfg[`${f.key}CredentialRef`];
        if (typeof r === 'string' && r) secretRefs.add(r);
      }

      // 收集插件私有命名空间（label 前缀 plugin:<pluginId>:）凭据并清理。
      const privateRefsToDelete = new Set<string>();
      try {
        const listed = typeof this.vault.listRefs === 'function' ? this.vault.listRefs() : [];
        for (const item of listed || []) {
          if (item?.label && String(item.label).startsWith(`plugin:${pluginId}:`)) {
            privateRefsToDelete.add(item.credentialRef);
          }
        }
      } catch { /* ignore */ }
      for (const [logical, vaultRef] of Array.from(this.privateRefMap.entries())) {
        if (logical.startsWith(`plugin:${pluginId}:`)) {
          this.privateRefMap.delete(logical);
          try {
            const deterministic = this.vaultRefForLogical(logical);
            privateRefsToDelete.add(deterministic);
          } catch { /* ignore */ }
          privateRefsToDelete.add(vaultRef);
        }
      }

      // 配置内 credentialRef 若未被其他插件配置共享则一并删除。
      const referencedElsewhere = new Set<string>();
      try {
        for (const f of fs.readdirSync(this.configsDir)) {
          if (!f.endsWith('.json') || f === `${safePluginDirName(pluginId)}.json`) continue;
          const other = readJsonFileSafe(path.join(this.configsDir, f)) || {};
          for (const [k, v] of Object.entries(other)) {
            if (k.endsWith('CredentialRef') && typeof v === 'string') referencedElsewhere.add(v);
          }
        }
      } catch { /* ignore */ }
      for (const ref of secretRefs) {
        if (!referencedElsewhere.has(ref)) privateRefsToDelete.add(ref);
      }
      for (const ref of privateRefsToDelete) {
        try { this.vault.deleteSecret(ref); } catch { /* ignore */ }
      }

      // 清除配置文件中的私有 credentialRef（保留非秘密偏好）。
      try {
        const nextCfg = { ...rawCfg };
        for (const k of Object.keys(nextCfg)) {
          if (k.endsWith('CredentialRef')) delete nextCfg[k];
        }
        atomicWriteJson(this.configPath(pluginId), nextCfg);
      } catch { /* ignore */ }

      const reg = this.readRegistry();
      delete reg.plugins[pluginId];
      this.writeRegistry(reg);
      this.conflictsByPlugin.delete(pluginId);
      const root = this.pluginInstallRoot(pluginId);
      if (fs.existsSync(root) && isInsideDir(this.pluginsRoot, root) && root !== path.resolve(this.pluginsRoot)) {
        fs.rmSync(root, { recursive: true, force: true });
      }
      return { ok: true, pluginId };
    } catch (err) {
      return { ok: false, pluginId, error: String((err as Error)?.message || err) };
    }
  }

  async rollback(pluginId: string): Promise<{ ok: boolean; pluginId: string; version?: string; enabled?: boolean; error?: string }> {
    try {
      const reg = this.readRegistry();
      const entry = reg.plugins[pluginId];
      if (!entry) return { ok: false, pluginId, error: `plugin not installed: ${pluginId}` };
      const wasEnabled = Boolean(entry.enabled && this.active.has(pluginId)) || Boolean(entry.enabled);
      const curActive = entry.activeVersion || entry.version;
      const candidates = [...(entry.previousVersions || [])].reverse();
      for (const v of entry.versions || []) {
        if (v !== curActive && !candidates.includes(v)) candidates.push(v);
      }
      const target = candidates.find((v) => {
        try { return v !== curActive && isValidVersion(v) && fs.existsSync(path.join(this.versionDir(pluginId, v), 'pig-plugin.json')); }
        catch { return false; }
      });
      if (!target) return { ok: false, pluginId, error: 'no previous version directory available for rollback' };

      await this.teardownActive(pluginId, true);

      const prevList = (entry.previousVersions || []).filter((v) => v !== target);
      if (curActive && curActive !== target) prevList.push(curActive);
      entry.previousVersions = prevList;
      entry.version = target;
      entry.activeVersion = target;
      if (!entry.versions.includes(target)) entry.versions.push(target);
      entry.updatedAt = new Date().toISOString();
      const loaded = this.loadManifestFromDir(this.versionDir(pluginId, target));
      if (loaded.ok) entry.permissionSnapshot = this.snapshotPermissions(loaded.manifest);
      entry.enabled = false;
      // 裁剪版本保留 ≤3（包含当前回滚目标与原当前版本，旧溢出目录删除）。
      this.pruneVersions(pluginId, entry, [target, curActive].filter(Boolean));
      reg.plugins[pluginId] = entry;
      this.writeRegistry(reg);

      if (!wasEnabled) {
        // P0-6: 原已禁用插件回滚后仍保持禁用。
        return { ok: true, pluginId, version: target, enabled: false };
      }
      const en = await this.enable(pluginId, { approvedBy: 'plugin-ecosystem-rollback' });
      if (!en.ok) return { ok: false, pluginId, version: target, enabled: false, error: en.error };
      return { ok: true, pluginId, version: target, enabled: true };
    } catch (err) {
      return { ok: false, pluginId, error: String((err as Error)?.message || err) };
    }
  }

  /** NodeRuntime.performStop 通过可选链同步调用：立即杀掉所有插件子进程，避免残留句柄/定时器。 */
  disposeModels(): void {
    this.disposed = true;
    for (const [, state] of this.active) {
      state.stopped = true;
      if (state.bridgeToken) this.syncBridgeTokens.delete(state.bridgeToken);
      for (const capId of state.capabilityIds) {
        try {
          const rec = this.resolveLocalCapability(capId);
          if (rec && rec.pluginId === state.manifest.pluginId && rec.handler === state.handlers.get(capId)) {
            this.capabilities.unregister(capId, this.nodeId);
          }
        } catch { /* ignore */ }
      }
      try { state.host.killNow(); } catch { /* ignore */ }
    }
    this.active.clear();
    if (this.syncBridgeServer) {
      const srv = this.syncBridgeServer;
      this.syncBridgeServer = undefined;
      this.syncBridgeUrl = undefined;
      try { srv.close(); } catch { /* ignore */ }
      try { (srv as any).closeAllConnections?.(); } catch { /* ignore */ }
    }
  }

  async close(): Promise<void> {
    for (const pid of Array.from(this.active.keys())) {
      await this.disable(pid);
    }
    this.disposed = true;
  }

  getConfigSchema(pluginId: string): PluginConfigField[] {
    const resolved = this.resolveManifestForPlugin(pluginId);
    return resolved?.manifest.configSchema || [];
  }

  getConfig(pluginId: string): Record<string, any> {
    const schema = this.getConfigSchema(pluginId);
    const raw = this.readRawConfig(pluginId);
    const out: Record<string, any> = {};

    for (const f of schema || []) {
      if (f.type === 'secret') {
        const isSet = Boolean(raw[`${f.key}CredentialRef`]);
        out[f.key] = null;
        out[`${f.key}Configured`] = isSet;
        out[`${f.key}IsSet`] = isSet;
      } else if (f.default !== undefined) {
        out[f.key] = f.default;
      }
    }
    for (const [k, v] of Object.entries(raw)) {
      const f = (schema || []).find((x) => x.key === k);
      if (f?.type === 'secret') continue;
      if (k.endsWith('CredentialRef') && schema?.some((x) => `${x.key}CredentialRef` === k)) continue;
      if (k.endsWith('CredentialRef') || k.endsWith('IsSet') || k.endsWith('Configured')) continue;
      out[k] = v;
    }
    return out;
  }

  async updateConfig(pluginId: string, patch: Record<string, any>): Promise<Record<string, any>> {
    const schema = this.getConfigSchema(pluginId);
    const stored = this.readRawConfig(pluginId);
    for (const [k, v] of Object.entries(patch || {})) {
      const field = schema.find((f) => f.key === k);
      if (field?.type === 'secret') {
        delete stored[k];
        if (typeof v === 'string' && v.length > 0) {
          const r = await Promise.resolve(this.vault.putSecret(v, { label: `plugin:${pluginId}:${k}` }));
          const ref = typeof r === 'string' ? r : r?.credentialRef;
          if (!ref) throw new Error(`vault.putSecret did not return credentialRef for ${k}`);
          stored[`${k}CredentialRef`] = ref;
        } else if (v === null || v === '') {
          const oldRef = stored[`${k}CredentialRef`];
          delete stored[`${k}CredentialRef`];
          if (oldRef) { try { this.vault.deleteSecret(oldRef); } catch { /* ignore */ } }
        }
      } else {
        stored[k] = v;
      }
    }
    atomicWriteJson(this.configPath(pluginId), stored);
    const activeState = this.active.get(pluginId);
    if (activeState && activeState.manifest) {
      activeState.host.pushConfig(this.resolvePluginConfig(pluginId, activeState.manifest));
    }
    return this.getConfig(pluginId);
  }

  /** 内部使用：仅解密本插件 configSchema 中 type==='secret' 且配置文件里存有 `${key}CredentialRef` 的项。 */
  private resolvePluginConfig(pluginId: string, manifest: PigPluginManifest, extraDefaultConfig?: Record<string, any>): Record<string, any> {
    const out: Record<string, any> = {};
    for (const f of manifest.configSchema || []) {
      if (f.type !== 'secret' && f.default !== undefined) out[f.key] = f.default;
    }
    for (const cap of manifest.capabilities || []) {
      if (cap.defaultConfig && typeof cap.defaultConfig === 'object') Object.assign(out, cap.defaultConfig);
    }
    if (extraDefaultConfig && typeof extraDefaultConfig === 'object') Object.assign(out, extraDefaultConfig);

    const raw = this.readRawConfig(pluginId);
    const secretKeys = new Set((manifest.configSchema || []).filter((f) => f.type === 'secret').map((f) => f.key));
    for (const [k, v] of Object.entries(raw)) {
      if (secretKeys.has(k) || k.endsWith('CredentialRef') || k.endsWith('IsSet') || k.endsWith('Configured')) continue;
      out[k] = v;
    }
    for (const f of manifest.configSchema || []) {
      if (f.type !== 'secret') continue;
      const ref = raw[`${f.key}CredentialRef`];
      if (typeof ref === 'string' && ref) {
        try {
          const plain = this.vault.getSecret(ref);
          if (typeof plain === 'string') out[f.key] = plain;
          else if (plain && typeof (plain as any).value === 'string') out[f.key] = (plain as any).value;
          else out[f.key] = plain;
        } catch (err) {
          const fieldName = f.key;
          console.warn(`[plugin-ecosystem] failed to decrypt vault field ${fieldName} for ${pluginId}:`, (err as Error)?.message || err);
        }
      }
    }
    return out;
  }

  private vaultRefForLogical(logicalRef: string): string {
    // Vault credentialRef regex is ^[A-Za-z0-9_-]+$ (no colons allowed).
    return `plg_${crypto.createHash('sha256').update(logicalRef).digest('hex').slice(0, 40)}`;
  }

  private async handlePluginPutSecret(pluginId: string, value: unknown, label?: string): Promise<string> {
    const safeKey = String(label || `secret_${crypto.randomBytes(5).toString('hex')}`)
      .replace(/^plugin:/, '')
      .replace(/[^A-Za-z0-9_-]/g, '_')
      .slice(0, 48) || 'secret';
    const logicalRef = `plugin:${pluginId}:${safeKey}`;
    const vaultRef = this.vaultRefForLogical(logicalRef);
    const r = await Promise.resolve(this.vault.putSecret(value, { credentialRef: vaultRef, label: logicalRef }));
    const storedRef = typeof r === 'string' ? r : (r?.credentialRef || vaultRef);
    this.privateRefMap.set(logicalRef, storedRef);
    return logicalRef;
  }

  private async handlePluginGetSecret(pluginId: string, ref: string, manifest: PigPluginManifest): Promise<unknown> {
    if (typeof ref !== 'string' || !ref) {
      throw new PigException('PIG_FORBIDDEN', 'getSecret requires a non-empty credentialRef owned by this plugin');
    }
    const ownPrefix = `plugin:${pluginId}:`;
    if (ref.startsWith(ownPrefix)) {
      let vaultRef = this.privateRefMap.get(ref);
      if (!vaultRef && typeof this.vault.listRefs === 'function') {
        try {
          const found = (this.vault.listRefs() || []).find((x: any) => x?.label === ref);
          if (found) vaultRef = found.credentialRef;
        } catch { /* ignore */ }
      }
      if (!vaultRef) vaultRef = this.vaultRefForLogical(ref);
      try {
        return await Promise.resolve(this.vault.getSecret(vaultRef));
      } catch (err) {
        throw new PigException('PIG_NOT_FOUND', `plugin private secret not found for ${ref}`, { cause: err });
      }
    }
    // Only config credentialRefs stored for THIS plugin's declared type:'secret' fields are readable.
    const raw = this.readRawConfig(pluginId);
    const allowedConfigRefs = new Set<string>();
    for (const f of manifest.configSchema || []) {
      if (f.type !== 'secret') continue;
      const r = raw[`${f.key}CredentialRef`];
      if (typeof r === 'string' && r) allowedConfigRefs.add(r);
    }
    if (allowedConfigRefs.has(ref)) {
      return Promise.resolve(this.vault.getSecret(ref));
    }
    // Also allow underlying vault refs whose label belongs to this plugin's private namespace.
    if (typeof this.vault.listRefs === 'function') {
      try {
        const item = (this.vault.listRefs() || []).find((x: any) => x?.credentialRef === ref);
        if (item?.label && String(item.label).startsWith(ownPrefix)) {
          return Promise.resolve(this.vault.getSecret(ref));
        }
      } catch { /* ignore */ }
    }
    throw new PigException('PIG_FORBIDDEN', `getSecret ref is outside plugin ${pluginId} namespace/config scope`, {
      details: { pluginId },
    });
  }

  /** Loopback HTTP bridge for synchronous plugin ctx.services calls (e.g. dataCore.createObject without await). */
  private ensureSyncBridge(): Promise<string> {
    if (this.syncBridgeServer && this.syncBridgeUrl) return Promise.resolve(this.syncBridgeUrl);
    if (this.syncBridgeStarting) return this.syncBridgeStarting;
    this.syncBridgeStarting = new Promise<string>((resolve, reject) => {
      const srv = http.createServer((req, res) => {
        const sendJson = (status: number, payload: unknown) => {
          try {
            res.writeHead(status, { 'content-type': 'application/json' });
            res.end(JSON.stringify(payload));
          } catch { /* ignore */ }
        };
        if (req.method !== 'POST') { sendJson(405, { ok: false, error: { code: 'PIG_FORBIDDEN', message: 'POST required' } }); return; }
        const chunks: Buffer[] = [];
        let size = 0;
        req.on('data', (c: Buffer) => {
          size += c.length;
          if (size > 32 * 1024 * 1024) { try { req.destroy(); } catch { /* ignore */ } return; }
          chunks.push(c);
        });
        req.on('end', () => {
          void (async () => {
            try {
              const auth = String(req.headers.authorization || '');
              const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
              const rec = token ? this.syncBridgeTokens.get(token) : undefined;
              if (!rec) throw new PigException('PIG_FORBIDDEN', 'invalid or expired sync bridge token');
              const manifest = rec.manifest;
              const st = this.active.get(manifest.pluginId);
              if (!st || st.stopped) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${manifest.pluginId} is disabled`);
              const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
              const namespace = String(body.namespace || '');
              const method = String(body.method || '');
              if (namespace === 'vault' || namespace === 'policy' || !method) {
                throw new PigException('PIG_FORBIDDEN', `disallowed sync bridge target: ${namespace}.${method}`);
              }
              const allowed = rec.surface.namespaces[namespace] || [];
              if (!allowed.includes(method)) {
                throw new PigException('PIG_FORBIDDEN', `service method ${namespace}.${method} is not whitelisted`);
              }
              const result = await this.dispatchServiceCall(manifest, namespace, method, Array.isArray(body.args) ? body.args : []);
              sendJson(200, { ok: true, result });
            } catch (err: any) {
              sendJson(200, {
                ok: false,
                error: {
                  code: err?.code || 'PIG_UPSTREAM_ERROR',
                  message: String(err?.message || err || 'sync bridge call failed'),
                  ...(err?.details !== undefined ? { details: err.details } : {}),
                },
              });
            }
          })();
        });
        req.on('error', () => { /* ignore */ });
      });
      srv.on('error', (err) => {
        if (this.syncBridgeServer === srv) {
          this.syncBridgeServer = undefined;
          this.syncBridgeUrl = undefined;
        }
        reject(err);
      });
      srv.listen(0, '127.0.0.1', () => {
        srv.unref();
        const addr = srv.address();
        if (!addr || typeof addr === 'string') { reject(new Error('sync bridge failed to bind')); return; }
        this.syncBridgeServer = srv;
        this.syncBridgeUrl = `http://127.0.0.1:${addr.port}/sync`;
        resolve(this.syncBridgeUrl);
      });
    }).finally(() => {
      this.syncBridgeStarting = undefined;
    });
    return this.syncBridgeStarting;
  }

  private buildServiceSurface(): PluginHostServiceSurface {
    const namespaces: Record<string, string[]> = {};
    const syncMethods: string[] = [];
    for (const [ns, methods] of Object.entries(SERVICE_NAMESPACE_METHODS)) {
      if (ns === 'gateway') {
        if (this.gateway && typeof this.gateway.invoke === 'function') namespaces.gateway = ['invoke'];
        continue;
      }
      const svc = this.runtimeServices[ns];
      if (!svc) continue;
      const available = methods.filter((m) => typeof svc[m] === 'function');
      if (available.length) {
        namespaces[ns] = available;
        for (const m of available) {
          // Methods not declared async are bridged synchronously for scripts that omit `await` (e.g. dataCore.createObject).
          if (svc[m].constructor?.name !== 'AsyncFunction') syncMethods.push(`${ns}.${m}`);
        }
      }
    }
    const functions: string[] = ['fetch'];
    for (const fn of TOP_LEVEL_SERVICE_FUNCTIONS) {
      if (fn === 'fetch') continue;
      if (typeof this.runtimeServices[fn] === 'function') functions.push(fn);
    }
    return { namespaces, functions, syncMethods };
  }

  private async dispatchServiceCall(manifest: PigPluginManifest, namespace: string, method: string, args: any[]): Promise<unknown> {
    const pluginId = manifest.pluginId;
    const caller = { type: 'plugin', id: pluginId };
    if (namespace === 'vault' || namespace === 'policy') {
      throw new PigException('PIG_FORBIDDEN', `direct access to services.${namespace} is forbidden`);
    }

    if (method === '') {
      if (!TOP_LEVEL_SERVICE_FUNCTIONS.includes(namespace) || namespace === 'fetch') {
        throw new PigException('PIG_FORBIDDEN', `service function ${namespace} is not whitelisted`);
      }
      const fn = this.runtimeServices[namespace];
      if (typeof fn !== 'function') {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `service ${namespace} is unavailable`);
      }
      return await fn.apply(this.runtimeServices[namespace], args);
    }

    const allowed = SERVICE_NAMESPACE_METHODS[namespace];
    if (!allowed || !allowed.includes(method)) {
      throw new PigException('PIG_FORBIDDEN', `service method ${namespace}.${method} is not whitelisted for plugins`);
    }

    if (namespace === 'provider') {
      if (!hasPermission(manifest, ['network:external', 'llm:*', 'model:*'])) {
        throw new PigException('PIG_FORBIDDEN', `plugin ${pluginId} lacks network:external / llm permission for provider.${method}`);
      }
    } else if (namespace === 'dataCore') {
      const isWrite = method === 'createObject' || method === 'newVersion';
      const ok = isWrite
        ? hasPermission(manifest, ['data:write', 'data:*', 'dataCore:write'])
        : hasPermission(manifest, ['data:read', 'data:write', 'data:*', 'dataCore:read', 'dataCore:write']);
      if (!ok) {
        throw new PigException('PIG_FORBIDDEN', `plugin ${pluginId} lacks ${isWrite ? 'data:write' : 'data:read'} permission for dataCore.${method}`);
      }
    } else if (namespace === 'memory' && method === 'query') {
      if (!hasPermission(manifest, ['memory:read', 'memory:*', 'memory:query'])) {
        throw new PigException('PIG_FORBIDDEN', `plugin ${pluginId} lacks memory:read permission for memory.query`);
      }
    }

    if (namespace === 'gateway') {
      if (!this.gateway || typeof this.gateway.invoke !== 'function') {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'gateway service unavailable');
      }
      const capId = String(args[0] || '');
      const input = args[1] ?? {};
      const opts = { ...((args[2] && typeof args[2] === 'object') ? args[2] : {}), caller };
      return await this.gateway.invoke(capId, input, opts);
    }

    const svc = this.runtimeServices[namespace];
    if (!svc || typeof svc[method] !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `service ${namespace}.${method} is unavailable`);
    }
    if (namespace === 'dataCore' && (method === 'createObject' || method === 'newVersion')) {
      // Force actor/caller identity to this plugin (prevent spoofing another principal).
      const rest = args.slice(2);
      return await svc[method].apply(svc, [args[0], caller, ...rest]);
    }
    // Generic trailing caller context for cores that accept an invocation context (ignored by stubs with fewer params).
    return await svc[method].apply(svc, [...args, { caller }]);
  }

  private explicitAllowedHosts(manifest: PigPluginManifest, pluginId: string): Set<string> {
    const out = new Set<string>();
    const add = (h: unknown) => {
      if (typeof h === 'string' && h.trim()) out.add(h.trim().toLowerCase().replace(/^\[|\]$/g, ''));
    };
    for (const h of manifest.allowedHosts || []) add(h);
    for (const h of manifest.networkHosts || []) add(h);
    if (Array.isArray(manifest.network?.allowedHosts)) {
      for (const h of manifest.network.allowedHosts) add(h);
    }
    const raw = this.readRawConfig(pluginId);
    for (const key of ['allowedHosts', 'networkHosts']) {
      if (Array.isArray(raw[key])) for (const h of raw[key]) add(h);
    }
    return out;
  }

  private async handleProxiedFetch(
    manifest: PigPluginManifest,
    url: string,
    init: Record<string, any>,
    allowLoopbackParam?: boolean,
  ): Promise<Record<string, any>> {
    const pluginId = manifest.pluginId;
    if (!hasPermission(manifest, ['network:external', 'network:internal', 'network:loopback', 'network:*'])) {
      throw new PigException('PIG_FORBIDDEN', `plugin ${pluginId} lacks network permission for ctx.services.fetch`);
    }
    const rawCfg = this.readRawConfig(pluginId);
    const allowLoopback =
      Boolean(allowLoopbackParam) ||
      this.allowLoopbackFetch ||
      rawCfg.allowLoopback === true ||
      manifest.allowLoopback === true ||
      hasPermission(manifest, ['network:loopback']);
    const explicitHosts = this.explicitAllowedHosts(manifest, pluginId);

    const method = String(init.method || 'GET').toUpperCase();
    const safeHeaders: Record<string, string> = {};
    if (init.headers && typeof init.headers === 'object') {
      for (const [k, v] of Object.entries(init.headers)) {
        if (v !== undefined && v !== null && typeof v !== 'function') safeHeaders[k] = String(v);
      }
    }
    let body: any = init.body;
    if (body !== undefined && body !== null && typeof body !== 'string' && !Buffer.isBuffer(body) && !(body instanceof Uint8Array)) {
      if (body instanceof URLSearchParams) body = body.toString();
      else if (typeof body === 'object') {
        body = JSON.stringify(body);
        if (!Object.keys(safeHeaders).some((k) => k.toLowerCase() === 'content-type')) safeHeaders['content-type'] = 'application/json';
      }
    }

    let currentUrl = new URL(String(url));
    const timeoutMs = this.serviceFetchTimeoutMs;
    let lastRes: globalThis.Response | undefined;

    for (let hop = 0; hop <= 4; hop++) {
      if (currentUrl.protocol !== 'http:' && currentUrl.protocol !== 'https:') {
        throw new PigException('PIG_FORBIDDEN', `fetch protocol not allowed: ${currentUrl.protocol}`);
      }
      const host = currentUrl.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      const hostExplicit = explicitHosts.has(host);
      if (isLoopbackHostname(host) && !allowLoopback && !hostExplicit) {
        throw new PigException('PIG_FORBIDDEN', `SSRF guard: loopback fetch blocked for plugin ${pluginId} (${host}) unless opts.allowLoopback / network:loopback is set`);
      }
      if (isLinkLocalHostname(host) && !hostExplicit) {
        throw new PigException('PIG_FORBIDDEN', `SSRF guard: link-local/metadata host blocked (${host})`);
      }
      if (isPrivateHostname(host) && !allowLoopback && !hostExplicit && !this.allowPrivateNetworkFetch) {
        throw new PigException('PIG_FORBIDDEN', `SSRF guard: private network host blocked unless explicitly declared (${host})`);
      }

      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      timer.unref?.();
      try {
        const r = await globalThis.fetch(currentUrl.toString(), {
          method,
          headers: safeHeaders,
          ...(body !== undefined && method !== 'GET' && method !== 'HEAD' ? { body } : {}),
          redirect: 'manual',
          signal: controller.signal,
        });
        lastRes = r;
        if (r.status >= 300 && r.status < 400) {
          const loc = r.headers.get('location');
          if (loc && hop < 4) {
            currentUrl = new URL(loc, currentUrl);
            continue;
          }
        }
        const contentLen = Number(r.headers.get('content-length') || 0);
        const maxBytes = 12 * 1024 * 1024;
        if (contentLen > maxBytes) {
          throw new PigException('PIG_PAYLOAD_TOO_LARGE', `fetch response exceeds ${maxBytes} bytes`);
        }
        const ab = await r.arrayBuffer();
        if (ab.byteLength > maxBytes) {
          throw new PigException('PIG_PAYLOAD_TOO_LARGE', `fetch response exceeds ${maxBytes} bytes`);
        }
        const headersObj: Record<string, string> = {};
        r.headers.forEach((v, k) => { headersObj[k] = v; });
        return {
          ok: r.ok,
          status: r.status,
          statusText: r.statusText,
          url: r.url || currentUrl.toString(),
          redirected: hop > 0,
          headers: headersObj,
          bodyBase64: Buffer.from(ab).toString('base64'),
        };
      } catch (err) {
        if (err instanceof PigException) throw err;
        throw new PigException('PIG_UPSTREAM_ERROR', `plugin fetch failed: ${String((err as Error)?.message || err)}`, { cause: err, retryable: true });
      } finally {
        clearTimeout(timer);
      }
    }
    void lastRes;
    throw new PigException('PIG_UPSTREAM_ERROR', 'too many redirects');
  }

  /** 供诊断/高级调用方在插件子进程内调用模型方法（模型实例仍只活在子进程内）。 */
  async callModelMethod(pluginId: string, ref: string | undefined, method: string, args: unknown[] = []): Promise<unknown> {
    const state = this.active.get(pluginId);
    if (!state || state.stopped) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `plugin ${pluginId} is not enabled`);
    }
    return state.host.callModelMethod(ref, method, args, {
      config: this.resolvePluginConfig(pluginId, state.manifest),
    });
  }

  async startEnabledOnBoot(): Promise<{ ok: boolean; enabled: string[]; failed: Array<{ pluginId: string; error: string }> }> {
    if (this.disposed) this.disposed = false;
    const enabled: string[] = [];
    const failed: Array<{ pluginId: string; error: string }> = [];

    const reg = this.readRegistry();
    for (const [pluginId, entry] of Object.entries(reg.plugins)) {
      if (!entry?.enabled) continue;
      try {
        const r = await this.enable(pluginId, { approvedBy: 'plugin-ecosystem-boot' });
        if (r.ok) enabled.push(pluginId);
        else failed.push({ pluginId, error: r.error || 'enable failed' });
      } catch (err) {
        failed.push({ pluginId, error: String((err as Error)?.message || err) });
      }
    }

    if (fs.existsSync(this.bundledDir)) {
      for (const e of fs.readdirSync(this.bundledDir, { withFileTypes: true })) {
        if (!e.isDirectory() || e.name.startsWith('.')) continue;
        const dir = path.join(this.bundledDir, e.name);
        const loaded = this.loadManifestFromDir(dir);
        if (!loaded.ok || loaded.manifest.defaultEnabled !== true) continue;
        const pid = loaded.manifest.pluginId;
        const cur = this.readRegistry().plugins[pid];
        if (cur && (cur.enabled || enabled.includes(pid))) continue;
        try {
          const r = await this.ensureEnabled(pid, { approvedBy: 'plugin-ecosystem-auto' });
          if (r.ok) {
            if (!enabled.includes(pid)) enabled.push(pid);
          } else {
            failed.push({ pluginId: pid, error: r.error || 'auto-enable failed' });
          }
        } catch (err) {
          failed.push({ pluginId: pid, error: String((err as Error)?.message || err) });
        }
      }
    }
    return { ok: failed.length === 0, enabled, failed };
  }
}

export default PluginEcosystemManager;
