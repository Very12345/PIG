import { verify as cryptoVerify, createPublicKey } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { canonicalJsonStringify, sha256Hex } from './utils.js';

export interface VerifyManifestInput {
  manifest: Record<string, unknown>;
  checksums?: Record<string, string> | Map<string, string> | Array<{ path: string; sha256: string }>;
  signatureHex?: string;
  signature?: string | Buffer | Uint8Array;
  publicKeyPem?: string;
  expectedKeyId?: string;
  baseDir?: string;
  files?: Record<string, string | Buffer | Uint8Array>;
}

export interface VerifyManifestResult {
  ok: boolean;
  valid: boolean;
  reasons: string[];
  verifiedFiles: number;
}

export interface CanAutoInstallInput {
  trustTier?: string;
  sandboxTier?: string;
  oldPermissions?: string[];
  grantedPermissions?: string[];
  newPermissions?: string[];
  tofuTrusted?: boolean;
  manifest?: Record<string, unknown>;
}

export interface CanAutoInstallResult {
  ok: boolean;
  reasons: string[];
  addedPermissions: string[];
  permissionsDiff: string[];
}

export interface PackageVerifierOptions {
  officialPublicKeys?: string[] | Record<string, string>;
  tofuStore?: Map<string, string>;
  /** Persistent TOFU JSON file path; survives process restarts. */
  tofuStorePath?: string;
  /** Convenience directory in which tofu-keys.json is stored. */
  storageDir?: string;
  /** Revoked package IDs, connector IDs, keyIds, or public-key fingerprints. */
  revokedPackages?: Iterable<string>;
}

function stripSignature(manifest: Record<string, unknown>): Record<string, unknown> {
  const copy: Record<string, unknown> = { ...manifest };
  delete copy.signature;
  delete copy.signatureHex;
  return copy;
}

export function publicKeyFingerprint(publicKeyPem: string): string {
  try {
    const der = createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
    return sha256Hex(der);
  } catch {
    return sha256Hex(publicKeyPem);
  }
}

function decodeSignature(input: VerifyManifestInput): Buffer | null {
  const sig = input.signatureHex ?? input.signature;
  if (!sig) return null;
  if (Buffer.isBuffer(sig) || sig instanceof Uint8Array) return Buffer.from(sig);
  const trimmed = sig.trim();
  if (/^[0-9a-fA-F]+$/.test(trimmed) && trimmed.length % 2 === 0) {
    return Buffer.from(trimmed, 'hex');
  }
  try {
    return Buffer.from(trimmed, 'base64');
  } catch {
    return null;
  }
}

export function normalizeChecksums(
  input: Pick<VerifyManifestInput, 'checksums' | 'manifest'>,
): Record<string, string> {
  let raw = input.checksums ?? (input.manifest.checksums as any) ?? (input.manifest.files as any);
  if (raw && typeof raw === 'object' && !Array.isArray(raw) && raw.files && typeof raw.files === 'object') {
    raw = raw.files;
  }
  const out: Record<string, string> = {};
  if (!raw) return out;
  const put = (k: string, v: string): void => {
    Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  };
  if (raw instanceof Map) {
    for (const [k, v] of raw.entries()) put(k, String(v));
  } else if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (entry && typeof entry.path === 'string' && typeof entry.sha256 === 'string') {
        put(entry.path, entry.sha256);
      }
    }
  } else if (typeof raw === 'object') {
    for (const [k, v] of Object.entries(raw)) {
      if (typeof v === 'string') put(k, v);
    }
  }
  return out;
}

export function checksumsRootHash(checksums: Record<string, string>): string {
  return sha256Hex(canonicalJsonStringify(checksums));
}

/**
 * Canonical signing payload for a package.
 * - If checksums are embedded in the manifest, canonical manifest (without signature fields) already binds them.
 * - Otherwise (external checksums.json), the canonical payload binds `checksumsSha256` = SHA-256 of canonical checksums map,
 *   so modifying external checksums.json invalidates the signature.
 */
export function computePackageSigningPayload(
  manifest: Record<string, unknown>,
  checksums?: VerifyManifestInput['checksums'],
): string {
  const unsigned = stripSignature(manifest ?? {});
  const hasEmbedded =
    (unsigned.checksums && typeof unsigned.checksums === 'object' && Object.keys(unsigned.checksums as object).length > 0) ||
    (unsigned.files && typeof unsigned.files === 'object' && Object.keys(unsigned.files as object).length > 0);
  if (hasEmbedded) {
    return canonicalJsonStringify(unsigned);
  }
  const norm = normalizeChecksums({ manifest: manifest ?? {}, checksums });
  const base: Record<string, unknown> = { ...unsigned };
  delete base.checksumsSha256;
  delete base.checksumsRoot;
  return canonicalJsonStringify({ ...base, checksumsSha256: checksumsRootHash(norm) });
}

function cleanSha(s: string): string {
  return s.replace(/^sha256:/i, '').toLowerCase();
}

export class PackageVerifier {
  readonly officialPublicKeys: Set<string> | null;
  readonly tofuStore: Map<string, string>;
  readonly tofuStorePath?: string;
  readonly revokedPackages: Set<string>;

  constructor(opts: PackageVerifierOptions = {}) {
    if (opts.officialPublicKeys) {
      const keys = Array.isArray(opts.officialPublicKeys)
        ? opts.officialPublicKeys
        : Object.values(opts.officialPublicKeys);
      const set = new Set<string>();
      for (const k of keys) {
        if (typeof k !== 'string') continue;
        set.add(publicKeyFingerprint(k));
        set.add(sha256Hex(k));
      }
      this.officialPublicKeys = set;
    } else {
      this.officialPublicKeys = null;
    }
    this.tofuStore = opts.tofuStore ?? new Map<string, string>();
    this.tofuStorePath = opts.tofuStorePath ?? (opts.storageDir ? path.join(opts.storageDir, 'tofu-keys.json') : undefined);
    this.revokedPackages = new Set(opts.revokedPackages ? Array.from(opts.revokedPackages) : []);
    this.loadTofuFromDisk();
  }

  private loadTofuFromDisk(): void {
    if (!this.tofuStorePath) return;
    try {
      if (fs.existsSync(this.tofuStorePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.tofuStorePath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, v] of Object.entries(parsed)) {
            if (typeof v === 'string') this.tofuStore.set(k, v);
          }
        }
      }
    } catch {
      // Corrupt TOFU file must not silently overwrite existing trust on disk.
    }
  }

  private persistTofuToDisk(): void {
    if (!this.tofuStorePath) return;
    fs.mkdirSync(path.dirname(this.tofuStorePath), { recursive: true });
    const obj: Record<string, string> = {};
    for (const [k, v] of this.tofuStore.entries()) {
      Object.defineProperty(obj, k, { value: v, enumerable: true, writable: true, configurable: true });
    }
    const tmp = `${this.tofuStorePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), 'utf8');
    fs.renameSync(tmp, this.tofuStorePath);
  }

  verifyTofuKey(keyId: string, publicKeyPem: string): { ok: boolean; reason?: string } {
    const fp = publicKeyFingerprint(publicKeyPem);
    const legacyFp = sha256Hex(publicKeyPem);
    const existing = this.tofuStore.get(keyId);
    if (!existing) {
      this.tofuStore.set(keyId, fp);
      try {
        this.persistTofuToDisk();
      } catch (err: any) {
        return { ok: false, reason: `TOFU 信任持久化失败: ${err?.message ?? String(err)}` };
      }
      return { ok: true };
    }
    if (existing !== fp && existing !== legacyFp) {
      return { ok: false, reason: 'TOFU key fingerprint mismatch for known keyId (public key changed; 需人工确认轮换)' };
    }
    return { ok: true };
  }

  /** Explicit human-approved TOFU key rotation (the only way a changed key becomes trusted). */
  approveTofuRotation(keyId: string, publicKeyPem: string, opts?: { approvedBy?: string }): { ok: boolean; reason?: string } {
    if (!opts?.approvedBy) {
      return { ok: false, reason: 'TOFU 公钥变更属于高风险操作，必须显式人工批准（approvedBy）' };
    }
    this.tofuStore.set(keyId, publicKeyFingerprint(publicKeyPem));
    this.persistTofuToDisk();
    return { ok: true };
  }

  isRevokedPackage(manifestOrId: Record<string, unknown> | string, publicKeyPem?: string): boolean {
    if (this.revokedPackages.size === 0) return false;
    const candidates: string[] = [];
    if (typeof manifestOrId === 'string') {
      candidates.push(manifestOrId);
    } else if (manifestOrId && typeof manifestOrId === 'object') {
      for (const k of ['packageId', 'connectorId', 'unitId', 'id', 'name', 'keyId', 'signingKeyId']) {
        const v = manifestOrId[k];
        if (typeof v === 'string' && v) candidates.push(v);
      }
    }
    if (publicKeyPem) candidates.push(publicKeyFingerprint(publicKeyPem), sha256Hex(publicKeyPem));
    return candidates.some((c) => this.revokedPackages.has(c));
  }

  revokePackage(idOrFingerprint: string): void {
    if (idOrFingerprint) this.revokedPackages.add(idOrFingerprint);
  }

  verifyPackageManifest(input: VerifyManifestInput): VerifyManifestResult {
    return verifyManifestImpl(input, this);
  }

  canAutoInstall(
    inputOrManifest: CanAutoInstallInput | Record<string, unknown>,
    maybeOpts?: CanAutoInstallInput,
  ): CanAutoInstallResult {
    return canAutoInstallImpl(inputOrManifest, maybeOpts);
  }

  verifyPackageDir(
    dir: string,
    opts?: { publicKeyPem?: string; expectedKeyId?: string },
  ): VerifyManifestResult {
    return verifyPackageDir(dir, { ...opts, verifier: this });
  }

  static verifyPackageManifest(input: VerifyManifestInput): VerifyManifestResult {
    return verifyManifestImpl(input, new PackageVerifier());
  }

  static canAutoInstall(
    inputOrManifest: CanAutoInstallInput | Record<string, unknown>,
    maybeOpts?: CanAutoInstallInput,
  ): CanAutoInstallResult {
    return canAutoInstallImpl(inputOrManifest, maybeOpts);
  }

  static verifyPackageDir(
    dir: string,
    opts?: { publicKeyPem?: string; expectedKeyId?: string; verifier?: PackageVerifier },
  ): VerifyManifestResult {
    return verifyPackageDir(dir, opts);
  }
}

/**
 * Convenience verifier for an unpacked .pigpkg directory containing manifest.json,
 * checksums.json (or manifest.checksums), Ed25519 signature (field or signature.sig file),
 * and a public key (opts.publicKeyPem, manifest.publicKeyPem, or publicKey.pem).
 */
export function verifyPackageDir(
  dir: string,
  opts?: { publicKeyPem?: string; expectedKeyId?: string; verifier?: PackageVerifier },
): VerifyManifestResult {
  const baseDir = path.resolve(dir);
  if (!fs.existsSync(baseDir) || !fs.statSync(baseDir).isDirectory()) {
    return { ok: false, valid: false, reasons: [`包目录不存在: ${baseDir}`], verifiedFiles: 0 };
  }
  const manifestPath = path.join(baseDir, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, valid: false, reasons: ['manifest.json 不存在'], verifiedFiles: 0 };
  }
  let manifest: Record<string, unknown>;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  } catch (err: any) {
    return { ok: false, valid: false, reasons: [`manifest.json 解析失败: ${err?.message ?? String(err)}`], verifiedFiles: 0 };
  }

  let checksums: VerifyManifestInput['checksums'];
  const checksumsPath = path.join(baseDir, 'checksums.json');
  if (fs.existsSync(checksumsPath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(checksumsPath, 'utf8'));
      checksums = parsed?.files && typeof parsed.files === 'object' ? parsed.files : parsed;
    } catch {
      return { ok: false, valid: false, reasons: ['checksums.json 解析失败'], verifiedFiles: 0 };
    }
  }

  let signature: VerifyManifestInput['signature'] = (manifest.signature as string | undefined) ?? undefined;
  const signatureHex = typeof manifest.signatureHex === 'string' ? manifest.signatureHex : undefined;
  if (!signature && !signatureHex) {
    for (const name of ['signature.sig', 'signature.txt', 'manifest.sig']) {
      const p = path.join(baseDir, name);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        signature = fs.readFileSync(p, 'utf8').trim();
        break;
      }
    }
  }

  let publicKeyPem = opts?.publicKeyPem ?? (typeof manifest.publicKeyPem === 'string' ? manifest.publicKeyPem : undefined);
  if (!publicKeyPem) {
    for (const name of ['publicKey.pem', 'public-key.pem', 'key.pem']) {
      const p = path.join(baseDir, name);
      if (fs.existsSync(p) && fs.statSync(p).isFile()) {
        publicKeyPem = fs.readFileSync(p, 'utf8');
        break;
      }
    }
  }

  const manifestChecksums = (manifest.checksums ?? manifest.files) as VerifyManifestInput['checksums'] | undefined;
  if (manifestChecksums !== undefined && checksums !== undefined) {
    const norm = (c: any): Record<string, string> => {
      if (c instanceof Map) return Object.fromEntries(c.entries());
      if (Array.isArray(c)) return Object.fromEntries(c.map((x: any) => [x.path, x.sha256]));
      if (c && typeof c === 'object' && c.files && typeof c.files === 'object') return c.files;
      return c && typeof c === 'object' ? c : {};
    };
    try {
      if (canonicalJsonStringify(norm(manifestChecksums)) !== canonicalJsonStringify(norm(checksums))) {
        return { ok: false, valid: false, reasons: ['checksums.json 与 manifest 内嵌 checksums 不一致'], verifiedFiles: 0 };
      }
    } catch {
      // fall through to verifyPackageManifest format validation
    }
  }
  const effectiveChecksums = manifestChecksums ?? checksums;

  const verifier = opts?.verifier ?? new PackageVerifier();
  if (verifier.isRevokedPackage(manifest, publicKeyPem)) {
    return { ok: false, valid: false, reasons: ['包或签名公钥命中 revokedPackages 撤销列表'], verifiedFiles: 0 };
  }
  return verifier.verifyPackageManifest({
    manifest,
    ...(effectiveChecksums !== undefined ? { checksums: effectiveChecksums } : {}),
    ...(signatureHex ? { signatureHex } : {}),
    ...(signature ? { signature } : {}),
    ...(publicKeyPem ? { publicKeyPem } : {}),
    ...(opts?.expectedKeyId ? { expectedKeyId: opts.expectedKeyId } : {}),
    baseDir,
  });
}

function verifyManifestImpl(input: VerifyManifestInput, self: PackageVerifier): VerifyManifestResult {
  const reasons: string[] = [];
  let verifiedFiles = 0;
  let signatureOk = false;

  if (!input.manifest || typeof input.manifest !== 'object') {
    reasons.push('manifest 缺失或不是对象');
    return { ok: false, valid: false, reasons, verifiedFiles };
  }

  if (self.isRevokedPackage(input.manifest, input.publicKeyPem)) {
    reasons.push('包或签名公钥命中 revokedPackages 撤销列表');
  }

  const checksums = normalizeChecksums(input);
  const checksumEntries = Object.entries(checksums);
  if (checksumEntries.length === 0) {
    reasons.push('checksums 文件哈希清单为空或缺失（拒绝空 checksums 验签）');
  }

  const declaredRoot = input.manifest.checksumsSha256 ?? input.manifest.checksumsRoot;
  if (typeof declaredRoot === 'string' && declaredRoot.trim()) {
    const actualRoot = checksumsRootHash(checksums);
    if (cleanSha(declaredRoot) !== actualRoot) {
      reasons.push('manifest.checksumsSha256 与实际 checksums 根哈希不一致');
    }
  }

  if (!input.publicKeyPem || typeof input.publicKeyPem !== 'string') {
    reasons.push('缺少 publicKeyPem');
  } else {
    if (input.expectedKeyId && (input.manifest.keyId || input.manifest.signingKeyId)) {
      const mk = (input.manifest.keyId ?? input.manifest.signingKeyId) as string;
      if (mk !== input.expectedKeyId) {
        reasons.push(`keyId 不匹配: 期望 ${input.expectedKeyId}，实际 ${mk}`);
      }
    }
    if (self.officialPublicKeys) {
      const fp = publicKeyFingerprint(input.publicKeyPem);
      const legacyFp = sha256Hex(input.publicKeyPem);
      if (!self.officialPublicKeys.has(fp) && !self.officialPublicKeys.has(legacyFp)) {
        reasons.push('公钥不在 Official 钉扎公钥白名单中');
      }
    }
    const sigBuf = decodeSignature(input);
    if (!sigBuf || sigBuf.length === 0) {
      reasons.push('缺少有效签名 signatureHex/signature');
    } else {
      try {
        const keyObj = createPublicKey(input.publicKeyPem);
        const payload = Buffer.from(computePackageSigningPayload(input.manifest, input.checksums), 'utf8');
        signatureOk = cryptoVerify(null, payload, keyObj, sigBuf);
        if (!signatureOk) {
          const hasEmbedded = Boolean(input.manifest.checksums ?? input.manifest.files);
          const legacyPayload = Buffer.from(canonicalJsonStringify(stripSignature(input.manifest)), 'utf8');
          if (!hasEmbedded && cryptoVerify(null, legacyPayload, keyObj, sigBuf)) {
            reasons.push('签名未绑定 checksums 根哈希（拒绝外部未签 checksums.json 回退）');
          } else {
            reasons.push('Ed25519 Manifest 签名验证失败');
          }
        }
      } catch {
        signatureOk = false;
        reasons.push('Ed25519 公钥或签名格式无效');
      }
    }
  }

  const baseReal = input.baseDir ? safeRealpath(input.baseDir) : undefined;
  for (const [fileRel, expectedRaw] of checksumEntries) {
    const expected = cleanSha(expectedRaw);
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      reasons.push(`文件 ${fileRel} 的 SHA-256 格式无效`);
      continue;
    }
    const relNorm = fileRel.replace(/\\/g, '/');
    if (relNorm.startsWith('/') || /^[a-zA-Z]:/.test(relNorm) || relNorm.split('/').includes('..')) {
      reasons.push(`清单文件路径非法（绝对路径或 .. 穿越）: ${fileRel}`);
      continue;
    }
    let content: Buffer | undefined;
    if (input.files && Object.prototype.hasOwnProperty.call(input.files, fileRel)) {
      content = Buffer.isBuffer(input.files[fileRel]) ? (input.files[fileRel] as Buffer) : Buffer.from(input.files[fileRel] as any);
    } else if (input.baseDir) {
      const full = path.resolve(input.baseDir, fileRel);
      const relCheck = path.relative(path.resolve(input.baseDir), full);
      if (relCheck.startsWith('..') || path.isAbsolute(relCheck)) {
        reasons.push(`清单文件路径越界: ${fileRel}`);
        continue;
      }
      if (fs.existsSync(full) && fs.statSync(full).isFile()) {
        if (baseReal) {
          const fileReal = safeRealpath(full);
          const relReal = path.relative(baseReal, fileReal);
          if (relReal.startsWith('..') || path.isAbsolute(relReal)) {
            reasons.push(`清单文件 realpath 逃逸包目录: ${fileRel}`);
            continue;
          }
        }
        content = fs.readFileSync(full);
      } else {
        reasons.push(`清单文件不存在: ${fileRel}`);
        continue;
      }
    }
    if (content) {
      const actual = sha256Hex(content);
      if (actual !== expected) {
        reasons.push(`文件哈希不匹配: ${fileRel}`);
      } else {
        verifiedFiles++;
      }
    }
  }

  const ok = reasons.length === 0 && signatureOk;
  return { ok, valid: ok, reasons, verifiedFiles };
}

function safeRealpath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function canAutoInstallImpl(
  inputOrManifest: CanAutoInstallInput | Record<string, unknown>,
  maybeOpts?: CanAutoInstallInput,
): CanAutoInstallResult {
  let trustTier: string | undefined;
  let sandboxTier: string | undefined;
  let granted: string[];
  let next: string[];
  let tofuTrusted: boolean | undefined;

  if (maybeOpts) {
    const manifest = (inputOrManifest ?? {}) as Record<string, any>;
    trustTier = maybeOpts.trustTier ?? (manifest.trustTier as string | undefined);
    sandboxTier = maybeOpts.sandboxTier ?? (manifest.sandboxTier as string | undefined);
    granted = maybeOpts.grantedPermissions ?? maybeOpts.oldPermissions ?? [];
    next = maybeOpts.newPermissions ?? [];
    tofuTrusted = maybeOpts.tofuTrusted;
  } else {
    const o = (inputOrManifest ?? {}) as CanAutoInstallInput;
    const m = (o.manifest ?? {}) as Record<string, unknown>;
    trustTier = o.trustTier ?? (m.trustTier as string | undefined);
    sandboxTier = o.sandboxTier ?? (m.sandboxTier as string | undefined);
    granted = o.grantedPermissions ?? o.oldPermissions ?? [];
    next = o.newPermissions ?? [];
    tofuTrusted = o.tofuTrusted;
  }

  const reasons: string[] = [];
  const tierNorm = String(trustTier ?? '').toLowerCase().replace(/[\s_-]/g, '');

  if (tierNorm === 'aigenerated' || tierNorm === 'localaigenerated') {
    reasons.push('AI Generated 来源一律不允许自动安装，必须人工审核确认');
  } else if (trustTier === 'Official' || trustTier === 'official') {
    // Official pinned source is trusted (caller verifies pinned key via verifyPackageDir).
  } else if (trustTier === 'Community' || trustTier === 'community') {
    if (tofuTrusted !== true) {
      reasons.push('Community 来源尚未完成 TOFU 信任确认（tofuTrusted 必须为 true，未信任或 undefined 不放行）');
    }
  } else {
    reasons.push(`不可信的来源级别: ${String(trustTier ?? 'unknown')}`);
  }

  if (String(sandboxTier ?? '').toUpperCase() === 'P') {
    reasons.push('sandboxTier 为 P 的插件存在原生/子进程风险，一律需人工审批');
  }

  const grantedSet = new Set(Array.isArray(granted) ? granted : []);
  const added = Array.from(new Set((Array.isArray(next) ? next : []).filter((p) => !grantedSet.has(p))));
  if (added.length > 0) {
    reasons.push(`权限差集非空（新增权限需人工审批）: ${added.join(', ')}`);
  }

  return { ok: reasons.length === 0, reasons, addedPermissions: added, permissionsDiff: added };
}
