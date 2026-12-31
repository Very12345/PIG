import { ConnectorContractSpecSchema } from './types.js';
import type { ConnectorContractSpec, ConnectorModule, ConnectorResult } from './types.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { PigException } from '@pig/contract';
import {
  buildCapabilityDescriptors,
  collectSpecPermissions,
  computePermissionsDigest,
  extractAllowedHostsFromSpec,
  validateJsonSchema,
} from './utils.js';
import { resolveManifestPosixRlimits } from './posix-rlimits.js';
import { resolveConnectorPlatformRequirements } from './connector-platform-profile.js';
import { TierPConnectorHost } from './tier-p-host.js';
import { SubprocessTierWHost } from './tier-w-subprocess-host.js';
import type { PackageVerifier } from './package-verifier.js';
import { verifyPackageDir } from './package-verifier.js';
import { TIER_P_CHILD_SOURCE } from './tier-p-child.js';

/** Official audited native connector IDs allowed to run in-process (Tier-N) when declared Tier-N. */
export const BUILTIN_OFFICIAL_CONNECTOR_IDS: ReadonlySet<string> = new Set([
  'file-local',
  'schedule-ics',
  'treehole',
  'pkuknow',
  'homework-email',
]);

export interface ConnectorOutcomeInfo {
  connectorId: string;
  opId: string;
  ok: boolean;
  errorCode?: string;
  durationMs: number;
  crashed?: boolean;
}

export interface StagedConnectorRecord {
  connectorId: string;
  proposalId?: string | null;
  manifest: Record<string, any>;
  codeDir: string;
  sourceCodeDir: string;
  version: string;
  staged: true;
  stagedAt: string;
}

export interface AutoApprovalGrant {
  mode: 'policy_whitelist';
  reason: string;
}

const CONNECTOR_MIGRATIONS = [
  {
    version: 7200,
    name: 'connector_core_connectors',
    sql: `CREATE TABLE IF NOT EXISTS connectors (
      connector_id TEXT PRIMARY KEY,
      manifest_json TEXT,
      status TEXT,
      source_tier TEXT,
      version TEXT,
      entry_path TEXT,
      installed_at TEXT
    );`,
  },
];

export interface ConnectorManagerOptions {
  db?: any;
  policy?: any;
  vault?: any;
  gateway?: any;
  events?: any;
  dataCore?: any;
  nodeId?: string;
  connectorsDir?: string;
  registerCapability?: (capabilityId: string, handler: (input: any, ctx?: any) => Promise<ConnectorResult>) => void;
  onOutcome?: (info: ConnectorOutcomeInfo) => void;
  /** Injected PackageVerifier (or compatible object) used for external package verification. */
  packageVerifier?: Pick<PackageVerifier, 'verifyPackageDir'> & { revokedPackages?: Set<string> };
  /** Injected package verification hook; overrides default signature detection. */
  verifyPackage?: (dir: string, manifest?: Record<string, any>) => { ok: boolean; reasons?: string[]; reason?: string } | boolean;
  /** G3 static scan hook; defaults to built-in dangerous-API scan. */
  staticScan?: (codeDir: string, manifest: Record<string, any>) => { ok: boolean; reasons?: string[] } | boolean;
  /** Revoked package/connector/key IDs; matching packages cannot be staged, installed, or loaded. */
  revokedPackages?: Iterable<string>;
  /** Max historical version directories retained on disk (active and previousVersion always kept). Default 3. */
  versionRetention?: number;
  /** Custom error detail sink returning a detailRef (e.g. DataCore Object ref). */
  onErrorDetail?: (detail: Record<string, unknown>) => string | Promise<string>;
}

function defaultStaticScan(codeDir: string, manifest: Record<string, any>): { ok: boolean; reasons?: string[] } {
  const reasons: string[] = [];
  let files: string[] = [];
  try {
    files = fs.readdirSync(codeDir).filter((f) => /\.(mjs|cjs|js)$/i.test(f) && fs.statSync(path.join(codeDir, f)).isFile());
  } catch {
    return { ok: false, reasons: ['G3 静态扫描无法读取 codeDir'] };
  }
  const perms = collectSpecPermissions(manifest).join(' ').toLowerCase();
  const kind = String(manifest.kind ?? '').toLowerCase();
  for (const file of files) {
    const src = fs.readFileSync(path.join(codeDir, file), 'utf8');
    if (/\beval\s*\(/.test(src) || /\bnew\s+Function\s*\(/.test(src)) {
      reasons.push(`G3 静态扫描拒绝 ${file}: 包含 eval / new Function 动态执行`);
    }
    const usesChildProcess = /(?:node:)?child_process/.test(src) && /\b(?:exec|execSync|spawn|spawnSync|fork)\b/.test(src);
    const declaredProcess = kind === 'cli' || manifest.allowChildProcess === true || /process:|exec:|cli:/.test(perms);
    if (usesChildProcess && !declaredProcess) {
      reasons.push(`G3 静态扫描拒绝 ${file}: 声明权限未包含子进程执行但代码裸调 child_process`);
    }
  }
  return { ok: reasons.length === 0, ...(reasons.length ? { reasons } : {}) };
}

function bumpPatchVersion(v: string): string {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v ?? ''));
  if (m) return `${m[1]}.${m[2]}.${Number(m[3]) + 1}`;
  return `${v || '0.1.0'}-1`;
}

function safeContextForChild(ctx: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!ctx || typeof ctx !== 'object') return out;
  for (const k of ['caller', 'taskId', 'allowedRoots']) {
    if (ctx[k] !== undefined && typeof ctx[k] !== 'function') {
      try {
        JSON.stringify(ctx[k]);
        out[k] = ctx[k];
      } catch {
        // non-serializable fields are dropped across process boundary
      }
    }
  }
  return out;
}

export class ConnectorManager {
  readonly opts: ConnectorManagerOptions;
  readonly baseDir: string;
  private modules = new Map<string, ConnectorModule>();
  private nativeModules = new Set<string>();
  private previousModules = new Map<string, ConnectorModule>();
  private previousEntryPaths = new Map<string, string>();
  private versionModules = new Map<string, Map<string, ConnectorModule>>();
  private installedVersionDirs = new Map<string, Map<string, string>>();
  private versionEntryPaths = new Map<string, Map<string, string>>();
  private versionHosts = new Map<string, Map<string, TierPConnectorHost | SubprocessTierWHost>>();
  private stagedRecords = new Map<string, StagedConnectorRecord>();
  private autoUpdateHolds = new Map<string, boolean>();
  private badVersions = new Map<string, Set<string>>();
  private revokedSet = new Set<string>();
  private externalHosts = new Map<string, TierPConnectorHost>();
  private specsOnly = new Map<string, ConnectorContractSpec>();
  private rateBuckets = new Map<string, number[]>();
  private outcomeListener?: (info: ConnectorOutcomeInfo) => void;
  private extraOutcomeListeners = new Set<(info: ConnectorOutcomeInfo) => void>();
  private persistedAttempts = new Map<string, Promise<boolean>>();
  private persistedLoadedAll = false;
  private eventSubs = new Map<string, Array<() => void | Promise<void>>>();
  private childRunnerPath?: string;
  private versionRetention: number;

  constructor(opts: ConnectorManagerOptions = {}) {
    this.opts = opts;
    this.versionRetention = Math.max(1, Math.floor(opts.versionRetention ?? 3));
    this.revokedSet = new Set(opts.revokedPackages ? Array.from(opts.revokedPackages) : []);
    let resolvedBase: string;
    try {
      resolvedBase = path.resolve(opts.connectorsDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-connectors-')));
      fs.mkdirSync(resolvedBase, { recursive: true });
    } catch {
      resolvedBase = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-connectors-'));
    }
    this.baseDir = resolvedBase;
    this.loadAutoUpdateHolds();
    if (typeof opts.onOutcome === 'function') this.extraOutcomeListeners.add(opts.onOutcome);
    if (opts.db) {
      try {
        if (typeof opts.db.migrate === 'function') {
          opts.db.migrate(CONNECTOR_MIGRATIONS);
        } else {
          const raw = opts.db.raw ?? opts.db;
          raw.exec(CONNECTOR_MIGRATIONS[0].sql);
        }
      } catch {
        try {
          const raw = opts.db.raw ?? opts.db;
          raw.exec(CONNECTOR_MIGRATIONS[0].sql);
        } catch {
          // ignore if db not sqlite-like
        }
      }
    }
  }

  private isOfficialBuiltinId(connectorId: string): boolean {
    return BUILTIN_OFFICIAL_CONNECTOR_IDS.has(connectorId);
  }

  registerBuiltinConnector(mod: ConnectorModule): void {
    const parsed = ConnectorContractSpecSchema.parse(mod.spec);
    const spec: ConnectorContractSpec = {
      ...parsed,
      permissionsDigest: parsed.permissionsDigest ?? computePermissionsDigest(parsed),
    } as ConnectorContractSpec;
    this.modules.set(spec.connectorId, { ...mod, spec });
    this.nativeModules.add(spec.connectorId);

    this.registerGatewayCapabilities(spec);

    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        raw
          .prepare(
            `INSERT INTO connectors (connector_id, manifest_json, status, source_tier, version, entry_path, installed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(connector_id) DO UPDATE SET manifest_json=excluded.manifest_json, status=excluded.status, installed_at=excluded.installed_at`,
          )
          .run(
            spec.connectorId,
            JSON.stringify(spec),
            'active',
            (spec as any).trustTier ?? 'Official',
            (spec as any).version ?? '1.0.0',
            `builtin:${spec.connectorId}`,
            new Date().toISOString(),
          );
      } catch {
        // Best-effort persistence.
      }
    }

    try {
      if (this.opts.events && typeof this.opts.events.publish === 'function') {
        this.opts.events.publish({
          type: 'pig.connector.registered',
          source: this.opts.nodeId ?? 'local',
          data: { connectorId: spec.connectorId, ops: spec.operations.map((o) => o.opId) },
        });
      }
    } catch {
      // ignore event bus errors
    }
  }

  registerConnectorModule(mod: ConnectorModule): void {
    this.registerBuiltinConnector(mod);
  }

  registerTierPConnector(spec: ConnectorContractSpec, host: TierPConnectorHost): void {
    host.manifest ??= spec as Record<string, any>;
    host.vault ??= this.opts.vault;
    for (const h of extractAllowedHostsFromSpec(spec)) {
      if (!host.allowedHosts.includes(h)) host.allowedHosts.push(h);
    }
    this.externalHosts.set(spec.connectorId, host);
    this.nativeModules.delete(spec.connectorId);
    const wrapped: ConnectorModule = {
      spec: { ...spec, sandboxTier: 'P' },
      execute: (ctx, opId, input) =>
        host.execute(opId, input, {
          signal: ctx?.signal,
          timeoutMs: ctx?.timeoutMs as number | undefined,
          context: safeContextForChild(ctx),
        }),
    };
    this.modules.set(spec.connectorId, { ...wrapped, spec: { ...spec, sandboxTier: 'P', permissionsDigest: computePermissionsDigest(spec) } as ConnectorContractSpec });
    this.registerGatewayCapabilities(spec);
    this.persistConnectorRow(spec.connectorId, this.modules.get(spec.connectorId)!.spec, 'active', `tierp:${spec.connectorId}`);
  }

  private registerGatewayCapabilities(spec: ConnectorContractSpec): void {
    for (const op of spec.operations) {
      const capabilityId = `connector.${spec.connectorId}.${op.opId}`;
      const handler = (input: any, ctx?: any) => this.executeOp(spec.connectorId, op.opId, input, ctx);
      try {
        if (this.opts.registerCapability) {
          this.opts.registerCapability(capabilityId, handler);
        } else if (this.opts.gateway && typeof this.opts.gateway.registerCapability === 'function') {
          if (typeof this.opts.gateway.hasCapability === 'function' && this.opts.gateway.hasCapability(capabilityId)) {
            continue;
          }
          this.opts.gateway.registerCapability(capabilityId, handler, {
            connectorId: spec.connectorId,
            opId: op.opId,
            riskClass: op.riskClass,
          });
        }
      } catch {
        // Gateway registration is optional and must not break local module registration.
      }
    }
  }

  listConnectors(): ConnectorContractSpec[] {
    const out: ConnectorContractSpec[] = [];
    const seen = new Set<string>();
    for (const m of this.modules.values()) {
      seen.add(m.spec.connectorId);
      out.push({ ...m.spec, autoUpdateHold: this.autoUpdateHolds.get(m.spec.connectorId) === true } as ConnectorContractSpec);
    }
    for (const s of this.specsOnly.values()) {
      if (!seen.has(s.connectorId)) {
        seen.add(s.connectorId);
        out.push({ ...s, autoUpdateHold: this.autoUpdateHolds.get(s.connectorId) === true } as ConnectorContractSpec);
      }
    }
    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        const rows = raw.prepare('SELECT manifest_json FROM connectors').all() as Array<{ manifest_json: string }>;
        for (const r of rows) {
          try {
            const s = JSON.parse(r.manifest_json);
            if (s?.connectorId && !seen.has(s.connectorId)) {
              seen.add(s.connectorId);
              out.push({ ...s, autoUpdateHold: this.autoUpdateHolds.get(s.connectorId) === true } as ConnectorContractSpec);
            }
          } catch {
            // ignore malformed row
          }
        }
      } catch {
        // ignore
      }
    }
    try {
      const instDir = path.join(this.baseDir, 'installed');
      if (fs.existsSync(instDir)) {
        for (const file of fs.readdirSync(instDir)) {
          if (!file.endsWith('.json')) continue;
          try {
            const rec = JSON.parse(fs.readFileSync(path.join(instDir, file), 'utf8'));
            const s = rec?.manifest;
            if (s?.connectorId && !seen.has(s.connectorId)) {
              seen.add(s.connectorId);
              out.push({ ...s, autoUpdateHold: this.autoUpdateHolds.get(s.connectorId) === true } as ConnectorContractSpec);
            }
          } catch {
            // skip malformed pointer
          }
        }
      }
    } catch {
      // installed dir scan best-effort
    }
    return out;
  }

  getSpec(connectorId: string): ConnectorContractSpec | undefined {
    const decorate = (spec: ConnectorContractSpec): ConnectorContractSpec =>
      ({ ...spec, autoUpdateHold: this.autoUpdateHolds.get(connectorId) === true }) as ConnectorContractSpec;
    const m = this.modules.get(connectorId);
    if (m) return decorate(m.spec);
    if (this.specsOnly.has(connectorId)) return decorate(this.specsOnly.get(connectorId)!);
    if (this.opts.db) {
      try {
        const raw = this.opts.db.raw ?? this.opts.db;
        const row = raw.prepare('SELECT manifest_json FROM connectors WHERE connector_id = ?').get(connectorId) as
          | { manifest_json: string }
          | undefined;
        if (row?.manifest_json) return decorate(JSON.parse(row.manifest_json));
      } catch {
        // ignore
      }
    }
    try {
      const p = path.join(this.baseDir, 'installed', `${connectorId}.json`);
      if (fs.existsSync(p)) {
        const rec = JSON.parse(fs.readFileSync(p, 'utf8'));
        if (rec?.manifest) return decorate(rec.manifest);
      }
    } catch {
      // ignore
    }
    return undefined;
  }

  getModule(connectorId: string): ConnectorModule | undefined {
    return this.modules.get(connectorId);
  }

  getActiveVersion(connectorId: string): string | undefined {
    const v = this.modules.get(connectorId)?.spec.version ?? this.getSpec(connectorId)?.version;
    return v !== undefined ? String(v) : undefined;
  }

  // ---------------------------------------------------------------------------
  // Holds & persistence helpers
  // ---------------------------------------------------------------------------

  private autoUpdateHoldFile(): string {
    return path.join(this.baseDir, 'auto-update-holds.json');
  }

  private loadAutoUpdateHolds(): void {
    try {
      const p = this.autoUpdateHoldFile();
      if (!fs.existsSync(p)) return;
      const parsed = JSON.parse(fs.readFileSync(p, 'utf8'));
      if (Array.isArray(parsed)) {
        for (const id of parsed) if (typeof id === 'string') this.autoUpdateHolds.set(id, true);
      } else if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) this.autoUpdateHolds.set(k, v === true);
      }
    } catch {
      // Corrupt hold file -> start with empty map.
    }
  }

  private persistAutoUpdateHolds(): void {
    const obj: Record<string, boolean> = {};
    for (const [k, v] of this.autoUpdateHolds.entries()) if (v) obj[k] = true;
    const file = this.autoUpdateHoldFile();
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  setAutoUpdateHold(connectorId: string, hold: boolean): { ok: true; connectorId: string; autoUpdateHold: boolean } {
    this.autoUpdateHolds.set(connectorId, Boolean(hold));
    this.persistAutoUpdateHolds();
    return { ok: true, connectorId, autoUpdateHold: Boolean(hold) };
  }

  getAutoUpdateHold(connectorId: string): boolean {
    return this.autoUpdateHolds.get(connectorId) === true;
  }

  setOutcomeListener(fn?: (info: ConnectorOutcomeInfo) => void): void {
    this.outcomeListener = typeof fn === 'function' ? fn : undefined;
  }

  addOutcomeListener(fn: (info: ConnectorOutcomeInfo) => void): () => void {
    this.extraOutcomeListeners.add(fn);
    return () => this.extraOutcomeListeners.delete(fn);
  }

  listCapabilityDescriptors(connectorId?: string): Array<ReturnType<typeof buildCapabilityDescriptors>[number]> {
    const out: Array<ReturnType<typeof buildCapabilityDescriptors>[number]> = [];
    const seen = new Set<string>();
    for (const m of this.modules.values()) {
      const cid = m.spec.connectorId;
      if (connectorId && cid !== connectorId) continue;
      seen.add(cid);
      const list = m.listCapabilityDescriptors ? m.listCapabilityDescriptors() : buildCapabilityDescriptors(m.spec);
      for (const d of list) out.push(d);
    }
    for (const s of this.specsOnly.values()) {
      if (connectorId && s.connectorId !== connectorId) continue;
      if (!seen.has(s.connectorId)) {
        for (const d of buildCapabilityDescriptors(s)) out.push(d);
      }
    }
    return out;
  }

  private installedPointerPath(connectorId: string): string {
    return path.join(this.baseDir, 'installed', `${connectorId}.json`);
  }

  private readInstalledPointer(connectorId: string): any | null {
    try {
      const p = this.installedPointerPath(connectorId);
      if (fs.existsSync(p)) return JSON.parse(fs.readFileSync(p, 'utf8'));
    } catch {
      // ignore corrupt pointer
    }
    return null;
  }

  private writeInstalledPointer(rec: Record<string, unknown>): void {
    const dir = path.join(this.baseDir, 'installed');
    fs.mkdirSync(dir, { recursive: true });
    const target = this.installedPointerPath(String(rec.connectorId));
    const tmp = `${target}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec, null, 2), 'utf8');
    fs.renameSync(tmp, target);
  }

  private persistConnectorRow(connectorId: string, spec: ConnectorContractSpec, status: string, entryPath: string, versionOverride?: string): void {
    if (!this.opts.db) return;
    try {
      const raw = this.opts.db.raw ?? this.opts.db;
      const version = versionOverride ?? String(spec.version ?? '0.0.0');
      raw
        .prepare(
          `INSERT INTO connectors (connector_id, manifest_json, status, source_tier, version, entry_path, installed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(connector_id) DO UPDATE SET
             manifest_json=excluded.manifest_json, status=excluded.status, version=excluded.version,
             entry_path=excluded.entry_path, installed_at=excluded.installed_at`,
        )
        .run(
          connectorId,
          JSON.stringify({ ...spec, version }),
          status,
          (spec as any).trustTier ?? 'AI Generated',
          version,
          entryPath,
          new Date().toISOString(),
        );
    } catch {
      // Best-effort DB sync.
    }
  }

  // ---------------------------------------------------------------------------
  // Verification (PackageVerifier + revocation + G3 static scan)
  // ---------------------------------------------------------------------------

  private assertNotRevoked(connectorId: string, manifest: Record<string, any>): void {
    const candidates = [connectorId, manifest?.packageId, manifest?.id, manifest?.keyId].filter(
      (x): x is string => typeof x === 'string' && x.length > 0,
    );
    const verifierRevoked = this.opts.packageVerifier?.revokedPackages;
    const hit = candidates.some((id) => this.revokedSet.has(id) || (verifierRevoked?.has?.(id) ?? false));
    if (hit) {
      throw new PigException('PIG_FORBIDDEN', `连接器包命中撤销列表（revokedPackages），拒绝加载/安装: ${connectorId}`, {
        details: { code: 'PACKAGE_REVOKED', connectorId },
      });
    }
  }

  private hasSignatureArtifacts(codeDir: string, manifest: Record<string, any>): { signed: boolean; checksumsFile: boolean; manifestFile: boolean } {
    let diskManifest: Record<string, any> = {};
    const mfPath = path.join(codeDir, 'manifest.json');
    const manifestFile = fs.existsSync(mfPath);
    if (manifestFile) {
      try { diskManifest = JSON.parse(fs.readFileSync(mfPath, 'utf8')); } catch { diskManifest = {}; }
    }
    const sigFiles = ['signature.sig', 'signature.txt', 'manifest.sig'].some((f) => fs.existsSync(path.join(codeDir, f)));
    const signed = Boolean(
      sigFiles ||
        manifest.signature ||
        manifest.signatureHex ||
        diskManifest.signature ||
        diskManifest.signatureHex,
    );
    return { signed, checksumsFile: fs.existsSync(path.join(codeDir, 'checksums.json')), manifestFile };
  }

  private runPackageVerification(
    codeDir: string,
    connectorId: string,
    manifest: Record<string, any>,
    ctx: { allowUnsigned: boolean },
  ): void {
    this.assertNotRevoked(connectorId, manifest);
    const isBuiltinNative = this.isOfficialBuiltinId(connectorId) && String(manifest.sandboxTier ?? 'N').toUpperCase() === 'N';

    const scanFn = this.opts.staticScan ?? defaultStaticScan;
    const scanRes = scanFn(codeDir, manifest);
    const scanOk = typeof scanRes === 'boolean' ? scanRes : scanRes?.ok === true;
    if (!scanOk) {
      const reasons = typeof scanRes === 'object' && Array.isArray(scanRes?.reasons) ? scanRes.reasons.join('; ') : '静态扫描未通过';
      throw new PigException('PIG_FORBIDDEN', `连接器 ${connectorId} G3 静态扫描未通过: ${reasons}`, {
        details: { code: 'G3_STATIC_SCAN_FAILED', reasons },
      });
    }

    if (isBuiltinNative) return; // 官方内置白名单连接器放行

    if (this.opts.verifyPackage) {
      const r = this.opts.verifyPackage(codeDir, manifest);
      const ok = r === true || (typeof r === 'object' && r !== null && r.ok === true);
      if (!ok) {
        const detail = typeof r === 'object' && r ? r.reason ?? (r.reasons ?? []).join('; ') : 'verifyPackage 返回失败';
        throw new PigException('PIG_FORBIDDEN', `外部连接器包验证未通过，拒绝: ${detail}`, { details: { connectorId, reasons: r } });
      }
      return;
    }

    const { signed, checksumsFile } = this.hasSignatureArtifacts(codeDir, manifest);
    const verifier = this.opts.packageVerifier;
    if (verifier || signed || checksumsFile) {
      const res = verifier
        ? verifier.verifyPackageDir(codeDir)
        : verifyPackageDir(codeDir);
      if (!res || res.ok !== true) {
        throw new PigException(
          'PIG_FORBIDDEN',
          `外部连接器签名校验失败，拒绝: ${(res?.reasons ?? ['verifyPackageDir failed']).join('; ')}`,
          { details: { connectorId, reasons: res?.reasons ?? [] } },
        );
      }
      return;
    }

    if (!ctx.allowUnsigned) {
      throw new PigException('PIG_FORBIDDEN', `外部连接器 ${connectorId} 未签名且无人工/策略批准，拒绝安装`, {
        details: { connectorId },
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Staging, hot install, rollback & persistence reload
  // ---------------------------------------------------------------------------

  stageConnector(
    connectorId: string,
    staged: { proposalId?: string; manifest: any; codeDir: string },
  ): StagedConnectorRecord & { stageDir: string } {
    if (typeof connectorId !== 'string' || !connectorId.trim() || /[\\/]/.test(connectorId) || connectorId === '.' || connectorId === '..') {
      throw new PigException('PIG_INVALID_ARGUMENT', `stageConnector 非法 connectorId: ${String(connectorId)}`);
    }
    const srcDir = path.resolve(String(staged?.codeDir ?? ''));
    if (!srcDir || !fs.existsSync(srcDir) || !fs.statSync(srcDir).isDirectory()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `stageConnector codeDir 不存在或不是目录: ${srcDir}`);
    }
    const manifest = { ...(staged.manifest ?? {}), connectorId: staged.manifest?.connectorId ?? connectorId };
    if (manifest.connectorId !== connectorId) {
      throw new PigException('PIG_INVALID_ARGUMENT', `stageConnector manifest.connectorId (${manifest.connectorId}) 与目标 (${connectorId}) 不一致`);
    }
    if (String(manifest.sandboxTier ?? '').toUpperCase() === 'W' && !this.resolveWasmEntry(srcDir, manifest)) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Tier-W (WASM) 连接器缺少有效 .wasm 二进制入口（拒绝以 JS 冒充 WASM 加载），已拒绝', {
        details: { connectorId, sandboxTier: 'W', code: 'TIER_W_UNSUPPORTED' },
      });
    }

    const ts = Date.now();
    const destDir = path.join(this.baseDir, 'staged', connectorId, `${ts}-${Math.random().toString(36).slice(2, 7)}`);
    fs.mkdirSync(path.dirname(destDir), { recursive: true });
    fs.cpSync(srcDir, destDir, { recursive: true });

    try {
      this.runPackageVerification(destDir, connectorId, manifest, { allowUnsigned: true });
    } catch (err) {
      try { fs.rmSync(destDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }

    const record: StagedConnectorRecord = {
      connectorId,
      proposalId: staged.proposalId ?? null,
      manifest,
      codeDir: destDir,
      sourceCodeDir: srcDir,
      version: String(manifest.version ?? '0.0.0'),
      staged: true,
      stagedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(destDir, 'stage-record.json'), JSON.stringify(record, null, 2), 'utf8');
    fs.writeFileSync(path.join(this.baseDir, 'staged', connectorId, 'latest.json'), JSON.stringify(record, null, 2), 'utf8');
    this.stagedRecords.set(connectorId, record);
    return { ...record, stageDir: destDir };
  }

  listStagedConnectors(): StagedConnectorRecord[] {
    return Array.from(this.stagedRecords.values());
  }

  private getLatestStagedRecord(connectorId: string): StagedConnectorRecord | undefined {
    const inMem = this.stagedRecords.get(connectorId);
    if (inMem && fs.existsSync(inMem.codeDir)) return inMem;
    try {
      const latestFile = path.join(this.baseDir, 'staged', connectorId, 'latest.json');
      if (fs.existsSync(latestFile)) {
        const rec = JSON.parse(fs.readFileSync(latestFile, 'utf8')) as StagedConnectorRecord;
        if (rec?.codeDir && fs.existsSync(rec.codeDir)) {
          this.stagedRecords.set(connectorId, rec);
          return rec;
        }
      }
    } catch {
      // ignore unreadable latest pointer
    }
    return undefined;
  }

  private resolveModuleEntry(codeDir: string, manifest: Record<string, any>): string {
    const candidates = [
      typeof manifest.entry === 'string' ? manifest.entry : undefined,
      typeof manifest.entryFile === 'string' ? manifest.entryFile : undefined,
      typeof manifest.main === 'string' && !/^https?:\/\//i.test(manifest.main) ? manifest.main : undefined,
      'connector.mjs',
      'index.mjs',
      'connector.js',
      'index.js',
    ].filter((x): x is string => typeof x === 'string' && x.length > 0);
    for (const rel of candidates) {
      const full = path.resolve(codeDir, rel);
      const relative = path.relative(path.resolve(codeDir), full);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
    throw new PigException('PIG_NOT_FOUND', `在目录 ${codeDir} 中找不到 connector 入口文件 (connector.mjs/index.mjs)`);
  }

  /** Return absolute path of a real `.wasm` binary entry (with \0asm magic), or null for JS/missing entries. */
  private resolveWasmEntry(codeDir: string, manifest: Record<string, any>): string | null {
    const candidates = [
      typeof manifest.wasmEntry === 'string' ? manifest.wasmEntry : undefined,
      typeof manifest.entry === 'string' && manifest.entry.endsWith('.wasm') ? manifest.entry : undefined,
      typeof manifest.entryFile === 'string' && manifest.entryFile.endsWith('.wasm') ? manifest.entryFile : undefined,
      typeof manifest.main === 'string' && manifest.main.endsWith('.wasm') ? manifest.main : undefined,
      'connector.wasm',
      'module.wasm',
    ].filter((x): x is string => typeof x === 'string' && x.endsWith('.wasm'));
    for (const rel of candidates) {
      const full = path.resolve(codeDir, rel);
      const relative = path.relative(path.resolve(codeDir), full);
      if (relative.startsWith('..') || path.isAbsolute(relative)) continue;
      if (!fs.existsSync(full) || !fs.statSync(full).isFile()) continue;
      const buf = fs.readFileSync(full);
      if (buf.length >= 8 && buf[0] === 0x00 && buf[1] === 0x61 && buf[2] === 0x73 && buf[3] === 0x6d) return full;
    }
    return null;
  }

  private ensureChildRunner(): string {
    if (this.childRunnerPath && fs.existsSync(this.childRunnerPath)) return this.childRunnerPath;
    const dir = path.join(this.baseDir, '.runtime');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'tier-p-child.mjs');
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, TIER_P_CHILD_SOURCE, 'utf8');
    fs.renameSync(tmp, file);
    this.childRunnerPath = file;
    return file;
  }

  private async loadModuleFromDir(
    codeDir: string,
    connectorId: string,
    manifestHint?: Record<string, any>,
  ): Promise<{ module: ConnectorModule; entryPath: string; host?: TierPConnectorHost | SubprocessTierWHost; native: boolean }> {
    let diskManifest: Record<string, any> = {};
    try {
      const mfPath = path.join(codeDir, 'manifest.json');
      if (fs.existsSync(mfPath)) diskManifest = JSON.parse(fs.readFileSync(mfPath, 'utf8'));
    } catch {
      diskManifest = {};
    }
    const mergedHint: Record<string, any> = { ...diskManifest, ...(manifestHint ?? {}), connectorId };
    const declaredTier = String(mergedHint.sandboxTier ?? 'P').toUpperCase();
    this.assertNotRevoked(connectorId, mergedHint);

    if (declaredTier === 'W') {
      const wasmEntry = this.resolveWasmEntry(codeDir, mergedHint);
      if (!wasmEntry) {
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Tier-W 声明的连接器只有 JS 入口而非有效 .wasm 二进制，拒绝加载', {
          details: { connectorId, sandboxTier: 'W', code: 'TIER_W_UNSUPPORTED' },
        });
      }
      const host = new SubprocessTierWHost({
        wasmPath: wasmEntry,
        runnerDir: path.join(this.baseDir, '.runtime'),
        memoryMaxPages: Number(mergedHint.wasmMemoryMaxPages) > 0 ? Number(mergedHint.wasmMemoryMaxPages) : 16,
        allowedHostImports: Array.isArray(mergedHint.allowedHostImports) ? mergedHint.allowedHostImports.map(String) : [],
        kvSnapshot: mergedHint.wasmKvPreload && typeof mergedHint.wasmKvPreload === 'object' ? mergedHint.wasmKvPreload : {},
        maxHostCalls: Number(mergedHint.wasmMaxHostCalls) > 0 ? Number(mergedHint.wasmMaxHostCalls) : 128,
        defaultTimeoutMs: Number(mergedHint.timeoutMsDefault) > 0 ? Number(mergedHint.timeoutMsDefault) : 10_000,
      });
      try {
        await host.init();
        const rawOps = Array.isArray(mergedHint.operations) ? mergedHint.operations : [];
        const operations = rawOps.map((op: any) => ({
          riskClass: 'read_only',
          requiredPermissions: [],
          idempotent: true,
          networkDependency: 'offline_capable',
          timeoutMsDefault: 10_000,
          ...(op && typeof op === 'object' ? op : {}),
        }));
        const parsed = ConnectorContractSpecSchema.parse({
          contractVersion: '1.0',
          kind: 'api',
          platforms: [],
          capabilities: [],
          auth: { authType: 'none', credentialSlots: [] },
          errorTaxonomy: {},
          riskClass: 'read_only',
          networkDependency: 'offline_capable',
          ...mergedHint,
          connectorId,
          sandboxTier: 'W',
          version: String(mergedHint.version ?? '0.1.0'),
          operations,
          events: Array.isArray(mergedHint.events) ? mergedHint.events : [],
        }) as ConnectorContractSpec;
        const spec: ConnectorContractSpec = { ...parsed, sandboxTier: 'W', permissionsDigest: computePermissionsDigest(parsed) } as ConnectorContractSpec;
        const hostForExec = host;
        const timeoutFallback = Number(mergedHint.timeoutMsDefault) > 0 ? Number(mergedHint.timeoutMsDefault) : 10_000;
        const module: ConnectorModule = {
          spec,
          execute: async (ctx, opId, input) => {
            const rawOp = rawOps.find((o: any) => o && o.opId === opId);
            const exportName = String(rawOp?.wasmExport ?? mergedHint.wasmExports?.[opId] ?? mergedHint.wasmExport ?? opId);
            const opDef = spec.operations.find((o) => o.opId === opId);
            const timeoutMs = Number((ctx as any)?.timeoutMs) > 0 ? Number((ctx as any).timeoutMs) : (Number(opDef?.timeoutMsDefault) > 0 ? Number(opDef?.timeoutMsDefault) : timeoutFallback);
            const numericArgs = Array.isArray(input) ? input.map(Number) : Array.isArray(input?.args) ? input.args.map(Number) : [];

            // F-17: Policy/DataCore-governed KV preload (kvRefs: { guestKey: 'pig://...' } read via DataCore ACL) + namespace KV intent target.
            const kvSnapshot: Record<string, string> = { ...(mergedHint.wasmKvPreload && typeof mergedHint.wasmKvPreload === 'object' ? mergedHint.wasmKvPreload : {}) };
            const dataCore = this.opts.dataCore;
            const kvRefs = input && typeof input === 'object' && !Array.isArray(input) && input.kvRefs && typeof input.kvRefs === 'object' ? input.kvRefs as Record<string, unknown> : undefined;
            const preloadedKeys: string[] = [];
            const preloadDenied: string[] = [];
            if (kvRefs && dataCore && typeof dataCore.readObject === 'function') {
              for (const [key, refVal] of Object.entries(kvRefs).slice(0, 32)) {
                if (typeof refVal !== 'string' || !refVal.startsWith('pig://')) { preloadDenied.push(key); continue; }
                try {
                  const r = dataCore.readObject(refVal, { caller: (ctx as any)?.caller ?? 'local-user', verifyAcl: true } as any) as any;
                  const buf = r?.data ?? r?.bytes ?? r?.content;
                  if (buf !== undefined) {
                    kvSnapshot[key] = (Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf)).slice(0, 2048);
                    preloadedKeys.push(key);
                  } else preloadDenied.push(key);
                } catch {
                  // ACL denial or missing object -> never preload into guest (honest denied list reported).
                  preloadDenied.push(key);
                }
              }
            }
            await hostForExec.setKvSnapshot(kvSnapshot);
            const out = await hostForExec.callExport(exportName, numericArgs, { timeoutMs });

            // F-17: guest kv_put writes are ONLY intents in sandbox; persist via Policy + DataCore in parent process when namespace configured.
            const rawWrites = Array.isArray(out.writes) ? out.writes.slice(0, 32) : [];
            const writeResults: Array<{ key: string; applied: boolean; reason?: string }> = [];
            const ns = typeof mergedHint.wasmDataNamespace === 'string' && mergedHint.wasmDataNamespace.trim() ? mergedHint.wasmDataNamespace.trim() : undefined;
            for (const w of rawWrites) {
              const key = String((w as any)?.key ?? '');
              const val = String((w as any)?.value ?? '').slice(0, 2048);
              if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) {
                writeResults.push({ key, applied: false, reason: 'invalid_key' });
                continue;
              }
              if (!ns || !dataCore || typeof dataCore.createObject !== 'function') {
                writeResults.push({ key, applied: false, reason: 'no_wasm_data_namespace_configured' });
                continue;
              }
              // Policy gate on actual DataCore write (outside sandbox, never guest direct write).
              if (this.opts.policy && typeof this.opts.policy.authorize === 'function') {
                try {
                  const authRes: any = await Promise.resolve(this.opts.policy.authorize({
                    principal: { type: 'user', id: String((ctx as any)?.caller?.id ?? (ctx as any)?.caller ?? 'local-user') },
                    action: 'data.put_object',
                    resource: `${ns}/${key}`,
                    riskClass: 'local_write',
                    params: { namespace: ns, key },
                    permitTicket: (ctx as any)?.permitTicket,
                  }));
                  const decision = String(authRes?.decision ?? (authRes?.allowed === true ? 'allow' : 'forbid'));
                  if (decision === 'forbid' || decision === 'deny' || decision === 'reject' || (decision === 'require_approval' && !(ctx as any)?.permitTicket)) {
                    writeResults.push({ key, applied: false, reason: `policy_${decision}` });
                    continue;
                  }
                } catch {
                  writeResults.push({ key, applied: false, reason: 'policy_error_fail_closed' });
                  continue;
                }
              }
              try {
                dataCore.createObject({
                  namespace: ns,
                  logicalPath: `/wasm-kv/${key}.txt`,
                  kind: 'note',
                  data: Buffer.from(val, 'utf8'),
                  mimeType: 'text/plain',
                });
                writeResults.push({ key, applied: true });
              } catch (err) {
                writeResults.push({ key, applied: false, reason: `datacore_error:${String((err as Error)?.message || err).slice(0, 80)}` });
              }
            }

            return {
              ok: true,
              output: {
                value: out.value ?? null,
                hostCalls: out.hostCalls,
                logs: out.logs,
                writes: rawWrites,
                writeResults,
                kvPreloadedKeys: preloadedKeys,
                kvPreloadDenied: preloadDenied,
                childPid: out.childPid,
                pidDistinctFromMain: Number(out.childPid) !== process.pid,
              },
            };
          },
        };
        return { module, entryPath: wasmEntry, host, native: false };
      } catch (err: any) {
        try { await host.close(); } catch { /* ignore */ }
        if (err instanceof PigException && err.code === 'PIG_FORBIDDEN') throw err;
        if (err instanceof PigException && err.code === 'PIG_INVALID_ARGUMENT') throw err;
        throw new PigException('PIG_INVALID_ARGUMENT', `Tier-W WASM 沙箱加载失败: ${String(err?.message || err).slice(0, 300)}`, {
          details: { connectorId, tier: 'W', sandboxTier: 'W' },
        });
      }
    }

    const entryPath = this.resolveModuleEntry(codeDir, mergedHint);
    const isWhitelistedTierN = this.isOfficialBuiltinId(connectorId) && declaredTier === 'N';

    if (!isWhitelistedTierN) {
      // ALL external / non-whitelist connectors run in an isolated Tier-P subprocess.
      // Never import untrusted connector code into the main process, even if it claims Tier-N or opts.approvedBy is set.
      const childScript = this.ensureChildRunner();
      const timeoutMs = Number(mergedHint.timeoutMsDefault) > 0 ? Number(mergedHint.timeoutMsDefault) : 30_000;
      const host = new TierPConnectorHost({
        command: process.execPath,
        args: [childScript, entryPath],
        // Neutral host runtime cwd (never the versionDir itself) so Windows does not lock version dirs for deletion.
        cwd: path.dirname(childScript),
        timeoutMs,
        manifest: { ...mergedHint, sandboxTier: 'P' },
        resourceLimits: resolveManifestPosixRlimits(mergedHint as Record<string, unknown>),
        platformRequirements: resolveConnectorPlatformRequirements(mergedHint as Record<string, unknown>),
        allowedHosts: extractAllowedHostsFromSpec(mergedHint),
        vault: this.opts.vault,
      });
      try {
        const initRes: any = await host.init({ entryPath, manifest: mergedHint }, Math.min(20_000, timeoutMs));
        const rawSpec = initRes?.spec ?? mergedHint;
        if (rawSpec.connectorId && rawSpec.connectorId !== connectorId) {
          throw new Error(`模块 connectorId (${rawSpec.connectorId}) 与目标 (${connectorId}) 不一致`);
        }
        const operations = (Array.isArray(mergedHint.operations) && mergedHint.operations.length > 0
          ? mergedHint.operations
          : Array.isArray(rawSpec.operations) ? rawSpec.operations : []).map((op: any) => ({
          riskClass: 'read_only',
          requiredPermissions: [],
          idempotent: true,
          networkDependency: 'offline_capable',
          timeoutMsDefault: 30_000,
          ...(op && typeof op === 'object' ? op : {}),
        }));
        const normalizedSpec = {
          contractVersion: '1.0',
          kind: 'api',
          platforms: [],
          capabilities: [],
          auth: { authType: 'none', credentialSlots: [] },
          errorTaxonomy: {},
          riskClass: 'read_only',
          networkDependency: 'online_optional',
          ...rawSpec,
          ...mergedHint,
          connectorId,
          sandboxTier: 'P',
          version: String(mergedHint.version ?? rawSpec.version ?? '0.1.0'),
          operations,
          events: Array.isArray(mergedHint.events) ? mergedHint.events : Array.isArray(rawSpec.events) ? rawSpec.events : [],
        };
        const parsed = ConnectorContractSpecSchema.parse(normalizedSpec) as ConnectorContractSpec;
        const spec: ConnectorContractSpec = {
          ...parsed,
          sandboxTier: 'P',
          permissionsDigest: computePermissionsDigest(parsed),
        } as ConnectorContractSpec;
        const hostForExec = host;
        const module: ConnectorModule = {
          spec,
          execute: (ctx, opId, input) => {
            const opDef = spec.operations.find((o) => o.opId === opId);
            const opTimeout = opDef?.timeoutMsDefault ?? timeoutMs;
            return hostForExec.execute(opId, input, {
              timeoutMs: (ctx as any)?.timeoutMs ?? opTimeout,
              signal: ctx?.signal,
              context: safeContextForChild(ctx),
            });
          },
        };
        return { module, entryPath, host, native: false };
      } catch (err: any) {
        try { await host.close(); } catch { /* ignore */ }
        const rawCode = err?.code;
        const code = typeof rawCode === 'string' ? rawCode : 'CONNECTOR_LOAD_FAILED';
        throw new PigException(
          code === 'PIG_INVALID_ARGUMENT' || code === 'PIG_NOT_FOUND' ? code : 'PIG_INVALID_ARGUMENT',
          `Tier-P 连接器子进程加载/初始化失败: ${err?.message ?? String(err)}`,
          { details: { connectorId, tierCode: code, sandboxTier: 'P' } },
        );
      }
    }

    // Whitelisted official Tier-N module load (main-process import restricted to audited builtin IDs).
    const url = `${pathToFileURL(entryPath).href}?pigv=${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const ns: any = await import(url);
    if (!ns || typeof ns !== 'object') {
      throw new PigException('PIG_INVALID_ARGUMENT', `无法从 ${entryPath} 加载 ESM 模块导出`);
    }

    let factoryInstance: any = undefined;
    if (typeof ns.createConnector === 'function') {
      factoryInstance = await ns.createConnector(mergedHint);
      if (!factoryInstance || typeof factoryInstance.execute !== 'function') {
        throw new PigException('PIG_INVALID_ARGUMENT', 'createConnector() 返回值必须包含 execute 方法');
      }
    }

    const defaultObj = ns.default && typeof ns.default === 'object' ? ns.default : undefined;
    const rawSpec = factoryInstance?.spec ?? ns.manifest ?? ns.spec ?? defaultObj?.spec ?? mergedHint;
    if (!rawSpec || typeof rawSpec !== 'object') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'connector 模块缺少 manifest/spec 且未提供 staged manifest');
    }
    if (rawSpec.connectorId && rawSpec.connectorId !== connectorId) {
      throw new PigException('PIG_INVALID_ARGUMENT', `connector 模块 connectorId (${rawSpec.connectorId}) 与目标 (${connectorId}) 不一致`);
    }
    const normalizedSpec = {
      contractVersion: '1.0',
      kind: 'api',
      platforms: [],
      capabilities: [],
      auth: { authType: 'none', credentialSlots: [] },
      events: [],
      errorTaxonomy: {},
      riskClass: 'read_only',
      networkDependency: 'online_optional',
      ...rawSpec,
      ...mergedHint,
      connectorId,
      sandboxTier: 'N',
      version: String(mergedHint.version ?? rawSpec.version ?? '0.1.0'),
      operations: (Array.isArray(rawSpec.operations) ? rawSpec.operations : Array.isArray(mergedHint.operations) ? mergedHint.operations : []).map(
        (op: any) => ({
          riskClass: 'read_only',
          requiredPermissions: [],
          idempotent: true,
          networkDependency: 'offline_capable',
          timeoutMsDefault: 30_000,
          ...op,
        }),
      ),
    };
    const parsed = ConnectorContractSpecSchema.parse(normalizedSpec) as ConnectorContractSpec;
    const spec: ConnectorContractSpec = {
      ...parsed,
      sandboxTier: 'N',
      permissionsDigest: computePermissionsDigest(parsed),
    } as ConnectorContractSpec;

    const execOp = ns.executeOp ?? defaultObj?.executeOp;
    const execFn = ns.execute ?? defaultObj?.execute ?? (typeof ns.default === 'function' ? ns.default : undefined);
    const runFn = ns.run ?? defaultObj?.run;
    if (!factoryInstance && typeof execOp !== 'function' && typeof execFn !== 'function' && typeof runFn !== 'function') {
      throw new PigException('PIG_INVALID_ARGUMENT', `模块 ${entryPath} 未导出可执行入口`);
    }

    const normalizeResult = (r: any): ConnectorResult => {
      if (r && typeof r === 'object' && typeof r.ok === 'boolean') return r as ConnectorResult;
      return { ok: true, output: r, meta: { untrustedContent: true, fetchedAt: new Date().toISOString() } };
    };

    const execute = async (ctx: any, opId: string, input: any): Promise<ConnectorResult> => {
      let out: any;
      if (factoryInstance) {
        out = await factoryInstance.execute(ctx, opId, input);
      } else if (typeof execOp === 'function') {
        out = await execOp(opId, input, ctx);
      } else if (typeof execFn === 'function') {
        out = execFn.length >= 3 ? await execFn(ctx, opId, input) : await execFn(opId, input, ctx);
      } else {
        out = await runFn(input, ctx, opId);
      }
      return normalizeResult(out);
    };

    const module: ConnectorModule = { spec, execute };
    return { module, entryPath, native: true };
  }

  private registerLoadedVersion(
    connectorId: string,
    version: string,
    mod: ConnectorModule,
    versionDir: string,
    entryPath: string,
    host?: TierPConnectorHost | SubprocessTierWHost,
    native = false,
  ): void {
    if (!this.versionModules.has(connectorId)) this.versionModules.set(connectorId, new Map());
    this.versionModules.get(connectorId)!.set(version, mod);
    if (!this.installedVersionDirs.has(connectorId)) this.installedVersionDirs.set(connectorId, new Map());
    this.installedVersionDirs.get(connectorId)!.set(version, versionDir);
    if (!this.versionEntryPaths.has(connectorId)) this.versionEntryPaths.set(connectorId, new Map());
    this.versionEntryPaths.get(connectorId)!.set(version, entryPath);
    if (host) {
      if (!this.versionHosts.has(connectorId)) this.versionHosts.set(connectorId, new Map());
      this.versionHosts.get(connectorId)!.set(version, host);
    }
    if (native) this.nativeModules.add(connectorId);
    else this.nativeModules.delete(connectorId);
  }

  async installStagedConnector(
    connectorId: string,
    opts?: { approvedBy?: string; autoApproval?: AutoApprovalGrant; clearAutoUpdateHold?: boolean },
  ): Promise<{ ok: true; connectorId: string; activeVersion: string; previousVersion: string | null; entryPath: string }> {
    const staged = this.getLatestStagedRecord(connectorId);
    if (!staged) {
      throw new PigException('PIG_NOT_FOUND', `没有已 staged 的连接器: ${connectorId}`);
    }
    const approvedBy = typeof opts?.approvedBy === 'string' && opts.approvedBy.trim() ? opts.approvedBy.trim() : undefined;
    const autoApproval = opts?.autoApproval?.mode === 'policy_whitelist' ? opts.autoApproval : undefined;
    const declaredTier = String(staged.manifest.sandboxTier ?? '').toUpperCase();

    if (declaredTier === 'W' && !this.resolveWasmEntry(staged.codeDir, staged.manifest)) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Tier-W 声明的连接器缺少有效 .wasm 二进制入口，不支持安装/执行', {
        details: { connectorId, code: 'TIER_W_UNSUPPORTED' },
      });
    }

    // Signature / PackageVerifier / revocation / G3 static scan chain (throws PIG_FORBIDDEN on failure).
    this.runPackageVerification(staged.codeDir, connectorId, staged.manifest, {
      allowUnsigned: Boolean(approvedBy || autoApproval),
    });

    const oldSpec = this.getSpec(connectorId);
    const oldPerms = new Set(oldSpec ? collectSpecPermissions(oldSpec) : []);
    const earlyNewPerms = collectSpecPermissions(staged.manifest);
    const earlyAdded = earlyNewPerms.filter((p) => !oldPerms.has(p));

    if (!approvedBy && !autoApproval) {
      if (earlyAdded.length > 0) {
        throw new PigException(
          'PIG_FORBIDDEN',
          `安装连接器 ${connectorId} 存在未批准的新增权限: ${earlyAdded.join(', ')}`,
          { details: { addedPermissions: earlyAdded } },
        );
      }
      if (declaredTier === 'P' || !(this.isOfficialBuiltinId(connectorId) && declaredTier === 'N')) {
        throw new PigException('PIG_FORBIDDEN', '外部/Tier-P 连接器必须人工批准（approvedBy）后安装', {
          details: { connectorId, sandboxTier: declaredTier || 'P' },
        });
      }
    }

    // Reserve a brand-new immutable version directory (NEVER rmSync an existing version dir).
    const versionsRoot = path.join(this.baseDir, 'versions', connectorId);
    fs.mkdirSync(versionsRoot, { recursive: true });
    let version = String(staged.manifest.version ?? staged.version ?? '0.0.0');
    if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version) || version.includes('..')) {
      throw new PigException('PIG_INVALID_ARGUMENT', `非法连接器版本号: ${version}`);
    }
    const existedBefore = new Set<string>();
    for (const d of fs.readdirSync(versionsRoot)) existedBefore.add(d);
    let versionDir = path.join(versionsRoot, version);
    let guard = 0;
    while (fs.existsSync(versionDir) || existedBefore.has(version)) {
      version = bumpPatchVersion(version);
      versionDir = path.join(versionsRoot, version);
      if (++guard > 1000) throw new PigException('PIG_PRECONDITION_FAILED', '无法分配不冲突的版本目录');
    }

    const tmpVersionDir = path.join(versionsRoot, `.tmp-${version}-${process.pid}-${Date.now()}`);
    fs.cpSync(staged.codeDir, tmpVersionDir, { recursive: true, filter: (src) => path.basename(src) !== 'stage-record.json' });
    fs.renameSync(tmpVersionDir, versionDir);

    let loaded: { module: ConnectorModule; entryPath: string; host?: TierPConnectorHost | SubprocessTierWHost; native: boolean };
    try {
      // Load & initialize from immutable versionDir (child process for external/P, main import only for whitelisted N).
      loaded = await this.loadModuleFromDir(versionDir, connectorId, { ...staged.manifest, version });
    } catch (err) {
      try { fs.rmSync(versionDir, { recursive: true, force: true }); } catch { /* ignore */ }
      throw err;
    }

    const nextModule = loaded.module;
    const realOldDigest = oldSpec ? computePermissionsDigest(oldSpec) : undefined;
    const realNewDigest = computePermissionsDigest(nextModule.spec);
    const digestUnchanged = realOldDigest !== undefined && realOldDigest === realNewDigest;
    const addedPermissions = collectSpecPermissions(nextModule.spec).filter((p) => !oldPerms.has(p));

    if (autoApproval && !approvedBy) {
      // Structured policy whitelist auto-approval: ONLY when real permissions & baseUrl digest unchanged and no added perms.
      if (oldSpec && (!digestUnchanged || addedPermissions.length > 0)) {
        try { fs.rmSync(versionDir, { recursive: true, force: true }); } catch { /* ignore */ }
        if (loaded.host) { try { await loaded.host.close(); } catch { /* ignore */ } }
        throw new PigException(
          'PIG_FORBIDDEN',
          'policy_whitelist 自动批准仅限权限与域名完全不变的低风险补丁（检测到权限 Digest 或权限集变化）',
          { details: { connectorId, addedPermissions, permissionsChanged: !digestUnchanged } },
        );
      }
    } else if (!approvedBy && !autoApproval) {
      if (addedPermissions.length > 0 || !loaded.native) {
        try { fs.rmSync(versionDir, { recursive: true, force: true }); } catch { /* ignore */ }
        if (loaded.host) { try { await loaded.host.close(); } catch { /* ignore */ } }
        throw new PigException('PIG_FORBIDDEN', '未批准权限或外部 Tier-P 模块拒绝无主批准安装', { details: { addedPermissions } });
      }
    }

    const prevMod = this.modules.get(connectorId);
    const prevVersion = prevMod?.spec.version ? String(prevMod.spec.version) : null;
    if (prevMod) {
      this.previousModules.set(connectorId, prevMod);
      if (prevVersion) {
        const prevEntry = this.findEntryForVersion(connectorId, prevVersion) ?? undefined;
        if (prevEntry) this.previousEntryPaths.set(connectorId, prevEntry);
      }
    }
    this.registerLoadedVersion(connectorId, version, nextModule, versionDir, loaded.entryPath, loaded.host, loaded.native);
    this.modules.set(connectorId, nextModule);
    this.specsOnly.set(connectorId, nextModule.spec);
    this.registerGatewayCapabilities(nextModule.spec);

    // Hold is NOT unconditionally cleared: only explicit human install or explicit clearAutoUpdateHold on a non-bad version.
    const knownBad = this.badVersions.get(connectorId)?.has(version) === true;
    const shouldClearHold = (Boolean(approvedBy) || opts?.clearAutoUpdateHold === true) && !knownBad && !autoApproval;
    if (shouldClearHold) this.setAutoUpdateHold(connectorId, false);

    try {
      this.writeInstalledPointer({
        connectorId,
        activeVersion: version,
        entryPath: loaded.entryPath,
        codeDir: versionDir,
        manifest: nextModule.spec,
        updatedAt: new Date().toISOString(),
      });
    } catch {
      // Pointer metadata best-effort; in-memory module map already active.
    }

    this.persistConnectorRow(connectorId, nextModule.spec, 'active', loaded.entryPath, version);
    await this.pruneVersionDirs(connectorId, new Set([version, prevVersion ?? ''].filter(Boolean) as string[]));

    try {
      this.opts.events?.publish?.({
        type: 'pig.connector.hot_swapped',
        source: this.opts.nodeId ?? 'local',
        data: { connectorId, activeVersion: version, previousVersion: prevVersion },
      });
    } catch {
      // Event bus notification best-effort.
    }

    return {
      ok: true,
      connectorId,
      activeVersion: version,
      previousVersion: prevVersion,
      entryPath: loaded.entryPath,
    };
  }

  private findEntryForVersion(connectorId: string, version: string): string | undefined {
    const known = this.versionEntryPaths.get(connectorId)?.get(version);
    if (known && fs.existsSync(known)) return known;
    const dir = this.installedVersionDirs.get(connectorId)?.get(version) ?? path.join(this.baseDir, 'versions', connectorId, version);
    if (!fs.existsSync(dir)) return undefined;
    try {
      return this.resolveModuleEntry(dir, this.modules.get(connectorId)?.spec as any ?? {});
    } catch {
      return undefined;
    }
  }

  private async pruneVersionDirs(connectorId: string, protectedVersions: Set<string>): Promise<void> {
    try {
      const root = path.join(this.baseDir, 'versions', connectorId);
      if (!fs.existsSync(root)) return;
      const keep = new Set(protectedVersions);
      const prevVer = this.previousModules.get(connectorId)?.spec.version;
      if (prevVer !== undefined) keep.add(String(prevVer));
      const dirs = fs
        .readdirSync(root)
        .filter((v) => !v.startsWith('.') && fs.statSync(path.join(root, v)).isDirectory())
        .sort((a, b) => {
          const diff = fs.statSync(path.join(root, b)).mtimeMs - fs.statSync(path.join(root, a)).mtimeMs;
          return diff !== 0 ? diff : b.localeCompare(a);
        });
      let keptCount = dirs.filter((v) => keep.has(v)).length;
      for (const v of dirs) {
        if (keep.has(v)) continue;
        if (keptCount < this.versionRetention) {
          keptCount++;
          continue;
        }
        const host = this.versionHosts.get(connectorId)?.get(v);
        if (host) {
          this.versionHosts.get(connectorId)?.delete(v);
          try { await host.close(); } catch { /* ignore */ }
        }
        this.versionModules.get(connectorId)?.delete(v);
        this.installedVersionDirs.get(connectorId)?.delete(v);
        this.versionEntryPaths.get(connectorId)?.delete(v);
        const dirPath = path.join(root, v);
        try { fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 }); } catch { /* best-effort */ }
      }
    } catch {
      // pruning best-effort
    }
  }

  rollbackConnector(connectorId: string, toVersion?: string): any {
    const current = this.modules.get(connectorId);
    const currentVersion = current?.spec?.version ? String(current.spec.version) : undefined;
    this.setAutoUpdateHold(connectorId, true);
    if (currentVersion) {
      if (!this.badVersions.has(connectorId)) this.badVersions.set(connectorId, new Set());
      this.badVersions.get(connectorId)!.add(currentVersion);
    }

    const switchTo = (target: ConnectorModule, mode: string, codeDir?: string, entryPath?: string) => {
      const prevBefore = this.modules.get(connectorId);
      this.modules.set(connectorId, target);
      if (prevBefore && prevBefore !== target) {
        this.previousModules.set(connectorId, prevBefore);
        if (prevBefore.spec.version !== undefined) {
          const pv = String(prevBefore.spec.version);
          this.previousEntryPaths.set(connectorId, entryPath ?? this.findEntryForVersion(connectorId, pv) ?? '');
        }
      }
      this.specsOnly.set(connectorId, target.spec);
      this.registerGatewayCapabilities(target.spec);
      const activeVersion = String(target.spec.version ?? '0.0.0');
      const resolvedCodeDir = codeDir ?? this.installedVersionDirs.get(connectorId)?.get(activeVersion);
      const resolvedEntry =
        entryPath ??
        (activeVersion ? this.versionEntryPaths.get(connectorId)?.get(activeVersion) : undefined) ??
        this.findEntryForVersion(connectorId, activeVersion) ??
        (typeof (target.spec as any).entry === 'string' ? String((target.spec as any).entry) : '');
      try {
        this.writeInstalledPointer({
          connectorId,
          activeVersion,
          entryPath: resolvedEntry,
          ...(resolvedCodeDir ? { codeDir: resolvedCodeDir } : {}),
          manifest: target.spec,
          updatedAt: new Date().toISOString(),
        });
      } catch {
        // best-effort pointer write
      }
      this.persistConnectorRow(connectorId, target.spec, 'active', resolvedEntry, activeVersion);
      return {
        ok: true,
        connectorId,
        activeVersion,
        rolledBackTo: activeVersion,
        autoUpdateHold: true,
        mode,
        ...(resolvedCodeDir ? { codeDir: resolvedCodeDir } : {}),
      };
    };

    if (toVersion && toVersion !== currentVersion) {
      const memVersion = this.versionModules.get(connectorId)?.get(toVersion);
      if (memVersion) {
        const vDir = this.installedVersionDirs.get(connectorId)?.get(toVersion);
        const vEntry = this.versionEntryPaths.get(connectorId)?.get(toVersion);
        return switchTo(memVersion, 'version_history', vDir, vEntry);
      }
      const dirMap = this.installedVersionDirs.get(connectorId);
      const targetDir = dirMap?.get(toVersion) ?? path.join(this.baseDir, 'versions', connectorId, toVersion);
      if (fs.existsSync(targetDir) && fs.statSync(targetDir).isDirectory()) {
        return this.loadModuleFromDir(targetDir, connectorId, { ...(current?.spec as any), sandboxTier: (current?.spec as any)?.sandboxTier, version: toVersion })
          .then(({ module: loaded, entryPath, host, native }) => {
            this.registerLoadedVersion(connectorId, toVersion, loaded, targetDir, entryPath, host, native);
            return switchTo(loaded, 'version_reload', targetDir, entryPath);
          })
          .catch((err: any) => ({
            ok: false,
            connectorId,
            error: err?.message ?? String(err),
            autoUpdateHold: true,
          }));
      }
    }

    const prev = this.previousModules.get(connectorId);
    if (prev && (!toVersion || String(prev.spec.version) !== currentVersion)) {
      return switchTo(prev, 'in_memory_previous', prev.spec.version ? this.installedVersionDirs.get(connectorId)?.get(String(prev.spec.version)) : undefined);
    }
    return {
      ok: false,
      connectorId,
      error: 'previous_module_not_found',
      message: `连接器 ${connectorId} 没有可回退的 previous 模块句柄${toVersion ? `，且版本 ${toVersion} 目录不存在` : ''}`,
      autoUpdateHold: true,
    };
  }

  /**
   * Reload hot-installed connectors from persisted installed/<id>.json metadata.
   * Safe to call multiple times; ensures active module version matches installed/<id>.json.
   */
  async loadPersisted(): Promise<{ ok: boolean; loaded: string[]; errors: Array<{ connectorId: string; error: string }> }> {
    const loaded: string[] = [];
    const errors: Array<{ connectorId: string; error: string }> = [];
    const instDir = path.join(this.baseDir, 'installed');
    let files: string[] = [];
    try {
      files = fs.existsSync(instDir) ? fs.readdirSync(instDir).filter((f) => f.endsWith('.json')) : [];
    } catch {
      files = [];
    }
    for (const f of files) {
      const cidGuess = f.slice(0, -5);
      try {
        const rec = JSON.parse(fs.readFileSync(path.join(instDir, f), 'utf8'));
        const connectorId = String(rec?.connectorId ?? cidGuess);
        const activeVersion = String(rec?.activeVersion ?? rec?.manifest?.version ?? '');
        if (!connectorId || !activeVersion) continue;
        const existing = this.modules.get(connectorId);
        if (existing && String(existing.spec.version) === activeVersion) {
          loaded.push(connectorId);
          continue;
        }
        const ok = await this.loadPersistedOne(connectorId, rec);
        if (ok) loaded.push(connectorId);
      } catch (err: any) {
        errors.push({ connectorId: cidGuess, error: err?.message ?? String(err) });
      }
    }
    this.persistedLoadedAll = true;
    return { ok: errors.length === 0, loaded, errors };
  }

  async init(): Promise<{ ok: boolean; loaded: string[]; errors: Array<{ connectorId: string; error: string }> }> {
    return this.loadPersisted();
  }

  private async loadPersistedOne(connectorId: string, recOverride?: any): Promise<boolean> {
    const rec = recOverride ?? this.readInstalledPointer(connectorId);
    if (!rec) return false;
    const activeVersion = String(rec.activeVersion ?? rec.manifest?.version ?? '');
    if (!activeVersion) return false;
    const versionDirCandidate = path.join(this.baseDir, 'versions', connectorId, activeVersion);
    const codeDir = fs.existsSync(versionDirCandidate)
      ? versionDirCandidate
      : typeof rec.codeDir === 'string' && fs.existsSync(rec.codeDir)
        ? rec.codeDir
        : typeof rec.entryPath === 'string' && fs.existsSync(path.dirname(rec.entryPath))
          ? path.dirname(rec.entryPath)
          : undefined;
    if (!codeDir) return false;
    const manifestHint = { ...(rec.manifest ?? {}), version: activeVersion };
    if (!manifestHint.sandboxTier) manifestHint.sandboxTier = 'P';
    this.runPackageVerification(codeDir, connectorId, manifestHint, { allowUnsigned: true });
    const { module: mod, entryPath, host, native } = await this.loadModuleFromDir(codeDir, connectorId, manifestHint);
    this.registerLoadedVersion(connectorId, activeVersion, mod, codeDir, entryPath, host, native);
    this.modules.set(connectorId, mod);
    this.specsOnly.set(connectorId, mod.spec);
    this.registerGatewayCapabilities(mod.spec);
    this.persistConnectorRow(connectorId, mod.spec, 'active', entryPath, activeVersion);
    return true;
  }

  private async ensurePersistedLoaded(connectorId: string): Promise<boolean> {
    if (this.modules.has(connectorId)) return true;
    if (this.nativeModules.has(connectorId)) return false;
    const inflight = this.persistedAttempts.get(connectorId);
    if (inflight) return inflight;
    const p = (async () => {
      try {
        return await this.loadPersistedOne(connectorId);
      } catch {
        return false;
      } finally {
        // Keep failed attempt cached briefly? Allow retry on next call only if pointer exists and version differs; simple dedupe for process lifetime.
      }
    })();
    this.persistedAttempts.set(connectorId, p);
    return p;
  }

  // ---------------------------------------------------------------------------
  // Events lifecycle (poll interval / subscribe) with bounded cleanup
  // ---------------------------------------------------------------------------

  async startEvents(
    target?: string | { connectorId?: string; onEvent?: (ev: any) => void },
    onEventArg?: (ev: any) => void,
  ): Promise<{ ok: boolean; started: string[]; skipped: string[] }> {
    const connectorId = typeof target === 'string' ? target : target?.connectorId;
    const onEvent = typeof target === 'object' && target?.onEvent ? target.onEvent : onEventArg;
    if (connectorId && !this.modules.has(connectorId)) {
      await this.ensurePersistedLoaded(connectorId);
    }
    const modules = connectorId
      ? ([this.modules.get(connectorId)].filter(Boolean) as ConnectorModule[])
      : Array.from(this.modules.values());
    const started: string[] = [];
    const skipped: string[] = [];

    for (const mod of modules) {
      const cid = mod.spec.connectorId;
      const events = mod.spec.events ?? [];
      if (events.length === 0 || this.eventSubs.has(cid)) {
        skipped.push(cid);
        continue;
      }
      const cleanups: Array<() => void | Promise<void>> = [];
      const emit = (ev: any) => {
        const envelope = {
          type: ev?.type ?? 'connector.event',
          source: `connector:${cid}`,
          data: ev?.payload !== undefined ? ev.payload : ev,
        };
        try { onEvent?.(envelope); } catch { /* ignore */ }
        try { this.opts.events?.publish?.(envelope); } catch { /* ignore */ }
      };

      for (const ev of events) {
        const p = ev.pollIntervalMs as any;
        const intervalMs =
          typeof p === 'number' ? p : p && typeof p === 'object' ? Number(p.default ?? p.min) : ev.delivery === 'poll' ? 60_000 : undefined;
        if (ev.delivery === 'poll' || intervalMs !== undefined) {
          if (!Number.isFinite(intervalMs) || (intervalMs as number) <= 0) continue;
          const pollOpId =
            (ev as any).pollOpId ??
            (mod.spec.operations.some((o) => o.opId === ev.eventSourceId) ? ev.eventSourceId : undefined) ??
            mod.spec.operations.find((o) => ['poll', 'fetch_latest', 'list_items'].includes(o.opId))?.opId ??
            mod.spec.operations[0]?.opId;
          let busy = false;
          const timer = setInterval(() => {
            if (busy) return;
            busy = true;
            void (async () => {
              try {
                if (pollOpId) {
                  const r = await this.executeOp(cid, pollOpId, {}, { caller: 'connector-event-poll' });
                  if (r.ok) emit({ type: ev.eventType, eventSourceId: ev.eventSourceId, payload: r.output });
                }
              } catch {
                // polling errors are reported via normal executeOp outcome listeners
              } finally {
                busy = false;
              }
            })();
          }, intervalMs as number);
          timer.unref?.();
          cleanups.push(() => clearInterval(timer));
        }

        if (typeof mod.subscribe === 'function' && ev.delivery !== 'poll') {
          try {
            const handle = await Promise.resolve(
              (mod.subscribe as any)({ caller: 'connector-subscribe' }, ev.eventSourceId, undefined, (payload: unknown) =>
                emit({ type: ev.eventType, eventSourceId: ev.eventSourceId, payload }),
              ),
            );
            if (typeof handle === 'function') cleanups.push(handle as () => void);
            else if (handle && typeof handle === 'object') {
              const h = handle as any;
              if (typeof h.unsubscribe === 'function') cleanups.push(() => h.unsubscribe());
              else if (typeof h.stop === 'function') cleanups.push(() => h.stop());
              else if (typeof h.close === 'function') cleanups.push(() => h.close());
            }
          } catch {
            // subscribe unsupported by this connector runtime -> skip cleanly
          }
        }
      }

      if (cleanups.length > 0) {
        this.eventSubs.set(cid, cleanups);
        started.push(cid);
      } else {
        skipped.push(cid);
      }
    }
    return { ok: true, started, skipped };
  }

  async stopEvents(target?: string | { connectorId?: string }): Promise<{ ok: boolean; stopped: string[] }> {
    const connectorId = typeof target === 'string' ? target : target?.connectorId;
    const keys = connectorId ? [connectorId] : Array.from(this.eventSubs.keys());
    const stopped: string[] = [];
    for (const k of keys) {
      const cleanups = this.eventSubs.get(k);
      if (!cleanups) continue;
      for (const fn of cleanups) {
        try { await fn(); } catch { /* ignore cleanup errors */ }
      }
      this.eventSubs.delete(k);
      stopped.push(k);
    }
    return { ok: true, stopped };
  }

  // ---------------------------------------------------------------------------
  // Execution, rate limit, JSON Schema validation & error detailRef
  // ---------------------------------------------------------------------------

  private checkRateLimit(connectorId: string, op: { opId: string; rateLimit?: any }): { limited: boolean; retryAfterMs?: number } {
    const rl = op.rateLimit;
    if (!rl || typeof rl !== 'object') return { limited: false };
    const rawLimit = rl.maxCalls ?? rl.limit ?? rl.maxRequests ?? rl.requests ?? rl.maxPerWindow;
    if (rawLimit === undefined || rawLimit === null) return { limited: false }; // only unconfigured means unlimited
    const limit = Number(rawLimit);
    const windowMs = Number(rl.windowMs ?? rl.window ?? 0);
    if (!Number.isFinite(limit) || limit < 0) return { limited: false };
    if (!Number.isFinite(windowMs) || windowMs <= 0) {
      // Non-positive window with limit=0 still blocks; otherwise misconfigured window does not silently disable explicit 0 cap.
      return limit === 0 ? { limited: true, retryAfterMs: 1000 } : { limited: false };
    }
    if (limit === 0) {
      return { limited: true, retryAfterMs: windowMs };
    }
    const key = `${connectorId}:${op.opId}`;
    const now = Date.now();
    const arr = (this.rateBuckets.get(key) ?? []).filter((ts) => now - ts < windowMs);
    if (arr.length >= limit) {
      const oldest = arr[0] ?? now;
      return { limited: true, retryAfterMs: Math.max(1, windowMs - (now - oldest)) };
    }
    arr.push(now);
    this.rateBuckets.set(key, arr);
    return { limited: false };
  }

  private async storeErrorDetail(detail: Record<string, unknown>): Promise<string | undefined> {
    try {
      if (this.opts.onErrorDetail) return await this.opts.onErrorDetail(detail);
      const dir = path.join(this.baseDir, 'error-details');
      fs.mkdirSync(dir, { recursive: true });
      const name = `err-${Date.now()}-${Math.random().toString(36).slice(2, 8)}.json`;
      fs.writeFileSync(path.join(dir, name), JSON.stringify(detail, null, 2), 'utf8');
      return pathToFileURL(path.join(dir, name)).href;
    } catch {
      return undefined;
    }
  }

  async executeOp(
    connectorId: string,
    opId: string,
    input: any,
    ctx?: {
      signal?: AbortSignal;
      caller?: unknown;
      principalToken?: string;
      permitTicket?: string;
      taskId?: string;
      [key: string]: unknown;
    },
  ): Promise<ConnectorResult> {
    const startedAt = Date.now();
    let result: ConnectorResult;
    try {
      result = await this.executeOpInternal(connectorId, opId, input, ctx);
    } catch (err: any) {
      const code = typeof err?.code === 'string' && err.code ? err.code : 'UPSTREAM_ERROR';
      const crashed = err?.crashed === true || code === 'TIER_P_CRASHED' || code === 'TIER_P_TIMEOUT';
      result = {
        ok: false,
        error: {
          code,
          retryable: typeof err?.retryable === 'boolean' ? err.retryable : !crashed,
          messageSafe: code === 'UPSTREAM_ERROR' ? '连接器执行异常' : String(err?.messageSafe ?? err?.message ?? '连接器执行异常').slice(0, 200),
          ...(crashed ? { crashed: true } : {}),
          ...(typeof err?.uncertainOutcome === 'boolean' ? { uncertainOutcome: err.uncertainOutcome } : {}),
        },
      };
    }
    const isCrashCode =
      result.ok === false &&
      (result.error.crashed === true ||
        (!/ABORT|CANCEL/i.test(result.error.code) && /TIER_P_CRASHED|CRASH|SUBPROCESS_EXIT|PROCESS_EXIT|TIER_P_TIMEOUT|TIMEOUT/i.test(result.error.code)));
    const info: ConnectorOutcomeInfo = {
      connectorId,
      opId,
      ok: result.ok === true,
      ...(result.ok === false ? { errorCode: result.error.code } : {}),
      durationMs: Date.now() - startedAt,
      ...(isCrashCode ? { crashed: true } : {}),
    };
    const listeners = [
      ...(this.outcomeListener ? [this.outcomeListener] : []),
      ...Array.from(this.extraOutcomeListeners),
    ];
    for (const fn of listeners) {
      try {
        fn(info);
      } catch {
        // Outcome observers must never break connector execution.
      }
    }
    return result;
  }

  private async executeOpInternal(
    connectorId: string,
    opId: string,
    input: any,
    ctx?: {
      signal?: AbortSignal;
      caller?: unknown;
      principalToken?: string;
      permitTicket?: string;
      taskId?: string;
      [key: string]: unknown;
    },
  ): Promise<ConnectorResult> {
    let mod = this.modules.get(connectorId);
    if (!mod) {
      await this.ensurePersistedLoaded(connectorId);
      mod = this.modules.get(connectorId);
    }
    if (!mod) {
      return {
        ok: false,
        error: { code: 'CONNECTOR_NOT_FOUND', retryable: false, messageSafe: `连接器未注册: ${connectorId}` },
      };
    }
    const op = mod.spec.operations.find((o) => o.opId === opId);
    if (!op) {
      return {
        ok: false,
        error: { code: 'OP_NOT_FOUND', retryable: false, messageSafe: `连接器操作不存在: ${connectorId}.${opId}` },
      };
    }

    if (op.inputSchema !== undefined && op.inputSchema !== null) {
      const v = validateJsonSchema(op.inputSchema, input);
      if (!v.ok) {
        const detailRef = await this.storeErrorDetail({
          connectorId,
          opId,
          kind: 'input_schema_validation_failed',
          errors: v.errors,
          input,
          ts: new Date().toISOString(),
        });
        return {
          ok: false,
          error: {
            code: 'INPUT_SCHEMA_INVALID',
            retryable: false,
            messageSafe: `输入参数不符合契约 inputSchema: ${v.errors.slice(0, 3).join('; ')}`.slice(0, 200),
            ...(detailRef ? { detailRef } : {}),
          },
        };
      }
    }

    if (this.opts.policy && typeof this.opts.policy.authorize === 'function' && !(ctx as any)?.policyEnforcedByGateway) {
      const action = `connector.${connectorId}.${opId}`;
      try {
        const res = await this.opts.policy.authorize({
          principal: {
            type: (typeof ctx?.caller === 'object' && (ctx?.caller as any)?.type) ? String((ctx.caller as any).type) : 'principal',
            id: ctx?.principalToken ?? (typeof ctx?.caller === 'string' ? ctx.caller : ((ctx?.caller as any)?.id ?? (ctx?.caller as any)?.principalId)) ?? 'local',
          },
          action,
          resource: `connector:${connectorId}/${opId}`,
          riskClass: op.riskClass,
          params: input,
          permitTicket: ctx?.permitTicket,
          requiredPermissions: op.requiredPermissions,
          context: {
            taskId: ctx?.taskId,
            connectorId,
            opId,
            sandboxTier: mod.spec.sandboxTier,
          },
        });
        const decision: string | undefined =
          res === false
            ? 'forbid'
            : res === true
              ? 'policy_allow'
              : typeof res === 'string'
                ? res
                : typeof res?.decision === 'string'
                  ? res.decision
                  : res?.effect === 'deny' || res?.allowed === false
                    ? 'forbid'
                    : res?.allowed === true
                      ? 'policy_allow'
                      : undefined;

        if (decision === 'forbid' || decision === 'deny' || decision === 'reject') {
          return {
            ok: false,
            error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略拒绝' },
          };
        }
        if (decision === 'require_approval' || decision === 'approval_required') {
          if (!ctx?.permitTicket) {
            return {
              ok: false,
              error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '操作需要用户授权' },
            };
          }
          if (typeof this.opts.policy.consumePermit === 'function') {
            try {
              const consumed = await this.opts.policy.consumePermit(ctx.permitTicket, {
                action,
                params: input,
              });
              if (consumed && consumed.ok === false) {
                return {
                  ok: false,
                  error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '授权执行票无效或已核销' },
                };
              }
            } catch {
              return {
                ok: false,
                error: { code: 'AUTH_REQUIRED', retryable: false, messageSafe: '授权执行票核销失败' },
              };
            }
          }
        }
      } catch (err) {
        return {
          ok: false,
          error: { code: 'FORBIDDEN', retryable: false, messageSafe: '权限策略检查异常，已默认拒绝' },
        };
      }
    }

    const rl = this.checkRateLimit(connectorId, op);
    if (rl.limited) {
      return {
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          retryable: true,
          ...(rl.retryAfterMs !== undefined ? { retryAfterMs: rl.retryAfterMs } : {}),
          messageSafe: '触发操作速率限制，请稍后重试',
        },
      };
    }

    try {
      const isNative = this.nativeModules.has(connectorId);
      const execCtx: Record<string, any> = { ...(ctx ?? {}), timeoutMs: (ctx as any)?.timeoutMs ?? op.timeoutMsDefault };
      if (isNative) {
        // Audited official native connectors keep existing ctx.vault compatibility.
        execCtx.vault = (ctx as any)?.vault ?? this.opts.vault;
      } else {
        // Untrusted / external / Tier-P modules never receive the full Vault instance.
        delete execCtx.vault;
      }
      if (execCtx.signal?.aborted) {
        return { ok: false, error: { code: 'PIG_CANCELLED', retryable: false, messageSafe: '操作已取消' } };
      }
      const result = await mod.execute(execCtx, opId, input);
      if (result && typeof result === 'object' && typeof (result as any).ok === 'boolean') {
        if ((result as any).ok === true) {
          const r = result as Extract<ConnectorResult, { ok: true }>;
          if (op.outputSchema !== undefined && op.outputSchema !== null) {
            const v = validateJsonSchema(op.outputSchema, r.output);
            if (!v.ok) {
              const detailRef = await this.storeErrorDetail({
                connectorId,
                opId,
                kind: 'output_schema_validation_failed',
                errors: v.errors,
                output: r.output,
                ts: new Date().toISOString(),
              });
              return {
                ok: false,
                error: {
                  code: 'OUTPUT_SCHEMA_INVALID',
                  retryable: false,
                  messageSafe: `连接器输出不符合契约 outputSchema: ${v.errors.slice(0, 3).join('; ')}`.slice(0, 200),
                  ...(detailRef ? { detailRef } : {}),
                },
              };
            }
          }
          return {
            ...r,
            meta: { untrustedContent: true, ...(r.meta ?? {}) },
          };
        }
        const rf = result as Extract<ConnectorResult, { ok: false }>;
        return {
          ok: false,
          error: {
            ...rf.error,
            messageSafe: String(rf.error?.messageSafe ?? '连接器返回失败').slice(0, 200),
          },
        };
      }
      return {
        ok: true,
        output: result,
        meta: { untrustedContent: true, fetchedAt: new Date().toISOString() },
      };
    } catch (err: any) {
      const codeCandidate = typeof err?.code === 'string' && err.code ? err.code : undefined;
      const taxonomy = codeCandidate ? mod.spec.errorTaxonomy?.[codeCandidate] : undefined;
      const isSchemaLike =
        codeCandidate === 'UPSTREAM_CHANGED' ||
        codeCandidate === 'PIG_SCHEMA_MISMATCH' ||
        err?.name === 'ZodError' ||
        err?.name === 'SyntaxError';
      const isCrash = err?.crashed === true || err?.timedOut === true || codeCandidate === 'TIER_P_CRASHED' || codeCandidate === 'TIER_P_TIMEOUT';
      const isCancelled = err?.name === 'AbortError' || codeCandidate === 'PIG_CANCELLED';
      const code = isCancelled
        ? 'PIG_CANCELLED'
        : codeCandidate
          ? codeCandidate
          : isSchemaLike
            ? 'UPSTREAM_CHANGED'
            : 'UPSTREAM_ERROR';
      const retryable = isCancelled
        ? false
        : taxonomy
          ? taxonomy.retryable
          : typeof err?.retryable === 'boolean'
            ? err.retryable
            : isCrash
              ? op.idempotent === true
              : !isSchemaLike;
      const retryAfterMs = typeof err?.retryAfterMs === 'number' ? err.retryAfterMs : undefined;
      const uncertainOutcome =
        typeof err?.uncertainOutcome === 'boolean'
          ? err.uncertainOutcome
          : !isCancelled && !op.idempotent && (isCrash || code === 'UPSTREAM_TIMEOUT');
      const detailRef = await this.storeErrorDetail({
        connectorId,
        opId,
        kind: 'execute_exception',
        code,
        error: String(err?.stack ?? err?.message ?? err).slice(0, 8000),
        ts: new Date().toISOString(),
      });
      return {
        ok: false,
        error: {
          code: code === 'PIG_SCHEMA_MISMATCH' ? 'UPSTREAM_CHANGED' : code,
          retryable,
          ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
          ...(isCrash ? { crashed: true } : {}),
          ...(uncertainOutcome ? { uncertainOutcome: true } : {}),
          ...(detailRef ? { detailRef } : {}),
          messageSafe:
            isCancelled
              ? '操作已取消'
              : typeof err?.messageSafe === 'string' && err.messageSafe
                ? err.messageSafe.slice(0, 200)
                : isSchemaLike
                  ? '上游返回格式与契约不符'
                  : isCrash
                    ? codeCandidate === 'TIER_P_TIMEOUT' ? 'Tier-P 连接器执行超时被终止' : 'Tier-P 连接器子进程异常退出'
                    : '上游连接器执行失败',
        },
      };
    }
  }

  async close(): Promise<void> {
    await this.stopEvents();
    const seenHosts = new Set<TierPConnectorHost | SubprocessTierWHost>();
    for (const host of this.externalHosts.values()) seenHosts.add(host);
    for (const byVer of this.versionHosts.values()) for (const h of byVer.values()) seenHosts.add(h);
    for (const h of seenHosts) {
      try { await h.close(); } catch { /* ignore */ }
    }
    this.externalHosts.clear();
    this.versionHosts.clear();
  }
}
