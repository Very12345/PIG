/**
 * SearchCore — v1.3 §4.1 Search Core：跨源检索编排、去重与 RRF 排序、实时过滤。不写爬虫。
 *
 * 排序与打分说明（deliveryClass: official_core）：
 * - 内部使用标准 Reciprocal Rank Fusion：rrf = Σ 1 / (60 + rank)，rank 从 1 开始，跨源重复条目累加。
 * - 原始 RRF 值保留在 `metadata.rrfScore`（同时镜像到 `meta.rrfScore`）。
 * - 对外 `score` 为单调递增的归一化分：`1 - exp(-rrf * 61)`（单源第 1 名约 0.632，多源命中更接近 1，范围 (0, 1)）。
 */
import crypto from 'node:crypto';

export interface UnifiedSearchResult {
  id: string;
  source: 'knowledge' | 'memory' | 'connector';
  ref: string;
  title: string;
  snippet: string;
  score: number;
  versionId?: string;
  alsoFrom?: string[];
  metadata?: Record<string, unknown>;
  meta?: Record<string, unknown>;
}

export interface SearchConnectorChannel {
  sourceId: string;
  capabilityId?: string;
  search: (q: string, opts?: any) => Promise<any>;
}

/** 轻量启发式同义词/中英映射小表（非模型语义扩展，标注 heuristic）。 */
const QUERY_SYNONYMS: Record<string, string[]> = {
  'cold atom': ['冷原子', 'cold atoms'],
  '冷原子': ['cold atom', 'cold atoms'],
  physics: ['物理'],
  物理: ['physics'],
  math: ['数学', 'mathematics'],
  数学: ['math', 'mathematics'],
  schedule: ['课表', '课程表', '课程'],
  课表: ['schedule', '课程表', '课程'],
  课程: ['course', '课表'],
  homework: ['作业', 'assignment'],
  作业: ['homework', 'assignment'],
  assignment: ['作业', '作业布置'],
  exam: ['考试'],
  考试: ['exam'],
  library: ['图书馆'],
  图书馆: ['library'],
  note: ['笔记', 'notes'],
  笔记: ['note', 'notes'],
  deadline: ['截止', 'ddl'],
  ddl: ['deadline', '截止'],
  lecture: ['讲座'],
  讲座: ['lecture'],
  cs: ['计算机', 'computer science'],
};

export function expandQueryHeuristic(query: string): { expandedQuery: string; addedTerms: string[] } {
  const q = query.trim();
  const lower = q.toLowerCase();
  const added = new Set<string>();
  for (const [key, values] of Object.entries(QUERY_SYNONYMS)) {
    if (lower.includes(key.toLowerCase())) {
      for (const v of values) {
        if (!lower.includes(v.toLowerCase())) added.add(v);
      }
    }
  }
  const addedTerms = Array.from(added);
  return {
    expandedQuery: addedTerms.length > 0 ? `${q} ${addedTerms.join(' ')}` : q,
    addedTerms,
  };
}

function sha(s: string): string {
  return crypto.createHash('sha256').update(s, 'utf8').digest('hex');
}

function normalizeUrl(u: string): string {
  try {
    const url = new URL(u);
    url.protocol = url.protocol.toLowerCase();
    url.hostname = url.hostname.toLowerCase();
    url.hash = '';
    for (const key of Array.from(url.searchParams.keys())) {
      if (/^utm_/i.test(key) || /^(fbclid|gclid)$/i.test(key)) url.searchParams.delete(key);
    }
    url.pathname = url.pathname.replace(/\/+$/, '');
    return url.toString().replace(/\/$/, '');
  } catch {
    return u.trim().toLowerCase().replace(/\/$/, '');
  }
}

function asArrayPayload(list: any): any[] {
  if (Array.isArray(list)) return list;
  if (list && typeof list === 'object') {
    if ('ok' in list && list.ok === false) {
      const err: any = new Error(list.error?.code || 'connector search failed');
      throw err;
    }
    const out = list.output !== undefined ? list.output : list;
    if (Array.isArray(out)) return out;
    if (out && typeof out === 'object') {
      for (const k of ['items', 'results', 'courses', 'events', 'records']) {
        if (Array.isArray(out[k])) return out[k];
      }
    }
  }
  return [];
}

export class SearchCore {
  private dataCore?: any;
  private memory?: any;
  private connectorSearch: SearchConnectorChannel[];
  private explicitConnectorSearch: SearchConnectorChannel[];
  private connectorManager?: any;
  private gateway?: any;
  private capabilities?: any;
  private lastSourceRefreshMs = 0;
  private sourceRefreshIntervalMs = 500;
  private timeoutMs: number;
  private queryExpand: boolean;
  private defaultLimit: number;
  readonly deliveryClass = 'official_core';

  constructor(opts: {
    dataCore?: any;
    memory?: any;
    connectorSearch?: SearchConnectorChannel[];
    connectorManager?: any;
    gateway?: any;
    capabilities?: any;
    timeoutMs?: number;
    queryExpand?: boolean;
    defaultLimit?: number;
    sourceRefreshIntervalMs?: number;
  } = {}) {
    this.dataCore = opts.dataCore;
    this.memory = opts.memory;
    this.timeoutMs = opts.timeoutMs ?? 2000;
    this.queryExpand = Boolean(opts.queryExpand);
    this.defaultLimit = opts.defaultLimit ?? 20;
    this.connectorManager = opts.connectorManager;
    this.gateway = opts.gateway;
    this.capabilities = opts.capabilities ?? opts.connectorManager?.capabilities;
    this.sourceRefreshIntervalMs = opts.sourceRefreshIntervalMs ?? 0;

    this.explicitConnectorSearch = Array.isArray(opts.connectorSearch) ? [...opts.connectorSearch] : [];
    this.connectorSearch = [...this.explicitConnectorSearch];
    this.refreshSources(true);
  }

  setGateway(gateway: any, capabilities?: any): void {
    this.gateway = gateway;
    if (capabilities) this.capabilities = capabilities;
    this.refreshSources(true);
  }

  setConnectorManager(cm: any): void {
    this.connectorManager = cm;
    this.refreshSources(true);
  }

  private isGatewayCapability(capId: string): boolean {
    const caps = this.capabilities;
    if (caps && typeof caps.resolve === 'function') {
      try { if (caps.resolve(capId)) return true; } catch { /* ignore */ }
    }
    if (caps && typeof caps.list === 'function') {
      try { return (caps.list() || []).some((c: any) => c?.capabilityId === capId); } catch { return false; }
    }
    return true;
  }

  /** 动态重建 Connector 与官方 search 能力源（热装/插件启用后立即生效，按 sourceId/capabilityId 去重）。 */
  refreshSources(force = false): void {
    const now = Date.now();
    if (!force && now - this.lastSourceRefreshMs < this.sourceRefreshIntervalMs) return;
    this.lastSourceRefreshMs = now;
    const channels = [...this.explicitConnectorSearch];
    const knownIds = new Set(channels.map((c) => c.sourceId));
    const coveredCapIds = new Set<string>();
    for (const ch of channels) if (ch.capabilityId) coveredCapIds.add(ch.capabilityId);

    const cm = this.connectorManager;
    if (cm && typeof cm.listConnectors === 'function' && (typeof cm.executeOp === 'function' || typeof this.gateway?.invoke === 'function')) {
      let specs: any[] = [];
      try { specs = cm.listConnectors() || []; } catch { specs = []; }
      let descs: any[] = [];
      try { descs = cm.listCapabilityDescriptors?.() || []; } catch { descs = []; }
      for (const spec of specs) {
        const cid = spec?.connectorId;
        if (!cid || knownIds.has(cid)) continue;
        const ops = Array.isArray(spec.operations) ? spec.operations : [];
        if (!ops.some((o: any) => o?.opId === 'search')) continue;
        const desc = descs.find((d: any) => d?.connectorId === cid && d?.opId === 'search');
        const capId = String(desc?.capabilityId || `connector.${cid}.search`);
        knownIds.add(cid);
        coveredCapIds.add(capId);
        channels.push({
          sourceId: cid,
          capabilityId: capId,
          search: async (q: string, sOpts?: any) => {
            const input = { query: q, limit: sOpts?.limit ?? 20 };
            if (this.gateway && typeof this.gateway.invoke === 'function' && this.isGatewayCapability(capId)) {
              const out = await this.gateway.invoke(capId, input, {
                caller: sOpts?.caller,
                ...(sOpts?.signal ? { signal: sOpts.signal } : {}),
                ...(sOpts?.timeoutMs ? { timeoutMs: sOpts.timeoutMs } : {}),
              });
              return asArrayPayload(out);
            }
            const r = await cm.executeOp(cid, 'search', input, {
              ...(sOpts?.signal ? { signal: sOpts.signal } : {}),
              ...(sOpts?.caller !== undefined ? { caller: sOpts.caller } : {}),
            });
            return asArrayPayload(r);
          },
        });
      }
    }

    // 官方插件等注册进能力注册表的非 connector.* search 能力（如 mail.search、web.search）
    const capsList = (() => {
      try { return this.capabilities?.list?.() || this.gateway?.capabilities?.list?.() || []; } catch { return []; }
    })();
    for (const cap of capsList) {
      const capId = cap?.capabilityId;
      if (typeof capId !== 'string' || !/search/i.test(capId)) continue;
      if (cap.deliveryClass === 'test_fixture') continue;
      // 排除 SearchCore 自身/内部检索能力（search.query -> search.search 会造成联邦递归自调用）
      if (capId === 'data.search' || capId.startsWith('data.search.') || capId.startsWith('search.')) continue;
      if (capId.startsWith('connector.') || coveredCapIds.has(capId)) continue;
      if (knownIds.has(capId)) continue;
      if (typeof this.gateway?.invoke !== 'function') continue;
      knownIds.add(capId);
      coveredCapIds.add(capId);
      channels.push({
        sourceId: capId,
        capabilityId: capId,
        search: async (q: string, sOpts?: any) => {
          const out = await this.gateway.invoke(capId, { query: q, q, limit: sOpts?.limit ?? 20 }, {
            caller: sOpts?.caller,
            ...(sOpts?.signal ? { signal: sOpts.signal } : {}),
            ...(sOpts?.timeoutMs ? { timeoutMs: sOpts.timeoutMs } : {}),
          });
          return asArrayPayload(out);
        },
      });
    }

    this.connectorSearch = channels;
  }

  private async withTimeout<T>(p: Promise<T>, label: string, onTimeout?: () => void): Promise<T> {
    let timer: NodeJS.Timeout | undefined;
    // Ensure losing promise never becomes an unhandled rejection.
    void p.catch(() => {});
    const timeoutP = new Promise<never>((_, rej) => {
      timer = setTimeout(() => {
        try { onTimeout?.(); } catch { /* ignore abort errors */ }
        rej(new Error(`${label} timed out`));
      }, this.timeoutMs);
      timer.unref?.();
    });
    try {
      return await Promise.race([p, timeoutP]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /** Incremental runtime configuration; defaults match original values. */
  configure(opts: { sourceTimeoutMs?: number; defaultLimit?: number; queryExpandDefault?: boolean } = {}): void {
    if (typeof opts.sourceTimeoutMs === 'number' && Number.isFinite(opts.sourceTimeoutMs) && opts.sourceTimeoutMs > 0) {
      this.timeoutMs = opts.sourceTimeoutMs;
    }
    if (typeof opts.defaultLimit === 'number' && Number.isFinite(opts.defaultLimit) && opts.defaultLimit > 0) {
      this.defaultLimit = Math.floor(opts.defaultLimit);
    }
    if (typeof opts.queryExpandDefault === 'boolean') {
      this.queryExpand = opts.queryExpandDefault;
    }
  }

  getSettings(): { sourceTimeoutMs: number; defaultLimit: number; queryExpandDefault: boolean } {
    return { sourceTimeoutMs: this.timeoutMs, defaultLimit: this.defaultLimit, queryExpandDefault: this.queryExpand };
  }

  async search(opts: {
    query: string;
    sources?: string[];
    limit?: number;
    caller?: unknown;
    allowedPurposes?: string[];
    queryExpand?: boolean;
    includeConflicted?: boolean;
  }): Promise<{
    results: UnifiedSearchResult[];
    sourcesQueried: string[];
    failedSources: Array<{ source: string; reason: string }>;
    tookMs: number;
    expandedQuery?: string;
    deliveryClass?: string;
  }> {
    const t0 = Date.now();
    const doExpand = opts.queryExpand ?? this.queryExpand;
    const expansion = doExpand ? expandQueryHeuristic(opts.query) : { expandedQuery: opts.query, addedTerms: [] };
    const effectiveQuery = expansion.expandedQuery;

    this.refreshSources(false);
    const sources: string[] = opts.sources || (['knowledge', 'memory', ...(this.connectorSearch.length ? ['connector'] : [])] as string[]);
    const channels: Array<{ source: UnifiedSearchResult['source']; list: UnifiedSearchResult[] }> = [];
    const failedSources: Array<{ source: string; reason: string }> = [];
    const queriedSourceIds = new Set<string>();

    const tasks: Array<Promise<void>> = [];
    if (sources.includes('knowledge') && this.dataCore?.search) {
      queriedSourceIds.add('knowledge');
      const ac = new AbortController();
      tasks.push(this.withTimeout(
        Promise.resolve(this.dataCore.search({ query: effectiveQuery, caller: opts.caller, limit: 50, signal: ac.signal, ...(opts.includeConflicted !== undefined ? { includeConflicted: opts.includeConflicted } : {}) })),
        'knowledge',
        () => ac.abort(),
      )
        .then(res => {
          const arr = Array.isArray(res) ? res : (res?.results || res?.items || []);
          channels.push({
            source: 'knowledge',
            list: arr.map((r: any, i: number) => ({
              id: `k:${r.objectId || r.ref || i}:${r.versionId || ''}`,
              source: 'knowledge',
              ref: r.ref || r.objectRef || (r.objectId ? `pig://${r.namespace || 'knowledge'}/${r.objectId}` : String(r.id || i)),
              title: String(r.title || r.logicalPath || r.objectId || 'knowledge item'),
              snippet: String(r.snippet || r.text || r.body || ''),
              score: typeof r.score === 'number' ? r.score : 1,
              versionId: r.versionId || r.headVersionId,
              metadata: {
                objectId: r.objectId,
                namespace: r.namespace,
                ...(r.conflictStatus !== undefined ? { conflictStatus: r.conflictStatus } : {}),
                ...(r.conflict ? { conflict: true } : {}),
                ...(r.conflictWarning !== undefined ? { conflictWarning: r.conflictWarning } : {}),
                ...(r.stale_index ? { stale_index: true } : {}),
                ...((r.dataFlow ?? r.meta?.dataFlow ?? r.meta?.attrs?.dataFlow) !== undefined ? { dataFlow: r.dataFlow ?? r.meta?.dataFlow ?? r.meta?.attrs?.dataFlow } : {}),
              },
            })),
          });
        })
        .catch(e => { failedSources.push({ source: 'knowledge', reason: String(e?.message || e) }); }));
    }
    if (sources.includes('memory') && this.memory?.query) {
      queriedSourceIds.add('memory');
      const ac = new AbortController();
      tasks.push(this.withTimeout(
        this.memory.query({
          text: effectiveQuery,
          limit: 50,
          caller: opts.caller,
          allowedPurpose: opts.allowedPurposes?.[0],
          signal: ac.signal,
        }),
        'memory',
        () => ac.abort(),
      )
        .then(res => {
          const anyRes: any = res;
          const arr = Array.isArray(anyRes) ? anyRes : (anyRes?.items || anyRes?.results || []);
          channels.push({
            source: 'memory',
            list: arr.map((m: any) => {
              const body = String(m.body ?? m.summary ?? '');
              const isProv = m.maturity === 'provisional' || (m.maturity === undefined && m.sourceKind === 'inferred');
              return {
                id: `m:${m.memoryId}`,
                source: 'memory' as const,
                ref: m.objectRef || m.sourceObjectRef || `pig://memories/memory/${m.memoryId}@v${m.rev ?? 1}`,
                title: String(m.summary || body.slice(0, 40) || 'memory'),
                snippet: body,
                score: typeof m.score === 'number' ? m.score : 1,
                metadata: {
                  memoryId: m.memoryId,
                  maturity: m.maturity,
                  provisional: isProv,
                  label: isProv ? '[未确认假设]' : undefined,
                  ...(m.sourceKind ? { sourceKind: m.sourceKind } : {}),
                  ...(m.provenance !== undefined ? { provenance: m.provenance } : {}),
                },
              };
            }),
          });
        })
        .catch(e => { failedSources.push({ source: 'memory', reason: String(e?.message || e) }); }));
    }
    if (sources.includes('connector') || sources.some(s => !['knowledge', 'memory'].includes(s))) {
      for (const cs of this.connectorSearch) {
        const matchSource = sources.includes('connector')
          || sources.includes(cs.sourceId)
          || Boolean(cs.capabilityId && sources.includes(cs.capabilityId));
        if (!matchSource) continue;
        queriedSourceIds.add(cs.sourceId);
        const ac = new AbortController();
        tasks.push(this.withTimeout(
          Promise.resolve(cs.search(effectiveQuery, { limit: opts.limit ?? this.defaultLimit, caller: opts.caller, signal: ac.signal, timeoutMs: this.timeoutMs })),
          cs.sourceId,
          () => ac.abort(),
        )
          .then(listRaw => {
            const list = asArrayPayload(listRaw);
            channels.push({
              source: 'connector',
              list: list.map((r: any, i: number) => ({
                id: `c:${cs.sourceId}:${r.id || r.path || r.url || r.ref || i}`,
                source: 'connector',
                ref: r.url || r.ref || r.path || String(r.id || i),
                title: String(r.title || r.name || 'connector result'),
                snippet: String(r.snippet || r.summary || r.text || ''),
                score: typeof r.score === 'number' ? r.score : 1,
                metadata: { connectorId: cs.sourceId, untrustedContent: true, ...(r.path ? { path: r.path } : {}) },
              })),
            });
          })
          .catch(e => { failedSources.push({ source: cs.sourceId, reason: String(e?.message || e) }); }));
      }
    }

    await Promise.all(tasks);

    // 跨源去重合并（objectId / 规范化 URL / 标题+内容规范化指纹多别名映射到同一条目），RRF 累加合并来源
    const merged = new Map<string, UnifiedSearchResult & { _rrf: number }>();
    const aliasMap = new Map<string, UnifiedSearchResult & { _rrf: number }>();
    for (const ch of channels) {
      ch.list.forEach((item, idx) => {
        const keys = [`txt:${sha((item.title + '|' + item.snippet.slice(0, 80)).replace(/\s+/g, '').toLowerCase())}`];
        if (item.metadata?.objectId) keys.push(`obj:${item.metadata.objectId}`);
        if (/^https?:\/\//i.test(item.ref)) keys.push(`url:${normalizeUrl(item.ref)}`);
        const existing = keys.map(k => aliasMap.get(k)).find(Boolean);
        const rrf = 1 / (60 + idx + 1);
        if (existing) {
          existing._rrf += rrf;
          existing.score = existing._rrf;
          const from = existing.source as string;
          const others = new Set([...(existing.alsoFrom || [])]);
          if (from !== ch.source) others.add(ch.source);
          for (const a of (existing.alsoFrom || [])) others.add(a);
          existing.alsoFrom = Array.from(others);
          for (const k of keys) aliasMap.set(k, existing);
        } else {
          const entry = { ...item, score: rrf, _rrf: rrf };
          merged.set(keys[0], entry);
          for (const k of keys) aliasMap.set(k, entry);
        }
      });
    }
    const results = Array.from(merged.values())
      .sort((a, b) => b._rrf - a._rrf)
      .slice(0, opts.limit ?? this.defaultLimit)
      .map(({ _rrf, ...rest }) => {
        const normalizedScore = 1 - Math.exp(-_rrf * 61);
        return {
          ...rest,
          score: Number(normalizedScore.toFixed(6)),
          metadata: { ...(rest.metadata ?? {}), rrfScore: Number(_rrf.toFixed(8)) },
          meta: { ...(rest.meta ?? {}), rrfScore: Number(_rrf.toFixed(8)) },
        };
      });

    return {
      results,
      sourcesQueried: Array.from(queriedSourceIds),
      failedSources,
      tookMs: Date.now() - t0,
      ...(doExpand ? { expandedQuery: expansion.expandedQuery } : {}),
      deliveryClass: 'official_core',
    };
  }
}
