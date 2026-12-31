import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { isAuthorized } from '@cedar-policy/cedar-wasm/nodejs';
import type { CedarValueJson } from '@cedar-policy/cedar-wasm/nodejs';
import { PigException, toPigException } from '@pig/contract';
import { canonicalJsonStringify, sha256Hex, SqliteDb } from '@pig/storage';
import {
  AiRiskAssessmentSchema,
  DecisionTypeSchema,
  DurationSchema,
  ExecutionPermitSchema,
  GrantSpecSchema,
  RiskBandSchema,
  RiskClassSchema,
  parseDurationTtlMs,
} from './schemas.js';
import type {
  AiRiskAssessment,
  AuthorizeRequest,
  AuthorizeResult,
  CapabilityToken,
  CedarEvaluationInput,
  CedarEvaluationResult,
  DecisionType,
  ExecutionPermit,
  GrantSpec,
  RiskAssessmentInput,
  RiskAssessmentResult,
  RiskBand,
  RiskClass,
} from './schemas.js';
import { buildCedarContext, canonicalParamsHash, normalizeParams } from './params.js';
import type { NormalizeParamsOptions } from './params.js';
import {
  canonicalPublicKeyPem,
  samePublicKey,
  signRevocationRecord,
  verifyRevocationRecordSignature,
} from './revocation-gossip.js';
import type { SignedRevocationRecord } from './revocation-gossip.js';

export { DecisionTypeSchema, DurationSchema, ExecutionPermitSchema, GrantSpecSchema, RiskBandSchema, RiskClassSchema };

export const PANIC_WHITELIST = new Set(['memory.checkpoint', 'task.pause', 'notification.send']);
const GENESIS_HASH = '0'.repeat(64);
const PERMISSION_COOLDOWN_MS = 10 * 60_000;
const PROMPT_WINDOW_MS = 60_000;
const PROMPT_LIMIT_PER_MIN = 3;

export const DEFAULT_CEDAR_POLICIES: string[] = [
  'forbid(principal, action, resource) when { context has targetDeployment && context.targetDeployment == "external_web" && context has sensitivityLevel && context.sensitivityLevel >= 2 };',
];

interface PolicyEntry {
  key: string;
  text: string;
  effect: 'permit' | 'forbid';
  label?: string;
}

interface GrantRow {
  grant_id: string;
  spec_json: string;
  revoked: number;
  created_at: string;
}

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS exec_permits (
  permit_id TEXT PRIMARY KEY,
  principal_id TEXT,
  action TEXT,
  params_hash TEXT,
  resource_ref TEXT,
  aud TEXT,
  permit_batch_id TEXT,
  max_uses INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  signature TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  scope_constraints TEXT,
  normalized_params_json TEXT,
  permit_json TEXT
);
CREATE TABLE IF NOT EXISTS audit_log (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  ts TEXT NOT NULL,
  actor_json TEXT NOT NULL,
  action TEXT NOT NULL,
  params_hash TEXT,
  permit_id TEXT,
  decision TEXT NOT NULL,
  detail_json TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  row_hash TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS grants (
  grant_id TEXT PRIMARY KEY,
  spec_json TEXT NOT NULL,
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS revocations (
  revocation_id TEXT PRIMARY KEY,
  subject_fingerprint TEXT NOT NULL,
  revoked_at INTEGER NOT NULL,
  kind TEXT NOT NULL DEFAULT 'token'
);
CREATE INDEX IF NOT EXISTS idx_revocations_fp ON revocations(subject_fingerprint);
CREATE TABLE IF NOT EXISTS revocation_gossip (
  record_id TEXT PRIMARY KEY,
  subject_fingerprint TEXT NOT NULL,
  issuer_pubkey TEXT NOT NULL,
  revoked_at_ms INTEGER NOT NULL,
  origin_node_id TEXT NOT NULL,
  reason TEXT,
  signature TEXT NOT NULL,
  received_from_node TEXT,
  received_at_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_revocation_gossip_fp_issuer ON revocation_gossip(subject_fingerprint, issuer_pubkey);
CREATE TABLE IF NOT EXISTS revocation_gossip_outbox (
  peer_node_id TEXT NOT NULL,
  record_id TEXT NOT NULL,
  next_attempt_at INTEGER NOT NULL,
  attempt_count INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  enqueued_at INTEGER NOT NULL,
  PRIMARY KEY (peer_node_id, record_id)
);
CREATE INDEX IF NOT EXISTS idx_rev_gossip_outbox_due ON revocation_gossip_outbox(next_attempt_at);
CREATE TABLE IF NOT EXISTS perm_reject_cooldown (
  sig_hash TEXT PRIMARY KEY,
  rejected_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS perm_prompt_log (
  prompt_id TEXT PRIMARY KEY,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS kv_state (
  key TEXT PRIMARY KEY,
  value TEXT
);
CREATE TABLE IF NOT EXISTS cedar_policies (
  policy_key TEXT PRIMARY KEY,
  text TEXT NOT NULL,
  position INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS grant_usage (
  grant_id TEXT PRIMARY KEY,
  used_count INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd_micro INTEGER NOT NULL DEFAULT 0,
  energy_wh_milli INTEGER NOT NULL DEFAULT 0,
  bound_task_id TEXT,
  bound_session_id TEXT,
  updated_at INTEGER NOT NULL
);
`;

export interface PolicyEventHooks {
  onEvent?: (event: Record<string, unknown>) => void | Promise<void>;
  onRevoked?: (event: Record<string, unknown>) => void | Promise<void>;
  onPanic?: (info: { active: boolean; triggeredAt: string }) => void | Promise<void>;
}

export interface PolicyEngineOptions {
  db?: SqliteDb;
  dbDir?: string;
  dbPath?: string;
  policies?: string | string[];
  keyPair?: { publicKeyPem: string; privateKeyPem: string };
  policyBundleName?: string;
  trustStore?: Record<string, string>;
  trustedIssuerKeys?: string[];
  nodeId?: string;
  thresholds?: { lowMax?: number; highMax?: number };
  onEvent?: PolicyEventHooks['onEvent'];
  onRevoked?: PolicyEventHooks['onRevoked'];
  onPanic?: PolicyEventHooks['onPanic'];
}

export interface IssuePermitInput {
  principal: string | { type: string; id: string };
  action?: string;
  resourceRef?: string;
  params?: unknown;
  maxUses?: number;
  ttlMs?: number;
  scopeConstraints?: unknown;
  aud?: string | string[];
  permitBatchId?: string;
  taskId?: string;
  attemptId?: string;
  actions?: string[];
  resourceScope?: string | string[];
}

export interface IssueTaskPermitInput extends Omit<IssuePermitInput, 'action' | 'params'> {
  action?: string;
  params?: unknown;
  taskId: string;
  attemptId?: string;
  expectedDurationMs: number;
  actions?: string[];
  resourceScope?: string | string[];
}

export interface ConsumePermitOptions {
  action?: string;
  params: unknown;
  principalId?: string;
  principal?: string;
  aud?: string;
  taskId?: string;
  attemptId?: string;
  resourceRef?: string;
  bytes?: number;
  context?: Record<string, unknown>;
}

export interface IssueCapabilityTokenInput {
  issuerKeyPair?: { publicKeyPem: string; privateKeyPem: string };
  subjectPubKey: string;
  capabilities: string[];
  resourcePrefixes?: string[];
  constraints: { notBefore?: number; expiresAt: number; aud: string | string[] };
  budgets?: Record<string, number>;
  proofChain?: CapabilityToken[];
  parentToken?: CapabilityToken;
  parentSigningPrivateKey?: string;
  keyId?: string;
}

export interface VerifyCapabilityTokenOptions {
  expectedAud: string;
  rootPublicKeys: string[];
  nowMs?: number;
  requiredCapabilities?: string[];
  budgetCheck?: Record<string, number>;
}

export interface PermissionRequestInput {
  principal: string | { type: string; id: string };
  action: string;
  params?: unknown;
  summary?: string;
  riskScore?: number;
  riskFactors?: string[];
}

export interface AuditEntryInput {
  actor: unknown;
  action: string;
  paramsHash?: string;
  permitId?: string;
  decision: string;
  detail?: unknown;
  policyBundleHash?: string;
  matchedPolicyIds?: string[];
}

function principalToString(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') {
    const o = p as { type?: string; id?: string; principalId?: string };
    if (o.id !== undefined) return o.type ? `${o.type}:${o.id}` : String(o.id);
    if (o.principalId !== undefined) return String(o.principalId);
  }
  return String(p);
}

function principalIdOnly(p: unknown): string {
  if (typeof p === 'string') return p;
  if (p && typeof p === 'object') {
    const o = p as { id?: string; principalId?: string };
    if (o.id !== undefined) return String(o.id);
    if (o.principalId !== undefined) return String(o.principalId);
  }
  return String(p);
}

function omitUndefined<T extends Record<string, unknown>>(obj: T): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) Object.defineProperty(out, k, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

export function permitSigningPayload(permit: ExecutionPermit | Record<string, unknown>): string {
  const p = permit as Record<string, unknown>;
  return canonicalJsonStringify(
    omitUndefined({
      permitId: p.permitId,
      issuerPubKey: p.issuerPubKey,
      principal: p.principal,
      action: p.action,
      resourceRef: p.resourceRef,
      canonicalParamsHash: p.canonicalParamsHash,
      normalizedParams: p.normalizedParams,
      scopeConstraints: p.scopeConstraints,
      aud: p.aud,
      permitBatchId: p.permitBatchId,
      expiresAt: p.expiresAt,
      maxUses: p.maxUses,
    }),
  );
}

export function capabilityTokenSigningPayload(token: Omit<CapabilityToken, 'signature' | 'proofChain'> | CapabilityToken): string {
  const t = token as CapabilityToken;
  return canonicalJsonStringify(
    omitUndefined({
      issuerPubKey: t.issuerPubKey,
      subjectPubKey: t.subjectPubKey,
      capabilities: [...t.capabilities].sort(),
      resourcePrefixes: t.resourcePrefixes ? [...t.resourcePrefixes] : undefined,
      constraints: omitUndefined({
        notBefore: t.constraints.notBefore,
        expiresAt: t.constraints.expiresAt,
        aud: t.constraints.aud,
      }),
      budgets: t.budgets,
      nonce: t.nonce,
      keyId: t.keyId,
    }),
  );
}

export function capabilityTokenFingerprint(token: CapabilityToken): string {
  return sha256Hex(
    canonicalJsonStringify({
      issuerPubKey: token.issuerPubKey,
      subjectPubKey: token.subjectPubKey,
      capabilities: [...token.capabilities].sort(),
      resourcePrefixes: token.resourcePrefixes ?? null,
      constraints: token.constraints,
      budgets: token.budgets ?? null,
      nonce: token.nonce,
    }),
  );
}

function signPayload(payload: string, privateKeyPem: string): string {
  return crypto.sign(null, Buffer.from(payload, 'utf8'), crypto.createPrivateKey(privateKeyPem)).toString('base64');
}

function verifyPayload(payload: string, signature: string, publicKeyPem: string): boolean {
  try {
    return crypto.verify(
      null,
      Buffer.from(payload, 'utf8'),
      crypto.createPublicKey(publicKeyPem),
      Buffer.from(signature, 'base64'),
    );
  } catch {
    return false;
  }
}

export function splitCedarPolicies(text: string): string[] {
  const out: string[] = [];
  let buf = '';
  let inStr = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inLineComment) {
      if (ch === '\n') {
        inLineComment = false;
        buf += ch;
      }
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inStr) {
      buf += ch;
      if (ch === '\\' && next !== undefined) {
        buf += next;
        i++;
      } else if (ch === '"') {
        inStr = false;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      buf += ch;
      continue;
    }
    if (ch === ';') {
      const t = buf.trim();
      if (t) out.push(t.endsWith(';') ? t : `${t};`);
      buf = '';
      continue;
    }
    buf += ch;
  }
  const tail = buf.trim();
  if (tail && /(permit|forbid)\b/.test(tail)) out.push(tail.endsWith(';') ? tail : `${tail};`);
  return out;
}

function parsePolicyEntry(text: string, index: number): PolicyEntry {
  const stripped = text.replace(/@[a-zA-Z0-9_]+\s*\([^)]*\)\s*/g, ' ').trimStart();
  const effect: 'permit' | 'forbid' = /^forbid\b/.test(stripped) ? 'forbid' : 'permit';
  const idMatch = text.match(/@id\s*\(\s*"([^"]+)"\s*\)/);
  const label = idMatch ? idMatch[1] : undefined;
  return { key: `pol_${index}`, text, effect, label };
}

function parseEntityUid(value: string | { type: string; id: string }, defaultType: string): { type: string; id: string } {
  if (typeof value !== 'string') return value;
  const m = value.match(/^([A-Za-z_][A-Za-z0-9_]*)::"?([^"]+)"?$/);
  if (m) return { type: m[1], id: m[2] };
  return { type: defaultType, id: value };
}

function toEpochMs(v: number | string | undefined): number | undefined {
  if (v === undefined) return undefined;
  if (typeof v === 'number') return v;
  const n = Number(v);
  if (Number.isFinite(n)) return n;
  const p = Date.parse(v);
  return Number.isFinite(p) ? p : undefined;
}

function asStringArray(aud: string | string[] | undefined): string[] | undefined {
  if (aud === undefined) return undefined;
  return Array.isArray(aud) ? aud : [aud];
}

function stringSetSubset(child: string[], parent: string[]): boolean {
  if (parent.includes('*')) return true;
  const ps = new Set(parent);
  return child.every((c) => ps.has(c));
}

/** 带路径/域名边界的资源前缀匹配：https://good.com 不匹配 https://good.com.evil.org；/a 匹配 /a/b 不匹配 /ab。 */
export function resourceMatchesBoundary(resource: string, rule: string): boolean {
  if (!rule || rule === '*') return true;
  if (typeof resource !== 'string' || !resource) return false;
  if (resource === rule) return true;
  if (rule.endsWith('*')) return resource.startsWith(rule.slice(0, -1));

  if (rule.includes('://')) {
    try {
      const rUrl = new URL(rule);
      const resUrl = new URL(resource);
      const sameOrigin = rUrl.protocol.toLowerCase() === resUrl.protocol.toLowerCase()
        && rUrl.hostname.toLowerCase() === resUrl.hostname.toLowerCase()
        && rUrl.port === resUrl.port;
      if (!sameOrigin) return false;
      const basePath = rUrl.pathname.replace(/\/+$/, '');
      if (!basePath || basePath === '') return true;
      const resPath = resUrl.pathname;
      return resPath === basePath || resPath.startsWith(basePath + '/');
    } catch {
      // fall through to path/string boundary
    }
  }
  const prefix = rule.endsWith('/') ? rule : `${rule}/`;
  return resource.startsWith(prefix);
}

function domainMatches(hostname: string, ruleDomain: string): boolean {
  const h = hostname.toLowerCase();
  const r = ruleDomain.toLowerCase().replace(/^https?:\/\//, '').split('/')[0].split(':')[0];
  if (!r) return false;
  if (r.startsWith('*.')) return h.endsWith(r.slice(1)) && h.length > r.length - 1;
  return h === r || h.endsWith(`.${r}`);
}

/** 从显式污点标记推导外部不可信输入（支持 context 标志或 params 内嵌标记）。 */
export function detectUntrustedTaint(params: unknown, context?: Record<string, unknown>): boolean {
  const c = context ?? {};
  if (c.paramsContainUntrusted === true || c.untrustedInputs === true || c.tainted === true || c.taint === 'untrusted' || c.trustLevel === 'untrusted') {
    return true;
  }
  const isTaintedNode = (v: unknown, depth: number): boolean => {
    if (!v || typeof v !== 'object' || depth > 2) return false;
    const o = v as Record<string, unknown>;
    if (o.untrusted === true || o.__untrusted === true || o.tainted === true || o.taint === 'untrusted' || o.trust === 'untrusted' || o.trustLevel === 'untrusted' || o.sourceTrust === 'untrusted' || o.sourceTrust === 'external_untrusted') {
      return true;
    }
    for (const val of Object.values(o)) {
      if (val && typeof val === 'object' && isTaintedNode(val, depth + 1)) return true;
    }
    return false;
  };
  return isTaintedNode(params, 0);
}

function buildResourceParents(resource: string): string[] {
  const out: string[] = [];
  if (resource.includes('://')) {
    try {
      const u = new URL(resource);
      out.push(u.origin);
      const segs = u.pathname.split('/').filter(Boolean);
      let acc = u.origin;
      for (const seg of segs) {
        acc = `${acc}/${seg}`;
        if (acc !== resource) out.push(acc);
      }
    } catch {
      // ignore invalid URL
    }
  } else if (resource.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(resource)) {
    const norm = resource.replace(/\\/g, '/');
    const parts = norm.split('/').filter(Boolean);
    let acc = norm.startsWith('/') ? '' : parts.shift() ?? '';
    for (const part of parts) {
      acc = acc === '' || acc.endsWith(':') ? `${acc}/${part}` : `${acc}/${part}`;
      if (acc !== norm) out.push(acc);
    }
  }
  return Array.from(new Set(out.filter(Boolean)));
}

function resourcePrefixSubset(child: string[] | undefined, parent: string[] | undefined): boolean {
  if (!parent || parent.length === 0) return true;
  if (!child || child.length === 0) return false;
  return child.every((cp) => parent.some((pp) => resourceMatchesBoundary(cp, pp) || pp === '*'));
}

export class PolicyEngine {
  readonly db: SqliteDb;
  readonly publicKeyPem: string;
  readonly privateKeyPem: string;
  readonly trustStore: Record<string, string>;
  readonly nodeId?: string;
  readonly trustedIssuerKeys?: string[];
  private readonly ownsDb: boolean;
  private readonly thresholds: { lowMax: number; highMax: number };
  private policyEntries: PolicyEntry[] = [];
  private grantCache: Map<string, GrantSpec> = new Map();
  private revokedFpCache: Set<string> | null = null;
  private policySeq = 0;
  private hooks: PolicyEventHooks = {};

  constructor(opts: PolicyEngineOptions = {}) {
    this.nodeId = opts.nodeId;
    this.trustedIssuerKeys = opts.trustedIssuerKeys ? [...opts.trustedIssuerKeys] : undefined;
    this.hooks = {
      ...(opts.onEvent ? { onEvent: opts.onEvent } : {}),
      ...(opts.onRevoked ? { onRevoked: opts.onRevoked } : {}),
      ...(opts.onPanic ? { onPanic: opts.onPanic } : {}),
    };
    if (opts.keyPair) {
      this.publicKeyPem = opts.keyPair.publicKeyPem;
      this.privateKeyPem = opts.keyPair.privateKeyPem;
    } else {
      const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
      this.publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
      this.privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    }
    this.trustStore = { ...(opts.trustStore ?? {}) };
    this.thresholds = {
      lowMax: opts.thresholds?.lowMax ?? 300,
      highMax: opts.thresholds?.highMax ?? 650,
    };

    if (opts.db) {
      this.db = opts.db;
      this.ownsDb = false;
    } else {
      const dir = opts.dbDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-policy-'));
      fs.mkdirSync(dir, { recursive: true });
      const file = opts.dbPath ?? path.join(dir, 'policy.db');
      this.db = new SqliteDb(file);
      this.ownsDb = true;
    }

    this.db.migrate([{ version: 1000, name: 'pig_policy_core_v1', sql: SCHEMA_SQL }]);
    this.ensureSchema();

    if (opts.policies !== undefined) {
      this.setPolicies(typeof opts.policies === 'string' ? [opts.policies] : opts.policies);
    } else {
      const stored = this.loadPersistedPolicies();
      if (stored.length > 0) {
        this.policyEntries = [];
        this.policySeq = 0;
        stored.forEach((text, i) => {
          this.policyEntries.push({ ...parsePolicyEntry(text, i), key: `pol_${this.policySeq++}` });
        });
      } else {
        this.setPolicies([...DEFAULT_CEDAR_POLICIES]);
      }
    }
  }

  close(): void {
    if (this.ownsDb) {
      try {
        this.db.close();
      } catch {
        // ignore double close
      }
    }
  }

  private ensureSchema(): void {
    const raw = this.rawDb();
    raw.exec(SCHEMA_SQL);
    const cols = raw.prepare('PRAGMA table_info(exec_permits)').all() as Array<{ name: string }>;
    const names = new Set(cols.map((c) => c.name));
    const extra: Record<string, string> = {
      resource_ref: 'TEXT',
      aud: 'TEXT',
      permit_batch_id: 'TEXT',
      scope_constraints: 'TEXT',
      normalized_params_json: 'TEXT',
      permit_json: 'TEXT',
      revoked: 'INTEGER NOT NULL DEFAULT 0',
      used_count: 'INTEGER NOT NULL DEFAULT 0',
    };
    for (const [col, type] of Object.entries(extra)) {
      if (!names.has(col)) raw.exec(`ALTER TABLE exec_permits ADD COLUMN ${col} ${type}`);
    }
  }

  private rawDb(): DatabaseSync {
    const r = (this.db as unknown as { raw: unknown }).raw;
    return (typeof r === 'function' ? (r as () => DatabaseSync).call(this.db) : r) as DatabaseSync;
  }

  // ---------------- Policies & Cedar ----------------

  setEventHooks(hooks: PolicyEventHooks): void {
    this.hooks = { ...this.hooks, ...hooks };
  }

  private loadPersistedPolicies(): string[] {
    try {
      const rows = this.rawDb().prepare('SELECT text FROM cedar_policies ORDER BY position ASC, rowid ASC').all() as Array<{ text: string }>;
      return rows.map((r) => String(r.text));
    } catch {
      return [];
    }
  }

  private persistPoliciesToDb(): void {
    const raw = this.rawDb();
    this.db.tx(() => {
      raw.exec('DELETE FROM cedar_policies');
      const stmt = raw.prepare('INSERT INTO cedar_policies(policy_key, text, position) VALUES (?, ?, ?)');
      this.policyEntries.forEach((e, idx) => {
        stmt.run(e.key, e.text, idx);
      });
    });
  }

  addPolicies(text: string): void {
    const blocks = splitCedarPolicies(text);
    for (const b of blocks) {
      const entry = { ...parsePolicyEntry(b, this.policySeq), key: `pol_${this.policySeq++}` };
      this.policyEntries.push(entry);
    }
    this.persistPoliciesToDb();
  }

  setPolicies(texts: string[]): void {
    this.policyEntries = [];
    this.policySeq = 0;
    for (const t of texts) {
      const blocks = splitCedarPolicies(t);
      for (const b of blocks) {
        this.policyEntries.push({ ...parsePolicyEntry(b, this.policySeq), key: `pol_${this.policySeq++}` });
      }
    }
    this.persistPoliciesToDb();
  }

  getPolicies(): string[] {
    return this.policyEntries.map((e) => e.text);
  }

  getPoliciesHash(): string {
    return sha256Hex(canonicalJsonStringify(this.getPolicies()));
  }

  evaluateCedar(input: CedarEvaluationInput): CedarEvaluationResult {
    const principalUid =
      typeof input.principal === 'string'
        ? input.principal.includes('::')
          ? parseEntityUid(input.principal, 'User')
          : { type: 'User', id: input.principal }
        : { type: input.principal.type, id: input.principal.id };
    const actionUid = { type: 'Action', id: input.action };
    const resourceUid =
      typeof input.resource === 'string'
        ? parseEntityUid(input.resource, 'PigResource')
        : input.resource;
    if (typeof input.resource === 'string' && !input.resource.includes('::')) {
      resourceUid.type = 'PigResource';
      resourceUid.id = input.resource;
    }
    const parents = (input.resourceParents ?? []).map((p) => parseEntityUid(p, 'PigNamespace'));
    const entities: Array<{ uid: { type: string; id: string }; attrs: Record<string, never>; parents: { type: string; id: string }[] }> = [
      { uid: resourceUid, attrs: {}, parents },
    ];
    const seenParent = new Set(parents.map((p) => `${p.type}:${p.id}`));
    for (const p of parents) {
      const key = `${p.type}:${p.id}`;
      if (key !== `${resourceUid.type}:${resourceUid.id}` && seenParent.has(key)) {
        entities.push({ uid: p, attrs: {}, parents: [] });
      }
    }

    const context = buildCedarContext(input.context);
    const staticPolicies: Record<string, string> = {};
    for (const e of this.policyEntries) staticPolicies[e.key] = e.text;

    try {
      if (this.policyEntries.length === 0) {
        return {
          decision: 'deny',
          allowed: false,
          failClosed: false,
          cedarDecision: 'deny',
          errors: [],
          matchedPolicyIds: [],
          reason: [],
        };
      }
      const result = isAuthorized({
        principal: principalUid,
        action: actionUid,
        resource: resourceUid,
        context: context as Record<string, CedarValueJson>,
        policies: { staticPolicies },
        entities,
      });
      if (result.type === 'failure') {
        const errs = (result.errors ?? []).map((e) => (typeof e === 'string' ? e : JSON.stringify(e)));
        return {
          decision: 'deny',
          allowed: false,
          failClosed: true,
          cedarDecision: 'deny',
          errors: errs.length > 0 ? errs : ['cedar_evaluation_failure'],
          matchedPolicyIds: [],
          reason: [],
        };
      }
      const resp = result.response;
      const reasonIds = Array.isArray(resp.diagnostics?.reason) ? resp.diagnostics.reason.map(String) : [];
      const diagErrors = Array.isArray(resp.diagnostics?.errors) ? resp.diagnostics.errors : [];
      const errors = diagErrors.map((er) => {
        if (typeof er === 'string') return er;
        const e = er as { policyId?: string; error?: { message?: string }; message?: string };
        const msg = e?.error?.message ?? e?.message ?? JSON.stringify(er);
        return e?.policyId ? `${e.policyId}: ${msg}` : String(msg);
      });
      const rawContext = input.context ?? {};
      const knownNumKeys = ['riskScore', 'confidenceMilli', 'blastRadiusCount', 'sensitivityLevel', 'nowEpochMs'];
      const knownTypeMismatch = knownNumKeys.some(
        (k) => rawContext[k] !== undefined && (typeof rawContext[k] !== 'number' || !Number.isFinite(rawContext[k] as number)),
      );
      const hasTypeErr = errors.some((e) => e.includes('type error'));
      const failClosed = knownTypeMismatch || hasTypeErr;
      const allowed = resp.decision === 'allow' && !knownTypeMismatch && !hasTypeErr;
      return {
        decision: allowed ? 'allow' : 'deny',
        allowed,
        failClosed,
        cedarDecision: allowed ? 'allow' : 'deny',
        errors,
        matchedPolicyIds: reasonIds,
        reason: reasonIds,
      };
    } catch (err) {
      return {
        decision: 'deny',
        allowed: false,
        failClosed: true,
        cedarDecision: 'deny',
        errors: [`${toPigException(err).code}: ${err instanceof Error ? err.message : String(err)}`],
        matchedPolicyIds: [],
        reason: [],
      };
    }
  }

  // ---------------- Risk ----------------

  assessRisk(input: RiskAssessmentInput): RiskAssessmentResult {
    const reasons: string[] = [];
    const baselineMap: Record<RiskClass, number> = {
      read_only: 120,
      local_write: 350,
      external_side_effect: 580,
      irreversible: 800,
    };
    const riskClass: RiskClass = RiskClassSchema.parse(input.riskClass);
    let score = baselineMap[riskClass];
    reasons.push(`baseline_${riskClass}=${score}`);

    const sensitivity = input.sensitivityLevel ?? this.numParam(input.params, 'sensitivityLevel') ?? 0;
    if (sensitivity >= 2) {
      score += 200;
      reasons.push('sensitivity_level_high_+200');
    }
    if (input.reversible === false) {
      score += 150;
      reasons.push('irreversible_penalty_+150');
    }
    const blast = input.blastRadiusCount ?? this.numParam(input.params, 'blastRadiusCount') ?? 0;
    if (blast >= 100) {
      score += 150;
      reasons.push('blast_radius_large_+150');
    } else if (blast >= 20) {
      score += 80;
      reasons.push('blast_radius_medium_+80');
    } else if (blast >= 5) {
      score += 30;
      reasons.push('blast_radius_small_+30');
    }
    const budgetRemaining = input.budgetRemaining;
    if (typeof budgetRemaining === 'number' && Number.isFinite(budgetRemaining) && budgetRemaining <= 0) {
      score += 120;
      reasons.push('budget_exhausted_+120');
    }

    const lowMax = input.thresholds?.lowMax ?? this.thresholds.lowMax;
    const highMax = input.thresholds?.highMax ?? this.thresholds.highMax;
    const bandOf = (s: number): RiskBand => (s < lowMax ? 'low' : s <= highMax ? 'medium' : 'high');
    const decisionForBand = (b: RiskBand): DecisionType =>
      b === 'low' ? 'auto_allow' : b === 'medium' ? 'policy_allow' : 'require_approval';

    let band = bandOf(score);
    let decision: DecisionType = decisionForBand(band);

    const hasExternalWebForbid =
      input.targetDeployment === 'external_web' &&
      sensitivity >= 2;
    const hasSideEffect =
      riskClass === 'external_side_effect' ||
      riskClass === 'irreversible' ||
      riskClass === 'local_write' ||
      /(write|send|exec|run|delete|remove|update|post|put|publish|grant|authorize|invoke|create|modify|upload|install)/i.test(
        input.action,
      );
    const taintedSideEffect = Boolean(input.paramsContainUntrusted) && hasSideEffect;

    const applyAiOrStatic = (): void => {
      if (input.aiAssessment !== undefined && input.aiAssessment !== null) {
        const obj = input.aiAssessment as Record<string, unknown>;
        if (obj.aiAvailable === false) {
          reasons.push('ai_unavailable');
          if (!(band === 'low' && !taintedSideEffect)) {
            if (decision === 'auto_allow' || decision === 'policy_allow') decision = 'require_approval';
            reasons.push('ai_unavailable_conservative_require_approval');
          }
          return;
        }
        const parsed = AiRiskAssessmentSchema.safeParse(input.aiAssessment);
        if (!parsed.success) {
          reasons.push('ai_assessment_invalid_conservative');
          if (decision === 'auto_allow' || decision === 'policy_allow') decision = 'require_approval';
          band = band === 'low' ? 'medium' : band;
          return;
        }
        const ai: AiRiskAssessment = parsed.data;
        const delta = Math.min(300, Math.max(-100, Math.round(ai.suggestedRiskDelta)));
        score = Math.min(1000, Math.max(0, Math.round(score + delta)));
        band = bandOf(score);
        decision = decisionForBand(band);
        reasons.push(`ai_delta_${delta >= 0 ? '+' : ''}${delta}`, `intent_alignment_${ai.intentAlignmentMilli}`);
      }
    };

    applyAiOrStatic();
    if (taintedSideEffect) {
      if (decision === 'auto_allow' || decision === 'policy_allow') decision = 'require_approval';
      reasons.push('untrusted_params_side_effect_require_approval');
    }
    if (hasExternalWebForbid) {
      decision = 'forbid';
      reasons.push('external_web_sensitive_forbid');
    }
    return { riskScore: Math.min(1000, Math.max(0, Math.round(score))), riskBand: band, decision, reasons };
  }

  evaluateRisk(input: RiskAssessmentInput): RiskAssessmentResult {
    return this.assessRisk(input);
  }

  private numParam(params: unknown, key: string): number | undefined {
    if (params && typeof params === 'object') {
      const v = (params as Record<string, unknown>)[key];
      if (typeof v === 'number' && Number.isFinite(v)) return v;
    }
    return undefined;
  }

  private inferRiskClass(action: string): RiskClass {
    if (/(irreversible|destroy|wipe|format|delete_permanently)/i.test(action)) return 'irreversible';
    if (/(external|publish|send|email|upload|webhook|transfer)/i.test(action)) return 'external_side_effect';
    if (/(write|update|create|delete|exec|run|install|modify|put|post)/i.test(action)) return 'local_write';
    return 'read_only';
  }

  // ---------------- Grants ----------------

  addGrant(specInput: GrantSpec): GrantSpec {
    const parsed = GrantSpecSchema.parse(specInput);
    const durInfo = parseDurationTtlMs(String(parsed.duration));
    const spec: GrantSpec = durInfo.ttlMs !== undefined && parsed.expiresAt === undefined
      ? { ...parsed, expiresAt: (toEpochMs(parsed.createdAt) ?? Date.now()) + durInfo.ttlMs }
      : parsed;
    const createdIso = new Date(toEpochMs(spec.createdAt) ?? Date.now()).toISOString();
    this.rawDb()
      .prepare(
        'INSERT INTO grants(grant_id, spec_json, revoked, created_at) VALUES (?, ?, 0, ?) ON CONFLICT(grant_id) DO UPDATE SET spec_json=excluded.spec_json, revoked=0',
      )
      .run(spec.grantId, JSON.stringify(spec), createdIso);
    this.grantCache.set(spec.grantId, spec);
    this.revokedFpCache = null;
    return spec;
  }

  saveGrant(spec: GrantSpec): GrantSpec {
    return this.addGrant(spec);
  }

  putGrant(spec: GrantSpec): GrantSpec {
    return this.addGrant(spec);
  }

  getGrants(): GrantSpec[] {
    const rows = this.rawDb().prepare('SELECT * FROM grants').all() as unknown as GrantRow[];
    return rows.map((r) => JSON.parse(r.spec_json) as GrantSpec);
  }

  private getGrantUsageRow(grantId: string): { used_count: number; calls: number; tokens: number; cost_usd_micro: number; energy_wh_milli: number; bound_task_id: string | null; bound_session_id: string | null } | undefined {
    return this.rawDb().prepare('SELECT used_count, calls, tokens, cost_usd_micro, energy_wh_milli, bound_task_id, bound_session_id FROM grant_usage WHERE grant_id = ?').get(grantId) as
      | { used_count: number; calls: number; tokens: number; cost_usd_micro: number; energy_wh_milli: number; bound_task_id: string | null; bound_session_id: string | null }
      | undefined;
  }

  /** 查询 Grant 配额账本当前用量（公开只读接口，供权限中心/审计/测试核对）。 */
  getGrantUsage(grantId: string): Record<string, number | string | null> | null {
    const row = this.getGrantUsageRow(grantId);
    return row ? { ...row } : null;
  }

  /** 仅按主体+能力+资源边界粗匹配 Grant（用于判断调用是否落在某个授权声明的作用域内）。 */
  private scopeGrantMatches(spec: GrantSpec, principal: unknown, action: string, resource: string): boolean {
    if (spec.revokedAt !== undefined && toEpochMs(spec.revokedAt)! <= Date.now()) return false;
    const exp = toEpochMs(spec.expiresAt);
    if (exp !== undefined && exp <= Date.now()) return false;
    const pId = principalIdOnly(principal);
    const pFull = principalToString(principal);
    const pType = typeof principal === 'object' && principal !== null && 'type' in principal
      ? String((principal as { type: unknown }).type) : undefined;
    const matchOne = (pat: string): boolean =>
      pat === '*' || pat === pId || pat === pFull || (pType !== undefined && pat === pType)
      || (pat.endsWith('*') && (pId.startsWith(pat.slice(0, -1)) || pFull.startsWith(pat.slice(0, -1))));
    const principalOk = typeof spec.principalPattern === 'string'
      ? matchOne(spec.principalPattern)
      : (!spec.principalPattern.type || !pType || spec.principalPattern.type === pType || spec.principalPattern.type === '*')
        && (!spec.principalPattern.id || matchOne(spec.principalPattern.id));
    if (!principalOk) return false;
    const cap = spec.capability;
    const capOk = cap === '*' || cap === action
      || (cap.endsWith('.*') && action.startsWith(cap.slice(0, -1)))
      || (cap.endsWith('*') && action.startsWith(cap.slice(0, -1)));
    if (!capOk) return false;
    const resources = Array.isArray(spec.resource) ? spec.resource : [spec.resource];
    return resources.some((r) => resourceMatchesBoundary(resource, r));
  }

  private grantMatches(
    spec: GrantSpec,
    principal: unknown,
    action: string,
    resource: string,
    params?: unknown,
    context?: Record<string, unknown>,
  ): { matches: boolean; operationOk: boolean; params?: unknown; context?: Record<string, unknown> } {
    const fail = (): { matches: false; operationOk: false } => ({ matches: false, operationOk: false });
    if (spec.revokedAt !== undefined && toEpochMs(spec.revokedAt)! <= Date.now()) return fail();
    const exp = toEpochMs(spec.expiresAt);
    if (exp !== undefined && exp <= Date.now()) return fail();

    const dur = parseDurationTtlMs(String(spec.duration ?? 'Session'));
    if (dur.ttlMs !== undefined) {
      const baseCreated = toEpochMs(spec.createdAt) ?? 0;
      if (baseCreated > 0 && baseCreated + dur.ttlMs <= Date.now()) return fail();
    }
    const usage = this.getGrantUsageRow(spec.grantId);
    const ctx = context ?? {};
    const pObj = (params && typeof params === 'object' ? params : {}) as Record<string, unknown>;

    // Duration 8 维：Once 最多核销 1 次；Task 绑定 taskId；Session 绑定 sessionId / 过期时间。
    const reqTaskId = (typeof ctx.taskId === 'string' && ctx.taskId) || (typeof pObj.taskId === 'string' && pObj.taskId ? String(pObj.taskId) : undefined);
    if (dur.kind === 'Once' && (usage?.used_count ?? 0) >= 1) return fail();
    if (spec.taskId && reqTaskId !== spec.taskId) return fail();
    if (dur.kind === 'Task') {
      if (!reqTaskId) return fail();
      if (usage?.bound_task_id && usage.bound_task_id !== reqTaskId) return fail();
    }
    const reqSessionId = (typeof ctx.sessionId === 'string' && ctx.sessionId) || spec.sessionId;
    if (spec.sessionId && ctx.sessionId !== undefined && ctx.sessionId !== spec.sessionId) return fail();
    if ((dur.kind === 'Session' || spec.sessionId) && usage?.bound_session_id && usage.bound_session_id !== reqSessionId) return fail();

    let principalOk = false;
    const pId = principalIdOnly(principal);
    const pFull = principalToString(principal);
    const pType =
      typeof principal === 'object' && principal !== null && 'type' in principal
        ? String((principal as { type: unknown }).type)
        : undefined;
    const matchOne = (pat: string): boolean =>
      pat === '*' ||
      pat === pId ||
      pat === pFull ||
      (pType !== undefined && pat === pType) ||
      (pat.endsWith('*') && (pId.startsWith(pat.slice(0, -1)) || pFull.startsWith(pat.slice(0, -1))));
    if (typeof spec.principalPattern === 'string') {
      principalOk = matchOne(spec.principalPattern);
    } else {
      const pat = spec.principalPattern as { type?: string; id?: string };
      principalOk =
        (!pat.type || !pType || pat.type === pType || pat.type === '*') &&
        (!pat.id || matchOne(pat.id));
    }
    if (!principalOk) return fail();

    const cap = spec.capability;
    const capOk =
      cap === '*' ||
      cap === action ||
      (cap.endsWith('.*') && action.startsWith(cap.slice(0, -1))) ||
      (cap.endsWith('*') && action.startsWith(cap.slice(0, -1)));
    if (!capOk) return fail();

    const resources = Array.isArray(spec.resource) ? spec.resource : [spec.resource];
    const resOk = resources.some((r) => resourceMatchesBoundary(resource, r));
    if (!resOk) return fail();

    // Node 维度
    if (spec.node) {
      const localNodeId = this.nodeId ?? (typeof ctx.localNodeId === 'string' ? ctx.localNodeId : 'local');
      const targetNode =
        (typeof ctx.targetNodeId === 'string' && ctx.targetNodeId) ||
        (typeof ctx.nodeId === 'string' && ctx.nodeId) ||
        undefined;
      if (spec.node === 'local_only') {
        if (ctx.isRemote === true) return fail();
        if (targetNode && targetNode !== localNodeId) return fail();
      } else if (spec.node === 'lan_only') {
        const dep = String(ctx.targetDeployment ?? ctx.deployment ?? '').toLowerCase();
        if (dep === 'external_web' || dep === 'cloud') return fail();
      } else if (typeof spec.node === 'object' && Array.isArray(spec.node.nodeIds)) {
        if (!targetNode || !spec.node.nodeIds.includes(targetNode)) return fail();
      }
    }

    // Purpose 维度：声明允许用途时请求用途必须有交集
    if (spec.purpose !== undefined) {
      const allowedPurposes = (Array.isArray(spec.purpose) ? spec.purpose : String(spec.purpose).split(','))
        .map((s) => String(s).trim())
        .filter(Boolean);
      const reqPurp = ctx.purpose ?? pObj.purpose;
      if (reqPurp === undefined || reqPurp === null || reqPurp === '') return fail();
      const requested = Array.isArray(reqPurp) ? reqPurp.map(String) : [String(reqPurp)];
      if (!allowedPurposes.includes('*') && !requested.some((rp) => allowedPurposes.includes(rp))) return fail();
    }

    // DataFlow 维度
    if (spec.dataFlow) {
      const df = spec.dataFlow as unknown;
      const targetDep = String(ctx.targetDeployment ?? ctx.deployment ?? '').toLowerCase();
      const isExternalTarget = targetDep === 'external_web' || targetDep === 'cloud' || ctx.externalNetwork === true;
      if (df === 'owned_nodes_only' || df === 'trusted_lan') {
        if (isExternalTarget) return fail();
      } else if (df && typeof df === 'object' && (df as { kind?: string }).kind === 'explicit_urls') {
        const urls = ((df as { urls?: string[] }).urls ?? []).map(String);
        const targetUrl = ctx.url ?? pObj.url ?? pObj.baseUrl;
        if (targetUrl !== undefined) {
          if (!urls.some((u) => resourceMatchesBoundary(String(targetUrl), u))) return fail();
        }
      } else if (df && typeof df === 'object' && (df as { kind?: string }).kind === 'approved_cloud_providers') {
        if (isExternalTarget) {
          const providers = ((df as { providers?: string[] }).providers ?? []).map(String);
          const prov = ctx.providerId ?? ctx.provider ?? pObj.providerId;
          if (prov === undefined || !(providers.includes('*') || providers.includes(String(prov)))) return fail();
        }
      }
    }

    return { matches: true, operationOk: true };
  }

  private checkOperationConstraints(
    spec: GrantSpec,
    params: unknown,
    context?: Record<string, unknown>,
  ): boolean {
    const op = spec.operation;
    if (!op) return true;
    const p = (params ?? {}) as Record<string, unknown>;
    const c = context ?? {};
    if (op.maxRows !== undefined) {
      let rows: number | undefined;
      for (const cand of [p.maxRows, p.limit, p.rowCount, c.maxRows, c.rowCount, (op as Record<string, unknown>).defaultMaxRows, c.defaultMaxRows]) {
        if (typeof cand === 'number' && Number.isFinite(cand)) {
          rows = cand;
          break;
        }
      }
      if (rows === undefined && Array.isArray(p.rows)) rows = p.rows.length;
      if (rows === undefined) return false; // 声明 maxRows 却未给出行数上限：保守拒绝
      if (rows > op.maxRows) return false;
    }
    if (op.allowedMethods && op.allowedMethods.length > 0) {
      const m = p.method ?? c.method ?? p.httpMethod ?? c.defaultMethod ?? (op as Record<string, unknown>).defaultMethod;
      if (m === undefined) return false; // 未提供 method 且不在默认白名单：保守拒绝
      const ms = String(m).toUpperCase();
      if (!op.allowedMethods.some((am) => am.toUpperCase() === ms || am === '*')) return false;
    }
    if (op.allowedCommands && op.allowedCommands.length > 0) {
      const cmd = p.command ?? c.command ?? (Array.isArray(p.argv) ? p.argv[0] : undefined) ?? c.defaultCommand ?? (op as Record<string, unknown>).defaultCommand;
      if (cmd === undefined) return false;
      const cs = String(cmd);
      const base = cs.split(/[\\/]/).pop() ?? cs;
      const head = cs.split(/\s+/)[0] ?? cs;
      if (
        !op.allowedCommands.some(
          (ac) => ac === '*' || ac === cs || ac === base || ac === head,
        )
      ) {
        return false;
      }
    }
    return true;
  }

  /** 在原子事务中预扣 Grant 配额/Once 使用计数并绑定 Task/Session；超限或绑定不符返回 ok:false。 */
  private tryConsumeGrantQuota(spec: GrantSpec, req: AuthorizeRequest): { ok: boolean; reason?: string } {
    const limits = spec.limits ?? {};
    const dur = parseDurationTtlMs(String(spec.duration ?? 'Session'));
    const ctx = (req.context ?? {}) as Record<string, unknown>;
    const p = (req.params && typeof req.params === 'object' ? req.params : {}) as Record<string, unknown>;
    const numOrZero = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    const tokenDelta = numOrZero(ctx.tokenUsage ?? ctx.tokens ?? p.tokens ?? ctx.estimatedTokens);
    const costDelta = numOrZero(ctx.costUsdMicro ?? p.costUsdMicro);
    const energyDelta = numOrZero(ctx.energyWhMilli ?? p.energyWhMilli);
    const taskId = (typeof ctx.taskId === 'string' && ctx.taskId) || (typeof req.taskId === 'string' && req.taskId) || (typeof p.taskId === 'string' && p.taskId ? p.taskId : null);
    const sessionId = (typeof ctx.sessionId === 'string' && ctx.sessionId) || (req.sessionId ?? spec.sessionId) || null;
    const now = Date.now();

    try {
      return this.db.tx(() => {
        const raw = this.rawDb();
        raw
          .prepare(
            'INSERT OR IGNORE INTO grant_usage(grant_id, used_count, calls, tokens, cost_usd_micro, energy_wh_milli, bound_task_id, bound_session_id, updated_at) VALUES (?, 0, 0, 0, 0, 0, NULL, NULL, ?)',
          )
          .run(spec.grantId, now);
        const row = this.getGrantUsageRow(spec.grantId)!;
        if (dur.kind === 'Once' && Number(row.used_count) >= 1) return { ok: false, reason: 'once_exhausted' };
        if (limits.maxCalls !== undefined && Number(row.calls) + 1 > limits.maxCalls) return { ok: false, reason: 'maxCalls' };
        if (limits.maxTokens !== undefined && Number(row.tokens) + tokenDelta > limits.maxTokens) return { ok: false, reason: 'maxTokens' };
        if (limits.maxCostUsdMicro !== undefined && Number(row.cost_usd_micro) + costDelta > limits.maxCostUsdMicro) return { ok: false, reason: 'maxCostUsdMicro' };
        if (limits.maxEnergyWhMilli !== undefined && Number(row.energy_wh_milli) + energyDelta > limits.maxEnergyWhMilli) return { ok: false, reason: 'maxEnergyWhMilli' };
        if (limits.maxConcurrent !== undefined && typeof ctx.activeCalls === 'number' && ctx.activeCalls >= limits.maxConcurrent) {
          return { ok: false, reason: 'maxConcurrent' };
        }
        const bindTask = dur.kind === 'Task' || Boolean(spec.taskId);
        const bindSession = dur.kind === 'Session' || Boolean(spec.sessionId);
        if (spec.taskId && taskId !== spec.taskId) return { ok: false, reason: 'task_binding_mismatch' };
        if (bindTask && row.bound_task_id && row.bound_task_id !== taskId) return { ok: false, reason: 'task_binding_mismatch' };
        if (bindSession && row.bound_session_id && row.bound_session_id !== sessionId) return { ok: false, reason: 'session_binding_mismatch' };
        raw
          .prepare(
            'UPDATE grant_usage SET used_count = used_count + 1, calls = calls + 1, tokens = tokens + ?, cost_usd_micro = cost_usd_micro + ?, energy_wh_milli = energy_wh_milli + ?, bound_task_id = COALESCE(bound_task_id, ?), bound_session_id = COALESCE(bound_session_id, ?), updated_at = ? WHERE grant_id = ?',
          )
          .run(tokenDelta, costDelta, energyDelta, bindTask ? taskId : null, bindSession ? sessionId : null, now, spec.grantId);
        return { ok: true };
      });
    } catch {
      return { ok: false, reason: 'quota_tx_error' };
    }
  }

  /** 审计包哈希：sha256(canonicalJson({ policies: getPolicies(), grants: getGrants() }))。 */
  getPolicyBundleHash(): string {
    return sha256Hex(canonicalJsonStringify({ policies: this.getPolicies(), grants: this.getGrants() }));
  }

  // ---------------- Authorize ----------------

  async authorize(req: AuthorizeRequest): Promise<AuthorizeResult> {
    const riskInput: RiskAssessmentInput = {
      riskClass: req.riskClass ?? this.inferRiskClass(req.action),
      action: req.action,
      params: req.params,
      targetDeployment: req.targetDeployment ?? (req.context?.targetDeployment as string | undefined),
      sensitivityLevel:
        req.sensitivityLevel ?? (typeof req.context?.sensitivityLevel === 'number' ? req.context.sensitivityLevel : undefined),
      paramsContainUntrusted:
        req.paramsContainUntrusted ?? detectUntrustedTaint(req.params, req.context),
      reversible: req.reversible ?? (typeof req.context?.reversible === 'boolean' ? req.context.reversible : undefined),
      aiAssessment: req.aiAssessment ?? req.context?.aiAssessment,
      blastRadiusCount: typeof req.context?.blastRadiusCount === 'number' ? req.context.blastRadiusCount : undefined,
      budgetRemaining: typeof req.context?.budgetRemaining === 'number' ? req.context.budgetRemaining : undefined,
    };
    const risk = this.assessRisk(riskInput);
    let matchedPolicyIds: string[] = [];
    let policyBundleHash: string | undefined;
    try {
      policyBundleHash = this.getPolicyBundleHash();
    } catch {
      policyBundleHash = undefined;
    }
    const aiObj = (req.aiAssessment ?? req.context?.aiAssessment) as Record<string, unknown> | undefined;
    const aiReason = aiObj && typeof aiObj.reasonSummary === 'string' ? aiObj.reasonSummary : undefined;
    let permitIdForAudit: string | undefined;
    if (req.permitTicket) {
      if (typeof req.permitTicket === 'object') permitIdForAudit = req.permitTicket.permitId;
      else {
        const p = this.resolvePermitObject(req.permitTicket);
        permitIdForAudit = p?.permitId ?? (req.permitTicket.startsWith('permit_') ? req.permitTicket : undefined);
      }
    }

    const finish = (d: DecisionType, r: string, g?: string, grantSpec?: GrantSpec): AuthorizeResult => {
      let decision = d;
      let reason = r;
      if ((decision === 'auto_allow' || decision === 'policy_allow') && grantSpec) {
        const quota = this.tryConsumeGrantQuota(grantSpec, req);
        if (!quota.ok) {
          decision = 'require_approval';
          reason = `grant_quota_or_duration_limit:${quota.reason ?? 'exceeded'}`;
        }
      }
      const audit = this.appendAudit({
        actor: req.principal,
        action: req.action,
        paramsHash: req.params !== undefined ? canonicalParamsHash(req.params) : undefined,
        permitId: permitIdForAudit,
        decision,
        detail: {
          reason,
          grantId: g,
          resource: req.resource,
          riskBand: risk.riskBand,
          riskScore: risk.riskScore,
          riskReasons: risk.reasons,
          policyBundleHash,
          matchedPolicyIds,
          ...(permitIdForAudit ? { permitId: permitIdForAudit } : {}),
          ...(aiReason ? { aiReason, aiReasonSummary: aiReason } : {}),
        },
      });
      return {
        decision,
        allowed: decision === 'auto_allow' || decision === 'policy_allow',
        riskBand: risk.riskBand,
        riskScore: risk.riskScore,
        reason,
        grantId: g,
        auditSeq: audit.seq,
      };
    };

    if (this.isPanicActive() && !PANIC_WHITELIST.has(req.action)) {
      return finish('forbid', 'panic_mode_active');
    }

    if (risk.decision === 'forbid') {
      return finish('forbid', `risk_forbid:${risk.reasons.join(',')}`);
    }

    const reqTaskId = req.taskId ?? (typeof req.context?.taskId === 'string' ? req.context.taskId : undefined);
    const reqAttemptId = req.attemptId ?? (typeof req.context?.attemptId === 'string' ? req.context.attemptId : undefined);

    // Validate permit ticket if supplied (non-consuming precheck; gateway consumes at execution).
    if (req.permitTicket && !req.skipPermitPrecheck) {
      const permit = this.resolvePermitObject(req.permitTicket);
      if (!permit) return finish('forbid', 'permit_ticket_not_found');
      const ticketCheck = this.validatePermitStatic(permit, req.action, req.params, req.expectedAud, {
        taskId: reqTaskId,
        attemptId: reqAttemptId,
        resourceRef: req.resource,
        context: req.context,
      });
      if (!ticketCheck.ok) return finish('forbid', ticketCheck.reason ?? 'permit_invalid');
      if (ticketCheck.permit?.maxUses !== undefined) {
        const row = this.rawDb().prepare('SELECT used_count, max_uses FROM exec_permits WHERE permit_id=?').get(permit.permitId) as
          | { used_count: number; max_uses: number }
          | undefined;
        if (row && row.used_count >= row.max_uses) return finish('forbid', 'permit_exhausted');
      }
    }

    const cedarContext: Record<string, unknown> = {
      riskScore: risk.riskScore,
      ...(req.context ?? {}),
    };
    if (req.targetDeployment !== undefined) cedarContext.targetDeployment = req.targetDeployment;
    if (riskInput.sensitivityLevel !== undefined) cedarContext.sensitivityLevel = riskInput.sensitivityLevel;
    if (riskInput.paramsContainUntrusted !== undefined) cedarContext.paramsContainUntrusted = riskInput.paramsContainUntrusted;

    const ctxParents = Array.isArray(req.context?.resourceParents)
      ? (req.context!.resourceParents as unknown[]).filter((x): x is string => typeof x === 'string')
      : [];
    const resourceParents = Array.from(new Set([...ctxParents, ...buildResourceParents(req.resource)]));

    const cedar = this.evaluateCedar({
      principal: typeof req.principal === 'string' ? req.principal : { type: req.principal.type, id: req.principal.id },
      action: req.action,
      resource: req.resource,
      context: cedarContext,
      resourceParents,
    });
    matchedPolicyIds = cedar.matchedPolicyIds;

    const explicitForbid = cedar.reason.some((id) => {
      const entry = this.policyEntries.find((e) => e.key === id || e.label === id);
      return entry?.effect === 'forbid';
    });

    // Find active grants in DB.
    const rows = this.rawDb().prepare('SELECT * FROM grants WHERE revoked = 0').all() as unknown as GrantRow[];
    let matchedGrant: GrantSpec | undefined;
    let grantOpOk = true;
    let anyScopeGrant = false;
    for (const r of rows) {
      let spec: GrantSpec;
      try {
        spec = JSON.parse(r.spec_json) as GrantSpec;
      } catch {
        continue;
      }
      if (!anyScopeGrant && this.scopeGrantMatches(spec, req.principal, req.action, req.resource)) {
        anyScopeGrant = true;
      }
      const grantCtx = req.taskId && !(req.context && typeof req.context.taskId === 'string') ? { ...(req.context ?? {}), taskId: req.taskId } : req.context;
      if (!this.grantMatches(spec, req.principal, req.action, req.resource, req.params, grantCtx).matches) continue;
      const opOk = this.checkOperationConstraints(spec, req.params, req.context);
      if (!matchedGrant || (opOk && !grantOpOk)) {
        matchedGrant = spec;
        grantOpOk = opOk;
      }
    }

    // Cedar 显式 forbid / failClosed 恒优先于任何 Grant / Permit / 默认放行。
    if (explicitForbid || cedar.failClosed) {
      return finish('forbid', explicitForbid ? 'cedar_forbid' : `cedar_error:${cedar.errors.join(';')}`);
    }

    // 调用落在某活动 Grant 的作用域内但未通过其 8 维约束（Once 已用、node/purpose/duration/dataFlow/limits 不符）：
    // 不允许借默认低风险 Cedar permit 静默绕过该 Grant 约束（显式 permit 除外）。
    if (anyScopeGrant && !matchedGrant) {
      const onlyDefaultRules = cedar.reason.every((id) => {
        const entry = this.policyEntries.find((e) => e.key === id || e.label === id);
        return entry ? DEFAULT_CEDAR_POLICIES.includes(entry.text) : false;
      });
      if (cedar.decision !== 'allow' || onlyDefaultRules) {
        if (!req.permitTicket) return finish('require_approval', 'grant_scope_constraint_not_satisfied');
      }
    }

    if (cedar.decision === 'allow') {
      if (!grantOpOk) return finish('require_approval', 'grant_operation_constraint_exceeded', matchedGrant?.grantId, matchedGrant);
      if (risk.decision === 'require_approval') return finish('require_approval', 'risk_requires_approval', matchedGrant?.grantId, matchedGrant);
      const autoEntry = cedar.reason.some((id) => {
        const entry = this.policyEntries.find((e) => e.key === id || e.label === id);
        return entry?.label?.startsWith('auto_allow') || entry?.text?.startsWith('@id("auto_allow');
      });
      return finish(autoEntry ? 'auto_allow' : 'policy_allow', 'cedar_permit_allow', matchedGrant?.grantId, matchedGrant);
    }

    // Implicit or non-forbid Cedar deny.
    if (matchedGrant) {
      if (!grantOpOk) return finish('require_approval', 'grant_operation_constraint_exceeded', matchedGrant.grantId, matchedGrant);
      if (risk.decision === 'require_approval') return finish('require_approval', 'risk_requires_approval', matchedGrant.grantId, matchedGrant);
      return finish('policy_allow', 'grant_allow', matchedGrant.grantId, matchedGrant);
    }
    if (req.permitTicket) {
      // 有效 Permit 票本身即代表已获批准的一次性授权凭证（静态验签/参数/作用域/未核销已在上文校验通过）。
      return finish('policy_allow', 'permit_ticket_allow');
    }
    // Gateway 统一执行入口的本地基线策略（仅由 CapabilityGateway 传入 allowLocalBaseline）：
    // 非 read_only 免检——调用已完整经过 assessRisk / Cedar forbid / panic / Grant 约束 / Permit 预检并写入审计哈希链。
    // 直调 policy.authorize（如 ConnectorManager、Workflow 预检）不带此标志，保持原有隐式拒绝 require_approval 语义。
    if (req.allowLocalBaseline) {
      const effRiskClass = riskInput.riskClass;
      if (effRiskClass === 'read_only' && risk.decision === 'auto_allow') {
        return finish('auto_allow', 'gateway_local_readonly_baseline_allow', undefined);
      }
      if (effRiskClass === 'local_write' && risk.decision === 'policy_allow' && risk.riskBand === 'medium' && !riskInput.paramsContainUntrusted) {
        return finish('policy_allow', 'gateway_local_write_baseline_allow', undefined);
      }
    }
    return finish('require_approval', 'no_matching_policy_or_grant');
  }

  // ---------------- Params ----------------

  normalizeParams(params: unknown, opts?: NormalizeParamsOptions): unknown {
    return normalizeParams(params, opts);
  }

  canonicalParamsHash(params: unknown, opts?: NormalizeParamsOptions): string {
    return canonicalParamsHash(params, opts);
  }

  // ---------------- Permits ----------------

  issuePermit(input: IssuePermitInput): ExecutionPermit {
    const actions = Array.isArray(input.actions) && input.actions.length > 0 ? input.actions.map(String) : undefined;
    const multiStep = Boolean(actions || input.resourceScope !== undefined || input.params === undefined);
    if (!input.action && !multiStep) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'issuePermit requires action');
    }
    const action = input.action ?? '*';
    const normalized = normalizeParams(input.params, { redactUserInfo: true });
    const paramsHash = multiStep
      ? `multistep:${sha256Hex(canonicalJsonStringify({ taskId: input.taskId, actions, resourceScope: input.resourceScope ?? null }))}`
      : canonicalParamsHash(input.params);
    const permitId = `permit_${crypto.randomUUID().replace(/-/g, '')}`;
    const ttlMs = input.ttlMs ?? 5 * 60_000;
    const baseSc: Record<string, unknown> =
      input.scopeConstraints && typeof input.scopeConstraints === 'object'
        ? { ...(input.scopeConstraints as Record<string, unknown>) }
        : input.scopeConstraints !== undefined
          ? { value: input.scopeConstraints }
          : {};
    if (input.taskId !== undefined) baseSc.taskId = input.taskId;
    if (input.attemptId !== undefined) baseSc.attemptId = input.attemptId;
    if (actions) baseSc.actions = actions;
    if (input.resourceScope !== undefined) baseSc.resourceScope = input.resourceScope;
    if (multiStep) baseSc.multiStep = true;
    const scopeConstraints: unknown = Object.keys(baseSc).length > 0 ? baseSc : undefined;
    const unsigned = omitUndefined({
      permitId,
      issuerPubKey: this.publicKeyPem,
      principal: input.principal,
      action,
      resourceRef: input.resourceRef,
      canonicalParamsHash: paramsHash,
      normalizedParams: normalized,
      scopeConstraints,
      aud: input.aud,
      permitBatchId: input.permitBatchId,
      expiresAt: Date.now() + ttlMs,
      maxUses: input.maxUses ?? 1,
    }) as unknown as ExecutionPermit;
    const signature = signPayload(permitSigningPayload(unsigned), this.privateKeyPem);
    const permit: ExecutionPermit = { ...unsigned, usedCount: 0, signature };
    this.persistPermit(permit);
    return permit;
  }

  issueTaskPermit(input: IssueTaskPermitInput): ExecutionPermit {
    const expiresIn = input.ttlMs !== undefined ? input.ttlMs : input.expectedDurationMs * 2 + 3_600_000;
    const permitBatchId = input.permitBatchId ?? `batch_${input.taskId}`;
    const multiStep = Boolean(input.actions?.length || input.resourceScope !== undefined || input.params === undefined || input.action === undefined);
    const scopeConstraints = {
      ...(typeof input.scopeConstraints === 'object' && input.scopeConstraints !== null
        ? (input.scopeConstraints as Record<string, unknown>)
        : {}),
      taskId: input.taskId,
      ...(input.attemptId !== undefined ? { attemptId: input.attemptId } : {}),
      ...(input.actions?.length ? { actions: input.actions.map(String) } : {}),
      ...(input.resourceScope !== undefined ? { resourceScope: input.resourceScope } : {}),
      ...(multiStep ? { multiStep: true } : {}),
    };
    return this.issuePermit({
      ...input,
      action: input.action ?? (input.actions?.length === 1 ? input.actions[0] : '*'),
      params: multiStep ? undefined : input.params,
      ttlMs: expiresIn,
      permitBatchId,
      scopeConstraints,
      maxUses: input.maxUses ?? 100,
    });
  }

  private isMultiStepPermit(permit: ExecutionPermit): boolean {
    const sc = permit.scopeConstraints as Record<string, unknown> | undefined;
    return Boolean(sc && typeof sc === 'object' && sc.multiStep === true);
  }

  private persistPermit(permit: ExecutionPermit): void {
    this.insertPermitRow(permit, false);
  }

  private insertPermitRow(permit: ExecutionPermit, onlyIfAbsent: boolean): void {
    const storedForJson = { ...permit, usedCount: 0 };
    const sql = onlyIfAbsent
      ? `INSERT OR IGNORE INTO exec_permits(
          permit_id, principal_id, action, params_hash, resource_ref, aud, permit_batch_id,
          max_uses, used_count, expires_at, signature, revoked, scope_constraints, normalized_params_json, permit_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)`
      : `INSERT INTO exec_permits(
          permit_id, principal_id, action, params_hash, resource_ref, aud, permit_batch_id,
          max_uses, used_count, expires_at, signature, revoked, scope_constraints, normalized_params_json, permit_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(permit_id) DO UPDATE SET
          principal_id=excluded.principal_id, action=excluded.action, params_hash=excluded.params_hash,
          resource_ref=excluded.resource_ref, aud=excluded.aud, permit_batch_id=excluded.permit_batch_id,
          max_uses=excluded.max_uses, expires_at=excluded.expires_at, signature=excluded.signature,
          scope_constraints=excluded.scope_constraints, normalized_params_json=excluded.normalized_params_json,
          permit_json=excluded.permit_json`;
    this.rawDb()
      .prepare(sql)
      .run(
        permit.permitId,
        principalToString(permit.principal),
        permit.action,
        permit.canonicalParamsHash,
        permit.resourceRef ?? null,
        permit.aud !== undefined ? JSON.stringify(permit.aud) : null,
        permit.permitBatchId ?? null,
        permit.maxUses,
        permit.expiresAt,
        permit.signature,
        permit.scopeConstraints !== undefined ? JSON.stringify(permit.scopeConstraints) : null,
        JSON.stringify(permit.normalizedParams ?? null),
        JSON.stringify(storedForJson),
      );
  }

  private rowToPermit(row: Record<string, unknown>): ExecutionPermit | null {
    if (row.permit_json && typeof row.permit_json === 'string') {
      try {
        const parsed = ExecutionPermitSchema.parse(JSON.parse(row.permit_json));
        return { ...parsed, usedCount: Number(row.used_count ?? parsed.usedCount ?? 0) };
      } catch {
        // fall through to column reconstruction
      }
    }
    let scopeConstraints: unknown;
    if (typeof row.scope_constraints === 'string' && row.scope_constraints) {
      try {
        scopeConstraints = JSON.parse(row.scope_constraints);
      } catch {
        scopeConstraints = row.scope_constraints;
      }
    }
    let normalizedParams: unknown;
    if (typeof row.normalized_params_json === 'string') {
      try {
        normalizedParams = JSON.parse(row.normalized_params_json);
      } catch {
        normalizedParams = undefined;
      }
    }
    const p: Record<string, unknown> = omitUndefined({
      permitId: String(row.permit_id),
      principal: String(row.principal_id ?? ''),
      action: String(row.action ?? ''),
      resourceRef: row.resource_ref ? String(row.resource_ref) : undefined,
      canonicalParamsHash: String(row.params_hash ?? ''),
      normalizedParams,
      scopeConstraints,
      aud: typeof row.aud === 'string' && row.aud.startsWith('[') ? JSON.parse(row.aud) : row.aud ? String(row.aud) : undefined,
      permitBatchId: row.permit_batch_id ? String(row.permit_batch_id) : undefined,
      expiresAt: Number(row.expires_at),
      maxUses: Number(row.max_uses),
    });
    const signature = String(row.signature ?? '');
    if (signature.startsWith('sha256:')) {
      return { ...(p as unknown as ExecutionPermit), usedCount: Number(row.used_count ?? 0), signature };
    }
    return { ...(p as unknown as ExecutionPermit), usedCount: Number(row.used_count ?? 0), signature };
  }

  private resolvePermitObject(permitIdOrToken: string | ExecutionPermit): ExecutionPermit | null {
    const raw = this.rawDb();
    if (typeof permitIdOrToken === 'object' && permitIdOrToken !== null) {
      const row = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(permitIdOrToken.permitId) as
        | Record<string, unknown>
        | undefined;
      return row ? this.rowToPermit(row) : permitIdOrToken;
    }
    const str = String(permitIdOrToken);
    const row = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(str) as
      | Record<string, unknown>
      | undefined;
    if (row) return this.rowToPermit(row);
    // Try encoded JSON token (JSON or base64url).
    for (const candidate of [str, Buffer.from(str, 'base64url').toString('utf8')]) {
      try {
        const obj = JSON.parse(candidate) as ExecutionPermit;
        if (obj && typeof obj.permitId === 'string') {
          const r2 = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(obj.permitId) as
            | Record<string, unknown>
            | undefined;
          if (r2) return this.rowToPermit(r2);
          if (typeof obj.signature === 'string') return obj;
        }
      } catch {
        // not JSON
      }
    }
    return null;
  }

  private permitPublicKey(permit: ExecutionPermit): string {
    const issuer = (permit as unknown as Record<string, unknown>).issuerPubKey;
    if (typeof issuer === 'string' && issuer.includes('BEGIN PUBLIC KEY')) return issuer;
    return this.publicKeyPem;
  }

  /**
   * 自包含跨机 Permit 签发者公钥信任策略：
   * - 本机公钥恒可信；issuerPubKey 缺失的旧票回退本机公钥验签。
   * - 显式配置了 trustedIssuerKeys 或 trustStore 时，签发者公钥必须在受信集合内（fail-closed）。
   * - 未配置任何受信列表时允许按自包含签名验签（仍受原子核销、过期、参数/作用域、吊销表约束）。
   */
  private isPermitIssuerTrusted(permit: ExecutionPermit): boolean {
    const pub = (permit as unknown as Record<string, unknown>).issuerPubKey;
    if (typeof pub !== 'string' || !pub) return true;
    if (pub.trim() === this.publicKeyPem.trim()) return true;
    if (this.trustedIssuerKeys && this.trustedIssuerKeys.length > 0) {
      return this.trustedIssuerKeys.some((k) => k.trim() === pub.trim());
    }
    const storeVals = Object.values(this.trustStore ?? {});
    if (storeVals.length > 0) {
      return storeVals.some((k) => typeof k === 'string' && k.trim() === pub.trim());
    }
    return true;
  }

  private checkPermitScopeConstraints(
    permit: ExecutionPermit,
    opts: { action?: string; params?: unknown; taskId?: string; attemptId?: string; resourceRef?: string; bytes?: number; context?: Record<string, unknown> },
  ): { ok: boolean; reason?: string } {
    const sc = (permit.scopeConstraints && typeof permit.scopeConstraints === 'object')
      ? (permit.scopeConstraints as Record<string, unknown>)
      : undefined;
    if (!sc) return { ok: true };
    if (typeof sc.taskId === 'string' && sc.taskId && opts.taskId !== sc.taskId) {
      return { ok: false, reason: 'permit_task_mismatch' };
    }
    if (typeof sc.attemptId === 'string' && sc.attemptId && opts.attemptId !== sc.attemptId) {
      return { ok: false, reason: 'permit_attempt_mismatch' };
    }
    if (Array.isArray(sc.actions) && sc.actions.length > 0 && opts.action !== undefined) {
      if (!sc.actions.map(String).includes('*') && !sc.actions.map(String).includes(opts.action)) {
        return { ok: false, reason: 'permit_action_not_in_scope' };
      }
    }

    const pObj = (opts.params && typeof opts.params === 'object' ? opts.params : {}) as Record<string, unknown>;
    const cObj = opts.context ?? {};
    if (typeof sc.maxBytes === 'number' && Number.isFinite(sc.maxBytes)) {
      const explicitBytes = opts.bytes ?? cObj.bytes ?? cObj.sizeBytes ?? cObj.contentLength ?? pObj.bytes ?? pObj.sizeBytes;
      const sizeBytes = typeof explicitBytes === 'number' && Number.isFinite(explicitBytes)
        ? explicitBytes
        : typeof opts.params === 'string' || Buffer.isBuffer(opts.params)
          ? Buffer.byteLength(opts.params as string)
          : Buffer.byteLength(canonicalJsonStringify(normalizeParams(opts.params ?? null)));
      if (sizeBytes > sc.maxBytes) return { ok: false, reason: 'permit_max_bytes_exceeded' };
    }

    const domainRules = (Array.isArray(sc.allowedDomains) ? sc.allowedDomains : Array.isArray(sc.domains) ? sc.domains : undefined) as unknown[] | undefined;
    if (domainRules && domainRules.length > 0) {
      const rawUrl = opts.resourceRef && String(opts.resourceRef).includes('://') ? opts.resourceRef : (cObj.url ?? pObj.url ?? pObj.endpoint ?? pObj.baseUrl);
      let host: string | undefined;
      try { if (rawUrl !== undefined) host = new URL(String(rawUrl)).hostname; } catch { host = undefined; }
      if (!host) return { ok: false, reason: 'permit_domain_unverified' };
      if (!domainRules.some((d) => domainMatches(host!, String(d)))) return { ok: false, reason: 'permit_domain_not_allowed' };
    }

    const pathRules = (Array.isArray(sc.resourcePrefixes) ? sc.resourcePrefixes
      : Array.isArray(sc.allowedPaths) ? sc.allowedPaths
        : Array.isArray(sc.pathPrefixes) ? sc.pathPrefixes : undefined) as unknown[] | undefined;
    if (pathRules && pathRules.length > 0) {
      const target = opts.resourceRef ?? cObj.resource ?? pObj.path ?? pObj.filePath ?? pObj.targetPath ?? pObj.resourceRef;
      if (target === undefined) return { ok: false, reason: 'permit_path_unverified' };
      if (!pathRules.some((p) => resourceMatchesBoundary(String(target), String(p)))) return { ok: false, reason: 'permit_resource_out_of_scope' };
    }

    if (sc.resourceScope !== undefined) {
      const scopes = (Array.isArray(sc.resourceScope) ? sc.resourceScope : [sc.resourceScope]).map(String);
      const target = opts.resourceRef ?? cObj.resource ?? pObj.resourceRef ?? pObj.path ?? pObj.url;
      if (target !== undefined && !scopes.some((s) => s === '*' || resourceMatchesBoundary(String(target), s))) {
        return { ok: false, reason: 'permit_resource_scope_mismatch' };
      }
    }
    return { ok: true };
  }

  private validatePermitStatic(
    permit: ExecutionPermit,
    action?: string,
    params?: unknown,
    expectedAud?: string,
    ctx?: { taskId?: string; attemptId?: string; resourceRef?: string; bytes?: number; context?: Record<string, unknown> },
  ): { ok: boolean; reason?: string; permit?: ExecutionPermit } {
    const sigOk = verifyPayload(permitSigningPayload(permit), permit.signature, this.permitPublicKey(permit));
    if (!sigOk) return { ok: false, reason: 'permit_signature_invalid', permit };
    if (!this.isPermitIssuerTrusted(permit)) return { ok: false, reason: 'permit_issuer_untrusted', permit };
    if (Number(permit.expiresAt) <= Date.now()) return { ok: false, reason: 'permit_expired', permit };
    if (action !== undefined) {
      if (this.isMultiStepPermit(permit)) {
        const sc = permit.scopeConstraints as Record<string, unknown> | undefined;
        const actions = Array.isArray(sc?.actions) ? sc.actions.map(String) : undefined;
        if (actions && !actions.includes('*') && !actions.includes(action)) return { ok: false, reason: 'permit_action_mismatch', permit };
        if (!actions && permit.action !== '*' && permit.action !== action) return { ok: false, reason: 'permit_action_mismatch', permit };
      } else if (permit.action !== action && permit.action !== '*') {
        return { ok: false, reason: 'permit_action_mismatch', permit };
      }
    }
    if (!this.isMultiStepPermit(permit) && params !== undefined && permit.canonicalParamsHash !== canonicalParamsHash(params)) {
      return { ok: false, reason: 'PERMIT_PARAM_MISMATCH', permit };
    }
    if (expectedAud !== undefined) {
      const auds = asStringArray(permit.aud);
      if (auds && !auds.includes(expectedAud)) return { ok: false, reason: 'permit_aud_mismatch', permit };
    }
    const scopeCheck = this.checkPermitScopeConstraints(permit, { action, params, ...ctx });
    if (!scopeCheck.ok) return { ok: false, reason: scopeCheck.reason, permit };
    return { ok: true, permit };
  }

  consumePermit(
    permitIdOrToken: string | ExecutionPermit,
    opts: ConsumePermitOptions,
  ): { permit: ExecutionPermit; normalizedParams: unknown } {
    const permit = this.resolvePermitObject(permitIdOrToken);
    if (!permit) {
      throw new PigException('PIG_NOT_FOUND', 'Permit not found');
    }

    const isParamMismatch = { flag: false };
    let updatedPermit: ExecutionPermit | undefined;
    try {
      this.db.tx(() => {
        const raw = this.rawDb();
        const row = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(permit.permitId) as
          | Record<string, unknown>
          | undefined;
        if (!row) {
          // 跨机自包含票：本地无行时先完整验签与作用域/参数校验，再按签名落库并在同一原子事务内核销。
          const pre = this.validatePermitStatic(permit, opts.action, opts.params, opts.aud, opts);
          if (!pre.ok) {
            if (pre.reason === 'PERMIT_PARAM_MISMATCH') isParamMismatch.flag = true;
            throw new PigException('PIG_FORBIDDEN', pre.reason ?? 'permit_invalid');
          }
          this.insertPermitRow(permit, true);
        }
        const rowAfter = raw.prepare('SELECT * FROM exec_permits WHERE permit_id = ?').get(permit.permitId) as
          | Record<string, unknown>
          | undefined;
        if (!rowAfter) throw new PigException('PIG_NOT_FOUND', 'Permit record missing');
        const stored = this.rowToPermit(rowAfter)!;
        // Use stored permit fields for authoritative verification, with current usedCount excluded from signature.
        const sigCheck = this.validatePermitStatic(stored, opts.action, undefined, opts.aud, {
          taskId: opts.taskId,
          attemptId: opts.attemptId,
          resourceRef: opts.resourceRef,
          bytes: opts.bytes,
          context: opts.context,
        });
        if (!sigCheck.ok) {
          if (sigCheck.reason === 'PERMIT_PARAM_MISMATCH') isParamMismatch.flag = true;
          throw new PigException('PIG_FORBIDDEN', sigCheck.reason ?? 'permit_invalid');
        }
        if (Number(rowAfter.revoked) !== 0) throw new PigException('PIG_FORBIDDEN', 'Permit revoked');

        const candidates = this.permitFingerprints(stored);
        for (const fp of candidates) {
          const rev = raw
            .prepare('SELECT revocation_id FROM revocations WHERE subject_fingerprint = ? LIMIT 1')
            .get(fp);
          if (rev) throw new PigException('PIG_FORBIDDEN', 'Permit revoked');
        }

        const now = Date.now();
        if (Number(rowAfter.expires_at) <= now) throw new PigException('PIG_FORBIDDEN', 'Permit expired');

        if (!this.isMultiStepPermit(stored)) {
          const paramsHash = canonicalParamsHash(opts.params);
          if (String(rowAfter.params_hash) !== paramsHash || stored.canonicalParamsHash !== paramsHash) {
            isParamMismatch.flag = true;
            throw new PigException('PIG_FORBIDDEN', 'PERMIT_PARAM_MISMATCH');
          }
        }
        if (opts.principalId !== undefined) {
          const rowPid = String(rowAfter.principal_id ?? '');
          const bareRow = rowPid.includes(':') ? rowPid.slice(rowPid.indexOf(':') + 1) : rowPid;
          const alsoFull = opts.principal !== undefined && (rowPid === opts.principal);
          if (rowPid !== opts.principalId && bareRow !== opts.principalId && !alsoFull) {
            throw new PigException('PIG_FORBIDDEN', 'Permit principal mismatch');
          }
        }
        const scopeCheck = this.checkPermitScopeConstraints(stored, opts);
        if (!scopeCheck.ok) {
          throw new PigException('PIG_FORBIDDEN', scopeCheck.reason ?? 'permit_scope_mismatch');
        }

        const nowMs = Date.now();
        const info = raw
          .prepare(
            'UPDATE exec_permits SET used_count = used_count + 1 WHERE permit_id = ? AND used_count < max_uses AND expires_at > ? AND revoked = 0',
          )
          .run(stored.permitId, nowMs);
        if (Number(info.changes) !== 1) {
          throw new PigException('PIG_FORBIDDEN', 'Permit exhausted or no longer usable');
        }
        updatedPermit = {
          ...stored,
          usedCount: Number(rowAfter.used_count ?? 0) + 1,
        };
      });
    } catch (err) {
      const pig = toPigException(err);
      if (isParamMismatch.flag) {
        try {
          this.appendAudit({
            actor: opts.principalId ?? principalToString(permit.principal),
            action: opts.action ?? permit.action,
            paramsHash: canonicalParamsHash(opts.params),
            permitId: permit.permitId,
            decision: 'forbid',
            detail: { event: 'PERMIT_PARAM_MISMATCH', reason: 'PERMIT_PARAM_MISMATCH', code: 'PERMIT_PARAM_MISMATCH', expectedParamsHash: permit.canonicalParamsHash },
          });
        } catch {
          // never mask original forbidden error
        }
        throw new PigException('PIG_FORBIDDEN', 'PERMIT_PARAM_MISMATCH', { cause: err });
      }
      throw pig;
    }

    try {
      this.appendAudit({
        actor: opts.principalId ?? principalToString(permit.principal),
        action: opts.action ?? permit.action,
        paramsHash: canonicalParamsHash(opts.params),
        permitId: permit.permitId,
        decision: 'permit_consumed',
        detail: { usedCount: updatedPermit!.usedCount },
      });
    } catch {
      // audit best-effort after committed atomic consumption
    }

    const norm = updatedPermit!.normalizedParams !== undefined ? updatedPermit!.normalizedParams : normalizeParams(opts.params);
    return { permit: updatedPermit!, normalizedParams: norm };
  }

  private permitFingerprints(permit: ExecutionPermit): string[] {
    return Array.from(
      new Set([
        permit.permitId,
        sha256Hex(permit.permitId),
        sha256Hex(permitSigningPayload(permit)),
        sha256Hex(permit.signature),
      ]),
    );
  }

  revokePermit(permitId: string): void {
    this.rawDb().prepare('UPDATE exec_permits SET revoked = 1 WHERE permit_id = ?').run(permitId);
  }

  // ---------------- Capability Tokens ----------------

  issueCapabilityToken(input: IssueCapabilityTokenInput): CapabilityToken {
    const issuerKeyPair = input.issuerKeyPair ?? {
      publicKeyPem: this.publicKeyPem,
      privateKeyPem: this.privateKeyPem,
    };
    let capabilities = Array.from(new Set(input.capabilities));
    let resourcePrefixes = input.resourcePrefixes;
    let constraints = { ...input.constraints };
    let budgets = input.budgets ? { ...input.budgets } : undefined;
    let proofChain: CapabilityToken[] = input.proofChain ? [...input.proofChain] : [];
    let signingPriv = issuerKeyPair.privateKeyPem;

    if (input.parentToken) {
      const parent = input.parentToken;
      if (!stringSetSubset(capabilities, parent.capabilities)) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: capabilities not subset');
      }
      if (constraints.expiresAt > parent.constraints.expiresAt) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: expiresAt exceeds parent');
      }
      if (
        constraints.notBefore !== undefined &&
        parent.constraints.notBefore !== undefined &&
        constraints.notBefore < parent.constraints.notBefore
      ) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: notBefore before parent');
      }
      if (constraints.notBefore === undefined && parent.constraints.notBefore !== undefined) {
        constraints = { ...constraints, notBefore: parent.constraints.notBefore };
      }
      const pAud = asStringArray(parent.constraints.aud) ?? [];
      const cAud = asStringArray(constraints.aud) ?? [];
      if (!stringSetSubset(cAud, pAud)) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: aud not subset');
      }
      const effRes = resourcePrefixes ?? parent.resourcePrefixes;
      if (effRes && parent.resourcePrefixes && !resourcePrefixSubset(effRes, parent.resourcePrefixes)) {
        throw new PigException('PIG_FORBIDDEN', 'Capability token attenuation violated: resourcePrefixes not subset');
      }
      if (effRes && effRes !== resourcePrefixes) resourcePrefixes = effRes;
      if (budgets === undefined && parent.budgets) {
        budgets = { ...parent.budgets };
      } else if (budgets && parent.budgets) {
        for (const [k, v] of Object.entries(budgets)) {
          if (parent.budgets[k] !== undefined && v > parent.budgets[k]) {
            throw new PigException('PIG_FORBIDDEN', `Capability token attenuation violated: budget ${k} exceeds parent`);
          }
        }
      }
      // Sign with parent's subject private key (holder delegation), fallback to issuerKeyPair if it matches.
      if (input.parentSigningPrivateKey) {
        signingPriv = input.parentSigningPrivateKey;
      }
      const derivedPub = crypto
        .createPublicKey(crypto.createPrivateKey(signingPriv))
        .export({ type: 'spki', format: 'pem' })
        .toString();
      if (derivedPub.trim() !== parent.subjectPubKey.trim() && !input.parentSigningPrivateKey) {
        throw new PigException(
          'PIG_FORBIDDEN',
          'Parent delegation requires parentSigningPrivateKey matching parentToken.subjectPubKey',
        );
      }
      const issuerPem = crypto
        .createPublicKey(crypto.createPrivateKey(signingPriv))
        .export({ type: 'spki', format: 'pem' })
        .toString();
      const parentChain = (parent.proofChain ?? []).filter(
        (p) => p.subjectPubKey !== parent.subjectPubKey || p.signature !== parent.signature,
      );
      proofChain = [...parentChain, parent];
      // issuerPubKey for delegated child is parent's subject public key (verified in chain linkage).
      const childUnsigned = omitUndefined({
        issuerPubKey: issuerPem,
        subjectPubKey: input.subjectPubKey,
        capabilities: capabilities.sort(),
        resourcePrefixes,
        constraints: omitUndefined({
          notBefore: constraints.notBefore,
          expiresAt: constraints.expiresAt,
          aud: constraints.aud,
        }),
        budgets,
        nonce: crypto.randomUUID(),
        ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
      }) as unknown as CapabilityToken;
      const signature = signPayload(capabilityTokenSigningPayload(childUnsigned), signingPriv);
      return { ...childUnsigned, proofChain, signature };
    }

    const childUnsigned = omitUndefined({
      issuerPubKey: issuerKeyPair.publicKeyPem,
      subjectPubKey: input.subjectPubKey,
      capabilities: capabilities.sort(),
      resourcePrefixes,
      constraints: omitUndefined({
        notBefore: constraints.notBefore,
        expiresAt: constraints.expiresAt,
        aud: constraints.aud,
      }),
      budgets,
      nonce: crypto.randomUUID(),
      ...(input.keyId !== undefined ? { keyId: input.keyId } : {}),
    }) as unknown as CapabilityToken;
    const signature = signPayload(capabilityTokenSigningPayload(childUnsigned), signingPriv);
    return { ...childUnsigned, proofChain, signature };
  }

  verifyCapabilityToken(
    token: CapabilityToken,
    opts: VerifyCapabilityTokenOptions,
  ): { valid: boolean; reason?: string } {
    try {
      if (!token || typeof token !== 'object' || !Array.isArray(token.capabilities)) {
        return { valid: false, reason: 'malformed_token' };
      }
      const now = opts.nowMs ?? Date.now();
      let ancestors = Array.isArray(token.proofChain) ? [...token.proofChain] : [];
      if (ancestors.length > 0) {
        const last = ancestors[ancestors.length - 1];
        if (last && last.signature === token.signature && last.nonce === token.nonce) {
          ancestors = ancestors.slice(0, -1);
        }
      }
      const chain: CapabilityToken[] = [...ancestors, token];
      if (!chain[0] || !opts.rootPublicKeys.includes(chain[0].issuerPubKey)) {
        return { valid: false, reason: 'root_issuer_not_trusted' };
      }

      for (let i = 0; i < chain.length; i++) {
        const node = chain[i];
        if (!verifyPayload(capabilityTokenSigningPayload(node), node.signature, node.issuerPubKey)) {
          return { valid: false, reason: `invalid_signature_at_${i}` };
        }
        if (node.constraints.notBefore !== undefined && now < node.constraints.notBefore) {
          return { valid: false, reason: `token_not_yet_valid_at_${i}` };
        }
        if (now >= node.constraints.expiresAt) {
          return { valid: false, reason: `token_expired_at_${i}` };
        }
        if (i > 0) {
          const parent = chain[i - 1];
          if (node.issuerPubKey !== parent.subjectPubKey) {
            return { valid: false, reason: `proof_chain_link_mismatch_at_${i}` };
          }
          if (!stringSetSubset(node.capabilities, parent.capabilities)) {
            return { valid: false, reason: `capability_attenuation_violation_at_${i}` };
          }
          if (node.constraints.expiresAt > parent.constraints.expiresAt) {
            return { valid: false, reason: `expiry_attenuation_violation_at_${i}` };
          }
          const pAud = asStringArray(parent.constraints.aud) ?? [];
          const nAud = asStringArray(node.constraints.aud) ?? [];
          if (!stringSetSubset(nAud, pAud)) {
            return { valid: false, reason: `aud_attenuation_violation_at_${i}` };
          }
          if (!resourcePrefixSubset(node.resourcePrefixes, parent.resourcePrefixes)) {
            return { valid: false, reason: `resource_attenuation_violation_at_${i}` };
          }
          if (parent.budgets) {
            for (const [k, pv] of Object.entries(parent.budgets)) {
              if (node.budgets === undefined || node.budgets[k] === undefined || node.budgets[k] > pv) {
                return { valid: false, reason: `budget_attenuation_violation_at_${i}` };
              }
            }
          }
        }
        if (
          this.isFingerprintRevoked(capabilityTokenFingerprint(node)) ||
          this.isFingerprintRevoked(sha256Hex(node.signature)) ||
          this.isFingerprintRevoked(node.subjectPubKey) ||
          this.isFingerprintRevoked(sha256Hex(node.subjectPubKey)) ||
          this.isGossipRevoked(capabilityTokenFingerprint(node), node.issuerPubKey)
        ) {
          return { valid: false, reason: `token_revoked_at_${i}` };
        }
      }

      const leaf = token;
      const leafAud = asStringArray(leaf.constraints.aud) ?? [];
      if (opts.expectedAud !== undefined && !leafAud.includes(opts.expectedAud)) {
        return { valid: false, reason: 'aud_mismatch' };
      }
      if (opts.requiredCapabilities && opts.requiredCapabilities.length > 0) {
        if (!stringSetSubset(opts.requiredCapabilities, leaf.capabilities)) {
          return { valid: false, reason: 'required_capabilities_missing' };
        }
      }
      if (opts.budgetCheck) {
        for (const [k, required] of Object.entries(opts.budgetCheck)) {
          const have = leaf.budgets?.[k];
          if (have === undefined || have < required) return { valid: false, reason: `budget_insufficient:${k}` };
        }
      }
      return { valid: true };
    } catch (err) {
      return { valid: false, reason: `verify_error:${err instanceof Error ? err.message : String(err)}` };
    }
  }

  // ---------------- Revocation, Panic & Cache ----------------

  private isFingerprintRevoked(fp: string): boolean {
    const row = this.rawDb()
      .prepare('SELECT revocation_id FROM revocations WHERE subject_fingerprint = ? LIMIT 1')
      .get(fp);
    return Boolean(row);
  }

  private isGossipRevoked(fp: string, issuerPubKey: string): boolean {
    let canonicalIssuer = issuerPubKey;
    try { canonicalIssuer = canonicalPublicKeyPem(issuerPubKey); } catch { /* keep raw */ }
    const row = this.rawDb()
      .prepare('SELECT record_id FROM revocation_gossip WHERE subject_fingerprint = ? AND issuer_pubkey = ? LIMIT 1')
      .get(fp, canonicalIssuer);
    return Boolean(row);
  }

  /**
   * Local issuer-signed revocation: persists locally, signs gossip records with THIS node's issuer key.
   * Never signs gossip for tokens issued by another key (`broadcastAllowed=false`).
   */
  revokeAndSignTokenRevocation(input: {
    token?: CapabilityToken;
    tokenFingerprint?: string;
    tokenIssuerPubKey?: string;
    subjectFingerprints?: string[];
    reason?: string;
  }): { records: SignedRevocationRecord[]; localRevoke: Record<string, unknown>; broadcastAllowed: boolean; reason?: string } {
    const localRevoke = this.revoke({
      ...(input.subjectFingerprints ? { subjectFingerprints: input.subjectFingerprints } : {}),
      ...(input.tokenFingerprint ? { tokenFingerprint: input.tokenFingerprint } : {}),
      ...(input.token ? { token: input.token } : {}),
      ...(input.reason ? { scope: { reason: input.reason } } : {}),
    });

    const rawPub = input.token?.issuerPubKey ?? input.tokenIssuerPubKey ?? this.publicKeyPem;
    const localCanonical = canonicalPublicKeyPem(this.publicKeyPem);
    let issuerCanonical: string;
    try {
      issuerCanonical = canonicalPublicKeyPem(rawPub);
    } catch {
      return { records: [], localRevoke, broadcastAllowed: false, reason: 'invalid_token_issuer_pubkey' };
    }
    if (issuerCanonical.trim() !== localCanonical.trim()) {
      return { records: [], localRevoke, broadcastAllowed: false, reason: 'not_local_issuer_cannot_sign_gossip' };
    }

    const fps = new Set<string>(input.subjectFingerprints ?? []);
    if (input.tokenFingerprint) fps.add(input.tokenFingerprint);
    if (input.token) fps.add(capabilityTokenFingerprint(input.token));
    const cleanFps = [...fps].filter((x) => typeof x === 'string' && x.trim().length > 0).sort();
    const originNodeId = this.nodeId || 'local-issuer';
    const raw = this.rawDb();
    const insertStmt = raw.prepare(`
      INSERT OR IGNORE INTO revocation_gossip
        (record_id, subject_fingerprint, issuer_pubkey, revoked_at_ms, origin_node_id, reason, signature, received_from_node, received_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'self', ?)
    `);
    const maxStmt = raw.prepare('SELECT COALESCE(MAX(revoked_at_ms), 0) AS m FROM revocation_gossip WHERE subject_fingerprint = ? AND issuer_pubkey = ?');
    const now = Date.now();
    const records: SignedRevocationRecord[] = [];
    for (const fp of cleanFps) {
      const prevMax = Number((maxStmt.get(fp, issuerCanonical) as { m?: number } | undefined)?.m ?? 0);
      const rec = signRevocationRecord({
        subjectFingerprint: fp,
        issuerPubKey: issuerCanonical,
        revokedAtMs: Math.max(now, prevMax + 1),
        originNodeId,
        ...(input.reason ? { reason: input.reason } : {}),
      }, this.privateKeyPem, issuerCanonical);
      insertStmt.run(rec.recordId, rec.subjectFingerprint, rec.issuerPubKey, rec.revokedAtMs, rec.originNodeId, rec.reason ?? null, rec.signature, now);
      records.push(rec);
    }
    this.revokedFpCache = null;
    return { records, localRevoke, broadcastAllowed: true };
  }

  /**
   * Apply signed gossip records from a SAS-trusted peer (transport auth enforced by HTTP layer).
   * Idempotent by deterministic recordId; out-of-order safe; issuer-bound revocation checks.
   */
  applyRevocationGossip(
    records: unknown,
    opts?: { senderNodeId?: string; isIssuerTrusted?: (issuerPubKeyCanonicalPem: string) => boolean },
  ): { accepted: number; duplicates: number; rejected: Array<{ recordId?: string; reason: string }>; acceptedRecordIds: string[] } {
    if (!Array.isArray(records)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'revocation gossip payload records must be an array', { retryable: false });
    }
    if (records.length > 1000) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'revocation gossip batch exceeds 1000 records limit', { retryable: false });
    }
    const raw = this.rawDb();
    const insertStmt = raw.prepare(`
      INSERT OR IGNORE INTO revocation_gossip
        (record_id, subject_fingerprint, issuer_pubkey, revoked_at_ms, origin_node_id, reason, signature, received_from_node, received_at_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const selfCanonical = canonicalPublicKeyPem(this.publicKeyPem);
    const trustStore = this.trustStore || {};
    const defaultTrustedIssuer = (pub: string): boolean => {
      if (pub.trim() === selfCanonical.trim()) return true;
      if (Object.values(trustStore).some((k) => {
        try { return canonicalPublicKeyPem(k).trim() === pub.trim(); } catch { return false; }
      })) return true;
      if (Array.isArray(this.trustedIssuerKeys) && this.trustedIssuerKeys.some((k) => {
        try { return canonicalPublicKeyPem(k).trim() === pub.trim(); } catch { return false; }
      })) return true;
      return false;
    };
    const isIssuerTrusted = opts?.isIssuerTrusted ?? defaultTrustedIssuer;

    let accepted = 0;
    let duplicates = 0;
    const rejected: Array<{ recordId?: string; reason: string }> = [];
    const acceptedRecordIds: string[] = [];
    const newFingerprints: string[] = [];
    const now = Date.now();
    const senderNodeId = opts?.senderNodeId ? String(opts.senderNodeId).slice(0, 128) : 'local';

    this.db.tx(() => {
      for (const item of records) {
        const r = item as Partial<SignedRevocationRecord> | null;
        const rid = r && typeof r.recordId === 'string' ? r.recordId : undefined;
        if (!r || typeof r !== 'object' || typeof r.subjectFingerprint !== 'string' || r.subjectFingerprint.length < 8 || r.subjectFingerprint.length > 128
          || typeof r.issuerPubKey !== 'string' || r.issuerPubKey.length < 32 || r.issuerPubKey.length > 2048
          || typeof r.revokedAtMs !== 'number' || !Number.isFinite(r.revokedAtMs) || r.revokedAtMs < 1 || r.revokedAtMs > now + 300_000
          || typeof r.originNodeId !== 'string' || !r.originNodeId.trim() || r.originNodeId.length > 128
          || (r.reason !== undefined && r.reason !== null && (typeof r.reason !== 'string' || r.reason.length > 1024))
          || typeof r.signature !== 'string' || typeof r.recordId !== 'string') {
          rejected.push({ ...(rid ? { recordId: rid } : {}), reason: 'invalid_record_shape' });
          continue;
        }

        if (!verifyRevocationRecordSignature(r as SignedRevocationRecord)) {
          rejected.push({ recordId: rid, reason: 'invalid_signature' });
          continue;
        }

        let canonicalIssuer: string;
        try {
          canonicalIssuer = canonicalPublicKeyPem(r.issuerPubKey);
        } catch {
          rejected.push({ recordId: rid, reason: 'invalid_issuer_pubkey' });
          continue;
        }

        // If originNodeId matches a known SAS peer in trustStore, record must be signed by that same peer's key.
        const expectedOriginPub = trustStore[r.originNodeId];
        if (expectedOriginPub && !samePublicKey(expectedOriginPub, canonicalIssuer)) {
          rejected.push({ recordId: rid, reason: 'origin_issuer_pubkey_mismatch' });
          continue;
        }

        if (!isIssuerTrusted(canonicalIssuer)) {
          rejected.push({ recordId: rid, reason: 'issuer_not_trusted' });
          continue;
        }

        const res = insertStmt.run(
          r.recordId,
          r.subjectFingerprint,
          canonicalIssuer,
          Math.floor(r.revokedAtMs),
          r.originNodeId,
          r.reason ?? null,
          r.signature,
          senderNodeId,
          now,
        );
        if (Number(res.changes) > 0) {
          accepted++;
          acceptedRecordIds.push(r.recordId);
          newFingerprints.push(r.subjectFingerprint);
        } else {
          duplicates++;
        }
      }
    });

    if (accepted > 0) {
      this.revokedFpCache = null;
      this.safeEmit(this.hooks.onRevoked, {
        type: 'PermissionRevoked',
        eventType: 'PermissionRevoked',
        source: 'revocation_gossip',
        originNodeId: this.nodeId,
        senderNodeId: opts?.senderNodeId,
        revokedAt: now,
        subjectFingerprints: newFingerprints,
      });
    }

    return { accepted, duplicates, rejected, acceptedRecordIds };
  }

  /** Enqueue pending gossip records for a peer (persisted in SQLite; idempotent on (peer, recordId)). */
  enqueueRevocationOutbox(peerNodeId: string, recordIds: string[], nextAttemptAt?: number): void {
    if (!peerNodeId || !Array.isArray(recordIds) || recordIds.length === 0) return;
    const now = Date.now();
    const nextAt = nextAttemptAt ?? now;
    const stmt = this.rawDb().prepare(
      `INSERT INTO revocation_gossip_outbox (peer_node_id, record_id, next_attempt_at, attempt_count, enqueued_at)
       VALUES (?, ?, ?, 0, ?) ON CONFLICT(peer_node_id, record_id) DO NOTHING`,
    );
    for (const rid of recordIds) if (typeof rid === 'string' && rid) stmt.run(peerNodeId, rid, nextAt, now);
  }

  listDueRevocationOutbox(nowMs = Date.now(), limitPeers = 32): Array<{ peerNodeId: string; recordIds: string[] }> {
    const rows = this.rawDb().prepare(
      `SELECT peer_node_id, record_id FROM revocation_gossip_outbox WHERE next_attempt_at <= ? ORDER BY next_attempt_at ASC LIMIT ?`,
    ).all(nowMs, Math.max(1, limitPeers * 200)) as Array<{ peer_node_id: string; record_id: string }>;
    const grouped = new Map<string, string[]>();
    for (const r of rows) {
      const arr = grouped.get(r.peer_node_id) ?? [];
      arr.push(r.record_id);
      grouped.set(r.peer_node_id, arr);
    }
    return [...grouped.entries()].slice(0, limitPeers).map(([peerNodeId, recordIds]) => ({ peerNodeId, recordIds }));
  }

  ackRevocationOutbox(peerNodeId: string, recordIds: string[]): number {
    if (!peerNodeId || !Array.isArray(recordIds) || recordIds.length === 0) return 0;
    const stmt = this.rawDb().prepare('DELETE FROM revocation_gossip_outbox WHERE peer_node_id = ? AND record_id = ?');
    let n = 0;
    for (const rid of recordIds) n += Number(stmt.run(peerNodeId, rid).changes ?? 0);
    return n;
  }

  markRevocationOutboxRetry(peerNodeId: string, error: string, baseDelayMs = 2000): void {
    const now = Date.now();
    const rows = this.rawDb().prepare('SELECT record_id, attempt_count FROM revocation_gossip_outbox WHERE peer_node_id = ?').all(peerNodeId) as Array<{ record_id: string; attempt_count: number }>;
    const stmt = this.rawDb().prepare('UPDATE revocation_gossip_outbox SET attempt_count = ?, next_attempt_at = ?, last_error = ? WHERE peer_node_id = ? AND record_id = ?');
    for (const r of rows) {
      const nextCount = Number(r.attempt_count) + 1;
      const delay = Math.min(60_000, Math.max(500, baseDelayMs * Math.pow(2, Math.min(5, nextCount - 1))));
      stmt.run(nextCount, now + Math.round(delay), String(error || 'retry').slice(0, 200), peerNodeId, r.record_id);
    }
  }

  countRevocationOutbox(peerNodeId?: string): number {
    if (peerNodeId) {
      const r = this.rawDb().prepare('SELECT COUNT(*) AS c FROM revocation_gossip_outbox WHERE peer_node_id = ?').get(peerNodeId) as { c: number };
      return Number(r.c ?? 0);
    }
    const r = this.rawDb().prepare('SELECT COUNT(*) AS c FROM revocation_gossip_outbox').get() as { c: number };
    return Number(r.c ?? 0);
  }

  /** Export persisted signed gossip records for anti-entropy sync and restart recovery. */
  exportRevocationGossip(sinceMs = 0): SignedRevocationRecord[] {
    const rows = this.rawDb()
      .prepare('SELECT * FROM revocation_gossip WHERE revoked_at_ms >= ? ORDER BY revoked_at_ms ASC, record_id ASC')
      .all(Math.max(0, sinceMs)) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      recordId: String(row.record_id),
      subjectFingerprint: String(row.subject_fingerprint),
      issuerPubKey: String(row.issuer_pubkey),
      revokedAtMs: Number(row.revoked_at_ms),
      originNodeId: String(row.origin_node_id),
      ...(row.reason !== null && row.reason !== undefined ? { reason: String(row.reason) } : {}),
      signature: String(row.signature),
    }));
  }

  revoke(input: {
    subjectFingerprints?: string[];
    tokenFingerprint?: string;
    token?: CapabilityToken;
    permitIds?: string[];
    grantIds?: string[];
    scope?: string | Record<string, unknown>;
  }): Record<string, unknown> {
    const now = Date.now();
    const raw = this.rawDb();
    const fps = new Set<string>(input.subjectFingerprints ?? []);
    if (input.tokenFingerprint) fps.add(input.tokenFingerprint);
    if (input.token) {
      fps.add(capabilityTokenFingerprint(input.token));
      fps.add(sha256Hex(input.token.signature));
    }
    for (const fp of fps) {
      raw
        .prepare('INSERT OR IGNORE INTO revocations(revocation_id, subject_fingerprint, revoked_at, kind) VALUES (?, ?, ?, ?)')
        .run(`rev_${crypto.randomUUID()}`, fp, now, 'token');
    }
    for (const pid of input.permitIds ?? []) {
      raw.prepare('UPDATE exec_permits SET revoked = 1 WHERE permit_id = ?').run(pid);
      const p = this.resolvePermitObject(pid);
      const fps = p ? this.permitFingerprints(p) : [pid, sha256Hex(pid)];
      for (const fp of fps) {
        raw
          .prepare('INSERT OR IGNORE INTO revocations(revocation_id, subject_fingerprint, revoked_at, kind) VALUES (?, ?, ?, ?)')
          .run(`rev_${crypto.randomUUID()}`, fp, now, 'permit');
      }
    }
    if (input.grantIds && input.grantIds.length > 0) {
      const stmt = raw.prepare('UPDATE grants SET revoked = 1 WHERE grant_id = ?');
      for (const gid of input.grantIds) {
        stmt.run(gid);
        this.grantCache.delete(gid);
      }
    }
    // Synchronously clear all in-process permission/revocation caches.
    this.grantCache.clear();
    this.revokedFpCache = null;

    const result = {
      type: 'PermissionRevoked',
      eventType: 'PermissionRevoked',
      revokedAt: now,
      subjectFingerprints: Array.from(fps),
      tokenFingerprint: input.tokenFingerprint,
      grantIds: input.grantIds ?? [],
      permitIds: input.permitIds ?? [],
      scope: input.scope,
    };
    this.safeEmit(this.hooks.onRevoked, result);
    this.safeEmit(this.hooks.onEvent, { ...result });
    return result;
  }

  private safeEmit(fn: ((payload: never) => void | Promise<void>) | undefined, payload: unknown): void {
    if (!fn) return;
    try {
      const r = fn(payload as never);
      if (r && typeof (r as Promise<void>).catch === 'function') {
        (r as Promise<void>).catch(() => { /* hook failure must not break policy engine */ });
      }
    } catch {
      // never break revoke/panic on listener error
    }
  }

  triggerPanic(): { active: boolean; triggeredAt: string } {
    const ts = new Date().toISOString();
    this.rawDb()
      .prepare("INSERT INTO kv_state(key, value) VALUES ('panic_active', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ active: true, triggeredAt: ts }));
    this.safeEmit(this.hooks.onPanic, { active: true, triggeredAt: ts });
    this.safeEmit(this.hooks.onEvent, { type: 'PolicyPanicTriggered', active: true, triggeredAt: ts });
    return { active: true, triggeredAt: ts };
  }

  isPanicActive(): boolean {
    const row = this.rawDb().prepare("SELECT value FROM kv_state WHERE key = 'panic_active'").get() as
      | { value: string }
      | undefined;
    if (!row) return false;
    try {
      return Boolean((JSON.parse(row.value) as { active?: boolean }).active);
    } catch {
      return row.value === '1' || row.value === 'true';
    }
  }

  clearPanic(): { active: boolean } {
    this.rawDb()
      .prepare("INSERT INTO kv_state(key, value) VALUES ('panic_active', ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value")
      .run(JSON.stringify({ active: false }));
    this.safeEmit(this.hooks.onEvent, { type: 'PolicyPanicCleared', active: false });
    return { active: false };
  }

  /**
   * DataCore 同步外部策略否决钩子（deny/veto semantics）：
   * - 命中显式 Cedar `forbid` 策略、Cedar 求值失败关闭、吊销表中的主体/对象指纹时返回 `false`；
   * - 未命中显式禁止时一律返回 `true`（即使 Cedar 隐式 deny 也不否决）。
   * 正向授权白名单仍由 DataCore 自身 Namespace/Object ACL 负责，本方法只做外部策略否决叠加。
   * 资源标识采用 `${namespace}/${objectId}`（或 `namespace`），同时 Cedar context 附带 `{ namespace, objectId }`。
   */
  checkAccess(principal: string, namespace: string, objectId?: string | null, action?: string): boolean {
    try {
      const p = String(principal ?? '');
      const ns = String(namespace ?? '');
      const act = action ?? 'read';
      if (this.isFingerprintRevoked(p) || this.isFingerprintRevoked(sha256Hex(p))) return false;
      if (objectId) {
        if (this.isFingerprintRevoked(String(objectId)) || this.isFingerprintRevoked(`${ns}/${objectId}`)) return false;
      }
      const cedar = this.evaluateCedar({
        principal: p,
        action: act,
        resource: objectId ? `${ns}/${objectId}` : ns,
        context: { namespace: ns, ...(objectId ? { objectId: String(objectId) } : {}), dataAction: act },
      });
      if (cedar.failClosed) return false;
      const explicitForbid = cedar.reason.some((id) => {
        const entry = this.policyEntries.find((e) => e.key === id || e.label === id);
        return entry?.effect === 'forbid';
      });
      if (explicitForbid) return false;
      return true;
    } catch {
      return false;
    }
  }

  // ---------------- Audit Chain ----------------

  appendAudit(entry: AuditEntryInput): { seq: number; rowHash: string; prevHash: string; ts: string } {
    return this.db.tx(() => {
      const raw = this.rawDb();
      const last = raw.prepare('SELECT seq, row_hash FROM audit_log ORDER BY seq DESC LIMIT 1').get() as
        | { seq: number; row_hash: string }
        | undefined;
      const seq = last ? Number(last.seq) + 1 : 1;
      const prevHash = last ? String(last.row_hash) : GENESIS_HASH;
      const ts = new Date().toISOString();
      const actor = entry.actor ?? null;
      const extraDetail: Record<string, unknown> = {};
      if (entry.policyBundleHash !== undefined) extraDetail.policyBundleHash = entry.policyBundleHash;
      if (entry.matchedPolicyIds !== undefined) extraDetail.matchedPolicyIds = entry.matchedPolicyIds;
      const detail = entry.detail !== null && typeof entry.detail === 'object' && !Array.isArray(entry.detail)
        ? { ...(entry.detail as Record<string, unknown>), ...extraDetail }
        : Object.keys(extraDetail).length > 0
          ? { value: entry.detail ?? null, ...extraDetail }
          : entry.detail ?? null;
      const paramsHash = entry.paramsHash ?? null;
      const permitId = entry.permitId ?? null;
      const rowHash = sha256Hex(
        canonicalJsonStringify({
          seq,
          ts,
          actor,
          action: entry.action,
          paramsHash,
          permitId,
          decision: entry.decision,
          detail,
          prevHash,
        }),
      );
      raw
        .prepare(
          'INSERT INTO audit_log(seq, ts, actor_json, action, params_hash, permit_id, decision, detail_json, prev_hash, row_hash) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          seq,
          ts,
          JSON.stringify(actor),
          entry.action,
          paramsHash,
          permitId,
          entry.decision,
          JSON.stringify(detail),
          prevHash,
          rowHash,
        );
      return { seq, rowHash, prevHash, ts };
    });
  }

  verifyAuditChain(): { ok: boolean; brokenSeq?: number; length: number } {
    const rows = this.rawDb().prepare('SELECT * FROM audit_log ORDER BY seq ASC').all() as Array<Record<string, unknown>>;
    let prevHash = GENESIS_HASH;
    let expectedSeq = 1;
    for (const r of rows) {
      const seq = Number(r.seq);
      const ts = String(r.ts);
      let actor: unknown = null;
      let detail: unknown = null;
      try {
        actor = JSON.parse(String(r.actor_json));
        detail = JSON.parse(String(r.detail_json));
      } catch {
        return { ok: false, brokenSeq: seq, length: rows.length };
      }
      if (seq !== expectedSeq || String(r.prev_hash) !== prevHash) {
        return { ok: false, brokenSeq: seq, length: rows.length };
      }
      const recomputed = sha256Hex(
        canonicalJsonStringify({
          seq,
          ts,
          actor,
          action: String(r.action),
          paramsHash: r.params_hash === null || r.params_hash === undefined ? null : String(r.params_hash),
          permitId: r.permit_id === null || r.permit_id === undefined ? null : String(r.permit_id),
          decision: String(r.decision),
          detail,
          prevHash,
        }),
      );
      if (recomputed !== String(r.row_hash)) {
        return { ok: false, brokenSeq: seq, length: rows.length };
      }
      prevHash = String(r.row_hash);
      expectedSeq++;
    }
    return { ok: true, length: rows.length };
  }

  // ---------------- Permission Anti-Fatigue ----------------

  private permissionSignatureHash(input: { principal: unknown; action: string; params?: unknown }): string {
    return sha256Hex(
      canonicalJsonStringify({
        principal: principalToString(input.principal),
        action: input.action,
        paramsHash: canonicalParamsHash(input.params ?? null),
      }),
    );
  }

  recordPermissionRejection(input: PermissionRequestInput | string): void {
    const sigHash = typeof input === 'string' ? input : this.permissionSignatureHash(input);
    this.rawDb()
      .prepare(
        'INSERT INTO perm_reject_cooldown(sig_hash, rejected_at) VALUES (?, ?) ON CONFLICT(sig_hash) DO UPDATE SET rejected_at=excluded.rejected_at',
      )
      .run(sigHash, Date.now());
  }

  requestPermission(input: PermissionRequestInput): Record<string, unknown> {
    const now = Date.now();
    const sigHash = this.permissionSignatureHash(input);
    const raw = this.rawDb();
    const row = raw.prepare('SELECT rejected_at FROM perm_reject_cooldown WHERE sig_hash = ?').get(sigHash) as
      | { rejected_at: number }
      | undefined;
    if (row && now - Number(row.rejected_at) < PERMISSION_COOLDOWN_MS) {
      return {
        decision: 'forbid',
        reason: 'cooldown_rejected_signature',
        cooldown: true,
        cooldownUntil: Number(row.rejected_at) + PERMISSION_COOLDOWN_MS,
        batch: false,
      };
    }

    raw.prepare('DELETE FROM perm_prompt_log WHERE created_at < ?').run(now - PROMPT_WINDOW_MS);
    const countRow = raw.prepare('SELECT COUNT(*) AS c FROM perm_prompt_log').get() as { c: number };
    if (Number(countRow.c) >= PROMPT_LIMIT_PER_MIN) {
      return {
        decision: 'require_approval',
        batch: true,
        merged: true,
        reason: 'interruption_rate_limit_batch',
        summary: input.summary,
        riskScore: input.riskScore,
        riskFactors: input.riskFactors,
        sigHash,
      };
    }

    const promptId = `prompt_${crypto.randomUUID()}`;
    raw.prepare('INSERT INTO perm_prompt_log(prompt_id, created_at) VALUES (?, ?)').run(promptId, now);
    return {
      decision: 'require_approval',
      batch: false,
      promptId,
      sigHash,
      summary: input.summary,
      riskScore: input.riskScore,
      riskFactors: input.riskFactors ?? [],
    };
  }
}
