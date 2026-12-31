import { spawn, type ChildProcess } from 'node:child_process';
import { PigException } from '@pig/contract';
import fs from 'node:fs';
import { validatePosixRlimits, planPosixRlimitCommand } from './posix-rlimits.js';
import type { PosixRlimitLimits, PosixCommandLaunchPlan } from './posix-rlimits.js';
import { ConnectorPlatformProfileSchema, buildConnectorLocalPlatformProfile, evaluateConnectorPlatformMatch, validateConnectorPlatformRequirements } from './connector-platform-profile.js';
import type { ConnectorPlatformProfile, ConnectorPlatformRequirements } from './connector-platform-profile.js';
import type { ConnectorResult } from './types.js';
import { extractAllowedHostsFromSpec } from './utils.js';

export interface TierPCredentialBinding {
  credentialRef?: string;
  headerName?: string;
  prefix?: string;
  injectMode?: string;
}

export interface TierPConnectorHostOptions {
  command: string;
  args?: string[];
  cwd: string;
  timeoutMs?: number;
  allowedEnv?: Record<string, string>;
  /** Manifest used for Host proxy domain whitelist and declared credential slots (never sent to child). */
  manifest?: Record<string, any>;
  /** Extra allowed hostnames for Host HTTP proxy. */
  allowedHosts?: string[];
  /** Host-side Vault reference used ONLY by Host HTTP proxy for bound credential slots (never passed to child). */
  vault?: any;
  credentialBindings?: Record<string, TierPCredentialBinding>;
  /** Optional custom HTTP proxy hook; still subject to domain whitelist & metadata-IP checks. */
  proxyHttp?: (req: Record<string, any>, resolvedHeaders: Record<string, string>) => Promise<unknown>;
  onEvent?: (ev: any) => void;
  maxResponseBytes?: number;
  /** Optional POSIX rlimits applied via Linux prlimit command wrapper (fail-closed before spawn on non-Linux). */
  resourceLimits?: PosixRlimitLimits;
  /** Optional Platform Profile requirements enforced BEFORE spawn (fail-closed PIG_PLATFORM_UNSUPPORTED). */
  platformRequirements?: ConnectorPlatformRequirements;
  platformProfile?: ConnectorPlatformProfile;
}

interface PendingCall {
  resolve: (value: any) => void;
  reject: (reason: any) => void;
  timer: NodeJS.Timeout;
  method: string;
  proc: ChildProcess;
  cleanup?: () => void;
}

export interface RpcErrorObject {
  code?: number | string;
  message?: string;
  data?: unknown;
}

function isMetadataOrLinkLocalHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (/^169\.254\.\d{1,3}\.\d{1,3}$/.test(h)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(h)) return true;
  return false;
}

function extractSecretToken(secret: unknown): string | null {
  if (secret === null || secret === undefined) return null;
  if (typeof secret === 'string') return secret;
  if (typeof secret === 'object') {
    const o = secret as Record<string, unknown>;
    for (const k of ['token', 'accessToken', 'access_token', 'apiKey', 'api_key', 'password', 'value', 'secret', 'cookie']) {
      if (typeof o[k] === 'string' && o[k]) return o[k] as string;
    }
  }
  return null;
}

/**
 * Tier-P independent subprocess sandbox host.
 * Communicates via stdio NDJSON JSON-RPC 2.0, never uses node:vm, never inherits full process.env.
 * Child-to-host messages can request host.httpRequest, which enforces Manifest domain allowlist and
 * injects only bound credential-slot headers on the host side (Vault never crosses into child).
 */
export class TierPConnectorHost {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly timeoutMs: number;
  readonly allowedEnv: Record<string, string>;
  manifest: Record<string, any> | undefined;
  readonly allowedHosts: string[];
  vault: any;
  readonly credentialBindings: Record<string, TierPCredentialBinding>;
  readonly proxyHttp?: TierPConnectorHostOptions['proxyHttp'];
  readonly onEvent?: (ev: any) => void;
  readonly maxResponseBytes: number;

  private proc: ChildProcess | null = null;
  private readonly resourceLimits?: PosixRlimitLimits;
  private appliedResourceLaunch: PosixCommandLaunchPlan['applied'] | null = null;
  private readonly platformRequirements?: ConnectorPlatformRequirements;
  private readonly platformProfileOverride?: ConnectorPlatformProfile;
  private nextId = 1;
  private pending = new Map<number | string, PendingCall>();
  private stdoutBuf = '';
  private stderrTail = '';
  private nonJsonCount = 0;
  private lastSpawnEnvKeys: string[] = [];

  constructor(opts: TierPConnectorHostOptions) {
    // resourceLimits validated before any spawn below
    this.command = opts.command;
    this.args = opts.args ?? [];
    this.cwd = opts.cwd;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.allowedEnv = { ...(opts.allowedEnv ?? {}) };
    this.manifest = opts.manifest;
    this.allowedHosts = [...(opts.allowedHosts ?? [])];
    this.vault = opts.vault;
    this.credentialBindings = { ...(opts.credentialBindings ?? {}) };
    this.proxyHttp = opts.proxyHttp;
    this.onEvent = opts.onEvent;
    this.maxResponseBytes = opts.maxResponseBytes ?? 2 * 1024 * 1024;
    this.resourceLimits = validatePosixRlimits(opts.resourceLimits);
    this.platformRequirements = validateConnectorPlatformRequirements(opts.platformRequirements);
    this.platformProfileOverride = opts.platformProfile ? ConnectorPlatformProfileSchema.parse(opts.platformProfile) : undefined;
  }

  get nonJsonLineCount(): number {
    return this.nonJsonCount;
  }

  get nonJsonLines(): number {
    return this.nonJsonCount;
  }

  get pid(): number | undefined {
    return this.proc?.pid;
  }

  get stderr(): string {
    return this.stderrTail;
  }

  get running(): boolean {
    return this.proc !== null && this.proc.exitCode === null && !this.proc.killed;
  }

  buildSanitizedEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    const whitelist = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'LANG', 'USERPROFILE', 'SystemDrive', 'PATHEXT', 'ComSpec'];
    for (const key of whitelist) {
      const v = process.env[key];
      if (typeof v === 'string' && v.length > 0) env[key] = v;
    }
    for (const [k, v] of Object.entries(this.allowedEnv)) {
      if (typeof v === 'string') env[k] = v;
    }
    this.lastSpawnEnvKeys = Object.keys(env);
    return env;
  }

  private writeMessage(msg: Record<string, unknown>): void {
    const proc = this.proc;
    if (proc && proc.stdin && proc.stdin.writable) {
      try {
        proc.stdin.write(`${JSON.stringify(msg)}\n`, 'utf8');
      } catch {
        // ignore write failure on broken pipe
      }
    }
  }

  private async handleHostRpc(method: string, params: any): Promise<unknown> {
    if (method === 'host.httpRequest' || method === 'http.request') {
      return this.proxyHttpRequest(params ?? {});
    }
    if (method === 'host.log') {
      return { ok: true };
    }
    throw Object.assign(new Error(`不允许的宿主 RPC 方法: ${method}`), { code: 'HOST_RPC_FORBIDDEN' });
  }

  private getEffectiveAllowedHosts(): string[] {
    const set = new Set<string>(extractAllowedHostsFromSpec(this.manifest ?? {}));
    for (const h of this.allowedHosts) {
      if (typeof h === 'string' && h.trim()) {
        try {
          set.add(new URL(h.includes('://') ? h : `https://${h}`).hostname.toLowerCase());
        } catch {
          set.add(h.trim().toLowerCase().split(':')[0]);
        }
      }
    }
    return Array.from(set);
  }

  private resolveSlotCredential(slot: string): TierPCredentialBinding | undefined {
    if (this.credentialBindings[slot]) return this.credentialBindings[slot];
    const slots = this.manifest?.auth?.credentialSlots;
    if (Array.isArray(slots)) {
      const found = slots.find((s: any) => s && (s.slot === slot || s.name === slot));
      if (found) {
        return {
          credentialRef: found.credentialRef ?? this.manifest?.credentialRefs?.[slot],
          headerName: found.headerName,
          injectMode: found.injectMode,
          prefix: found.prefix,
        };
      }
    }
    if (this.manifest?.credentialRefs?.[slot]) {
      return { credentialRef: this.manifest.credentialRefs[slot] };
    }
    return undefined;
  }

  async proxyHttpRequest(params: Record<string, any>): Promise<Record<string, unknown>> {
    const rawUrl = String(params.url ?? '');
    let u: URL;
    try {
      u = new URL(rawUrl);
    } catch {
      throw Object.assign(new Error('host.httpRequest URL 无效'), { code: 'PIG_INVALID_ARGUMENT' });
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw Object.assign(new Error('host.httpRequest 仅支持 http/https'), { code: 'PIG_FORBIDDEN' });
    }
    if (u.username || u.password) {
      throw Object.assign(new Error('host.httpRequest 禁止 URL 内嵌用户名密码'), { code: 'PIG_FORBIDDEN' });
    }
    if (isMetadataOrLinkLocalHost(u.hostname)) {
      throw Object.assign(new Error('禁止访问 link-local / 云元数据地址'), { code: 'HOST_PROXY_SSRF_BLOCKED' });
    }

    const allowed = this.getEffectiveAllowedHosts();
    if (allowed.length === 0 || !allowed.includes(u.hostname.toLowerCase())) {
      throw Object.assign(
        new Error(`目标域名 ${u.hostname} 不在 Manifest 网络权限/域名白名单内`),
        { code: 'HOST_PROXY_FORBIDDEN' },
      );
    }

    const headers: Record<string, string> = {};
    if (params.headers && typeof params.headers === 'object') {
      for (const [k, v] of Object.entries(params.headers)) {
        if (typeof v === 'string' && !/^(host|content-length)$/i.test(k)) headers[k] = v;
      }
    }

    // Credential injection: ONLY declared slots or explicitly declared credentialRefs, never arbitrary child refs.
    const declaredRefs = new Set<string>();
    for (const s of Array.isArray(this.manifest?.auth?.credentialSlots) ? this.manifest.auth.credentialSlots : []) {
      if (typeof s?.credentialRef === 'string') declaredRefs.add(s.credentialRef);
    }
    if (this.manifest?.credentialRefs && typeof this.manifest.credentialRefs === 'object') {
      for (const v of Object.values(this.manifest.credentialRefs)) if (typeof v === 'string') declaredRefs.add(v);
    }
    for (const b of Object.values(this.credentialBindings)) {
      if (typeof b?.credentialRef === 'string') declaredRefs.add(b.credentialRef);
    }

    let credRef: string | undefined;
    let headerName: string | undefined;
    let injectMode: string | undefined;
    let prefix: string | undefined;
    const slotName = typeof params.credentialSlot === 'string' ? params.credentialSlot : typeof params.slot === 'string' ? params.slot : undefined;
    if (slotName) {
      const binding = this.resolveSlotCredential(slotName);
      if (!binding) {
        throw Object.assign(new Error(`凭据槽 ${slotName} 未在 Manifest 声明或绑定`), { code: 'HOST_PROXY_CREDENTIAL_FORBIDDEN' });
      }
      credRef = binding.credentialRef;
      headerName = binding.headerName;
      injectMode = binding.injectMode;
      prefix = binding.prefix;
    } else if (typeof params.credentialRef === 'string' && declaredRefs.has(params.credentialRef)) {
      credRef = params.credentialRef;
    }

    if (credRef && this.vault && typeof this.vault.getSecret === 'function') {
      const secret = await this.vault.getSecret(credRef);
      const token = extractSecretToken(secret);
      if (token) {
        const targetHeader = headerName ?? (injectMode === 'cookie' || /^cookie/i.test(token) ? 'Cookie' : 'Authorization');
        let value: string;
        if (prefix !== undefined) value = `${prefix}${token}`;
        else if (targetHeader.toLowerCase() !== 'authorization' || /^(bearer|cookie)\s/i.test(token)) value = token;
        else value = `Bearer ${token}`;
        headers[targetHeader] = value;
      }
    }

    if (this.proxyHttp) {
      return (await this.proxyHttp({ ...params, url: u.toString(), headers: undefined }, headers)) as Record<string, unknown>;
    }

    const method = String(params.method ?? 'GET').toUpperCase();
    const timeoutMs = Math.max(100, Math.min(Number(params.timeoutMs) || 15_000, 60_000));
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error('host proxy timeout')), timeoutMs);
    timer.unref?.();
    try {
      let currentUrl = u.toString();
      let currentMethod = method;
      let bodyInit: string | undefined;
      if (params.body !== undefined && currentMethod !== 'GET' && currentMethod !== 'HEAD') {
        bodyInit = typeof params.body === 'string' ? params.body : JSON.stringify(params.body);
      }
      for (let hop = 0; hop < 4; hop++) {
        const cur = new URL(currentUrl);
        if (isMetadataOrLinkLocalHost(cur.hostname) || !allowed.includes(cur.hostname.toLowerCase())) {
          throw Object.assign(new Error(`重定向目标 ${cur.hostname} 被域名白名单/SSRF 拦截`), { code: 'HOST_PROXY_SSRF_BLOCKED' });
        }
        const res = await fetch(currentUrl, { method: currentMethod, headers, body: bodyInit, redirect: 'manual', signal: controller.signal });
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
          currentUrl = new URL(res.headers.get('location')!, currentUrl).toString();
          if (res.status === 301 || res.status === 302 || res.status === 303) {
            currentMethod = 'GET';
            bodyInit = undefined;
          }
          continue;
        }
        const reader = (res.body as any)?.getReader?.();
        let text = '';
        if (reader) {
          const decoder = new TextDecoder();
          let total = 0;
          while (total < this.maxResponseBytes) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) {
              const remain = this.maxResponseBytes - total;
              const slice = value.byteLength > remain ? value.subarray(0, remain) : value;
              total += slice.byteLength;
              text += decoder.decode(slice, { stream: total < this.maxResponseBytes });
            }
          }
          try { await reader.cancel(); } catch { /* ignore */ }
          try { reader.releaseLock(); } catch { /* ignore */ }
        } else {
          const buf = Buffer.from(await res.arrayBuffer());
          text = buf.subarray(0, this.maxResponseBytes).toString('utf8');
        }
        let data: unknown = text;
        try { data = JSON.parse(text); } catch { /* keep text */ }
        const resHeaders: Record<string, string> = {};
        res.headers.forEach((v, k) => { resHeaders[k] = v; });
        return { status: res.status, ok: res.ok, headers: resHeaders, body: text, data };
      }
      throw Object.assign(new Error('host.httpRequest 重定向次数超过上限'), { code: 'HOST_PROXY_TOO_MANY_REDIRECTS' });
    } finally {
      clearTimeout(timer);
    }
  }

  getResourceLimitsStatus(): { configured: PosixRlimitLimits; applied: PosixCommandLaunchPlan['applied'] | null } {
    return {
      configured: { ...(this.resourceLimits ?? {}) },
      applied: this.appliedResourceLaunch
        ? { ...this.appliedResourceLaunch, posixRlimits: { ...this.appliedResourceLaunch.posixRlimits } }
        : null,
    };
  }

  ensureStarted(): ChildProcess {
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      return this.proc;
    }
    const env = this.buildSanitizedEnv();
    if (this.platformRequirements) {
      const profile = this.platformProfileOverride ?? buildConnectorLocalPlatformProfile();
      const match = evaluateConnectorPlatformMatch(profile, this.platformRequirements);
      if (!match.ok) {
        throw new PigException('PIG_PLATFORM_UNSUPPORTED', `Tier-P connector rejected before spawn by Platform Profile: ${match.reasons.join('; ')}`, {
          retryable: false,
          details: { reason: 'platform_profile_mismatch', reasons: match.reasons, platform: profile.platform, libc: profile.libc, vaultProtection: profile.vaultProtection },
        });
      }
    }
    const prlimitPath = '/usr/bin/prlimit';
    const launch = planPosixRlimitCommand({
      command: this.command,
      args: this.args,
      limits: this.resourceLimits,
      platform: process.platform,
      prlimitPath,
      prlimitExists: fs.existsSync(prlimitPath),
    });
    this.appliedResourceLaunch = launch.applied;
    const proc = spawn(launch.command, launch.args, {
      shell: false,
      cwd: this.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = proc;
    this.stdoutBuf = '';

    proc.stdout?.setEncoding('utf8');
    proc.stdout?.on('data', (chunk: string) => {
      if (this.proc !== proc) return;
      this.stdoutBuf += chunk;
      let idx: number;
      while ((idx = this.stdoutBuf.indexOf('\n')) !== -1) {
        const rawLine = this.stdoutBuf.slice(0, idx).replace(/\r$/, '');
        this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
        const line = rawLine.trim();
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          this.nonJsonCount++;
          continue;
        }
        if (!msg || typeof msg !== 'object') {
          this.nonJsonCount++;
          continue;
        }
        // Incoming child->host RPC request or notification.
        if (typeof msg.method === 'string' && msg.method.length > 0) {
          if (msg.id !== undefined && msg.id !== null) {
            this.handleHostRpc(msg.method, msg.params)
              .then((result) => {
                if (this.proc === proc) this.writeMessage({ jsonrpc: '2.0', id: msg.id, result: result ?? null });
              })
              .catch((err: any) => {
                if (this.proc === proc) {
                  this.writeMessage({
                    jsonrpc: '2.0',
                    id: msg.id,
                    error: {
                      code: -32000,
                      message: String(err?.message ?? err).slice(0, 300),
                      data: { code: err?.code ?? 'HOST_RPC_ERROR' },
                    },
                  });
                }
              });
          } else if (msg.method === 'event') {
            try { this.onEvent?.(msg.params); } catch { /* ignore listener errors */ }
          }
          continue;
        }
        if (msg.id !== undefined && msg.id !== null && (msg.result !== undefined || msg.error !== undefined || 'result' in msg)) {
          const entry = this.pending.get(msg.id);
          if (entry) {
            this.pending.delete(msg.id);
            clearTimeout(entry.timer);
            entry.cleanup?.();
            if (msg.error) {
              const err = new Error(
                typeof msg.error.message === 'string' ? msg.error.message : 'Tier-P JSON-RPC error',
              ) as Error & { code?: unknown; data?: unknown; retryable?: unknown };
              err.code = msg.error.data?.code ?? msg.error.code;
              err.data = msg.error.data;
              if (typeof msg.error.data?.retryable === 'boolean') err.retryable = msg.error.data.retryable;
              entry.reject(err);
            } else {
              entry.resolve(msg.result);
            }
          }
        }
      }
    });

    proc.stderr?.setEncoding('utf8');
    proc.stderr?.on('data', (chunk: string) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-65_536);
    });

    proc.on('error', (err) => {
      if (this.proc === proc) this.proc = null;
      const wrapped = err instanceof Error ? err : new Error(String(err));
      (wrapped as any).code = (err as any)?.code ?? 'TIER_P_SPAWN_FAILED';
      (wrapped as any).crashed = true;
      this.rejectPendingForProcess(proc, wrapped);
    });

    proc.on('exit', (code, signal) => {
      if (this.proc === proc) this.proc = null;
      const exitErr = new Error(`Tier-P subprocess exited (code=${String(code)}, signal=${String(signal)})`) as Error & {
        code?: string;
        crashed?: boolean;
        exitCode?: number | null;
        retryable?: boolean;
      };
      exitErr.code = 'TIER_P_CRASHED';
      exitErr.crashed = true;
      exitErr.exitCode = code;
      exitErr.retryable = false;
      this.rejectPendingForProcess(proc, exitErr);
    });

    return proc;
  }

  private rejectAllPending(err: Error): void {
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.cleanup?.();
      entry.reject(err);
    }
    this.pending.clear();
  }

  private rejectPendingForProcess(proc: ChildProcess, err: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.proc === proc) {
        clearTimeout(entry.timer);
        entry.cleanup?.();
        this.pending.delete(id);
        entry.reject(err);
      }
    }
  }

  async call<T = any>(
    method: string,
    params: unknown,
    timeoutMs?: number,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) {
      throw Object.assign(new Error(`Tier-P call '${method}' cancelled before dispatch`), { code: 'PIG_CANCELLED', name: 'AbortError', retryable: false });
    }
    const proc = this.ensureStarted();
    const id = this.nextId++;
    const callId = (params as any)?.callId;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    const effectiveTimeout = timeoutMs ?? this.timeoutMs;

    return new Promise<T>((resolve, reject) => {
      let onAbort: (() => void) | undefined;
      const entry: PendingCall = {
        resolve: (v) => resolve(v),
        reject: (e) => reject(e),
        timer: undefined as unknown as NodeJS.Timeout,
        method,
        proc,
        cleanup: () => {
          if (onAbort && signal) signal.removeEventListener('abort', onAbort);
        },
      };
      entry.timer = setTimeout(() => {
        if (!this.pending.has(id)) return;
        this.pending.delete(id);
        entry.cleanup?.();
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore kill errors
        }
        if (this.proc === proc) this.proc = null;
        const timeoutErr = new Error(`Tier-P call '${method}' timed out after ${effectiveTimeout}ms (subprocess killed)`) as Error & {
          code?: string;
          crashed?: boolean;
          timedOut?: boolean;
          retryable?: boolean;
        };
        timeoutErr.code = 'TIER_P_TIMEOUT';
        timeoutErr.crashed = true;
        timeoutErr.timedOut = true;
        timeoutErr.retryable = false;
        reject(timeoutErr);
      }, effectiveTimeout);
      entry.timer.unref?.();

      if (signal) {
        onAbort = () => {
          if (!this.pending.has(id)) return;
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanup?.();
          this.writeMessage({ jsonrpc: '2.0', method: 'cancel', params: { callId: callId ?? id, rpcId: id } });
          reject(Object.assign(new Error(`Tier-P call '${method}' cancelled by signal`), { code: 'PIG_CANCELLED', name: 'AbortError', retryable: false }));
        };
        signal.addEventListener('abort', onAbort, { once: true });
      }

      this.pending.set(id, entry);

      if (!proc.stdin || !proc.stdin.writable) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        entry.cleanup?.();
        reject(Object.assign(new Error('Tier-P subprocess stdin is not writable'), { code: 'TIER_P_SPAWN_FAILED', crashed: true }));
        return;
      }
      proc.stdin.write(payload, 'utf8', (err) => {
        if (err && this.pending.has(id)) {
          this.pending.delete(id);
          clearTimeout(entry.timer);
          entry.cleanup?.();
          (err as any).code = (err as any)?.code ?? 'TIER_P_CRASHED';
          (err as any).crashed = true;
          reject(err);
        }
      });
    });
  }

  async execute(
    opId: string,
    input: unknown,
    ctx?: { timeoutMs?: number; signal?: AbortSignal; context?: Record<string, unknown> },
  ): Promise<ConnectorResult> {
    const callId = `call-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
    return this.call<ConnectorResult>(
      'execute',
      {
        opId,
        input,
        callId,
        ...(ctx?.timeoutMs ? { timeoutMs: ctx.timeoutMs } : {}),
        ...(ctx?.context ? { context: ctx.context } : {}),
      },
      ctx?.timeoutMs,
      ctx?.signal,
    );
  }

  async init(params: unknown = {}, timeoutMs?: number): Promise<any> {
    return this.call('init', params, timeoutMs);
  }

  async close(): Promise<void> {
    const proc = this.proc;
    this.proc = null;
    this.rejectAllPending(new Error('Tier-P host closed'));
    if (!proc) return;
    await new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
        finish();
      }, 1500);
      timer.unref?.();
      proc.once('exit', finish);
      try {
        proc.kill('SIGTERM');
      } catch {
        finish();
      }
    });
  }
}

export interface ConnectorResultLike {
  [key: string]: any;
}

/**
 * Tier-W (WebAssembly component / WIT host) interface contract placeholder (Phase 5).
 * Network/filesystem capabilities must go through an explicit capability gateway allowlist.
 */
export interface TierWHost {
  readonly sandboxTier: 'W';
  readonly memoryMaxPages: number;
  readonly allowedHostImports: readonly string[];
  callExport(name: string, args: unknown[]): Promise<unknown>;
  close(): Promise<void>;
}
