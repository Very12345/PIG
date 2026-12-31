import { PigException } from '@pig/contract';

/**
 * Opt-in OS/V8 resource limits for SubprocessUnitHost.
 * - maxHeapMb: V8 old-space cap (--max-old-space-size), all platforms.
 * - maxCpuSeconds / maxFileSizeBytes / maxOpenFiles: POSIX hard rlimits via Linux util-linux `prlimit`
 *   (never silently ignored on unsupported platforms; V8 virtual address space RLIMIT_AS is intentionally
 *   NOT used for Node children because V8 reserves multi-GB/TB virtual cages).
 */
export interface UnitResourceLimits {
  maxHeapMb?: number;
  maxCpuSeconds?: number;
  maxFileSizeBytes?: number;
  maxOpenFiles?: number;
}

const ALLOWED_KEYS = new Set(['maxHeapMb', 'maxCpuSeconds', 'maxFileSizeBytes', 'maxOpenFiles']);

export function validateUnitResourceLimits(input: unknown): UnitResourceLimits | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'resourceLimits must be an object', { retryable: false });
  }
  const keys = Object.keys(input);
  for (const k of keys) {
    if (!ALLOWED_KEYS.has(k)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Unknown resourceLimits key '${k}' (allowed: maxHeapMb, maxCpuSeconds, maxFileSizeBytes, maxOpenFiles)`, { retryable: false });
    }
  }
  if (keys.length === 0) return undefined;

  const r = input as Record<string, unknown>;
  const out: UnitResourceLimits = {};
  const check = (key: keyof UnitResourceLimits, min: number, max: number) => {
    const v = r[key];
    if (v === undefined) return;
    if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
      throw new PigException('PIG_INVALID_ARGUMENT', `resourceLimits.${key} must be an integer in [${min}, ${max}]`, { retryable: false });
    }
    (out as Record<string, number>)[key] = v;
  };
  check('maxHeapMb', 32, 32768);
  check('maxCpuSeconds', 1, 86400);
  check('maxFileSizeBytes', 1024, 1_099_511_627_776);
  check('maxOpenFiles', 64, 1_048_576);
  return out;
}

export interface UnitProcessLaunchPlan {
  usePrlimit: boolean;
  execPathOverride?: string;
  forkExecArgv: string[];
  applied: {
    heapMb: number;
    posixRlimits: Record<string, number>;
    mechanism: 'v8_heap_only' | 'prlimit_exec_wrapper';
  };
}

export function planUnitProcessResourceLaunch(opts: {
  limits?: UnitResourceLimits;
  defaultHeapMb?: number;
  platform?: string;
  prlimitPath?: string;
  prlimitExists?: boolean;
  nodeExecPath?: string;
}): UnitProcessLaunchPlan {
  const limits = opts.limits ?? {};
  const heapMb = limits.maxHeapMb ?? opts.defaultHeapMb ?? 1024;
  const nodeExecPath = opts.nodeExecPath ?? process.execPath;
  const platform = opts.platform ?? process.platform;
  const prlimitPath = opts.prlimitPath ?? '/usr/bin/prlimit';
  const nodeHeapArgv = [`--max-old-space-size=${heapMb}`];

  const posixFlags: string[] = [];
  const posixRlimits: Record<string, number> = {};
  if (limits.maxCpuSeconds !== undefined) {
    posixFlags.push(`--cpu=${limits.maxCpuSeconds}`);
    posixRlimits.cpu = limits.maxCpuSeconds;
  }
  if (limits.maxFileSizeBytes !== undefined) {
    posixFlags.push(`--fsize=${limits.maxFileSizeBytes}`);
    posixRlimits.fsize = limits.maxFileSizeBytes;
  }
  if (limits.maxOpenFiles !== undefined) {
    posixFlags.push(`--nofile=${limits.maxOpenFiles}`);
    posixRlimits.nofile = limits.maxOpenFiles;
  }

  if (posixFlags.length === 0) {
    return {
      usePrlimit: false,
      forkExecArgv: nodeHeapArgv,
      applied: { heapMb, posixRlimits, mechanism: 'v8_heap_only' },
    };
  }

  if (platform !== 'linux') {
    throw new PigException(
      'PIG_PLATFORM_UNSUPPORTED',
      `Unit POSIX resource limits (${Object.keys(posixRlimits).join(', ')}) require Linux prlimit; refusing to spawn without enforcement on platform '${platform}'`,
      { retryable: false, details: { reason: 'posix_rlimit_requires_linux_prlimit', platform, requested: posixRlimits } },
    );
  }
  if (opts.prlimitExists === false) {
    throw new PigException(
      'PIG_PLATFORM_UNSUPPORTED',
      `Linux prlimit binary not found at ${prlimitPath}; refusing to spawn without requested POSIX resource limits`,
      { retryable: false, details: { reason: 'prlimit_binary_missing', prlimitPath, requested: posixRlimits } },
    );
  }

  return {
    usePrlimit: true,
    execPathOverride: prlimitPath,
    forkExecArgv: [...posixFlags, '--', nodeExecPath, ...nodeHeapArgv],
    applied: { heapMb, posixRlimits, mechanism: 'prlimit_exec_wrapper' },
  };
}

export type ProcessResourceLimits = UnitResourceLimits;

/** Resolve plugin resource limits: explicit option > manifest.resourceLimits > manifest.sandbox.resourceLimits. */
export function resolvePluginResourceLimits(
  manifest?: Record<string, unknown> | null,
  explicit?: unknown,
): UnitResourceLimits | undefined {
  if (explicit !== undefined && explicit !== null) return validateUnitResourceLimits(explicit);
  const m = manifest ?? {};
  if (m.resourceLimits !== undefined && m.resourceLimits !== null) return validateUnitResourceLimits(m.resourceLimits);
  const sb = m.sandbox && typeof m.sandbox === "object" && !Array.isArray(m.sandbox) ? (m.sandbox as Record<string, unknown>) : undefined;
  if (sb && sb.resourceLimits !== undefined && sb.resourceLimits !== null) return validateUnitResourceLimits(sb.resourceLimits);
  return undefined;
}
