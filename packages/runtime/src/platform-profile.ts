import fs from 'node:fs';
import { z } from 'zod';
import { PigException } from '@pig/contract';

/**
 * PlatformProfile — PLAN §12.3 运行环境画像契约（Unit 启动前强校验输入）。
 * testedAccelerators 只列实测通过的加速器（默认空数组，绝不未测先声明 NPU/GPU 可用）。
 */
export const PlatformProfileSchema = z.object({
  platform: z.string().min(1),
  arch: z.string().min(1),
  libc: z.string().min(1),
  backgroundExecution: z.boolean(),
  vaultProtection: z.string().min(1),
  termuxSignatureMatch: z.string().nullable(),
  testedAccelerators: z.array(z.string()),
});

export type PlatformProfile = z.infer<typeof PlatformProfileSchema>;

export interface UnitPlatformRequirements {
  /** Allowed libc values (exact match to profile.libc, e.g. 'glibc', 'musl', 'win32-ucrt/msvc'). */
  libc?: string[];
  /** Allowed effective vault protection modes (e.g. 'dpapi', 'keychain', 'secret-tool'); 'unknown' never satisfies a requirement. */
  vaultProtection?: string[];
  /** When true, require profile.backgroundExecution === true; false explicitly requires non-background restricted? Only true is checked as gate. */
  backgroundExecution?: boolean;
  /** Accelerators that MUST have been measured/tested (must appear in profile.testedAccelerators). */
  requiredAccelerators?: string[];
}

export function validateUnitPlatformRequirements(input: unknown): UnitPlatformRequirements | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'platformRequirements must be an object', { retryable: false });
  }
  const r = input as Record<string, unknown>;
  const out: UnitPlatformRequirements = {};
  for (const key of ['libc', 'vaultProtection', 'requiredAccelerators'] as const) {
    const v = r[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new PigException('PIG_INVALID_ARGUMENT', `platformRequirements.${key} must be a non-empty string array`, { retryable: false });
    }
    out[key] = v.map((s) => (s as string).trim());
  }
  if (r.backgroundExecution !== undefined) {
    if (typeof r.backgroundExecution !== 'boolean') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'platformRequirements.backgroundExecution must be boolean', { retryable: false });
    }
    out.backgroundExecution = r.backgroundExecution;
  }
  return out;
}

function detectLibcFast(): string {
  if (process.platform === 'win32') return 'win32-ucrt/msvc';
  if (process.platform === 'darwin') return 'darwin-libsystem';
  if (process.platform === 'android' || process.env.TERMUX_VERSION || (process.env.PREFIX || '').includes('com.termux')) return 'bionic';
  if (process.platform === 'linux') {
    try {
      const muslPaths = ['/lib/ld-musl-x86_64.so.1', '/lib/ld-musl-aarch64.so.1', '/lib/ld-musl-armhf.so.1'];
      if (muslPaths.some((p) => fs.existsSync(p))) return 'musl';
      const glibcPaths = ['/lib/x86_64-linux-gnu/libc.so.6', '/lib/aarch64-linux-gnu/libc.so.6', '/lib64/libc.so.6', '/usr/lib/libc.so.6'];
      if (glibcPaths.some((p) => fs.existsSync(p))) return 'glibc';
    } catch { /* fall through */ }
    return 'linux-libc-unknown';
  }
  return process.platform;
}

/**
 * Synchronous local profile builder — never spawns subprocesses and never calls process.report.getReport()
 * (which can block on Windows handles). vaultProtection defaults to honest 'unknown' unless caller supplies
 * actual Vault effectiveProtection; testedAccelerators defaults to [] (none claimed without measurement).
 */
export function buildLocalPlatformProfile(overrides?: Partial<PlatformProfile>): PlatformProfile {
  const isTermux = Boolean(process.env.TERMUX_VERSION || (process.env.PREFIX || '').includes('com.termux'));
  const base: PlatformProfile = {
    platform: process.platform,
    arch: process.arch,
    libc: detectLibcFast(),
    backgroundExecution: !isTermux,
    vaultProtection: 'unknown',
    termuxSignatureMatch: isTermux ? 'unverified_requires_apk_cert_check' : null,
    testedAccelerators: [],
  };
  const merged = { ...base, ...(overrides || {}) };
  return PlatformProfileSchema.parse(merged);
}

export function evaluatePlatformProfileMatch(
  profile: PlatformProfile,
  requirements?: UnitPlatformRequirements | null,
): { ok: boolean; reasons: string[] } {
  if (!requirements) return { ok: true, reasons: [] };
  const reasons: string[] = [];

  if (requirements.libc && requirements.libc.length > 0 && !requirements.libc.includes(profile.libc)) {
    reasons.push(`libc_mismatch: profile='${profile.libc}' not in [${requirements.libc.join(', ')}]`);
  }
  if (requirements.vaultProtection && requirements.vaultProtection.length > 0) {
    if (profile.vaultProtection === 'unknown' || !requirements.vaultProtection.includes(profile.vaultProtection)) {
      reasons.push(`vault_protection_mismatch: profile='${profile.vaultProtection}' not in [${requirements.vaultProtection.join(', ')}]`);
    }
  }
  if (requirements.backgroundExecution === true && profile.backgroundExecution !== true) {
    reasons.push('background_execution_unsupported: unit requires backgroundExecution=true');
  }
  if (requirements.requiredAccelerators && requirements.requiredAccelerators.length > 0) {
    const tested = new Set(profile.testedAccelerators || []);
    const missing = requirements.requiredAccelerators.filter((acc) => !tested.has(acc));
    if (missing.length > 0) {
      reasons.push(`accelerator_untested_or_unsupported: [${missing.join(', ')}] not in testedAccelerators`);
    }
  }

  return { ok: reasons.length === 0, reasons };
}

/** Resolve plugin platform requirements: explicit option > manifest.platformRequirements > manifest.sandbox.platformRequirements. */
export function resolvePluginPlatformRequirements(
  manifest?: Record<string, unknown> | null,
  explicit?: unknown,
): UnitPlatformRequirements | undefined {
  if (explicit !== undefined && explicit !== null) return validateUnitPlatformRequirements(explicit);
  const m = manifest ?? {};
  if (m.platformRequirements !== undefined && m.platformRequirements !== null) return validateUnitPlatformRequirements(m.platformRequirements);
  const sb = m.sandbox && typeof m.sandbox === "object" && !Array.isArray(m.sandbox) ? (m.sandbox as Record<string, unknown>) : undefined;
  if (sb && sb.platformRequirements !== undefined && sb.platformRequirements !== null) return validateUnitPlatformRequirements(sb.platformRequirements);
  return undefined;
}
