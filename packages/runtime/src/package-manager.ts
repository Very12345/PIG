/**
 * PackageManager — Unit 版本化目录安装、权限差集审批、依赖环检测、回滚与反向引用卸载保护。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { PigException } from '@pig/contract';

/**
 * Windows 实时防护/索引扫描刚写入的文件或目录时会短暂持有句柄，使原子改名报 EPERM/EBUSY。
 * 仅对 Windows 的这两种瞬时错误做有界退避重试；其余错误与非 Windows 平台立即原样抛出，超限不吞错。
 */
export function renameSyncWithRetry(from: string, to: string): void {
  const maxRetries = 8;
  const sleepBuf = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (err: any) {
      const code = String(err?.code || '');
      const transient = process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY');
      if (!transient || attempt >= maxRetries) throw err;
      const delayMs = Math.min(500, 50 * (2 ** attempt));
      Atomics.wait(sleepBuf, 0, 0, delayMs);
    }
  }
}

const READONLY_PERMISSION_WHITELIST = new Set([
  'fs.read',
  'memory.read',
  'time.read',
  'pet.read',
  'system.info',
  'log.read',
]);

interface PackageLock {
  version: string;
  permissions: string[];
  permissionsDigest: string;
  dependencies: string[];
  dependencyRanges?: Record<string, string>;
  resolvedVersions?: Record<string, string>;
  files?: Record<string, string>;
  sbom?: {
    format: string;
    components: Array<{ name: string; version?: string; range?: string; sha256?: string; type: string }>;
  };
  installedAt: string;
}

interface CurrentPointer {
  version: string;
  previousVersion?: string | null;
  updatedAt: string;
}

export function normalizeDeps(deps: unknown): string[] {
  return normalizeDepSpecs(deps).names;
}

export function normalizeDepSpecs(deps: unknown): { names: string[]; ranges: Record<string, string> } {
  const names: string[] = [];
  const ranges: Record<string, string> = {};
  const add = (rawId: unknown, rawRange?: unknown) => {
    const s = String(rawId ?? '').trim();
    if (!s) return;
    let id = s;
    let range = typeof rawRange === 'string' && rawRange.trim() ? rawRange.trim() : '*';
    const atIdx = s.indexOf('@', 1);
    if (atIdx > 0) {
      id = s.slice(0, atIdx);
      if (typeof rawRange !== 'string' || !rawRange.trim()) range = s.slice(atIdx + 1) || '*';
    }
    if (!names.includes(id)) names.push(id);
    ranges[id] = range;
  };
  if (Array.isArray(deps)) {
    for (const d of deps) {
      if (typeof d === 'string') add(d);
      else if (d && typeof d === 'object') add((d as any).unitId ?? (d as any).id ?? (d as any).name, (d as any).range ?? (d as any).versionRange ?? (d as any).version);
    }
  } else if (deps && typeof deps === 'object') {
    for (const [k, v] of Object.entries(deps as Record<string, unknown>)) add(k, v);
  }
  return { names, ranges };
}

function walkFiles(root: string, dir = root, out: string[] = []): string[] {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, ent.name);
    if (ent.isDirectory()) walkFiles(root, full, out);
    else if (ent.isFile() || ent.isSymbolicLink()) out.push(full);
  }
  return out;
}

function assertSafeRealpaths(rootDir: string): void {
  const realRoot = fs.realpathSync(rootDir);
  const entries = walkFiles(rootDir);
  for (const full of entries) {
    const lst = fs.lstatSync(full);
    if (lst.isSymbolicLink()) {
      throw new PigException('PIG_FORBIDDEN', `包目录包含符号链接，拒绝安装/解包（防 symlink 逃逸）: ${path.relative(rootDir, full)}`);
    }
    const real = fs.realpathSync(full);
    const rel = path.relative(realRoot, real);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw new PigException('PIG_FORBIDDEN', `包内条目 realpath 逃逸目录，拒绝安装: ${full}`);
    }
  }
}

function hashDirectoryFiles(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const full of walkFiles(root).sort()) {
    const rel = path.relative(root, full).replace(/\\/g, '/');
    if (rel === 'lock.json') continue;
    out[rel] = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
  }
  return out;
}

export class PackageManager {
  private unitsDir: string;
  private onLog?: (msg: string) => void;
  private verifyPackageFn?: (dir: string) => { ok: boolean; reason?: string; reasons?: string[] } | boolean;
  private onActivate?: (info: { unitId: string; version: string; dir: string; previousVersion?: string | null }) => void | Promise<void>;
  private createUnitHostHook?: (opts: { unitId: string; version: string; dir: string; entryPath?: string }) => unknown;
  private lastActivationPromise: Promise<unknown> | null = null;

  constructor(opts: {
    unitsDir: string;
    onLog?: (msg: string) => void;
    verifyPackage?: (dir: string) => { ok: boolean; reason?: string; reasons?: string[] } | boolean;
    packageVerifier?: { verifyPackageDir: (dir: string) => { ok: boolean; reasons?: string[] } };
    onActivate?: (info: { unitId: string; version: string; dir: string; previousVersion?: string | null }) => void | Promise<void>;
    createUnitHost?: (opts: { unitId: string; version: string; dir: string; entryPath?: string }) => unknown;
  }) {
    this.unitsDir = path.resolve(opts.unitsDir);
    fs.mkdirSync(this.unitsDir, { recursive: true });
    this.onLog = opts.onLog;
    this.onActivate = opts.onActivate;
    this.createUnitHostHook = opts.createUnitHost;
    if (typeof opts.verifyPackage === 'function') {
      this.verifyPackageFn = opts.verifyPackage;
    } else if (opts.packageVerifier && typeof opts.packageVerifier.verifyPackageDir === 'function') {
      this.verifyPackageFn = (dir: string) => opts.packageVerifier!.verifyPackageDir(dir);
    }
  }

  private assertPackageVerified(sourceDir: string): void {
    if (!this.verifyPackageFn) return;
    let res: { ok: boolean; reason?: string; reasons?: string[] } | boolean;
    try {
      res = this.verifyPackageFn(sourceDir);
    } catch (err: any) {
      throw new PigException('PIG_FORBIDDEN', `包验签器异常，已拒绝安装: ${err?.message ?? String(err)}`);
    }
    const ok = res === true || (typeof res === 'object' && res !== null && res.ok === true);
    if (!ok) {
      const detail =
        typeof res === 'object' && res !== null
          ? (res.reason ?? (Array.isArray(res.reasons) ? res.reasons.join('; ') : 'unknown'))
          : 'unknown';
      throw new PigException('PIG_FORBIDDEN', `包验签未通过，拒绝安装: ${detail}`, { details: { sourceDir } });
    }
  }

  private unitRoot(unitId: string): string {
    if (!unitId || unitId === '.' || unitId === '..' || /[\\/]/.test(unitId)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `非法 unitId: ${String(unitId)}`);
    }
    return path.join(this.unitsDir, unitId);
  }

  private currentPath(unitId: string): string {
    return path.join(this.unitRoot(unitId), 'current.json');
  }

  private readCurrent(unitId: string): CurrentPointer | null {
    const p = this.currentPath(unitId);
    if (!fs.existsSync(p)) return null;
    try {
      return JSON.parse(fs.readFileSync(p, 'utf8')) as CurrentPointer;
    } catch {
      return null;
    }
  }

  private writeCurrent(unitId: string, ptr: CurrentPointer): void {
    fs.mkdirSync(this.unitRoot(unitId), { recursive: true });
    const tmp = `${this.currentPath(unitId)}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(ptr, null, 2), 'utf8');
    renameSyncWithRetry(tmp, this.currentPath(unitId));
  }

  private readInstalledDependencies(): Record<string, string[]> {
    const graph: Record<string, string[]> = {};
    if (!fs.existsSync(this.unitsDir)) return graph;
    for (const ent of fs.readdirSync(this.unitsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const lock = this.getLock(ent.name);
      if (lock) graph[ent.name] = lock.dependencies || [];
      else {
        // Also inspect any installed version lock files even when current.json absent.
        const vdir = path.join(this.unitRoot(ent.name), 'versions');
        if (fs.existsSync(vdir)) {
          for (const v of fs.readdirSync(vdir)) {
            const lp = path.join(vdir, v, 'lock.json');
            if (fs.existsSync(lp)) {
              try {
                const parsed = JSON.parse(fs.readFileSync(lp, 'utf8')) as PackageLock;
                graph[ent.name] = [...(graph[ent.name] || []), ...(parsed.dependencies || [])];
              } catch { /* ignore */ }
            }
          }
        }
      }
    }
    return graph;
  }

  private assertDagAcyclic(unitId: string, deps: string[]): void {
    const graph = this.readInstalledDependencies();
    graph[unitId] = deps;
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const dfs = (node: string, trail: string[]): void => {
      if (visiting.has(node)) {
        throw new PigException('PIG_PRECONDITION_FAILED', `unit dependency cycle detected: ${[...trail, node].join(' -> ')}`);
      }
      if (visited.has(node)) return;
      visiting.add(node);
      for (const d of graph[node] || []) dfs(d, [...trail, node]);
      visiting.delete(node);
      visited.add(node);
    };
    for (const key of Object.keys(graph)) dfs(key, []);
  }

  installFromDir(
    unitId: string,
    sourceDir: string,
    version: string,
    opts?: {
      permissions?: string[];
      approvedPermissions?: string[];
      allowAutoInstall?: boolean;
      dependencies?: string[] | Record<string, string>;
    },
  ): { ok: boolean; version: string; permissions: string[] } {
    if (!fs.existsSync(sourceDir) || !fs.statSync(sourceDir).isDirectory()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `source directory does not exist: ${sourceDir}`);
    }
    assertSafeRealpaths(sourceDir);
    this.assertPackageVerified(sourceDir);
    const manifestPath = path.join(sourceDir, 'unit.json');
    let manifest: Record<string, any> = {};
    if (fs.existsSync(manifestPath)) {
      try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { manifest = {}; }
    }
    if (!/^[0-9A-Za-z][0-9A-Za-z._-]*$/.test(version) || version.includes('..')) {
      throw new PigException('PIG_INVALID_ARGUMENT', `非法版本号: ${version}`);
    }
    const permissions: string[] = opts?.permissions ?? (Array.isArray(manifest.permissions) ? manifest.permissions : []);
    const depSpec = opts?.dependencies !== undefined ? normalizeDepSpecs(opts.dependencies) : normalizeDepSpecs(manifest.dependencies);
    const dependencies = depSpec.names;
    const dependencyRanges = depSpec.ranges;

    this.assertDagAcyclic(unitId, dependencies);

    const currentLock = this.getLock(unitId);
    const previouslyApproved = new Set(opts?.approvedPermissions ?? currentLock?.permissions ?? []);
    const uncovered = permissions.filter((p) => !previouslyApproved.has(p));
    const nonWhitelistedUncovered = uncovered.filter((p) => !READONLY_PERMISSION_WHITELIST.has(p));
    const explicitApprovalCovers = opts?.approvedPermissions
      ? permissions.every((p) => opts.approvedPermissions!.includes(p))
      : false;

    // allowAutoInstall NEVER bypasses non-whitelisted sensitive permissions without explicit approval.
    if (nonWhitelistedUncovered.length > 0 && !explicitApprovalCovers) {
      throw new PigException(
        'PIG_FORBIDDEN',
        `unit ${unitId} install requires permission approval for: ${nonWhitelistedUncovered.join(', ')}`,
        { details: { unitId, missingPermissions: nonWhitelistedUncovered } },
      );
    }

    const versionDir = path.join(this.unitRoot(unitId), 'versions', version);
    const versionsRoot = path.join(this.unitRoot(unitId), 'versions');
    fs.mkdirSync(versionsRoot, { recursive: true });
    const staging = path.join(versionsRoot, `.staging-${version}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`);
    fs.cpSync(sourceDir, staging, { recursive: true, dereference: true });

    const permissionsDigest = crypto.createHash('sha256').update(JSON.stringify(permissions)).digest('hex');
    const files = hashDirectoryFiles(staging);
    const resolvedVersions: Record<string, string> = {};
    for (const dep of dependencies) {
      const v = this.getCurrentVersion(dep);
      if (v) resolvedVersions[dep] = v;
    }
    const lock: PackageLock = {
      version,
      permissions,
      permissionsDigest,
      dependencies,
      dependencyRanges,
      resolvedVersions,
      files,
      sbom: {
        format: 'pig-sbom-1.0',
        components: [
          { type: 'unit', name: unitId, version },
          ...dependencies.map((d) => ({ type: 'dependency', name: d, range: dependencyRanges[d] ?? '*', ...(resolvedVersions[d] ? { version: resolvedVersions[d] } : {}) })),
        ],
      },
      installedAt: new Date().toISOString(),
    };
    fs.writeFileSync(path.join(staging, 'lock.json'), JSON.stringify(lock, null, 2), 'utf8');

    if (fs.existsSync(versionDir)) {
      fs.rmSync(versionDir, { recursive: true, force: true });
    }
    renameSyncWithRetry(staging, versionDir);

    const prevCurrent = this.readCurrent(unitId);
    const prevVersion = prevCurrent?.version && prevCurrent.version !== version
      ? prevCurrent.version
      : prevCurrent?.previousVersion ?? null;
    this.writeCurrent(unitId, {
      version,
      previousVersion: prevVersion,
      updatedAt: new Date().toISOString(),
    });
    this.notifyActivated(unitId, version, versionDir, prevVersion);
    this.onLog?.(`installed unit ${unitId}@${version}`);
    return { ok: true, version, permissions };
  }

  private notifyActivated(unitId: string, version: string, dir: string, previousVersion?: string | null): void {
    if (!this.onActivate) return;
    try {
      const r = this.onActivate({ unitId, version, dir, previousVersion });
      if (r && typeof (r as Promise<void>).then === 'function') {
        this.lastActivationPromise = Promise.resolve(r).catch((e) => {
          this.onLog?.(`unit ${unitId} activation callback error: ${e?.message ?? String(e)}`);
        });
      }
    } catch (e: any) {
      this.onLog?.(`unit ${unitId} activation callback error: ${e?.message ?? String(e)}`);
    }
  }

  async whenActivated(): Promise<void> {
    if (this.lastActivationPromise) await this.lastActivationPromise;
  }

  getActiveDir(unitId: string): string | undefined {
    return this.getCurrentDir(unitId);
  }

  /** Returns the active entry file path for Wave 2 UnitHost loading, if found. */
  getActiveEntryPath(unitId: string): string | undefined {
    const dir = this.getActiveDir(unitId);
    if (!dir) return undefined;
    let manifest: Record<string, any> = {};
    try {
      const mp = path.join(dir, 'unit.json');
      if (fs.existsSync(mp)) manifest = JSON.parse(fs.readFileSync(mp, 'utf8'));
    } catch { /* ignore */ }
    const candidates = [manifest.entry, manifest.main, 'index.mjs', 'index.js', 'main.mjs']
      .filter((x): x is string => typeof x === 'string' && x.length > 0);
    for (const rel of candidates) {
      const full = path.resolve(dir, rel);
      if (!path.relative(dir, full).startsWith('..') && fs.existsSync(full) && fs.statSync(full).isFile()) return full;
    }
    return undefined;
  }

  /** Hook entry point for Wave 2 Runtime: construct a UnitHost for the currently active version directory. */
  createUnitHostForActive(unitId: string): unknown {
    const dir = this.getActiveDir(unitId);
    const version = this.getCurrentVersion(unitId);
    if (!dir || !version) {
      throw new PigException('PIG_NOT_FOUND', `unit ${unitId} 尚未安装激活版本`);
    }
    if (!this.createUnitHostHook) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'PackageManager 未注入 createUnitHost 钩子（Wave 2 NodeRuntime 接线）');
    }
    return this.createUnitHostHook({ unitId, version, dir, entryPath: this.getActiveEntryPath(unitId) });
  }

  rollbackUnit(unitId: string): { ok: boolean; version: string } {
    return this.rollback(unitId);
  }

  /**
   * Windows 优先使用系统自带 bsdtar (System32\tar.exe)，避免 Git/MSYS GNU tar 将 D:\ 盘符冒号当作远程 host:file 语法。
   */
  private static resolveTarExecutable(): string {
    if (process.platform === 'win32') {
      const candidate = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
      if (fs.existsSync(candidate)) return candidate;
    }
    return 'tar';
  }

  /**
   * 解包 .pigpkg（bsdtar tar 格式），先检查归档成员无绝对路径与 .. 穿越，
   * 解到临时目录后复用 installFromDir 做验签/权限差集门禁与原子版本切换。
   */
  installPigpkg(
    archivePath: string,
    opts?: {
      unitId?: string;
      version?: string;
      permissions?: string[];
      approvedPermissions?: string[];
      allowAutoInstall?: boolean;
      dependencies?: string[] | Record<string, string>;
      verify?: boolean;
    },
  ): { ok: boolean; unitId: string; version: string; permissions: string[] } {
    const archive = path.resolve(archivePath);
    if (!fs.existsSync(archive) || !fs.statSync(archive).isFile()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `.pigpkg 文件不存在: ${archive}`);
    }

    const tarExe = PackageManager.resolveTarExecutable();
    const list = spawnSync(tarExe, ['-tf', archive], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 30_000,
      maxBuffer: 16 * 1024 * 1024,
    });
    if (list.error || list.status !== 0) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        `无法读取 .pigpkg tar 归档: ${String(list.stderr || list.error?.message || 'tar failed').slice(0, 300)}`,
      );
    }
    const entries = String(list.stdout || '')
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    for (const entry of entries) {
      const normalized = entry.replace(/\\/g, '/');
      const segments = normalized.split('/');
      if (
        normalized.startsWith('/') ||
        /^[a-zA-Z]:/.test(normalized) ||
        segments.includes('..')
      ) {
        throw new PigException('PIG_FORBIDDEN', `归档包含路径穿越或绝对路径成员，拒绝解包: ${entry}`);
      }
    }

    const tmpExtract = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pigpkg-extract-'));
    try {
      const ex = spawnSync(tarExe, ['-xf', archive, '-C', tmpExtract], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 60_000,
      });
      if (ex.error || ex.status !== 0) {
        throw new PigException(
          'PIG_INVALID_ARGUMENT',
          `.pigpkg 解包失败: ${String(ex.stderr || ex.error?.message || 'tar failed').slice(0, 300)}`,
        );
      }

      // Reject symlink escapes / symlinks and verify every entry's realpath stays inside extraction root.
      assertSafeRealpaths(tmpExtract);

      // Locate package root (either tmpExtract itself or a single wrapper directory).
      let pkgRoot = tmpExtract;
      const hasManifest = (d: string) => fs.existsSync(path.join(d, 'manifest.json')) || fs.existsSync(path.join(d, 'unit.json'));
      if (!hasManifest(pkgRoot)) {
        const subDirs = fs
          .readdirSync(tmpExtract, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => path.join(tmpExtract, d.name))
          .filter(hasManifest);
        if (subDirs.length === 1) {
          pkgRoot = subDirs[0];
        } else {
          throw new PigException('PIG_INVALID_ARGUMENT', '解包目录中找不到 manifest.json 或 unit.json');
        }
      }

      const manifestPath = fs.existsSync(path.join(pkgRoot, 'manifest.json'))
        ? path.join(pkgRoot, 'manifest.json')
        : path.join(pkgRoot, 'unit.json');
      let manifest: Record<string, any> = {};
      try {
        manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
      } catch {
        manifest = {};
      }
      const unitId = String(opts?.unitId ?? manifest.unitId ?? manifest.id ?? manifest.connectorId ?? manifest.name ?? '').trim();
      const version = String(opts?.version ?? manifest.version ?? '').trim();
      if (!unitId || !version) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'manifest 缺少 unitId/connectorId 或 version，且未在 opts 指定');
      }
      if (!/^[0-9A-Za-z._-]+$/.test(version)) {
        throw new PigException('PIG_INVALID_ARGUMENT', `非法版本号: ${version}`);
      }
      if (!/^[0-9A-Za-z._-]+$/.test(unitId) || unitId === '.' || unitId === '..') {
        throw new PigException('PIG_INVALID_ARGUMENT', `非法 unitId: ${unitId}`);
      }

      const res = this.installFromDir(unitId, pkgRoot, version, {
        ...(opts?.permissions ? { permissions: opts.permissions } : {}),
        ...(opts?.approvedPermissions ? { approvedPermissions: opts.approvedPermissions } : {}),
        ...(opts?.allowAutoInstall !== undefined ? { allowAutoInstall: opts.allowAutoInstall } : {}),
        ...(opts?.dependencies !== undefined ? { dependencies: opts.dependencies } : {}),
      });
      return { ok: res.ok, unitId, version: res.version, permissions: res.permissions };
    } finally {
      try {
        fs.rmSync(tmpExtract, { recursive: true, force: true });
      } catch {
        // temp dir cleanup best-effort
      }
    }
  }

  getCurrentVersion(unitId: string): string | undefined {
    return this.readCurrent(unitId)?.version;
  }

  getCurrentDir(unitId: string): string | undefined {
    const v = this.getCurrentVersion(unitId);
    if (!v) return undefined;
    const dir = path.join(this.unitRoot(unitId), 'versions', v);
    return fs.existsSync(dir) ? dir : undefined;
  }

  getLock(unitId: string): PackageLock | undefined {
    const dir = this.getCurrentDir(unitId);
    if (!dir) return undefined;
    const lp = path.join(dir, 'lock.json');
    if (!fs.existsSync(lp)) return undefined;
    try {
      return JSON.parse(fs.readFileSync(lp, 'utf8')) as PackageLock;
    } catch {
      return undefined;
    }
  }

  listInstalled(): Array<{ unitId: string; currentVersion?: string; versions: string[] }> {
    const out: Array<{ unitId: string; currentVersion?: string; versions: string[] }> = [];
    if (!fs.existsSync(this.unitsDir)) return out;
    for (const ent of fs.readdirSync(this.unitsDir, { withFileTypes: true })) {
      if (!ent.isDirectory()) continue;
      const vdir = path.join(this.unitRoot(ent.name), 'versions');
      const versions = fs.existsSync(vdir)
        ? fs.readdirSync(vdir).filter((v) => !v.startsWith('.') && fs.statSync(path.join(vdir, v)).isDirectory())
        : [];
      out.push({ unitId: ent.name, currentVersion: this.getCurrentVersion(ent.name), versions });
    }
    return out;
  }

  rollback(unitId: string): { ok: boolean; version: string } {
    const cur = this.readCurrent(unitId);
    if (!cur) {
      throw new PigException('PIG_NOT_FOUND', `no current version pointer for unit ${unitId}`);
    }
    const prev = cur.previousVersion;
    if (!prev || !fs.existsSync(path.join(this.unitRoot(unitId), 'versions', prev))) {
      throw new PigException('PIG_NOT_FOUND', `no rollback target version available for unit ${unitId}`);
    }
    this.writeCurrent(unitId, {
      version: prev,
      previousVersion: cur.version,
      updatedAt: new Date().toISOString(),
    });
    this.notifyActivated(unitId, prev, path.join(this.unitRoot(unitId), 'versions', prev), cur.version);
    this.onLog?.(`rolled back unit ${unitId} to ${prev}`);
    return { ok: true, version: prev };
  }

  /** Computes reverse dependencies from installed lock.json metadata without relying on caller arguments. */
  findReverseReferences(unitId: string): string[] {
    const graph = this.readInstalledDependencies();
    const dependents = new Set<string>();
    for (const [pkg, deps] of Object.entries(graph)) {
      if (pkg === unitId) continue;
      if (deps.includes(unitId)) dependents.add(pkg);
    }
    // Also include transitive reverse references for safe diagnostics.
    const transitive = new Set(dependents);
    let changed = true;
    while (changed) {
      changed = false;
      for (const [pkg, deps] of Object.entries(graph)) {
        if (pkg === unitId || transitive.has(pkg)) continue;
        if (deps.some((d) => transitive.has(d))) {
          transitive.add(pkg);
          changed = true;
        }
      }
    }
    return Array.from(dependents);
  }

  uninstall(unitId: string, opts?: { reverseReferences?: string[] }): void {
    const scannedRefs = this.findReverseReferences(unitId).filter((r) => r !== unitId);
    const allRefs = Array.from(new Set([...(opts?.reverseReferences ?? []), ...scannedRefs]));
    if (allRefs.length > 0) {
      throw new PigException(
        'PIG_FORBIDDEN',
        `unit ${unitId} cannot be uninstalled: referenced by ${allRefs.join(', ')}`,
      );
    }
    fs.rmSync(this.unitRoot(unitId), { recursive: true, force: true });
    this.onLog?.(`uninstalled unit ${unitId}`);
  }
}
