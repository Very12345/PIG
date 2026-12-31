import { PigException } from '@pig/contract';

/** Generic POSIX command rlimits applied via Linux `prlimit` (safe for arbitrary Node/Python/native subprocess commands). */
export interface PosixRlimitLimits {
  maxCpuSeconds?: number;
  maxFileSizeBytes?: number;
  maxOpenFiles?: number;
}

const ALLOWED_KEYS = new Set(['maxCpuSeconds', 'maxFileSizeBytes', 'maxOpenFiles']);

export function validatePosixRlimits(input: unknown): PosixRlimitLimits | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'resourceLimits (POSIX rlimits) must be an object', { retryable: false });
  }
  for (const k of Object.keys(input)) {
    if (!ALLOWED_KEYS.has(k)) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        `Unsupported generic command resourceLimits key '${k}' (allowed: maxCpuSeconds, maxFileSizeBytes, maxOpenFiles; V8 heap flags are not applicable to arbitrary commands)`,
        { retryable: false },
      );
    }
  }
  const r = input as Record<string, unknown>;
  const out: PosixRlimitLimits = {};
  const check = (key: keyof PosixRlimitLimits, min: number, max: number) => {
    const v = r[key];
    if (v === undefined) return;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      throw new PigException('PIG_INVALID_ARGUMENT', `resourceLimits.${key} must be an integer in [${min}, ${max}]`, { retryable: false });
    }
    out[key] = v;
  };
  check('maxCpuSeconds', 1, 86400);
  check('maxFileSizeBytes', 1024, 1_099_511_627_776);
  check('maxOpenFiles', 64, 1_048_576);
  return Object.keys(out).length > 0 ? out : undefined;
}

export function resolveManifestPosixRlimits(
  manifest?: Record<string, unknown> | null,
  explicit?: unknown,
): PosixRlimitLimits | undefined {
  if (explicit !== undefined && explicit !== null) return validatePosixRlimits(explicit);
  const m = manifest ?? {};
  if (m.resourceLimits !== undefined && m.resourceLimits !== null) return validatePosixRlimits(m.resourceLimits);
  const sb = m.sandbox && typeof m.sandbox === 'object' && !Array.isArray(m.sandbox) ? (m.sandbox as Record<string, unknown>) : undefined;
  if (sb && sb.resourceLimits !== undefined && sb.resourceLimits !== null) return validatePosixRlimits(sb.resourceLimits);
  return undefined;
}

export interface PosixCommandLaunchPlan {
  command: string;
  args: string[];
  applied: {
    mechanism: 'prlimit_spawn_wrapper' | 'direct_spawn';
    posixRlimits: Record<string, number>;
  };
}

export function planPosixRlimitCommand(opts: {
  command: string;
  args: string[];
  limits?: PosixRlimitLimits;
  platform?: string;
  prlimitPath?: string;
  prlimitExists?: boolean;
}): PosixCommandLaunchPlan {
  if (!opts || typeof opts.command !== 'string' || !opts.command) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'command must be a non-empty string', { retryable: false });
  }
  const limits = opts.limits ?? {};
  const posixRlimits: Record<string, number> = {};
  const flags: string[] = [];
  if (limits.maxCpuSeconds !== undefined) {
    posixRlimits.cpu = limits.maxCpuSeconds;
    flags.push(`--cpu=${limits.maxCpuSeconds}`);
  }
  if (limits.maxFileSizeBytes !== undefined) {
    posixRlimits.fsize = limits.maxFileSizeBytes;
    flags.push(`--fsize=${limits.maxFileSizeBytes}`);
  }
  if (limits.maxOpenFiles !== undefined) {
    posixRlimits.nofile = limits.maxOpenFiles;
    flags.push(`--nofile=${limits.maxOpenFiles}`);
  }
  const platform = opts.platform ?? process.platform;
  if (flags.length === 0) {
    return {
      command: opts.command,
      args: [...(opts.args ?? [])],
      applied: { mechanism: 'direct_spawn', posixRlimits },
    };
  }

  const prlimitPath = opts.prlimitPath ?? '/usr/bin/prlimit';
  if (platform !== 'linux') {
    throw new PigException(
      'PIG_PLATFORM_UNSUPPORTED',
      `Generic subprocess POSIX rlimits (${Object.keys(posixRlimits).join(', ')}) require Linux prlimit; refusing to spawn on platform '${platform}'`,
      { retryable: false, details: { reason: 'posix_rlimit_requires_linux_prlimit', platform, requested: posixRlimits } },
    );
  }
  if (opts.prlimitExists === false) {
    throw new PigException(
      'PIG_PLATFORM_UNSUPPORTED',
      `Linux prlimit binary not found at ${prlimitPath}; refusing to spawn without requested POSIX rlimits`,
      { retryable: false, details: { reason: 'prlimit_binary_missing', prlimitPath, requested: posixRlimits } },
    );
  }

  return {
    command: prlimitPath,
    args: [...flags, '--', opts.command, ...(opts.args ?? [])],
    applied: { mechanism: 'prlimit_spawn_wrapper', posixRlimits },
  };
}
