import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { z } from 'zod';
import { PigException, toPigException } from '@pig/contract';
import type { ComputeUnitSpec } from '@pig/contract';

export const CodeExecInputSchema = z
  .object({
    language: z.enum(['node', 'python']),
    code: z.string().optional(),
    scriptPath: z.string().optional(),
    args: z.array(z.string()).optional(),
    timeoutMs: z.number().int().positive().max(120_000).default(15_000),
    maxOutputBytes: z.number().int().positive().default(65_536),
    env: z.record(z.string(), z.string()).optional(),
    allowedEnvKeys: z.array(z.string()).optional(),
    /** Default true: only whitelist OS env + allowedEnvKeys + explicit env. */
    cleanEnv: z.boolean().optional(),
    /** Explicit dangerous opt-in required before cleanEnv:false can inherit full host env. */
    allowUnsafeFullEnv: z.boolean().optional(),
    /** When false, timeouts/cancellations flag uncertainOutcome for caller-side at-most-once handling. */
    idempotent: z.boolean().optional(),
    keepSandbox: z.boolean().optional(),
    /** Runtime sandbox network egress policy. Defaults to 'unrestricted' for backward compatibility. */
    networkPolicy: z.enum(['deny', 'allowlist', 'unrestricted']).optional(),
    networkAllowlist: z.array(z.string()).optional(),
    memoryLimitMb: z.number().int().positive().max(8192).optional(),
    /** Python POSIX rlimits applied via stdlib resource.setrlimit before user code runs; fail-closed off POSIX. */
    resourceLimits: z
      .object({
        maxMemoryBytes: z.number().int().min(64 * 1024 * 1024).max(1_099_511_627_776).optional(),
        maxCpuSeconds: z.number().int().min(1).max(3600).optional(),
        maxFileSizeBytes: z.number().int().min(1024).max(1_099_511_627_776).optional(),
        maxOpenFiles: z.number().int().min(32).max(1_048_576).optional(),
      })
      .strict()
      .refine((o) => Object.keys(o).length > 0, { message: "resourceLimits must specify at least one limit" })
      .optional(),
  })
  .refine((v) => (v.code !== undefined) !== (v.scriptPath !== undefined), {
    message: 'exactly one of code or scriptPath must be provided',
  });

export type CodeExecInput = z.infer<typeof CodeExecInputSchema>;

export interface UnitRunContext {
  signal?: AbortSignal;
  modelDir?: string;
  opId?: string;
  idempotent?: boolean;
  [key: string]: unknown;
}

export interface CodeExecOutput {
  ok: boolean;
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
  /** 'cleaned' when sandbox temp dir was removed; actual path only if keepSandbox=true. */
  sandboxDir: string;
  language: 'node' | 'python';
  networkPolicy?: 'deny' | 'allowlist' | 'unrestricted';
  memoryLimitMb?: number;
  errorCode?: string;
  /** True when a non-idempotent run was interrupted by timeout/cancel and external side effects are uncertain. */
  uncertainOutcome?: boolean;
}

function writeNodeNetworkGuard(sandboxDir: string, policy: 'deny' | 'allowlist', allowlist: string[]): string {
  const filePath = path.join(sandboxDir, 'network-guard.cjs');
  const lines = [
    '"use strict";',
    'const cfg = ' + JSON.stringify({ policy, allowlist }) + ';',
    'const net = require("node:net");',
    'const tls = require("node:tls");',
    'const dgram = require("node:dgram");',
    'const cp = require("node:child_process");',
    'function blockErr(msg, code) { const e = new Error(msg); e.code = code || "PIG_NETWORK_FORBIDDEN"; return e; }',
    'function hostAllowed(host) {',
    '  host = String(host || "").toLowerCase().replace(/^\\[|\\]$/g, "");',
    '  if (!host) return false;',
    '  if (cfg.policy === "deny") return false;',
    '  if (host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "::ffff:127.0.0.1") return true;',
    '  return cfg.allowlist.some(a => { a = String(a).toLowerCase(); return host === a || (a.startsWith(".") && host.endsWith(a)); });',
    '}',
    'function extractHost(args) {',
    '  const a0 = args[0];',
    '  if (Array.isArray(a0)) return extractHost(a0);',
    '  if (a0 && typeof a0 === "object") return a0.host || a0.hostname || (a0.path ? "unix-socket" : "127.0.0.1");',
    '  if (typeof a0 === "string" && a0.includes("/") && !a0.startsWith("http")) return "unix-socket";',
    '  if (typeof a0 === "number") return typeof args[1] === "string" ? args[1] : "127.0.0.1";',
    '  return typeof a0 === "string" ? a0 : "127.0.0.1";',
    '}',
    'function guardedConnect(orig) { return function(...args) { const h = extractHost(args); if (!hostAllowed(h)) { const self = this; process.nextTick(() => { self.emit("error", blockErr("PIG_NETWORK_FORBIDDEN: connection to " + h + " blocked by sandbox policy")); }); return this; } return orig.apply(this, args); }; }',
    'net.Socket.prototype.connect = guardedConnect(net.Socket.prototype.connect);',
    'if (tls.TLSSocket && tls.TLSSocket.prototype.connect) tls.TLSSocket.prototype.connect = guardedConnect(tls.TLSSocket.prototype.connect);',
    'dgram.Socket.prototype.send = function(...args) { const cb = args.find(a => typeof a === "function"); const err = blockErr("PIG_NETWORK_FORBIDDEN: UDP send blocked by sandbox policy"); if (cb) { process.nextTick(() => cb(err)); return; } throw err; };',
    'if (typeof globalThis.fetch === "function") { const origFetch = globalThis.fetch.bind(globalThis); globalThis.fetch = function(input, init) { let h = ""; try { const u = new URL(typeof input === "string" || input instanceof URL ? String(input) : input.url); h = u.hostname; } catch { return Promise.reject(blockErr("PIG_NETWORK_FORBIDDEN: invalid fetch URL")); } if (!hostAllowed(h)) return Promise.reject(blockErr("PIG_NETWORK_FORBIDDEN: fetch to " + h + " blocked by sandbox policy")); return origFetch(input, init); }; }',
    // Guard file is only loaded under restricted policies (deny/allowlist): block child_process in both so curl cannot bypass allowlist.
    'for (const k of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) { if (typeof cp[k] === "function") cp[k] = function() { throw blockErr("PIG_SANDBOX_SPAWN_FORBIDDEN: child_process disabled in restricted network sandbox", "PIG_SANDBOX_SPAWN_FORBIDDEN"); }; }',
  ];
  fs.writeFileSync(filePath, lines.join('\n'), 'utf8');
  return filePath;
}

/**
 * Python guard + launcher. The sandboxed program is started as `python pig-sandbox-runner.py <script> [args]`
 * instead of having the guard prepended to its source, so that:
 *  - `scriptPath` runs are guarded too (they used to run with no guard while still reporting the policy);
 *  - user code keeps its own line numbers, encoding declaration and `from __future__` imports;
 *  - a guard that fails to install aborts the run (fail closed) rather than silently running unguarded.
 * Interpreter-layer only: code that reaches `_socket` / `ctypes` directly is out of scope (no kernel isolation).
 */
function pythonSandboxRunnerSource(policy: 'deny' | 'allowlist', allowlist: string[]): string {
  return [
    '# PIG sandbox runtime network guard + launcher (interpreter layer)',
    'import socket as _pig_socket',
    '_PIG_POLICY = ' + JSON.stringify(policy),
    '_PIG_ALLOW = [str(a).lower() for a in ' + JSON.stringify(allowlist) + ']',
    '_PIG_LOOPBACK = ("127.0.0.1", "localhost", "::1", "::ffff:127.0.0.1")',
    '# IPs that an allowlisted *name* resolved to: sockets only ever see the resolved IP, never the name.',
    '_pig_resolved = set()',
    'def _pig_norm(host):',
    '    if isinstance(host, (bytes, bytearray)): host = bytes(host).decode("ascii", "ignore")',
    '    return str(host or "").lower().split("%", 1)[0]',
    'def _pig_name_allowed(host):',
    '    if _PIG_POLICY == "deny": return False',
    '    h = _pig_norm(host)',
    '    if not h: return False',
    '    if h in _PIG_LOOPBACK: return True',
    '    return any(h == a or (a.startswith(".") and h.endswith(a)) for a in _PIG_ALLOW)',
    'def _pig_addr_allowed(host):',
    '    return _pig_name_allowed(host) or (_PIG_POLICY != "deny" and _pig_norm(host) in _pig_resolved)',
    'def _pig_check(address):',
    '    host = address[0] if isinstance(address, tuple) else address',
    '    if not _pig_addr_allowed(host): raise PermissionError("PIG_NETWORK_FORBIDDEN: connection to " + _pig_norm(host) + " blocked")',
    'def _pig_wrap_resolver(name):',
    '    orig = getattr(_pig_socket, name, None)',
    '    if orig is None: return',
    '    def resolver(host, *a, **k):',
    '        res = orig(host, *a, **k)',
    '        if host is not None and _pig_name_allowed(host):',
    '            if name == "getaddrinfo": ips = [r[4][0] for r in res]',
    '            elif name == "gethostbyname": ips = [res]',
    '            else: ips = list(res[2])',
    '            for ip in ips: _pig_resolved.add(_pig_norm(ip))',
    '        return res',
    '    setattr(_pig_socket, name, resolver)',
    'for _pig_n in ("getaddrinfo", "gethostbyname", "gethostbyname_ex"): _pig_wrap_resolver(_pig_n)',
    'def _pig_wrap_socket_method(name, address_index):',
    '    orig = getattr(_pig_socket.socket, name)',
    '    def guarded(self, *a, **k):',
    '        # sendto(data, address) / sendto(data, flags, address): the address is always the last positional.',
    '        _pig_check(a[address_index] if a else k.get("address"))',
    '        return orig(self, *a, **k)',
    '    setattr(_pig_socket.socket, name, guarded)',
    '_pig_wrap_socket_method("connect", 0)',
    '_pig_wrap_socket_method("connect_ex", 0)',
    '_pig_wrap_socket_method("sendto", -1)',
    'import subprocess as _pig_subprocess, os as _pig_os',
    'def _pig_block_spawn(*a, **k): raise PermissionError("PIG_SANDBOX_SPAWN_FORBIDDEN: child_process disabled in restricted network sandbox")',
    '_pig_subprocess.Popen = _pig_block_spawn',
    'for _pig_n in ("system", "popen", "startfile", "posix_spawn", "posix_spawnp",',
    '               "execl", "execle", "execlp", "execlpe", "execv", "execve", "execvp", "execvpe",',
    '               "spawnl", "spawnle", "spawnlp", "spawnlpe", "spawnv", "spawnve", "spawnvp", "spawnvpe"):',
    '    if hasattr(_pig_os, _pig_n): setattr(_pig_os, _pig_n, _pig_block_spawn)',
    'def _pig_main():',
    '    import os, sys, tokenize, types',
    '    if hasattr(sys.stdout, "reconfigure"): sys.stdout.reconfigure(line_buffering=True)',
    '    if hasattr(sys.stderr, "reconfigure"): sys.stderr.reconfigure(line_buffering=True)',
    '    _pig_rlimits_raw = os.environ.pop("PIG_PY_SANDBOX_RLIMITS", "")',
    '    if _pig_rlimits_raw:',
    '        import json as _pig_json',
    '        try:',
    '            import resource as _pig_resource',
    '        except ImportError:',
    '            sys.stderr.write("PIG_RESOURCE_LIMIT_UNSUPPORTED: python resource module unavailable")',
    '            raise SystemExit(86)',
    '        _pig_spec = _pig_json.loads(_pig_rlimits_raw)',
    '        def _pig_set_rlimit(key, res_name):',
    '            val = _pig_spec.get(key)',
    '            if val is None: return',
    '            res = getattr(_pig_resource, res_name, None)',
    '            if res is None:',
    '                sys.stderr.write("PIG_RESOURCE_LIMIT_UNSUPPORTED: " + res_name + " unsupported")',
    '                raise SystemExit(86)',
    '            _pig_resource.setrlimit(res, (int(val), int(val)))',
    '        _pig_set_rlimit("maxOpenFiles", "RLIMIT_NOFILE")',
    '        _pig_set_rlimit("maxCpuSeconds", "RLIMIT_CPU")',
    '        _pig_set_rlimit("maxFileSizeBytes", "RLIMIT_FSIZE")',
    '        _pig_set_rlimit("maxMemoryBytes", "RLIMIT_AS")',
    '    if len(sys.argv) < 2: raise SystemExit("pig-sandbox-runner: missing script path")',
    '    target = sys.argv[1]',
    '    sys.argv = sys.argv[1:]',
    '    sys.path[0] = os.path.dirname(os.path.abspath(target))',
    '    main = types.ModuleType("__main__")',
    '    main.__file__ = target',
    '    sys.modules["__main__"] = main',
    '    try:',
    '        with tokenize.open(target) as fh: source = fh.read()',
    '        exec(compile(source, target, "exec", dont_inherit=True), main.__dict__)',
    '    except SystemExit: raise',
    '    except BaseException as exc:',
    '        tb = exc.__traceback__',
    '        tb = tb.tb_next if tb is not None else None  # hide the launcher frame',
    '        sys.excepthook(type(exc), exc.with_traceback(tb), tb)',
    '        raise SystemExit(1)',
    '_pig_main()',
    '',
  ].join('\n');
}

function writePythonSandboxRunner(sandboxDir: string, policy: 'deny' | 'allowlist', allowlist: string[]): string {
  const filePath = path.join(sandboxDir, 'pig-sandbox-runner.py');
  fs.writeFileSync(filePath, pythonSandboxRunnerSource(policy, allowlist), 'utf8');
  return filePath;
}

/** Pure POSIX rlimit launcher used when resourceLimits is set without networkPolicy monkey-patching. */
export function pythonRlimitRunnerSource(): string {
  return [
    '# PIG sandbox POSIX rlimit launcher (no network guard mutation)',
    'import os, sys, json, tokenize, types',
    'def _pig_apply_rlimits():',
    '    raw = os.environ.pop("PIG_PY_SANDBOX_RLIMITS", "")',
    '    if not raw: return',
    '    try: import resource',
    '    except ImportError:',
    '        sys.stderr.write("PIG_RESOURCE_LIMIT_UNSUPPORTED: python resource module unavailable")',
    '        raise SystemExit(86)',
    '    spec = json.loads(raw)',
    '    for key, name in (("maxOpenFiles", "RLIMIT_NOFILE"), ("maxCpuSeconds", "RLIMIT_CPU"), ("maxFileSizeBytes", "RLIMIT_FSIZE"), ("maxMemoryBytes", "RLIMIT_AS")):',
    '        val = spec.get(key)',
    '        if val is None: continue',
    '        res = getattr(resource, name, None)',
    '        if res is None:',
    '            sys.stderr.write("PIG_RESOURCE_LIMIT_UNSUPPORTED: " + name + " unsupported")',
    '            raise SystemExit(86)',
    '        resource.setrlimit(res, (int(val), int(val)))',
    'def _pig_main():',
    '    _pig_apply_rlimits()',
    '    if hasattr(sys.stdout, "reconfigure"): sys.stdout.reconfigure(line_buffering=True)',
    '    if hasattr(sys.stderr, "reconfigure"): sys.stderr.reconfigure(line_buffering=True)',
    '    if len(sys.argv) < 2: raise SystemExit("pig-rlimit-runner: missing script path")',
    '    target = sys.argv[1]',
    '    sys.argv = sys.argv[1:]',
    '    sys.path[0] = os.path.dirname(os.path.abspath(target))',
    '    main = types.ModuleType("__main__")',
    '    main.__file__ = target',
    '    sys.modules["__main__"] = main',
    '    try:',
    '        with tokenize.open(target) as fh: source = fh.read()',
    '        exec(compile(source, target, "exec", dont_inherit=True), main.__dict__)',
    '    except SystemExit: raise',
    '    except BaseException as exc:',
    '        tb = exc.__traceback__',
    '        tb = tb.tb_next if tb is not None else None',
    '        sys.excepthook(type(exc), exc.with_traceback(tb), tb)',
    '        raise SystemExit(1)',
    '_pig_main()',
    '',
  ].join('\n');
}

function writePythonRlimitRunner(sandboxDir: string): string {
  const filePath = path.join(sandboxDir, 'pig-rlimit-runner.py');
  fs.writeFileSync(filePath, pythonRlimitRunnerSource(), 'utf8');
  return filePath;
}

const ENV_WHITELIST_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LANG', 'USERPROFILE'] as const;

function readHostEnvCaseInsensitive(key: string): string | undefined {
  const direct = process.env[key];
  if (direct !== undefined) return direct;
  if (process.platform === 'win32') {
    const upper = key.toUpperCase();
    for (const k of Object.keys(process.env)) {
      if (k.toUpperCase() === upper) return process.env[k];
    }
  }
  return undefined;
}

export function buildCleanEnv(input: Pick<CodeExecInput, 'env' | 'allowedEnvKeys' | 'cleanEnv' | 'allowUnsafeFullEnv'>): Record<string, string> {
  // cleanEnv:false alone is not enough to leak host secrets; it requires explicit allowUnsafeFullEnv:true.
  if (input.cleanEnv === false && input.allowUnsafeFullEnv === true) {
    const out: Record<string, string> = { ...process.env } as Record<string, string>;
    for (const [key, val] of Object.entries(input.env ?? {})) {
      if (typeof val === 'string') out[key] = val;
    }
    return out;
  }
  const out: Record<string, string> = {};
  for (const key of ENV_WHITELIST_KEYS) {
    const val = readHostEnvCaseInsensitive(key);
    if (val !== undefined) out[key] = val;
  }
  for (const key of input.allowedEnvKeys ?? []) {
    if (typeof key !== 'string' || !key) continue;
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }
  for (const [key, val] of Object.entries(input.env ?? {})) {
    if (typeof val === 'string') out[key] = val;
  }
  return out;
}

interface SpawnAttemptResult {
  exitCode: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  cancelled: boolean;
  truncated: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  spawnErrorCode?: string;
  spawnErrorMessage?: string;
}

function runSpawnAttempt(
  exe: string,
  args: string[],
  opts: {
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    maxOutputBytes: number;
    signal?: AbortSignal;
  },
): Promise<SpawnAttemptResult> {
  return new Promise<SpawnAttemptResult>((resolve) => {
    const started = Date.now();
    let child;
    try {
      child = spawn(exe, args, {
        shell: false,
        cwd: opts.cwd,
        env: opts.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        // POSIX: own process group so grandchildren can be killed via negative pgid without touching parent group.
        // Windows: keep default detached:false and use taskkill /T /F for tree termination.
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      resolve({
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        timedOut: false,
        cancelled: false,
        truncated: false,
        stdoutTruncated: false,
        stderrTruncated: false,
        spawnErrorCode: (err as { code?: string } | null)?.code ?? 'spawn_error',
      });
      return;
    }

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outKept = 0;
    let errKept = 0;
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let timedOut = false;
    let cancelled = false;
    let settled = false;
    let spawnError: { code?: string; message?: string } | null = null;

    let killRequested = false;
    const killChild = () => {
      const pid = child.pid;
      if (process.platform === 'win32') {
        if (pid && pid > 0) {
          try {
            const systemRoot = process.env.SystemRoot || 'C:\\Windows';
            const taskkillPath = path.join(systemRoot, 'System32', 'taskkill.exe');
            const taskkillExe = fs.existsSync(taskkillPath) ? taskkillPath : 'taskkill';
            spawnSync(taskkillExe, ['/PID', String(pid), '/T', '/F'], {
              shell: false,
              stdio: 'ignore',
              windowsHide: true,
              timeout: 5000,
            });
          } catch {
            // fall back to direct child kill below
          }
        }
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore kill race
        }
        return;
      }
      if (pid && pid > 0 && pid !== process.pid) {
        try {
          process.kill(-pid, 'SIGKILL');
        } catch {
          // group may already be gone; fall back to direct kill
        }
      }
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore kill race
      }
    };

    const ensureTreeKilled = () => {
      if (killRequested) return;
      killRequested = true;
      killChild();
    };

    const timer = setTimeout(() => {
      timedOut = true;
      ensureTreeKilled();
    }, opts.timeoutMs);
    timer.unref();

    const onAbort = () => {
      cancelled = true;
      ensureTreeKilled();
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        cancelled = true;
        ensureTreeKilled();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (outKept < opts.maxOutputBytes) {
        const slice = buf.subarray(0, opts.maxOutputBytes - outKept);
        outChunks.push(slice);
        outKept += slice.length;
        if (slice.length < buf.length) stdoutTruncated = true;
      } else {
        stdoutTruncated = true;
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (errKept < opts.maxOutputBytes) {
        const slice = buf.subarray(0, opts.maxOutputBytes - errKept);
        errChunks.push(slice);
        errKept += slice.length;
        if (slice.length < buf.length) stderrTruncated = true;
      } else {
        stderrTruncated = true;
      }
    });

    child.on('error', (err: NodeJS.ErrnoException) => {
      spawnError = { code: err.code, message: err.message };
    });

    const finish = (code: number | null, sig: string | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      const result: SpawnAttemptResult = {
        // Keep timeout/cancel contract deterministic across OS kill mechanisms (taskkill vs SIGKILL).
        exitCode: timedOut || cancelled ? null : code,
        signal: timedOut || cancelled ? (sig ?? 'SIGKILL') : sig,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
        timedOut,
        cancelled,
        truncated: stdoutTruncated || stderrTruncated,
        stdoutTruncated,
        stderrTruncated,
      };
      if (spawnError) {
        result.spawnErrorCode = spawnError.code ?? 'spawn_error';
        result.spawnErrorMessage = spawnError.message ?? 'spawn failed';
        if (!result.stderr && result.spawnErrorMessage) {
          result.stderr = result.spawnErrorMessage;
        }
      }
      // Small defer ensures OS releases executable/script handles before temp cleanup on Windows.
      setTimeout(() => resolve(result), 5);
    };

    child.on('close', (code, sig) => finish(code, sig));
  });
}

export class CodeExecUnit implements ComputeUnitSpec<CodeExecInput, CodeExecOutput> {
  static readonly unitId = '@pig/unit-code-exec';
  readonly unitId = '@pig/unit-code-exec';
  static readonly capabilityId = 'compute.code.exec';
  readonly capabilityId = 'compute.code.exec';
  static readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 256, loadWattsHint: 15 };
  readonly computeProfile = { cpuThreadsDefault: 1, estimatedRamMb: 256, loadWattsHint: 15 };

  static validateInput(input: unknown): CodeExecInput {
    return defaultUnit.validateInput(input);
  }
  static run(input: unknown, ctx?: UnitRunContext): Promise<CodeExecOutput> {
    return defaultUnit.run(input, ctx);
  }

  validateInput(input: unknown): CodeExecInput {
    try {
      return CodeExecInputSchema.parse(input);
    } catch (err) {
      throw toPigException(err);
    }
  }

  async run(input: unknown, ctx?: UnitRunContext): Promise<CodeExecOutput> {
    const parsed = this.validateInput(input);
    const startedAt = Date.now();
    if (parsed.resourceLimits !== undefined) {
      if (parsed.language !== 'python') {
        throw new PigException('PIG_INVALID_ARGUMENT', 'resourceLimits (POSIX rlimits) is supported for python code-exec; for Node use memoryLimitMb', { retryable: false });
      }
      if (process.platform === 'win32') {
        throw new PigException('PIG_PLATFORM_UNSUPPORTED', 'Python resourceLimits require POSIX resource.setrlimit; refusing to spawn Python without requested limits on win32', { retryable: false, details: { reason: 'posix_rlimit_requires_posix', platform: process.platform, requested: parsed.resourceLimits } });
      }
    }
    const sandboxPath = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-exec-'));
    const env = buildCleanEnv(parsed);
    const spawnEnv = parsed.resourceLimits ? { ...env, PIG_PY_SANDBOX_RLIMITS: JSON.stringify(parsed.resourceLimits) } : env;
    const maxBytes = parsed.maxOutputBytes;

    const networkPolicy = parsed.networkPolicy ?? 'unrestricted';
    const memoryLimitMb = parsed.memoryLimitMb ?? 512;
    const finishOutput = (
      attempt: Omit<CodeExecOutput, 'sandboxDir' | 'durationMs' | 'language'>,
    ): CodeExecOutput => {
      const durationMs = Date.now() - startedAt;
      return {
        ...attempt, durationMs, sandboxDir: parsed.keepSandbox ? sandboxPath : 'cleaned', language: parsed.language,
        networkPolicy, ...(parsed.language === 'node' ? { memoryLimitMb } : {}),
      };
    };

    try {
      let scriptArg: string;
      const netPolicyActive = networkPolicy === 'deny' || networkPolicy === 'allowlist';
      if (parsed.scriptPath !== undefined) {
        scriptArg = path.resolve(parsed.scriptPath);
      } else {
        const scriptName = parsed.language === 'node' ? 'script.mjs' : 'script.py';
        scriptArg = path.join(sandboxPath, scriptName);
        fs.writeFileSync(scriptArg, parsed.code ?? '', 'utf8');
      }

      const extraArgs = parsed.args ?? [];
      const nodeFlags = [
        `--max-old-space-size=${memoryLimitMb}`,
        ...(networkPolicy !== 'unrestricted' && parsed.language === 'node' ? ['--require', writeNodeNetworkGuard(sandboxPath, networkPolicy, parsed.networkAllowlist ?? [])] : []),
      ];
      const nodeExecArgs = [...nodeFlags, scriptArg, ...extraArgs];
      const pythonRunnerPath = parsed.language === 'python'
        ? netPolicyActive
          ? writePythonSandboxRunner(sandboxPath, networkPolicy as 'deny' | 'allowlist', parsed.networkAllowlist ?? [])
          : parsed.resourceLimits !== undefined
            ? writePythonRlimitRunner(sandboxPath)
            : undefined
        : undefined;
      const pythonExecArgs = [
        ...(pythonRunnerPath ? [pythonRunnerPath] : []),
        scriptArg,
        ...extraArgs,
      ];
      const candidates: Array<{ exe: string; args: string[] }> =
        parsed.language === 'node'
          ? [{ exe: process.execPath, args: nodeExecArgs }]
          : process.platform === 'win32'
            ? [
                { exe: 'python', args: pythonExecArgs },
                { exe: 'py', args: ['-3', ...pythonExecArgs] },
                { exe: 'python3', args: pythonExecArgs },
              ]
            : [
                { exe: 'python3', args: pythonExecArgs },
                { exe: 'python', args: pythonExecArgs },
              ];

      let attempt = await runSpawnAttempt(
        candidates[0]!.exe,
        candidates[0]!.args,
        {
          cwd: sandboxPath,
          env: spawnEnv,
          timeoutMs: parsed.timeoutMs,
          maxOutputBytes: maxBytes,
          signal: ctx?.signal,
        },
      );

      // Retry next interpreter ONLY for interpreter/runner launch failures (never for program output, timeout or policy blocks).
      const isRunnerLaunchFailure = (a: SpawnAttemptResult): boolean => {
        if (a.spawnErrorCode) return true;
        if (a.timedOut || a.cancelled || a.exitCode === 0 || a.stdout.trim() !== '') return false;
        const err = a.stderr || '';
        return err.includes('pig-sandbox-runner.py') && /(PermissionError|FileNotFoundError|errno 13|No such file|can't open file)/i.test(err);
      };
      for (let idx = 1; idx < candidates.length && (attempt.spawnErrorCode === 'ENOENT' || isRunnerLaunchFailure(attempt)); idx++) {
        const next = candidates[idx]!;
        const fallback = await runSpawnAttempt(next.exe, next.args, {
          cwd: sandboxPath,
          env: spawnEnv,
          timeoutMs: parsed.timeoutMs,
          maxOutputBytes: maxBytes,
          signal: ctx?.signal,
        });
        attempt = fallback;
      }

      if (parsed.language === 'python' && attempt.spawnErrorCode === 'ENOENT') {
        return finishOutput({
          ok: false,
          exitCode: null,
          signal: null,
          stdout: '',
          stderr: 'python_not_found: neither python3, python, nor py is available on this node',
          timedOut: false,
          cancelled: false,
          truncated: false,
          stdoutTruncated: false,
          stderrTruncated: false,
          errorCode: 'python_not_found',
        });
      }

      if (attempt.spawnErrorCode === 'ENOENT') {
        return finishOutput({
          ok: false,
          exitCode: null,
          signal: null,
          stdout: attempt.stdout,
          stderr: attempt.stderr || 'executable_not_found',
          timedOut: attempt.timedOut,
          cancelled: attempt.cancelled,
          truncated: attempt.truncated,
          stdoutTruncated: attempt.stdoutTruncated,
          stderrTruncated: attempt.stderrTruncated,
          errorCode: attempt.spawnErrorCode,
        });
      }

      const nonIdempotent = parsed.idempotent === false || ctx?.idempotent === false;
      const uncertainOutcome = nonIdempotent && (attempt.timedOut || attempt.cancelled);
      return finishOutput({
        ok: attempt.exitCode === 0 && !attempt.timedOut && !attempt.cancelled && attempt.exitCode !== null,
        exitCode: attempt.exitCode,
        signal: attempt.signal,
        stdout: attempt.stdout,
        stderr: attempt.stderr,
        timedOut: attempt.timedOut,
        cancelled: attempt.cancelled,
        truncated: attempt.truncated,
        stdoutTruncated: attempt.stdoutTruncated,
        stderrTruncated: attempt.stderrTruncated,
        ...(uncertainOutcome ? { uncertainOutcome: true } : {}),
      });
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw toPigException(err);
    } finally {
      if (!parsed.keepSandbox) {
        try {
          fs.rmSync(sandboxPath, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
        } catch {
          // best-effort cleanup
        }
      }
    }
  }
}

const defaultUnit = new CodeExecUnit();
export const codeExecUnit = defaultUnit;
export const unit = defaultUnit;

export function createUnit(_opts?: unknown): CodeExecUnit {
  return new CodeExecUnit();
}

export const operations = {
  exec: (input: unknown, ctx?: UnitRunContext) => defaultUnit.run(input, ctx),
};

export default defaultUnit;
