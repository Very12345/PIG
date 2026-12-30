import { PigException } from '@pig/contract';
import type { DataFlowClass } from '@pig/contract';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_TIMEOUT_MS,
  ProviderConfigSchema,
  collectHeaderSecrets,
  collectSecretStrings,
  isDataFlowAllowed,
  isSensitiveHeader,
  makeModelUnavailableError,
  normalizeProviderConfig,
  redactText,
  resolveDeploymentInfo,
} from './types.js';
import type {
  CompleteRequest,
  CompleteResponse,
  Deployment,
  NormalizedProviderConfig,
  ProviderConfig,
  ProviderProbeResult,
  ProviderTarget,
  StreamChunk,
} from './types.js';

export interface ProviderCoreOptions {
  configs?: ProviderConfig[] | any[];
  vault?: any;
  policy?: any;
  events?: any;
  fetchFn?: typeof fetch;
  circuitCooldownMs?: number;
  db?: any;
  usageDbPath?: string;
  connectivity?: unknown;
  isTrustedPeer?: (baseUrl: string) => boolean;
  ownedEndpoints?: Iterable<string>;
}

export interface ProviderUsageRow {
  providerId: string;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  callCount: number;
  prompt_tokens: number;
  completion_tokens: number;
  total_tokens: number;
  call_count: number;
}

export interface ProviderCandidate {
  target: ProviderTarget;
  cfg: NormalizedProviderConfig;
}

export interface CollectCandidatesOptions {
  providerId?: string;
  modelId?: string;
  dataFlow?: DataFlowClass;
  preferOwned?: boolean;
  includeUnavailable?: boolean;
  optimizeCost?: boolean;
}

export interface ProviderQuotaPolicySpec {
  modelId?: string;
  dailyTokenLimit?: number | null;
  inputPerMillionUsd?: number;
  outputPerMillionUsd?: number;
}

export interface ProviderQuotaLedgerRow {
  day: string;
  providerId: string;
  modelId: string;
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
  callCount: number;
  dailyTokenLimit: number | null;
  remainingDailyTokens: number | null;
  estimatedCostUsd: number | null;
  costStatus: 'priced' | 'partial_unknown_price' | 'unknown_price' | 'no_calls';
  unpricedCallCount: number;
}

interface HealthEntry {
  ok: boolean;
  reason?: string;
  authWarning?: boolean;
}

interface CircuitEntry {
  until: number;
  reason?: string;
}

type CandidateInfo = ProviderCandidate;

const DEFAULT_CIRCUIT_COOLDOWN_MS = 10_000;
const MODEL_UNAVAILABLE_MESSAGE = '当前无可用模型服务（外部 Provider 不可达或处于离线状态）';

export class ProviderCore {
  private readonly configs = new Map<string, NormalizedProviderConfig>();
  private readonly health = new Map<string, HealthEntry>();
  private readonly circuits = new Map<string, CircuitEntry>();
  private readonly vault: any;
  private readonly policy: any;
  private readonly events: any;
  private readonly fetchFn: typeof fetch;
  private readonly usageDb: DatabaseSync;
  private readonly ownsUsageDb: boolean;
  private circuitCooldownMs: number;
  defaultTimeoutMs: number = DEFAULT_TIMEOUT_MS;
  preferOwnedDefault = true;
  private connectivityProvider?: unknown;
  private manualInternetOffline?: boolean;
  private lastInternetOffline = false;
  private lastResolvedConnectivityState: unknown;
  private isTrustedPeerFn?: (baseUrl: string) => boolean;
  private ownedEndpointsSet?: Set<string>;

  constructor(opts: ProviderCoreOptions = {}) {
    this.vault = opts.vault;
    this.policy = opts.policy;
    this.events = opts.events;
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.circuitCooldownMs = opts.circuitCooldownMs ?? DEFAULT_CIRCUIT_COOLDOWN_MS;
    this.connectivityProvider = opts.connectivity;
    if (opts.isTrustedPeer) this.isTrustedPeerFn = opts.isTrustedPeer;
    if (opts.ownedEndpoints) this.setOwnedEndpoints(opts.ownedEndpoints);

    const injectedRaw = opts.db?.raw ?? opts.db;
    if (injectedRaw && typeof injectedRaw.prepare === 'function') {
      this.usageDb = injectedRaw as DatabaseSync;
      this.ownsUsageDb = false;
    } else {
      if (opts.usageDbPath) fs.mkdirSync(path.dirname(path.resolve(opts.usageDbPath)), { recursive: true });
      this.usageDb = new DatabaseSync(opts.usageDbPath ?? ':memory:');
      this.ownsUsageDb = true;
    }
    this.usageDb.exec(`
      CREATE TABLE IF NOT EXISTS provider_usage (
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        call_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS provider_daily_usage (
        day TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        prompt_tokens INTEGER NOT NULL DEFAULT 0,
        completion_tokens INTEGER NOT NULL DEFAULT 0,
        total_tokens INTEGER NOT NULL DEFAULT 0,
        call_count INTEGER NOT NULL DEFAULT 0,
        estimated_cost_usd REAL NOT NULL DEFAULT 0,
        unpriced_call_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (day, provider_id, model_id)
      );

      CREATE TABLE IF NOT EXISTS provider_quota_policy (
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL DEFAULT '*',
        daily_token_limit INTEGER,
        input_per_million_usd REAL,
        output_per_million_usd REAL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY (provider_id, model_id)
      )
    `);

    for (const cfg of opts.configs ?? []) {
      this.addProvider(cfg);
    }
    this.lastInternetOffline = this.evaluateInternetOffline();
  }

  close(): void {
    if (this.ownsUsageDb) {
      try { this.usageDb.close(); } catch { /* ignore */ }
    }
  }

  /** Incremental runtime defaults; defaults preserve historical behavior. */
  configure(opts: {
    defaultTimeoutMs?: number;
    circuitCooldownMs?: number;
    preferOwnedDefault?: boolean;
    connectivity?: unknown;
    isTrustedPeer?: (baseUrl: string) => boolean;
    ownedEndpoints?: Iterable<string>;
  } = {}): void {
    if (typeof opts.defaultTimeoutMs === 'number' && Number.isFinite(opts.defaultTimeoutMs) && opts.defaultTimeoutMs > 0) {
      this.defaultTimeoutMs = opts.defaultTimeoutMs;
    }
    if (typeof opts.circuitCooldownMs === 'number' && Number.isFinite(opts.circuitCooldownMs) && opts.circuitCooldownMs > 0) {
      this.circuitCooldownMs = opts.circuitCooldownMs;
    }
    if (typeof opts.preferOwnedDefault === 'boolean') {
      this.preferOwnedDefault = opts.preferOwnedDefault;
    }
    if (opts.connectivity !== undefined) this.connectivityProvider = opts.connectivity;
    if (opts.isTrustedPeer !== undefined) this.isTrustedPeerFn = opts.isTrustedPeer;
    if (opts.ownedEndpoints !== undefined) this.setOwnedEndpoints(opts.ownedEndpoints);
  }

  /** Inject a connectivity monitor ({ getState() } / { isInternetOffline() }) or a sync state function. */
  setConnectivityProvider(provider: unknown): void {
    this.connectivityProvider = provider;
    this.syncInternetOfflineTransition();
  }

  /** Explicit network-state hint from ConnectivityMonitor/NodeRuntime; pass false when WAN recovers. */
  noteInternetOffline(internetOffline: boolean): void {
    this.manualInternetOffline = Boolean(internetOffline);
    this.syncInternetOfflineTransition();
  }

  clearInternetOfflineOverride(): void {
    this.manualInternetOffline = undefined;
    this.syncInternetOfflineTransition();
  }

  setTrustedPeerChecker(fn?: (baseUrl: string) => boolean): void {
    this.isTrustedPeerFn = fn;
  }

  setOwnedEndpoints(endpoints: Iterable<string>): void {
    const set = new Set<string>();
    for (const raw of endpoints) {
      const trimmed = String(raw).trim().replace(/\/+$/, '');
      if (!trimmed) continue;
      set.add(trimmed);
      try { set.add(new URL(trimmed).origin); } catch { /* non-URL origin */ }
    }
    this.ownedEndpointsSet = set;
  }

  private trustOptions(): { isTrustedPeer?: (baseUrl: string) => boolean; ownedEndpoints?: Set<string> } {
    return {
      ...(this.isTrustedPeerFn ? { isTrustedPeer: this.isTrustedPeerFn } : {}),
      ...(this.ownedEndpointsSet ? { ownedEndpoints: this.ownedEndpointsSet } : {}),
    };
  }

  private evaluateInternetOffline(): boolean {
    if (typeof this.manualInternetOffline === 'boolean') return this.manualInternetOffline;
    let src = this.connectivityProvider;
    try {
      if (typeof src === 'function') src = (src as () => unknown)();
      if (src && typeof (src as { then?: unknown }).then === 'function') {
        void Promise.resolve(src).then((v) => { this.lastResolvedConnectivityState = v; }).catch(() => {});
        src = this.lastResolvedConnectivityState;
      } else if (src !== undefined) {
        this.lastResolvedConnectivityState = src;
      } else {
        src = this.lastResolvedConnectivityState;
      }
      if (typeof src === 'boolean') return src;
      if (typeof src === 'string') return src !== 'online' && src !== 'reconciling';
      if (src && typeof src === 'object') {
        const obj = src as Record<string, unknown>;
        if (typeof obj.isInternetOffline === 'function') return Boolean((obj.isInternetOffline as () => boolean).call(src));
        if (typeof obj.getState === 'function') {
          const st = (obj.getState as () => unknown).call(src);
          return st !== src ? this.readStateOffline(st) : Boolean(obj.wanReachable === false);
        }
        return this.readStateOffline(obj);
      }
    } catch {
      return false;
    }
    return false;
  }

  private readStateOffline(state: unknown): boolean {
    if (!state || typeof state !== 'object') return false;
    const obj = state as Record<string, unknown>;
    if (typeof obj.internetOffline === 'boolean') return obj.internetOffline;
    if (typeof obj.wanReachable === 'boolean' && obj.wanReachable === false) return true;
    const mode = typeof obj.mode === 'string' ? obj.mode : '';
    return mode === 'internet_offline' || mode === 'grid_partition' || mode === 'standalone';
  }

  private syncInternetOfflineTransition(): void {
    const offline = this.evaluateInternetOffline();
    if (this.lastInternetOffline && !offline) {
      // Internet recovered: release circuit cooldowns and stale network health failures so probing resumes immediately.
    for (const [id, entry] of this.circuits) {
      void entry;
      this.circuits.delete(id);
    }
      for (const [id, h] of this.health) {
        if (!h.ok && !h.authWarning) this.health.delete(id);
      }
      this.emitEvent('provider.internetRecovered', {});
    }
    this.lastInternetOffline = offline;
  }

  isInternetOffline(): boolean {
    this.syncInternetOfflineTransition();
    return this.evaluateInternetOffline();
  }

  getTokenUsage(opts?: { providerId?: string; modelId?: string }): ProviderUsageRow[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (opts?.providerId) { clauses.push('provider_id = ?'); args.push(opts.providerId); }
    if (opts?.modelId) { clauses.push('model_id = ?'); args.push(opts.modelId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.usageDb.prepare(
      `SELECT provider_id, model_id, prompt_tokens, completion_tokens, total_tokens, call_count FROM provider_usage ${where} ORDER BY provider_id, model_id`,
    ).all(...args) as Array<Record<string, number | string>>;
    return rows.map((r) => {
      const prompt = Number(r.prompt_tokens ?? 0);
      const completion = Number(r.completion_tokens ?? 0);
      const total = Number(r.total_tokens ?? 0);
      const calls = Number(r.call_count ?? 0);
      return {
        providerId: String(r.provider_id),
        modelId: String(r.model_id),
        promptTokens: prompt,
        completionTokens: completion,
        totalTokens: total,
        callCount: calls,
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: total,
        call_count: calls,
      };
    });
  }

  private lookupPrice(providerId: string, modelId: string): { inputPerMillionUsd: number; outputPerMillionUsd: number } | null {
    const row = this.usageDb.prepare(
      `SELECT model_id, input_per_million_usd, output_per_million_usd FROM provider_quota_policy
       WHERE provider_id = ? AND model_id IN (?, '*') ORDER BY CASE WHEN model_id = '*' THEN 1 ELSE 0 END LIMIT 1`,
    ).get(providerId, modelId) as Record<string, unknown> | undefined;
    if (!row) return null;
    const inPrice = row.input_per_million_usd;
    const outPrice = row.output_per_million_usd;
    if (typeof inPrice !== 'number' || !Number.isFinite(inPrice) || inPrice < 0) return null;
    if (typeof outPrice !== 'number' || !Number.isFinite(outPrice) || outPrice < 0) return null;
    return { inputPerMillionUsd: inPrice, outputPerMillionUsd: outPrice };
  }

  /** Configure explicit daily token quota and/or explicit USD-per-million-token prices. Persisted in usage SQLite DB. */
  setProviderQuotaPolicy(providerId: string, spec: ProviderQuotaPolicySpec): void {
    const pid = String(providerId || '').trim();
    if (!pid) throw new PigException('PIG_INVALID_ARGUMENT', 'providerId required for quota policy', { retryable: false });
    const modelId = String(spec.modelId || '*').trim() || '*';
    const dailyLimit = spec.dailyTokenLimit === undefined || spec.dailyTokenLimit === null ? null : Number(spec.dailyTokenLimit);
    if (dailyLimit !== null && (!Number.isFinite(dailyLimit) || dailyLimit < 0)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'dailyTokenLimit must be non-negative or null', { retryable: false });
    }
    for (const [k, v] of [['inputPerMillionUsd', spec.inputPerMillionUsd], ['outputPerMillionUsd', spec.outputPerMillionUsd]] as const) {
      if (v !== undefined && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)) {
        throw new PigException('PIG_INVALID_ARGUMENT', `${k} must be a non-negative finite number`, { retryable: false });
      }
    }
    const existing = this.usageDb.prepare('SELECT input_per_million_usd, output_per_million_usd FROM provider_quota_policy WHERE provider_id = ? AND model_id = ?').get(pid, modelId) as Record<string, unknown> | undefined;
    const inPrice = spec.inputPerMillionUsd !== undefined ? spec.inputPerMillionUsd : (existing && typeof existing.input_per_million_usd === 'number' ? existing.input_per_million_usd : null);
    const outPrice = spec.outputPerMillionUsd !== undefined ? spec.outputPerMillionUsd : (existing && typeof existing.output_per_million_usd === 'number' ? existing.output_per_million_usd : null);
    this.usageDb.prepare(
      `INSERT INTO provider_quota_policy (provider_id, model_id, daily_token_limit, input_per_million_usd, output_per_million_usd, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(provider_id, model_id) DO UPDATE SET
         daily_token_limit = excluded.daily_token_limit,
         input_per_million_usd = excluded.input_per_million_usd,
         output_per_million_usd = excluded.output_per_million_usd,
         updated_at = excluded.updated_at`,
    ).run(pid, modelId, dailyLimit, inPrice, outPrice, new Date().toISOString());
  }

  private resolveProviderWideQuotaLimit(providerId: string): number | null {
    const star = this.usageDb.prepare("SELECT daily_token_limit FROM provider_quota_policy WHERE provider_id = ? AND model_id = '*'").get(providerId) as Record<string, unknown> | undefined;
    if (star && typeof star.daily_token_limit === 'number') return star.daily_token_limit;
    return null;
  }

  private dailyUsedTokens(providerId: string, modelId: string | undefined, day: string): number {
    if (modelId) {
      const r = this.usageDb.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS t FROM provider_daily_usage WHERE day = ? AND provider_id = ? AND model_id = ?').get(day, providerId, modelId) as Record<string, unknown>;
      return Number(r?.t ?? 0);
    }
    const r = this.usageDb.prepare('SELECT COALESCE(SUM(total_tokens), 0) AS t FROM provider_daily_usage WHERE day = ? AND provider_id = ?').get(day, providerId) as Record<string, unknown>;
    return Number(r?.t ?? 0);
  }

  /** Check daily token quota status for a candidate (UTC day bucket). */
  getProviderDailyQuotaStatus(providerId: string, modelId?: string): { exceeded: boolean; usedTokens: number; dailyTokenLimit: number | null; day: string } {
    const day = new Date().toISOString().slice(0, 10);
    // Model-specific quota row (with non-null limit) counts only that model's tokens; otherwise provider '*' limit sums provider tokens.
    const exactRow = modelId
      ? (this.usageDb.prepare('SELECT daily_token_limit FROM provider_quota_policy WHERE provider_id = ? AND model_id = ?').get(providerId, modelId) as Record<string, unknown> | undefined)
      : undefined;
    if (exactRow && typeof exactRow.daily_token_limit === 'number') {
      const used = this.dailyUsedTokens(providerId, modelId, day);
      return { exceeded: used >= exactRow.daily_token_limit, usedTokens: used, dailyTokenLimit: exactRow.daily_token_limit, day };
    }
    const used = this.dailyUsedTokens(providerId, undefined, day);
    const limit = this.resolveProviderWideQuotaLimit(providerId);
    return { exceeded: limit !== null && used >= limit, usedTokens: used, dailyTokenLimit: limit, day };
  }

  /** Cost & quota ledger rows; estimatedCostUsd is null (never fake $0) when every call lacked explicit prices. */
  getProviderQuotaLedger(opts?: { providerId?: string; day?: string }): ProviderQuotaLedgerRow[] {
    const clauses: string[] = [];
    const args: string[] = [];
    if (opts?.day) { clauses.push('day = ?'); args.push(opts.day); }
    if (opts?.providerId) { clauses.push('provider_id = ?'); args.push(opts.providerId); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.usageDb.prepare(`SELECT * FROM provider_daily_usage ${where} ORDER BY day, provider_id, model_id`).all(...args) as Array<Record<string, unknown>>;
    return rows.map((r) => {
      const day = String(r.day);
      const providerId = String(r.provider_id);
      const modelId = String(r.model_id);
      const callCount = Number(r.call_count ?? 0);
      const unpriced = Number(r.unpriced_call_count ?? 0);
      const total = Number(r.total_tokens ?? 0);
      const status = this.getProviderDailyQuotaStatus(providerId, modelId);
      const limit = status.dailyTokenLimit;
      return {
        day,
        providerId,
        modelId,
        promptTokens: Number(r.prompt_tokens ?? 0),
        completionTokens: Number(r.completion_tokens ?? 0),
        totalTokens: total,
        callCount,
        dailyTokenLimit: limit,
        remainingDailyTokens: limit !== null ? Math.max(0, limit - status.usedTokens) : null,
        estimatedCostUsd: unpriced === callCount && callCount > 0 ? null : Number(r.estimated_cost_usd ?? 0),
        costStatus: callCount === 0 ? 'no_calls' : unpriced === 0 ? 'priced' : unpriced === callCount ? 'unknown_price' : 'partial_unknown_price',
        unpricedCallCount: unpriced,
      };
    });
  }

  private unitPriceForRanking(providerId: string, modelId: string): number | null {
    const p = this.lookupPrice(providerId, modelId);
    if (!p) return null;
    return (p.inputPerMillionUsd + p.outputPerMillionUsd) / 2;
  }

  getUsageSummary(opts?: { providerId?: string }): ProviderUsageRow {
    const rows = this.getTokenUsage(opts);
    let p = 0, c = 0, t = 0, n = 0;
    for (const r of rows) { p += r.promptTokens; c += r.completionTokens; t += r.totalTokens; n += r.callCount; }
    return {
      providerId: opts?.providerId ?? '*',
      modelId: '*',
      promptTokens: p, completionTokens: c, totalTokens: t, callCount: n,
      prompt_tokens: p, completion_tokens: c, total_tokens: t, call_count: n,
    };
  }

  private recordTokenUsage(providerId: string, modelId: string, usage?: Record<string, number>): void {
    try {
      const num = (...keys: string[]): number | undefined => {
        for (const k of keys) {
          const v = usage?.[k];
          if (typeof v === 'number' && Number.isFinite(v)) return v;
        }
        return undefined;
      };
      const prompt = Math.max(0, num('prompt_tokens', 'input_tokens', 'promptTokens') ?? 0);
      const completion = Math.max(0, num('completion_tokens', 'output_tokens', 'completionTokens') ?? 0);
      const total = Math.max(0, num('total_tokens', 'totalTokens') ?? (prompt + completion));
      const nowIso = new Date().toISOString();
      this.usageDb.prepare(
        `INSERT INTO provider_usage (provider_id, model_id, prompt_tokens, completion_tokens, total_tokens, call_count, updated_at)
         VALUES (?, ?, ?, ?, ?, 1, ?)
         ON CONFLICT(provider_id, model_id) DO UPDATE SET
           prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           completion_tokens = completion_tokens + excluded.completion_tokens,
           total_tokens = total_tokens + excluded.total_tokens,
           call_count = call_count + 1,
           updated_at = excluded.updated_at`,
      ).run(providerId, modelId, prompt, completion, total, nowIso);

      // Daily quota/cost ledger: cost added ONLY when explicit input+output prices are both configured.
      const pricing = this.lookupPrice(providerId, modelId);
      const hasPrice = pricing !== null;
      const callCost = hasPrice ? (prompt * pricing.inputPerMillionUsd + completion * pricing.outputPerMillionUsd) / 1_000_000 : 0;
      const day = nowIso.slice(0, 10);
      this.usageDb.prepare(
        `INSERT INTO provider_daily_usage (day, provider_id, model_id, prompt_tokens, completion_tokens, total_tokens, call_count, estimated_cost_usd, unpriced_call_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?)
         ON CONFLICT(day, provider_id, model_id) DO UPDATE SET
           prompt_tokens = prompt_tokens + excluded.prompt_tokens,
           completion_tokens = completion_tokens + excluded.completion_tokens,
           total_tokens = total_tokens + excluded.total_tokens,
           call_count = call_count + 1,
           estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd,
           unpriced_call_count = unpriced_call_count + excluded.unpriced_call_count,
           updated_at = excluded.updated_at`,
      ).run(day, providerId, modelId, prompt, completion, total, callCost, hasPrice ? 0 : 1, nowIso);
    } catch {
      // Token ledger accounting never blocks model responses.
    }
  }

  addProvider(cfg: ProviderConfig | Record<string, unknown>): NormalizedProviderConfig {
    const raw = (cfg ?? {}) as Record<string, unknown>;
    let credentialRef = typeof raw.credentialRef === 'string' ? raw.credentialRef : undefined;

    const plaintextSecret = raw.apiKey ?? raw.secret;
    if (plaintextSecret !== undefined && plaintextSecret !== null && plaintextSecret !== '' && !credentialRef) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        'Provider 配置不允许携带明文 apiKey/secret，请使用 addProviderWithSecret(cfg, secret) 经 Vault 转为 credentialRef',
        { retryable: false },
      );
    }

    const cleanInput: Record<string, unknown> = { ...raw };
    delete cleanInput.apiKey;
    delete cleanInput.secret;
    if (credentialRef !== undefined) cleanInput.credentialRef = credentialRef;

    const parsed = ProviderConfigSchema.safeParse(cleanInput);
    if (!parsed.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Provider 配置校验失败: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`, {
        retryable: false,
      });
    }
    const normalized = normalizeProviderConfig(parsed.data);
    this.configs.set(normalized.providerId, normalized);
    this.circuits.delete(normalized.providerId);
    this.emitEvent('provider.added', { providerId: normalized.providerId, type: normalized.type });
    return this.cloneConfig(normalized);
  }

  async addProviderWithSecret(
    cfg: ProviderConfig | Record<string, unknown>,
    secret: unknown,
  ): Promise<NormalizedProviderConfig & { hasCredential: boolean }> {
    if (!this.vault || typeof this.vault.putSecret !== 'function') {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Vault 未注入，无法安全存储 Provider 凭据', {
        retryable: false,
      });
    }
    const raw = (cfg ?? {}) as Record<string, unknown>;
    const label = typeof raw.providerId === 'string' ? raw.providerId : undefined;
    const requestedRef = typeof raw.credentialRef === 'string' ? raw.credentialRef : undefined;
    const putRes = await this.vault.putSecret(secret, {
      ...(label ? { label } : {}),
      ...(requestedRef ? { credentialRef: requestedRef } : {}),
    });
    const credentialRef =
      typeof putRes === 'string'
        ? putRes
        : putRes && typeof putRes === 'object' && typeof (putRes as Record<string, unknown>).credentialRef === 'string'
          ? ((putRes as Record<string, unknown>).credentialRef as string)
          : undefined;
    if (!credentialRef) {
      throw new PigException('PIG_INTERNAL', 'Vault.putSecret 未返回有效的 credentialRef', { retryable: false });
    }
    const cleanInput: Record<string, unknown> = { ...raw, credentialRef };
    delete cleanInput.apiKey;
    delete cleanInput.secret;
    const added = this.addProvider(cleanInput as ProviderConfig);
    const sanitized = this.listProviders().find((p) => p.providerId === added.providerId);
    return sanitized ?? { ...added, hasCredential: Boolean(credentialRef) };
  }

  removeProvider(providerId: string): boolean {
    this.circuits.delete(providerId);
    this.health.delete(providerId);
    const existed = this.configs.delete(providerId);
    if (existed) this.emitEvent('provider.removed', { providerId });
    return existed;
  }

  listProviders(): Array<NormalizedProviderConfig & { hasCredential: boolean; usage?: ProviderUsageRow; tokenUsage?: ProviderUsageRow }> {
    const out: Array<NormalizedProviderConfig & { hasCredential: boolean; usage?: ProviderUsageRow; tokenUsage?: ProviderUsageRow }> = [];
    for (const cfg of this.configs.values()) {
      const copy = this.cloneConfig(cfg);
      if (copy.headers) {
        const redactedHeaders: Record<string, string> = {};
        for (const [k, v] of Object.entries(copy.headers)) {
          redactedHeaders[k] = isSensitiveHeader(k) ? '[REDACTED]' : v;
        }
        copy.headers = redactedHeaders;
      }
      const usage = this.getUsageSummary({ providerId: cfg.providerId });
      out.push({ ...copy, hasCredential: Boolean(copy.credentialRef), usage, tokenUsage: usage });
    }
    return out;
  }

  updateHealth(providerId: string, ok: boolean, reason?: string): void {
    const entry: HealthEntry = { ok };
    if (reason !== undefined) entry.reason = redactText(reason, collectHeaderSecrets(this.configs.get(providerId)?.headers));
    this.health.set(providerId, entry);
    if (ok) {
      this.circuits.delete(providerId);
    }
    this.emitEvent('provider.health', { providerId, ok });
  }

  resolveDeployment(cfg: { baseUrl: string; deployment?: Deployment; isOwnedEndpoint?: boolean }): {
    deployment: Deployment;
    isOwnedNode: boolean;
    origin: string;
  } {
    return resolveDeploymentInfo(cfg, this.trustOptions());
  }

  async listTargets(): Promise<ProviderTarget[]> {
    const targets: ProviderTarget[] = [];
    const internetOffline = this.isInternetOffline();
    for (const cfg of this.configs.values()) {
      if (cfg.enabled === false) continue;
      const info = this.resolveDeployment(cfg);
      const isLocalOrLan = info.deployment === 'local' || info.deployment === 'lan';
      const models = this.modelsForList(cfg);
      const now = Date.now();
      const circuit = this.circuits.get(cfg.providerId);
      const circuitOpen = Boolean(circuit && circuit.until > now);
      const health = this.health.get(cfg.providerId);
      const offlineBlocked = internetOffline && !isLocalOrLan;
      const available = !circuitOpen && health?.ok !== false && !offlineBlocked;
      let reason: string | undefined;
      if (offlineBlocked) reason = 'internet_offline_wan_unreachable';
      else if (circuitOpen) reason = circuit?.reason ? `circuit_open: ${circuit.reason}` : 'circuit_open';
      else if (health && !health.ok) reason = health.reason ?? 'unhealthy';

      for (const m of models) {
        const t: ProviderTarget = {
          providerId: cfg.providerId,
          modelId: m.id,
          deployment: info.deployment,
          origin: info.origin,
          baseUrl: cfg.baseUrl,
          contextWindowTokens: m.contextWindowTokens,
          available,
          isOwnedNode: info.isOwnedNode,
        };
        if (reason !== undefined) t.reason = reason;
        targets.push(t);
      }
    }
    return targets;
  }

  async resolveTarget(
    opts: { providerId?: string; modelId?: string; dataFlow?: DataFlowClass; preferOwned?: boolean } = {},
  ): Promise<ProviderTarget> {
    const candidates = this.collectCandidates(opts);
    return candidates[0]!.target;
  }

  async probeProvider(providerId: string, timeoutMs?: number): Promise<ProviderProbeResult> {
    const cfg = this.configs.get(providerId);
    if (!cfg) return { ok: false, reason: 'provider_not_found' };
    const depInfo = this.resolveDeployment(cfg);
    if (this.isInternetOffline() && depInfo.deployment !== 'local' && depInfo.deployment !== 'lan') {
      return { ok: false, reason: 'internet_offline_wan_unreachable' };
    }

    const timeout = timeoutMs ?? (this.isInternetOffline() ? Math.min(cfg.timeoutMs || 5000, 3000) : Math.min(cfg.timeoutMs || 5000, 10_000));
    const headerSecrets = collectHeaderSecrets(cfg.headers);
    const secrets = [...headerSecrets];
    let apiKey: string | undefined;
    try {
      const cred = await this.resolveCredential(cfg);
      apiKey = cred.apiKey;
      secrets.push(...cred.secretStrings);
    } catch {
      // Probe still runs without auth to test reachability.
    }

    const base = cfg.baseUrl.replace(/\/+$/, '');
    const urls: string[] = [];
    if (cfg.type === 'anthropic') {
      urls.push(base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`);
    } else {
      if (base.endsWith('/models')) urls.push(base);
      else {
        urls.push(`${base}/models`);
        if (!base.endsWith('/v1')) urls.push(`${base}/v1/models`);
      }
    }

    const headers: Record<string, string> = { ...(cfg.headers ?? {}) };
    if (cfg.type === 'anthropic') {
      headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
      if (apiKey) headers['x-api-key'] = apiKey;
    } else if (apiKey && !headers.Authorization) {
      headers.Authorization = `Bearer ${apiKey}`;
    }

    for (const url of urls) {
      try {
        const res = await this.fetchFn(url, {
          method: 'GET',
          headers,
          signal: AbortSignal.timeout(timeout),
        });
        if (res.status === 401 || res.status === 403) {
          this.health.set(providerId, { ok: true, authWarning: true });
          return { ok: true, reason: 'endpoint_reachable_auth_issue', authWarning: true };
        }
        if (res.ok) {
          this.health.set(providerId, { ok: true });
          this.circuits.delete(providerId);
          return { ok: true };
        }
        if (res.status === 404 && urls.length > 1 && url === urls[0]) {
          continue;
        }
        const reason = `HTTP ${res.status}`;
        this.health.set(providerId, { ok: false, reason });
        return { ok: false, reason: redactText(reason, secrets) };
      } catch (err) {
        const reason = redactText(this.errorText(err), secrets);
        if (url === urls[urls.length - 1]) {
          this.health.set(providerId, { ok: false, reason });
          return { ok: false, reason };
        }
      }
    }
    return { ok: false, reason: 'unreachable' };
  }

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    if (req?.signal?.aborted) throw this.cancelledError();
    const candidates = this.collectCandidates({
      ...(req.providerId !== undefined ? { providerId: req.providerId } : {}),
      ...(req.modelId !== undefined ? { modelId: req.modelId } : {}),
      ...(req.dataFlow !== undefined ? { dataFlow: req.dataFlow } : {}),
      ...(req.preferOwned !== undefined ? { preferOwned: req.preferOwned } : {}),
      ...(req.optimizeCost !== undefined ? { optimizeCost: req.optimizeCost } : {}),
    });

    let lastCause: unknown;
    for (const { cfg, target } of candidates) {
      if (req.signal?.aborted) throw this.cancelledError();
      const secrets = collectHeaderSecrets(cfg.headers);
      let apiKey: string | undefined;
      try {
        const cred = await this.resolveCredential(cfg);
        apiKey = cred.apiKey;
        secrets.push(...cred.secretStrings);
      } catch (err) {
        this.markCircuitFailure(cfg.providerId, 'credential_resolve_failed');
        lastCause = err;
        continue;
      }

      const url = this.buildCompletionUrl(cfg);
      const headers = this.buildHeaders(cfg, apiKey, false);
      const body = this.buildRequestBody(cfg, target.modelId, req, false);
      const baseTimeoutMs = req.timeoutMs ?? (this.defaultTimeoutMs !== DEFAULT_TIMEOUT_MS ? this.defaultTimeoutMs : cfg.timeoutMs);
      const timeoutMs = this.isInternetOffline() ? Math.min(baseTimeoutMs, 5_000) : baseTimeoutMs;
      const signal = this.combineSignal(timeoutMs, req.signal);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw this.cancelledError();
        this.markCircuitFailure(cfg.providerId, redactText(this.errorText(err), secrets));
        lastCause = err;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const rawText = await this.safeBodyText(res);
        this.markCircuitFailure(cfg.providerId, `HTTP ${res.status}`);
        lastCause = new Error(`HTTP ${res.status}: ${redactText(rawText, secrets).slice(0, 120)}`);
        continue;
      }

      if (!res.ok) {
        const rawText = await this.safeBodyText(res);
        throw this.httpErrorException(res.status, rawText, secrets, cfg.providerId, target.modelId);
      }

      let data: any;
      try {
        data = await res.json();
      } catch (err) {
        this.markCircuitFailure(cfg.providerId, 'invalid_json_response');
        lastCause = err;
        continue;
      }

      this.recordSuccess(cfg.providerId);
      const content = this.extractOpenAIOrAnthropicText(cfg, data);
      const usage = this.extractUsage(data?.usage);
      const modelId = typeof data?.model === 'string' && data.model ? data.model : target.modelId;
      this.recordTokenUsage(cfg.providerId, modelId, usage);
      this.emitEvent('provider.completed', {
        providerId: cfg.providerId,
        modelId,
        deployment: target.deployment,
      });
      return {
        content,
        modelId,
        providerId: cfg.providerId,
        ...(usage ? { usage } : {}),
        deployment: target.deployment,
      };
    }

    throw makeModelUnavailableError(lastCause);
  }

  async *stream(req: CompleteRequest): AsyncGenerator<StreamChunk> {
    if (req?.signal?.aborted) throw this.cancelledError();
    const candidates = this.collectCandidates({
      ...(req.providerId !== undefined ? { providerId: req.providerId } : {}),
      ...(req.modelId !== undefined ? { modelId: req.modelId } : {}),
      ...(req.dataFlow !== undefined ? { dataFlow: req.dataFlow } : {}),
      ...(req.preferOwned !== undefined ? { preferOwned: req.preferOwned } : {}),
      ...(req.optimizeCost !== undefined ? { optimizeCost: req.optimizeCost } : {}),
    });

    let lastCause: unknown;
    for (const { cfg, target } of candidates) {
      if (req.signal?.aborted) throw this.cancelledError();
      const secrets = collectHeaderSecrets(cfg.headers);
      let apiKey: string | undefined;
      try {
        const cred = await this.resolveCredential(cfg);
        apiKey = cred.apiKey;
        secrets.push(...cred.secretStrings);
      } catch (err) {
        this.markCircuitFailure(cfg.providerId, 'credential_resolve_failed');
        lastCause = err;
        continue;
      }

      const url = this.buildCompletionUrl(cfg);
      const headers = this.buildHeaders(cfg, apiKey, true);
      const body = this.buildRequestBody(cfg, target.modelId, req, true);
      const baseTimeoutMs = req.timeoutMs ?? (this.defaultTimeoutMs !== DEFAULT_TIMEOUT_MS ? this.defaultTimeoutMs : cfg.timeoutMs);
      const timeoutMs = this.isInternetOffline() ? Math.min(baseTimeoutMs, 5_000) : baseTimeoutMs;
      const signal = this.combineSignal(timeoutMs, req.signal);

      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (req.signal?.aborted) throw this.cancelledError();
        this.markCircuitFailure(cfg.providerId, redactText(this.errorText(err), secrets));
        lastCause = err;
        continue;
      }

      if (res.status === 429 || res.status >= 500) {
        const rawText = await this.safeBodyText(res);
        this.markCircuitFailure(cfg.providerId, `HTTP ${res.status}`);
        lastCause = new Error(`HTTP ${res.status}: ${redactText(rawText, secrets).slice(0, 120)}`);
        continue;
      }

      if (!res.ok || !res.body) {
        const rawText = res.body ? await this.safeBodyText(res) : '';
        if (res.ok && !res.body) {
          this.markCircuitFailure(cfg.providerId, 'empty_stream_body');
          continue;
        }
        throw this.httpErrorException(res.status, rawText, secrets, cfg.providerId, target.modelId);
      }

      this.recordSuccess(cfg.providerId);
      let doneEmitted = false;
      let usageRecorded = false;
      let modelId = target.modelId;
      let lastUsage: Record<string, number> | undefined;
      const recordStreamUsage = () => {
        if (usageRecorded) return;
        usageRecorded = true;
        this.recordTokenUsage(cfg.providerId, modelId, lastUsage);
      };
      const emitDone = (): StreamChunk => {
        doneEmitted = true;
        recordStreamUsage();
        return {
          delta: '',
          done: true,
          modelId,
          ...(lastUsage ? { usage: lastUsage } : {}),
        };
      };

      const handleDataPayload = (payload: string): StreamChunk[] => {
        const trimmed = payload.trim();
        if (!trimmed) return [];
        if (trimmed === '[DONE]') {
          return doneEmitted ? [] : [emitDone()];
        }
        let json: any;
        try {
          json = JSON.parse(trimmed);
        } catch {
          return [];
        }
        if (json?.model && typeof json.model === 'string') modelId = json.model;
        const usage = this.extractUsage(json?.usage);
        if (usage) lastUsage = { ...(lastUsage ?? {}), ...usage };

        if (cfg.type === 'anthropic') {
          if (json?.type === 'content_block_delta' && typeof json?.delta?.text === 'string' && json.delta.text) {
            return [{ delta: json.delta.text }];
          }
          if (json?.type === 'message_stop' && !doneEmitted) {
            return [emitDone()];
          }
          return [];
        }

        const deltaContent = json?.choices?.[0]?.delta?.content;
        const out: StreamChunk[] = [];
        if (typeof deltaContent === 'string' && deltaContent.length > 0) {
          out.push({ delta: deltaContent });
        }
        return out;
      };

      const decoder = new TextDecoder();
      let buffer = '';
      const reader = res.body.getReader();

      try {
        while (true) {
          if (req.signal?.aborted) throw this.cancelledError();
          const { done, value } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });

          const blocks = buffer.split(/\r?\n\r?\n/);
          buffer = blocks.pop() ?? '';
          for (const block of blocks) {
            const dataPayload = this.extractSseData(block);
            if (dataPayload === null) continue;
            const chunks = handleDataPayload(dataPayload);
            for (const chunk of chunks) {
              yield chunk;
              if (chunk.done) {
                try { await reader.cancel(); } catch { /* ignore */ }
                return;
              }
            }
          }
        }

        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const block of buffer.split(/\r?\n\r?\n/)) {
            const dataPayload = this.extractSseData(block);
            if (dataPayload === null) continue;
            const chunks = handleDataPayload(dataPayload);
            for (const chunk of chunks) {
              yield chunk;
              if (chunk.done) return;
            }
          }
        }
      } catch (err) {
        if (req.signal?.aborted || (err instanceof PigException && err.code === 'PIG_CANCELLED')) {
          throw this.cancelledError();
        }
        throw new PigException('PIG_UPSTREAM_ERROR', `模型流式响应中断: ${redactText(this.errorText(err), secrets)}`, {
          retryable: true,
        });
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
        if (doneEmitted || lastUsage) recordStreamUsage();
      }

      if (!doneEmitted) {
        recordStreamUsage();
        yield {
          delta: '',
          done: true,
          modelId,
          ...(lastUsage ? { usage: lastUsage } : {}),
        };
      }
      this.emitEvent('provider.streamCompleted', { providerId: cfg.providerId, modelId, deployment: target.deployment });
      return;
    }

    throw makeModelUnavailableError(lastCause);
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  private cloneConfig(cfg: NormalizedProviderConfig): NormalizedProviderConfig {
    return {
      ...cfg,
      models: cfg.models.map((m) => ({ ...m })),
      ...(cfg.headers ? { headers: { ...cfg.headers } } : {}),
    };
  }

  private modelsForList(cfg: NormalizedProviderConfig): Array<{ id: string; contextWindowTokens: number }> {
    if (cfg.models.length > 0) {
      const sorted = [...cfg.models];
      if (cfg.defaultModel) {
        sorted.sort((a, b) => (a.id === cfg.defaultModel ? -1 : b.id === cfg.defaultModel ? 1 : 0));
      }
      return sorted;
    }
    if (cfg.defaultModel) {
      return [{ id: cfg.defaultModel, contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS }];
    }
    return [];
  }

  collectCandidates(opts: CollectCandidatesOptions = {}): ProviderCandidate[] {
    const base: CandidateInfo[] = [];
    const now = Date.now();
    const internetOffline = this.isInternetOffline();

    for (const cfg of this.configs.values()) {
      if (cfg.enabled === false) continue;
      if (opts.providerId !== undefined && cfg.providerId !== opts.providerId) continue;

      let modelId: string | undefined;
      let contextWindowTokens = DEFAULT_CONTEXT_WINDOW_TOKENS;
      if (opts.modelId !== undefined) {
        const found = cfg.models.find((m) => m.id === opts.modelId);
        if (found) {
          modelId = found.id;
          contextWindowTokens = found.contextWindowTokens;
        } else if (cfg.defaultModel === opts.modelId || cfg.models.length === 0 || opts.providerId !== undefined) {
          modelId = opts.modelId;
          contextWindowTokens = cfg.defaultModel === opts.modelId ? (cfg.models[0]?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS) : DEFAULT_CONTEXT_WINDOW_TOKENS;
        } else {
          continue;
        }
      } else {
        const first = cfg.defaultModel
          ? cfg.models.find((m) => m.id === cfg.defaultModel) ?? cfg.models[0]
          : cfg.models[0];
        modelId = cfg.defaultModel ?? first?.id;
        contextWindowTokens = first?.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS;
      }

      if (!modelId) continue;
      const info = this.resolveDeployment(cfg);
      const circuit = this.circuits.get(cfg.providerId);
      const circuitOpen = Boolean(circuit && circuit.until > now);
      const health = this.health.get(cfg.providerId);
      const isLocalOrLan = info.deployment === 'local' || info.deployment === 'lan';
      const offlineBlocked = internetOffline && !isLocalOrLan;
      const available = !circuitOpen && health?.ok !== false && !offlineBlocked;
      const reason = offlineBlocked
        ? 'internet_offline_wan_unreachable'
        : circuitOpen
        ? 'circuit_open'
        : health && !health.ok
          ? health.reason ?? 'unhealthy'
          : undefined;

      const target: ProviderTarget = {
        providerId: cfg.providerId,
        modelId,
        deployment: info.deployment,
        origin: info.origin,
        baseUrl: cfg.baseUrl,
        contextWindowTokens,
        available,
        isOwnedNode: info.isOwnedNode,
      };
      if (reason !== undefined) target.reason = reason;
      base.push({ target, cfg });
    }

    if (base.length === 0) {
      throw makeModelUnavailableError();
    }

    // In internet_offline, non-LAN/non-local public endpoints are immediately unavailable (never dialed for 60s).
    const reachableScope = internetOffline && !opts.includeUnavailable
      ? base.filter(({ target }) => target.deployment === 'local' || target.deployment === 'lan')
      : base;
    if (reachableScope.length === 0) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', MODEL_UNAVAILABLE_MESSAGE, {
        retryable: true,
        details: { reason: 'internet_offline_no_local_or_lan_provider', internetOffline: true },
      });
    }

    const dataFlowAllowed = reachableScope.filter(({ target, cfg }) =>
      isDataFlowAllowed(opts.dataFlow, {
        deployment: target.deployment,
        isOwnedNode: target.isOwnedNode,
        origin: target.origin,
        baseUrl: cfg.baseUrl,
        providerId: target.providerId,
      }),
    );

    if (dataFlowAllowed.length === 0) {
      throw new PigException(
        'PIG_FORBIDDEN',
        'DataFlow 策略不允许将数据发往外部云端或非自有受信节点（owned_nodes_only / dataFlow gate）',
        { retryable: false },
      );
    }

    const healthy = dataFlowAllowed.filter(({ target }) => target.available);
    if (healthy.length === 0) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', MODEL_UNAVAILABLE_MESSAGE, {
        retryable: true,
        details: { reason: internetOffline ? 'internet_offline_no_available_local_provider' : 'no_available_model_provider', internetOffline },
      });
    }

    // Daily token quota filter (skip exhausted providers so failover can pick another provider).
    const quotaHealthy = healthy.filter(({ target }) => !this.getProviderDailyQuotaStatus(target.providerId, target.modelId).exceeded);
    if (quotaHealthy.length === 0) {
      throw new PigException('PIG_RESOURCE_EXHAUSTED', '所有可用模型 Provider 均已达到配置的当日 token 配额上限', {
        retryable: true,
        details: { reason: 'provider_daily_token_quota_exceeded' },
      });
    }

    if (opts.preferOwned ?? this.preferOwnedDefault) {
      quotaHealthy.sort((a, b) =>
        internetOffline
          ? Number(b.target.deployment === 'local') - Number(a.target.deployment === 'local') ||
            Number(b.target.isOwnedNode) - Number(a.target.isOwnedNode)
          : Number(b.target.isOwnedNode) - Number(a.target.isOwnedNode),
      );
    }
    if (opts.optimizeCost === true) {
      // Explicit opt-in cost sort: known explicit unit prices first ascending; unknown-price providers ranked last (never guessed cheap).
      quotaHealthy.sort((a, b) => {
        const pa = this.unitPriceForRanking(a.target.providerId, a.target.modelId);
        const pb = this.unitPriceForRanking(b.target.providerId, b.target.modelId);
        if (pa === null && pb === null) return 0;
        if (pa === null) return 1;
        if (pb === null) return -1;
        return pa - pb;
      });
    }
    return quotaHealthy;
  }

  private markCircuitFailure(providerId: string, reason?: string): void {
    const safeReason = reason ? redactText(reason, collectHeaderSecrets(this.configs.get(providerId)?.headers)).slice(0, 200) : 'upstream_failure';
    const cooldown = this.isInternetOffline() ? Math.max(this.circuitCooldownMs, 15_000) : this.circuitCooldownMs;
    this.circuits.set(providerId, {
      until: Date.now() + cooldown,
      reason: safeReason,
    });
  }

  private recordSuccess(providerId: string): void {
    this.circuits.delete(providerId);
    this.health.set(providerId, { ok: true });
  }

  private async resolveCredential(cfg: NormalizedProviderConfig): Promise<{ apiKey?: string; secretStrings: string[] }> {
    if (!cfg.credentialRef || !this.vault) return { secretStrings: [] };
    const getter = this.vault.getSecret ?? this.vault.resolveSecret;
    if (typeof getter !== 'function') return { secretStrings: [] };
    const secret = await getter.call(this.vault, cfg.credentialRef);
    const secretStrings = collectSecretStrings(secret);
    if (typeof secret === 'string') {
      return secret ? { apiKey: secret, secretStrings } : { secretStrings };
    }
    if (secret && typeof secret === 'object') {
      const rec = secret as Record<string, unknown>;
      const candidate = rec.apiKey ?? rec.token ?? rec.password;
      if (typeof candidate === 'string' && candidate) {
        return { apiKey: candidate, secretStrings };
      }
    }
    return { secretStrings };
  }

  private buildCompletionUrl(cfg: NormalizedProviderConfig): string {
    const base = cfg.baseUrl.replace(/\/+$/, '');
    if (cfg.type === 'anthropic') {
      if (base.endsWith('/messages')) return base;
      if (base.endsWith('/v1')) return `${base}/messages`;
      return `${base}/v1/messages`;
    }
    if (base.endsWith('/chat/completions')) return base;
    if (base.endsWith('/v1')) return `${base}/chat/completions`;
    return `${base}/v1/chat/completions`;
  }

  private buildHeaders(cfg: NormalizedProviderConfig, apiKey: string | undefined, _isStream: boolean): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(cfg.headers ?? {}),
    };
    if (cfg.type === 'anthropic') {
      headers['anthropic-version'] = headers['anthropic-version'] ?? '2023-06-01';
      if (apiKey) headers['x-api-key'] = apiKey;
    } else if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return headers;
  }

  private buildRequestBody(
    cfg: NormalizedProviderConfig,
    modelId: string,
    req: CompleteRequest,
    isStream: boolean,
  ): Record<string, unknown> {
    if (cfg.type === 'anthropic') {
      const textOf = (c: CompleteRequest['messages'][number]['content']): string => {
        if (typeof c === 'string') return c;
        return c.filter((b) => b?.type === 'text' || typeof b?.text === 'string').map((b) => b.text ?? '').filter(Boolean).join('\n');
      };
      const toAnthropicContent = (content: CompleteRequest['messages'][number]['content']): unknown => {
        if (typeof content === 'string') return content;
        return content.map((block) => {
          if (block.type === 'text') return { type: 'text', text: block.text ?? '' };
          if (block.type === 'image_url') {
            const rawUrl = typeof block.image_url === 'string' ? block.image_url : block.image_url?.url;
            const url = typeof rawUrl === 'string' ? rawUrl : '';
            const m = /^data:([^;,]+);base64,(.+)$/i.exec(url);
            if (m) {
              return { type: 'image', source: { type: 'base64', media_type: m[1], data: m[2] } };
            }
            if (url.startsWith('http://') || url.startsWith('https://')) {
              return { type: 'image', source: { type: 'url', url } };
            }
            return { type: 'image', source: { type: 'base64', media_type: 'image/png', data: url } };
          }
          return block;
        });
      };
      const systemParts = req.messages.filter((m) => m.role === 'system').map((m) => textOf(m.content)).filter(Boolean);
      const messages = req.messages
        .filter((m) => m.role !== 'system')
        .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: toAnthropicContent(m.content) }));
      const body: Record<string, unknown> = {
        model: modelId,
        messages,
        max_tokens: req.maxTokens ?? 1024,
        stream: isStream,
      };
      if (systemParts.length > 0) body.system = systemParts.join('\n\n');
      if (req.temperature !== undefined) body.temperature = req.temperature;
      return body;
    }

    const body: Record<string, unknown> = {
      model: modelId,
      messages: req.messages,
      stream: isStream,
    };
    if (req.temperature !== undefined) body.temperature = req.temperature;
    if (req.maxTokens !== undefined) body.max_tokens = req.maxTokens;
    if (req.responseFormat !== undefined) body.response_format = req.responseFormat;
    return body;
  }

  private extractOpenAIOrAnthropicText(cfg: NormalizedProviderConfig, data: any): string {
    if (cfg.type === 'anthropic') {
      if (Array.isArray(data?.content)) {
        return data.content
          .filter((b: any) => b && typeof b.text === 'string')
          .map((b: any) => b.text)
          .join('');
      }
      return typeof data?.completion === 'string' ? data.completion : '';
    }
    const content = data?.choices?.[0]?.message?.content;
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part: any) => (typeof part === 'string' ? part : typeof part?.text === 'string' ? part.text : ''))
        .join('');
    }
    if (typeof data?.choices?.[0]?.text === 'string') return data.choices[0].text;
    return '';
  }

  private extractUsage(usage: unknown): Record<string, number> | undefined {
    if (!usage || typeof usage !== 'object') return undefined;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(usage as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    }
    return Object.keys(out).length > 0 ? out : undefined;
  }

  private extractSseData(block: string): string | null {
    const lines = block.split(/\r?\n/);
    const dataLines: string[] = [];
    for (const line of lines) {
      if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).replace(/^ /, ''));
      }
    }
    if (dataLines.length === 0) return null;
    return dataLines.join('\n');
  }

  private combineSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
    const timeoutSignal = AbortSignal.timeout(timeoutMs);
    if (!external) return timeoutSignal;
    return AbortSignal.any([timeoutSignal, external]);
  }

  private cancelledError(): PigException {
    return new PigException('PIG_CANCELLED', '模型请求已被外部信号取消', { retryable: false });
  }

  private httpErrorException(
    status: number,
    rawBody: string,
    secrets: string[],
    providerId: string,
    modelId: string,
  ): PigException {
    const cleanBody = redactText(rawBody, secrets).replace(/\s+/g, ' ').trim().slice(0, 200);
    const prefix =
      status === 401 || status === 403
        ? `上游模型服务认证失败（HTTP ${status}）`
        : status === 400
          ? `上游模型服务参数错误（HTTP ${status}）`
          : `上游模型服务返回错误（HTTP ${status}）`;
    const message = cleanBody ? `${prefix}: ${cleanBody}` : prefix;
    return new PigException('PIG_UPSTREAM_ERROR', message, {
      retryable: false,
      details: { providerId, modelId, status },
    });
  }

  private async safeBodyText(res: Response): Promise<string> {
    try {
      return await res.text();
    } catch {
      return '';
    }
  }

  private errorText(err: unknown): string {
    if (err instanceof Error) return err.message || err.name;
    if (typeof err === 'string') return err;
    return 'request_failed';
  }

  private emitEvent(type: string, payload: Record<string, unknown>): void {
    try {
      if (this.events && typeof this.events.publish === 'function') {
        void Promise.resolve(this.events.publish(type, payload)).catch(() => {});
      } else if (this.events && typeof this.events.emit === 'function') {
        this.events.emit(type, payload);
      }
    } catch {
      // Event reporting is best-effort and never blocks requests.
    }
  }
}
