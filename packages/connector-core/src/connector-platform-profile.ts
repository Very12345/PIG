import fs from 'node:fs';
import { z } from 'zod';
import { PigException } from '@pig/contract';

/** Platform profile for pre-spawn gating of arbitrary Tier-P Connector subprocesses (self-contained in connector-core). */
export const ConnectorPlatformProfileSchema = z.object({
  platform: z.string().min(1),
  arch: z.string().min(1),
  libc: z.string().min(1),
  backgroundExecution: z.boolean(),
  vaultProtection: z.string().min(1),
  termuxSignatureMatch: z.string().nullable(),
  testedAccelerators: z.array(z.string()),
});

export type ConnectorPlatformProfile = z.infer<typeof ConnectorPlatformProfileSchema>;

export interface ConnectorPlatformRequirements {
  libc?: string[];
  vaultProtection?: string[];
  backgroundExecution?: boolean;
  requiredAccelerators?: string[];
}

export function validateConnectorPlatformRequirements(input: unknown): ConnectorPlatformRequirements | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'platformRequirements must be an object', { retryable: false });
  }
  const r = input as Record<string, unknown>;
  const out: ConnectorPlatformRequirements = {};
  for (const key of ['libc', 'vaultProtection', 'requiredAccelerators'] as const) {
    const v = r[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.length === 0 || v.some((x) => typeof x !== 'string' || !x.trim())) {
      throw new PigException('PIG_INVALID_ARGUMENT', `platformRequirements.${key} must be a non-empty string array`, { retryable: false });
    }
    out[key] = v.map((s) => String(s).trim());
  }
  if (r.backgroundExecution !== undefined) {
    if (typeof r.backgroundExecution !== 'boolean') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'platformRequirements.backgroundExecution must be boolean', { retryable: false });
    }
    out.backgroundExecution = r.backgroundExecution;
  }
  return out;
}

function detectConnectorLibc(): string {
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

/** Filesystem-only profile (never spawns subprocesses); vaultProtection defaults to honest 'unknown', testedAccelerators []. */
export function buildConnectorLocalPlatformProfile(overrides?: Partial<ConnectorPlatformProfile>): ConnectorPlatformProfile {
  const isTermux = Boolean(process.env.TERMUX_VERSION || (process.env.PREFIX || '').includes('com.termux'));
  return ConnectorPlatformProfileSchema.parse({
    platform: process.platform,
    arch: process.arch,
    libc: detectConnectorLibc(),
    backgroundExecution: !isTermux,
    vaultProtection: 'unknown',
    termuxSignatureMatch: isTermux ? 'unverified_requires_apk_cert_check' : null,
    testedAccelerators: [],
    ...(overrides ?? {}),
  });
}

export function evaluateConnectorPlatformMatch(
  profile: ConnectorPlatformProfile,
  requirements?: ConnectorPlatformRequirements | null,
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
    reasons.push('background_execution_unsupported: unit/connector requires backgroundExecution=true');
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

export function resolveConnectorPlatformRequirements(
  manifest?: Record<string, unknown> | null,
  explicit?: unknown,
): ConnectorPlatformRequirements | undefined {
  if (explicit !== undefined && explicit !== null) return validateConnectorPlatformRequirements(explicit);
  const m = manifest ?? {};
  if (m.platformRequirements !== undefined && m.platformRequirements !== null) return validateConnectorPlatformRequirements(m.platformRequirements);
  const sb = m.sandbox && typeof m.sandbox === 'object' && !Array.isArray(m.sandbox) ? (m.sandbox as Record<string, unknown>) : undefined;
  if (sb && sb.platformRequirements !== undefined && sb.platformRequirements !== null) return validateConnectorPlatformRequirements(sb.platformRequirements);
  return undefined;
}
