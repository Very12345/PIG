import { PigException } from '@pig/contract';
import {
  HlcClock,
  buildFtsQuery,
  canonicalJsonStringify,
  tokenizeForFts,
} from '@pig/storage';
import type { SqliteDb } from '@pig/storage';
import { genId } from './id.js';
import { MEMORY_MIGRATIONS } from './migrations.js';
import type {
  AuthorizeMemoryOpFn,
  EntityRecord,
  FeedbackInput,
  GraphQuery,
  GraphQueryResult,
  Maturity,
  MemoryDiff,
  MemoryEdge,
  MemoryItem,
  MemoryKind,
  MemoryOpRecord,
  MemoryProvenance,
  MemoryStatus,
  Polarity,
  ProposeCandidate,
  ProposeEdgeInput,
  ProposeContext,
  ProposeResult,
  QueryInput,
  ScoredMemoryItem,
  Sensitivity,
  SkillDraft,
  SkillIndexCard,
  SourceKind,
  SuppressionRule,
} from './types.js';
import {
  DORMANT_THRESHOLD,
  HALF_LIFE_DAYS,
  FUNCTIONAL_PREDICATES,
  ITEM_COLUMNS,
  MEMORY_KINDS,
  PROVISIONAL_DISCOUNT,
  SENSITIVE_NAMESPACE_RE,
  SOURCE_PRIORITY,
  SOURCE_KINDS,
  compareHlc,
  computeDecay,
  cosine,
  decodeVector,
  episodeIndependenceKey,
  hasExplicitNegativePolarity,
  hasExplicitPositivePolarity,
  hashHex,
  isBlacklistedCandidate,
  jaccard,
  neutralizePolarityText,
  normalizeEdge,
  normalizeText,
  patternKeyFor,
  rowToEdge,
  rowToItem,
  safeJsonParse,
  sameObjectValue,
  textTokens,
  utcDay,
  valueKeyOfEdge,
  validateOntologyPredicate,
} from './util.js';
import type { NormalizedEdge } from './util.js';

type MinimalHlc = { now(): string; observe?: (remote: string) => string };

export function renderMemoryBlock(item: MemoryItem): string {
  if (item.maturity === 'provisional') {
    const time = item.recordedAt || item.validFrom;
    return `[未确认假设] ${item.body}（来源：${item.sourceKind}，置信度：${item.confidence}，时间：${time}）`;
  }
  if (item.maturity === 'contested') {
    return `[冲突待裁决] ${item.body}`;
  }
  return item.body;
}

function clamp01(n: unknown, fallback: number): number {
  const v = Number(n);
  if (!Number.isFinite(v)) return fallback;
  return Math.min(1, Math.max(0, v));
}

function uniq<T>(arr: T[]): T[] {
  return [...new Set(arr.filter((x) => x !== undefined && x !== null))];
}

export class MemoryCore {
  readonly db: SqliteDb;
  private readonly raw: any;
  readonly nodeId: string;
  private readonly hlc: MinimalHlc;
  private readonly embedder?: (texts: string[]) => Promise<Float32Array[]>;
  private readonly embeddingModelIdOpt?: string;
  private readonly aclCheck?: (caller: any, item: any) => boolean | Promise<boolean>;
  private readonly logger?: any;
  requireVerifiedUserSource: boolean;
  enforcePermission: boolean;
  private readonly authorizeMemoryOp?: AuthorizeMemoryOpFn;
  private readonly extraPredicates: string[];
  private readonly extraEntityTypes: string[];
  provisionalDiscount: number = PROVISIONAL_DISCOUNT;
  preferenceHalfLifeDays: number = HALF_LIFE_DAYS.provisionalPreference;
  experienceHalfLifeDays: number = HALF_LIFE_DAYS.experience;
  defaultQueryLimit = 20;

  readonly skill: {
    listCandidates: (q?: { keywords?: string[]; contextSummary?: string; tags?: string[]; limit?: number } | string) => Array<SkillIndexCard & { score?: number }>;
    recordIndexCard: (card: SkillIndexCard) => SkillIndexCard;
    recordOutcome: (skillId: string, ok: boolean, meta?: Record<string, unknown>) => SkillIndexCard | null;
    buildDraft: (source: string[] | MemoryItem[], opts?: Partial<SkillDraft>) => SkillDraft;
    recordDraft: (draft: SkillDraft) => SkillIndexCard;
    createDraftCard: (source: string[] | MemoryItem[], opts?: Partial<SkillDraft>) => SkillIndexCard;
  };

  constructor(opts: {
    db: SqliteDb;
    nodeId?: string;
    hlc?: HlcClock;
    embedder?: (texts: string[]) => Promise<Float32Array[]>;
    embeddingModelId?: string;
    aclCheck?: (caller: any, item: any) => boolean | Promise<boolean>;
    logger?: any;
    requireVerifiedUserSource?: boolean;
    enforcePermission?: boolean;
    authorizeMemoryOp?: AuthorizeMemoryOpFn;
    allowedPredicates?: string[];
    allowedEntityTypes?: string[];
  }) {
    this.db = opts.db;
    this.raw = (opts.db as any).raw;
    this.nodeId = opts.nodeId ?? 'node_local';
    this.hlc = (opts.hlc as MinimalHlc) ?? new HlcClock(this.nodeId);
    this.embedder = opts.embedder;
    this.embeddingModelIdOpt = opts.embeddingModelId;
    this.aclCheck = opts.aclCheck;
    this.logger = opts.logger;
    this.requireVerifiedUserSource = opts.requireVerifiedUserSource === true;
    this.enforcePermission = opts.enforcePermission === true;
    this.authorizeMemoryOp = opts.authorizeMemoryOp;
    this.extraPredicates = Array.isArray(opts.allowedPredicates) ? opts.allowedPredicates.map((s) => String(s).toUpperCase()) : [];
    this.extraEntityTypes = Array.isArray(opts.allowedEntityTypes) ? opts.allowedEntityTypes.map(String) : [];
    this.db.migrate(MEMORY_MIGRATIONS);
    this.db.tx(() => {
      if (this.embeddingModelIdOpt) {
        this.kvSet('embeddingModelId', this.embeddingModelIdOpt);
      } else if (!this.kvGet('embeddingModelId')) {
        this.kvSet('embeddingModelId', 'default');
      }
    });
    this.skill = {
      listCandidates: (q) => this.skillListCandidates(q),
      recordIndexCard: (c) => this.recordSkillIndexCard(c),
      recordOutcome: (id, ok) => this.recordSkillOutcome(id, ok),
      buildDraft: (source, o) => this.buildSkillDraft(source, o),
      recordDraft: (d) => this.recordSkillDraft(d),
      createDraftCard: (source, o) => this.createSkillDraftCard(source, o),
    };
  }

  get embeddingModelId(): string {
    return this.embeddingModelIdOpt ?? this.kvGet('embeddingModelId') ?? 'default';
  }

  /** Incremental runtime tuning; defaults match the historical hardcoded constants. */
  configure(opts: {
    provisionalDiscount?: number;
    preferenceHalfLifeDays?: number;
    experienceHalfLifeDays?: number;
    defaultQueryLimit?: number;
    requireVerifiedUserSource?: boolean;
    enforcePermission?: boolean;
  } = {}): void {
    if (typeof opts.requireVerifiedUserSource === 'boolean') this.requireVerifiedUserSource = opts.requireVerifiedUserSource;
    if (typeof opts.enforcePermission === 'boolean') this.enforcePermission = opts.enforcePermission;
    if (typeof opts.provisionalDiscount === 'number' && Number.isFinite(opts.provisionalDiscount)) {
      this.provisionalDiscount = opts.provisionalDiscount;
    }
    if (typeof opts.preferenceHalfLifeDays === 'number' && Number.isFinite(opts.preferenceHalfLifeDays) && opts.preferenceHalfLifeDays > 0) {
      this.preferenceHalfLifeDays = opts.preferenceHalfLifeDays;
    }
    if (typeof opts.experienceHalfLifeDays === 'number' && Number.isFinite(opts.experienceHalfLifeDays) && opts.experienceHalfLifeDays > 0) {
      this.experienceHalfLifeDays = opts.experienceHalfLifeDays;
    }
    if (typeof opts.defaultQueryLimit === 'number' && Number.isFinite(opts.defaultQueryLimit) && opts.defaultQueryLimit > 0) {
      this.defaultQueryLimit = Math.floor(opts.defaultQueryLimit);
    }
  }

  private discountForMaturity(maturity: string): number {
    return maturity === 'provisional' ? this.provisionalDiscount : 1;
  }

  private decayForItem(kind: string, maturity: string, lastReinforcedAt: string, nowMs: number): number {
    if (kind !== 'preference' && kind !== 'experience') return computeDecay(kind, maturity, lastReinforcedAt, nowMs);
    const halfLife = kind === 'preference'
      ? (maturity === 'provisional' ? this.preferenceHalfLifeDays : HALF_LIFE_DAYS.confirmedPreference)
      : this.experienceHalfLifeDays;
    if (!Number.isFinite(halfLife) || halfLife <= 0) return 1;
    const ts = Date.parse(lastReinforcedAt);
    if (!Number.isFinite(ts)) return 1;
    const ageDays = Math.max(0, (nowMs - ts) / 86_400_000);
    return Math.pow(0.5, ageDays / halfLife);
  }

  private kvGet(key: string): string | null {
    const row = this.raw.prepare('SELECT value FROM kv_meta WHERE key=?').get(key) as any;
    return row ? String(row.value) : null;
  }

  private kvSet(key: string, value: string): void {
    this.raw
      .prepare('INSERT INTO kv_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
      .run(key, value);
  }

  private nextHlc(remoteHlc?: string): string {
    if (remoteHlc) {
      try {
        this.hlc.observe?.(remoteHlc);
      } catch {
        // ignore observe failure
      }
    }
    return this.hlc.now();
  }

  // ---------------------------------------------------------------------------
  // Row helpers
  // ---------------------------------------------------------------------------

  getItem(memoryId: string): MemoryItem | null {
    const row = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(memoryId);
    return row ? rowToItem(row) : null;
  }

  getEdge(memoryId: string): MemoryEdge | null {
    const row = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(memoryId);
    return row ? rowToEdge(row) : null;
  }

  private insertItemRow(item: MemoryItem): void {
    const placeholders = ITEM_COLUMNS.map(() => '?').join(', ');
    const values = [
      item.memoryId,
      item.namespace,
      item.kind,
      item.subjectType,
      item.subjectId,
      item.body,
      item.summary ?? null,
      item.maturity,
      item.status,
      item.sourceKind,
      item.confidence,
      item.validFrom,
      item.validTo ?? null,
      item.recordedAt,
      item.lastReinforcedAt,
      JSON.stringify(item.supersedes ?? []),
      item.conflictGroupId ?? null,
      item.sensitivity,
      item.scopeNamespace,
      item.rev,
      item.hlc,
      JSON.stringify(item.attrs ?? {}),
      JSON.stringify(item.provenance ?? {}),
      JSON.stringify(item.allowedPurposes ?? []),
      item.pendingEdges || item.attrs?.pending_edges ? 1 : 0,
    ];
    this.raw
      .prepare(`INSERT INTO memory_items (${ITEM_COLUMNS.join(', ')}) VALUES (${placeholders})`)
      .run(...values);
  }

  private updateItemRow(item: MemoryItem): void {
    this.raw
      .prepare(
        `UPDATE memory_items SET
          namespace=?, kind=?, subject_type=?, subject_id=?, body=?, summary=?, maturity=?, status=?, source_kind=?,
          confidence=?, valid_from=?, valid_to=?, recorded_at=?, last_reinforced_at=?, supersedes_json=?,
          conflict_group_id=?, sensitivity=?, scope_namespace=?, rev=?, hlc=?, attrs_json=?, provenance_json=?, allowed_purposes_json=?
          , pending_edges=?
        WHERE memory_id=?`,
      )
      .run(
        item.namespace,
        item.kind,
        item.subjectType,
        item.subjectId,
        item.body,
        item.summary ?? null,
        item.maturity,
        item.status,
        item.sourceKind,
        item.confidence,
        item.validFrom,
        item.validTo ?? null,
        item.recordedAt,
        item.lastReinforcedAt,
        JSON.stringify(item.supersedes ?? []),
        item.conflictGroupId ?? null,
        item.sensitivity,
        item.scopeNamespace,
        item.rev,
        item.hlc,
        JSON.stringify(item.attrs ?? {}),
        JSON.stringify(item.provenance ?? {}),
        JSON.stringify(item.allowedPurposes ?? []),
        item.pendingEdges || item.attrs?.pending_edges ? 1 : 0,
        item.memoryId,
      );
  }

  // ---------------------------------------------------------------------------
  // Actor / permission checks (P1-DMC-9)
  // ---------------------------------------------------------------------------

  private actorPrincipalType(actor: any): string {
    if (!actor || typeof actor !== 'object') return '';
    return String(actor.principalType ?? actor.type ?? actor.actorType ?? actor.caller?.principalType ?? actor.caller?.type ?? '').toLowerCase().trim();
  }

  private isNonUserCallerActor(actor: any, ctx?: { isAgentCaller?: unknown }): boolean {
    if (ctx?.isAgentCaller === true || actor?.isAgentCaller === true) return true;
    if (actor?.caller?.isAgentCaller === true) return true;
    return ['agent', 'plugin', 'tool', 'model'].includes(this.actorPrincipalType(actor));
  }

  private isTrustedLocalUserActor(actor: any): boolean {
    if (actor === undefined || actor === null) return true;
    if (typeof actor !== 'object') return false;
    if (this.isNonUserCallerActor(actor)) return false;
    if (actor.remote === true || actor.isRemote === true || actor.verifiedUser === false) return false;
    const pt = this.actorPrincipalType(actor);
    if (pt === 'user') return true;
    if (actor.isLocal === true && (actor.trusted === true || actor.verifiedUser === true || actor.isLocalUser === true)) return true;
    return false;
  }

  private checkAuthResult(res: unknown): { allowed: boolean; reason?: string } {
    if (res === true) return { allowed: true };
    if (res && typeof res === 'object' && (res as any).allowed === true) return { allowed: true };
    if (res && typeof res === 'object' && typeof (res as any).reason === 'string') return { allowed: false, reason: (res as any).reason };
    return { allowed: false };
  }

  private needsPermissionAuth(actor: unknown, permissionToken?: string): boolean {
    if (this.enforcePermission) return true;
    if (actor !== undefined && actor !== null && !this.isTrustedLocalUserActor(actor)) return true;
    // A permission token presented alongside an agent/non-local actor always requires policy verification.
    void permissionToken;
    return false;
  }

  private async authorizeOpAsync(operation: string, actor: unknown, permissionToken: string | undefined, item: MemoryItem | null, input?: unknown): Promise<void> {
    if (!this.needsPermissionAuth(actor, permissionToken)) return;
    if (!this.authorizeMemoryOp) {
      throw new PigException('PIG_FORBIDDEN', `memory operation ${operation} requires policy authorization (authorizeMemoryOp not configured)`);
    }
    const res = await this.authorizeMemoryOp({ operation, actorContext: actor, permissionToken, item, input });
    const verdict = this.checkAuthResult(res);
    if (!verdict.allowed) {
      throw new PigException('PIG_FORBIDDEN', `memory operation ${operation} denied: ${verdict.reason ?? 'unauthorized'}`);
    }
  }

  private authorizeOpSync(operation: string, actor: unknown, permissionToken: string | undefined, item: MemoryItem | null, input?: unknown): void {
    if (!this.needsPermissionAuth(actor, permissionToken)) return;
    if (!this.authorizeMemoryOp) {
      throw new PigException('PIG_FORBIDDEN', `memory operation ${operation} requires policy authorization (authorizeMemoryOp not configured)`);
    }
    const res = this.authorizeMemoryOp({ operation, actorContext: actor, permissionToken, item, input });
    if (res && typeof (res as Promise<unknown>).then === 'function') {
      throw new PigException('PIG_FORBIDDEN', `authorizeMemoryOp must return synchronously for ${operation}`);
    }
    const verdict = this.checkAuthResult(res);
    if (!verdict.allowed) {
      throw new PigException('PIG_FORBIDDEN', `memory operation ${operation} denied: ${verdict.reason ?? 'unauthorized'}`);
    }
  }

  private upsertEdge(edge: MemoryEdge): void {
    this.raw
      .prepare(
        `INSERT INTO memory_edges (memory_id, subject_entity_id, predicate, object_entity_id, object_literal, polarity, qualifiers_json, strength)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET
           subject_entity_id=excluded.subject_entity_id,
           predicate=excluded.predicate,
           object_entity_id=excluded.object_entity_id,
           object_literal=excluded.object_literal,
           polarity=excluded.polarity,
           qualifiers_json=excluded.qualifiers_json,
           strength=excluded.strength`,
      )
      .run(
        edge.memoryId,
        edge.subjectEntityId,
        edge.predicate,
        edge.objectEntityId ?? null,
        edge.objectLiteral ?? null,
        edge.polarity ?? 'positive',
        edge.qualifiersJson ?? (edge.qualifiers ? JSON.stringify(edge.qualifiers) : null),
        edge.strength ?? null,
      );
  }

  private syncFts(memoryId: string, body: string, tombstoned = false): void {
    this.raw.prepare('DELETE FROM memory_fts WHERE memory_id=?').run(memoryId);
    if (!tombstoned) {
      this.raw.prepare('INSERT INTO memory_fts (memory_id, tokenized) VALUES (?, ?)').run(memoryId, tokenizeForFts(body));
    }
  }

  private upsertVector(memoryId: string, vec: Float32Array, rev: number): void {
    const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
    this.raw
      .prepare(
        `INSERT INTO memory_vectors (memory_id, model_id, dim, vec, rev) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(memory_id) DO UPDATE SET model_id=excluded.model_id, dim=excluded.dim, vec=excluded.vec, rev=excluded.rev`,
      )
      .run(memoryId, this.embeddingModelId, vec.length, buf, rev);
  }

  private latestOpIdForMemory(memoryId: string): string | null {
    const row = this.raw.prepare('SELECT op_id FROM memory_ops WHERE memory_id=? ORDER BY seq DESC LIMIT 1').get(memoryId) as any;
    return row ? String(row.op_id) : null;
  }

  private writeOp(args: {
    batchId: string | null;
    memoryId: string;
    opType: string;
    payload: Record<string, unknown>;
    causalDeps?: string[];
    opId?: string;
    hlc?: string;
    createdAt?: string;
  }): MemoryOpRecord {
    const opId = args.opId ?? genId('op');
    const hlc = args.hlc ?? this.nextHlc();
    const createdAt = args.createdAt ?? new Date().toISOString();
    const deps = args.causalDeps ?? (() => {
      const prev = this.latestOpIdForMemory(args.memoryId);
      return prev ? [prev] : [];
    })();
    const payloadJson = canonicalJsonStringify(args.payload ?? {});
    this.raw
      .prepare(
        `INSERT INTO memory_ops (op_id, batch_id, memory_id, op_type, payload_json, causal_deps_json, hlc, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(opId, args.batchId ?? null, args.memoryId, args.opType, payloadJson, JSON.stringify(deps), hlc, createdAt);
    const seqRow = this.raw.prepare('SELECT seq FROM memory_ops WHERE op_id=?').get(opId) as any;
    return {
      seq: seqRow ? Number(seqRow.seq) : undefined,
      opId,
      batchId: args.batchId ?? null,
      memoryId: args.memoryId,
      opType: args.opType,
      payload: args.payload,
      payloadJson,
      causalDeps: deps,
      hlc,
      createdAt,
    };
  }

  private mergeDiff(batchId: string, patch: Partial<MemoryDiff>): void {
    const row = this.raw.prepare('SELECT diff_json FROM memory_diffs WHERE batch_id=?').get(batchId) as any;
    const cur: MemoryDiff = row
      ? safeJsonParse<MemoryDiff>(row.diff_json, { adds: [], reinforces: [], supersedes: [], skipped: [] })
      : { adds: [], reinforces: [], supersedes: [], skipped: [] };
    cur.adds = [...(cur.adds ?? [])];
    cur.reinforces = [...(cur.reinforces ?? [])];
    cur.supersedes = [...(cur.supersedes ?? [])];
    cur.skipped = [...(cur.skipped ?? [])];
    if (patch.adds?.length) cur.adds = uniq([...cur.adds, ...patch.adds]);
    if (patch.reinforces?.length) cur.reinforces = uniq([...cur.reinforces, ...patch.reinforces]);
    if (patch.supersedes?.length) {
      for (const s of patch.supersedes) {
        if (!cur.supersedes.some((x: any) => x?.from === s.from && x?.to === s.to)) cur.supersedes.push(s);
      }
    }
    if (patch.skipped?.length) cur.skipped.push(...patch.skipped);
    this.raw
      .prepare(
        `INSERT INTO memory_diffs (batch_id, created_at, diff_json) VALUES (?, ?, ?)
         ON CONFLICT(batch_id) DO UPDATE SET diff_json=excluded.diff_json`,
      )
      .run(batchId, new Date().toISOString(), JSON.stringify(cur));
  }

  getDiff(batchId: string): MemoryDiff | null {
    const row = this.raw.prepare('SELECT diff_json FROM memory_diffs WHERE batch_id=?').get(batchId) as any;
    return row ? safeJsonParse<MemoryDiff>(row.diff_json, { adds: [], reinforces: [], supersedes: [], skipped: [] }) : null;
  }

  // ---------------------------------------------------------------------------
  // Propose
  // ---------------------------------------------------------------------------

  private recordSkip(diffBatchId: string, reasonCode: string, auditNoContent = false): ProposeResult {
    if (auditNoContent) {
      this.db.tx(() => {
        const count = Number(this.kvGet('blacklist_blocked_count') ?? '0') + 1;
        this.kvSet('blacklist_blocked_count', String(count));
        this.mergeDiff(diffBatchId, { skipped: [{ reason_code: reasonCode, reason: reasonCode }] });
      });
      this.logger?.warn?.({ event: reasonCode, reason_code: reasonCode, countOnly: true }, 'provisional proposal blocked');
    } else {
      this.db.tx(() => {
        this.mergeDiff(diffBatchId, { skipped: [{ reason_code: reasonCode, reason: reasonCode }] });
      });
    }
    return { status: 'skipped', reason_code: reasonCode, diffBatchId };
  }

  private computePatternAndKeys(subjectId: string, edge: NormalizedEdge | null, body: string, attrs: Record<string, unknown>, slotKey?: string) {
    const patternKey = patternKeyFor(subjectId, edge, body, attrs, slotKey);
    const valueKey = edge ? valueKeyOfEdge(edge) : '';
    const edgePrefix = edge ? `${edge.subjectEntityId}|${edge.predicate}|` : '';
    const normBody = normalizeText(body);
    return { patternKey, valueKey, edgePrefix, normBody };
  }

  private findMatchingSuppressionRules(input: {
    subjectType: string;
    subjectId: string;
    edge: NormalizedEdge | null;
    body: string;
    patternKey: string;
    valueKey: string;
    edgePrefix: string;
    normBody: string;
  }): SuppressionRule[] {
    const rows = this.raw
      .prepare('SELECT * FROM suppression_rules WHERE subject_id=?')
      .all(input.subjectId) as any[];
    const nowMs = Date.now();
    const candTokens = textTokens(input.body);
    const isMeaningfulPredicate = Boolean(input.edge && input.edge.predicate !== 'RELATED_TO');
    const valNorm = input.edge ? (normalizeText(input.edge.objectLiteral ?? '') || (input.edge.objectEntityId ? normalizeText(input.edge.objectEntityId) : '')) : '';
    const matches: SuppressionRule[] = [];
    for (const r of rows) {
      if (r.expires_at != null && Number(r.expires_at) <= nowMs) continue;
      if (r.subject_type && r.subject_type !== input.subjectType && r.subject_type !== '*') continue;
      const pk = String(r.pattern_key);
      let hit = pk === input.patternKey;
      if (!hit && isMeaningfulPredicate && pk.startsWith(input.edgePrefix)) {
        const ruleVal = pk.slice(input.edgePrefix.length);
        if (ruleVal && ruleVal === input.valueKey) hit = true;
        else if (valNorm && ruleVal.includes(valNorm)) hit = true;
        else if (valNorm && input.valueKey === `e:${valNorm}` && ruleVal.includes(valNorm)) hit = true;
      }
      // Fallback cross-representation check: suppressed literal value appears in candidate body for same subject
      if (!hit && valNorm && valNorm.length >= 2 && input.normBody.includes(valNorm) && (pk.startsWith(input.edgePrefix) || pk.startsWith('text:') || pk.includes('|'))) {
        hit = true;
      }
      if (!hit && pk.startsWith('text:')) {
        const parts = pk.split('|');
        const storedNorm = parts[1] ?? '';
        if (storedNorm && input.normBody && (input.normBody.includes(storedNorm) || storedNorm.includes(input.normBody))) {
          hit = true;
        } else if (storedNorm) {
          const ruleTokens = textTokens(storedNorm);
          if (jaccard(ruleTokens, candTokens) >= 0.6) hit = true;
        }
      }
      if (hit) {
        matches.push({
          ruleId: String(r.rule_id),
          subjectType: String(r.subject_type),
          subjectId: String(r.subject_id),
          patternKey: pk,
          sourceEpisodeRef: r.source_episode_ref ?? null,
          expiresAt: r.expires_at ?? null,
        });
      }
    }
    return matches;
  }

  listSuppressionRules(opts?: { subjectId?: string; activeOnly?: boolean }): SuppressionRule[] {
    const rows = opts?.subjectId
      ? (this.raw.prepare('SELECT * FROM suppression_rules WHERE subject_id=? ORDER BY rowid').all(opts.subjectId) as any[])
      : (this.raw.prepare('SELECT * FROM suppression_rules ORDER BY rowid').all() as any[]);
    const nowMs = Date.now();
    return rows
      .filter((r) => (opts?.activeOnly ? r.expires_at == null || Number(r.expires_at) > nowMs : true))
      .map((r) => ({
        ruleId: String(r.rule_id),
        subjectType: String(r.subject_type),
        subjectId: String(r.subject_id),
        patternKey: String(r.pattern_key),
        sourceEpisodeRef: r.source_episode_ref ?? null,
        expiresAt: r.expires_at ?? null,
      }));
  }

  async propose(
    candidate: ProposeCandidate,
    ctx?: ProposeContext | any,
    permissionTokenArg?: string | Record<string, unknown>,
  ): Promise<ProposeResult> {
    const diffBatchId = candidate?.batchId ?? (ctx && typeof ctx === 'object' ? (ctx.batchId as string | undefined) : undefined) ?? genId('batch');
    if (!candidate || typeof candidate.body !== 'string' || candidate.body.trim().length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'propose requires non-empty body');
    }
    const context: ProposeContext =
      ctx && typeof ctx === 'object' && ('principalType' in ctx || 'actorType' in ctx || 'type' in ctx || ctx.isAgentCaller === true) && !('caller' in ctx) && !('actor' in ctx) && !('actorContext' in ctx)
        ? { ...ctx, caller: ctx }
        : (ctx ?? {});
    if (permissionTokenArg && typeof permissionTokenArg === 'object' && !context.actorContext) {
      context.actorContext = permissionTokenArg;
    }
    const actorCtx = context.actorContext ?? context.actor ?? context.caller;
    void context.permissionToken;
    void permissionTokenArg;

    const body = candidate.body.trim();
    const rawKind = candidate.kind ?? 'fact';
    const kind: MemoryKind = MEMORY_KINDS.includes(String(rawKind)) ? (rawKind as MemoryKind) : 'fact';
    let sourceKind: SourceKind = SOURCE_KINDS.includes(String(candidate.sourceKind ?? candidate.epistemic?.sourceKind))
      ? ((candidate.sourceKind ?? candidate.epistemic?.sourceKind) as SourceKind)
      : 'user_stated';

    let maturity: Maturity = candidate.maturity
      ?? (sourceKind === 'user_stated' || sourceKind === 'tool_derived' ? 'confirmed' : 'provisional');
    // Guardrail 1/5 + P1-DMC-9: real non-user caller (agent/plugin/tool/model or isAgentCaller)
    // can NEVER self-report user_stated -> confirmed/confidence=1. Force inferred + all 5 guardrails.
    const nonUserCaller = this.isNonUserCallerActor(actorCtx, context);
    let forcedByTrust = false;
    if (nonUserCaller && sourceKind === 'user_stated') {
      sourceKind = 'inferred';
      forcedByTrust = true;
      if (maturity !== 'contested') maturity = 'provisional';
    }
    if (sourceKind === 'user_stated' && this.requireVerifiedUserSource) {
      const verified = context.verifiedUserStated === true
        || (context.caller as any)?.verifiedUserStated === true
        || (context.actor as any)?.verifiedUserStated === true
        || (context.actorContext as any)?.verifiedUserStated === true;
      if (!verified) {
        sourceKind = 'inferred';
        forcedByTrust = true;
        if (maturity !== 'contested') maturity = 'provisional';
      }
    }
    const rawConfidence = sourceKind === 'user_stated'
      ? 1
      : clamp01(candidate.confidence ?? candidate.epistemic?.confidence, 0.6);
    const confidence = forcedByTrust ? Math.min(rawConfidence, 0.99) : rawConfidence;
    if (sourceKind === 'inferred' && maturity === 'confirmed') maturity = 'provisional';
    if (nonUserCaller && sourceKind === 'inferred' && maturity !== 'contested') maturity = 'provisional';

    const subjectType = String(candidate.subject?.type ?? candidate.subjectType ?? 'user');
    const subjectId = String(candidate.subject?.id ?? candidate.subjectId ?? 'user');
    const namespace = String(candidate.namespace ?? 'personal');
    const scopeNamespace = String(candidate.scopeNamespace ?? candidate.scope?.aclNamespace ?? namespace);
    const sensitivity: Sensitivity = (candidate.sensitivity ?? candidate.scope?.sensitivity ?? 'normal') as Sensitivity;
    const allowedPurposes = Array.isArray(candidate.allowedPurposes)
      ? candidate.allowedPurposes
      : Array.isArray(candidate.scope?.allowedPurposes)
        ? candidate.scope!.allowedPurposes!
        : [];

    // Guardrail 1a: sensitive blacklist hard reject (no raw text persisted/logged)
    const predicateHint = String(candidate.edge?.predicate ?? candidate.predicate ?? '');
    if (sourceKind === 'inferred' && isBlacklistedCandidate({
      kindRaw: rawKind,
      body,
      category: candidate.category ?? candidate.attrs?.category,
      tags: candidate.tags ?? candidate.attrs?.tags,
      attrs: candidate.attrs,
      predicate: predicateHint,
    })) {
      return this.recordSkip(diffBatchId, 'provisional_blacklist_blocked', true);
    }

    // Guardrail 1b: provisional cannot be restricted or in sensitive namespace
    if (maturity === 'provisional' && (
      sensitivity === 'restricted'
      || SENSITIVE_NAMESPACE_RE.test(namespace)
      || SENSITIVE_NAMESPACE_RE.test(scopeNamespace)
    )) {
      return this.recordSkip(diffBatchId, 'provisional_restricted_blocked');
    }

    const now = new Date().toISOString();
    const recordedAt = candidate.recordedAt ?? now;
    const lastReinforcedAt = candidate.lastReinforcedAt ?? candidate.recordedAt ?? now;
    const validFrom = candidate.validFrom ?? recordedAt;
    const validTo = candidate.validTo ?? null;
    const attrs: Record<string, unknown> = { ...(candidate.attrs ?? {}) };
    if (candidate.slotKey && attrs.slot === undefined) attrs.slot = candidate.slotKey;
    if (candidate.tags && attrs.tags === undefined) attrs.tags = candidate.tags;

    const provenance: MemoryProvenance = { ...(candidate.provenance ?? {}) };
    if (candidate.occurredAt) provenance.occurredAt = candidate.occurredAt;
    const episodeId = candidate.episodeId ?? context.episodeId ?? provenance.episodeId;
    const sessionIdRaw = candidate.provenance?.sessionId ?? candidate.sessionId ?? context.sessionId;
    if (sessionIdRaw !== undefined && sessionIdRaw !== null && String(sessionIdRaw) !== '') {
      provenance.sessionId = String(sessionIdRaw);
    }
    const provDay = utcDay(provenance.occurredAt ?? recordedAt);
    if (episodeId) {
      provenance.episodeId = String(episodeId);
      provenance.episodeIds = uniq([...(provenance.episodeIds ?? []), String(episodeId)]);
      provenance.episodeDays = {
        ...(provenance.episodeDays ?? {}),
        [String(episodeId)]: provDay,
      };
    }
    // Track independent origin source -> natural day for ADR-0005 >=3 independent episodes / >=2 days.
    const evidenceBySource: Record<string, string> = { ...(provenance.evidenceBySource ?? {}) };
    const sourceKey = provenance.sessionId
      ? `session:${provenance.sessionId}`
      : episodeId
        ? episodeIndependenceKey(String(episodeId))
        : `batch:${diffBatchId}`;
    if (!evidenceBySource[sourceKey]) evidenceBySource[sourceKey] = provDay;
    provenance.evidenceBySource = evidenceBySource;
    if (provenance.sessionId) {
      provenance.sourceSessionIds = uniq([...(provenance.sourceSessionIds ?? []), provenance.sessionId]);
    }

    let edge: NormalizedEdge | null = null;
    let ontologyRejected = false;
    try {
      edge = normalizeEdge(
        candidate.edge,
        subjectId,
        body,
        candidate.predicate,
        candidate.objectEntityId,
        candidate.objectLiteral,
        { extraPredicates: this.extraPredicates, extraEntityTypes: this.extraEntityTypes },
      );
    } catch (err) {
      edge = null;
      ontologyRejected = true;
      this.logger?.warn?.({ event: 'memory_ontology_rejected', error: String((err as Error)?.message ?? err) }, 'invalid edge rejected by ontology validation; stored body with pending_edges');
    }
    // Validate an explicit top-level predicate even when missing object value (no edge emitted).
    if (!edge && !ontologyRejected && candidate.predicate) {
      if (!validateOntologyPredicate(String(candidate.predicate).toUpperCase(), this.extraPredicates).success) ontologyRejected = true;
    }
    if (ontologyRejected) attrs.ontologyRejected = true;
    const hasEdge = edge !== null;
    if (!hasEdge) attrs.pending_edges = true;
    else delete attrs.pending_edges;
    const slotKey = candidate.slotKey;
    const keys = this.computePatternAndKeys(subjectId, edge, body, attrs, slotKey);

    // Guardrail 5: suppression rules (user_stated bypasses and clears matching rules)
    const matchedRules = this.findMatchingSuppressionRules({
      subjectType,
      subjectId,
      edge,
      body,
      ...keys,
    });
    if (matchedRules.length > 0 && sourceKind !== 'user_stated') {
      return this.recordSkip(diffBatchId, 'suppressed_by_user');
    }

    // Embedding outside tx (fallback to BM25 on failure)
    let vec: Float32Array | null = null;
    let embeddingError: string | undefined;
    if (this.embedder) {
      try {
        const res = await this.embedder([body]);
        const v = res?.[0] as any;
        if (v instanceof Float32Array) vec = v;
        else if (Array.isArray(v)) vec = new Float32Array(v);
      } catch (err) {
        embeddingError = String((err as Error)?.message ?? err);
        this.logger?.warn?.({ event: 'embedding_failed', error: embeddingError }, 'embedding degraded to BM25');
      }
    }

    // Find functional edge conflicts from SQL (subject_entity + predicate + active)
    const candidatesById = new Map<string, { item: MemoryItem; edge: MemoryEdge | null }>();
    const loadPair = (row: any) => {
      const item = rowToItem(row);
      const erow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(item.memoryId);
      const er: MemoryEdge | null = erow ? rowToEdge(erow) : null;
      candidatesById.set(item.memoryId, { item, edge: er });
      return { item, edge: er };
    };

    const sameSubjRows = this.raw
      .prepare("SELECT * FROM memory_items WHERE subject_type=? AND subject_id=? AND status='active'")
      .all(subjectType, subjectId) as any[];
    const sameSubjPairs = sameSubjRows.map(loadPair);

    if (edge && edge.predicate !== 'RELATED_TO') {
      const frows = this.raw
        .prepare(
          "SELECT m.* FROM memory_edges e JOIN memory_items m ON e.memory_id=m.memory_id WHERE e.subject_entity_id=? AND e.predicate=? AND m.status='active'",
        )
        .all(edge.subjectEntityId, edge.predicate) as any[];
      for (const r of frows) if (!candidatesById.has(String(r.memory_id))) loadPair(r);
    }

    const explicitSupersedes = Array.isArray(candidate.supersedes) ? candidate.supersedes : [];
    for (const sid of explicitSupersedes) {
      if (candidatesById.has(sid)) continue;
      const row = this.raw.prepare("SELECT * FROM memory_items WHERE memory_id=? AND status='active'").get(sid);
      if (row) loadPair(row);
    }

    // Conflict vs near-neighbor classification
    const conflicts: Array<{ item: MemoryItem; edge: MemoryEdge | null }> = [];
    const nearNeighbors: Array<{ item: MemoryItem; edge: MemoryEdge | null; sim: number }> = [];
    const slotField = slotKey ?? (attrs.slot as string | undefined) ?? (attrs.key as string | undefined);

    for (const pair of candidatesById.values()) {
      const { item: old, edge: oe } = pair;
      if (explicitSupersedes.includes(old.memoryId)) {
        conflicts.push(pair);
        continue;
      }
      let isConflict = false;
      let isSameProposition = false;

      if (edge && oe && FUNCTIONAL_PREDICATES.has(edge.predicate) && oe.predicate === edge.predicate && oe.subjectEntityId === edge.subjectEntityId) {
        if (!sameObjectValue(edge, oe)) isConflict = true;
        else isSameProposition = true;
      } else if (slotField && old.attrs) {
        const oldSlot = (old.attrs.slot ?? old.attrs.key) as string | undefined;
        if (oldSlot === slotField) {
          const oldVal = JSON.stringify(old.attrs.value ?? oe?.objectLiteral ?? old.body);
          const newVal = JSON.stringify(attrs.value ?? edge?.objectLiteral ?? body);
          if (oldVal !== newVal) isConflict = true;
          else isSameProposition = true;
        }
      }

      // Same subject+predicate+value but flipped polarity = contradiction
      if (!isConflict && edge && oe && edge.predicate === oe.predicate && edge.predicate !== 'RELATED_TO' && sameObjectValue(edge, oe)) {
        const polA = edge.polarity === 'positive' ? 'positive' : edge.polarity === 'negative' ? 'negative' : null;
        const polB = oe.polarity === 'positive' ? 'positive' : oe.polarity === 'negative' ? 'negative' : null;
        if (polA && polB && polA !== polB) isConflict = true;
        else if (polA === polB || (!polA && !polB)) isSameProposition = true;
      }

      // Explicitly contradicted slot on non-functional same predicate handled above.
      if (isConflict) {
        conflicts.push(pair);
        continue;
      }

      // Near-neighbor detection (only among active, non-contested items of same subject)
      if (old.status === 'active' && old.maturity !== 'contested' && old.subjectType === subjectType && old.subjectId === subjectId) {
        const normNew = normalizeText(body);
        const normOld = normalizeText(old.body);
        let sim = 0;
        if (normNew && normOld && normNew === normOld) sim = 1;
        else {
          const jac = jaccard(textTokens(body), textTokens(old.body));
          sim = jac;
          if (this.embedder && vec) {
            const vrow = this.raw
              .prepare('SELECT vec FROM memory_vectors WHERE memory_id=? AND model_id=?')
              .get(old.memoryId, this.embeddingModelId) as any;
            const ovec = vrow ? decodeVector(vrow.vec) : null;
            if (ovec) {
              const c = cosine(vec, ovec);
              // 向量余弦 ≥0.9 且关键词也有重叠（语义一致）才合并；不同命题不强行合并
              if (c >= 0.9 && jac >= 0.4) sim = Math.max(sim, 0.86);
            }
          }
        }
        const isNearDuplicate =
          sim >= 0.88
          || Boolean(isSameProposition && edge && edge.predicate !== 'RELATED_TO');
        if (isNearDuplicate) {
          nearNeighbors.push({ item: old, edge: oe, sim });
        }
      }
    }

    // Reinforce near-neighbor (no new row)
    if (nearNeighbors.length > 0) {
      nearNeighbors.sort((a, b) => b.sim - a.sim);
      const targetId = nearNeighbors[0]!.item.memoryId;
      const resultItem = this.db.tx(() => {
        const freshRow = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(targetId);
        const before = rowToItem(freshRow);
        const newProv: MemoryProvenance = { ...(before.provenance ?? {}) };
        const sup = uniq([
          ...(newProv.supportingMemoryIds ?? []),
          ...(provenance.supportingMemoryIds ?? []),
          ...(candidate.provenance?.supportingMemoryIds ?? []),
        ]);
        if (sup.length) newProv.supportingMemoryIds = sup;
        const epIds = uniq([
          ...(newProv.episodeIds ?? []),
          ...(newProv.episodeId ? [newProv.episodeId] : []),
          ...(newProv.sourceEpisodeIds ?? []),
          ...(provenance.episodeIds ?? []),
          ...(provenance.episodeId ? [provenance.episodeId] : []),
          ...(provenance.sourceEpisodeIds ?? []),
        ]);
        if (epIds.length) newProv.episodeIds = epIds;
        const days: Record<string, string> = { ...(newProv.episodeDays ?? {}), ...(provenance.episodeDays ?? {}) };
        if (episodeId) days[String(episodeId)] = utcDay(provenance.occurredAt ?? recordedAt);
        newProv.episodeDays = days;
        newProv.evidenceBySource = { ...(newProv.evidenceBySource ?? {}), ...(provenance.evidenceBySource ?? {}) };
        newProv.sourceSessionIds = uniq([...(newProv.sourceSessionIds ?? []), ...(provenance.sourceSessionIds ?? [])]);
        if (!newProv.sessionId && provenance.sessionId) newProv.sessionId = provenance.sessionId;

        const next: MemoryItem = {
          ...before,
          lastReinforcedAt: candidate.lastReinforcedAt ? lastReinforcedAt : now,
          provenance: newProv,
          rev: before.rev + 1,
          hlc: this.nextHlc(),
        };

        this.writeOp({
          batchId: diffBatchId,
          memoryId: next.memoryId,
          opType: 'reinforce',
          payload: {
            before,
            after: {
              lastReinforcedAt: next.lastReinforcedAt,
              provenance: next.provenance,
              rev: next.rev,
            },
          },
        });

        // Evaluate auto promotion inside same tx (sync checks)
        this.applyAutoPromotionIfEligible(next, diffBatchId);
        this.updateItemRow(next);
        this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(next.rev, next.memoryId);
        if (vec) this.upsertVector(next.memoryId, vec, next.rev);
        this.syncFts(next.memoryId, next.body, next.status === 'tombstoned');
        this.mergeDiff(diffBatchId, { reinforces: [next.memoryId] });
        return next;
      });
      const out = resultItem;
      void embeddingError;
      return {
        status: 'committed',
        memoryId: targetId,
        diffBatchId,
        item: out,
        action: 'reinforce',
      };
    }

    // Conflict priority resolution
    const newPrio = SOURCE_PRIORITY[sourceKind] ?? 1;
    const toSupersede: Array<{ item: MemoryItem; edge: MemoryEdge | null }> = [];
    let sharedConflictGroupId: string | undefined = candidate.conflictGroupId;
    let markContested = maturity === 'contested';

    for (const oldPair of conflicts) {
      const old = oldPair.item;
      const oldPrio = SOURCE_PRIORITY[old.sourceKind] ?? 1;
      const oldProtected = old.maturity === 'confirmed' || old.sourceKind === 'user_stated';
      const canSupersede =
        sourceKind !== 'inferred'
        && !(maturity === 'provisional' && oldProtected)
        && (
          newPrio > oldPrio
          || (newPrio === oldPrio && (sourceKind === 'user_stated' || (maturity === 'confirmed' && old.maturity !== 'confirmed')))
          || (newPrio === oldPrio && sourceKind === 'tool_derived' && maturity === 'confirmed')
        );

      if (canSupersede) {
        toSupersede.push(oldPair);
      } else {
        markContested = true;
        if (!sharedConflictGroupId) sharedConflictGroupId = old.conflictGroupId ?? genId('cg');
        this.db.tx(() => {
          if (!old.conflictGroupId) {
            this.raw.prepare('UPDATE memory_items SET conflict_group_id=? WHERE memory_id=?').run(sharedConflictGroupId!, old.memoryId);
          }
        });
      }
    }
    if (markContested) maturity = 'contested';
    if (markContested && !sharedConflictGroupId) sharedConflictGroupId = genId('cg');

    const supersedesList = uniq([...explicitSupersedes.filter((id) => {
      const found = conflicts.find((c) => c.item.memoryId === id);
      return found ? toSupersede.some((t) => t.item.memoryId === id) : true;
    }), ...toSupersede.map((t) => t.item.memoryId)]);

    const memoryId = candidate.memoryId ?? genId('mem');
    const newItem: MemoryItem = {
      memoryId,
      namespace,
      kind,
      subjectType,
      subjectId,
      subject: { type: subjectType, id: subjectId },
      body,
      summary: candidate.summary,
      maturity,
      status: 'active',
      sourceKind,
      confidence,
      validFrom,
      validTo,
      recordedAt,
      lastReinforcedAt,
      supersedes: supersedesList,
      conflictGroupId: sharedConflictGroupId,
      sensitivity,
      scopeNamespace,
      rev: 1,
      hlc: this.nextHlc(),
      attrs,
      provenance,
      allowedPurposes: [...allowedPurposes],
      pendingEdges: !hasEdge,
      epistemic: { sourceKind, confidence },
      scope: { aclNamespace: scopeNamespace, sensitivity, allowedPurposes: [...allowedPurposes] },
    };

    this.db.tx(() => {
      this.insertItemRow(newItem);
      let edgeRow: MemoryEdge | null = null;
      if (edge) {
        edgeRow = {
          memoryId: newItem.memoryId,
          subjectEntityId: edge.subjectEntityId,
          predicate: edge.predicate,
          objectEntityId: edge.objectEntityId,
          objectLiteral: edge.objectLiteral,
          polarity: edge.polarity,
          strength: edge.strength,
          qualifiersJson: edge.qualifiersJson,
        };
        this.upsertEdge(edgeRow);
        this.upsertEntityIfMissing(edge.subjectEntityId, edge.subjectEntityType ?? 'Entity', edge.subjectName ?? edge.subjectEntityId, namespace);
        if (edge.objectEntityId) {
          this.upsertEntityIfMissing(edge.objectEntityId, edge.objectEntityType ?? 'Entity', edge.objectName ?? edge.objectEntityId, namespace);
        }
      }
      this.syncFts(newItem.memoryId, newItem.body, false);
      if (vec) this.upsertVector(newItem.memoryId, vec, newItem.rev);

      this.writeOp({
        batchId: diffBatchId,
        memoryId: newItem.memoryId,
        opType: 'add',
        payload: { item: newItem, edge: edgeRow },
      });

      for (const oldPair of toSupersede) {
        const old = oldPair.item;
        const updatedOld: MemoryItem = {
          ...old,
          status: 'superseded',
          validTo: now,
          rev: old.rev + 1,
          hlc: this.nextHlc(),
        };
        this.updateItemRow(updatedOld);
        this.writeOp({
          batchId: diffBatchId,
          memoryId: old.memoryId,
          opType: 'supersede',
          payload: {
            memoryId: old.memoryId,
            supersededBy: newItem.memoryId,
            before: old,
            after: { status: 'superseded', validTo: now, rev: updatedOld.rev },
          },
        });
      }

      if (sourceKind === 'user_stated' && matchedRules.length > 0) {
        const del = this.raw.prepare('DELETE FROM suppression_rules WHERE rule_id=?');
        for (const r of matchedRules) del.run(r.ruleId);
      }

      this.mergeDiff(diffBatchId, {
        adds: [newItem.memoryId],
        supersedes: toSupersede.map((t) => ({
          from: t.item.memoryId,
          to: newItem.memoryId,
          memoryId: newItem.memoryId,
          supersededMemoryId: t.item.memoryId,
        })),
      });
    });

    void embeddingError;
    return {
      status: 'committed',
      memoryId: newItem.memoryId,
      diffBatchId,
      item: newItem,
      action: toSupersede.length > 0 ? 'supersede' : 'add',
    };
  }

  private upsertEntityIfMissing(entityId: string, entityType: string, canonicalName: string, namespace: string): void {
    this.raw
      .prepare(
        `INSERT INTO entities (entity_id, entity_type, canonical_name, namespace, identity_json)
         VALUES (?, ?, ?, ?, '{}') ON CONFLICT(entity_id) DO NOTHING`,
      )
      .run(entityId, entityType, canonicalName, namespace);
  }

  upsertEntity(entity: Partial<EntityRecord> & { entityId: string; canonicalName?: string }): EntityRecord {
    const entityType = entity.entityType ?? 'Entity';
    const canonicalName = entity.canonicalName ?? entity.entityId;
    const namespace = entity.namespace ?? 'personal';
    this.db.tx(() => {
      this.raw
        .prepare(
          `INSERT INTO entities (entity_id, entity_type, canonical_name, summary, merged_into, namespace, identity_json)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(entity_id) DO UPDATE SET
             entity_type=excluded.entity_type,
             canonical_name=excluded.canonical_name,
             summary=COALESCE(excluded.summary, entities.summary),
             merged_into=excluded.merged_into,
             identity_json=excluded.identity_json`,
        )
        .run(
          entity.entityId,
          entityType,
          canonicalName,
          entity.summary ?? null,
          entity.mergedInto ?? null,
          namespace,
          JSON.stringify(entity.identity ?? {}),
        );
    });
    return { ...entity, entityId: entity.entityId, entityType, canonicalName, namespace };
  }

  mergeEntities(sourceEntityId: string, targetEntityId: string): void {
    this.db.tx(() => {
      this.raw.prepare('UPDATE entities SET merged_into=? WHERE entity_id=?').run(targetEntityId, sourceEntityId);
    });
  }

  // ---------------------------------------------------------------------------
  // Auto-promotion (Guardrail 4)
  // ---------------------------------------------------------------------------

  private collectPromotionEvidence(item: MemoryItem): {
    eligible: boolean;
    episodeIds: string[];
    supportingMemoryIds: string[];
    distinctDays: number;
    evidenceBySource?: Record<string, string>;
  } {
    if (item.maturity !== 'provisional' || item.status !== 'active') {
      return { eligible: false, episodeIds: [], supportingMemoryIds: [], distinctDays: 0, evidenceBySource: {} };
    }
    if (isBlacklistedCandidate({ kindRaw: item.kind, body: item.body, attrs: item.attrs })) {
      return { eligible: false, episodeIds: [], supportingMemoryIds: [], distinctDays: 0, evidenceBySource: {} };
    }

    const relatedRows = this.raw
      .prepare("SELECT * FROM memory_items WHERE subject_type=? AND subject_id=? AND status='active'")
      .all(item.subjectType, item.subjectId) as any[];
    const itemTokens = textTokens(item.body);
    const myEdgeRow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(item.memoryId) as any;
    const myEdge = myEdgeRow ? rowToEdge(myEdgeRow) : null;

    const supportingIds = new Set<string>();
    const episodeSet = new Set<string>();
    const dayMap: Record<string, string> = {};
    const evidenceMap: Record<string, string> = {};

    const ingestItem = (it: MemoryItem, strong: boolean) => {
      if (!strong) return;
      supportingIds.add(it.memoryId);
      for (const s of it.provenance?.supportingMemoryIds ?? []) supportingIds.add(s);
      const prov = it.provenance ?? {};
      const eps = uniq([
        ...(prov.episodeIds ?? []),
        ...(prov.episodeId ? [prov.episodeId] : []),
        ...(prov.sourceEpisodeIds ?? []),
      ]);
      for (const ep of eps) {
        episodeSet.add(String(ep));
        if (!dayMap[String(ep)]) {
          const mapped = prov.episodeDays?.[String(ep)];
          dayMap[String(ep)] = mapped ?? utcDay(prov.occurredAt ?? it.recordedAt);
        }
      }
      for (const [ep, d] of Object.entries(prov.episodeDays ?? {})) {
        if (d && !dayMap[ep]) dayMap[ep] = d;
      }
      // Independent source dedup: sessionId when known (else stable episode/thread key or batch).
      const ebs = prov.evidenceBySource && typeof prov.evidenceBySource === 'object' ? prov.evidenceBySource : null;
      if (ebs && Object.keys(ebs).length > 0) {
        for (const [k, d] of Object.entries(ebs)) {
          if (k && d && !evidenceMap[k]) evidenceMap[k] = String(d);
        }
      } else if (prov.sessionId) {
        const k = `session:${prov.sessionId}`;
        if (!evidenceMap[k]) evidenceMap[k] = utcDay(prov.occurredAt ?? it.recordedAt);
      } else if (eps.length > 0) {
        for (const ep of eps) {
          const k = episodeIndependenceKey(String(ep));
          if (!evidenceMap[k]) evidenceMap[k] = dayMap[String(ep)] ?? utcDay(prov.occurredAt ?? it.recordedAt);
        }
      }
    };

    ingestItem(item, true);
    let counterexample = false;
    for (const r of relatedRows) {
      const other = rowToItem(r);
      if (other.memoryId === item.memoryId || other.maturity === 'contested') continue;
      const eRow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(other.memoryId) as any;
      const oEdge = eRow ? rowToEdge(eRow) : null;

      // Counterexample check: active opposite-semantics items (including provisional & pure body).
      let isCounter = false;
      if (myEdge && oEdge && myEdge.predicate !== 'RELATED_TO' && myEdge.predicate === oEdge.predicate && myEdge.subjectEntityId === oEdge.subjectEntityId) {
        if (myEdge.polarity === 'positive' && oEdge.polarity === 'negative' && sameObjectValue(myEdge, oEdge)) isCounter = true;
        if (oEdge.polarity === 'positive' && myEdge.polarity === 'negative' && sameObjectValue(myEdge, oEdge)) isCounter = true;
        if (FUNCTIONAL_PREDICATES.has(myEdge.predicate) && !sameObjectValue(myEdge, oEdge) && (myEdge.objectLiteral || myEdge.objectEntityId) && (oEdge.objectLiteral || oEdge.objectEntityId)) {
          isCounter = true;
        }
      }
      if (!isCounter && other.kind === item.kind && normalizeText(other.body) !== normalizeText(item.body)) {
        // Pure body (or weak/RELATED_TO edge): conservative polarity flip on the same neutralized topic.
        const topicA = neutralizePolarityText(item.body);
        const topicB = neutralizePolarityText(other.body);
        const sameTopic = Boolean(topicA && topicB && (topicA === topicB || (topicA.length >= 4 && topicB.includes(topicA)) || (topicB.length >= 4 && topicA.includes(topicB)) || jaccard(textTokens(topicA), textTokens(topicB)) >= 0.8));
        if (sameTopic) {
          const posA = hasExplicitPositivePolarity(item.body) || myEdge?.polarity === 'positive';
          const negA = hasExplicitNegativePolarity(item.body) || myEdge?.polarity === 'negative';
          const posB = hasExplicitPositivePolarity(other.body) || oEdge?.polarity === 'positive';
          const negB = hasExplicitNegativePolarity(other.body) || oEdge?.polarity === 'negative';
          if ((posA && negB && !negA) || (negA && !posA && posB)) isCounter = true;
        }
      }
      if (isCounter) {
        counterexample = true;
        continue;
      }

      let strong = false;
      if (myEdge && oEdge && myEdge.predicate !== 'RELATED_TO' && myEdge.predicate === oEdge.predicate) {
        if (myEdge.subjectEntityId === oEdge.subjectEntityId && sameObjectValue(myEdge, oEdge)) strong = true;
      }
      // Same conflictGroupId entries are mutually exclusive alternatives, never supporting evidence.
      if (item.conflictGroupId && other.conflictGroupId === item.conflictGroupId) strong = false;
      if (!strong) {
        const jac = jaccard(itemTokens, textTokens(other.body));
        const shareGroup = Boolean(item.conflictGroupId && other.conflictGroupId === item.conflictGroupId);
        if (!shareGroup && (jac >= 0.55 || normalizeText(other.body) === normalizeText(item.body))) strong = true;
      }
      ingestItem(other, strong);
    }

    const episodeIds = [...episodeSet].sort();
    const days = new Set(episodeIds.map((ep) => dayMap[ep]).filter(Boolean));
    const sourceKeys = Object.keys(evidenceMap);
    const sourceDays = new Set(sourceKeys.map((k) => evidenceMap[k]).filter(Boolean));
    // Fallback day set for legacy items without evidenceBySource
    const effectiveDays = sourceDays.size > 0 ? sourceDays : days;

    const eligible = sourceKeys.length >= 3 && effectiveDays.size >= 2 && !counterexample;
    void sourceKeys;
    return { eligible, episodeIds, supportingMemoryIds: [...supportingIds].filter((id) => id !== item.memoryId).sort(), distinctDays: effectiveDays.size, evidenceBySource: evidenceMap };
  }

  private applyAutoPromotionIfEligible(item: MemoryItem, batchId?: string | null): boolean {
    const ev = this.collectPromotionEvidence(item);
    if (!ev.eligible) return false;
    const prov: MemoryProvenance = {
      ...item.provenance,
      supportingMemoryIds: uniq([...(item.provenance.supportingMemoryIds ?? []), ...ev.supportingMemoryIds]),
      episodeIds: uniq([...(item.provenance.episodeIds ?? []), ...ev.episodeIds]),
      evidenceBySource: { ...(item.provenance.evidenceBySource ?? {}), ...(ev.evidenceBySource ?? {}) },
      promotedBy: 'auto_reinforcement',
    };
    item.maturity = 'confirmed';
    item.provenance = prov;
    item.rev += 1;
    item.hlc = this.nextHlc();
    this.writeOp({
      batchId: batchId ?? null,
      memoryId: item.memoryId,
      opType: 'promote',
      payload: {
        promotedBy: 'auto_reinforcement',
        after: { maturity: 'confirmed', provenance: prov, rev: item.rev },
      },
    });
    return true;
  }

  evaluatePromotion(memoryId: string): MemoryItem | null {
    const item = this.getItem(memoryId);
    if (!item) return null;
    return this.db.tx(() => {
      const promoted = this.applyAutoPromotionIfEligible(item);
      if (promoted) {
        this.updateItemRow(item);
        this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(item.rev, item.memoryId);
      }
      return item;
    });
  }

  // ---------------------------------------------------------------------------
  // Query & Core Slot
  // ---------------------------------------------------------------------------

  queryCoreSlot(opts?: {
    namespace?: string;
    scopeNamespace?: string;
    subjectType?: string;
    subjectId?: string;
    kinds?: string[];
    caller?: unknown;
    allowedPurpose?: string;
    limit?: number;
  }): MemoryItem[] {
    const where = [
      "maturity = 'confirmed'",
      "status = 'active'",
      "kind IN ('profile', 'preference', 'fact')",
    ];
    const params: any[] = [];
    if (opts?.namespace) { where.push('namespace=?'); params.push(opts.namespace); }
    if (opts?.scopeNamespace) { where.push('scope_namespace=?'); params.push(opts.scopeNamespace); }
    if (opts?.subjectType) { where.push('subject_type=?'); params.push(opts.subjectType); }
    if (opts?.subjectId) { where.push('subject_id=?'); params.push(opts.subjectId); }
    if (opts?.kinds?.length) {
      where.push(`kind IN (${opts.kinds.map(() => '?').join(',')})`);
      params.push(...opts.kinds);
    }
    const limit = opts?.limit && opts.limit > 0 ? opts.limit : 1000;
    const rows = this.raw
      .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY recorded_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
    let items = rows.map(rowToItem);
    const nowMs = Date.now();
    items = items.filter((it) => {
      if (Date.parse(it.validFrom) > nowMs) return false;
      if (it.validTo && Date.parse(it.validTo) <= nowMs) return false;
      if (opts?.allowedPurpose && it.allowedPurposes.length > 0 && !it.allowedPurposes.includes(opts.allowedPurpose)) return false;
      return true;
    });
    if (this.aclCheck) {
      items = items.filter((it) => {
        const r = this.aclCheck!(opts?.caller, it);
        return typeof r === 'boolean' ? r : false;
      });
    }
    return items;
  }

  private anchorMatchedMemoryIds(anchorEntityIds: string[]): Set<string> {
    const set = new Set<string>();
    if (!anchorEntityIds.length) return set;
    let frontier = new Set<string>(anchorEntityIds);
    const visited = new Set<string>(anchorEntityIds);
    for (let hop = 1; hop <= 2; hop++) {
      if (frontier.size === 0) break;
      const ids = [...frontier];
      const ph = ids.map(() => '?').join(',');
      const rows = this.raw
        .prepare(
          `SELECT e.memory_id, e.subject_entity_id, e.object_entity_id FROM memory_edges e
           JOIN memory_items m ON e.memory_id=m.memory_id
           WHERE m.status='active' AND e.predicate != 'RELATED_TO' AND (e.subject_entity_id IN (${ph}) OR e.object_entity_id IN (${ph}))`,
        )
        .all(...ids, ...ids) as any[];
      const next = new Set<string>();
      for (const r of rows) {
        set.add(String(r.memory_id));
        for (const nid of [r.subject_entity_id, r.object_entity_id]) {
          if (nid && !visited.has(String(nid))) {
            visited.add(String(nid));
            next.add(String(nid));
          }
        }
      }
      frontier = next;
    }
    return set;
  }

  async query(q: QueryInput = {}): Promise<ScoredMemoryItem[]> {
    if (q.slot === 'memory_core') {
      const base = this.queryCoreSlot({
        namespace: q.namespace,
        scopeNamespace: q.scopeNamespace,
        subjectType: q.subjectType ?? q.subject?.type,
        subjectId: q.subjectId ?? q.subject?.id,
        kinds: q.kinds,
        caller: q.caller,
        allowedPurpose: q.allowedPurpose,
        limit: q.limit ?? 1000,
      });
      const out: ScoredMemoryItem[] = [];
      const aclFn = q.aclCheck ?? this.aclCheck;
      for (const item of base) {
        if (aclFn) {
          const ok = await aclFn(q.caller, item);
          if (!ok) continue;
        }
        out.push({
          ...item,
          score: 1,
          scoreBreakdown: { rrf: 1, maturityDiscount: 1, decay: 1 },
          labelText: renderMemoryBlock(item),
        });
      }
      return out.slice(0, q.limit ?? base.length);
    }

    const text = String(q.text ?? q.query ?? '').trim();
    const nowMs = Date.now();
    const asOfMs = q.asOf ? Date.parse(q.asOf) : nowMs;
    const asOfIso = Number.isFinite(asOfMs) ? new Date(asOfMs).toISOString() : new Date(nowMs).toISOString();

    const where: string[] = [];
    const params: any[] = [];
    if (q.includeSuperseded) where.push("status IN ('active', 'superseded')");
    else where.push("status = 'active'");

    if (q.maturity) {
      const ms = Array.isArray(q.maturity) ? q.maturity : [q.maturity];
      where.push(`maturity IN (${ms.map(() => '?').join(',')})`);
      params.push(...ms);
    } else if (q.includeContested) {
      where.push("maturity IN ('confirmed', 'provisional', 'contested')");
    } else {
      where.push("maturity IN ('confirmed', 'provisional')");
    }
    if (q.kinds?.length) {
      where.push(`kind IN (${q.kinds.map(() => '?').join(',')})`);
      params.push(...q.kinds);
    }
    const st = q.subjectType ?? q.subject?.type;
    const sid = q.subjectId ?? q.subject?.id;
    if (st) { where.push('subject_type=?'); params.push(st); }
    if (sid) { where.push('subject_id=?'); params.push(sid); }
    if (q.namespace) { where.push('namespace=?'); params.push(q.namespace); }
    if (q.scopeNamespace) { where.push('scope_namespace=?'); params.push(q.scopeNamespace); }
    where.push('valid_from <= ?');
    params.push(asOfIso);
    where.push('(valid_to IS NULL OR valid_to > ?)');
    params.push(asOfIso);

    // 候选预筛（技术方案 §5.4：先 SQL/FTS 过滤出几百候选再算余弦，避免全表物化与全量向量 BLOB 扫描）
    const channelMode: 'hybrid' | 'bm25' | 'vector' = q.channels ?? 'hybrid';
    const useBm25 = channelMode !== 'vector';
    const useVector = channelMode !== 'bm25';
    const whereSql = where.join(' AND ');
    const bmIds: string[] = [];
    if (useBm25 && text) {
      const fq = buildFtsQuery(text);
      if (fq) {
        const brows = this.raw
          .prepare('SELECT memory_id, bm25(memory_fts) AS bm FROM memory_fts WHERE memory_fts MATCH ? ORDER BY bm LIMIT 50')
          .all(fq) as any[];
        for (const br of brows) bmIds.push(String(br.memory_id));
      }
    }

    const candidateIdSet = new Set<string>(bmIds);
    if (!text || (!useVector && channelMode === 'bm25')) {
      const recentLimit = Math.max(Number(q.limit ?? 50) * 4, 200);
      const recRows = this.raw
        .prepare(`SELECT memory_id FROM memory_items WHERE ${whereSql} ORDER BY recorded_at DESC LIMIT ?`)
        .all(...params, recentLimit) as any[];
      for (const r of recRows) candidateIdSet.add(String(r.memory_id));
    } else if (useVector && this.embedder) {
      const vecCandRows = this.raw
        .prepare(`SELECT m.memory_id FROM memory_items m INNER JOIN memory_vectors v ON v.memory_id = m.memory_id WHERE v.model_id = ? AND ${whereSql} ORDER BY m.recorded_at DESC LIMIT 600`)
        .all(this.embeddingModelId, ...params) as any[];
      for (const r of vecCandRows) candidateIdSet.add(String(r.memory_id));
    }

    const pool = new Map<string, MemoryItem>();
    const candIds = Array.from(candidateIdSet);
    if (candIds.length > 0) {
      const ph = candIds.map(() => '?').join(',');
      const rows = this.raw
        .prepare(`SELECT * FROM memory_items WHERE memory_id IN (${ph}) AND ${whereSql}`)
        .all(...candIds, ...params) as any[];
      for (const r of rows) pool.set(String(r.memory_id), rowToItem(r));
    }

    // Channel 1: BM25 Top50 (ranking order preserved from bmIds)
    const bmRank = new Map<string, number>();
    for (const id of bmIds) {
      if (!pool.has(id)) continue;
      bmRank.set(id, bmRank.size + 1);
    }

    // Channel 2: Vector Top50 over pre-filtered candidate pool (only current model_id, never mix models)
    const vecRank = new Map<string, number>();
    if (useVector && text && this.embedder && pool.size > 0) {
      try {
        const vres = await this.embedder([text]);
        const qvecRaw = vres?.[0] as any;
        const qvec: Float32Array | null = qvecRaw instanceof Float32Array
          ? qvecRaw
          : Array.isArray(qvecRaw) ? new Float32Array(qvecRaw) : null;
        if (qvec) {
          const poolIds = Array.from(pool.keys());
          const ph = poolIds.map(() => '?').join(',');
          const vrows = this.raw
            .prepare(`SELECT memory_id, vec FROM memory_vectors WHERE model_id=? AND memory_id IN (${ph})`)
            .all(this.embeddingModelId, ...poolIds) as any[];
          const sims: Array<{ id: string; sim: number }> = [];
          for (const vr of vrows) {
            const vec = decodeVector(vr.vec);
            if (!vec) continue;
            sims.push({ id: String(vr.memory_id), sim: cosine(qvec, vec) });
          }
          sims.sort((a, b) => b.sim - a.sim || (a.id < b.id ? -1 : 1));
          sims.slice(0, 50).forEach((s, i) => vecRank.set(s.id, i + 1));
        }
      } catch (err) {
        this.logger?.warn?.({ event: 'query_embedding_failed', error: String((err as Error)?.message ?? err) }, 'query vector channel degraded');
      }
    }

    const anchorSet = this.anchorMatchedMemoryIds(q.anchorEntityIds ?? []);
    const rrfMap = new Map<string, number>();
    if (bmRank.size > 0 || vecRank.size > 0) {
      for (const id of new Set([...bmRank.keys(), ...vecRank.keys()])) {
        const b = bmRank.get(id);
        const v = vecRank.get(id);
        rrfMap.set(id, (b ? 1 / (60 + b) : 0) + (v ? 1 / (60 + v) : 0));
      }
    } else {
      if (!text) {
        for (const id of pool.keys()) rrfMap.set(id, 1 / 61);
      } else if (anchorSet.size > 0) {
        for (const id of anchorSet) if (pool.has(id)) rrfMap.set(id, 1 / 61);
      }
    }

    const aclFn = q.aclCheck ?? this.aclCheck;
    const callerAllowed: string[] | undefined = Array.isArray((q.caller as any)?.allowedPurposes)
      ? (q.caller as any).allowedPurposes
      : undefined;

    const results: ScoredMemoryItem[] = [];
    for (const [id, rrf] of rrfMap.entries()) {
      const item = pool.get(id);
      if (!item) continue;
      if (!q.includeSuperseded && item.status !== 'active') continue;
      if (item.status === 'tombstoned') continue;
      if (!q.includeContested && item.maturity === 'contested') continue;

      const maturityDiscount = this.discountForMaturity(item.maturity);
      const decay = this.decayForItem(item.kind, item.maturity, item.lastReinforcedAt, nowMs);
      const effectiveWeight = maturityDiscount * decay;
      const dormant = effectiveWeight < DORMANT_THRESHOLD;
      if (dormant && !q.includeDormant) continue;

      if (q.allowedPurpose && item.allowedPurposes.length > 0 && !item.allowedPurposes.includes(q.allowedPurpose)) continue;
      if (callerAllowed && callerAllowed.length > 0 && item.allowedPurposes.length > 0) {
        if (!item.allowedPurposes.some((p) => callerAllowed.includes(p))) continue;
      }

      if (aclFn) {
        const ok = await aclFn(q.caller, item);
        if (!ok) continue;
      }

      const anchorBoost = anchorSet.has(item.memoryId) ? 1.15 : 1;
      const finalScore = rrf * maturityDiscount * decay * anchorBoost;
      let labelText = renderMemoryBlock(item);
      if (item.provenance?.source_missing) labelText += '（提示：来源对象已缺失）';

      const entry: ScoredMemoryItem = {
        ...item,
        score: finalScore,
        scoreBreakdown: { rrf, maturityDiscount, decay },
        labelText,
        dormant,
      };
      if (item.maturity === 'provisional') entry.unconfirmedLabel = labelText;
      if (item.maturity === 'contested') entry.contestedNote = '该条目存在未裁决冲突，不得作为确定事实注入';
      results.push(entry);
    }

    results.sort((a, b) => (b.score - a.score) || (a.recordedAt < b.recordedAt ? 1 : a.recordedAt > b.recordedAt ? -1 : 0));
    const limit = q.limit && q.limit > 0 ? q.limit : this.defaultQueryLimit;
    return results.slice(0, limit);
  }

  // ---------------------------------------------------------------------------
  // Graph Query
  // ---------------------------------------------------------------------------

  graphQuery(q: GraphQuery): GraphQueryResult {
    const limit = Math.min(500, q.limit && q.limit > 0 ? q.limit : 500);
    const maxHops = Math.min(3, Math.max(1, q.pattern?.maxHops ?? 1));
    const direction = q.pattern?.direction ?? 'both';
    const predList = q.pattern?.predicate
      ? (Array.isArray(q.pattern.predicate) ? q.pattern.predicate : [q.pattern.predicate])
      : null;
    const asOfMs = q.asOf ? Date.parse(q.asOf) : Date.now();

    // Resolve start entities
    const startSet = new Set<string>();
    for (const id of q.start?.entityIds ?? []) if (id) startSet.add(String(id));
    if (q.start?.entityType || q.start?.whereName || q.start?.anchorRef) {
      const conds: string[] = [];
      const params: any[] = [];
      if (q.start.entityType) { conds.push('entity_type=?'); params.push(q.start.entityType); }
      if (q.start.whereName) { conds.push('(canonical_name=? OR canonical_name LIKE ?)'); params.push(q.start.whereName, `%${q.start.whereName}%`); }
      const rows = conds.length
        ? (this.raw.prepare(`SELECT * FROM entities WHERE ${conds.join(' AND ')} LIMIT 100`).all(...params) as any[])
        : (this.raw.prepare('SELECT * FROM entities LIMIT 200').all() as any[]);
      for (const r of rows) {
        if (q.start.anchorRef) {
          const idJson = String(r.identity_json ?? '{}');
          if (!idJson.includes(String(q.start.anchorRef)) && r.entity_id !== q.start.anchorRef) continue;
        }
        startSet.add(String(r.entity_id));
      }
    }

    // Follow merged_into pointers
    for (const id of [...startSet]) {
      let cur: string | null = id;
      for (let depth = 0; depth < 5 && cur; depth++) {
        const erow = this.raw.prepare('SELECT merged_into FROM entities WHERE entity_id=?').get(cur) as any;
        const next: string | null = erow?.merged_into ? String(erow.merged_into) : null;
        if (next && next !== cur) {
          startSet.add(next);
          cur = next;
        } else break;
      }
    }

    if (startSet.size === 0) return { edges: [] };

    const maturityFilter: string[] | null = q.filter?.maturity
      ? (Array.isArray(q.filter.maturity) ? q.filter.maturity.map(String) : [String(q.filter.maturity)])
      : (q.includeContested ? ['confirmed', 'provisional', 'contested'] : null);
    const polarityFilter = q.filter?.polarity && q.filter.polarity !== 'all' ? q.filter.polarity : null;
    const aclFn = q.aclCheck ?? this.aclCheck;
    const subjectFilterType = q.subject?.type ?? (q.filter as any)?.subjectType;
    const subjectFilterId = q.subject?.id ?? (q.filter as any)?.subjectId;

    const results: GraphQueryResult['edges'] = [];
    const seenMemory = new Set<string>();
    const visitedEntities = new Set<string>(startSet);
    let frontier = new Set<string>(startSet);

    for (let hop = 1; hop <= maxHops && frontier.size > 0 && results.length < limit; hop++) {
      const ids = [...frontier].slice(0, 400);
      const ph = ids.map(() => '?').join(',');
      const dirCond = direction === 'out'
        ? `e.subject_entity_id IN (${ph})`
        : direction === 'in'
          ? `e.object_entity_id IN (${ph})`
          : `(e.subject_entity_id IN (${ph}) OR e.object_entity_id IN (${ph}))`;
      const dirParams = direction === 'both' ? [...ids, ...ids] : [...ids];

      const where = [
        dirCond,
        q.includeSuperseded ? "m.status IN ('active','superseded')" : "m.status = 'active'",
      ];
      const params: any[] = [...dirParams];
      if (predList && predList.length > 0) {
        where.push(`e.predicate IN (${predList.map(() => '?').join(',')})`);
        params.push(...predList);
      }
      if (polarityFilter) { where.push('e.polarity=?'); params.push(polarityFilter); }
      if (q.filter?.namespace) {
        where.push('(m.namespace=? OR m.scope_namespace=?)');
        params.push(q.filter.namespace, q.filter.namespace);
      }

      const rows = this.raw
        .prepare(
          `SELECT m.*, e.subject_entity_id AS e_sid, e.predicate AS e_pred, e.object_entity_id AS e_oid, e.object_literal AS e_olit,
                  e.polarity AS e_pol, e.qualifiers_json AS e_qj, e.strength AS e_str, e.memory_id AS e_mid
           FROM memory_edges e JOIN memory_items m ON e.memory_id = m.memory_id
           WHERE ${where.join(' AND ')} LIMIT 2000`,
        )
        .all(...params) as any[];

      const nextFrontier = new Set<string>();
      for (const r of rows) {
        const item = rowToItem(r);
        if (!q.includeSuperseded && item.status !== 'active') continue;
        if (item.status === 'tombstoned') continue;
        const vf = Date.parse(item.validFrom);
        if (Number.isFinite(vf) && vf > asOfMs) continue;
        if (item.validTo) {
          const vt = Date.parse(item.validTo);
          if (Number.isFinite(vt) && vt <= asOfMs) continue;
        }
        if (maturityFilter && !maturityFilter.includes(item.maturity)) continue;
        if (!maturityFilter && item.maturity === 'contested') continue;
        if (subjectFilterType && item.subjectType !== subjectFilterType) continue;
        if (subjectFilterId && item.subjectId !== subjectFilterId) continue;

        // ACL / sensitivity gate (restricted never leaks body to unauthorized callers).
        let aclExplicitlyApproved = false;
        if (aclFn) {
          const r = aclFn(q.caller, item);
          if (typeof r === 'boolean') {
            if (!r) continue;
            if (q.aclCheck) aclExplicitlyApproved = true;
          } else {
            // Async ACL verdict cannot be awaited in sync graphQuery: fail closed.
            continue;
          }
        }
        if (item.sensitivity === 'restricted' && !aclExplicitlyApproved) {
          const c = q.caller as any;
          const callerAllowedRestricted = Boolean(
            c && (c.allowRestricted === true || c.canAccessRestricted === true || (c.principalType === 'user' && c.principalId && c.principalId === item.subjectId)),
          );
          if (!callerAllowedRestricted) continue;
        }

        const edge: MemoryEdge = {
          memoryId: item.memoryId,
          subjectEntityId: String(r.e_sid),
          predicate: String(r.e_pred),
          objectEntityId: r.e_oid ?? null,
          objectLiteral: r.e_olit ?? null,
          polarity: String(r.e_pol) as Polarity,
          strength: r.e_str ?? null,
          qualifiersJson: r.e_qj ?? null,
        };

        if (!seenMemory.has(item.memoryId) && results.length < limit) {
          seenMemory.add(item.memoryId);
          const contested = item.maturity === 'contested';
          const restricted = item.sensitivity === 'restricted';
          const label = contested
            ? renderMemoryBlock(item)
            : (restricted ? `[受限记忆] ${item.body}` : renderMemoryBlock(item));
          const entry: GraphQueryResult['edges'][number] = {
            edge,
            memory: item,
            hop,
            labelText: label,
            provenance: {
              sourceKind: item.sourceKind,
              confidence: item.confidence,
              maturity: item.maturity,
              sensitivity: item.sensitivity,
              label: contested ? 'contested_unresolved' : restricted ? 'restricted' : item.maturity,
              contested,
              restricted,
              ...(item.provenance?.sessionId ? { sessionId: item.provenance.sessionId } : {}),
              ...(item.provenance?.sourceObjectRefs?.length ? { sourceObjectRefs: item.provenance.sourceObjectRefs } : {}),
            },
          };
          if (contested) entry.contestedNote = '该条目存在未裁决冲突，不得作为确定事实注入';
          results.push(entry);
        }

        if (direction === 'out' || direction === 'both') {
          if (edge.objectEntityId && !visitedEntities.has(edge.objectEntityId)) {
            visitedEntities.add(edge.objectEntityId);
            nextFrontier.add(edge.objectEntityId);
          }
        }
        if (direction === 'in' || direction === 'both') {
          if (edge.subjectEntityId && !visitedEntities.has(edge.subjectEntityId)) {
            visitedEntities.add(edge.subjectEntityId);
            nextFrontier.add(edge.subjectEntityId);
          }
        }
      }
      frontier = nextFrontier;
    }

    return { edges: results };
  }

  async checkProvenanceSources(objectExistsFn: (ref: string) => boolean | Promise<boolean>): Promise<MemoryItem[]> {
    const rows = this.raw
      .prepare("SELECT * FROM memory_items WHERE status != 'tombstoned'")
      .all() as any[];
    const marked: MemoryItem[] = [];
    for (const r of rows) {
      const item = rowToItem(r);
      const prov = item.provenance ?? {};
      const refs = uniq([
        ...(prov.sessionObjectRef ? [prov.sessionObjectRef] : []),
        ...(prov.sourceObjectRef ? [prov.sourceObjectRef] : []),
        ...(prov.sourceObjectRefs ?? []),
        ...((prov as any).objectRefs ?? []),
      ].map(String));
      if (refs.length === 0) {
        if (prov.source_missing) marked.push(item);
        continue;
      }
      let missing = false;
      for (const ref of refs) {
        let exists = true;
        try {
          exists = await objectExistsFn(ref);
        } catch {
          exists = true;
        }
        if (exists === false) { missing = true; break; }
      }
      if (missing && prov.source_missing !== true) {
        this.db.tx(() => {
          const nextProv = { ...(item.provenance ?? {}), source_missing: true };
          this.raw.prepare('UPDATE memory_items SET provenance_json=? WHERE memory_id=?').run(JSON.stringify(nextProv), item.memoryId);
        });
        item.provenance = { ...item.provenance, source_missing: true };
        marked.push(item);
      } else if (prov.source_missing) {
        marked.push(item);
      }
    }
    return marked;
  }

  // ---------------------------------------------------------------------------
  // Feedback, History, Ops, Rollback
  // ---------------------------------------------------------------------------

  async feedback(input: FeedbackInput, actorContext?: unknown, permissionToken?: string): Promise<MemoryItem> {
    if (!input || !input.memoryId) throw new PigException('PIG_INVALID_ARGUMENT', 'feedback requires memoryId');
    const item = this.getItem(input.memoryId);
    if (!item) throw new PigException('PIG_NOT_FOUND', `memory not found: ${input.memoryId}`);
    const actor = actorContext ?? input.actorContext ?? input.caller;
    const token = permissionToken ?? input.permissionToken ?? (actor as any)?.permissionToken;
    await this.authorizeOpAsync(`feedback.${input.action}`, actor, token, item, input);

    if (input.action === 'edit' && (!input.newBody || !input.newBody.trim())) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'feedback edit requires non-empty newBody');
    }

    let vec: Float32Array | null = null;
    if (input.action === 'edit' && this.embedder) {
      try {
        const res = await this.embedder([input.newBody!]);
        const v = res?.[0] as any;
        if (v instanceof Float32Array) vec = v;
        else if (Array.isArray(v)) vec = new Float32Array(v);
      } catch {
        vec = null;
      }
    }

    return this.db.tx(() => {
      const fresh = this.getItem(input.memoryId)!;
      const before = fresh;
      const batchId = genId('batch');

      if (input.action === 'confirm') {
        const next: MemoryItem = {
          ...fresh,
          maturity: 'confirmed',
          status: fresh.status === 'superseded' ? fresh.status : 'active',
          provenance: { ...fresh.provenance, promotedBy: 'user' },
          rev: fresh.rev + 1,
          hlc: this.nextHlc(),
        };
        this.updateItemRow(next);
        this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(next.rev, next.memoryId);
        this.writeOp({
          batchId,
          memoryId: next.memoryId,
          opType: 'promote',
          payload: { before, promotedBy: 'user', after: { maturity: 'confirmed', provenance: next.provenance, rev: next.rev } },
        });
        return next;
      }

      if (input.action === 'reject' || input.action === 'tombstone') {
        const next: MemoryItem = {
          ...fresh,
          status: 'tombstoned',
          rev: fresh.rev + 1,
          hlc: this.nextHlc(),
        };
        this.updateItemRow(next);
        this.syncFts(next.memoryId, next.body, true);
        const op = this.writeOp({
          batchId,
          memoryId: next.memoryId,
          opType: 'tombstone',
          payload: { before, reason: input.action, rev: next.rev },
        });
        this.raw
          .prepare('INSERT INTO memory_tombstones (memory_id, hlc, deleted_at, op_id) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET hlc=excluded.hlc, deleted_at=excluded.deleted_at, op_id=excluded.op_id')
          .run(next.memoryId, next.hlc, nowIso(), op.opId);

        if (input.action === 'reject' && input.suppressSimilar === true) {
          const erow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(next.memoryId) as any;
          const er = erow ? rowToEdge(erow) : null;
          const edgeNorm: NormalizedEdge = {
            subjectEntityId: er?.subjectEntityId ?? next.subjectId,
            predicate: er?.predicate ?? 'RELATED_TO',
            objectEntityId: er?.objectEntityId ?? null,
            objectLiteral: er?.objectLiteral ?? null,
            polarity: (er?.polarity as any) ?? 'positive',
            strength: er?.strength ?? null,
            qualifiersJson: er?.qualifiersJson ?? null,
          };
          const pk = patternKeyFor(next.subjectId, edgeNorm, next.body, next.attrs);
          let expiresAt: number | null = null;
          if (input.ttlMs != null && Number.isFinite(Number(input.ttlMs))) expiresAt = Date.now() + Number(input.ttlMs);
          else if (input.expiresAt != null) {
            const t = typeof input.expiresAt === 'string' ? Date.parse(input.expiresAt) : Number(input.expiresAt);
            if (Number.isFinite(t)) expiresAt = t;
          }
          const sourceEpisodeRef = String(next.provenance?.episodeId ?? next.provenance?.sessionObjectRef ?? next.memoryId);
          this.raw
            .prepare(
              'INSERT INTO suppression_rules (rule_id, subject_type, subject_id, pattern_key, source_episode_ref, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
            )
            .run(genId('sup'), next.subjectType, next.subjectId, pk, sourceEpisodeRef, expiresAt);
        }
        return next;
      }

      // edit
      const next: MemoryItem = {
        ...fresh,
        body: input.newBody!.trim(),
        rev: fresh.rev + 1,
        hlc: this.nextHlc(),
      };
      this.updateItemRow(next);
      this.syncFts(next.memoryId, next.body, false);
      if (vec) this.upsertVector(next.memoryId, vec, next.rev);
      else this.raw.prepare('DELETE FROM memory_vectors WHERE memory_id=?').run(next.memoryId);
      this.writeOp({
        batchId,
        memoryId: next.memoryId,
        opType: 'edit',
        payload: { before, after: { body: next.body, rev: next.rev } },
      });
      return next;
    });
  }

  history(memoryId: string): MemoryItem[] {
    const allRows = this.raw.prepare('SELECT * FROM memory_items').all() as any[];
    const all = allRows.map(rowToItem);
    const byId = new Map<string, MemoryItem>();
    for (const it of all) byId.set(it.memoryId, it);
    const target = byId.get(memoryId);
    if (!target) return [];

    // Walk supersedes chain in both directions
    const visited = new Set<string>([memoryId]);
    const queue: string[] = [memoryId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      const item = byId.get(cur);
      if (item) {
        for (const sid of item.supersedes) {
          if (!visited.has(sid) && byId.has(sid)) { visited.add(sid); queue.push(sid); }
        }
      }
      for (const candidate of all) {
        if (candidate.supersedes.includes(cur) && !visited.has(candidate.memoryId)) {
          visited.add(candidate.memoryId);
          queue.push(candidate.memoryId);
        }
      }
    }
    const out = [...visited].map((id) => byId.get(id)!).filter(Boolean);
    out.sort((a, b) => {
      const ta = Date.parse(a.recordedAt);
      const tb = Date.parse(b.recordedAt);
      if (ta !== tb && Number.isFinite(ta) && Number.isFinite(tb)) return ta - tb;
      return a.recordedAt < b.recordedAt ? -1 : a.recordedAt > b.recordedAt ? 1 : a.memoryId < b.memoryId ? -1 : 1;
    });
    return out;
  }

  private rowToOp(r: any): MemoryOpRecord {
    const payload = safeJsonParse<Record<string, any>>(r.payload_json, {});
    return {
      seq: Number(r.seq),
      opId: String(r.op_id),
      batchId: r.batch_id ?? null,
      memoryId: String(r.memory_id),
      opType: String(r.op_type),
      payload,
      payloadJson: String(r.payload_json),
      causalDeps: safeJsonParse<string[]>(r.causal_deps_json, []),
      hlc: String(r.hlc),
      createdAt: String(r.created_at),
    };
  }

  batchOps(batchId: string): MemoryOpRecord[] {
    const rows = this.raw.prepare('SELECT * FROM memory_ops WHERE batch_id=? ORDER BY seq ASC').all(batchId) as any[];
    return rows.map((r) => this.rowToOp(r));
  }

  rollbackBatch(batchId: string, permissionToken?: string | Record<string, unknown> | unknown, actorContext?: unknown): MemoryOpRecord[] {
    let token: string | undefined;
    let actor: unknown;
    if (typeof permissionToken === 'string') token = permissionToken;
    else if (permissionToken && typeof permissionToken === 'object') {
      actor = permissionToken;
      token = (permissionToken as any).permissionToken as string | undefined;
    }
    if (typeof actorContext === 'string') token = actorContext;
    else if (actorContext !== undefined) actor = actorContext;
    token = token ?? (actor as any)?.permissionToken;
    this.authorizeOpSync('rollbackBatch', actor, token, null, { batchId });

    const rows = this.raw
      .prepare("SELECT * FROM memory_ops WHERE batch_id=? AND op_type != 'rollback' ORDER BY seq DESC")
      .all(batchId) as any[];
    const allRollbackRows = this.raw.prepare("SELECT payload_json FROM memory_ops WHERE op_type='rollback'").all() as any[];
    const alreadyRolled = new Set<string>();
    for (const rr of allRollbackRows) {
      const p = safeJsonParse<Record<string, any>>(rr.payload_json, {});
      if (p.rollbackOfOpId) alreadyRolled.add(String(p.rollbackOfOpId));
    }

    const originals = rows.map((r) => this.rowToOp(r)).filter((op) => !alreadyRolled.has(op.opId));
    if (originals.length === 0) return [];

    return this.db.tx(() => {
      const compensations: MemoryOpRecord[] = [];
      for (const op of originals) {
        const cur = this.getItem(op.memoryId);
        const latestOpId = this.latestOpIdForMemory(op.memoryId);
        const deps = uniq([op.opId, ...(latestOpId ? [latestOpId] : [])]);
        if (op.opType === 'add') {
          if (cur && cur.status !== 'tombstoned') {
            const next: MemoryItem = {
              ...cur,
              status: 'tombstoned',
              validTo: nowIso(),
              rev: cur.rev + 1,
              hlc: this.nextHlc(),
            };
            this.updateItemRow(next);
            this.syncFts(next.memoryId, next.body, true);
            const comp = this.writeOp({
              batchId,
              memoryId: next.memoryId,
              opType: 'rollback',
              payload: { rollbackOfOpId: op.opId, rollbackBatchId: batchId, action: 'tombstone', before: cur, item: next, after: { status: 'tombstoned', hlc: next.hlc, rev: next.rev } },
              causalDeps: deps,
            });
            this.raw
              .prepare('INSERT INTO memory_tombstones (memory_id, hlc, deleted_at, op_id) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET hlc=excluded.hlc, deleted_at=excluded.deleted_at, op_id=excluded.op_id')
              .run(next.memoryId, next.hlc, nowIso(), comp.opId);
            compensations.push(comp);
          }
        } else if (op.opType === 'supersede') {
          const beforeItem = (op.payload.before as MemoryItem) ?? null;
          if (cur && beforeItem) {
            const next: MemoryItem = {
              ...cur,
              status: (beforeItem.status ?? 'active') as MemoryStatus,
              validTo: beforeItem.validTo ?? null,
              maturity: beforeItem.maturity ?? cur.maturity,
              rev: cur.rev + 1,
              hlc: this.nextHlc(),
            };
            this.updateItemRow(next);
            this.syncFts(next.memoryId, next.body, next.status === 'tombstoned');
            if (next.status !== 'tombstoned') {
              this.raw.prepare('DELETE FROM memory_tombstones WHERE memory_id=?').run(next.memoryId);
            }
            compensations.push(this.writeOp({
              batchId,
              memoryId: next.memoryId,
              opType: 'rollback',
              payload: { rollbackOfOpId: op.opId, rollbackBatchId: batchId, action: 'restore', item: next, before: cur },
              causalDeps: deps,
            }));
          }
        } else if (op.opType === 'reinforce' || op.opType === 'promote' || op.opType === 'edit' || op.opType === 'tombstone') {
          const beforeItem = (op.payload.before as MemoryItem) ?? null;
          if (cur && beforeItem) {
            const bodyChanged = beforeItem.body !== cur.body;
            const next: MemoryItem = {
              ...beforeItem,
              memoryId: cur.memoryId,
              rev: cur.rev + 1,
              hlc: this.nextHlc(),
            };
            this.updateItemRow(next);
            this.syncFts(next.memoryId, next.body, next.status === 'tombstoned');
            if (bodyChanged) this.raw.prepare('DELETE FROM memory_vectors WHERE memory_id=?').run(next.memoryId);
            if (next.status !== 'tombstoned') {
              this.raw.prepare('DELETE FROM memory_tombstones WHERE memory_id=?').run(next.memoryId);
            }
            compensations.push(this.writeOp({
              batchId,
              memoryId: next.memoryId,
              opType: 'rollback',
              payload: { rollbackOfOpId: op.opId, rollbackBatchId: batchId, action: 'restore', item: next, before: cur },
              causalDeps: deps,
            }));
          }
        }
      }
      // Merge rollback summary into batch diff for audit
      this.mergeDiff(batchId, {});
      return compensations;
    });
  }

  // ---------------------------------------------------------------------------
  // Deterministic memory_ops 5-step merge
  // ---------------------------------------------------------------------------

  private normalizeRemoteOp(raw: any): MemoryOpRecord {
    const payloadJsonRaw = raw.payload_json ?? raw.payloadJson;
    let payload: Record<string, any> = raw.payload && typeof raw.payload === 'object'
      ? (raw.payload as Record<string, any>)
      : (typeof payloadJsonRaw === 'string' ? safeJsonParse<Record<string, any>>(payloadJsonRaw, {}) : {});
    const causalRaw = raw.causal_deps_json ?? raw.causalDeps ?? raw.causal_deps;
    const causalDeps = Array.isArray(causalRaw)
      ? causalRaw.map(String)
      : typeof causalRaw === 'string' ? safeJsonParse<string[]>(causalRaw, []) : [];
    return {
      seq: raw.seq != null ? Number(raw.seq) : undefined,
      opId: String(raw.opId ?? raw.op_id),
      batchId: raw.batchId ?? raw.batch_id ?? null,
      memoryId: String(raw.memoryId ?? raw.memory_id),
      opType: String(raw.opType ?? raw.op_type),
      payload,
      payloadJson: typeof payloadJsonRaw === 'string' ? payloadJsonRaw : JSON.stringify(payload),
      causalDeps,
      hlc: String(raw.hlc ?? ''),
      createdAt: String(raw.createdAt ?? raw.created_at ?? new Date().toISOString()),
    };
  }

  private topoSortOps(ops: MemoryOpRecord[]): MemoryOpRecord[] {
    const byId = new Map<string, MemoryOpRecord>();
    for (const op of ops) byId.set(op.opId, op);
    const indeg = new Map<string, number>();
    const children = new Map<string, string[]>();
    for (const op of ops) { indeg.set(op.opId, 0); children.set(op.opId, []); }
    for (const op of ops) {
      for (const dep of op.causalDeps) {
        if (dep !== op.opId && byId.has(dep)) {
          children.get(dep)!.push(op.opId);
          indeg.set(op.opId, (indeg.get(op.opId) ?? 0) + 1);
        }
      }
    }
    const cmp = (a: string, b: string) => {
      const oa = byId.get(a)!;
      const ob = byId.get(b)!;
      const c = compareHlc(oa.hlc, ob.hlc);
      return c !== 0 ? c : (a < b ? -1 : a > b ? 1 : 0);
    };
    const ready = ops.filter((o) => indeg.get(o.opId) === 0).map((o) => o.opId).sort(cmp);
    const out: MemoryOpRecord[] = [];
    const emitted = new Set<string>();
    while (ready.length > 0) {
      ready.sort(cmp);
      const cur = ready.shift()!;
      if (emitted.has(cur)) continue;
      emitted.add(cur);
      out.push(byId.get(cur)!);
      for (const ch of children.get(cur) ?? []) {
        indeg.set(ch, (indeg.get(ch) ?? 0) - 1);
        if (indeg.get(ch) === 0) ready.push(ch);
      }
    }
    const remaining = ops.filter((o) => !emitted.has(o.opId)).map((o) => o.opId).sort(cmp);
    for (const id of remaining) out.push(byId.get(id)!);
    return out;
  }

  private isCausalAncestor(ancestorOpId: string, descendantOpId: string, cache: Map<string, Set<string>>): boolean {
    const cached = cache.get(descendantOpId);
    if (cached) return cached.has(ancestorOpId);
    const visited = new Set<string>();
    const queue: string[] = [descendantOpId];
    while (queue.length > 0 && visited.size < 5000) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const row = this.raw.prepare('SELECT causal_deps_json FROM memory_ops WHERE op_id=?').get(cur) as any;
      const deps = row ? safeJsonParse<string[]>(row.causal_deps_json, []) : [];
      for (const d of deps) {
        if (d === ancestorOpId) return true;
        if (!visited.has(d)) queue.push(d);
      }
    }
    cache.set(descendantOpId, visited);
    return visited.has(ancestorOpId);
  }

  mergeRemoteOps(ops: MemoryOpRecord[] | any[]): { applied: number; skippedDuplicate: number; conflicts: string[] } {
    // Step 1: dedupe by op_id (within payload and against local log)
    const norm = (ops ?? []).map((o) => this.normalizeRemoteOp(o)).filter((o) => o.opId && o.opId !== 'undefined' && o.memoryId);
    const uniqueInBatch = new Map<string, MemoryOpRecord>();
    for (const op of norm) if (!uniqueInBatch.has(op.opId)) uniqueInBatch.set(op.opId, op);
    const existingRows = this.raw.prepare('SELECT op_id FROM memory_ops').all() as any[];
    const existingIds = new Set<string>(existingRows.map((r) => String(r.op_id)));
    const toInsert = [...uniqueInBatch.values()].filter((o) => !existingIds.has(o.opId));
    const skippedDuplicate = (ops?.length ?? 0) - toInsert.length;

    if (toInsert.length === 0) {
      return { applied: 0, skippedDuplicate, conflicts: [] };
    }

    const ordered = this.topoSortOps(toInsert);
    const conflicts = new Set<string>();
    const touchedIds = new Set<string>();

    this.db.tx(() => {
      // Persist append-only log entries verbatim (never overwrite existing op rows)
      for (const op of ordered) {
        touchedIds.add(op.memoryId);
        if (op.opType === 'supersede' && op.payload.supersededBy) touchedIds.add(String(op.payload.supersededBy));
        this.raw
          .prepare(
            `INSERT INTO memory_ops (op_id, batch_id, memory_id, op_type, payload_json, causal_deps_json, hlc, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            op.opId,
            op.batchId ?? null,
            op.memoryId,
            op.opType,
            canonicalJsonStringify(op.payload ?? {}),
            JSON.stringify(op.causalDeps ?? []),
            op.hlc || this.nextHlc(),
            op.createdAt,
          );
      }

      // Steps 2~5: fold deterministic state per memoryId, causal tombstone priority, semantic conflict contested
      const ancestorCache = new Map<string, Set<string>>();
      const semanticKeys = ['body', 'kind', 'validTo', 'validFrom', 'supersedes', 'attrs', 'subjectType', 'subjectId', 'sensitivity', 'namespace', 'scopeNamespace'] as const;
      for (const mid of touchedIds) {
        const allOpRows = this.raw.prepare('SELECT * FROM memory_ops WHERE memory_id=?').all(mid) as any[];
        const memOps = this.topoSortOps(allOpRows.map((r) => this.rowToOp(r)));
        const prevTomb = this.raw.prepare('SELECT * FROM memory_tombstones WHERE memory_id=?').get(mid) as any;

        let state: { item: MemoryItem; edge: MemoryEdge | null } | null = null;
        let tombstoneActive = Boolean(prevTomb);
        let activeTombHlc = prevTomb ? String(prevTomb.hlc) : '';
        let activeTombOpId: string | null = prevTomb?.op_id ? String(prevTomb.op_id) : null;
        const semanticEdits: Array<{ op: MemoryOpRecord; fields: Record<string, unknown> }> = [];

        const descendsFromTomb = (op: MemoryOpRecord): boolean => {
          if (!activeTombOpId) return false;
          return this.isCausalAncestor(activeTombOpId, op.opId, ancestorCache)
            || (op.causalDeps ?? []).includes(activeTombOpId);
        };
        const canRevive = (op: MemoryOpRecord, isExplicitRestore: boolean): boolean => {
          if (!tombstoneActive) return true;
          if (descendsFromTomb(op)) return true;
          if (!activeTombOpId) return !activeTombHlc || compareHlc(op.hlc, activeTombHlc) > 0;
          if (isExplicitRestore && compareHlc(op.hlc, activeTombHlc) > 0) return true;
          return false;
        };

        for (const op of memOps) {
          const p = op.payload ?? {};
          if (op.opType === 'add') {
            const rawItem: any = p.item ?? (p.memoryId ? p : null);
            if (!rawItem) continue;
            const item = this.coerceItem(rawItem);
            const edge = this.sanitizeRemoteEdge(p.edge, mid);
            const addHlc = item.hlc || op.hlc;
            if (state === null) {
              state = { item, edge };
            } else {
              if (state.edge && edge && !sameObjectValue(state.edge, edge) && (edge.objectEntityId || edge.objectLiteral) && normalizeText(state.item.body) !== normalizeText(item.body)) {
                const cg = state.item.conflictGroupId ?? 'cg_' + hashHex([...memOps].map((o) => o.opId).sort().slice(0, 4).join('|')).slice(0, 20);
                state.item.maturity = 'contested';
                state.item.conflictGroupId = cg;
              }
              if (compareHlc(addHlc, state.item.hlc) > 0) {
                state.item = { ...item, memoryId: mid, status: state.item.status, hlc: addHlc };
              }
              if (edge && !state.edge) state.edge = edge;
            }
            if (tombstoneActive) {
              const isNewUserStatement = item.sourceKind === 'user_stated' && canRevive(op, false);
              if (isNewUserStatement) {
                tombstoneActive = false;
                if (state.item.status === 'tombstoned') state.item.status = 'active';
              } else {
                state.item.status = 'tombstoned';
              }
            }
          } else if (op.opType === 'edge_backfill') {
            const bfEdge = this.sanitizeRemoteEdge(p.edge, mid);
            if (!bfEdge || !state || state.item.status === 'tombstoned') continue;
            if (tombstoneActive && !descendsFromTomb(op)) continue;
            state.edge = bfEdge;
            if (compareHlc(op.hlc, state.item.hlc) > 0) state.item.hlc = op.hlc;
            const bfNs = state.item.scopeNamespace || state.item.namespace || 'personal';
            this.upsertEntityIfMissing(bfEdge.subjectEntityId, 'Entity', bfEdge.subjectEntityId, bfNs);
            if (bfEdge.objectEntityId) this.upsertEntityIfMissing(bfEdge.objectEntityId, 'Entity', bfEdge.objectEntityId, bfNs);
          } else if (op.opType === 'edit' || op.opType === 'update') {
            if (!state) continue;
            if (tombstoneActive && !descendsFromTomb(op)) continue;
            const fields: Record<string, unknown> = {};
            const afterObj = (p.after && typeof p.after === 'object' ? p.after : {}) as Record<string, unknown>;
            for (const k of semanticKeys) {
              if (afterObj[k] !== undefined) fields[k] = afterObj[k];
            }
            if (fields.body === undefined && (p.newBody !== undefined || p.body !== undefined)) {
              fields.body = String(p.newBody ?? p.body);
            }
            if (Object.keys(fields).length === 0) continue;

            const conflictFieldSet = new Set<string>();
            let maxConflictPrevHlc = '';
            for (const prev of semanticEdits) {
              const descends = this.isCausalAncestor(prev.op.opId, op.opId, ancestorCache)
                || (op.causalDeps ?? []).includes(prev.op.opId);
              if (descends) continue;
              for (const k of Object.keys(fields)) {
                if (!(k in prev.fields)) continue;
                const nextVal = fields[k];
                const prevVal = prev.fields[k];
                if (canonicalJsonStringify(nextVal) === canonicalJsonStringify(prevVal)) continue;
                const beforeVal = (p.before as any)?.[k];
                const sawPrev = beforeVal !== undefined && canonicalJsonStringify(beforeVal) === canonicalJsonStringify(prevVal);
                if (sawPrev) continue;
                conflictFieldSet.add(k);
                if (!maxConflictPrevHlc || compareHlc(prev.op.hlc, maxConflictPrevHlc) > 0) maxConflictPrevHlc = prev.op.hlc;
              }
            }
            if (conflictFieldSet.size > 0) {
              const groupOps = [...new Set([...semanticEdits.map((e) => e.op.opId), op.opId])].sort();
              const cg = state.item.conflictGroupId ?? 'cg_' + hashHex(groupOps.slice(0, 8).join('|')).slice(0, 20);
              state.item.conflictGroupId = cg;
              state.item.maturity = 'contested';
              conflicts.add(mid);
              const winsOverPrev = !maxConflictPrevHlc || compareHlc(op.hlc, maxConflictPrevHlc) > 0;
              for (const [k, v] of Object.entries(fields)) {
                if (!conflictFieldSet.has(k) || winsOverPrev) this.applyItemField(state.item, k, v);
              }
            } else {
              for (const [k, v] of Object.entries(fields)) this.applyItemField(state.item, k, v);
            }
            if (p.after?.rev != null) state.item.rev = Math.max(state.item.rev, Number(p.after.rev));
            if (op.hlc && compareHlc(op.hlc, state.item.hlc) > 0) state.item.hlc = op.hlc;
            semanticEdits.push({ op, fields });
          } else if (op.opType === 'reinforce') {
            if (!state || (tombstoneActive && !descendsFromTomb(op))) continue;
            const after = p.after ?? {};
            if (after.lastReinforcedAt) state.item.lastReinforcedAt = String(after.lastReinforcedAt);
            if (after.provenance) state.item.provenance = { ...state.item.provenance, ...after.provenance };
          } else if (op.opType === 'promote') {
            if (!state || (tombstoneActive && !descendsFromTomb(op))) continue;
            const after = p.after ?? {};
            state.item.maturity = 'confirmed';
            if (after.provenance) state.item.provenance = { ...state.item.provenance, ...after.provenance };
            if (after.lastReinforcedAt) state.item.lastReinforcedAt = String(after.lastReinforcedAt);
          } else if (op.opType === 'supersede') {
            if (!state || (tombstoneActive && !descendsFromTomb(op))) continue;
            state.item.status = 'superseded';
            if (p.validTo || p.after?.validTo) state.item.validTo = String(p.validTo ?? p.after?.validTo);
          } else if (op.opType === 'tombstone') {
            tombstoneActive = true;
            activeTombHlc = op.hlc || activeTombHlc;
            activeTombOpId = op.opId;
            if (!state && p.item) state = { item: this.coerceItem(p.item), edge: this.sanitizeRemoteEdge(p.edge, mid) };
            if (state) {
              state.item.status = 'tombstoned';
              state.item.rev += 1;
              if (compareHlc(op.hlc, state.item.hlc) > 0) state.item.hlc = op.hlc;
            }
          } else if (op.opType === 'rollback') {
            if (p.action === 'tombstone') {
              tombstoneActive = true;
              activeTombHlc = op.hlc || activeTombHlc;
              activeTombOpId = op.opId;
              if (!state && p.item) state = { item: this.coerceItem(p.item), edge: this.sanitizeRemoteEdge(p.edge, mid) };
              if (state) {
                state.item.status = 'tombstoned';
                state.item.rev = Math.max(state.item.rev + 1, Number(p.after?.rev ?? 0) || 0);
                if (compareHlc(op.hlc, state.item.hlc) > 0) state.item.hlc = op.hlc;
              }
            } else if (p.action === 'restore' || p.item) {
              if (canRevive(op, true)) {
                const cur = state as { item: MemoryItem; edge: MemoryEdge | null } | null;
                const restored: MemoryItem | null = p.item
                  ? this.coerceItem(p.item)
                  : (cur ? this.coerceItem({ ...cur.item, ...((p.after as Record<string, unknown>) ?? {}) }) : null);
                if (restored) {
                  const restoredStatus: MemoryStatus = restored.status === 'tombstoned' ? 'tombstoned' : (restored.status ?? 'active');
                  const restoredEdge: MemoryEdge | null = p.edge ? this.sanitizeRemoteEdge(p.edge, mid) : (cur?.edge ?? null);
                  if (cur) {
                    const nextItem: MemoryItem = {
                      ...cur.item,
                      ...restored,
                      memoryId: mid,
                      status: restoredStatus,
                      rev: Math.max(cur.item.rev + 1, Number(restored.rev ?? 0) || 1),
                      hlc: compareHlc(op.hlc, cur.item.hlc) >= 0 ? op.hlc : cur.item.hlc,
                    };
                    state = { item: nextItem, edge: restoredEdge ?? cur.edge };
                  } else {
                    state = { item: { ...restored, memoryId: mid, status: restoredStatus }, edge: restoredEdge };
                  }
                  if (restoredStatus !== 'tombstoned') tombstoneActive = false;
                }
              }
            }
          } else if (op.opType === 'restore') {
            if (canRevive(op, true)) {
              const cur = state as { item: MemoryItem; edge: MemoryEdge | null } | null;
              const restored: MemoryItem | null = p.item ? this.coerceItem(p.item) : (cur ? this.coerceItem({ ...cur.item, ...((p.after as Record<string, unknown>) ?? {}) }) : null);
              if (restored) {
                const prevItem: MemoryItem | undefined = cur ? cur.item : undefined;
                const nextState: { item: MemoryItem; edge: MemoryEdge | null } = {
                  item: {
                    ...(prevItem ?? restored),
                    ...restored,
                    memoryId: mid,
                    status: restored.status === 'tombstoned' ? 'tombstoned' : 'active',
                  } as MemoryItem,
                  edge: cur?.edge ?? null,
                };
                state = nextState;
                if (restored.status !== 'tombstoned') tombstoneActive = false;
              }
            }
          }
        }

        if (!state) {
          const localRow = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(mid) as any;
          if (localRow) {
            state = { item: rowToItem(localRow), edge: null };
            const erow = this.raw.prepare('SELECT * FROM memory_edges WHERE memory_id=?').get(mid) as any;
            state.edge = erow ? rowToEdge(erow) : null;
          } else if (tombstoneActive) {
            const tsIso = activeTombHlc && activeTombHlc.length >= 24 ? activeTombHlc.slice(0, 24) : nowIso();
            state = {
              item: {
                memoryId: mid,
                namespace: 'personal',
                kind: 'fact',
                subjectType: 'user',
                subjectId: 'user',
                subject: { type: 'user', id: 'user' },
                body: '',
                maturity: 'confirmed',
                status: 'tombstoned',
                sourceKind: 'user_stated',
                confidence: 1,
                validFrom: Number.isFinite(Date.parse(tsIso)) ? tsIso : nowIso(),
                validTo: null,
                recordedAt: nowIso(),
                lastReinforcedAt: nowIso(),
                supersedes: [],
                sensitivity: 'normal',
                scopeNamespace: 'personal',
                rev: 1,
                hlc: activeTombHlc || nowIso(),
                attrs: { pending_edges: true },
                provenance: {},
                allowedPurposes: [],
                pendingEdges: true,
                epistemic: { sourceKind: 'user_stated', confidence: 1 },
                scope: { aclNamespace: 'personal', sensitivity: 'normal', allowedPurposes: [] },
              },
              edge: null,
            };
          }
        }

        if (state) {
          if (tombstoneActive) {
            state.item.status = 'tombstoned';
          } else if (state.item.status === 'tombstoned') {
            state.item.status = 'active';
          }
          const hasRealEdge = Boolean(state.edge && state.edge.predicate && (state.edge.objectEntityId || state.edge.objectLiteral));
          state.item.pendingEdges = !hasRealEdge;
          if (!hasRealEdge) state.item.attrs = { ...state.item.attrs, pending_edges: true };
          else if (state.item.attrs) {
            state.item.attrs = { ...state.item.attrs };
            delete state.item.attrs.pending_edges;
          }
          const existingLocal = this.raw.prepare('SELECT * FROM memory_items WHERE memory_id=?').get(mid) as any;
          state.item.epistemic = { sourceKind: state.item.sourceKind, confidence: state.item.confidence };
          state.item.scope = { aclNamespace: state.item.scopeNamespace, sensitivity: state.item.sensitivity, allowedPurposes: state.item.allowedPurposes };
          state.item.subject = { type: state.item.subjectType, id: state.item.subjectId };
          if (existingLocal) this.updateItemRow(state.item);
          else this.insertItemRow(state.item);
          if (state.edge) this.upsertEdge({ ...state.edge, memoryId: mid });
          this.syncFts(mid, state.item.body, state.item.status === 'tombstoned');
          this.raw.prepare('UPDATE memory_vectors SET rev=? WHERE memory_id=?').run(state.item.rev, mid);
          if (tombstoneActive || state.item.status === 'tombstoned') {
            this.raw
              .prepare('INSERT INTO memory_tombstones (memory_id, hlc, deleted_at, op_id) VALUES (?, ?, ?, ?) ON CONFLICT(memory_id) DO UPDATE SET hlc=excluded.hlc, op_id=COALESCE(excluded.op_id, memory_tombstones.op_id)')
              .run(mid, activeTombHlc || state.item.hlc || nowIso(), nowIso(), activeTombOpId);
          } else {
            this.raw.prepare('DELETE FROM memory_tombstones WHERE memory_id=?').run(mid);
          }
        }
      }

      this.kvSet('indexes_dirty_at', nowIso());
    });

    return { applied: toInsert.length, skippedDuplicate, conflicts: [...conflicts].sort() };
  }

  private sanitizeRemoteEdge(rawEdge: any, memoryId: string): MemoryEdge | null {
    if (!rawEdge || typeof rawEdge !== 'object') return null;
    const predRaw = rawEdge.predicate;
    if (predRaw == null) return null;
    const check = validateOntologyPredicate(String(predRaw).toUpperCase(), this.extraPredicates);
    if (!check.success) return null;
    const objId = rawEdge.objectEntityId ?? rawEdge.object_entity_id ?? null;
    const objLitRaw = rawEdge.objectLiteral ?? rawEdge.object_literal ?? null;
    const objLit = objId ? null : (objLitRaw != null && String(objLitRaw).trim() !== '' ? String(objLitRaw) : null);
    if (!objId && objLit == null) return null;
    const subjectEntityId = String(rawEdge.subjectEntityId ?? rawEdge.subject_entity_id ?? '');
    if (!subjectEntityId) return null;
    return {
      memoryId,
      subjectEntityId,
      predicate: check.value,
      objectEntityId: objId ? String(objId) : null,
      objectLiteral: objId ? null : objLit,
      polarity: rawEdge.polarity === 'negative' || rawEdge.polarity === 'neutral' ? rawEdge.polarity : 'positive',
      strength: rawEdge.strength ?? null,
      qualifiersJson: rawEdge.qualifiersJson ?? rawEdge.qualifiers_json ?? (rawEdge.qualifiers ? JSON.stringify(rawEdge.qualifiers) : null),
    };
  }

  private applyItemField(item: MemoryItem, key: string, value: unknown): void {
    if (key === 'attrs' && value && typeof value === 'object' && !Array.isArray(value)) {
      item.attrs = { ...item.attrs, ...(value as Record<string, unknown>) };
    } else if (key === 'supersedes' && Array.isArray(value)) {
      item.supersedes = [...value];
    } else {
      (item as any)[key] = value;
    }
  }

  private coerceEdge(rawEdge: any, memoryId: string): MemoryEdge {
    return {
      memoryId,
      subjectEntityId: String(rawEdge.subjectEntityId ?? rawEdge.subject_entity_id ?? ''),
      predicate: String(rawEdge.predicate ?? 'RELATED_TO'),
      objectEntityId: rawEdge.objectEntityId ?? rawEdge.object_entity_id ?? null,
      objectLiteral: rawEdge.objectEntityId || rawEdge.object_entity_id
        ? null
        : String(rawEdge.objectLiteral ?? rawEdge.object_literal ?? 'value'),
      polarity: rawEdge.polarity ?? 'positive',
      strength: rawEdge.strength ?? null,
      qualifiersJson: rawEdge.qualifiersJson ?? rawEdge.qualifiers_json ?? (rawEdge.qualifiers ? JSON.stringify(rawEdge.qualifiers) : null),
    };
  }

  private coerceItem(raw: any): MemoryItem {
    const item = { ...raw } as MemoryItem;
    if (!item.subject && item.subjectType && item.subjectId) item.subject = { type: item.subjectType, id: item.subjectId };
    if (!item.subjectType && item.subject) item.subjectType = item.subject.type;
    if (!item.subjectId && item.subject) item.subjectId = item.subject.id;
    item.attrs = item.attrs ?? {};
    item.provenance = item.provenance ?? {};
    if (item.pendingEdges === undefined) item.pendingEdges = Boolean(item.attrs.pending_edges);
    item.supersedes = Array.isArray(item.supersedes) ? item.supersedes : [];
    item.allowedPurposes = Array.isArray(item.allowedPurposes) ? item.allowedPurposes : [];
    item.epistemic = item.epistemic ?? { sourceKind: item.sourceKind, confidence: item.confidence };
    item.scope = item.scope ?? { aclNamespace: item.scopeNamespace, sensitivity: item.sensitivity, allowedPurposes: item.allowedPurposes };
    return item;
  }

  // ---------------------------------------------------------------------------
  // Provisional view, export, render, Skill cards
  // ---------------------------------------------------------------------------

  renderMemoryBlock(item: MemoryItem): string {
    return renderMemoryBlock(item);
  }

  listProvisional(opts?: { namespace?: string; subjectId?: string; limit?: number; includeDormant?: boolean }): MemoryItem[] {
    const where = ["maturity = 'provisional'", "status = 'active'"];
    const params: any[] = [];
    if (opts?.namespace) { where.push('namespace=?'); params.push(opts.namespace); }
    if (opts?.subjectId) { where.push('subject_id=?'); params.push(opts.subjectId); }
    const limit = opts?.limit && opts.limit > 0 ? opts.limit : 1000;
    const rows = this.raw
      .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY last_reinforced_at DESC LIMIT ?`)
      .all(...params, limit) as any[];
    const nowMs = Date.now();
    return rows
      .map(rowToItem)
      .filter((it) => {
        if (opts?.includeDormant !== false) return true;
        const eff = this.discountForMaturity(it.maturity) * this.decayForItem(it.kind, it.maturity, it.lastReinforcedAt, nowMs);
        return eff >= DORMANT_THRESHOLD;
      });
  }

  exportMarkdown(memoryId?: string): string {
    const renderOne = (item: MemoryItem): string => {
      const edge = this.getEdge(item.memoryId);
      const lines: string[] = [];
      lines.push(`# 记忆 ${item.memoryId}`);
      lines.push('');
      lines.push(`- memoryId: ${item.memoryId}`);
      lines.push(`- kind: ${item.kind}`);
      lines.push(`- maturity: ${item.maturity}`);
      lines.push(`- status: ${item.status}`);
      lines.push(`- sourceKind: ${item.sourceKind}`);
      lines.push(`- confidence: ${item.confidence}`);
      lines.push(`- subject: ${item.subjectType}:${item.subjectId}`);
      lines.push(`- namespace: ${item.namespace} (scope: ${item.scopeNamespace})`);
      lines.push(`- sensitivity: ${item.sensitivity}`);
      lines.push(`- validFrom: ${item.validFrom}`);
      lines.push(`- validTo: ${item.validTo ?? 'null'}`);
      lines.push(`- recordedAt: ${item.recordedAt}`);
      lines.push(`- lastReinforcedAt: ${item.lastReinforcedAt}`);
      lines.push(`- rev: ${item.rev}`);
      lines.push(`- hlc: ${item.hlc}`);
      if (item.supersedes.length) lines.push(`- supersedes: ${item.supersedes.join(', ')}`);
      lines.push('');
      lines.push('## 内容');
      lines.push('');
      if (item.maturity !== 'confirmed') lines.push(renderMemoryBlock(item));
      else lines.push(item.body);
      lines.push('');
      if (edge) {
        const obj = edge.objectEntityId ? `entity:${edge.objectEntityId}` : JSON.stringify(edge.objectLiteral);
        lines.push(`## 关系边`);
        lines.push('');
        lines.push(`(${edge.subjectEntityId}) -[${edge.predicate}, ${edge.polarity}]-> ${obj}`);
        lines.push('');
      }
      lines.push('## Provenance');
      lines.push('');
      lines.push('```json');
      lines.push(JSON.stringify(item.provenance ?? {}, null, 2));
      lines.push('```');
      return lines.join('\n');
    };

    if (memoryId) {
      const item = this.getItem(memoryId);
      if (!item) throw new PigException('PIG_NOT_FOUND', `memory not found: ${memoryId}`);
      return renderOne(item);
    }
    const rows = this.raw.prepare("SELECT * FROM memory_items WHERE status != 'tombstoned' ORDER BY recorded_at ASC").all() as any[];
    return rows.map((r) => renderOne(rowToItem(r))).join('\n\n---\n\n');
  }

  /** Memories whose extraction left no reliable triple (pending_edges=1), for background re-extraction. */
  listPendingEdges(opts?: { namespace?: string; limit?: number; caller?: unknown }): MemoryItem[] {
    const where = ['pending_edges = 1', "status = 'active'"];
    const params: any[] = [];
    if (opts?.namespace) { where.push('namespace=?'); params.push(opts.namespace); }
    const limit = opts?.limit && opts.limit > 0 ? Math.min(1000, Math.floor(opts.limit)) : 200;
    const hasCaller = opts !== undefined && Object.prototype.hasOwnProperty.call(opts, 'caller') && opts.caller !== undefined;
    const scanLimit = hasCaller ? Math.min(1000, Math.max(limit, limit * 4)) : limit;
    const rows = this.raw
      .prepare(`SELECT * FROM memory_items WHERE ${where.join(' AND ')} ORDER BY recorded_at DESC LIMIT ?`)
      .all(...params, scanLimit) as any[];
    const items = rows.map(rowToItem);
    if (!hasCaller) return items;
    const out: MemoryItem[] = [];
    for (const item of items) {
      if (out.length >= limit) break;
      if (this.aclCheck) {
        const r = this.aclCheck(opts!.caller, item);
        if (typeof r !== 'boolean' || !r) continue;
      }
      if (item.sensitivity === 'restricted') {
        const c = opts!.caller as any;
        const callerAllowedRestricted = Boolean(
          c && (c.allowRestricted === true || c.canAccessRestricted === true || (c.principalType === 'user' && c.principalId && c.principalId === item.subjectId)),
        );
        if (!callerAllowedRestricted) continue;
      }
      out.push(item);
    }
    return out;
  }

  /**
   * Apply one externally re-extracted triple to an existing pending_edges memory (no new memory row, body untouched).
   * Never overwrites an already-established edge; never clears pending_edges without a valid ontology triple;
   * never boosts maturity/confidence (structural edge backfill is not new evidence). Invalid ontology throws PIG_INVALID_ARGUMENT.
   */
  applyExtractedEdgeForMemory(
    memoryId: string,
    candidate: {
      edge?: ProposeEdgeInput | null;
      predicate?: string;
      objectEntityId?: string | null;
      objectLiteral?: string | null;
    },
    opts?: { batchId?: string | null },
  ): {
    status: 'applied' | 'no_reliable_edge' | 'not_pending' | 'not_found' | 'tombstoned';
    memoryId: string;
    edge?: MemoryEdge | null;
    item?: MemoryItem | null;
  } {
    const cur = this.getItem(String(memoryId));
    if (!cur) return { status: 'not_found', memoryId: String(memoryId) };
    if (cur.status === 'tombstoned') return { status: 'tombstoned', memoryId: cur.memoryId, item: cur };
    const hasFlag = Boolean(cur.pendingEdges) || Boolean(cur.attrs?.pending_edges);
    const existingEdge = this.getEdge(cur.memoryId);
    if (cur.status !== 'active' || !hasFlag || existingEdge) {
      return { status: 'not_pending', memoryId: cur.memoryId, edge: existingEdge, item: cur };
    }

    const fallbackSubject = String(cur.subject?.id ?? (cur as unknown as { subjectId?: string }).subjectId ?? 'user');
    const norm = normalizeEdge(
      candidate.edge ?? null,
      fallbackSubject,
      cur.body,
      candidate.predicate,
      candidate.objectEntityId ?? undefined,
      candidate.objectLiteral ?? undefined,
      { extraPredicates: this.extraPredicates, extraEntityTypes: this.extraEntityTypes },
    );

    return this.db.tx(() => {
      // Re-check pending state inside write transaction for concurrent re-extract workers.
      const freshRow = this.raw.prepare('SELECT status, pending_edges FROM memory_items WHERE memory_id=?').get(cur.memoryId) as { status?: string; pending_edges?: number } | undefined;
      if (!freshRow || freshRow.status !== 'active') return { status: freshRow?.status === 'tombstoned' ? 'tombstoned' : 'not_pending', memoryId: cur.memoryId, item: this.getItem(cur.memoryId) };
      if (this.getEdge(cur.memoryId)) return { status: 'not_pending', memoryId: cur.memoryId, edge: this.getEdge(cur.memoryId), item: this.getItem(cur.memoryId) };

      if (!norm) {
        return { status: 'no_reliable_edge', memoryId: cur.memoryId, item: cur };
      }

      const edgeRow: MemoryEdge = {
        memoryId: cur.memoryId,
        subjectEntityId: norm.subjectEntityId,
        predicate: norm.predicate,
        objectEntityId: norm.objectEntityId,
        objectLiteral: norm.objectLiteral,
        polarity: norm.polarity,
        strength: norm.strength,
        qualifiersJson: norm.qualifiersJson,
      };
      const nextAttrs: Record<string, unknown> = { ...(cur.attrs ?? {}) };
      delete nextAttrs.pending_edges;
      delete nextAttrs.ontologyRejected;
      const nextItem: MemoryItem = {
        ...cur,
        attrs: nextAttrs,
        pendingEdges: false,
        rev: cur.rev + 1,
        hlc: this.nextHlc(),
      };
      this.upsertEdge(edgeRow);
      this.upsertEntityIfMissing(edgeRow.subjectEntityId, norm.subjectEntityType ?? 'Entity', norm.subjectName ?? edgeRow.subjectEntityId, cur.scopeNamespace ?? cur.namespace ?? 'personal');
      if (edgeRow.objectEntityId) {
        this.upsertEntityIfMissing(edgeRow.objectEntityId, norm.objectEntityType ?? 'Entity', norm.objectName ?? edgeRow.objectEntityId, cur.scopeNamespace ?? cur.namespace ?? 'personal');
      }
      this.updateItemRow(nextItem);
      this.writeOp({
        batchId: opts?.batchId ?? genId('reext'),
        memoryId: cur.memoryId,
        opType: 'edge_backfill',
        payload: {
          reason: 'pending_edges_reextract',
          edge: edgeRow,
          before: { rev: cur.rev, pendingEdges: true },
          after: { rev: nextItem.rev, pendingEdges: false },
        },
      });
      return { status: 'applied', memoryId: cur.memoryId, edge: edgeRow, item: nextItem };
    });
  }

  /**
   * Bounded background re-extraction orchestrator for listPendingEdges(). Calls extractFn OUTSIDE any DB transaction
   * (LLM/network allowed); failed/empty extractions never fabricate edges and leave pending_edges intact.
   */
  async reextractPendingEdges(
    extractFn: (item: MemoryItem) => Promise<ProposeEdgeInput | null> | ProposeEdgeInput | null,
    opts?: { namespace?: string; limit?: number; batchId?: string; skip?: (item: MemoryItem) => boolean },
  ): Promise<{
    scanned: number;
    attempted: number;
    applied: number;
    noReliableEdge: number;
    failed: number;
    skipped: number;
    skippedByFilter: number;
    results: Array<{ memoryId: string; status: string; error?: string }>;
  }> {
    if (typeof extractFn !== 'function') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'reextractPendingEdges requires an extractFn callback', { retryable: false });
    }
    const limit = opts?.limit !== undefined ? Math.max(1, Math.min(1000, Math.floor(opts.limit))) : undefined;
    const listed = this.listPendingEdges({ ...(opts?.namespace ? { namespace: opts.namespace } : {}), ...(limit !== undefined ? { limit } : {}) });
    const items = typeof opts?.skip === 'function' ? listed.filter((it) => !opts.skip!(it)) : listed;
    const skippedByFilter = listed.length - items.length;
    const batchId = opts?.batchId ?? genId('reext-batch');
    let applied = 0;
    let noReliableEdge = 0;
    let failed = 0;
    let skipped = 0;
    const results: Array<{ memoryId: string; status: string; error?: string }> = [];

    for (const item of items) {
      let extracted: ProposeEdgeInput | null;
      try {
        extracted = await extractFn(item);
      } catch (err) {
        failed++;
        results.push({ memoryId: item.memoryId, status: 'extract_error', error: String((err as Error)?.message ?? err).slice(0, 200) });
        continue;
      }
      try {
        const r = this.applyExtractedEdgeForMemory(item.memoryId, { edge: extracted }, { batchId });
        if (r.status === 'applied') applied++;
        else if (r.status === 'no_reliable_edge') noReliableEdge++;
        else skipped++;
        results.push({ memoryId: item.memoryId, status: r.status });
      } catch (err) {
        failed++;
        results.push({ memoryId: item.memoryId, status: 'invalid_edge_rejected', error: String((err as Error)?.message ?? err).slice(0, 200) });
      }
    }

    return { scanned: items.length, attempted: items.length, applied, noReliableEdge, failed, skipped, skippedByFilter, results };
  }

  /** Build a structured Skill draft from experience memories (pure deterministic, no LLM). */
  buildSkillDraft(source: string[] | MemoryItem[], opts?: Partial<SkillDraft>): SkillDraft {
    const items: MemoryItem[] = [];
    for (const entry of source ?? []) {
      if (typeof entry === 'string') {
        const found = this.getItem(entry);
        if (found) items.push(found);
      } else if (entry && typeof entry === 'object') {
        items.push(entry);
      }
    }
    const steps = items.map((it, i) => it.summary?.trim() || it.body.trim()).filter(Boolean).slice(0, 12);
    const stepSummaries = steps.map((s, i) => `${i + 1}. ${s.replace(/\s+/g, ' ').slice(0, 200)}`);
    const permSet = new Set<string>();
    for (const it of items) {
      const rp = it.attrs?.requiredPermissions ?? it.attrs?.permissions;
      if (Array.isArray(rp)) for (const p of rp) permSet.add(String(p));
    }
    const topicTag = items.flatMap((it) => (Array.isArray(it.attrs?.tags) ? (it.attrs.tags as string[]) : [])).map(String);
    const draft: SkillDraft = {
      skillId: opts?.skillId,
      name: opts?.name?.trim() || `经验提炼技能-${hashHex(items.map((i) => i.body).join('|')).slice(0, 8)}`,
      description: opts?.description?.trim() || (items[0]?.summary?.trim() || items[0]?.body.trim().slice(0, 120) || '从经验记忆提炼的技能草稿'),
      whenToUse: opts?.whenToUse?.trim() || (items[0]?.attrs?.whenToUse ? String(items[0].attrs.whenToUse) : (items[0] ? `处理与「${items[0].body.trim().slice(0, 32)}」相似的任务情境时` : '遇到同类经验场景时')),
      inputContract: opts?.inputContract ?? {
        type: 'object',
        description: '调用输入契约（由经验来源提炼，供 Evolution 测试与打包确认）',
        properties: {
          goal: { type: 'string', description: '本次任务目标' },
          context: { type: 'string', description: '必要上下文与输入素材引用' },
        },
        sourceMemoryIds: items.map((i) => i.memoryId),
      },
      stepsSummary: opts?.stepsSummary ?? stepSummaries,
      version: opts?.version ?? '0.1.0',
      entryObjectRef: opts?.entryObjectRef ?? '',
      requiredPermissions: opts?.requiredPermissions ?? [...permSet],
      tags: opts?.tags ?? uniq(['skill-draft', ...topicTag]),
      sourceMemoryIds: opts?.sourceMemoryIds ?? items.map((i) => i.memoryId),
    };
    return draft;
  }

  /** One-shot helper for Evolution: distill experience memories into a SkillDraft and persist its index card. */
  createSkillDraftCard(source: string[] | MemoryItem[], opts?: Partial<SkillDraft>): SkillIndexCard {
    return this.recordSkillDraft(this.buildSkillDraft(source, opts));
  }

  /** Persist a Skill draft (with whenToUse, inputContract, stepsSummary) into MemoryCore's skill index cards. */
  recordSkillDraft(draft: SkillDraft): SkillIndexCard {
    if (!draft || !draft.name?.trim()) throw new PigException('PIG_INVALID_ARGUMENT', 'skill draft requires name');
    const skillId = draft.skillId?.trim() || `skill_${hashHex(draft.name + ':' + draft.whenToUse).slice(0, 16)}`;
    const stepText = Array.isArray(draft.stepsSummary)
      ? draft.stepsSummary.join('；')
      : (draft.stepsSummary ? String(draft.stepsSummary) : '');
    const contractText = draft.inputContract !== undefined
      ? (typeof draft.inputContract === 'string' ? draft.inputContract : JSON.stringify(draft.inputContract))
      : '';
    const fullDesc = [
      draft.description?.trim() || draft.name.trim(),
      contractText ? `输入契约：${contractText}` : '',
      stepText ? `步骤概要：${stepText}` : '',
    ].filter(Boolean).join('\n');
    const metadata: Record<string, unknown> = { ...(draft.metadata ?? {}), status: 'draft' };
    if (draft.sourceMemoryIds?.length) metadata.sourceMemoryIds = [...draft.sourceMemoryIds];
    const card: SkillIndexCard = {
      skillId,
      name: draft.name.trim(),
      description: fullDesc,
      whenToUse: draft.whenToUse,
      version: draft.version ?? '0.1.0',
      entryObjectRef: draft.entryObjectRef ?? '',
      requiredPermissions: draft.requiredPermissions ?? [],
      tags: draft.tags ?? ['skill-draft'],
      inputContract: draft.inputContract,
      stepsSummary: draft.stepsSummary,
      metadata,
    };
    return this.recordSkillIndexCard(card);
  }

  recordSkillIndexCard(card: SkillIndexCard): SkillIndexCard {
    if (!card || !card.skillId) throw new PigException('PIG_INVALID_ARGUMENT', 'skill index card requires skillId');
    const norm: SkillIndexCard = {
      skillId: card.skillId,
      name: card.name ?? card.skillId,
      description: card.description ?? '',
      whenToUse: card.whenToUse ?? '',
      version: card.version ?? '0.0.0',
      entryObjectRef: card.entryObjectRef ?? '',
      requiredPermissions: Array.isArray(card.requiredPermissions) ? card.requiredPermissions : [],
      successCount: Number(card.successCount ?? 0),
      failCount: Number(card.failCount ?? 0),
      tags: Array.isArray(card.tags) ? card.tags : [],
      inputContract: card.inputContract,
      stepsSummary: card.stepsSummary,
      metadata: card.metadata,
    };
    const now = nowIso();
    const metadata: Record<string, unknown> = { ...(card.metadata ?? {}) };
    if (card.inputContract !== undefined) metadata.inputContract = card.inputContract;
    if (card.stepsSummary !== undefined) metadata.stepsSummary = card.stepsSummary;
    this.db.tx(() => {
      const existing = this.raw.prepare('SELECT success_count, fail_count, metadata_json FROM skill_index_cards WHERE skill_id=?').get(norm.skillId) as any;
      const sc = existing ? Number(existing.success_count) : norm.successCount!;
      const fc = existing ? Number(existing.fail_count) : norm.failCount!;
      const prevMeta = existing ? safeJsonParse<Record<string, unknown>>(existing.metadata_json, {}) : {};
      this.raw
        .prepare(
          `INSERT INTO skill_index_cards
            (skill_id, name, description, when_to_use, version, entry_object_ref, required_permissions_json, success_count, fail_count, tags_json, created_at, updated_at, metadata_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(skill_id) DO UPDATE SET
             name=excluded.name, description=excluded.description, when_to_use=excluded.when_to_use, version=excluded.version,
             entry_object_ref=excluded.entry_object_ref, required_permissions_json=excluded.required_permissions_json,
             tags_json=excluded.tags_json, updated_at=excluded.updated_at, metadata_json=excluded.metadata_json`,
        )
        .run(
          norm.skillId,
          norm.name,
          norm.description,
          norm.whenToUse,
          norm.version,
          norm.entryObjectRef,
          JSON.stringify(norm.requiredPermissions),
          sc,
          fc,
          JSON.stringify(norm.tags ?? []),
          now,
          now,
          JSON.stringify({ ...prevMeta, ...metadata }),
        );
    });
    return this.getSkillCard(norm.skillId)!;
  }

  private rowToSkillCard(r: any): SkillIndexCard {
    const metadata = safeJsonParse<Record<string, unknown>>(r.metadata_json, {});
    const card: SkillIndexCard = {
      skillId: String(r.skill_id),
      name: String(r.name),
      description: String(r.description ?? ''),
      whenToUse: String(r.when_to_use ?? ''),
      version: String(r.version ?? ''),
      entryObjectRef: String(r.entry_object_ref ?? ''),
      requiredPermissions: safeJsonParse<string[]>(r.required_permissions_json, []),
      successCount: Number(r.success_count ?? 0),
      failCount: Number(r.fail_count ?? 0),
      tags: safeJsonParse<string[]>(r.tags_json, []),
    };
    if (metadata && Object.keys(metadata).length > 0) card.metadata = metadata;
    if (metadata?.inputContract !== undefined) card.inputContract = metadata.inputContract as SkillIndexCard['inputContract'];
    if (metadata?.stepsSummary !== undefined) card.stepsSummary = metadata.stepsSummary as SkillIndexCard['stepsSummary'];
    return card;
  }

  getSkillCard(skillId: string): SkillIndexCard | null {
    const row = this.raw.prepare('SELECT * FROM skill_index_cards WHERE skill_id=?').get(skillId) as any;
    return row ? this.rowToSkillCard(row) : null;
  }

  skillListCandidates(q?: { keywords?: string[]; contextSummary?: string; tags?: string[]; limit?: number } | string): Array<SkillIndexCard & { score?: number; successRate?: number }> {
    const opts = typeof q === 'string' ? { contextSummary: q } : (q ?? {});
    const keywordTerms = [
      ...(Array.isArray(opts.keywords) ? opts.keywords : []),
      ...(opts.contextSummary ? tokenizeForFts(opts.contextSummary).split(' ').filter(Boolean) : []),
    ].map((s) => String(s).toLowerCase().trim()).filter(Boolean);
    const tagFilter = (opts.tags ?? []).map((t) => t.toLowerCase());

    const rows = this.raw.prepare('SELECT * FROM skill_index_cards').all() as any[];
    const scored: Array<SkillIndexCard & { score?: number; successRate?: number; relevanceScore?: number }> = [];
    for (const r of rows) {
      const card = this.rowToSkillCard(r);
      const hay = `${card.name} ${card.description} ${card.whenToUse} ${card.skillId} ${(card.tags ?? []).join(' ')}`.toLowerCase();
      const hayTokens = new Set(tokenizeForFts(hay).split(' ').filter(Boolean));
      let score = 0;
      if (keywordTerms.length > 0) {
        for (const kw of uniq(keywordTerms)) {
          if (kw.length < 2 && !/^[a-z0-9]$/i.test(kw)) continue;
          if (hay.includes(kw) || hayTokens.has(kw)) score += 2;
        }
      } else score = 1;
      for (const tag of tagFilter) {
        if ((card.tags ?? []).some((t) => t.toLowerCase() === tag)) score += 4;
      }
      if (score <= 0) continue;
      const sc = card.successCount ?? 0;
      const fc = card.failCount ?? 0;
      // Laplace-smoothed success rate (0.5 prior on 0 outcomes); real outcomes rank higher.
      const successRate = (sc + 1) / (sc + fc + 2);
      const combinedScore = score * (0.5 + successRate);
      scored.push({ ...card, score: Number(combinedScore.toFixed(6)), relevanceScore: score, successRate: Number(successRate.toFixed(4)) });
    }
    scored.sort((a, b) => {
      if ((b.score ?? 0) !== (a.score ?? 0)) return (b.score ?? 0) - (a.score ?? 0);
      if ((b.successRate ?? 0.5) !== (a.successRate ?? 0.5)) return (b.successRate ?? 0.5) - (a.successRate ?? 0.5);
      return (a.skillId < b.skillId ? -1 : 1);
    });
    return scored.slice(0, opts.limit && opts.limit > 0 ? opts.limit : 10).map(({ relevanceScore, ...rest }) => {
      void relevanceScore;
      return rest;
    });
  }

  recordSkillOutcome(skillId: string, ok: boolean, meta?: Record<string, unknown>): SkillIndexCard | null {
    if (!skillId) throw new PigException('PIG_INVALID_ARGUMENT', 'recordSkillOutcome requires skillId');
    this.db.tx(() => {
      const existing = this.raw.prepare('SELECT metadata_json FROM skill_index_cards WHERE skill_id=?').get(skillId) as any;
      if (!existing) {
        // Never silently drop outcomes even when card row is missing (e.g. outcome arrives before index sync).
        this.raw
          .prepare(`INSERT INTO skill_index_cards (skill_id, name, description, when_to_use, version, entry_object_ref, required_permissions_json, success_count, fail_count, tags_json, created_at, updated_at, metadata_json)
                    VALUES (?, ?, '', '', '0.0.0', '', '[]', 0, 0, '[]', ?, ?, '{}')`)
          .run(skillId, skillId, nowIso(), nowIso());
      }
      if (ok) {
        this.raw.prepare('UPDATE skill_index_cards SET success_count=success_count+1, updated_at=? WHERE skill_id=?').run(nowIso(), skillId);
      } else {
        this.raw.prepare('UPDATE skill_index_cards SET fail_count=fail_count+1, updated_at=? WHERE skill_id=?').run(nowIso(), skillId);
      }
      if (meta && Object.keys(meta).length > 0) {
        const prevMeta = existing ? safeJsonParse<Record<string, unknown>>(existing.metadata_json, {}) : {};
        const lastOutcome = { ok, at: nowIso(), ...meta };
        const outcomes = Array.isArray(prevMeta.recentOutcomes) ? [...prevMeta.recentOutcomes, lastOutcome].slice(-20) : [lastOutcome];
        this.raw.prepare('UPDATE skill_index_cards SET metadata_json=? WHERE skill_id=?').run(JSON.stringify({ ...prevMeta, recentOutcomes: outcomes }), skillId);
      }
    });
    return this.getSkillCard(skillId);
  }

  rebuildIndexes(): void {
    this.db.tx(() => {
      this.raw.prepare('DELETE FROM memory_fts').run();
      const rows = this.raw.prepare('SELECT memory_id, body, status FROM memory_items').all() as any[];
      const ins = this.raw.prepare('INSERT INTO memory_fts (memory_id, tokenized) VALUES (?, ?)');
      for (const r of rows) {
        if (String(r.status) !== 'tombstoned') ins.run(String(r.memory_id), tokenizeForFts(String(r.body)));
      }
      this.kvSet('indexes_rebuilt_at', nowIso());
    });
  }
}

function nowIso(): string {
  return new Date().toISOString();
}
