import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PigException } from '@pig/contract';
import { CredentialEnvelopeSchema } from './schema.js';
import type { CredentialEnvelope } from './schema.js';

export type ProtectionMode = 'dpapi' | 'keychain' | 'secret-service' | 'file_key' | 'passphrase';

export interface CredentialVaultOptions {
  dir: string;
  protection?: ProtectionMode;
  passphrase?: string;
  kdfMemory?: number;
}

const AAD = Buffer.from('PIG-VAULT-A256GCM-v1', 'utf8');
const DEFAULT_KDF = { memory: 65536, passes: 3, parallelism: 1 };

export function redactSecrets(text: string, secrets: string[]): string {
  if (!text) return text;
  const list = (secrets ?? [])
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .sort((a, b) => b.length - a.length);
  let out = text;
  for (const s of list) {
    if (out.includes(s)) out = out.split(s).join('[REDACTED]');
  }
  return out;
}

/** 递归收集秘密对象中的字符串叶子（≥4 字符），用于 Host 代理注入后的回显脱敏。 */
export function collectSecretStrings(secret: unknown): string[] {
  const out = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === 'string') {
      if (v.length >= 4) out.add(v);
    } else if (Array.isArray(v)) {
      for (const x of v) visit(x);
    } else if (v && typeof v === 'object') {
      for (const val of Object.values(v as Record<string, unknown>)) visit(val);
    }
  };
  visit(secret);
  return Array.from(out);
}

/** 跨插件权限交集（父/子或插件互调 effectiveScope = 各调用方权限交集，支持 * 通配）。 */
export function intersectPermissionScopes(...scopeLists: string[][]): string[] {
  if (scopeLists.length === 0) return [];
  const candidates = new Set(scopeLists[0] ?? []);
  const out: string[] = [];
  for (const cand of candidates) {
    const ok = scopeLists.every((list) =>
      list.some((s) => s === cand || s === '*' || (s.endsWith('*') && cand.startsWith(s.slice(0, -1)))),
    );
    if (ok) out.push(cand);
  }
  return out;
}

function atomicWriteFile(filePath: string, data: string | Buffer, mode = 0o600): void {
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function assertSafeRef(credentialRef: string): void {
  if (!credentialRef || !/^[A-Za-z0-9_-]+$/.test(credentialRef)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Invalid credentialRef format');
  }
}

function aesEncrypt(key: Buffer, plaintext: Buffer, aad?: Buffer): { iv: string; ciphertext: string; authTag: string } {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  if (aad) cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return { iv: iv.toString('base64'), ciphertext: enc.toString('base64'), authTag: tag.toString('base64') };
}

function aesDecrypt(key: Buffer, ivB64: string, ctB64: string, tagB64: string, aad?: Buffer): Buffer {
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]);
}

function deriveKek(passphrase: string, salt: Buffer, params?: Record<string, number>): { kek: Buffer; kdf: 'argon2id' | 'scrypt'; params: Record<string, number> } {
  const mem = params?.memory ?? params?.m ?? DEFAULT_KDF.memory;
  const passes = params?.passes ?? params?.t ?? DEFAULT_KDF.passes;
  const parallelism = params?.parallelism ?? params?.p ?? DEFAULT_KDF.parallelism;
  const argon2Sync = (crypto as unknown as {
    argon2Sync?: (alg: string, opts: Record<string, unknown>) => Buffer;
  }).argon2Sync;
  if (typeof argon2Sync === 'function') {
    const kek = argon2Sync.call(crypto, 'argon2id', {
      message: Buffer.from(passphrase, 'utf8'),
      nonce: salt,
      parallelism,
      memory: mem,
      passes,
      tagLength: 32,
      hashLength: 32,
    });
    return {
      kek: Buffer.from(kek),
      kdf: 'argon2id',
      params: { memory: mem, passes, parallelism, m: mem, t: passes, p: parallelism },
    };
  }
  // Fallback: built-in scrypt (or hash-wasm handled in async init if needed).
  const kek = crypto.scryptSync(passphrase, salt, 32, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return { kek, kdf: 'scrypt', params: { N: 16384, r: 8, p: 1, memory: 16384, passes: 1, parallelism: 8 } };
}

interface DpapiBinding {
  protect: (data: Buffer) => Buffer;
  unprotect: (blob: Buffer) => Buffer;
}

const DPAPI_TIMEOUT_MS = 10_000;
const DPAPI_PS_BATCH_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  '$ProgressPreference = \'SilentlyContinue\'',
  'Add-Type -AssemblyName System.Security',
  '$req = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser',
  '$lines = New-Object System.Collections.Generic.List[string]',
  'foreach ($item in @($req.ops)) {',
  '  $bytes = [Convert]::FromBase64String([string]$item.b64)',
  '  if ($item.op -eq "protect") {',
  '    $p = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)',
  '    $u = [System.Security.Cryptography.ProtectedData]::Unprotect($p, $null, $scope)',
  '    if ([Convert]::ToBase64String($u) -ne ([string]$item.b64)) { throw "DPAPI protect roundtrip mismatch" }',
  '    $lines.Add([Convert]::ToBase64String($p))',
  '  } elseif ($item.op -eq "unprotect") {',
  '    $u = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $null, $scope)',
  '    $lines.Add([Convert]::ToBase64String($u))',
  '  } elseif ($item.op -eq "selftest") {',
  '    $p = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $null, $scope)',
  '    $u = [System.Security.Cryptography.ProtectedData]::Unprotect($p, $null, $scope)',
  '    if ([Convert]::ToBase64String($u) -ne ([string]$item.b64)) { throw "DPAPI selftest roundtrip mismatch" }',
  '    $lines.Add("OK:" + [Convert]::ToBase64String($p))',
  '  } else { throw "Unsupported DPAPI batch op" }',
  '}',
  '[Console]::Out.Write(($lines -join "`n"))',
].join('\n');

type DpapiBatchOp = { op: 'protect' | 'unprotect' | 'selftest'; data: Buffer };

/**
 * 在单次 PowerShell 进程内执行一批 DPAPI 操作（自检/Protect/Unprotect），降低 PowerShell 冷启动开销。
 * 所有密钥字节仅以 base64 经 stdin JSON 传入，绝不写命令行参数。
 */
function runDpapiBatch(ops: DpapiBatchOp[]): string[] {
  const payload = JSON.stringify({
    ops: ops.map((o) => ({ op: o.op, b64: o.data.toString('base64') })),
  });
  const res = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', DPAPI_PS_BATCH_SCRIPT], {
    input: payload,
    encoding: 'utf8',
    timeout: DPAPI_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    windowsHide: true,
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.signal) throw new Error(`PowerShell DPAPI terminated by signal ${res.signal}`);
  if (res.status !== 0) {
    const errText = String(res.stderr || '').trim().slice(0, 400);
    throw new Error(`PowerShell DPAPI exited with code ${res.status}: ${errText}`);
  }
  const lines = String(res.stdout || '').trim().split(/\r?\n/);
  if (lines.length !== ops.length) {
    throw new Error(`DPAPI batch result count mismatch: expected ${ops.length}, got ${lines.length}`);
  }
  return lines;
}

function decodeB64Strict(text: string, label: string): Buffer {
  const t = text.trim();
  if (!t || !/^[A-Za-z0-9+/]+={0,2}$/.test(t) || t.length % 4 !== 0) {
    throw new Error(`Invalid base64 returned by DPAPI ${label}`);
  }
  return Buffer.from(t, 'base64');
}

function makeDpapiBinding(): DpapiBinding {
  return {
    protect: (data: Buffer) => decodeB64Strict(runDpapiBatch([{ op: 'protect', data }])[0], 'protect'),
    unprotect: (blob: Buffer) => decodeB64Strict(runDpapiBatch([{ op: 'unprotect', data: blob }])[0], 'unprotect'),
  };
}

function loadDpapiSync(): { binding: DpapiBinding | null; reason?: string } {
  if (process.platform !== 'win32') return { binding: null, reason: `non_windows_platform:${process.platform}` };
  try {
    const binding = makeDpapiBinding();
    // Real roundtrip self-check in 1 PowerShell process (encrypt random test bytes, decrypt, compare).
    const selfLine = runDpapiBatch([{ op: 'selftest', data: crypto.randomBytes(32) }])[0];
    if (!selfLine.startsWith('OK:')) return { binding: null, reason: 'dpapi_selftest_missing_ok_marker' };
    return { binding };
  } catch (err) {
    return { binding: null, reason: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * 单次 PowerShell 批处理完成 roundtrip 自检 + 主密钥解保护或保护，返回已验证的明文 KEK 与 DPAPI 密文。
 */
function bootstrapDpapiMasterKey(existingBlob?: Buffer, rawKeyCandidate?: Buffer): { key: Buffer; blob: Buffer } {
  const testBytes = crypto.randomBytes(32);
  if (existingBlob) {
    const lines = runDpapiBatch([
      { op: 'selftest', data: testBytes },
      { op: 'unprotect', data: existingBlob },
    ]);
    if (!lines[0].startsWith('OK:')) throw new Error('DPAPI selftest failed');
    const key = decodeB64Strict(lines[1], 'unprotect-master');
    if (key.length !== 32) throw new Error('Unprotected DPAPI master key must be 32 bytes');
    return { key, blob: existingBlob };
  }
  const key = rawKeyCandidate ?? crypto.randomBytes(32);
  if (key.length !== 32) throw new Error('Master key must be 32 bytes');
  const lines = runDpapiBatch([
    { op: 'selftest', data: testBytes },
    { op: 'protect', data: key },
  ]);
  if (!lines[0].startsWith('OK:')) throw new Error('DPAPI selftest failed');
  const blob = decodeB64Strict(lines[1], 'protect-master');
  if (blob.length === 0) throw new Error('Protected DPAPI master key blob is empty');
  return { key, blob };
}

const KEYCHAIN_TIMEOUT_MS = 10_000;
const KEYCHAIN_SERVICE = 'ai.pig.vault';
const SECURITY_BIN = '/usr/bin/security';

interface KeychainLocator {
  service: string;
  account: string;
}

function assertSafeKeychainToken(value: string, label: string): void {
  if (!value || !/^[A-Za-z0-9._-]+$/.test(value)) {
    throw new Error(`Invalid macOS Keychain ${label}`);
  }
}

/**
 * Write a hex secret into macOS Keychain via `/usr/bin/security -i` stdin so the key never appears in argv.
 */
function keychainSetHex(service: string, account: string, hexValue: string): void {
  assertSafeKeychainToken(service, 'service');
  assertSafeKeychainToken(account, 'account');
  if (!/^[0-9a-f]+$/i.test(hexValue)) throw new Error('Invalid hex value for Keychain');
  const res = spawnSync(SECURITY_BIN, ['-i'], {
    input: `add-generic-password -U -s "${service}" -a "${account}" -w "${hexValue}"\n`,
    encoding: 'utf8',
    timeout: KEYCHAIN_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.signal) throw new Error(`security add-generic-password terminated by ${res.signal}`);
  if (res.status !== 0) {
    throw new Error(`security add-generic-password exited with code ${res.status}: ${String(res.stderr || '').trim().slice(0, 300)}`);
  }
}

function keychainGetHex(service: string, account: string): string {
  assertSafeKeychainToken(service, 'service');
  assertSafeKeychainToken(account, 'account');
  const res = spawnSync(SECURITY_BIN, ['find-generic-password', '-s', service, '-a', account, '-w'], {
    encoding: 'utf8',
    timeout: KEYCHAIN_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.signal) throw new Error(`security find-generic-password terminated by ${res.signal}`);
  if (res.status !== 0) {
    throw new Error(`security find-generic-password exited with code ${res.status}: ${String(res.stderr || '').trim().slice(0, 300)}`);
  }
  const hex = String(res.stdout || '').trim();
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length % 2 !== 0) {
    throw new Error('Invalid hex payload returned by macOS Keychain');
  }
  return hex;
}

function keychainDeleteBestEffort(service: string, account: string): void {
  try {
    assertSafeKeychainToken(service, 'service');
    assertSafeKeychainToken(account, 'account');
    spawnSync(SECURITY_BIN, ['delete-generic-password', '-s', service, '-a', account], {
      encoding: 'utf8',
      timeout: KEYCHAIN_TIMEOUT_MS,
      killSignal: 'SIGKILL',
    });
  } catch {
    // best-effort cleanup
  }
}

function runKeychainSelfTest(): void {
  if (process.platform !== 'darwin') throw new Error(`non_darwin_platform:${process.platform}`);
  const testAccount = `selftest-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const probeHex = crypto.randomBytes(32).toString('hex');
  try {
    keychainSetHex(KEYCHAIN_SERVICE, testAccount, probeHex);
    const readBack = keychainGetHex(KEYCHAIN_SERVICE, testAccount);
    if (readBack !== probeHex) throw new Error('macOS Keychain selftest roundtrip mismatch');
  } finally {
    keychainDeleteBestEffort(KEYCHAIN_SERVICE, testAccount);
  }
}

function bootstrapKeychainMasterKey(
  existingLocator?: KeychainLocator,
  rawKeyCandidate?: Buffer,
): { key: Buffer; locator: KeychainLocator } {
  if (process.platform !== 'darwin') throw new Error(`non_darwin_platform:${process.platform}`);
  if (existingLocator) {
    const hex = keychainGetHex(existingLocator.service, existingLocator.account);
    const key = Buffer.from(hex, 'hex');
    if (key.length !== 32) throw new Error('Keychain master key must be 32 bytes');
    return { key, locator: existingLocator };
  }
  runKeychainSelfTest();
  const key = rawKeyCandidate ?? crypto.randomBytes(32);
  if (key.length !== 32) throw new Error('Master key must be 32 bytes');
  const locator: KeychainLocator = {
    service: KEYCHAIN_SERVICE,
    account: `kek-${crypto.randomBytes(12).toString('hex')}`,
  };
  keychainSetHex(locator.service, locator.account, key.toString('hex'));
  const verifiedHex = keychainGetHex(locator.service, locator.account);
  if (!Buffer.from(verifiedHex, 'hex').equals(key)) {
    keychainDeleteBestEffort(locator.service, locator.account);
    throw new Error('macOS Keychain master key verification mismatch');
  }
  return { key, locator };
}

const SECRET_TOOL_BIN = '/usr/bin/secret-tool';
const SECRET_TOOL_TIMEOUT_MS = 10_000;

function secretToolSetHex(service: string, account: string, hexValue: string): void {
  assertSafeKeychainToken(service, 'service');
  assertSafeKeychainToken(account, 'account');
  if (!/^[0-9a-f]+$/i.test(hexValue)) throw new Error('Invalid hex value for Secret Service');
  const res = spawnSync(SECRET_TOOL_BIN, ['store', '--label=PIG Vault Master Key', 'service', service, 'account', account], {
    input: hexValue + '\n',
    encoding: 'utf8',
    timeout: SECRET_TOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.signal) throw new Error(`secret-tool store terminated by ${res.signal}`);
  if (res.status !== 0) {
    throw new Error(`secret-tool store exited with code ${res.status}: ${String(res.stderr || '').trim().slice(0, 300)}`);
  }
}

function secretToolGetHex(service: string, account: string): string {
  assertSafeKeychainToken(service, 'service');
  assertSafeKeychainToken(account, 'account');
  const res = spawnSync(SECRET_TOOL_BIN, ['lookup', 'service', service, 'account', account], {
    encoding: 'utf8',
    timeout: SECRET_TOOL_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    maxBuffer: 4 * 1024 * 1024,
  });
  if (res.error) throw res.error;
  if (res.signal) throw new Error(`secret-tool lookup terminated by ${res.signal}`);
  if (res.status !== 0) {
    throw new Error(`secret-tool lookup exited with code ${res.status}: ${String(res.stderr || '').trim().slice(0, 300)}`);
  }
  const hex = String(res.stdout || '').trim();
  if (!/^[0-9a-f]+$/i.test(hex) || hex.length !== 64) throw new Error('Invalid hex payload returned by secret-tool');
  return hex;
}

function secretToolDeleteBestEffort(service: string, account: string): void {
  try {
    assertSafeKeychainToken(service, 'service');
    assertSafeKeychainToken(account, 'account');
    spawnSync(SECRET_TOOL_BIN, ['clear', 'service', service, 'account', account], {
      encoding: 'utf8', timeout: SECRET_TOOL_TIMEOUT_MS, killSignal: 'SIGKILL',
    });
  } catch { /* best-effort */ }
}

function bootstrapSecretServiceMasterKey(
  existingLocator?: KeychainLocator,
  rawKeyCandidate?: Buffer,
): { key: Buffer; locator: KeychainLocator } {
  if (process.platform !== 'linux') throw new Error(`non_linux_platform:${process.platform}`);
  if (existingLocator) {
    const hex = secretToolGetHex(existingLocator.service, existingLocator.account);
    const key = Buffer.from(hex, 'hex');
    if (key.length !== 32) throw new Error('Secret Service master key must be 32 bytes');
    return { key, locator: existingLocator };
  }
  // Roundtrip self-check on a throwaway entry first
  const selfAccount = `selftest-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  const probeHex = crypto.randomBytes(32).toString('hex');
  try {
    secretToolSetHex(KEYCHAIN_SERVICE, selfAccount, probeHex);
    if (secretToolGetHex(KEYCHAIN_SERVICE, selfAccount) !== probeHex) throw new Error('Secret Service selftest roundtrip mismatch');
  } finally {
    secretToolDeleteBestEffort(KEYCHAIN_SERVICE, selfAccount);
  }
  const key = rawKeyCandidate ?? crypto.randomBytes(32);
  if (key.length !== 32) throw new Error('Master key must be 32 bytes');
  const locator: KeychainLocator = { service: KEYCHAIN_SERVICE, account: `kek-${crypto.randomBytes(12).toString('hex')}` };
  secretToolSetHex(locator.service, locator.account, key.toString('hex'));
  if (secretToolGetHex(locator.service, locator.account) !== key.toString('hex')) {
    secretToolDeleteBestEffort(locator.service, locator.account);
    throw new Error('Secret Service master key verification mismatch');
  }
  return { key, locator };
}

interface VaultProtectionMeta {
  deliveryClass?: 'official_core';
  protection: ProtectionMode;
  reason?: string;
  upgradedFrom?: ProtectionMode;
  updatedAt: string;
}

export class CredentialVault {
  readonly dir: string;
  readonly requestedProtection: ProtectionMode;
  effectiveProtection: ProtectionMode;
  effectiveProtectionLabel: ProtectionMode;

  private readonly secretsDir: string;
  private readonly kekFile: string;
  private readonly kekDpapiFile: string;
  private readonly kekKeychainFile: string;
  private readonly kekSecretServiceFile: string;
  private readonly protectionMetaFile: string;
  private readonly saltFile: string;
  private readonly verifierFile: string;
  private readonly kdfMemory: number;
  private passphrase: string | undefined;
  private cachedKek: Buffer | null = null;
  private cachedSalt: Buffer | null = null;
  private dpapiBinding: DpapiBinding | null = null;
  private keychainLocator: KeychainLocator | null = null;
  private secretServiceLocator: KeychainLocator | null = null;
  private cachedMasterKek: Buffer | null = null;
  private protectionReason: string | undefined;

  constructor(opts: CredentialVaultOptions) {
    this.dir = path.resolve(opts.dir);
    this.secretsDir = path.join(this.dir, 'secrets');
    this.kekFile = path.join(this.dir, 'kek.bin');
    this.kekDpapiFile = path.join(this.dir, 'kek.dpapi');
    this.kekKeychainFile = path.join(this.dir, 'kek.keychain.json');
    this.kekSecretServiceFile = path.join(this.dir, 'kek.secret-service.json');
    this.protectionMetaFile = path.join(this.dir, 'vault-protection.json');
    this.saltFile = path.join(this.dir, 'kdf-salt.bin');
    this.verifierFile = path.join(this.dir, 'passphrase.verifier');
    this.kdfMemory = opts.kdfMemory ?? DEFAULT_KDF.memory;
    fs.mkdirSync(this.secretsDir, { recursive: true });

    const storedMeta = this.readProtectionMeta();
    // 磁盘 KEK 若已是 DPAPI 或 macOS Keychain 保护，重开时必须按原原生保护方式加载；
    // 调用方默认参数 protection:'file_key' 不得触发新建 file KEK（降级须显式调 upgradeProtection('file_key')）。
    const hasExistingDpapiKek = storedMeta?.protection === 'dpapi' && fs.existsSync(this.kekDpapiFile);
    const hasExistingKeychainKek = storedMeta?.protection === 'keychain' && fs.existsSync(this.kekKeychainFile);
    const hasExistingSecretServiceKek = storedMeta?.protection === 'secret-service' && fs.existsSync(this.kekSecretServiceFile);
    const requested: ProtectionMode = hasExistingDpapiKek
      ? 'dpapi'
      : hasExistingKeychainKek
        ? 'keychain'
        : hasExistingSecretServiceKek
          ? 'secret-service'
          : (opts.protection ?? storedMeta?.protection ?? (process.platform === 'win32' ? 'dpapi' : 'file_key'));
    this.requestedProtection = requested;
    this.passphrase = opts.passphrase;

    if (this.requestedProtection === 'dpapi') {
      try {
        if (process.platform !== 'win32') throw new Error(`non_windows_platform:${process.platform}`);
        const existingBlob = fs.existsSync(this.kekDpapiFile) ? fs.readFileSync(this.kekDpapiFile) : undefined;
        let rawCandidate: Buffer | undefined;
        if (!existingBlob && fs.existsSync(this.kekFile)) {
          rawCandidate = fs.readFileSync(this.kekFile);
        }
        const { key, blob } = bootstrapDpapiMasterKey(existingBlob, rawCandidate);
        if (!existingBlob) {
          atomicWriteFile(this.kekDpapiFile, blob, 0o600);
          if (!fs.readFileSync(this.kekDpapiFile).equals(blob)) {
            throw new Error('DPAPI kek.dpapi disk write verification failed');
          }
          if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
        }
        this.cachedMasterKek = key;
        this.dpapiBinding = makeDpapiBinding();
        this.effectiveProtection = 'dpapi';
        this.effectiveProtectionLabel = 'dpapi';
        this.protectionReason = undefined;
        this.writeProtectionMeta({ protection: 'dpapi', updatedAt: new Date().toISOString() });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (fs.existsSync(this.kekDpapiFile) && !fs.existsSync(this.kekFile)) {
          throw new PigException('PIG_PRECONDITION_FAILED', `DPAPI unavailable for DPAPI-protected vault: ${reason}`, {
            cause: err,
            retryable: false,
          });
        }
        // 真实 roundtrip 自检失败（或非 Windows）：回退 file_key 并在 meta 记录原因。
        this.effectiveProtection = 'file_key';
        this.effectiveProtectionLabel = 'file_key';
        this.protectionReason = reason || 'dpapi_roundtrip_failed';
        this.ensureFileKek();
        this.writeProtectionMeta({
          protection: 'file_key',
          reason: this.protectionReason,
          updatedAt: new Date().toISOString(),
        });
      }
    } else if (this.requestedProtection === 'keychain') {
      try {
        if (process.platform !== 'darwin') throw new Error(`non_darwin_platform:${process.platform}`);
        const existingLocator = this.readKeychainLocator();
        let rawCandidate: Buffer | undefined;
        if (!existingLocator && fs.existsSync(this.kekFile)) {
          rawCandidate = fs.readFileSync(this.kekFile);
        }
        const { key, locator } = bootstrapKeychainMasterKey(existingLocator ?? undefined, rawCandidate);
        if (!existingLocator) {
          atomicWriteFile(this.kekKeychainFile, JSON.stringify(locator, null, 2), 0o600);
          if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
        }
        this.cachedMasterKek = key;
        this.keychainLocator = locator;
        this.effectiveProtection = 'keychain';
        this.effectiveProtectionLabel = 'keychain';
        this.protectionReason = undefined;
        this.writeProtectionMeta({ protection: 'keychain', updatedAt: new Date().toISOString() });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (fs.existsSync(this.kekKeychainFile) && !fs.existsSync(this.kekFile)) {
          throw new PigException('PIG_PRECONDITION_FAILED', `macOS Keychain unavailable for keychain-protected vault: ${reason}`, {
            cause: err,
            retryable: false,
          });
        }
        // 真实 roundtrip 自检失败（或非 macOS）：回退 file_key 并在 meta 记录原因。
        this.effectiveProtection = 'file_key';
        this.effectiveProtectionLabel = 'file_key';
        this.protectionReason = reason || 'keychain_roundtrip_failed';
        this.ensureFileKek();
        this.writeProtectionMeta({
          protection: 'file_key',
          reason: this.protectionReason,
          updatedAt: new Date().toISOString(),
        });
      }
    } else if (this.requestedProtection === 'secret-service') {
      try {
        if (process.platform !== 'linux') throw new Error(`non_linux_platform:${process.platform}`);
        const existingLocator = this.readSecretServiceLocator();
        let rawCandidate: Buffer | undefined;
        if (!existingLocator && fs.existsSync(this.kekFile)) rawCandidate = fs.readFileSync(this.kekFile);
        const { key, locator } = bootstrapSecretServiceMasterKey(existingLocator ?? undefined, rawCandidate);
        if (!existingLocator) {
          atomicWriteFile(this.kekSecretServiceFile, JSON.stringify(locator, null, 2), 0o600);
          if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
        }
        this.cachedMasterKek = key;
        this.secretServiceLocator = locator;
        this.effectiveProtection = 'secret-service';
        this.effectiveProtectionLabel = 'secret-service';
        this.protectionReason = undefined;
        this.writeProtectionMeta({ protection: 'secret-service', updatedAt: new Date().toISOString() });
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        if (fs.existsSync(this.kekSecretServiceFile) && !fs.existsSync(this.kekFile)) {
          throw new PigException('PIG_PRECONDITION_FAILED', `Secret Service unavailable for secret-service-protected vault: ${reason}`, {
            cause: err,
            retryable: false,
          });
        }
        this.effectiveProtection = 'file_key';
        this.effectiveProtectionLabel = 'file_key';
        this.protectionReason = reason || 'secret_service_roundtrip_failed';
        this.ensureFileKek();
        this.writeProtectionMeta({ protection: 'file_key', reason: this.protectionReason, updatedAt: new Date().toISOString() });
      }
    } else {
      this.effectiveProtection = this.requestedProtection;
      this.effectiveProtectionLabel = this.effectiveProtection;
      if (this.effectiveProtection === 'file_key') {
        this.ensureFileKek();
        if (!storedMeta || storedMeta.protection !== 'file_key') {
          this.writeProtectionMeta({ protection: 'file_key', updatedAt: new Date().toISOString() });
        }
      }
      if (this.effectiveProtection === 'passphrase' && opts.passphrase) {
        this.passphrase = undefined;
        this.unlock(opts.passphrase);
      }
    }
  }

  private readKeychainLocator(): KeychainLocator | null {
    try {
      if (!fs.existsSync(this.kekKeychainFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.kekKeychainFile, 'utf8')) as Partial<KeychainLocator>;
      if (typeof parsed?.service === 'string' && typeof parsed?.account === 'string') {
        return { service: parsed.service, account: parsed.account };
      }
      return null;
    } catch {
      return null;
    }
  }

  private readSecretServiceLocator(): KeychainLocator | null {
    try {
      if (!fs.existsSync(this.kekSecretServiceFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.kekSecretServiceFile, 'utf8')) as Partial<KeychainLocator>;
      if (typeof parsed?.service === 'string' && typeof parsed?.account === 'string') {
        return { service: parsed.service, account: parsed.account };
      }
      return null;
    } catch {
      return null;
    }
  }

  destroySecretServiceEntry(): void {
    const locator = this.secretServiceLocator ?? this.readSecretServiceLocator();
    if (locator) secretToolDeleteBestEffort(locator.service, locator.account);
    this.secretServiceLocator = null;
  }

  /** Remove this vault's macOS Keychain master key item (for uninstall or test teardown). */
  destroyKeychainEntry(): void {
    const locator = this.keychainLocator ?? this.readKeychainLocator();
    if (locator) keychainDeleteBestEffort(locator.service, locator.account);
    this.keychainLocator = null;
  }

  private readProtectionMeta(): VaultProtectionMeta | null {
    try {
      if (!fs.existsSync(this.protectionMetaFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(this.protectionMetaFile, 'utf8')) as VaultProtectionMeta;
      if (
        parsed &&
        (parsed.protection === 'dpapi' ||
          parsed.protection === 'keychain' ||
          parsed.protection === 'secret-service' ||
          parsed.protection === 'file_key' ||
          parsed.protection === 'passphrase')
      ) {
        return parsed;
      }
      return null;
    } catch {
      return null;
    }
  }

  private writeProtectionMeta(meta: VaultProtectionMeta): void {
    atomicWriteFile(
      this.protectionMetaFile,
      JSON.stringify({ deliveryClass: 'official_core' as const, ...meta }, null, 2),
      0o600,
    );
  }

  getProtectionMeta(): { protection: ProtectionMode; effectiveProtection: ProtectionMode; reason?: string } {
    const meta = this.readProtectionMeta();
    return {
      protection: meta?.protection ?? this.requestedProtection,
      effectiveProtection: this.effectiveProtection,
      ...(this.protectionReason ?? meta?.reason ? { reason: (this.protectionReason ?? meta?.reason)! } : {}),
    };
  }

  private ensureDpapiKek(binding: DpapiBinding): Buffer {
    if (this.cachedMasterKek && this.cachedMasterKek.length === 32) return this.cachedMasterKek;
    void binding;
    if (!this.dpapiBinding) this.dpapiBinding = makeDpapiBinding();
    if (fs.existsSync(this.kekDpapiFile)) {
      const { key } = bootstrapDpapiMasterKey(fs.readFileSync(this.kekDpapiFile));
      this.cachedMasterKek = key;
      return key;
    }
    let key: Buffer;
    if (fs.existsSync(this.kekFile)) {
      key = fs.readFileSync(this.kekFile);
      if (key.length !== 32) throw new Error('Existing kek.bin must be 32 bytes');
    } else {
      key = crypto.randomBytes(32);
    }
    const { blob: protectedBlob } = bootstrapDpapiMasterKey(undefined, key);
    atomicWriteFile(this.kekDpapiFile, protectedBlob, 0o600);
    if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
    this.cachedMasterKek = key;
    return key;
  }

  getEffectiveProtection(): ProtectionMode {
    return this.effectiveProtection;
  }

  /** Platform Profile `vaultProtection` 元信息查询：返回实际生效保护方式与回退原因（如有）。 */
  vaultProtection(): {
    vaultProtection: ProtectionMode;
    protection: ProtectionMode;
    effectiveProtection: ProtectionMode;
    requestedProtection: ProtectionMode;
    reason?: string;
  } {
    const meta = this.getProtectionMeta();
    return {
      vaultProtection: this.effectiveProtection,
      protection: meta.protection,
      effectiveProtection: this.effectiveProtection,
      requestedProtection: this.requestedProtection,
      ...(meta.reason ? { reason: meta.reason } : {}),
    };
  }

  getVaultProtection(): ReturnType<CredentialVault['vaultProtection']> {
    return this.vaultProtection();
  }

  /**
   * 升级/迁移主密钥保护方式（默认升级到 DPAPI）。
   * 迁移前做真实 DPAPI 自检 + KEK 保护/解保护校验；失败时保留原保护方式、返回 ok:false 并在 meta 记录原因。
   * file_key <-> dpapi 共享同一 32 字节主密钥（只改变主密钥在磁盘上的保护形态），已有信封无需重加密即可继续解密。
   */
  upgradeProtection(target: ProtectionMode = 'dpapi'): {
    deliveryClass: 'official_core';
    ok: boolean;
    previousProtection: ProtectionMode;
    effectiveProtection: ProtectionMode;
    reason?: string;
  } {
    const prev = this.effectiveProtection;
    if (target === prev) {
      return { deliveryClass: 'official_core', ok: true, previousProtection: prev, effectiveProtection: prev };
    }
    if (target !== 'dpapi' && target !== 'keychain' && target !== 'secret-service' && target !== 'file_key') {
      throw new PigException('PIG_INVALID_ARGUMENT', `upgradeProtection target must be dpapi, keychain, secret-service, or file_key, got ${String(target)}`);
    }
    const prevMeta = this.readProtectionMeta();
    if (target === 'secret-service') {
      try {
        if (process.platform !== 'linux') throw new Error(`non_linux_platform:${process.platform}`);
        let kek: Buffer;
        let oldPassphraseKek: Buffer | null = null;
        if (prev !== 'passphrase') {
          kek = Buffer.from(this.getMasterKek());
        } else {
          oldPassphraseKek = this.derivePassphraseKek();
          kek = crypto.randomBytes(32);
        }
        const { locator } = bootstrapSecretServiceMasterKey(undefined, kek);
        atomicWriteFile(this.kekSecretServiceFile, JSON.stringify(locator, null, 2), 0o600);
        if (oldPassphraseKek) this.rewrapAllEnvelopes(oldPassphraseKek, kek);
        if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
        this.secretServiceLocator = locator;
        this.cachedMasterKek = kek;
        this.effectiveProtection = 'secret-service';
        this.effectiveProtectionLabel = 'secret-service';
        this.protectionReason = undefined;
        this.writeProtectionMeta({ protection: 'secret-service', upgradedFrom: prev, updatedAt: new Date().toISOString() });
        return { deliveryClass: 'official_core', ok: true, previousProtection: prev, effectiveProtection: 'secret-service' };
      } catch (err) {
        const failReason = err instanceof Error ? err.message : String(err);
        this.writeProtectionMeta({
          protection: prev,
          ...(prevMeta?.reason ? { reason: prevMeta.reason } : {}),
          lastUpgradeAttempt: { target: 'secret-service', ok: false, reason: failReason, at: new Date().toISOString() },
          updatedAt: new Date().toISOString(),
        } as VaultProtectionMeta);
        this.protectionReason = failReason;
        return { deliveryClass: 'official_core', ok: false, previousProtection: prev, effectiveProtection: prev, reason: failReason };
      }
    }
    if (target === 'keychain') {
      try {
        if (process.platform !== 'darwin') throw new Error(`non_darwin_platform:${process.platform}`);
        let kek: Buffer;
        let oldPassphraseKek: Buffer | null = null;
        if (prev !== 'passphrase') {
          kek = Buffer.from(this.getMasterKek());
        } else {
          oldPassphraseKek = this.derivePassphraseKek();
          kek = crypto.randomBytes(32);
        }
        const { locator } = bootstrapKeychainMasterKey(undefined, kek);
        atomicWriteFile(this.kekKeychainFile, JSON.stringify(locator, null, 2), 0o600);
        if (oldPassphraseKek) this.rewrapAllEnvelopes(oldPassphraseKek, kek);
        if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
        this.keychainLocator = locator;
        this.cachedMasterKek = kek;
        this.effectiveProtection = 'keychain';
        this.effectiveProtectionLabel = 'keychain';
        this.protectionReason = undefined;
        this.writeProtectionMeta({ protection: 'keychain', upgradedFrom: prev, updatedAt: new Date().toISOString() });
        return { deliveryClass: 'official_core', ok: true, previousProtection: prev, effectiveProtection: 'keychain' };
      } catch (err) {
        const failReason = err instanceof Error ? err.message : String(err);
        atomicWriteFile(
          this.protectionMetaFile,
          JSON.stringify(
            {
              deliveryClass: 'official_core',
              protection: prev,
              ...(prevMeta?.reason ? { reason: prevMeta.reason } : {}),
              lastUpgradeAttempt: { target: 'keychain', ok: false, reason: failReason, at: new Date().toISOString() },
              updatedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          0o600,
        );
        this.protectionReason = failReason;
        return { deliveryClass: 'official_core', ok: false, previousProtection: prev, effectiveProtection: prev, reason: failReason };
      }
    }
    if (target === 'dpapi') {
      try {
        if (process.platform !== 'win32') throw new Error(`non_windows_platform:${process.platform}`);
        let kek: Buffer;
        let oldPassphraseKek: Buffer | null = null;
        if (prev !== 'passphrase') {
          kek = Buffer.from(this.getMasterKek());
        } else {
          // passphrase vault -> fresh random master key; re-wrap DEKs only after DPAPI key persisted.
          oldPassphraseKek = this.derivePassphraseKek();
          kek = crypto.randomBytes(32);
        }
        // Real roundtrip self-check + master key protect verification in a single PowerShell process.
        const { blob } = bootstrapDpapiMasterKey(undefined, kek);
        atomicWriteFile(this.kekDpapiFile, blob, 0o600);
        if (!fs.readFileSync(this.kekDpapiFile).equals(blob)) {
          throw new Error('DPAPI kek.dpapi disk write verification failed');
        }
        if (oldPassphraseKek) this.rewrapAllEnvelopes(oldPassphraseKek, kek);
        if (fs.existsSync(this.kekFile)) fs.rmSync(this.kekFile, { force: true });
        this.dpapiBinding = makeDpapiBinding();
        this.cachedMasterKek = kek;
        this.effectiveProtection = 'dpapi';
        this.effectiveProtectionLabel = 'dpapi';
        this.protectionReason = undefined;
        this.writeProtectionMeta({ protection: 'dpapi', upgradedFrom: prev, updatedAt: new Date().toISOString() });
        return { deliveryClass: 'official_core', ok: true, previousProtection: prev, effectiveProtection: 'dpapi' };
      } catch (err) {
        const failReason = err instanceof Error ? err.message : String(err);
        atomicWriteFile(
          this.protectionMetaFile,
          JSON.stringify(
            {
              deliveryClass: 'official_core',
              protection: prev,
              ...(prevMeta?.reason ? { reason: prevMeta.reason } : {}),
              lastUpgradeAttempt: { target: 'dpapi', ok: false, reason: failReason, at: new Date().toISOString() },
              updatedAt: new Date().toISOString(),
            },
            null,
            2,
          ),
          0o600,
        );
        this.protectionReason = failReason;
        return { deliveryClass: 'official_core', ok: false, previousProtection: prev, effectiveProtection: prev, reason: failReason };
      }
    }

    // target === 'file_key' (explicit downgrade / migration helper)
    if (prev === 'passphrase') {
      const oldKek = this.derivePassphraseKek();
      const kek = crypto.randomBytes(32);
      atomicWriteFile(this.kekFile, kek, 0o600);
      if (!fs.readFileSync(this.kekFile).equals(kek)) {
        throw new PigException('PIG_INTERNAL', 'kek.bin verification failed during protection change');
      }
      this.rewrapAllEnvelopes(oldKek, kek);
      this.cachedMasterKek = kek;
    } else {
      const kek = Buffer.from(this.getMasterKek());
      atomicWriteFile(this.kekFile, kek, 0o600);
      if (!fs.readFileSync(this.kekFile).equals(kek)) {
        throw new PigException('PIG_INTERNAL', 'kek.bin verification failed during protection change');
      }
      if (fs.existsSync(this.kekDpapiFile)) fs.rmSync(this.kekDpapiFile, { force: true });
      if (prev === 'keychain') {
        this.destroyKeychainEntry();
        if (fs.existsSync(this.kekKeychainFile)) fs.rmSync(this.kekKeychainFile, { force: true });
      }
      if (prev === 'secret-service') {
        this.destroySecretServiceEntry();
        if (fs.existsSync(this.kekSecretServiceFile)) fs.rmSync(this.kekSecretServiceFile, { force: true });
      }
      this.cachedMasterKek = kek;
    }
    this.dpapiBinding = null;
    this.keychainLocator = null;
    this.secretServiceLocator = null;
    this.effectiveProtection = 'file_key';
    this.effectiveProtectionLabel = 'file_key';
    this.protectionReason = undefined;
    this.writeProtectionMeta({ protection: 'file_key', upgradedFrom: prev, updatedAt: new Date().toISOString() });
    return { deliveryClass: 'official_core', ok: true, previousProtection: prev, effectiveProtection: 'file_key' };
  }

  private rewrapAllEnvelopes(oldKek: Buffer, newKek: Buffer): void {
    if (!fs.existsSync(this.secretsDir)) return;
    const files = fs.readdirSync(this.secretsDir).filter((f) => f.endsWith('.json'));
    for (const f of files) {
      const p = path.join(this.secretsDir, f);
      const env = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(p, 'utf8')));
      const dek = aesDecrypt(oldKek, env.dekWrap.iv!, env.wrappedDek, env.dekWrap.authTag!);
      const wrapped = aesEncrypt(newKek, dek);
      dek.fill(0);
      const next: CredentialEnvelope = CredentialEnvelopeSchema.parse({
        ...env,
        wrappedDek: wrapped.ciphertext,
        dekWrap: { alg: 'AES-256-GCM', iv: wrapped.iv, authTag: wrapped.authTag },
        updatedAt: new Date().toISOString(),
      });
      atomicWriteFile(p, JSON.stringify(next, null, 2), 0o600);
    }
  }

  private getMasterKek(): Buffer {
    if (this.effectiveProtection === 'dpapi') {
      if (!this.dpapiBinding) {
        const { binding, reason } = loadDpapiSync();
        if (!binding) {
          throw new PigException('PIG_PRECONDITION_FAILED', `DPAPI unavailable: ${reason ?? 'unknown'}`, { retryable: false });
        }
        this.dpapiBinding = binding;
      }
      return this.ensureDpapiKek(this.dpapiBinding);
    }
    if (this.effectiveProtection === 'keychain') {
      if (this.cachedMasterKek && this.cachedMasterKek.length === 32) return this.cachedMasterKek;
      const locator = this.keychainLocator ?? this.readKeychainLocator();
      if (!locator) {
        throw new PigException('PIG_PRECONDITION_FAILED', 'macOS Keychain locator missing for keychain vault', { retryable: false });
      }
      const { key } = bootstrapKeychainMasterKey(locator);
      this.keychainLocator = locator;
      this.cachedMasterKek = key;
      return key;
    }
    if (this.effectiveProtection === 'secret-service') {
      if (this.cachedMasterKek && this.cachedMasterKek.length === 32) return this.cachedMasterKek;
      const locator = this.secretServiceLocator ?? this.readSecretServiceLocator();
      if (!locator) {
        throw new PigException('PIG_PRECONDITION_FAILED', 'Secret Service locator missing for secret-service vault', { retryable: false });
      }
      const { key } = bootstrapSecretServiceMasterKey(locator);
      this.secretServiceLocator = locator;
      this.cachedMasterKek = key;
      return key;
    }
    return this.ensureFileKek();
  }

  private ensureFileKek(): Buffer {
    if (fs.existsSync(this.kekFile)) {
      try {
        fs.chmodSync(this.kekFile, 0o600);
      } catch {
        // best-effort permissions
      }
      const existing = fs.readFileSync(this.kekFile);
      if (existing.length === 32) return existing;
    }
    const key = crypto.randomBytes(32);
    atomicWriteFile(this.kekFile, key, 0o600);
    try {
      fs.chmodSync(this.kekFile, 0o600);
    } catch {
      // ignore
    }
    return key;
  }

  private getKekForNewSecret(): { kek: Buffer; dekWrapMeta: Omit<CredentialEnvelope['dekWrap'], 'iv' | 'authTag'> } {
    if (this.effectiveProtection === 'file_key' || this.effectiveProtection === 'dpapi' || this.effectiveProtection === 'keychain' || this.effectiveProtection === 'secret-service') {
      return {
        kek: this.getMasterKek(),
        dekWrapMeta: { alg: 'AES-256-GCM' },
      };
    }
    const kek = this.derivePassphraseKek();
    const salt = this.getOrCreateSalt();
    return {
      kek,
      dekWrapMeta: {
        alg: 'AES-256-GCM',
        kdf: 'argon2id',
        salt: salt.toString('base64'),
        params: {
          memory: this.kdfMemory,
          passes: DEFAULT_KDF.passes,
          parallelism: DEFAULT_KDF.parallelism,
          m: this.kdfMemory,
          t: DEFAULT_KDF.passes,
          p: DEFAULT_KDF.parallelism,
        },
      },
    };
  }

  private getOrCreateSalt(): Buffer {
    if (this.cachedSalt) return this.cachedSalt;
    if (fs.existsSync(this.saltFile)) {
      const s = fs.readFileSync(this.saltFile);
      if (s.length >= 16) {
        this.cachedSalt = s;
        return s;
      }
    }
    const salt = crypto.randomBytes(16);
    atomicWriteFile(this.saltFile, salt, 0o600);
    this.cachedSalt = salt;
    return salt;
  }

  private derivePassphraseKek(params?: Record<string, number>): Buffer {
    if (!this.passphrase) {
      throw new PigException('PIG_UNAUTHENTICATED', 'Passphrase vault is locked; call unlock(passphrase) first');
    }
    if (this.cachedKek) return this.cachedKek;
    const salt = this.getOrCreateSalt();
    const derived = deriveKek(this.passphrase, salt, params ?? { ...DEFAULT_KDF, memory: this.kdfMemory });
    this.cachedKek = derived.kek;
    return derived.kek;
  }

  private getKekForEnvelope(env: CredentialEnvelope): Buffer {
    if (this.effectiveProtection === 'file_key' || this.effectiveProtection === 'dpapi' || this.effectiveProtection === 'keychain' || this.effectiveProtection === 'secret-service') {
      return this.getMasterKek();
    }
    const salt = env.dekWrap.salt ? Buffer.from(env.dekWrap.salt, 'base64') : this.getOrCreateSalt();
    if (!this.passphrase) {
      throw new PigException('PIG_UNAUTHENTICATED', 'Passphrase vault is locked; call unlock(passphrase) first');
    }
    const derived = deriveKek(this.passphrase, salt, env.dekWrap.params);
    return derived.kek;
  }

  unlock(passphrase: string): { unlocked: boolean; effectiveProtection: ProtectionMode } {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Passphrase must be a non-empty string');
    }
    const prev = this.passphrase;
    const prevKek = this.cachedKek;
    this.passphrase = passphrase;
    this.cachedKek = null;

    if (fs.existsSync(this.verifierFile)) {
      try {
        const v = JSON.parse(fs.readFileSync(this.verifierFile, 'utf8')) as {
          salt: string;
          iv: string;
          ciphertext: string;
          authTag: string;
          params?: Record<string, number>;
          kdf?: 'argon2id' | 'scrypt';
        };
        const derived = deriveKek(passphrase, Buffer.from(v.salt, 'base64'), v.params);
        const plain = aesDecrypt(derived.kek, v.iv, v.ciphertext, v.authTag).toString('utf8');
        if (plain !== 'PIG_VAULT_UNLOCK_OK') throw new Error('bad passphrase');
      } catch {
        this.passphrase = prev;
        this.cachedKek = prevKek;
        throw new PigException('PIG_UNAUTHENTICATED', 'Invalid passphrase');
      }
    } else {
      // Initialize salt + verifier so future unlocks validate immediately.
      const salt = this.getOrCreateSalt();
      const derived = deriveKek(passphrase, salt, { ...DEFAULT_KDF, memory: this.kdfMemory });
      const enc = aesEncrypt(derived.kek, Buffer.from('PIG_VAULT_UNLOCK_OK', 'utf8'));
      atomicWriteFile(
        this.verifierFile,
        JSON.stringify({
          salt: salt.toString('base64'),
          iv: enc.iv,
          ciphertext: enc.ciphertext,
          authTag: enc.authTag,
          kdf: derived.kdf,
          params: derived.params,
        }),
        0o600,
      );
    }
    return { unlocked: true, effectiveProtection: this.effectiveProtection };
  }

  lock(): void {
    this.passphrase = undefined;
    if (this.cachedKek) {
      this.cachedKek.fill(0);
      this.cachedKek = null;
    }
  }

  private envelopePath(credentialRef: string): string {
    assertSafeRef(credentialRef);
    return path.join(this.secretsDir, `${credentialRef}.json`);
  }

  private encryptEnvelope(
    credentialRef: string,
    secret: unknown,
    keyVersion: number,
    opts?: { label?: string; expiresAt?: string; createdAt?: string },
  ): CredentialEnvelope {
    const { kek, dekWrapMeta } = this.getKekForNewSecret();
    const dek = crypto.randomBytes(32);
    const plainText = secret === undefined ? 'null' : JSON.stringify(secret);
    const enc = aesEncrypt(dek, Buffer.from(plainText, 'utf8'), AAD);
    const wrapped = aesEncrypt(kek, dek);
    dek.fill(0);
    const now = new Date().toISOString();
    const env: CredentialEnvelope = {
      credentialRef,
      keyVersion,
      alg: 'A256GCM',
      iv: enc.iv,
      ciphertext: enc.ciphertext,
      authTag: enc.authTag,
      wrappedDek: wrapped.ciphertext,
      dekWrap: {
        ...dekWrapMeta,
        iv: wrapped.iv,
        authTag: wrapped.authTag,
      },
      createdAt: opts?.createdAt ?? now,
      updatedAt: now,
      ...(opts?.expiresAt !== undefined ? { expiresAt: opts.expiresAt } : {}),
      ...(opts?.label !== undefined ? { label: opts.label } : {}),
    };
    return CredentialEnvelopeSchema.parse(env);
  }

  putSecret(
    secret: unknown,
    opts?: { credentialRef?: string; label?: string; expiresAt?: string },
  ): { credentialRef: string; effectiveProtection: ProtectionMode } {
    const credentialRef = opts?.credentialRef ?? `cred_${crypto.randomUUID().replace(/-/g, '')}`;
    const filePath = this.envelopePath(credentialRef);
    let keyVersion = 1;
    let createdAt: string | undefined;
    if (fs.existsSync(filePath)) {
      try {
        const prev = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
        keyVersion = prev.keyVersion + 1;
        createdAt = prev.createdAt;
      } catch {
        // overwrite corrupt entry with fresh version
      }
    }
    const env = this.encryptEnvelope(credentialRef, secret, keyVersion, {
      label: opts?.label,
      expiresAt: opts?.expiresAt,
      createdAt,
    });
    atomicWriteFile(filePath, JSON.stringify(env, null, 2), 0o600);
    return { credentialRef, effectiveProtection: this.effectiveProtection };
  }

  getSecret<T = unknown>(credentialRef: string): T {
    const filePath = this.envelopePath(credentialRef);
    if (!fs.existsSync(filePath)) {
      throw new PigException('PIG_NOT_FOUND', 'Credential not found', { details: { credentialRef } });
    }
    let env: CredentialEnvelope;
    try {
      env = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw new PigException('PIG_INTERNAL', 'Credential envelope corrupt', { cause: err });
    }
    const kek = this.getKekForEnvelope(env);
    let dek: Buffer | undefined;
    try {
      dek = aesDecrypt(kek, env.dekWrap.iv!, env.wrappedDek, env.dekWrap.authTag!);
      const plain = aesDecrypt(dek, env.iv, env.ciphertext, env.authTag, AAD).toString('utf8');
      return JSON.parse(plain) as T;
    } catch (err) {
      throw new PigException('PIG_FORBIDDEN', 'Failed to decrypt credential (wrong key or tampered envelope)', { cause: err });
    } finally {
      if (dek) dek.fill(0);
    }
  }

  deleteSecret(credentialRef: string): boolean {
    const filePath = this.envelopePath(credentialRef);
    if (!fs.existsSync(filePath)) return false;
    fs.rmSync(filePath, { force: true });
    return true;
  }

  listRefs(): Array<{ credentialRef: string; label?: string; createdAt: string; updatedAt: string }> {
    if (!fs.existsSync(this.secretsDir)) return [];
    const files = fs.readdirSync(this.secretsDir).filter((f) => f.endsWith('.json')).sort();
    const out: Array<{ credentialRef: string; label?: string; createdAt: string; updatedAt: string }> = [];
    for (const f of files) {
      try {
        const env = JSON.parse(fs.readFileSync(path.join(this.secretsDir, f), 'utf8')) as Partial<CredentialEnvelope>;
        if (!env || typeof env.credentialRef !== 'string') continue;
        out.push({
          credentialRef: env.credentialRef,
          ...(env.label !== undefined ? { label: env.label } : {}),
          createdAt: env.createdAt ?? '',
          updatedAt: env.updatedAt ?? '',
        });
      } catch {
        // skip unreadable files without exposing content
      }
    }
    return out;
  }

  private ownerPrefix(owner: string): string {
    if (!owner || typeof owner !== 'string' || !owner.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Credential owner must be a non-empty string');
    }
    return `${owner.trim().replace(/[^A-Za-z0-9_-]/g, '_')}__`;
  }

  private refForOwner(owner: string, credentialRef?: string): string {
    const prefix = this.ownerPrefix(owner);
    if (credentialRef === undefined) {
      return `${prefix}cred_${crypto.randomUUID().replace(/-/g, '')}`;
    }
    if (credentialRef.startsWith(prefix)) {
      assertSafeRef(credentialRef);
      return credentialRef;
    }
    if (credentialRef.includes('__')) {
      throw new PigException('PIG_FORBIDDEN', `Credential ref ${credentialRef} belongs to another owner namespace`, { retryable: false });
    }
    return `${prefix}${credentialRef}`;
  }

  /** Owner 命名空间写入：凭据 ref 强制带 `<owner>__` 前缀，防止跨插件混用。 */
  putSecretForOwner(
    owner: string,
    secret: unknown,
    opts?: { credentialRef?: string; label?: string; expiresAt?: string },
  ): { credentialRef: string; owner: string; effectiveProtection: ProtectionMode } {
    const fullRef = this.refForOwner(owner, opts?.credentialRef);
    const res = this.putSecret(secret, { ...opts, credentialRef: fullRef });
    return { ...res, owner };
  }

  /** Owner 命名空间读取：只允许访问本 owner 前缀内的凭据。 */
  getSecretForOwner<T = unknown>(owner: string, credentialRef: string): T {
    return this.getSecret<T>(this.refForOwner(owner, credentialRef));
  }

  deleteSecretForOwner(owner: string, credentialRef: string): boolean {
    return this.deleteSecret(this.refForOwner(owner, credentialRef));
  }

  listRefsForOwner(owner: string): Array<{ credentialRef: string; label?: string; createdAt: string; updatedAt: string }> {
    const prefix = this.ownerPrefix(owner);
    return this.listRefs().filter((r) => r.credentialRef.startsWith(prefix));
  }

  /**
   * Host 网关凭据白名单代理读取：必须显式给出 allowedRefs 命中或匹配的 owner 命名空间，拒绝裸 ref 任意读取。
   */
  getSecretWithWhitelist<T = unknown>(
    credentialRef: string,
    opts?: { allowedRefs?: string[]; owner?: string },
  ): T {
    assertSafeRef(credentialRef);
    let allowed = false;
    if (opts?.allowedRefs) {
      allowed = opts.allowedRefs.some((a) => a === credentialRef || (a.endsWith('*') && credentialRef.startsWith(a.slice(0, -1))));
    }
    if (!allowed && opts?.owner) {
      allowed = credentialRef.startsWith(this.ownerPrefix(opts.owner));
    }
    if (!allowed) {
      throw new PigException('PIG_FORBIDDEN', `Credential ref not in allowed whitelist for proxy access`, {
        retryable: false,
        details: { credentialRef },
      });
    }
    return this.getSecret<T>(credentialRef);
  }

  /**
   * Host 代注入代理：在 Host 侧回调内使用秘密（如设置外部请求 Header），错误信息自动用秘密值脱敏，
   * 若回调返回字符串或包含秘密回显的字符串字段也做脱敏。
   */
  async withCredentialProxy<R>(
    credentialRef: string,
    opts: { allowedRefs?: string[]; owner?: string },
    fn: (secret: unknown) => R | Promise<R>,
  ): Promise<R> {
    const secret = this.getSecretWithWhitelist(credentialRef, opts);
    const secretStrs = collectSecretStrings(secret);
    try {
      const out = await fn(secret);
      if (typeof out === 'string') return redactSecrets(out, secretStrs) as R;
      if (out && typeof out === 'object' && !Buffer.isBuffer(out)) {
        try {
          const json = JSON.stringify(out);
          const redacted = redactSecrets(json, secretStrs);
          return JSON.parse(redacted) as R;
        } catch {
          return out;
        }
      }
      return out;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new PigException('PIG_UPSTREAM_ERROR', redactSecrets(msg, secretStrs), { retryable: false, cause: err });
    }
  }

  rotateSecret(credentialRef: string, newSecret: unknown): void {
    const filePath = this.envelopePath(credentialRef);
    if (!fs.existsSync(filePath)) {
      throw new PigException('PIG_NOT_FOUND', 'Credential not found', { details: { credentialRef } });
    }
    const prev = CredentialEnvelopeSchema.parse(JSON.parse(fs.readFileSync(filePath, 'utf8')));
    const env = this.encryptEnvelope(credentialRef, newSecret, prev.keyVersion + 1, {
      label: prev.label,
      expiresAt: prev.expiresAt,
      createdAt: prev.createdAt,
    });
    atomicWriteFile(filePath, JSON.stringify(env, null, 2), 0o600);
  }

  redactSecrets(text: string, secrets: string[]): string {
    return redactSecrets(text, secrets);
  }

  signWithCredential(credentialRef: string, digestHex: string): Buffer {
    const secret = this.getSecret<unknown>(credentialRef);
    let pem: string | undefined;
    if (secret && typeof secret === 'object') {
      const s = secret as Record<string, unknown>;
      if (typeof s.privateKeyPem === 'string') pem = s.privateKeyPem;
      else if (typeof s.privateKey === 'string') pem = s.privateKey;
      else if (s.extra && typeof s.extra === 'object' && typeof (s.extra as Record<string, unknown>).privateKeyPem === 'string') {
        pem = (s.extra as Record<string, unknown>).privateKeyPem as string;
      }
    }
    if (!pem) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'Credential does not contain privateKeyPem');
    }
    const keyObj = crypto.createPrivateKey(pem);
    const data = Buffer.from(digestHex, 'hex');
    if (keyObj.asymmetricKeyType === 'ed25519' || keyObj.asymmetricKeyType === 'ed448') {
      return crypto.sign(null, data, keyObj);
    }
    return crypto.sign('sha256', data, keyObj);
  }
}
