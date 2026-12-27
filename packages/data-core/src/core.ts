import fs from 'node:fs';
import path from 'node:path';
import { createHash, generateKeyPairSync, createPrivateKey, createPublicKey, sign as cryptoSign, verify as cryptoVerify } from 'node:crypto';
import type { KeyObject } from 'node:crypto';
import { ulid } from '@pig/contract';
import { SqliteDb, canonicalJsonStringify, sha256Hex, HlcClock } from '@pig/storage';
import type {
  AuthorityTransferCert,
  DataCoreOptions,
  GcReport,
  Lifecycle,
  ManifestChange,
  ManifestRoot,
  MergeConflict,
  MergeResult,
  NamespaceAclConfig,
  ObjectAclSpec,
  ObjectKind,
  ObjectVersion,
  ParsedObjectRef,
  PigObjectMeta,
  PinRecord,
  PlacementSyncInfo,
  AuthorizeSyncFn,
  ReadObjectResult,
  RecordPayloadRef,
  SearchHit,
  StoragePolicySpec,
} from './types.js';
import { OBJECT_KINDS, STORAGE_ROLES } from './types.js';
import { MIGRATIONS } from './migrations.js';
import {
  addPathSuffix,
  bucketFileHex,
  bucketIndex,
  makeFloatingRef,
  makePinnedRef,
  normalizePrincipal,
  parseObjectRef,
  principalFromActor,
} from './refs.js';
import { pigError } from './errors.js';
import { mergeText3 } from './diff3.js';
import { mergeJson3 } from './json-merge.js';
import { SearchIndexManager } from './search.js';
import { runDataSync } from './sync.js';
import type { SyncWithPeerOptions, SyncWithPeerResult, SyncApplyResult } from './sync.js';

const SECRET_KEY_RE = /(password|passwd|secret|token|private[_-]?key|credential|api[_-]?key|access[_-]?key)/i;
const DAY_MS = 24 * 60 * 60 * 1000;
const LONG_PIN_TTL_MS = 10 * 365 * DAY_MS;
const ALL_ACTIONS = new Set(['read', 'write', 'admin', 'object:read', 'object:write', 'namespace:admin']);

function pureSha256(input: string | Buffer | Uint8Array): string {
  return String(sha256Hex(input)).replace(/^sha256:/, '').toLowerCase();
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function inferMime(logicalPath: string, kind: ObjectKind, data?: unknown, explicit?: string): string {
  if (explicit) return explicit;
  const lower = logicalPath.toLowerCase();
  if (lower.endsWith('.md')) return 'text/markdown';
  if (lower.endsWith('.txt')) return 'text/plain';
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.html')) return 'text/html';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (kind === 'structured_record') return 'application/json';
  if (typeof data === 'string') return 'text/plain';
  return 'application/octet-stream';
}

function isTextMime(mime: string): boolean {
  const m = mime.split(';')[0].trim().toLowerCase();
  return m.startsWith('text/') || m === 'application/json' || m.endsWith('+json') || m === 'application/xml' || m === 'application/javascript';
}

export function computeBucketHash(entries: PigObjectMeta[]): string {
  return `sha256:${pureSha256(canonicalJsonStringify(entries))}`;
}

export function computeManifestRootHash(fields: {
  namespace: string;
  manifestCommitSeq: number;
  epoch: number;
  prevCommitHash: string;
  bucketHashes: string[];
  aclPolicyHash: string;
  storagePolicyHash: string;
}): string {
  const payload = {
    namespace: fields.namespace,
    manifestCommitSeq: fields.manifestCommitSeq,
    epoch: fields.epoch,
    prevCommitHash: fields.prevCommitHash,
    bucketHashes: fields.bucketHashes,
    aclPolicyHash: fields.aclPolicyHash,
    storagePolicyHash: fields.storagePolicyHash,
  };
  return pureSha256(canonicalJsonStringify(payload));
}

export class DataCore {
  readonly deliveryClass = 'official_core' as const;
  readonly dir: string;
  readonly nodeId: string;
  readonly defaultPrincipal: string;
  readonly db: SqliteDb;
  readonly blobsDir: string;
  readonly manifestDir: string;
  readonly hlc: HlcClock;
  activeIndexEpoch = 1;

  private opts: DataCoreOptions;
  private searchIndex: SearchIndexManager;
  private privateKey!: KeyObject;
  private publicKey!: KeyObject;
  private publicKeyPem = '';
  private txDepth = 0;
  private deferredEvents: Array<{ type: string; payload: unknown }> = [];
  private authorityKeyCache = new Map<string, KeyObject>();

  constructor(opts: DataCoreOptions = {} as DataCoreOptions) {
    this.opts = opts ?? {};
    this.dir = path.resolve(this.opts.dir ?? './data');
    this.nodeId = this.opts.nodeId ?? `node_${ulid().slice(0, 12).toLowerCase()}`;
    this.defaultPrincipal = this.opts.defaultPrincipal ?? this.opts.principalId ?? 'local-user';
    fs.mkdirSync(this.dir, { recursive: true });
    this.blobsDir = path.join(this.dir, 'blobs');
    this.manifestDir = path.join(this.dir, 'manifest');
    fs.mkdirSync(this.blobsDir, { recursive: true });
    fs.mkdirSync(this.manifestDir, { recursive: true });

    this.db = this.opts.db ?? new SqliteDb(path.join(this.dir, 'manifest.db'));
    this.db.migrate(MIGRATIONS);

    try {
      this.hlc = this.opts.hlc ?? new HlcClock(this.nodeId);
    } catch {
      this.hlc = new HlcClock(this.nodeId);
    }

    this.loadOrCreateKeys();
    const savedEpoch = this.getKv<number>('activeIndexEpoch');
    this.activeIndexEpoch = typeof savedEpoch === 'number' && savedEpoch > 0 ? savedEpoch : 1;

    const coreRef = this;
    this.searchIndex = new SearchIndexManager({
      dir: this.dir,
      nodeId: this.nodeId,
      defaultPrincipal: this.defaultPrincipal,
      get activeIndexEpoch() {
        return coreRef.activeIndexEpoch;
      },
      set activeIndexEpoch(v: number) {
        coreRef.activeIndexEpoch = v;
      },
      defaultEmbeddingModelId: this.opts.embeddingModelId,
      embedFn:
        this.opts.embedFn ??
        this.opts.embed ??
        (this.opts as any).embedder ??
        (this.opts as any).embeddingFn,
      listNamespaces: () => this.listNamespaces(),
      listActiveObjectsPage: (ns, cursor, limit) => this.listActiveObjectsPage(ns, cursor, limit),
      getAllActiveMetas: (ns) => this.getAllActiveMetas(ns),
      getObjectMeta: (ns, id) => this.getMeta(ns, id),
      hasVersion: (ns, oid, vid) => this.getVersion(ns, oid, vid) !== null,
      getIndexableText: (m) => this.getIndexableText(m),
      checkAccess: (p, ns, oid, act) => this.checkAccess(p, ns, oid || undefined, act),
      getManifestCommitSeq: (ns) => Number(this.getNsRow(ns)?.manifest_commit_seq ?? 0),
      getKv: <T,>(k: string) => this.getKv<T>(k),
      setKv: (k, v) => this.setKv(k, v),
      deleteKv: (k) => this.deleteKv(k),
      runKvTx: (fn) => {
        this.db.tx(fn);
      },
    });
  }

  // ---------------------------------------------------------------------------
  // Low-level helpers
  // ---------------------------------------------------------------------------

  close(): void {
    this.searchIndex.closeAll();
    this.db.close();
  }

  private nowHlc(): string {
    try {
      return this.hlc.now();
    } catch {
      return new Date().toISOString() + `-0000-${this.nodeId}`;
    }
  }

  private loadOrCreateKeys(): void {
    const keyFile = path.join(this.dir, 'authority-ed25519.json');
    if (fs.existsSync(keyFile)) {
      try {
        const j = JSON.parse(fs.readFileSync(keyFile, 'utf8')) as { privateKeyPem: string; publicKeyPem: string };
        this.privateKey = createPrivateKey(j.privateKeyPem);
        this.publicKey = createPublicKey(j.publicKeyPem);
        this.publicKeyPem = j.publicKeyPem;
        return;
      } catch {
        // regenerate below
      }
    }
    const kp = generateKeyPairSync('ed25519');
    this.privateKey = kp.privateKey;
    this.publicKey = kp.publicKey;
    this.publicKeyPem = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    fs.writeFileSync(keyFile, JSON.stringify({ privateKeyPem: privPem, publicKeyPem: this.publicKeyPem }, null, 2), { encoding: 'utf8', mode: 0o600 });
  }

  getPublicKeyPem(): string {
    return this.publicKeyPem;
  }

  getSyncOptions(): {
    authorizeSync?: AuthorizeSyncFn;
    requireSyncAuth?: boolean;
    getAuthHeaders?: (method: string, urlPath: string, bodyObj?: unknown) => Record<string, string>;
  } {
    return {
      ...(this.opts.authorizeSync ? { authorizeSync: this.opts.authorizeSync } : {}),
      ...(this.opts.requireSyncAuth !== undefined ? { requireSyncAuth: this.opts.requireSyncAuth } : {}),
      ...(this.opts.getAuthHeaders ? { getAuthHeaders: this.opts.getAuthHeaders } : {}),
    };
  }

  private runTx<T>(fn: () => T): T {
    const outer = this.txDepth === 0;
    this.txDepth++;
    try {
      const res = this.db.tx(fn);
      this.txDepth--;
      if (outer) this.flushDeferredEvents();
      return res;
    } catch (err) {
      this.txDepth--;
      if (outer) {
        this.deferredEvents.length = 0;
        throw err;
      }
      throw err;
    }
  }

  private emitEvent(type: string, payload: unknown): void {
    try {
      this.db.raw
        .prepare('INSERT INTO events_log(type, payload_json, created_at) VALUES (?, ?, ?)')
        .run(type, JSON.stringify(payload ?? {}), new Date().toISOString());
    } catch {
      // logging must never break business tx
    }
    this.deferredEvents.push({ type, payload });
    if (this.txDepth === 0) this.flushDeferredEvents();
  }

  private flushDeferredEvents(): void {
    const list = this.deferredEvents.splice(0, this.deferredEvents.length);
    for (const { type, payload } of list) {
      try {
        this.opts.emit?.(type, payload);
      } catch {
        // ignore consumer callback error
      }
      try {
        (this.opts as any).onEvent?.(type, payload);
      } catch {
        // ignore
      }
      try {
        this.opts.eventBus?.publish?.({
          type,
          source: `pig://node/${this.nodeId}`,
          subject: (payload as Record<string, unknown> | undefined)?.objectId,
          data: payload,
        });
      } catch {
        // ignore bus errors
      }
    }
  }

  getEvents(type?: string): Array<{ type: string; payload: unknown; createdAt: string }> {
    const rows = (type
      ? this.db.raw.prepare('SELECT type, payload_json, created_at FROM events_log WHERE type = ? ORDER BY id ASC').all(type)
      : this.db.raw.prepare('SELECT type, payload_json, created_at FROM events_log ORDER BY id ASC').all()) as Array<{
      type: string;
      payload_json: string;
      created_at: string;
    }>;
    return rows.map((r) => ({ type: r.type, payload: JSON.parse(r.payload_json), createdAt: r.created_at }));
  }

  getKv<T>(key: string): T | undefined {
    const row = this.db.raw.prepare('SELECT value_json FROM kv_state WHERE key = ?').get(key) as { value_json?: string } | undefined;
    if (!row || row.value_json === undefined) return undefined;
    try {
      return JSON.parse(row.value_json) as T;
    } catch {
      return undefined;
    }
  }

  setKv(key: string, value: unknown): void {
    this.db.raw
      .prepare('INSERT OR REPLACE INTO kv_state(key, value_json) VALUES (?, ?)')
      .run(key, JSON.stringify(value === undefined ? null : value));
  }

  deleteKv(key: string): void {
    this.db.raw.prepare('DELETE FROM kv_state WHERE key = ?').run(key);
  }

  // ---------------------------------------------------------------------------
  // Namespace & ACL
  // ---------------------------------------------------------------------------

  listNamespaces(): string[] {
    const rows = this.db.raw.prepare('SELECT ns FROM namespaces ORDER BY ns ASC').all() as Array<{ ns: string }>;
    return rows.map((r) => r.ns);
  }

  private getNsRow(ns: string): Record<string, unknown> | undefined {
    return this.db.raw.prepare('SELECT * FROM namespaces WHERE ns = ?').get(ns) as Record<string, unknown> | undefined;
  }

  ensureNamespace(
    ns: string,
    opts?: {
      ownerPrincipalId?: string;
      allowedPrincipals?: string[];
      publicRead?: boolean;
      acl?: NamespaceAclConfig | string[] | 'public_read';
      defaultPolicy?: StoragePolicySpec;
      storagePolicy?: StoragePolicySpec;
      authoritativeNodeId?: string;
    },
  ): string {
    if (!ns || typeof ns !== 'string') throw pigError('PIG_INVALID_ARGUMENT', 'namespace is required');
    const existing = this.getNsRow(ns);
    if (existing) {
      if (opts && (opts.acl || opts.allowedPrincipals || opts.publicRead !== undefined)) {
        const cur = this.getNsAcl(ns);
        if (opts.publicRead !== undefined && opts.acl === undefined) {
          cur.publicRead = opts.publicRead;
          this.setKv(`ns_acl:${ns}`, cur);
          this.refreshPolicyHashes(ns, false);
        }
      }
      return ns;
    }
    const acl = this.normalizeNsAclInput(
      opts?.acl ?? (opts?.allowedPrincipals || opts?.publicRead !== undefined ? { allowedPrincipals: opts?.allowedPrincipals, publicRead: opts?.publicRead } : undefined),
      opts?.ownerPrincipalId ?? this.defaultPrincipal,
    );
    const policy: StoragePolicySpec = opts?.storagePolicy ?? opts?.defaultPolicy ?? { defaultRole: 'primary' };
    const aclPolicyHash = `sha256:${pureSha256(canonicalJsonStringify(acl))}`;
    const storagePolicyHash = `sha256:${pureSha256(canonicalJsonStringify(policy))}`;
    const defaultPolicyJson = JSON.stringify({ storagePolicy: policy, acl });
    this.db.raw
      .prepare(
        `INSERT INTO namespaces(ns, authoritative_node_id, epoch, acl_policy_ref, default_policy_json, manifest_commit_seq, root_hash, acl_policy_hash, storage_policy_hash, bucket_bits)
         VALUES (?, ?, 1, ?, ?, 0, '', ?, ?, 8)`,
      )
      .run(ns, opts?.authoritativeNodeId ?? this.nodeId, `ns_acl:${ns}`, defaultPolicyJson, aclPolicyHash, storagePolicyHash);
    this.setKv(`ns_acl:${ns}`, acl);
    return ns;
  }

  createNamespace(ns: string, opts?: Parameters<DataCore['ensureNamespace']>[1]): { namespace: string; epoch: number; acl: NamespaceAclConfig } {
    this.ensureNamespace(ns, opts);
    if (opts && (opts.acl || opts.allowedPrincipals || opts.publicRead !== undefined)) {
      this.setNamespaceAcl(ns, opts.acl ?? { allowedPrincipals: opts.allowedPrincipals, publicRead: opts.publicRead });
    }
    const row = this.getNsRow(ns)!;
    return { namespace: ns, epoch: Number(row.epoch), acl: this.getNsAcl(ns) };
  }

  private normalizeNsAclInput(input: unknown, ownerPrincipalId: string): NamespaceAclConfig {
    const baseAllowed = [...new Set([ownerPrincipalId, this.defaultPrincipal, 'core', 'system'].filter(Boolean))];
    if (input === undefined || input === null) {
      return { allowedPrincipals: baseAllowed, publicRead: false, ownerPrincipalId, adminPrincipals: [ownerPrincipalId] };
    }
    if (input === 'public_read' || input === 'public') {
      return { allowedPrincipals: [...new Set([...baseAllowed, '*'])], publicRead: true, ownerPrincipalId, adminPrincipals: [ownerPrincipalId] };
    }
    if (Array.isArray(input)) {
      return { allowedPrincipals: [...new Set(input.map(String))], publicRead: false, ownerPrincipalId, adminPrincipals: [ownerPrincipalId] };
    }
    if (isPlainObj(input)) {
      const inRec = input as Record<string, unknown>;
      const publicRead = inRec.publicRead === true || inRec.isPublic === true || inRec.acl === 'public_read';
      const rawAllowed = Array.isArray(input.allowedPrincipals)
        ? (input.allowedPrincipals as unknown[]).map(String)
        : Array.isArray(input.readPrincipals)
          ? (input.readPrincipals as unknown[]).map(String)
          : publicRead
            ? [...baseAllowed, '*']
            : baseAllowed;
      return {
        allowedPrincipals: [...new Set(rawAllowed)],
        publicRead,
        ownerPrincipalId,
        ...(Array.isArray(input.readPrincipals) ? { readPrincipals: (input.readPrincipals as unknown[]).map(String) } : {}),
        ...(Array.isArray(input.writePrincipals) ? { writePrincipals: (input.writePrincipals as unknown[]).map(String) } : {}),
        ...(Array.isArray(input.adminPrincipals)
          ? { adminPrincipals: (input.adminPrincipals as unknown[]).map(String) }
          : { adminPrincipals: [ownerPrincipalId] }),
      };
    }
    return { allowedPrincipals: baseAllowed, publicRead: false, ownerPrincipalId, adminPrincipals: [ownerPrincipalId] };
  }

  getNsAcl(ns: string): NamespaceAclConfig {
    const saved = this.getKv<NamespaceAclConfig>(`ns_acl:${ns}`);
    if (saved) return saved;
    const row = this.getNsRow(ns);
    if (!row) {
      return { allowedPrincipals: [this.defaultPrincipal, 'core', 'system'], publicRead: false, ownerPrincipalId: this.defaultPrincipal };
    }
    if (typeof row.default_policy_json === 'string' && row.default_policy_json) {
      try {
        const parsed = JSON.parse(row.default_policy_json) as { acl?: NamespaceAclConfig };
        if (parsed.acl) return parsed.acl;
      } catch {
        // fallback
      }
    }
    return { allowedPrincipals: [this.defaultPrincipal, 'core', 'system'], publicRead: false, ownerPrincipalId: this.defaultPrincipal };
  }

  setNamespaceAcl(ns: string, acl: NamespaceAclConfig | string[] | 'public_read' | Record<string, unknown>): NamespaceAclConfig {
    this.ensureNamespace(ns);
    const prev = this.getNsAcl(ns);
    const owner = prev.ownerPrincipalId ?? this.defaultPrincipal;
    let next: NamespaceAclConfig;
    if (typeof acl === 'string' || Array.isArray(acl)) {
      next = this.normalizeNsAclInput(acl, owner);
      // Explicit list replacement intentionally does not force owner back into allowedPrincipals (supports revocation).
      if (Array.isArray(acl)) next.ownerPrincipalId = owner;
    } else {
      next = this.normalizeNsAclInput(acl, owner);
      if (acl.allowedPrincipals && Array.isArray(acl.allowedPrincipals) && acl.publicRead === undefined && (acl as Record<string, unknown>).isPublic === undefined) {
        next.publicRead = false;
      }
    }
    this.runTx(() => {
      this.setKv(`ns_acl:${ns}`, next);
      this.refreshPolicyHashes(ns, true);
      this.commitManifestTx(ns);
    });
    return next;
  }

  grantNamespaceAccess(ns: string, principalId: string): void {
    this.ensureNamespace(ns);
    const cur = this.getNsAcl(ns);
    if (!cur.allowedPrincipals.includes(principalId)) cur.allowedPrincipals.push(principalId);
    this.runTx(() => {
      this.setKv(`ns_acl:${ns}`, cur);
      this.refreshPolicyHashes(ns, true);
      this.commitManifestTx(ns);
    });
  }

  revokeNamespaceAccess(ns: string, principalId: string): void {
    const cur = this.getNsAcl(ns);
    cur.allowedPrincipals = cur.allowedPrincipals.filter((p) => p !== principalId);
    if (cur.readPrincipals) cur.readPrincipals = cur.readPrincipals.filter((p) => p !== principalId);
    if (cur.writePrincipals) cur.writePrincipals = cur.writePrincipals.filter((p) => p !== principalId);
    this.runTx(() => {
      this.setKv(`ns_acl:${ns}`, cur);
      this.refreshPolicyHashes(ns, true);
      this.commitManifestTx(ns);
    });
  }

  private refreshPolicyHashes(ns: string, writeRow: boolean): void {
    const acl = this.getNsAcl(ns);
    const row = this.getNsRow(ns);
    let policy: unknown = { defaultRole: 'primary' };
    if (row && typeof row.default_policy_json === 'string' && row.default_policy_json) {
      try {
        policy = (JSON.parse(row.default_policy_json) as Record<string, unknown>).storagePolicy ?? policy;
      } catch {
        // ignore
      }
    }
    const aclHash = `sha256:${pureSha256(canonicalJsonStringify(acl))}`;
    const storageHash = `sha256:${pureSha256(canonicalJsonStringify(policy))}`;
    const defaultJson = JSON.stringify({ storagePolicy: policy, acl });
    if (writeRow) {
      this.db.raw
        .prepare('UPDATE namespaces SET acl_policy_ref = ?, acl_policy_hash = ?, storage_policy_hash = ?, default_policy_json = ? WHERE ns = ?')
        .run(`ns_acl:${ns}`, aclHash, storageHash, defaultJson, ns);
    }
  }

  private getEffectiveNsReadPrincipals(ns: string): { publicRead: boolean; principals: Set<string> } {
    const nsAcl = this.getNsAcl(ns);
    const list = nsAcl.readPrincipals ?? nsAcl.allowedPrincipals;
    return { publicRead: nsAcl.publicRead, principals: new Set(list.map(String)) };
  }

  private getEffectiveNsWritePrincipals(ns: string): Set<string> {
    const nsAcl = this.getNsAcl(ns);
    const list = nsAcl.writePrincipals ?? nsAcl.allowedPrincipals;
    return new Set(list.map(String));
  }

  private validateObjectAclTightening(ns: string, objAcl: ObjectAclSpec | null | undefined): void {
    if (!objAcl) return;
    const nsRead = this.getEffectiveNsReadPrincipals(ns);
    const nsWrite = this.getEffectiveNsWritePrincipals(ns);
    const wantsPublic =
      objAcl.publicRead === true ||
      objAcl.isPublic === true ||
      (objAcl.allowedPrincipals as unknown) === '*' ||
      (Array.isArray(objAcl.allowedPrincipals) && objAcl.allowedPrincipals.includes('*'));
    if (wantsPublic) {
      if (!nsRead.publicRead) {
        throw pigError('PIG_FORBIDDEN', `Object ACL override cannot broaden private namespace ${ns} to public read`, {
          reason: 'acl_override_broadens_namespace',
          namespace: ns,
        });
      }
    }

    const checkReadList = (list: unknown) => {
      if (!Array.isArray(list)) return;
      for (const p of list) {
        if (String(p) === '*' && !nsRead.publicRead) {
          throw pigError('PIG_FORBIDDEN', `Object ACL override cannot add wildcard reader in private namespace ${ns}`, {
            reason: 'acl_override_broadens_namespace',
            namespace: ns,
          });
        }
        if (!nsRead.publicRead && !nsRead.principals.has(String(p))) {
          throw pigError('PIG_FORBIDDEN', `Object ACL read principal ${p} is outside namespace ${ns} allowed read principals`, {
            reason: 'acl_override_broadens_namespace',
            namespace: ns,
            principal: String(p),
          });
        }
      }
    };
    checkReadList(objAcl.allowedPrincipals);
    checkReadList(objAcl.readPrincipals);

    // Write list can never broaden beyond namespace write principals (even in public-read namespaces).
    if (Array.isArray(objAcl.writePrincipals)) {
      for (const p of objAcl.writePrincipals) {
        if (!nsWrite.has(String(p))) {
          throw pigError('PIG_FORBIDDEN', `Object ACL write principal ${p} is outside namespace ${ns} write principals`, {
            reason: 'acl_override_broadens_namespace_write',
            namespace: ns,
            principal: String(p),
          });
        }
      }
    }
  }

  private getObjectAcl(ns: string, objectId: string, meta?: PigObjectMeta | null): ObjectAclSpec | null {
    const aux = this.db.raw.prepare('SELECT acl_json FROM object_aux WHERE namespace = ? AND object_id = ?').get(ns, objectId) as
      | { acl_json?: string | null }
      | undefined;
    if (aux && aux.acl_json) {
      try {
        return JSON.parse(aux.acl_json) as ObjectAclSpec;
      } catch {
        // continue
      }
    }
    if (meta?.aclOverrideRef) {
      const g = this.db.raw.prepare('SELECT allow_principals_json, is_public FROM object_grants WHERE object_key = ?').get(meta.aclOverrideRef) as
        | { allow_principals_json: string; is_public: number }
        | undefined;
      if (g) {
        return {
          allowedPrincipals: JSON.parse(g.allow_principals_json) as string[],
          isPublic: Number(g.is_public) === 1,
        };
      }
    }
    return null;
  }

  getObjectAclSpec(namespace: string, objectId: string): ObjectAclSpec | null {
    return this.getObjectAcl(namespace, objectId, this.getMeta(namespace, objectId));
  }

  checkAccess(callerPrincipal: unknown, namespace: string, objectId?: string | null, action: string = 'read'): boolean {
    // Support (principal, namespace, action) 3-arg form.
    if (objectId !== null && objectId !== undefined && ALL_ACTIONS.has(objectId) && arguments.length === 3) {
      action = objectId;
      objectId = undefined;
    }
    action = action.replace(/^object:/, '').replace(/^namespace:/, '');
    const principal = normalizePrincipal(callerPrincipal);
    if (!principal) return false;

    // Internal ACL is ALWAYS checked (namespace + object override); external policy is an additional veto gate.
    const allowed = this.internalCheckAccess(principal, namespace, objectId ?? undefined, action);
    if (!allowed) return false;

    const pol = this.opts.policy?.checkAccess ? this.opts.policy : this.opts.acl?.checkAccess ? this.opts.acl : undefined;
    if (pol?.checkAccess) {
      try {
        const r = pol.checkAccess(principal, namespace, objectId ?? undefined, action);
        if (typeof r === 'boolean') return r;
        if (r && typeof r === 'object' && typeof (r as { allowed?: unknown }).allowed === 'boolean') {
          return (r as { allowed: boolean }).allowed;
        }
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }

  private internalCheckAccess(principal: string, ns: string, objectId?: string, action: string = 'read'): boolean {
    const nsAcl = this.getNsAcl(ns);
    if (nsAcl.publicRead && action === 'read') {
      // Namespace public read passes outer gate; object override may still tighten.
    } else {
      const candidates =
        action === 'admin'
          ? (nsAcl.adminPrincipals ?? (nsAcl.ownerPrincipalId ? [nsAcl.ownerPrincipalId] : nsAcl.allowedPrincipals))
          : action === 'write'
            ? (nsAcl.writePrincipals ?? nsAcl.allowedPrincipals)
            : (nsAcl.readPrincipals ?? nsAcl.allowedPrincipals);
      const set = new Set<string>((candidates ?? []).map(String));
      if (!set.has(principal) && !(action !== 'admin' && set.has('*'))) return false;
    }

    if (!objectId) return true;
    const objAcl = this.getObjectAcl(ns, objectId, this.getMeta(ns, objectId));
    if (objAcl) {
      const isPub = objAcl.publicRead === true || objAcl.isPublic === true;
      if (isPub && action === 'read') return true;
      const list =
        action === 'read'
          ? (objAcl.readPrincipals ?? objAcl.allowedPrincipals)
          : action === 'write'
            ? (objAcl.writePrincipals ?? objAcl.allowedPrincipals)
            : undefined;
      if (Array.isArray(list)) return list.map(String).includes(principal) || list.map(String).includes('*');
    }
    return true;
  }

  setObjectAcl(
    objectIdOrRef: string | { namespace: string; objectId: string },
    acl: ObjectAclSpec | string[] | 'public_read' | null,
    opts?: { namespace?: string; actor?: unknown; caller?: unknown; internal?: boolean },
  ): PigObjectMeta {
    const meta = this.resolveMetaArg(objectIdOrRef, opts?.namespace);
    if (!meta) throw pigError('PIG_NOT_FOUND', `Object not found: ${String(objectIdOrRef)}`);
    if (opts?.internal !== true) {
      const callerRaw = opts?.caller !== undefined ? opts.caller : opts?.actor;
      const principal = callerRaw !== undefined && callerRaw !== null ? principalFromActor(callerRaw, this.defaultPrincipal) : this.defaultPrincipal;
      if (!principal || !this.checkAccess(principal, meta.namespace, undefined, 'admin')) {
        throw pigError('PIG_FORBIDDEN', `Principal ${principal || '(none)'} lacks namespace:admin to set Object ACL`, {
          namespace: meta.namespace,
          objectId: meta.objectId,
          principal,
          action: 'admin',
        });
      }
    }
    this.runTx(() => {
      if (acl === null) {
        meta.aclOverrideRef = undefined;
        this.saveObjectAclAux(meta.namespace, meta.objectId, null);
        const gKey = `${meta.namespace}/${meta.objectId}`;
        this.db.raw.prepare('DELETE FROM object_grants WHERE object_key = ?').run(gKey);
        this.saveMetaTx(meta);
      } else {
        let spec: ObjectAclSpec;
        if (typeof acl === 'string') {
          if (acl === 'public_read' || acl === 'public') spec = { isPublic: true, publicRead: true };
          else {
            const g = this.db.raw.prepare('SELECT allow_principals_json, is_public FROM object_grants WHERE object_key = ?').get(acl) as
              | { allow_principals_json: string; is_public: number }
              | undefined;
            if (!g) throw pigError('PIG_NOT_FOUND', `ACL grant ref not found: ${acl}`);
            spec = { allowedPrincipals: JSON.parse(g.allow_principals_json) as string[], isPublic: Number(g.is_public) === 1 };
          }
        } else if (Array.isArray(acl)) {
          spec = { allowedPrincipals: acl.map(String) };
        } else {
          spec = { ...acl };
        }
        this.validateObjectAclTightening(meta.namespace, spec);
        const gKey = `${meta.namespace}/${meta.objectId}`;
        this.db.raw
          .prepare('INSERT OR REPLACE INTO object_grants(object_key, allow_principals_json, is_public) VALUES (?, ?, ?)')
          .run(gKey, JSON.stringify(spec.allowedPrincipals ?? []), spec.isPublic || spec.publicRead ? 1 : 0);
        meta.aclOverrideRef = gKey;
        this.saveObjectAclAux(meta.namespace, meta.objectId, spec);
        meta.updatedAtHlc = this.nowHlc();
        this.saveMetaTx(meta);
      }
      this.commitManifestTx(meta.namespace);
    });
    return this.getMeta(meta.namespace, meta.objectId)!;
  }

  updateObjectAcl(
    objectIdOrRef: string,
    acl: ObjectAclSpec | string[] | null,
    opts?: { namespace?: string; actor?: unknown; caller?: unknown; internal?: boolean },
  ): PigObjectMeta {
    return this.setObjectAcl(objectIdOrRef, acl, opts);
  }

  publishObject(
    sourceRef: string,
    targetNamespace: string,
    actor?: unknown,
    opts?: { confirm?: boolean; confirmPublic?: boolean; explicitConfirm?: boolean; confirmCrossNamespace?: boolean; caller?: unknown; internal?: boolean },
  ): PigObjectMeta {
    const parsed = parseObjectRef(sourceRef);
    const confirm =
      opts?.confirm === true ||
      opts?.confirmPublic === true ||
      opts?.explicitConfirm === true ||
      opts?.confirmCrossNamespace === true ||
      (isPlainObj(actor) && (actor.confirm === true || actor.confirmed === true));
    if (!confirm) {
      throw pigError('PIG_PRECONDITION_FAILED', 'publishObject requires explicit confirmation flag (confirm: true)', {
        reason: 'explicit_confirm_required',
      });
    }
    const effectiveActor = opts?.caller !== undefined ? opts.caller : actor;
    const principal = principalFromActor(effectiveActor, this.defaultPrincipal);
    if (opts?.internal !== true && !this.checkAccess(principal, parsed.namespace, parsed.objectId, 'admin')) {
      throw pigError('PIG_FORBIDDEN', `Principal ${principal} lacks namespace:admin to publish from ${parsed.namespace}`);
    }
    const sourceMeta = this.getMeta(parsed.namespace, parsed.objectId) ?? this.findMeta(parsed.objectId, parsed.namespace);
    if (!sourceMeta) throw pigError('PIG_NOT_FOUND', `Source object not found: ${sourceRef}`);
    const readRes = this.readObject(makePinnedRef(parsed.namespace, sourceMeta.objectId, sourceMeta.headVersionId), {
      caller: principal,
      verifyAcl: true,
    });
    // Ensure target namespace exists (publicRead only if caller explicitly configured target public beforehand).
    const targetExisted = this.getNsRow(targetNamespace) !== undefined;
    this.ensureNamespace(targetNamespace, { ownerPrincipalId: principal });
    const sourceData = readRes.data ?? Buffer.from('');
    const newMeta = this.createObject(
      {
        namespace: targetNamespace,
        logicalPath: sourceMeta.logicalPath,
        kind: sourceMeta.kind,
        carrier: 'blob',
        data: sourceData,
        mimeType: sourceMeta.mimeType,
        tags: sourceMeta.tags,
        attrs: { ...(sourceMeta.attrs ?? {}), publishedFrom: makeFloatingRef(sourceMeta.namespace, sourceMeta.objectId) },
      },
      effectiveActor,
    );
    this.emitEvent('ObjectPublished', {
      sourceNamespace: sourceMeta.namespace,
      sourceObjectId: sourceMeta.objectId,
      targetNamespace,
      targetObjectId: newMeta.objectId,
      targetExisted,
    });
    return newMeta;
  }

  // ---------------------------------------------------------------------------
  // Metadata & version storage helpers
  // ---------------------------------------------------------------------------

  getMeta(namespace: string, objectId: string): PigObjectMeta | null {
    const row = this.db.raw.prepare('SELECT meta_json FROM object_meta WHERE namespace = ? AND object_id = ?').get(namespace, objectId) as
      | { meta_json: string }
      | undefined;
    if (!row) return null;
    return JSON.parse(row.meta_json) as PigObjectMeta;
  }

  getObjectMeta(objectId: string, namespace?: string): PigObjectMeta | null {
    return this.findMeta(objectId, namespace);
  }

  private findMeta(idOrPath: string, namespace?: string): PigObjectMeta | null {
    if (!idOrPath) return null;
    if (idOrPath.startsWith('pig://')) {
      const p = parseObjectRef(idOrPath);
      const m = this.getMeta(p.namespace, p.objectId);
      if (m) return m;
    }
    if (namespace) {
      const direct = this.getMeta(namespace, idOrPath);
      if (direct) return direct;
      const byPath =
        (this.db.raw.prepare('SELECT meta_json FROM object_meta WHERE namespace = ? AND logical_path = ?').get(namespace, idOrPath) as
          | { meta_json: string }
          | undefined) ??
        (this.db.raw
          .prepare('SELECT meta_json FROM object_meta WHERE namespace = ? AND logical_path = ?')
          .get(namespace, idOrPath.startsWith('/') ? idOrPath.slice(1) : '/' + idOrPath) as { meta_json: string } | undefined);
      if (byPath) {
        const m = JSON.parse(byPath.meta_json) as PigObjectMeta;
        if (m.lifecycle !== 'deleted_tombstone') return m;
      }
      return null;
    }
    const row = this.db.raw.prepare('SELECT meta_json FROM object_meta WHERE object_id = ? LIMIT 1').get(idOrPath) as
      | { meta_json: string }
      | undefined;
    if (row) return JSON.parse(row.meta_json) as PigObjectMeta;
    const byPath = this.db.raw.prepare('SELECT meta_json FROM object_meta WHERE logical_path = ? LIMIT 1').get(idOrPath) as
      | { meta_json: string }
      | undefined;
    return byPath ? (JSON.parse(byPath.meta_json) as PigObjectMeta) : null;
  }

  private resolveMetaArg(arg: string | PigObjectMeta | { namespace: string; objectId: string }, namespace?: string): PigObjectMeta | null {
    if (typeof arg === 'object' && arg !== null) {
      if ('headVersionId' in arg) return arg as PigObjectMeta;
      if ('objectId' in arg && 'namespace' in arg) return this.getMeta(arg.namespace, arg.objectId);
    }
    const s = String(arg);
    if (s.startsWith('pig://')) {
      const p = parseObjectRef(s);
      return this.getMeta(p.namespace, p.objectId) ?? this.findMeta(p.objectId, p.namespace);
    }
    return this.findMeta(s, namespace);
  }

  listVersions(namespace: string, objectId: string): ObjectVersion[] {
    const rows = this.db.raw
      .prepare('SELECT version_json FROM object_versions WHERE namespace = ? AND object_id = ?')
      .all(namespace, objectId) as Array<{ version_json: string }>;
    const list = rows.map((r) => JSON.parse(r.version_json) as ObjectVersion);
    list.sort((a, b) => {
      if (a.hlc !== b.hlc) return cmpStr(a.hlc, b.hlc);
      return cmpStr(a.createdAt, b.createdAt);
    });
    return list;
  }

  getVersion(namespace: string, objectId: string, versionId: string): ObjectVersion | null {
    if (!versionId) return null;
    const all = this.listVersions(namespace, objectId);
    const exact = all.find((v) => v.versionId === versionId);
    if (exact) return exact;
    if (!versionId.startsWith('sha256:') && /^[0-9a-fA-F]{64}$/.test(versionId)) {
      const withPrefix = all.find((v) => v.versionId === `sha256:${versionId}`);
      if (withPrefix) return withPrefix;
    }
    return null;
  }

  private saveMetaTx(meta: PigObjectMeta): void {
    const pathKey = meta.lifecycle === 'deleted_tombstone' ? `${meta.logicalPath}#tombstone#${meta.objectId}` : meta.logicalPath;
    this.db.raw
      .prepare('INSERT OR REPLACE INTO object_meta(namespace, object_id, logical_path, meta_json) VALUES (?, ?, ?, ?)')
      .run(meta.namespace, meta.objectId, pathKey, JSON.stringify(meta));
  }

  private saveObjectAclAux(
    ns: string,
    objectId: string,
    acl: ObjectAclSpec | null | undefined,
    extra?: { removedTags?: string[]; deletedAtMs?: number | null; mergeConflicts?: MergeConflict[] | null },
  ): void {
    const cur = this.db.raw.prepare('SELECT acl_json, removed_tags_json, deleted_at_ms, merge_conflicts_json FROM object_aux WHERE namespace = ? AND object_id = ?').get(ns, objectId) as
      | { acl_json: string | null; removed_tags_json: string; deleted_at_ms: number | null; merge_conflicts_json: string | null }
      | undefined;
    const nextAcl = acl === undefined ? (cur?.acl_json ? JSON.parse(cur.acl_json) : null) : acl;
    const nextRemoved = extra?.removedTags ?? (cur?.removed_tags_json ? (JSON.parse(cur.removed_tags_json) as string[]) : []);
    const nextDeleted = extra?.deletedAtMs !== undefined ? extra.deletedAtMs : (cur?.deleted_at_ms ?? null);
    const nextConflicts =
      extra?.mergeConflicts !== undefined
        ? extra.mergeConflicts === null
          ? null
          : JSON.stringify(extra.mergeConflicts)
        : (cur?.merge_conflicts_json ?? null);
    this.db.raw
      .prepare(
        'INSERT OR REPLACE INTO object_aux(namespace, object_id, acl_json, removed_tags_json, deleted_at_ms, merge_conflicts_json) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(ns, objectId, nextAcl ? JSON.stringify(nextAcl) : null, JSON.stringify(nextRemoved), nextDeleted, nextConflicts);
  }

  private saveVersionTx(v: ObjectVersion, namespace: string): void {
    this.db.raw
      .prepare(
        'INSERT OR REPLACE INTO object_versions(version_id, object_id, namespace, parents_json, version_json) VALUES (?, ?, ?, ?, ?)',
      )
      .run(v.versionId, v.objectId, namespace, JSON.stringify(v.parents ?? []), JSON.stringify(v));
  }

  private upsertLocalPlacement(ns: string, versionId: string, role: string, state: string, nodeId?: string): void {
    this.db.raw
      .prepare(
        'INSERT OR REPLACE INTO placement(namespace, version_id, node_id, role, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(ns, versionId, nodeId ?? this.nodeId, role, state, new Date().toISOString());
  }

  setPlacement(
    input:
      | { namespace: string; versionId: string; nodeId?: string; role: string; state?: string; updatedAt?: string }
      | string,
    versionId?: string,
    nodeIdOrRole?: string,
    roleOrState?: string,
    stateArg?: string,
  ): void {
    let ns: string, vid: string, nodeId: string, role: string, state: string, updatedAt: string;
    if (typeof input === 'object') {
      ns = input.namespace;
      vid = input.versionId;
      nodeId = input.nodeId ?? this.nodeId;
      role = input.role;
      state = input.state ?? 'complete';
      updatedAt = input.updatedAt ?? new Date().toISOString();
    } else {
      // Support (ns, versionId, role, state) or (ns, versionId, nodeId, role, state)
      ns = input;
      vid = versionId!;
      if (nodeIdOrRole && STORAGE_ROLES.includes(nodeIdOrRole as (typeof STORAGE_ROLES)[number])) {
        nodeId = this.nodeId;
        role = nodeIdOrRole;
        state = roleOrState ?? 'complete';
      } else {
        nodeId = nodeIdOrRole ?? this.nodeId;
        role = roleOrState ?? 'cache';
        state = stateArg ?? 'complete';
      }
      updatedAt = new Date().toISOString();
    }
    this.db.raw
      .prepare('INSERT OR REPLACE INTO placement(namespace, version_id, node_id, role, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(ns, vid, nodeId, role, state, updatedAt);
  }

  private refreshBacklinksFromText(ns: string, objectId: string, versionId: string, text: string): void {
    this.db.raw.prepare('DELETE FROM backlinks WHERE from_namespace = ? AND from_object_id = ?').run(ns, objectId);
    const seen = new Set<string>();
    const re = /pig:\/\/[A-Za-z0-9_.:-]+\/[A-Za-z0-9_./-]+(?:@[A-Za-z0-9:]+)?/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text)) !== null) {
      const uri = m[0];
      if (seen.has(uri)) continue;
      seen.add(uri);
      try {
        const p = parseObjectRef(uri);
        const toObjId = this.resolveTargetObjectId(p.namespace, p.objectId);
        const status = toObjId ? 'ok' : 'missing';
        this.db.raw
          .prepare(
            'INSERT INTO backlinks(from_namespace, from_object_id, from_version_id, to_ref, ref_kind, to_object_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
          )
          .run(ns, objectId, versionId, uri, p.pinned ? 'pinned' : 'floating', toObjId ?? p.objectId, status);
      } catch {
        // ignore malformed ref text
      }
    }
  }

  private resolveTargetObjectId(ns: string, objectIdOrPath: string): string | null {
    const m = this.getMeta(ns, objectIdOrPath) ?? this.findMeta(objectIdOrPath, ns);
    return m ? m.objectId : null;
  }

  addBacklink(
    input:
      | { fromNamespace?: string; fromObjectId: string; fromVersionId?: string; toRef: string; refKind?: string; toObjectId?: string }
      | string,
    toRef?: string,
    refKind?: string,
  ): void {
    let fromNs = '';
    let fromObjId = '';
    let fromVer: string | null = null;
    let tRef = '';
    let rKind = 'floating';
    let toObjId: string | undefined;
    if (typeof input === 'object') {
      fromObjId = input.fromObjectId;
      fromNs = input.fromNamespace ?? this.findMeta(fromObjId)?.namespace ?? '';
      fromVer = input.fromVersionId ?? null;
      tRef = input.toRef;
      rKind = input.refKind ?? (toRefPinned(tRef) ? 'pinned' : 'floating');
      toObjId = input.toObjectId;
    } else {
      // fromRef could be pig:// or objectId
      if (input.startsWith('pig://')) {
        const p = parseObjectRef(input);
        fromNs = p.namespace;
        fromObjId = p.objectId;
        fromVer = p.versionId ?? null;
      } else {
        fromObjId = input;
        fromNs = this.findMeta(input)?.namespace ?? '';
      }
      tRef = toRef ?? '';
      rKind = refKind ?? (toRefPinned(tRef) ? 'pinned' : 'floating');
    }
    if (!tRef) throw pigError('PIG_INVALID_ARGUMENT', 'toRef is required for backlink');
    if (!toObjId) {
      try {
        const p = parseObjectRef(tRef);
        toObjId = this.resolveTargetObjectId(p.namespace, p.objectId) ?? p.objectId;
      } catch {
        toObjId = tRef;
      }
    }
    this.db.raw
      .prepare(
        'INSERT INTO backlinks(from_namespace, from_object_id, from_version_id, to_ref, ref_kind, to_object_id, status) VALUES (?, ?, ?, ?, ?, ?, ?)',
      )
      .run(fromNs, fromObjId, fromVer, tRef, rKind, toObjId, 'ok');
  }

  // ---------------------------------------------------------------------------
  // Blob storage
  // ---------------------------------------------------------------------------

  putBlob(
    data: Buffer | Uint8Array | string,
    opts?: { mimeType?: string; namespace?: string; role?: string },
  ): { versionId: string; sha256Hex: string; sizeBytes: number; blobPath: string; path: string; cid: string } {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const hex = pureSha256(buf);
    const versionId = `sha256:${hex}`;
    const blobDir = path.join(this.blobsDir, hex.slice(0, 2));
    const blobPath = path.join(blobDir, hex);
    fs.mkdirSync(blobDir, { recursive: true });

    if (!fs.existsSync(blobPath)) {
      const tmp = path.join(blobDir, `.${hex}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`);
      fs.writeFileSync(tmp, buf);
      // Verify complete bytes before atomic rename.
      const verifyHex = pureSha256(fs.readFileSync(tmp));
      if (verifyHex !== hex) {
        fs.rmSync(tmp, { force: true });
        throw pigError('PIG_CONFLICT', 'Blob SHA-256 verification failed before atomic rename', { reason: 'blob_hash_mismatch' });
      }
      try {
        fs.renameSync(tmp, blobPath);
      } catch (err) {
        // On Windows rename fails if target already exists (concurrent writer) — accept if target is valid.
        fs.rmSync(tmp, { force: true });
        if (!fs.existsSync(blobPath)) throw err;
      }
    }

    const mime = opts?.mimeType ?? 'application/octet-stream';
    this.db.raw
      .prepare(
        'INSERT OR REPLACE INTO object_blobs(version_id, namespace, sha256_hex, size_bytes, mime, local_path) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(versionId, opts?.namespace ?? '', hex, buf.length, mime, blobPath);

    if (opts?.namespace) {
      const existingPl = this.db.raw
        .prepare('SELECT role FROM placement WHERE namespace = ? AND version_id = ? AND node_id = ?')
        .get(opts.namespace, versionId, this.nodeId) as { role: string } | undefined;
      this.upsertLocalPlacement(opts.namespace, versionId, opts?.role ?? existingPl?.role ?? 'primary', 'complete');
    }
    this.db.raw
      .prepare("UPDATE placement SET state = 'complete', updated_at = ? WHERE version_id = ? AND node_id = ? AND state = 'corrupt'")
      .run(new Date().toISOString(), versionId, this.nodeId);
    return { versionId, sha256Hex: hex, sizeBytes: buf.length, blobPath, path: blobPath, cid: versionId };
  }

  private getRemoteBlobHolders(versionId: string): Array<{ nodeId: string; role: string; namespace?: string }> {
    const hex = versionId.replace(/^sha256:/i, '');
    const vid = `sha256:${hex}`;
    const rows = this.db.raw
      .prepare("SELECT node_id, role, namespace FROM placement WHERE version_id IN (?, ?) AND node_id != ? AND state IN ('complete', 'unverified')")
      .all(versionId, vid, this.nodeId) as Array<{ node_id: string; role: string; namespace: string }>;
    return rows.map((r) => ({ nodeId: r.node_id, role: r.role, namespace: r.namespace }));
  }

  private markLocalBlobCorrupt(namespace: string | undefined, versionId: string, hex: string, filePath: string): void {
    const vid = versionId.startsWith('sha256:') ? versionId : `sha256:${hex}`;
    const nowIso = new Date().toISOString();
    try {
      const upd = this.db.raw
        .prepare("UPDATE placement SET state = 'corrupt', updated_at = ? WHERE (version_id = ? OR version_id = ?) AND node_id = ?")
        .run(nowIso, vid, `sha256:${hex}`, this.nodeId);
      if (!Number(upd.changes)) {
        this.upsertLocalPlacement(namespace ?? '', vid, 'cache', 'corrupt', this.nodeId);
      }
    } catch {
      // best-effort placement state mark
    }
    // Move corrupt bytes aside so a healthy replica can be imported at the canonical CAS path.
    try {
      if (fs.existsSync(filePath)) {
        const quarantinePath = `${filePath}.corrupt`;
        try {
          fs.rmSync(quarantinePath, { force: true });
        } catch {
          // ignore
        }
        fs.renameSync(filePath, quarantinePath);
      }
    } catch {
      // ignore filesystem rename failure
    }
    this.emitEvent('BlobCorrupted', { namespace: namespace ?? null, versionId: vid, sha256Hex: hex, state: 'corrupt' });
  }

  private trySyncReplicaRepair(ns: string | undefined, versionId: string, hex: string): Buffer | null {
    const fn = this.opts.fetchReplicaBlob;
    if (!fn) return null;
    try {
      const res = fn({ versionId, sha256Hex: hex, ...(ns ? { namespace: ns } : {}), holders: this.getRemoteBlobHolders(versionId) });
      if (!res || typeof (res as Promise<unknown>).then === 'function') return null;
      const buf = Buffer.isBuffer(res) ? res : typeof res === 'string' ? Buffer.from(res, 'utf8') : Buffer.from(res as Uint8Array);
      if (pureSha256(buf) !== hex) {
        throw pigError('PIG_CONFLICT', 'Replica repair blob failed SHA-256 verification', {
          reason: 'replica_hash_mismatch',
          versionId,
        });
      }
      this.importBlob(buf, { expectedHash: hex, namespace: ns, role: 'cache' });
      return buf;
    } catch (err) {
      if (err && typeof err === 'object' && (err as { code?: string }).code === 'PIG_CONFLICT') throw err;
      return null;
    }
  }

  /** Asynchronously repair a missing or corrupt local blob from a healthy replica source and store it into CAS. */
  async repairBlob(
    versionId: string,
    opts?: { namespace?: string; fetchReplicaBlob?: DataCoreOptions['fetchReplicaBlob'] },
  ): Promise<Buffer> {
    const vid = versionId.startsWith('sha256:') ? versionId : /^[0-9a-fA-F]{64}$/.test(versionId) ? `sha256:${versionId.toLowerCase()}` : versionId;
    const hex = vid.replace(/^sha256:/, '').toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(hex)) throw pigError('PIG_INVALID_ARGUMENT', `Invalid versionId for repairBlob: ${versionId}`);
    const fn = opts?.fetchReplicaBlob ?? this.opts.fetchReplicaBlob;
    if (!fn) {
      throw pigError('PIG_CAPABILITY_UNAVAILABLE', 'No fetchReplicaBlob callback configured to repair blob', {
        reason: 'no_replica_source',
        versionId: vid,
      });
    }
    const res = await fn({ versionId: vid, sha256Hex: hex, ...(opts?.namespace ? { namespace: opts.namespace } : {}), holders: this.getRemoteBlobHolders(vid) });
    if (!res) {
      throw pigError('PIG_CAPABILITY_UNAVAILABLE', 'Replica source did not return blob bytes for repair', {
        reason: 'object_blob_offline',
        versionId: vid,
      });
    }
    const buf = Buffer.isBuffer(res) ? res : typeof res === 'string' ? Buffer.from(res, 'utf8') : Buffer.from(res as Uint8Array);
    const imp = this.importBlob(buf, { expectedHash: hex, namespace: opts?.namespace ?? '', role: 'cache' });
    this.db.raw.prepare("UPDATE placement SET state = 'complete', updated_at = ? WHERE version_id = ? AND node_id = ?").run(new Date().toISOString(), vid, this.nodeId);
    this.emitEvent('BlobRepairedFromReplica', { namespace: opts?.namespace ?? null, versionId: imp.versionId, sha256Hex: hex });
    return buf;
  }

  async getBlobByVersionAsync(
    versionId: string,
    opts?: { namespace?: string; allowUnpinned?: boolean; fetchReplicaBlob?: DataCoreOptions['fetchReplicaBlob'] },
  ): Promise<Buffer> {
    try {
      return this.getBlobByVersion(versionId, opts);
    } catch {
      return this.repairBlob(versionId, opts);
    }
  }

  private blobHexForVersion(v: ObjectVersion): string | null {
    if (typeof v.payloadRef === 'string') {
      const pr = v.payloadRef;
      if (pr.startsWith('sha256:') && /^[0-9a-f]{64}$/i.test(pr.slice(7))) return pr.slice(7).toLowerCase();
      if (/^[0-9a-f]{64}$/i.test(pr)) return pr.toLowerCase();
    }
    if (typeof v.versionId === 'string' && v.versionId.startsWith('sha256:') && /^[0-9a-f]{64}$/i.test(v.versionId.slice(7))) {
      return v.versionId.slice(7).toLowerCase();
    }
    const row = this.db.raw
      .prepare('SELECT sha256_hex FROM object_blobs WHERE version_id = ? LIMIT 1')
      .get(v.versionId) as { sha256_hex?: string } | undefined;
    return row?.sha256_hex ?? null;
  }

  private readLocalBlobForVersion(v: ObjectVersion, namespace: string): Buffer | null {
    const hex = this.blobHexForVersion(v);
    if (!hex) return null;
    // Check local placement not corrupt/partial if rows exist for this version.
    const pl = this.db.raw
      .prepare('SELECT state FROM placement WHERE version_id = ? AND node_id = ?')
      .all(`sha256:${hex}`, this.nodeId) as Array<{ state: string }>;
    if (pl.length > 0 && pl.every((r) => r.state !== 'complete')) {
      if (pl.some((r) => r.state === 'corrupt')) {
        return this.trySyncReplicaRepair(namespace, `sha256:${hex}`, hex);
      }
      return null;
    }

    const candidatePaths = [path.join(this.blobsDir, hex.slice(0, 2), hex)];
    const ob = this.db.raw
      .prepare('SELECT local_path FROM object_blobs WHERE sha256_hex = ? OR version_id = ? LIMIT 1')
      .get(hex, `sha256:${hex}`) as { local_path: string } | undefined;
    if (ob?.local_path) candidatePaths.unshift(ob.local_path);

    for (const p of candidatePaths) {
      if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
        const buf = fs.readFileSync(p);
        if (pureSha256(buf) !== hex) {
          this.markLocalBlobCorrupt(namespace, v.versionId, hex, p);
          const repaired = this.trySyncReplicaRepair(namespace, `sha256:${hex}`, hex);
          if (repaired) return repaired;
          throw pigError('PIG_CONFLICT', `Local blob hash mismatch (possible corruption): ${v.versionId}`, {
            reason: 'blob_hash_mismatch',
            versionId: v.versionId,
            placementState: 'corrupt',
          });
        }
        return buf;
      }
    }
    return null;
  }

  getBlobByVersion(
    versionId: string,
    opts?: { namespace?: string; allowUnpinned?: boolean; caller?: unknown },
  ): Buffer {
    let vid = versionId;
    if (typeof vid === 'string' && vid.startsWith('pig://')) {
      const p = parseObjectRef(vid);
      const m = this.getMeta(p.namespace, p.objectId);
      if (!m) throw pigError('PIG_NOT_FOUND', `Object not found for ref ${versionId}`);
      vid = p.pinned && p.versionId ? p.versionId : m.headVersionId;
    }
    const hex = vid.startsWith('sha256:') ? vid.slice(7).toLowerCase() : /^[0-9a-fA-F]{64}$/.test(vid) ? vid.toLowerCase() : '';
    const lookupVids = [...new Set([vid, hex ? `sha256:${hex}` : vid, hex].filter(Boolean))];

    if (opts?.caller !== undefined) {
      const vr = this.db.raw
        .prepare('SELECT namespace, object_id FROM object_versions WHERE version_id = ? LIMIT 1')
        .get(vid) as { namespace: string; object_id: string } | undefined;
      if (vr && !this.checkAccess(opts.caller, opts.namespace ?? vr.namespace, vr.object_id, 'read')) {
        throw pigError('PIG_FORBIDDEN', 'Caller lacks read permission for blob');
      }
    }

    if (hex) {
      const pl = this.db.raw
        .prepare('SELECT state FROM placement WHERE version_id = ? AND node_id = ?')
        .all(`sha256:${hex}`, this.nodeId) as Array<{ state: string }>;
      if (pl.length === 0 || pl.some((r) => r.state === 'complete') || opts?.allowUnpinned === true) {
        const candidatePaths = [path.join(this.blobsDir, hex.slice(0, 2), hex)];
        const ob = this.db.raw
          .prepare('SELECT local_path FROM object_blobs WHERE version_id = ? OR sha256_hex = ? LIMIT 1')
          .get(`sha256:${hex}`, hex) as { local_path: string } | undefined;
        if (ob?.local_path) candidatePaths.unshift(ob.local_path);
        for (const p of candidatePaths) {
          if (p && fs.existsSync(p) && fs.statSync(p).isFile()) {
            const buf = fs.readFileSync(p);
            if (pureSha256(buf) !== hex) {
              this.markLocalBlobCorrupt(opts?.namespace, `sha256:${hex}`, hex, p);
              const repaired = this.trySyncReplicaRepair(opts?.namespace, `sha256:${hex}`, hex);
              if (repaired) return repaired;
              throw pigError('PIG_CONFLICT', 'Blob SHA-256 mismatch on read', {
                reason: 'blob_hash_mismatch',
                versionId: vid,
                placementState: 'corrupt',
              });
            }
            return buf;
          }
        }
      }
    }

    // Offline path: report complete remote holders, never fabricate bytes.
    const placeholders = lookupVids.map(() => '?').join(',');
    const holderRows = this.db.raw
      .prepare(`SELECT node_id, role, namespace FROM placement WHERE version_id IN (${placeholders}) AND state = 'complete' AND node_id != ?`)
      .all(...lookupVids, this.nodeId) as Array<{ node_id: string; role: string; namespace: string }>;
    const holders = holderRows.map((r) => ({ nodeId: r.node_id, role: r.role, namespace: r.namespace }));
    const holderNodeIds = [...new Set(holderRows.map((r) => r.node_id))];
    const obRow = this.db.raw
      .prepare(`SELECT size_bytes FROM object_blobs WHERE version_id IN (${placeholders}) LIMIT 1`)
      .get(...lookupVids) as { size_bytes?: number } | undefined;
    let sizeBytes = obRow?.size_bytes ?? 0;
    if (!sizeBytes) {
      const vRow = this.db.raw
        .prepare(`SELECT version_json FROM object_versions WHERE version_id IN (${placeholders}) LIMIT 1`)
        .get(...lookupVids) as { version_json?: string } | undefined;
      if (vRow?.version_json) {
        try {
          sizeBytes = Number((JSON.parse(vRow.version_json) as { sizeBytes?: number }).sizeBytes ?? 0);
        } catch {
          // ignore parse fallback
        }
      }
    }
    throw pigError('PIG_CAPABILITY_UNAVAILABLE', 'Object blob body is not available locally (offline holders listed)', {
      reason: 'object_blob_offline',
      holders,
      holderNodeIds,
      sizeBytes,
      versionId: vid,
    });
  }

  getBlob(versionId: string, opts?: { namespace?: string; allowUnpinned?: boolean }): Buffer {
    return this.getBlobByVersion(versionId, opts);
  }

  /**
   * Import externally supplied blob bytes into local CAS after verifying SHA-256 against expectedHash.
   * Mismatched bytes are rejected with PIG_CONFLICT and never persisted.
   */
  importBlob(
    data: Buffer | Uint8Array | string,
    opts?: { expectedHash?: string; expectedSha256?: string; mimeType?: string; namespace?: string; role?: string },
  ): { versionId: string; sha256Hex: string; sizeBytes: number; blobPath: string; path: string; cid: string } {
    const buf = typeof data === 'string' ? Buffer.from(data, 'utf8') : Buffer.from(data);
    const hex = pureSha256(buf);
    const expectedRaw = opts?.expectedSha256 ?? opts?.expectedHash;
    const expectedHex = expectedRaw ? String(expectedRaw).replace(/^sha256:/i, '').toLowerCase() : null;
    if (expectedHex && hex !== expectedHex) {
      throw pigError('PIG_CONFLICT', `Blob SHA-256 verification failed on import: expected ${expectedHex}, got ${hex}`, {
        reason: 'blob_hash_mismatch',
        expected: expectedHex,
        actual: hex,
      });
    }
    return this.putBlob(buf, opts);
  }

  /**
   * Stream-verify a staged `.part` file on disk in fixed chunks (never loading the entire blob into RAM),
   * check against expectedSha256/expectedHash, and atomically rename into CAS.
   */
  importBlobFile(
    stagedFilePath: string,
    opts?: { expectedHash?: string; expectedSha256?: string; mimeType?: string; namespace?: string; role?: string },
  ): { versionId: string; sha256Hex: string; sizeBytes: number; blobPath: string; path: string; cid: string } {
    if (!fs.existsSync(stagedFilePath)) {
      throw pigError('PIG_NOT_FOUND', `Staged blob file not found: ${stagedFilePath}`);
    }
    const stat = fs.statSync(stagedFilePath);
    const hasher = createHash('sha256');
    const fd = fs.openSync(stagedFilePath, 'r');
    try {
      const chunkBuf = Buffer.allocUnsafe(65_536);
      let pos = 0;
      while (pos < stat.size) {
        const bytesRead = fs.readSync(fd, chunkBuf, 0, Math.min(chunkBuf.length, stat.size - pos), pos);
        if (bytesRead <= 0) break;
        hasher.update(bytesRead === chunkBuf.length ? chunkBuf : chunkBuf.subarray(0, bytesRead));
        pos += bytesRead;
      }
    } finally {
      fs.closeSync(fd);
    }
    const hex = hasher.digest('hex');
    const expectedRaw = opts?.expectedSha256 ?? opts?.expectedHash;
    const expectedHex = expectedRaw ? String(expectedRaw).replace(/^sha256:/i, '').toLowerCase() : null;
    if (expectedHex && hex !== expectedHex) {
      try { fs.rmSync(stagedFilePath, { force: true }); } catch { /* ignore */ }
      throw pigError('PIG_CONFLICT', `Blob SHA-256 verification failed on streaming import: expected ${expectedHex}, got ${hex}`, {
        reason: 'blob_hash_mismatch',
        expected: expectedHex,
        actual: hex,
      });
    }

    const versionId = `sha256:${hex}`;
    const blobDir = path.join(this.blobsDir, hex.slice(0, 2));
    const blobPath = path.join(blobDir, hex);
    fs.mkdirSync(blobDir, { recursive: true });

    if (!fs.existsSync(blobPath)) {
      try {
        fs.renameSync(stagedFilePath, blobPath);
      } catch (err) {
        if (!fs.existsSync(blobPath)) {
          fs.copyFileSync(stagedFilePath, blobPath);
        }
        try { fs.rmSync(stagedFilePath, { force: true }); } catch { /* ignore */ }
        if (!fs.existsSync(blobPath)) throw err;
      }
    } else {
      try { fs.rmSync(stagedFilePath, { force: true }); } catch { /* ignore */ }
    }

    const mime = opts?.mimeType ?? 'application/octet-stream';
    this.db.raw
      .prepare(
        'INSERT OR REPLACE INTO object_blobs(version_id, namespace, sha256_hex, size_bytes, mime, local_path) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(versionId, opts?.namespace ?? '', hex, stat.size, mime, blobPath);

    if (opts?.namespace) {
      const existingPl = this.db.raw
        .prepare('SELECT role FROM placement WHERE namespace = ? AND version_id = ? AND node_id = ?')
        .get(opts.namespace, versionId, this.nodeId) as { role: string } | undefined;
      this.upsertLocalPlacement(opts.namespace, versionId, opts?.role ?? existingPl?.role ?? 'primary', 'complete');
    }
    this.db.raw
      .prepare("UPDATE placement SET state = 'complete', updated_at = ? WHERE version_id = ? AND node_id = ? AND state = 'corrupt'")
      .run(new Date().toISOString(), versionId, this.nodeId);
    return { versionId, sha256Hex: hex, sizeBytes: stat.size, blobPath, path: blobPath, cid: versionId };
  }

  /** Public helper: resolve any pinned ObjectRef (including @v<hash16>) to a full sha256:<64hex> versionId. */
  resolvePinnedVersionId(ref: string, opts?: { namespace?: string }): string {
    const meta = this.resolveMetaArg(ref, opts?.namespace);
    if (!meta) throw pigError('PIG_NOT_FOUND', `Object not found for ref: ${ref}`);
    const parsed = parseObjectRef(ref);
    if (!parsed.pinned) return meta.headVersionId;
    return this.resolvePinnedVersion(meta, parsed).versionId;
  }

  // ---------------------------------------------------------------------------
  // Storage policy inheritance & authority helpers
  // ---------------------------------------------------------------------------

  getNamespaceStoragePolicy(ns: string): StoragePolicySpec {
    const row = this.getNsRow(ns);
    if (row && typeof row.default_policy_json === 'string' && row.default_policy_json) {
      try {
        const parsed = JSON.parse(row.default_policy_json) as { storagePolicy?: StoragePolicySpec };
        if (parsed.storagePolicy && typeof parsed.storagePolicy === 'object') return { ...parsed.storagePolicy };
      } catch {
        // fallback
      }
    }
    return { defaultRole: 'primary' };
  }

  setNamespaceStoragePolicy(ns: string, policy: StoragePolicySpec): StoragePolicySpec {
    this.ensureNamespace(ns);
    const cur = this.getNamespaceStoragePolicy(ns);
    const next: StoragePolicySpec = { ...cur, ...policy };
    const row = this.getNsRow(ns)!;
    let parsed: Record<string, unknown> = {};
    try {
      parsed = JSON.parse(String(row.default_policy_json ?? '{}')) as Record<string, unknown>;
    } catch {
      parsed = {};
    }
    const defaultJson = JSON.stringify({ ...parsed, storagePolicy: next, acl: this.getNsAcl(ns) });
    const storageHash = `sha256:${pureSha256(canonicalJsonStringify(next))}`;
    this.db.raw.prepare('UPDATE namespaces SET default_policy_json = ?, storage_policy_hash = ? WHERE ns = ?').run(defaultJson, storageHash, ns);
    this.commitManifestIfAuthority(ns);
    return next;
  }

  setDirectoryPolicy(ns: string, dirPrefix: string, policy: StoragePolicySpec): StoragePolicySpec {
    const cur = this.getNamespaceStoragePolicy(ns);
    const directoryPolicies: Record<string, StoragePolicySpec> = {
      ...((cur.directoryPolicies as Record<string, StoragePolicySpec> | undefined) ?? {}),
      [dirPrefix]: policy,
    };
    return this.setNamespaceStoragePolicy(ns, { directoryPolicies });
  }

  /** Policy inheritance: Namespace default < logicalPath directory prefix (longest match) < Object storagePolicyOverride. */
  resolveStoragePolicy(namespace: string, logicalPath?: string, storagePolicyOverride?: StoragePolicySpec): StoragePolicySpec {
    const nsPolicy = this.getNamespaceStoragePolicy(namespace);
    const dirMap =
      (nsPolicy.directoryPolicies as Record<string, StoragePolicySpec> | undefined) ??
      (nsPolicy.directories as Record<string, StoragePolicySpec> | undefined) ??
      {};
    const base: StoragePolicySpec = { ...nsPolicy };
    delete base.directoryPolicies;
    delete base.directories;
    let merged: StoragePolicySpec = { ...base };
    if (logicalPath && dirMap && typeof dirMap === 'object') {
      const normPath = logicalPath.startsWith('/') ? logicalPath : `/${logicalPath}`;
      const prefixes = Object.keys(dirMap)
        .filter((p) => {
          const np = p.startsWith('/') ? p : `/${p}`;
          return normPath === np || normPath.startsWith(np.endsWith('/') ? np : `${np}/`);
        })
        .sort((a, b) => a.length - b.length);
      for (const p of prefixes) merged = { ...merged, ...dirMap[p] };
    }
    if (storagePolicyOverride) merged = { ...merged, ...storagePolicyOverride };
    return merged;
  }

  private resolvePlacementRole(defaultRole: unknown, fallback: 'primary' | 'replica' | 'cache' = 'primary'): 'primary' | 'replica' | 'cache' {
    const r = String(defaultRole ?? '').toLowerCase();
    if (r === 'cache' || r === 'on_demand' || r === 'cache_only') return 'cache';
    if (r === 'replica' || r === 'archive') return 'replica';
    if (r === 'primary') return 'primary';
    return fallback;
  }

  getAuthoritativeNodeId(namespace: string): string {
    return String(this.getNsRow(namespace)?.authoritative_node_id ?? this.nodeId);
  }

  private isLocalNamespaceAuthority(ns: string): boolean {
    return this.getAuthoritativeNodeId(ns) === this.nodeId;
  }

  private commitManifestIfAuthority(ns: string): ManifestRoot | null {
    if (this.isLocalNamespaceAuthority(ns)) return this.commitManifestTx(ns);
    return null;
  }

  private getNonAuthorityWriteDisposition(ns: string): 'authority' | 'reject' | 'branch_queue' | 'unreplicated_branch' {
    if (this.isLocalNamespaceAuthority(ns)) return 'authority';
    const mode = this.opts.nonAuthorityWriteMode;
    if (this.opts.enforceNamespaceAuthority === true) {
      if (mode === 'unreplicated_branch') return 'unreplicated_branch';
      if (mode === 'pending_branch' || mode === ('branch_queue' as string)) return 'branch_queue';
      return 'reject';
    }
    if (mode === 'reject') return 'reject';
    if (mode === 'unreplicated_branch') return 'unreplicated_branch';
    return 'branch_queue';
  }

  private enqueuePendingProposal(ns: string, record: Record<string, unknown>): number {
    const nsRow = this.getNsRow(ns);
    const payload = {
      ...record,
      namespace: ns,
      status: 'pending',
      baseEpoch: record.baseEpoch ?? Number(nsRow?.epoch ?? 1),
      baseManifestCommitSeq: record.baseManifestCommitSeq ?? Number(nsRow?.manifest_commit_seq ?? 0),
      createdByNodeId: this.nodeId,
    };
    const info = this.db.raw
      .prepare('INSERT INTO pending_changes(namespace, proposal_json, created_at) VALUES (?, ?, ?)')
      .run(ns, JSON.stringify(payload), new Date().toISOString());
    const id = Number(info.lastInsertRowid);
    this.emitEvent('PendingChangeQueued', { namespace: ns, id, objectId: record.objectId ?? null, authoritativeNodeId: this.getAuthoritativeNodeId(ns) });
    return id;
  }

  queuePendingProposal(namespace: string, record: Record<string, unknown>): number {
    this.ensureNamespace(namespace);
    return this.enqueuePendingProposal(namespace, record);
  }

  listPendingChanges(namespace?: string): Array<{ id: number; namespace: string; status: string; proposal: Record<string, unknown>; createdAt: string }> {
    const rows = (namespace
      ? this.db.raw.prepare('SELECT * FROM pending_changes WHERE namespace = ? ORDER BY id ASC').all(namespace)
      : this.db.raw.prepare('SELECT * FROM pending_changes ORDER BY id ASC').all()) as Array<{
      id: number;
      namespace: string;
      proposal_json: string;
      created_at: string;
    }>;
    return rows.map((r) => {
      let proposal: Record<string, unknown> = {};
      try {
        proposal = JSON.parse(r.proposal_json) as Record<string, unknown>;
      } catch {
        proposal = {};
      }
      return { id: Number(r.id), namespace: r.namespace, status: String(proposal.status ?? 'pending'), proposal, createdAt: r.created_at };
    });
  }

  private setPendingChangeStatus(id: number, status: string, extra?: Record<string, unknown>): void {
    const row = this.db.raw.prepare('SELECT proposal_json FROM pending_changes WHERE id = ?').get(id) as { proposal_json?: string } | undefined;
    if (!row?.proposal_json) return;
    try {
      const j = JSON.parse(row.proposal_json) as Record<string, unknown>;
      j.status = status;
      if (extra) Object.assign(j, extra);
      this.db.raw.prepare('UPDATE pending_changes SET proposal_json = ? WHERE id = ?').run(JSON.stringify(j), id);
    } catch {
      // ignore malformed row
    }
  }

  /** Replay locally queued pending proposals once local node is authority (or submit to authority via submitProposal). */
  replayPendingChanges(opts?: { namespace?: string }): { replayed: number; mergedIds: number[]; failedIds: number[] } {
    const pending = this.listPendingChanges(opts?.namespace).filter((p) => p.status === 'pending');
    const mergedIds: number[] = [];
    const failedIds: number[] = [];
    for (const p of pending) {
      try {
        const ns = p.namespace;
        if (this.isLocalNamespaceAuthority(ns)) {
          const changes = Array.isArray(p.proposal.changes) ? (p.proposal.changes as ManifestChange[]) : [];
          const baseSeq = Number(p.proposal.baseManifestCommitSeq ?? 0);
          const baseEpoch = Number(p.proposal.baseEpoch ?? this.getNsRow(ns)?.epoch ?? 1);
          if (changes.length > 0) {
            this.submitProposal({ namespace: ns, baseManifestCommitSeq: baseSeq, baseEpoch, changes });
          }
          this.setPendingChangeStatus(p.id, 'merged', { mergedByNodeId: this.nodeId });
          mergedIds.push(p.id);
        }
      } catch {
        failedIds.push(p.id);
      }
    }
    return { replayed: mergedIds.length, mergedIds, failedIds };
  }

  // ---------------------------------------------------------------------------
  // Object & version API
  // ---------------------------------------------------------------------------

  resolvePath(namespace: string, logicalPath: string): string | null {
    const candidates = [logicalPath, logicalPath.startsWith('/') ? logicalPath.slice(1) : `/${logicalPath}`];
    for (const p of candidates) {
      const row = this.db.raw.prepare('SELECT object_id, meta_json FROM object_meta WHERE namespace = ? AND logical_path = ?').get(namespace, p) as
        | { object_id: string; meta_json: string }
        | undefined;
      if (row) {
        const m = JSON.parse(row.meta_json) as PigObjectMeta;
        if (m.lifecycle !== 'deleted_tombstone') return row.object_id;
      }
    }
    return null;
  }

  private uniqueLogicalPath(ns: string, desired: string): { logicalPath: string; renamedFrom?: string } {
    const exists = (lp: string) =>
      this.db.raw.prepare('SELECT 1 AS x FROM object_meta WHERE namespace = ? AND logical_path = ?').get(ns, lp) !== undefined;
    if (!exists(desired)) return { logicalPath: desired };
    for (let n = 2; n < 100000; n++) {
      const candidate = addPathSuffix(desired, n);
      if (!exists(candidate)) return { logicalPath: candidate, renamedFrom: desired };
    }
    return { logicalPath: `${desired} (${ulid()})`, renamedFrom: desired };
  }

  private validateAttrs(attrs?: Record<string, unknown>): void {
    if (!attrs) return;
    for (const k of Object.keys(attrs)) {
      if (SECRET_KEY_RE.test(k)) {
        throw pigError('PIG_INVALID_ARGUMENT', `Secret-like key "${k}" is forbidden in PigObjectMeta.attrs`);
      }
    }
  }

  createObject(
    input: {
      namespace: string;
      logicalPath: string;
      kind: ObjectKind;
      carrier?: 'blob' | 'record_set';
      data?: Buffer | Uint8Array | string;
      payload?: { recordTable: string; recordKey: string; rev: number } & Record<string, unknown>;
      mimeType?: string;
      tags?: string[];
      acl?: ObjectAclSpec | string[] | string | null;
      aclOverride?: ObjectAclSpec | string[] | string | null;
      storagePolicyOverride?: StoragePolicySpec;
      attrs?: Record<string, string | number | boolean>;
      namespaceAcl?: NamespaceAclConfig | string[] | 'public_read';
      authoritativeNodeId?: string;
      pin?: boolean;
      pinForOffline?: boolean;
      holderTaskId?: string;
      pinTtlMs?: number;
    },
    actor?: unknown,
  ): PigObjectMeta {
    if (!input || !input.namespace || !input.kind) {
      throw pigError('PIG_INVALID_ARGUMENT', 'createObject requires namespace and kind');
    }
    if (!OBJECT_KINDS.includes(input.kind)) {
      throw pigError('PIG_INVALID_ARGUMENT', `Invalid ObjectKind: ${input.kind}`);
    }
    this.validateAttrs(input.attrs);
    if (this.opts.requireCallerForWrites === true && actor === undefined) {
      throw pigError('PIG_FORBIDDEN', 'Explicit actor/caller is required for createObject on this node', { reason: 'caller_required' });
    }
    const carrier = input.carrier ?? 'blob';
    const logicalPath = input.logicalPath || `/${input.kind}/${ulid()}`;
    const mimeType = inferMime(logicalPath, input.kind, input.data, input.mimeType);
    const principalId = actor !== undefined ? principalFromActor(actor, this.defaultPrincipal) : this.defaultPrincipal;

    const result = this.runTx(() => {
      this.ensureNamespace(input.namespace, {
        ownerPrincipalId: principalId,
        ...(input.authoritativeNodeId ? { authoritativeNodeId: input.authoritativeNodeId } : {}),
      });
      if (input.namespaceAcl) this.setNamespaceAcl(input.namespace, input.namespaceAcl);

      if (!this.checkAccess(principalId, input.namespace, undefined, 'write')) {
        throw pigError('PIG_FORBIDDEN', `Principal ${principalId} lacks write permission in namespace ${input.namespace}`, {
          namespace: input.namespace,
          principal: principalId,
          action: 'write',
        });
      }

      const disposition = this.getNonAuthorityWriteDisposition(input.namespace);
      const authorityId = this.getAuthoritativeNodeId(input.namespace);
      if (disposition === 'reject') {
        throw pigError(
          'PIG_PRECONDITION_FAILED',
          `Namespace ${input.namespace} authoritative node is ${authorityId}, not local node ${this.nodeId}; non-authority createObject rejected`,
          {
            reason: 'not_namespace_authority',
            authoritativeNodeId: authorityId,
            namespace: input.namespace,
            localNodeId: this.nodeId,
            unreplicatedBranch: true,
          },
        );
      }
      if (disposition === 'unreplicated_branch') {
        input = { ...input, attrs: { ...(input.attrs ?? {}), replicationState: 'unreplicated_branch' } };
        this.emitEvent('UnreplicatedBranchWrite', { namespace: input.namespace, authoritativeNodeId: authorityId });
      }

      const up = this.uniqueLogicalPath(input.namespace, logicalPath);
      if (up.renamedFrom) {
        this.emitEvent('NamespacePathConflictRenamed', {
          namespace: input.namespace,
          requestedPath: up.renamedFrom,
          assignedPath: up.logicalPath,
        });
      }

      const objectId = ulid();
      const nowIso = new Date().toISOString();
      const hlc = this.nowHlc();
      let versionId = '';
      let payloadRef: ObjectVersion['payloadRef'];
      let sizeBytes = 0;

      if (carrier === 'record_set') {
        const p = input.payload ?? { recordTable: input.kind, recordKey: objectId, rev: 1 };
        const snapshotHash = `sha256:${pureSha256(canonicalJsonStringify(p))}`;
        const payloadRefObj: RecordPayloadRef = {
          recordTable: p.recordTable,
          recordKey: p.recordKey,
          rev: p.rev,
          snapshotHash,
        };
        versionId = `sha256:${pureSha256(canonicalJsonStringify({ objectId, parents: [], snapshotHash, rev: p.rev }))}`;
        payloadRef = payloadRefObj;
        sizeBytes = Buffer.byteLength(canonicalJsonStringify(p), 'utf8');
      } else if (input.data !== undefined) {
        const b = this.putBlob(input.data, { mimeType, namespace: input.namespace });
        versionId = b.versionId;
        payloadRef = b.versionId;
        sizeBytes = b.sizeBytes;
      } else {
        // Metadata-only object (e.g. external_link): versionId derived from canonical descriptor, no fake blob bytes.
        versionId = `sha256:${pureSha256(canonicalJsonStringify({ objectId, logicalPath: up.logicalPath, kind: input.kind, hlc }))}`;
        payloadRef = { recordTable: '', recordKey: '', rev: 0, snapshotHash: versionId };
        sizeBytes = 0;
      }

      const meta: PigObjectMeta = {
        objectId,
        namespace: input.namespace,
        logicalPath: up.logicalPath,
        kind: input.kind,
        carrier,
        headVersionId: versionId,
        mimeType,
        sizeBytes,
        conflictStatus: 'clean',
        tags: [...new Set(input.tags ?? [])],
        lifecycle: 'active',
        ...(input.storagePolicyOverride ? { storagePolicyOverride: input.storagePolicyOverride } : {}),
        ...(input.attrs ? { attrs: { ...input.attrs } } : {}),
        updatedAtHlc: hlc,
      };

      const aclInput = input.acl !== undefined ? input.acl : (input.aclOverride ?? null);
      let aclSpec: ObjectAclSpec | null = null;
      if (aclInput !== null && aclInput !== undefined) {
        if (typeof aclInput === 'string') {
          if (aclInput === 'public_read' || aclInput === 'public') aclSpec = { isPublic: true, publicRead: true };
          else {
            const g = this.db.raw.prepare('SELECT allow_principals_json, is_public FROM object_grants WHERE object_key = ?').get(aclInput) as
              | { allow_principals_json: string; is_public: number }
              | undefined;
            if (!g) throw pigError('PIG_NOT_FOUND', `ACL grant ref not found: ${aclInput}`);
            aclSpec = { allowedPrincipals: JSON.parse(g.allow_principals_json) as string[], isPublic: Number(g.is_public) === 1 };
          }
        } else if (Array.isArray(aclInput)) aclSpec = { allowedPrincipals: aclInput.map(String) };
        else aclSpec = { ...(aclInput as ObjectAclSpec) };

        this.validateObjectAclTightening(input.namespace, aclSpec);
        const gKey = `${input.namespace}/${objectId}`;
        this.db.raw
          .prepare('INSERT OR REPLACE INTO object_grants(object_key, allow_principals_json, is_public) VALUES (?, ?, ?)')
          .run(gKey, JSON.stringify(aclSpec.allowedPrincipals ?? []), aclSpec.isPublic || aclSpec.publicRead ? 1 : 0);
        meta.aclOverrideRef = gKey;
      }

      const version: ObjectVersion = {
        versionId,
        objectId,
        parents: [],
        payloadRef,
        createdBy: { nodeId: this.nodeId, principalId },
        createdAt: nowIso,
        hlc,
        sizeBytes,
        mimeType,
        tags: meta.tags,
        removedTags: [],
        deleted: false,
      };

      const effectivePolicy = this.resolveStoragePolicy(input.namespace, up.logicalPath, input.storagePolicyOverride);
      this.saveMetaTx(meta);
      this.saveVersionTx(version, input.namespace);
      this.saveObjectAclAux(input.namespace, objectId, aclSpec, { removedTags: [], deletedAtMs: null, mergeConflicts: [] });
      if (carrier === 'blob' && input.data !== undefined) {
        this.upsertLocalPlacement(input.namespace, versionId, this.resolvePlacementRole(effectivePolicy.defaultRole, 'primary'), 'complete');
      }
      if (typeof input.data === 'string' || (carrier === 'blob' && isTextMime(mimeType) && input.data)) {
        const text = typeof input.data === 'string' ? input.data : Buffer.from(input.data as Uint8Array).toString('utf8');
        this.refreshBacklinksFromText(input.namespace, objectId, versionId, text);
      }
      if (input.pin === true || input.pinForOffline === true || effectivePolicy.pinForOfflineTasks === true) {
        this.pin(versionId, {
          holderTaskId: input.holderTaskId ?? 'policy:offline',
          namespace: input.namespace,
          ...(input.pinTtlMs !== undefined ? { ttlMs: input.pinTtlMs } : {}),
        });
      }

      if (disposition === 'authority') {
        this.commitManifestTx(input.namespace);
      } else {
        this.enqueuePendingProposal(input.namespace, {
          origin: 'local_non_authority_create',
          op: 'create',
          objectId,
          localHeadVersionId: versionId,
          authoritativeNodeId: authorityId,
          changes: [{ type: 'upsert', objectId, headVersionId: versionId, meta, version }],
        });
      }
      return meta;
    });

    // Best-effort incremental index maintenance.
    try {
      this.searchIndex.indexObject(result.objectId, result.namespace);
    } catch {
      // index is derived — never fail authoritative write
    }
    return result;
  }

  newVersion(
    objectId: string,
    input: {
      data?: Buffer | Uint8Array | string;
      payload?: { recordTable: string; recordKey: string; rev: number } & Record<string, unknown>;
      message?: string;
      namespace?: string;
      parentVersionIds?: string[];
      tags?: string[];
      removedTags?: string[];
      mimeType?: string;
      lifecycle?: Lifecycle;
      deleted?: boolean;
      tombstone?: boolean;
      acl?: ObjectAclSpec | string[] | null;
      attrs?: Record<string, string | number | boolean>;
      storagePolicyOverride?: StoragePolicySpec;
      createdAt?: string;
      resolveConflict?: boolean;
      preserveConflict?: boolean;
      pin?: boolean;
      holderTaskId?: string;
      pinTtlMs?: number;
    } | string = {},
    actor?: unknown,
  ): ObjectVersion {
    if (typeof input === 'string') input = { data: input };
    const meta = this.resolveMetaArg(objectId, input.namespace);
    if (!meta) throw pigError('PIG_NOT_FOUND', `Object not found: ${objectId}`);
    if (input.attrs) {
      this.validateAttrs(input.attrs);
    }
    if (this.opts.requireCallerForWrites === true && actor === undefined) {
      throw pigError('PIG_FORBIDDEN', 'Explicit actor/caller is required for newVersion on this node', { reason: 'caller_required' });
    }
    const principalId = actor !== undefined ? principalFromActor(actor, this.defaultPrincipal) : this.defaultPrincipal;
    const isTombstone = input.deleted === true || input.tombstone === true || input.lifecycle === 'deleted_tombstone';

    const v = this.runTx(() => {
      if (!this.checkAccess(principalId, meta.namespace, meta.objectId, 'write')) {
        throw pigError('PIG_FORBIDDEN', `Principal ${principalId} lacks write permission for object ${meta.namespace}/${meta.objectId}`, {
          namespace: meta.namespace,
          objectId: meta.objectId,
          principal: principalId,
          action: 'write',
        });
      }
      const disposition = this.getNonAuthorityWriteDisposition(meta.namespace);
      const authorityId = this.getAuthoritativeNodeId(meta.namespace);
      if (disposition === 'reject') {
        throw pigError(
          'PIG_PRECONDITION_FAILED',
          `Namespace ${meta.namespace} authoritative node is ${authorityId}, not local node ${this.nodeId}; non-authority newVersion rejected`,
          {
            reason: 'not_namespace_authority',
            authoritativeNodeId: authorityId,
            namespace: meta.namespace,
            localNodeId: this.nodeId,
            unreplicatedBranch: true,
          },
        );
      }
      const freshMeta = this.getMeta(meta.namespace, meta.objectId)!;
      const nowIso = input.createdAt ?? new Date().toISOString();
      const hlc = this.nowHlc();
      const parents = input.parentVersionIds && input.parentVersionIds.length > 0 ? [...input.parentVersionIds] : [freshMeta.headVersionId].filter(Boolean);
      let versionId = '';
      let payloadRef: ObjectVersion['payloadRef'];
      let sizeBytes = freshMeta.sizeBytes;
      let mimeType = input.mimeType ?? freshMeta.mimeType;
      const prevVersion = this.getVersion(freshMeta.namespace, freshMeta.objectId, freshMeta.headVersionId);

      if (isTombstone) {
        const payload = prevVersion?.payloadRef ?? (freshMeta.headVersionId || '');
        payloadRef = payload;
        versionId = `sha256:${pureSha256(canonicalJsonStringify({ tombstone: true, objectId: freshMeta.objectId, parents, hlc }))}`;
        sizeBytes = 0;
      } else if (freshMeta.carrier === 'record_set') {
        const prevPr = prevVersion && typeof prevVersion.payloadRef === 'object' ? prevVersion.payloadRef : null;
        const p = input.payload ?? {
          recordTable: prevPr?.recordTable ?? freshMeta.kind,
          recordKey: prevPr?.recordKey ?? freshMeta.objectId,
          rev: (prevPr?.rev ?? 0) + 1,
        };
        const snapshotHash = `sha256:${pureSha256(canonicalJsonStringify(p))}`;
        payloadRef = {
          recordTable: p.recordTable,
          recordKey: p.recordKey,
          rev: p.rev,
          snapshotHash,
        };
        versionId = `sha256:${pureSha256(canonicalJsonStringify({ objectId: freshMeta.objectId, parents, snapshotHash, hlc }))}`;
        sizeBytes = Buffer.byteLength(canonicalJsonStringify(p), 'utf8');
      } else if (input.data !== undefined) {
        const b = this.putBlob(input.data, { mimeType, namespace: freshMeta.namespace });
        versionId = b.versionId;
        payloadRef = b.versionId;
        sizeBytes = b.sizeBytes;
      } else {
        payloadRef = prevVersion?.payloadRef ?? freshMeta.headVersionId;
        versionId = `sha256:${pureSha256(canonicalJsonStringify({ objectId: freshMeta.objectId, parents, prev: freshMeta.headVersionId, hlc }))}`;
      }

      let tags = input.tags !== undefined ? [...new Set(input.tags)] : [...(freshMeta.tags ?? [])];
      const removedSet = new Set<string>(input.removedTags ?? []);
      if (removedSet.size > 0) tags = tags.filter((t) => !removedSet.has(t));

      const resolveConflict =
        (!isTombstone && input.resolveConflict === true) ||
        (!isTombstone && freshMeta.conflictStatus === 'conflicted' && (input.data !== undefined || input.payload !== undefined) && input.preserveConflict !== true);
      const lifecycle: Lifecycle = isTombstone ? 'deleted_tombstone' : (input.lifecycle ?? 'active');
      const nextMeta: PigObjectMeta = {
        ...freshMeta,
        headVersionId: versionId,
        mimeType,
        sizeBytes,
        tags,
        lifecycle,
        conflictStatus: isTombstone || resolveConflict ? 'clean' : freshMeta.conflictStatus,
        updatedAtHlc: hlc,
        ...(input.attrs ? { attrs: { ...(freshMeta.attrs ?? {}), ...input.attrs } } : {}),
        ...(input.storagePolicyOverride ? { storagePolicyOverride: input.storagePolicyOverride } : {}),
      };
      if (isTombstone || resolveConflict) nextMeta.conflictAlternatives = undefined;

      let aclSpec: ObjectAclSpec | null | undefined = undefined;
      if (input.acl !== undefined) {
        if (input.acl === null) {
          aclSpec = null;
          nextMeta.aclOverrideRef = undefined;
        } else {
          const spec: ObjectAclSpec = Array.isArray(input.acl)
            ? { allowedPrincipals: input.acl.map(String) }
            : { ...(input.acl as ObjectAclSpec) };
          this.validateObjectAclTightening(nextMeta.namespace, spec);
          aclSpec = spec;
          const gKey = `${nextMeta.namespace}/${nextMeta.objectId}`;
          this.db.raw
            .prepare('INSERT OR REPLACE INTO object_grants(object_key, allow_principals_json, is_public) VALUES (?, ?, ?)')
            .run(gKey, JSON.stringify(spec.allowedPrincipals ?? []), spec.isPublic || spec.publicRead ? 1 : 0);
          nextMeta.aclOverrideRef = gKey;
        }
      }

      const version: ObjectVersion = {
        versionId,
        objectId: freshMeta.objectId,
        parents,
        payloadRef,
        createdBy: { nodeId: this.nodeId, principalId },
        createdAt: nowIso,
        hlc,
        ...(input.message ? { message: input.message } : {}),
        sizeBytes,
        mimeType,
        tags,
        removedTags: input.removedTags ? [...input.removedTags] : [],
        deleted: isTombstone,
      };

      this.saveMetaTx(nextMeta);
      this.saveVersionTx(version, freshMeta.namespace);
      this.saveObjectAclAux(nextMeta.namespace, nextMeta.objectId, aclSpec, {
        ...(input.removedTags ? { removedTags: [...new Set([...this.getRemovedTags(nextMeta.namespace, nextMeta.objectId), ...input.removedTags])] } : {}),
        ...(isTombstone ? { deletedAtMs: Date.parse(nowIso) } : { deletedAtMs: null }),
        ...((isTombstone || resolveConflict) ? { mergeConflicts: [] } : {}),
      });
      const effectivePolicy = this.resolveStoragePolicy(nextMeta.namespace, nextMeta.logicalPath, nextMeta.storagePolicyOverride);
      if (!isTombstone && freshMeta.carrier === 'blob' && input.data !== undefined) {
        this.upsertLocalPlacement(nextMeta.namespace, versionId, this.resolvePlacementRole(effectivePolicy.defaultRole, 'primary'), 'complete');
      }
      if (input.pin === true || effectivePolicy.pinForOfflineTasks === true) {
        this.pin(versionId, {
          holderTaskId: input.holderTaskId ?? 'policy:offline',
          namespace: nextMeta.namespace,
          ...(input.pinTtlMs !== undefined ? { ttlMs: input.pinTtlMs } : {}),
        });
      }
      this.db.raw.prepare('DELETE FROM backlinks WHERE from_namespace = ? AND from_object_id = ?').run(nextMeta.namespace, nextMeta.objectId);
      if (!isTombstone && input.data) {
        const text = typeof input.data === 'string' ? input.data : Buffer.from(input.data).toString('utf8');
        this.refreshBacklinksFromText(nextMeta.namespace, nextMeta.objectId, versionId, text);
      }
      if (disposition === 'authority') {
        this.commitManifestTx(nextMeta.namespace);
      } else {
        this.enqueuePendingProposal(nextMeta.namespace, {
          origin: isTombstone ? 'local_non_authority_tombstone' : 'local_non_authority_new_version',
          op: isTombstone ? 'tombstone' : 'newVersion',
          objectId: nextMeta.objectId,
          localHeadVersionId: versionId,
          baseHeadVersionId: freshMeta.headVersionId,
          authoritativeNodeId: authorityId,
          changes: [{ type: 'upsert', objectId: nextMeta.objectId, headVersionId: versionId, meta: nextMeta, version }],
        });
      }
      Object.defineProperty(version, 'meta', { value: nextMeta, enumerable: false });
      return version;
    });

    try {
      this.searchIndex.indexObject(v.objectId, meta.namespace);
    } catch {
      // ignore derived index errors
    }
    return v;
  }

  private getRemovedTags(ns: string, objectId: string): string[] {
    const row = this.db.raw.prepare('SELECT removed_tags_json FROM object_aux WHERE namespace = ? AND object_id = ?').get(ns, objectId) as
      | { removed_tags_json?: string }
      | undefined;
    try {
      return row?.removed_tags_json ? (JSON.parse(row.removed_tags_json) as string[]) : [];
    } catch {
      return [];
    }
  }

  deleteObject(objectIdOrRef: string, opts?: { namespace?: string; message?: string; actor?: unknown }): PigObjectMeta {
    const meta = this.resolveMetaArg(objectIdOrRef, opts?.namespace);
    if (!meta) throw pigError('PIG_NOT_FOUND', `Object not found: ${objectIdOrRef}`);
    this.newVersion(
      meta.objectId,
      { namespace: meta.namespace, deleted: true, message: opts?.message ?? 'tombstone delete' },
      opts?.actor,
    );
    return this.getMeta(meta.namespace, meta.objectId)!;
  }

  private resolvePinnedVersion(meta: PigObjectMeta, parsed: ParsedObjectRef): ObjectVersion {
    const versions = this.listVersions(meta.namespace, meta.objectId);
    if (versions.length === 0) throw pigError('PIG_NOT_FOUND', `Object ${meta.objectId} has no versions`);
    if (parsed.rev !== undefined) {
      const byRev = versions.find((v) => typeof v.payloadRef === 'object' && v.payloadRef.rev === parsed.rev);
      if (byRev) return byRev;
      // Also support 1-based index into history (and fallback 0-based).
      const byIdx = versions[parsed.rev - 1] ?? versions[parsed.rev];
      if (byIdx) return byIdx;
    }
    if (parsed.versionId) {
      const exact = versions.find(
        (v) =>
          v.versionId === parsed.versionId ||
          v.versionId === `sha256:${parsed.versionId}` ||
          (typeof v.payloadRef === 'string' && v.payloadRef === parsed.versionId),
      );
      if (exact) return exact;
      const prefix = parsed.versionId.replace(/^sha256:/, '').replace(/^v/, '');
      if (prefix) {
        const byPrefix = versions.find((v) => v.versionId.replace(/^sha256:/, '').startsWith(prefix));
        if (byPrefix) return byPrefix;
      }
    }
    if (parsed.versionTag) {
      const tag = parsed.versionTag.replace(/^v/, '');
      const byTag = versions.find((v) => v.versionId.replace(/^sha256:/, '').startsWith(tag));
      if (byTag) return byTag;
    }
    throw pigError('PIG_NOT_FOUND', `Pinned version not found for object ${meta.objectId}`, {
      objectId: meta.objectId,
      versionId: parsed.versionId,
      versionTag: parsed.versionTag,
      rev: parsed.rev,
    });
  }

  resolveRef(ref: string, opts?: { namespace?: string }): {
    namespace: string;
    objectId: string;
    pinned: boolean;
    versionId: string;
    resolvedVersion: string;
    meta: PigObjectMeta;
  } {
    const meta = this.resolveMetaArg(ref, opts?.namespace);
    if (!meta) throw pigError('PIG_NOT_FOUND', `Object not found for ref: ${ref}`);
    const parsed = ref.startsWith('pig://')
      ? parseObjectRef(ref)
      : ({ namespace: meta.namespace, objectId: meta.objectId, pinned: false } as ParsedObjectRef);
    const version = parsed.pinned ? this.resolvePinnedVersion(meta, parsed) : this.getVersion(meta.namespace, meta.objectId, meta.headVersionId)!;
    return {
      namespace: meta.namespace,
      objectId: meta.objectId,
      pinned: parsed.pinned,
      versionId: version.versionId,
      resolvedVersion: version.versionId,
      meta,
    };
  }

  readObject(
    ref: string | { namespace: string; objectId: string; versionId?: string },
    opts?: {
      caller?: unknown;
      verifyAcl?: boolean;
      namespace?: string;
      allowOffline?: boolean;
      metaOnly?: boolean;
      requireCaller?: boolean;
      recordResolver?: (p: RecordPayloadRef) => unknown;
      fetchReplicaBlob?: DataCoreOptions['fetchReplicaBlob'];
    },
  ): ReadObjectResult {
    if ((opts?.requireCaller === true || this.opts.requireCallerForReads === true) && opts?.caller === undefined) {
      throw pigError('PIG_FORBIDDEN', 'Explicit caller principal is required for object read on this node', {
        reason: 'caller_required',
      });
    }
    const refStr = typeof ref === 'string' ? ref : undefined;
    const meta = this.resolveMetaArg(ref, opts?.namespace);
    if (!meta) {
      throw pigError('PIG_NOT_FOUND', `Object not found: ${typeof ref === 'string' ? ref : JSON.stringify(ref)}`);
    }
    if (meta.lifecycle === 'deleted_tombstone') {
      throw pigError('PIG_NOT_FOUND', `Object ${meta.objectId} is a deleted tombstone (tombstone lifecycle)`, {
        reason: 'deleted_tombstone',
        lifecycle: 'deleted_tombstone',
        tombstone: true,
        objectId: meta.objectId,
      });
    }

    // ACL independent re-check: internal Namespace/Object ACL is always enforced (defaultPrincipal when caller omitted),
    // and external policy.checkAccess (when present) acts as an additional AND veto gate. verifyAcl:false is explicit internal opt-out.
    if (opts?.verifyAcl !== false) {
      const principal = opts?.caller !== undefined ? normalizePrincipal(opts.caller) : this.defaultPrincipal;
      if (!principal || !this.checkAccess(principal, meta.namespace, meta.objectId, 'read')) {
        throw pigError('PIG_FORBIDDEN', `Caller ${principal || '(none)'} lacks read access to ${meta.namespace}/${meta.objectId}`, {
          namespace: meta.namespace,
          objectId: meta.objectId,
          principal,
        });
      }
    }

    let version: ObjectVersion;
    if (refStr && refStr.startsWith('pig://')) {
      const parsed = parseObjectRef(refStr);
      version = parsed.pinned ? this.resolvePinnedVersion(meta, parsed) : this.getVersion(meta.namespace, meta.objectId, meta.headVersionId)!;
    } else if (ref && typeof ref === 'object' && ref.versionId) {
      version = this.getVersion(meta.namespace, meta.objectId, ref.versionId) ?? (() => {
        const p: ParsedObjectRef = { namespace: meta.namespace, objectId: meta.objectId, pinned: true, versionId: ref.versionId };
        return this.resolvePinnedVersion(meta, p);
      })();
    } else {
      version = this.getVersion(meta.namespace, meta.objectId, meta.headVersionId)!;
      if (!version) throw pigError('PIG_NOT_FOUND', `Head version ${meta.headVersionId} not found`);
    }

    let data: Buffer | undefined;
    let record: unknown;
    if (meta.carrier === 'record_set' || isPlainObj(version.payloadRef)) {
      const pr = version.payloadRef as RecordPayloadRef;
      const resolver = opts?.recordResolver ?? this.opts.recordResolver;
      record = resolver ? resolver(pr) : (pr ?? version.payloadRef);
    } else {
      const buf = this.readLocalBlobForVersion(version, meta.namespace);
      if (buf) {
        data = buf;
      } else if (!opts?.allowOffline && !opts?.metaOnly) {
        // Throw canonical offline capability error (with holders/sizeBytes, never fabricate bytes).
        const bHex = this.blobHexForVersion(version);
        const sizeBytes = version.sizeBytes ?? meta.sizeBytes ?? 0;
        if (bHex) {
          try {
            this.getBlobByVersion(`sha256:${bHex}`, { namespace: meta.namespace });
          } catch (err) {
            if (err && typeof err === 'object' && (err as { code?: string }).code === 'PIG_CAPABILITY_UNAVAILABLE') throw err;
            throw err;
          }
        }
        throw pigError(
          'PIG_CAPABILITY_UNAVAILABLE',
          'Object blob body is offline and not available on this node',
          {
            reason: 'object_blob_offline',
            holders: [],
            holderNodeIds: [],
            sizeBytes,
            versionId: version.versionId,
          },
          { retryable: true },
        );
      }
    }

    let conflictWarning: string | undefined;
    const mergeConflicts = this.getMergeConflicts(meta.namespace, meta.objectId);
    if (meta.conflictStatus === 'conflicted') {
      const altCount = meta.conflictAlternatives?.length ?? 0;
      conflictWarning =
        `Object ${meta.objectId} is in conflicted state (${altCount} conflict alternative version(s) preserved` +
        `${mergeConflicts.length > 0 ? `, ${mergeConflicts.length} JSON merge conflict(s)` : ''}). ` +
        `Content contains unresolved branches/conflict markers — do not treat as established fact.`;
    }

    return {
      meta: this.getMeta(meta.namespace, meta.objectId) ?? meta,
      version,
      ...(data !== undefined ? { data } : {}),
      ...(record !== undefined ? { record } : {}),
      resolvedVersion: version.versionId,
      ...(conflictWarning ? { conflictWarning } : {}),
      fromStaleManifest: false,
      ...(mergeConflicts.length > 0 ? { mergeConflicts } : {}),
    };
  }

  private getMergeConflicts(ns: string, objectId: string): MergeConflict[] {
    const row = this.db.raw.prepare('SELECT merge_conflicts_json FROM object_aux WHERE namespace = ? AND object_id = ?').get(ns, objectId) as
      | { merge_conflicts_json?: string | null }
      | undefined;
    if (!row?.merge_conflicts_json) return [];
    try {
      return JSON.parse(row.merge_conflicts_json) as MergeConflict[];
    } catch {
      return [];
    }
  }

  getBacklinks(
    objectIdOrOpts: string | { objectId: string; namespace?: string; caller?: unknown; direction?: 'incoming' | 'outgoing' | 'both' },
    opts?: { namespace?: string; caller?: unknown; direction?: 'incoming' | 'outgoing' | 'both'; requireCaller?: boolean },
  ): Array<Record<string, unknown>> {
    if ((opts?.requireCaller === true || this.opts.requireCallerForReads === true) && opts?.caller === undefined && (typeof objectIdOrOpts !== 'object' || objectIdOrOpts === null || objectIdOrOpts.caller === undefined)) {
      throw pigError('PIG_FORBIDDEN', 'Explicit caller principal is required for getBacklinks on this node', { reason: 'caller_required' });
    }
    let objectId: string;
    let namespace = opts?.namespace;
    let caller = opts?.caller;
    let direction = opts?.direction ?? 'incoming';
    if (typeof objectIdOrOpts === 'object' && objectIdOrOpts !== null) {
      objectId = objectIdOrOpts.objectId;
      namespace = objectIdOrOpts.namespace ?? namespace;
      caller = objectIdOrOpts.caller ?? caller;
      direction = objectIdOrOpts.direction ?? direction;
    } else {
      const s = String(objectIdOrOpts);
      if (s.startsWith('pig://')) {
        const p = parseObjectRef(s);
        objectId = p.objectId;
        namespace = namespace ?? p.namespace;
      } else {
        objectId = s;
      }
    }
    const selfMeta = namespace ? this.getMeta(namespace, objectId) : this.findMeta(objectId);
    const resolvedObjectId = selfMeta?.objectId ?? objectId;

    let rows: Array<Record<string, unknown>>;
    if (direction === 'outgoing') {
      rows = this.db.raw.prepare('SELECT * FROM backlinks WHERE from_object_id = ?').all(resolvedObjectId) as Array<Record<string, unknown>>;
    } else if (direction === 'both') {
      rows = this.db.raw
        .prepare('SELECT * FROM backlinks WHERE from_object_id = ? OR to_object_id = ?')
        .all(resolvedObjectId, resolvedObjectId) as Array<Record<string, unknown>>;
    } else {
      rows = this.db.raw
        .prepare('SELECT * FROM backlinks WHERE to_object_id = ? OR to_ref = ?')
        .all(resolvedObjectId, selfMeta ? makeFloatingRef(selfMeta.namespace, resolvedObjectId) : objectId) as Array<Record<string, unknown>>;
    }

    const out: Array<Record<string, unknown>> = [];
    for (const r of rows) {
      const fromNs = String(r.from_namespace ?? '');
      const fromObjId = String(r.from_object_id ?? '');
      const toNsFromRef = String(r.to_ref ?? '').startsWith('pig://') ? parseObjectRef(String(r.to_ref)).namespace : '';
      const toObjId = String(r.to_object_id ?? '');
      const toMeta = toObjId ? (this.getMeta(toNsFromRef || namespace || '', toObjId) ?? this.findMeta(toObjId)) : null;
      const fromMeta = this.getMeta(fromNs, fromObjId) ?? this.findMeta(fromObjId);
      const targetNs = toMeta?.namespace ?? toNsFromRef ?? fromNs;
      const targetId = toMeta?.objectId ?? toObjId;

      // Filter by target ACL (and source readability) so neither side's private titles leak.
      const effectivePrincipal = caller !== undefined && caller !== null ? normalizePrincipal(caller) : this.defaultPrincipal;
      if (toMeta && targetId) {
        if (!this.checkAccess(effectivePrincipal, targetNs, targetId, 'read')) continue;
      }
      if (fromMeta) {
        if (!this.checkAccess(effectivePrincipal, fromMeta.namespace, fromMeta.objectId, 'read')) continue;
      }

      const srcTitle =
        fromMeta?.attrs && typeof fromMeta.attrs.title === 'string'
          ? fromMeta.attrs.title
          : fromMeta
            ? fromMeta.logicalPath.split('/').filter(Boolean).pop()
            : undefined;
      out.push({
        fromNamespace: fromNs,
        fromObjectId: fromObjId,
        fromVersionId: r.from_version_id ?? undefined,
        toRef: r.to_ref,
        refKind: r.ref_kind,
        toObjectId: targetId || toObjId,
        status: r.status ?? 'ok',
        ...(srcTitle !== undefined ? { title: srcTitle } : {}),
        ...(fromMeta ? { logicalPath: fromMeta.logicalPath } : {}),
      });
    }
    return out;
  }

  backlinks(
    objectIdOrOpts: string | { objectId: string; namespace?: string; caller?: unknown; direction?: 'incoming' | 'outgoing' | 'both' },
    opts?: { namespace?: string; caller?: unknown; direction?: 'incoming' | 'outgoing' | 'both' },
  ): Array<Record<string, unknown>> {
    const baseOpts = typeof objectIdOrOpts === 'string' ? { ...opts, direction: opts?.direction ?? 'outgoing' } : opts;
    if (typeof objectIdOrOpts === 'object' && objectIdOrOpts !== null && !objectIdOrOpts.direction) {
      return this.getBacklinks({ ...objectIdOrOpts, direction: 'outgoing' }, baseOpts);
    }
    return this.getBacklinks(objectIdOrOpts, baseOpts);
  }

  // ---------------------------------------------------------------------------
  // Merkle Manifest (256 buckets)
  // ---------------------------------------------------------------------------

  bucketIndexOf(objectId: string): number {
    return bucketIndex(objectId);
  }

  private getBucketEntries(ns: string, idx: number, nowMs = Date.now()): PigObjectMeta[] {
    const rows = this.db.raw.prepare('SELECT object_id, meta_json FROM object_meta WHERE namespace = ?').all(ns) as Array<{
      object_id: string;
      meta_json: string;
    }>;
    const out: PigObjectMeta[] = [];
    for (const r of rows) {
      if (bucketIndex(r.object_id) !== idx) continue;
      const m = JSON.parse(r.meta_json) as PigObjectMeta;
      if (m.lifecycle === 'deleted_tombstone') {
        const aux = this.db.raw
          .prepare('SELECT deleted_at_ms FROM object_aux WHERE namespace = ? AND object_id = ?')
          .get(ns, m.objectId) as { deleted_at_ms?: number | null } | undefined;
        const delMs = aux?.deleted_at_ms ?? 0;
        // Non-expired tombstones (<= 30 days) stay in bucket.
        if (delMs && nowMs - delMs > 30 * DAY_MS) continue;
      }
      out.push(m);
    }
    out.sort((a, b) => cmpStr(a.objectId, b.objectId));
    return out;
  }

  exportBucket(ns: string, idx: number | string): {
    namespace: string;
    index: number;
    bucketIndex: number;
    bucketHash: string;
    entries: PigObjectMeta[];
    rootHash?: string;
  } {
    const sIdx = String(idx).trim();
    const index = typeof idx === 'string' ? (/^\d+$/.test(sIdx) ? Number(sIdx) : parseInt(sIdx, 16)) : idx;
    const i = index >= 0 && index < 256 ? Math.trunc(index) : parseInt(String(idx), 16);
    if (!(i >= 0 && i < 256)) throw pigError('PIG_INVALID_ARGUMENT', `Bucket index out of range: ${String(idx)}`);
    const entries = this.getBucketEntries(ns, i);
    const bucketHash = computeBucketHash(entries);
    const root = this.getManifestRoot(ns);
    return {
      namespace: ns,
      index: i,
      bucketIndex: i,
      bucketHash,
      entries,
      ...(root ? { rootHash: root.rootHash } : {}),
    };
  }

  exportBucketEntries(ns: string, idx: number): PigObjectMeta[] {
    return this.getBucketEntries(ns, idx);
  }

  getBucketCachePath(ns: string, idx: number | string): string {
    const sIdx = String(idx).trim();
    const i = /^\d+$/.test(sIdx) ? Number(sIdx) : parseInt(sIdx, 16);
    return path.join(this.manifestDir, ns, 'buckets', `${bucketFileHex(i)}.json`);
  }

  /**
   * Reads a bucket JSON cache file and verifies it against a ManifestRoot before trusting it.
   * A tampered bucket file raises PIG_CONFLICT and is never applied to authoritative state.
   */
  loadBucketFile(ns: string, idx: number, root?: ManifestRoot): PigObjectMeta[] {
    const file = this.getBucketCachePath(ns, idx);
    const raw = fs.readFileSync(file, 'utf8');
    const entries = JSON.parse(raw) as PigObjectMeta[];
    const r = root ?? this.getManifestRoot(ns);
    if (!r) throw pigError('PIG_NOT_FOUND', `No ManifestRoot available to verify bucket ${idx}`);
    this.verifyBucket(r, idx, entries);
    return entries;
  }

  verifyAndLoadBucket(root: ManifestRoot, idx: number, entries: PigObjectMeta[]): { ok: true; entries: PigObjectMeta[] } {
    this.verifyBucket(root, idx, entries);
    const file = this.getBucketCachePath(root.namespace, idx);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.verify.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(entries), 'utf8');
    fs.renameSync(tmp, file);
    return { ok: true, entries };
  }

  verifyBucket(root: ManifestRoot, idx: number | string, entries: PigObjectMeta[] | { entries: PigObjectMeta[] }): boolean {
    const index = typeof idx === 'string' ? Number(idx) : idx;
    const list = Array.isArray(entries) ? entries : entries?.entries;
    if (!Array.isArray(list)) throw pigError('PIG_INVALID_ARGUMENT', 'entries array is required to verify bucket');
    const expected = root?.bucketHashes?.[index];
    const actual = computeBucketHash(list);
    const norm = (s?: string) => String(s ?? '').replace(/^sha256:/, '').toLowerCase();
    if (!expected || norm(expected) !== norm(actual)) {
      throw pigError('PIG_CONFLICT', `Bucket ${index} hash mismatch (桶哈希不符); please re-fetch the latest Manifest bucket and root (请重拉)`, {
        reason: 'bucket_hash_mismatch',
        bucketIndex: index,
        expected: expected ?? null,
        actual,
      }, { retryable: true });
    }
    return true;
  }

  getManifestRoot(namespace: string): ManifestRoot | null {
    const row = this.db.raw
      .prepare('SELECT root_json FROM manifest_commits WHERE namespace = ? ORDER BY seq DESC LIMIT 1')
      .get(namespace) as { root_json: string } | undefined;
    return row ? (JSON.parse(row.root_json) as ManifestRoot) : null;
  }

  verifyManifest(root: ManifestRoot, publicKeyPem?: string): boolean {
    if (!root || !Array.isArray(root.bucketHashes) || root.bucketHashes.length !== 256 || !root.signature) return false;
    const recomputed = computeManifestRootHash(root);
    const norm = (s: string) => s.replace(/^sha256:/, '').toLowerCase();
    if (norm(recomputed) !== norm(root.rootHash)) return false;
    try {
      let key: KeyObject = this.publicKey;
      const pem = publicKeyPem ?? root.signerPublicKeyPem;
      if (pem) {
        const cached = this.authorityKeyCache.get(pem);
        if (cached) key = cached;
        else {
          key = createPublicKey(pem);
          this.authorityKeyCache.set(pem, key);
        }
      }
      return cryptoVerify(null, Buffer.from(norm(root.rootHash), 'utf8'), key, Buffer.from(root.signature, 'base64'));
    } catch {
      return false;
    }
  }

  /**
   * Verify a ManifestRoot cryptographically and land it into local canonical manifest_commits / namespaces
   * WITHOUT creating a divergent local commit or advancing canonical seq locally.
   */
  adoptCanonicalManifestRoot(root: ManifestRoot, opts?: { publicKeyPem?: string; authoritativeNodeId?: string }): ManifestRoot {
    if (!root || !root.namespace || !Array.isArray(root.bucketHashes) || root.bucketHashes.length !== 256) {
      throw pigError('PIG_INVALID_ARGUMENT', 'Invalid ManifestRoot structure');
    }
    const recomputed = computeManifestRootHash(root);
    const norm = (s: string) => String(s).replace(/^sha256:/, '').toLowerCase();
    if (norm(recomputed) !== norm(root.rootHash)) {
      throw pigError('PIG_CONFLICT', 'ManifestRoot rootHash mismatch (JCS recompute differs)', {
        reason: 'manifest_root_hash_mismatch',
        expected: recomputed,
        actual: root.rootHash,
      });
    }
    const pub = opts?.publicKeyPem ?? root.signerPublicKeyPem;
    if (!pub || !this.verifyManifest(root, pub)) {
      throw pigError('PIG_CONFLICT', 'ManifestRoot Ed25519 signature verification failed', {
        reason: 'manifest_signature_invalid',
        rootHash: root.rootHash,
      });
    }
    return this.runTx(() => {
      this.ensureNamespace(root.namespace, { authoritativeNodeId: opts?.authoritativeNodeId ?? root.createdByAuthority });
      const nsRow = this.getNsRow(root.namespace)!;
      const localEpoch = Number(nsRow.epoch ?? 1);
      if (root.epoch < localEpoch) {
        throw pigError('PIG_PRECONDITION_FAILED', `Cannot adopt lower epoch ManifestRoot ${root.epoch} (local epoch ${localEpoch})`, {
          reason: 'stale_epoch',
          currentEpoch: localEpoch,
          baseEpoch: root.epoch,
        });
      }
      const authNode = opts?.authoritativeNodeId ?? root.createdByAuthority ?? String(nsRow.authoritative_node_id);
      this.db.raw
        .prepare('UPDATE namespaces SET manifest_commit_seq = ?, root_hash = ?, epoch = ?, authoritative_node_id = ? WHERE ns = ?')
        .run(root.manifestCommitSeq, root.rootHash, root.epoch, authNode, root.namespace);
      this.db.raw
        .prepare('INSERT OR REPLACE INTO manifest_commits(namespace, seq, epoch, root_hash, root_json) VALUES (?, ?, ?, ?, ?)')
        .run(root.namespace, root.manifestCommitSeq, root.epoch, root.rootHash, JSON.stringify(root));
      return root;
    });
  }

  updateLocalAuthorityPointer(ns: string, authoritativeNodeId: string, epoch?: number): void {
    this.ensureNamespace(ns, { authoritativeNodeId });
    this.db.raw.prepare('UPDATE namespaces SET authoritative_node_id = ? WHERE ns = ?').run(authoritativeNodeId, ns);
    if (epoch !== undefined) {
      const cur = Number(this.getNsRow(ns)?.epoch ?? 1);
      if (epoch >= cur) this.db.raw.prepare('UPDATE namespaces SET epoch = ? WHERE ns = ?').run(epoch, ns);
    }
  }

  applyRemoteNsPolicy(ns: string, opts: { acl?: NamespaceAclConfig; storagePolicy?: StoragePolicySpec }): void {
    this.ensureNamespace(ns);
    this.runTx(() => {
      this.applySyncedNsConfig(ns, opts.acl, opts.storagePolicy);
    });
  }

  /** Compute a signed, self-consistent snapshot of current buckets for sync without mutating seq or committing. */
  snapshotManifestRootForSync(ns: string): ManifestRoot {
    const nsRow = this.getNsRow(ns)!;
    const rows = this.db.raw.prepare('SELECT object_id, meta_json FROM object_meta WHERE namespace = ?').all(ns) as Array<{
      object_id: string;
      meta_json: string;
    }>;
    const buckets: PigObjectMeta[][] = Array.from({ length: 256 }, () => []);
    for (const r of rows) {
      const m = JSON.parse(r.meta_json) as PigObjectMeta;
      if (m.lifecycle === 'deleted_tombstone') {
        const aux = this.db.raw.prepare('SELECT deleted_at_ms FROM object_aux WHERE namespace = ? AND object_id = ?').get(ns, m.objectId) as
          | { deleted_at_ms?: number | null }
          | undefined;
        const delMs = aux?.deleted_at_ms ?? 0;
        if (delMs && Date.now() - delMs > 30 * DAY_MS) continue;
      }
      buckets[bucketIndex(r.object_id)].push(m);
    }
    for (const b of buckets) b.sort((a, c) => cmpStr(a.objectId, c.objectId));
    const bucketHashes = buckets.map((b) => computeBucketHash(b));
    const epoch = Number(nsRow.epoch ?? 1);
    const manifestCommitSeq = Number(nsRow.manifest_commit_seq ?? 0);
    const prevRoot = this.getManifestRoot(ns);
    const prevCommitHash = prevRoot ? prevRoot.rootHash : String(nsRow.root_hash ?? '');
    const aclPolicyHash = String(nsRow.acl_policy_hash || `sha256:${pureSha256(canonicalJsonStringify(this.getNsAcl(ns)))}`);
    const storagePolicyHash = String(nsRow.storage_policy_hash || '');
    const rootHash = computeManifestRootHash({
      namespace: ns,
      manifestCommitSeq,
      epoch,
      prevCommitHash,
      bucketHashes,
      aclPolicyHash,
      storagePolicyHash,
    });
    const signature = cryptoSign(null, Buffer.from(rootHash, 'utf8'), this.privateKey).toString('base64');
    return {
      namespace: ns,
      manifestCommitSeq,
      epoch,
      prevCommitHash,
      rootHash,
      bucketHashes,
      aclPolicyHash,
      storagePolicyHash,
      createdByAuthority: String(nsRow.authoritative_node_id ?? this.nodeId),
      hlc: this.nowHlc(),
      signature,
      signerPublicKeyPem: this.publicKeyPem,
    };
  }

  private applySyncedNsConfig(ns: string, nsAcl?: NamespaceAclConfig, storagePolicy?: StoragePolicySpec): void {
    if (nsAcl) {
      this.setKv(`ns_acl:${ns}`, nsAcl);
    }
    if (storagePolicy) {
      const row = this.getNsRow(ns)!;
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(String(row.default_policy_json ?? '{}')) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      const defaultJson = JSON.stringify({ ...parsed, storagePolicy, acl: this.getNsAcl(ns) });
      const storageHash = `sha256:${pureSha256(canonicalJsonStringify(storagePolicy))}`;
      this.db.raw.prepare('UPDATE namespaces SET default_policy_json = ?, storage_policy_hash = ? WHERE ns = ?').run(defaultJson, storageHash, ns);
    }
    this.refreshPolicyHashes(ns, true);
  }

  private commitManifestTx(ns: string): ManifestRoot {
    this.ensureNamespace(ns);
    const nsRow = this.getNsRow(ns)!;
    const prevRoot = this.getManifestRoot(ns);

    const rows = this.db.raw.prepare('SELECT object_id, meta_json FROM object_meta WHERE namespace = ?').all(ns) as Array<{
      object_id: string;
      meta_json: string;
    }>;
    const buckets: PigObjectMeta[][] = Array.from({ length: 256 }, () => []);
    const tombstones: PigObjectMeta[] = [];
    for (const r of rows) {
      const m = JSON.parse(r.meta_json) as PigObjectMeta;
      if (m.lifecycle === 'deleted_tombstone') {
        const aux = this.db.raw
          .prepare('SELECT deleted_at_ms FROM object_aux WHERE namespace = ? AND object_id = ?')
          .get(ns, m.objectId) as { deleted_at_ms?: number | null } | undefined;
        const delMs = aux?.deleted_at_ms ?? 0;
        if (!delMs || Date.now() - delMs <= 30 * DAY_MS) {
          buckets[bucketIndex(r.object_id)].push(m);
          tombstones.push(m);
        }
        continue;
      }
      buckets[bucketIndex(r.object_id)].push(m);
    }
    for (const b of buckets) b.sort((a, c) => cmpStr(a.objectId, c.objectId));
    tombstones.sort((a, c) => cmpStr(a.objectId, c.objectId));

    const bucketHashes = buckets.map((b) => computeBucketHash(b));
    const prevHashes = prevRoot?.bucketHashes ?? [];
    const changedBuckets: number[] = [];
    const bucketDir = path.join(this.manifestDir, ns, 'buckets');
    fs.mkdirSync(bucketDir, { recursive: true });
    for (let i = 0; i < 256; i++) {
      if (prevHashes[i] !== bucketHashes[i] || prevHashes.length !== 256) {
        changedBuckets.push(i);
        const p = path.join(bucketDir, `${bucketFileHex(i)}.json`);
        const tmp = `${p}.${process.pid}.tmp`;
        fs.writeFileSync(tmp, JSON.stringify(buckets[i]), 'utf8');
        fs.renameSync(tmp, p);
      }
    }
    const tombPath = path.join(this.manifestDir, ns, 'tombstones.json');
    fs.writeFileSync(tombPath, JSON.stringify(tombstones, null, 2), 'utf8');

    const manifestCommitSeq = Number(nsRow.manifest_commit_seq ?? 0) + 1;
    const epoch = Number(nsRow.epoch ?? 1);
    const prevCommitHash = prevRoot ? prevRoot.rootHash : String(nsRow.root_hash ?? '');
    const aclPolicyHash = String(nsRow.acl_policy_hash || `sha256:${pureSha256(canonicalJsonStringify(this.getNsAcl(ns)))}`);
    const storagePolicyHash = String(nsRow.storage_policy_hash || '');

    const rootHash = computeManifestRootHash({
      namespace: ns,
      manifestCommitSeq,
      epoch,
      prevCommitHash,
      bucketHashes,
      aclPolicyHash,
      storagePolicyHash,
    });
    const hlc = this.nowHlc();
    const signature = cryptoSign(null, Buffer.from(rootHash, 'utf8'), this.privateKey).toString('base64');
    const root: ManifestRoot = {
      namespace: ns,
      manifestCommitSeq,
      epoch,
      prevCommitHash,
      rootHash,
      bucketHashes,
      aclPolicyHash,
      storagePolicyHash,
      createdByAuthority: String(nsRow.authoritative_node_id ?? this.nodeId),
      hlc,
      signature,
      signerPublicKeyPem: this.publicKeyPem,
    };

    this.db.raw
      .prepare('UPDATE namespaces SET manifest_commit_seq = ?, root_hash = ?, acl_policy_hash = ?, storage_policy_hash = ? WHERE ns = ?')
      .run(manifestCommitSeq, rootHash, aclPolicyHash, storagePolicyHash, ns);
    this.db.raw
      .prepare('INSERT OR REPLACE INTO manifest_commits(namespace, seq, epoch, root_hash, root_json) VALUES (?, ?, ?, ?, ?)')
      .run(ns, manifestCommitSeq, epoch, rootHash, JSON.stringify(root));

    this.emitEvent('ManifestCommitted', { namespace: ns, seq: manifestCommitSeq, epoch, rootHash, changedBuckets });
    return root;
  }

  submitProposal(proposal: {
    namespace: string;
    baseManifestCommitSeq?: number;
    baseSeq?: number;
    baseEpoch?: number;
    changes?: ManifestChange[];
  }): { namespace: string; manifestCommitSeq: number; epoch: number; rootHash: string; root: ManifestRoot; applied: number; replayedFromSeq?: number; queued?: boolean } {
    const ns = proposal.namespace;
    this.ensureNamespace(ns);
    const nsRow = this.getNsRow(ns)!;
    const currentEpoch = Number(nsRow.epoch);
    const baseEpoch = proposal.baseEpoch ?? currentEpoch;
    const baseSeq = proposal.baseManifestCommitSeq ?? proposal.baseSeq ?? 0;
    const currentSeq = Number(nsRow.manifest_commit_seq);

    if (Number(baseEpoch) !== currentEpoch) {
      throw pigError('PIG_PRECONDITION_FAILED', `Proposal baseEpoch ${baseEpoch} does not match current epoch ${currentEpoch} (stale epoch rejected)`, {
        reason: 'stale_epoch',
        currentEpoch,
        baseEpoch: Number(baseEpoch),
        newAuthority: String(nsRow.authoritative_node_id ?? ''),
        authoritativeNodeId: String(nsRow.authoritative_node_id ?? ''),
        currentAuthority: String(nsRow.authoritative_node_id ?? ''),
        currentSeq,
      });
    }
    if (baseSeq > currentSeq) {
      throw pigError('PIG_CONFLICT', `Proposal baseManifestCommitSeq ${baseSeq} is ahead of current ${currentSeq}`, {
        currentSeq,
        currentManifestCommitSeq: currentSeq,
      });
    }

    const changes = proposal.changes ?? [];

    // Non-authority node receiving a proposal locally: queue into pending_changes (never advance canonical seq locally).
    if (!this.isLocalNamespaceAuthority(ns)) {
      return this.runTx(() => {
        for (const ch of changes) this.applyManifestChange(ns, ch);
        this.enqueuePendingProposal(ns, { ...proposal, origin: 'submitProposal_non_authority', changes });
        const fallbackRoot = this.getManifestRoot(ns) ?? this.buildUnsignedPreviewRoot(ns, currentEpoch, currentSeq);
        return { namespace: ns, manifestCommitSeq: currentSeq, epoch: currentEpoch, rootHash: fallbackRoot.rootHash, root: fallbackRoot, applied: 0, queued: true };
      });
    }
    return this.runTx(() => {
      // Replaying onto latest buckets: object_meta/object_versions tables hold the latest committed state,
      // so applying changes directly on top of current DB rows is an exact replay from baseSeq to currentSeq.
      for (const ch of changes) {
        this.applyManifestChange(ns, ch);
      }
      const root = this.commitManifestTx(ns);
      this.db.raw
        .prepare('INSERT INTO pending_changes(namespace, proposal_json, created_at) VALUES (?, ?, ?)')
        .run(ns, JSON.stringify({ ...proposal, appliedAtSeq: root.manifestCommitSeq, status: 'merged' }), new Date().toISOString());
      const res: {
        namespace: string;
        manifestCommitSeq: number;
        epoch: number;
        rootHash: string;
        root: ManifestRoot;
        applied: number;
        replayedFromSeq?: number;
      } = {
        namespace: ns,
        manifestCommitSeq: root.manifestCommitSeq,
        epoch: root.epoch,
        rootHash: root.rootHash,
        root,
        applied: changes.length,
      };
      if (baseSeq < currentSeq) res.replayedFromSeq = baseSeq;
      return res;
    });
  }

  private buildUnsignedPreviewRoot(ns: string, epoch: number, seq: number): ManifestRoot {
    const prev = this.getManifestRoot(ns);
    const buckets: PigObjectMeta[][] = Array.from({ length: 256 }, () => []);
    for (const m of this.getAllActiveMetas(ns)) buckets[bucketIndex(m.objectId)].push(m);
    return {
      namespace: ns,
      manifestCommitSeq: seq,
      epoch,
      prevCommitHash: prev?.rootHash ?? '',
      rootHash: prev?.rootHash ?? '',
      bucketHashes: buckets.map((b) => computeBucketHash(b.sort((a, c) => cmpStr(a.objectId, c.objectId)))),
      aclPolicyHash: '',
      storagePolicyHash: '',
      createdByAuthority: String(this.getNsRow(ns)?.authoritative_node_id ?? this.nodeId),
      hlc: this.nowHlc(),
      signature: '',
    };
  }

  private applyManifestChange(ns: string, ch: ManifestChange): void {
    const type = String(ch.type ?? ch.action ?? 'upsert').toLowerCase();
    const metaIn = (ch.meta ?? (ch.objectId ? (ch as unknown as Partial<PigObjectMeta>) : undefined)) as Partial<PigObjectMeta> | undefined;
    const objectId = ch.objectId ?? metaIn?.objectId;
    if (!objectId) throw pigError('PIG_INVALID_ARGUMENT', 'Manifest change missing objectId');

    if (type === 'delete' || type === 'tombstone' || ch.lifecycle === 'deleted_tombstone') {
      const existing = this.getMeta(ns, objectId);
      if (existing) {
        existing.lifecycle = 'deleted_tombstone';
        existing.updatedAtHlc = this.nowHlc();
        this.saveMetaTx(existing);
        this.saveObjectAclAux(ns, objectId, undefined, { deletedAtMs: Date.now() });
      }
      return;
    }

    const existing = this.getMeta(ns, objectId);
    const desiredPath = ch.logicalPath ?? metaIn?.logicalPath ?? existing?.logicalPath ?? `/${objectId}`;
    let assignedPath = desiredPath;
    const conflictOwner = this.resolvePath(ns, desiredPath);
    if (conflictOwner && conflictOwner !== objectId) {
      const up = this.uniqueLogicalPath(ns, desiredPath);
      assignedPath = up.logicalPath;
      this.emitEvent('NamespacePathConflictRenamed', { namespace: ns, objectId, requestedPath: desiredPath, assignedPath });
    }

    if (!existing) {
      const nowHlc = this.nowHlc();
      const headVersionId = ch.headVersionId ?? metaIn?.headVersionId ?? '';
      const created: PigObjectMeta = {
        objectId,
        namespace: ns,
        logicalPath: assignedPath,
        kind: (metaIn?.kind ?? 'document') as ObjectKind,
        carrier: metaIn?.carrier ?? 'blob',
        headVersionId,
        mimeType: metaIn?.mimeType ?? 'application/octet-stream',
        sizeBytes: metaIn?.sizeBytes ?? 0,
        conflictStatus: metaIn?.conflictStatus ?? 'clean',
        ...(metaIn?.conflictAlternatives ? { conflictAlternatives: metaIn.conflictAlternatives } : {}),
        ...(metaIn?.aclOverrideRef ? { aclOverrideRef: metaIn.aclOverrideRef } : {}),
        tags: metaIn?.tags ?? ch.tags ?? [],
        lifecycle: (metaIn?.lifecycle ?? ch.lifecycle ?? 'active') as Lifecycle,
        updatedAtHlc: nowHlc,
      };
      if (ch.version) this.saveVersionTx(ch.version, ns);
      else if (headVersionId) {
        this.saveVersionTx(
          {
            versionId: headVersionId,
            objectId,
            parents: [],
            payloadRef: headVersionId,
            createdBy: { nodeId: this.nodeId, principalId: this.defaultPrincipal },
            createdAt: new Date().toISOString(),
            hlc: nowHlc,
          },
          ns,
        );
      }
      this.saveMetaTx(created);
    } else {
      const next: PigObjectMeta = {
        ...existing,
        ...metaIn,
        objectId: existing.objectId,
        namespace: ns,
        logicalPath: assignedPath,
        headVersionId: ch.headVersionId ?? metaIn?.headVersionId ?? existing.headVersionId,
        updatedAtHlc: this.nowHlc(),
      };
      if (ch.version) {
        this.saveVersionTx(ch.version, ns);
        next.headVersionId = ch.version.versionId;
        next.sizeBytes = ch.version.sizeBytes ?? next.sizeBytes;
      }
      this.saveMetaTx(next);
    }
  }

  static authorityCertSignPayload(fields: {
    namespace: string;
    oldAuthorityNodeId: string;
    newAuthorityNodeId: string;
    newEpoch: number;
    baseManifestCommitSeq: number;
  }): string {
    return canonicalJsonStringify({
      namespace: fields.namespace,
      oldAuthorityNodeId: fields.oldAuthorityNodeId,
      newAuthorityNodeId: fields.newAuthorityNodeId,
      newEpoch: fields.newEpoch,
      baseManifestCommitSeq: fields.baseManifestCommitSeq,
    });
  }

  /** Verify a certSignature (base64 Ed25519 signature over canonical cert payload) against signerPublicKeyPem. */
  verifyAuthorityCert(cert: AuthorityTransferCert, signerPublicKeyPem?: string): boolean {
    if (!cert || typeof cert.certSignature !== 'string' || !cert.certSignature) return false;
    const pem = signerPublicKeyPem ?? cert.signerPublicKeyPem;
    if (!pem) return false;
    try {
      const sigBuf = Buffer.from(cert.certSignature, 'base64');
      if (sigBuf.length !== 64) return false;
      const payload = DataCore.authorityCertSignPayload({
        namespace: cert.namespace,
        oldAuthorityNodeId: cert.oldAuthorityNodeId,
        newAuthorityNodeId: cert.newAuthorityNodeId,
        newEpoch: cert.newEpoch,
        baseManifestCommitSeq: cert.baseManifestCommitSeq,
      });
      const key = createPublicKey(pem);
      return cryptoVerify(null, Buffer.from(payload, 'utf8'), key, sigBuf);
    } catch {
      return false;
    }
  }

  getAuthorityCert(namespace: string): AuthorityTransferCert | null {
    return this.getKv<AuthorityTransferCert>(`authority_cert:${namespace}`) ?? null;
  }

  exportAuthorityCert(namespace: string): (AuthorityTransferCert & { signerPublicKeyPem?: string }) | null {
    return this.getAuthorityCert(namespace);
  }

  transferAuthority(opts: {
    namespace: string;
    newAuthorityNodeId: string;
    certSignature?: string;
    signerPublicKeyPem?: string;
    certPublicKeyPem?: string;
    approve: boolean;
    caller?: unknown;
    actor?: unknown;
    signedByUserGrant?: string;
    targetManifestCommitSeq?: number;
    targetSeq?: number;
    force?: boolean;
  }): AuthorityTransferCert & { manifestRoot: ManifestRoot } {
    if (!opts?.namespace || !opts?.newAuthorityNodeId) {
      throw pigError('PIG_INVALID_ARGUMENT', 'namespace and newAuthorityNodeId are required');
    }
    if (opts.approve !== true) {
      throw pigError('PIG_FORBIDDEN', 'Authority transfer rejected: explicit approve=true is required', {
        reason: 'authority_transfer_not_approved',
      });
    }
    this.ensureNamespace(opts.namespace);
    const caller = opts.caller ?? opts.actor;
    if (caller !== undefined) {
      const principal = normalizePrincipal(caller);
      if (!this.checkAccess(principal, opts.namespace, undefined, 'admin')) {
        throw pigError('PIG_FORBIDDEN', `Caller ${principal} lacks namespace:admin permission for authority transfer`);
      }
    }

    return this.runTx(() => {
      const nsRow = this.getNsRow(opts.namespace)!;
      const oldEpoch = Number(nsRow.epoch ?? 1);
      const oldAuthority = String(nsRow.authoritative_node_id ?? this.nodeId);
      const newEpoch = oldEpoch + 1;
      const baseSeq = Number(nsRow.manifest_commit_seq ?? 0);
      const targetSeq = opts.targetManifestCommitSeq ?? opts.targetSeq;
      const warnings: string[] = [];
      if (targetSeq !== undefined && targetSeq < baseSeq) {
        if (opts.force !== true) {
          throw pigError(
            'PIG_PRECONDITION_FAILED',
            `Target node manifestCommitSeq ${targetSeq} has not caught up to baseManifestCommitSeq ${baseSeq}`,
            {
              reason: 'target_not_caught_up',
              targetSeq,
              baseManifestCommitSeq: baseSeq,
            },
          );
        }
        warnings.push(`target_seq_lagging: target=${targetSeq} base=${baseSeq} (forced transfer)`);
      }

      const payloadForSig = DataCore.authorityCertSignPayload({
        namespace: opts.namespace,
        oldAuthorityNodeId: oldAuthority,
        newAuthorityNodeId: opts.newAuthorityNodeId,
        newEpoch,
        baseManifestCommitSeq: baseSeq,
      });

      let certSignature: string;
      let signerPem: string;
      if (opts.certSignature !== undefined) {
        if (typeof opts.certSignature !== 'string' || opts.certSignature.trim().length === 0) {
          throw pigError('PIG_FORBIDDEN', 'certSignature must be a base64 Ed25519 signature string', { reason: 'invalid_cert_signature' });
        }
        const pem = opts.signerPublicKeyPem ?? opts.certPublicKeyPem ?? this.publicKeyPem;
        const candidatePems = [...new Set([pem, opts.certPublicKeyPem, opts.signerPublicKeyPem, this.publicKeyPem].filter(Boolean) as string[])];
        const verifiedPem = candidatePems.find((p) => {
          try {
            const sigBuf = Buffer.from(opts.certSignature!, 'base64');
            if (sigBuf.length !== 64) return false;
            return cryptoVerify(null, Buffer.from(payloadForSig, 'utf8'), createPublicKey(p), sigBuf);
          } catch {
            return false;
          }
        });
        if (!verifiedPem) {
          throw pigError('PIG_FORBIDDEN', 'AuthorityTransferCert certSignature failed Ed25519 verification', {
            reason: 'invalid_cert_signature',
          });
        }
        certSignature = opts.certSignature;
        signerPem = verifiedPem;
      } else {
        certSignature = cryptoSign(null, Buffer.from(payloadForSig, 'utf8'), this.privateKey).toString('base64');
        signerPem = this.publicKeyPem;
      }

      this.db.raw
        .prepare('UPDATE namespaces SET authoritative_node_id = ?, epoch = ? WHERE ns = ?')
        .run(opts.newAuthorityNodeId, newEpoch, opts.namespace);

      if (oldAuthority !== opts.newAuthorityNodeId) {
        this.db.raw
          .prepare("UPDATE placement SET role = 'replica', updated_at = ? WHERE namespace = ? AND node_id = ? AND role = 'primary'")
          .run(new Date().toISOString(), opts.namespace, oldAuthority);
      }

      const signerPrincipal = normalizePrincipal(caller) || this.defaultPrincipal;
      const signedByUserGrant = opts.signedByUserGrant ?? signerPrincipal;
      const cert: AuthorityTransferCert = {
        namespace: opts.namespace,
        oldAuthorityNodeId: oldAuthority,
        newAuthorityNodeId: opts.newAuthorityNodeId,
        newEpoch,
        epoch: newEpoch,
        baseManifestCommitSeq: baseSeq,
        certSignature,
        signedByUserGrant,
        timestamp: new Date().toISOString(),
        signerPublicKeyPem: signerPem,
        ...(warnings.length > 0 ? { warning: warnings.join('; '), warnings, force: opts.force === true } : {}),
      };
      this.db.raw
        .prepare('INSERT OR REPLACE INTO authority_certs(namespace, epoch, cert_json) VALUES (?, ?, ?)')
        .run(opts.namespace, newEpoch, JSON.stringify(cert));
      this.setKv(`authority_cert:${opts.namespace}`, cert);
      const root = this.commitManifestTx(opts.namespace);
      this.emitEvent('AuthorityTransferred', { namespace: opts.namespace, oldAuthorityNodeId: oldAuthority, newAuthorityNodeId: opts.newAuthorityNodeId, newEpoch, signedByUserGrant });
      if (warnings.length > 0) this.emitEvent('AuthorityTransferWarning', { namespace: opts.namespace, warnings });
      return Object.assign(cert, { manifestRoot: root });
    });
  }

  /**
   * Adopt a higher epoch / authority from a verified sync peer:
   * - demotes local node placements to replica when no longer authority
   * - records unpushed local branch versions into pending_changes (status 'pending') for proposal merge
   * - updates local epoch + authoritative_node_id and adopts verified ManifestRoot
   */
  applyHigherEpochAuthority(info: {
    namespace: string;
    epoch: number;
    authoritativeNodeId: string;
    authorityCert?: AuthorityTransferCert;
    manifestRoot?: ManifestRoot;
    publicKeyPem?: string;
    remoteHeads?: Record<string, string>;
  }): { epoch: number; authoritativeNodeId: string; queuedLocalBranches: number } {
    const ns = info.namespace;
    this.ensureNamespace(ns);
    const nsRow = this.getNsRow(ns)!;
    const localEpoch = Number(nsRow.epoch ?? 1);
    if (info.epoch <= localEpoch) {
      return { epoch: localEpoch, authoritativeNodeId: String(nsRow.authoritative_node_id ?? this.nodeId), queuedLocalBranches: 0 };
    }
    if (info.authorityCert) {
      if (info.authorityCert.newEpoch !== info.epoch || !this.verifyAuthorityCert(info.authorityCert)) {
        throw pigError('PIG_FORBIDDEN', 'Higher-epoch authority transfer certificate failed Ed25519 signature verification', {
          reason: 'authority_cert_signature_invalid',
          epoch: info.epoch,
        });
      }
    }
    if (info.manifestRoot) {
      // Verify root integrity & signature before mutating authority state.
      const recomputed = computeManifestRootHash(info.manifestRoot);
      const norm = (s: string) => String(s).replace(/^sha256:/, '').toLowerCase();
      if (norm(recomputed) !== norm(info.manifestRoot.rootHash) || !this.verifyManifest(info.manifestRoot, info.manifestRoot.signerPublicKeyPem ?? info.publicKeyPem)) {
        throw pigError('PIG_CONFLICT', 'Higher-epoch ManifestRoot failed signature/hash verification', { reason: 'manifest_signature_invalid' });
      }
    }

    return this.runTx(() => {
      let queuedLocalBranches = 0;
      const existingPending = new Set(
        this.listPendingChanges(ns)
          .filter((p) => p.status === 'pending')
          .map((p) => String(p.proposal.localHeadVersionId ?? '')),
      );
      // Collect unpushed local-authored branch heads that would otherwise become a competing canonical head.
      const localRows = this.db.raw.prepare('SELECT object_id, meta_json FROM object_meta WHERE namespace = ?').all(ns) as Array<{
        object_id: string;
        meta_json: string;
      }>;
      for (const r of localRows) {
        const m = JSON.parse(r.meta_json) as PigObjectMeta;
        if (!m.headVersionId || existingPending.has(m.headVersionId)) continue;
        const hv = this.getVersion(ns, m.objectId, m.headVersionId);
        if (!hv || hv.createdBy.nodeId !== this.nodeId) continue;
        const differsFromRemote = !info.remoteHeads || info.remoteHeads[m.objectId] !== m.headVersionId;
        if (differsFromRemote) {
          this.enqueuePendingProposal(ns, {
            origin: 'higher_epoch_local_branch_demoted',
            op: 'branch_proposal',
            objectId: m.objectId,
            localHeadVersionId: m.headVersionId,
            oldEpoch: localEpoch,
            baseEpoch: info.epoch,
            newEpoch: info.epoch,
            baseManifestCommitSeq: Number(nsRow.manifest_commit_seq ?? 0),
            authoritativeNodeId: info.authoritativeNodeId,
            changes: [{ type: 'upsert', objectId: m.objectId, headVersionId: m.headVersionId, meta: m, version: hv }],
          });
          queuedLocalBranches++;
        }
      }

      if (info.authoritativeNodeId !== this.nodeId) {
        this.db.raw
          .prepare("UPDATE placement SET role = 'replica', updated_at = ? WHERE namespace = ? AND node_id = ? AND role = 'primary'")
          .run(new Date().toISOString(), ns, this.nodeId);
      }
      this.db.raw
        .prepare('UPDATE namespaces SET epoch = ?, authoritative_node_id = ? WHERE ns = ?')
        .run(info.epoch, info.authoritativeNodeId, ns);
      if (info.authorityCert) {
        this.db.raw
          .prepare('INSERT OR REPLACE INTO authority_certs(namespace, epoch, cert_json) VALUES (?, ?, ?)')
          .run(ns, info.epoch, JSON.stringify(info.authorityCert));
        this.setKv(`authority_cert:${ns}`, info.authorityCert);
      }
      if (info.manifestRoot && info.manifestRoot.epoch === info.epoch) {
        this.adoptCanonicalManifestRoot(info.manifestRoot, { authoritativeNodeId: info.authoritativeNodeId });
      } else {
        this.commitManifestIfAuthority(ns);
      }
      this.emitEvent('AuthorityEpochAdvanced', { namespace: ns, oldEpoch: localEpoch, newEpoch: info.epoch, authoritativeNodeId: info.authoritativeNodeId, queuedLocalBranches });
      return { epoch: info.epoch, authoritativeNodeId: info.authoritativeNodeId, queuedLocalBranches };
    });
  }

  // ---------------------------------------------------------------------------
  // Pin, storage policy, localization status & safe GC
  // ---------------------------------------------------------------------------

  pin(
    target: string,
    opts?: { holderTaskId?: string; ttlMs?: number; nodeId?: string; namespace?: string; expiresAt?: number } | string,
  ): PinRecord {
    const o: { holderTaskId?: string; ttlMs?: number; nodeId?: string; namespace?: string; expiresAt?: number } =
      typeof opts === 'string' ? { holderTaskId: opts } : (opts ?? {});
    let versionId = target;
    let namespace = o.namespace ?? '';
    let objectId: string | undefined;

    if (target.startsWith('pig://')) {
      const p = parseObjectRef(target);
      const meta = this.getMeta(p.namespace, p.objectId) ?? this.findMeta(p.objectId, p.namespace);
      if (meta) {
        namespace = meta.namespace;
        objectId = meta.objectId;
        versionId = p.pinned ? this.resolvePinnedVersion(meta, p).versionId : meta.headVersionId;
      } else if (p.versionId) versionId = p.versionId;
    } else if (/^[0-9a-fA-F]{64}$/.test(target)) {
      versionId = `sha256:${target.toLowerCase()}`;
    } else if (!target.startsWith('sha256:')) {
      const meta = this.findMeta(target, o.namespace);
      if (meta) {
        namespace = meta.namespace;
        objectId = meta.objectId;
        versionId = meta.headVersionId;
      }
    }
    if (!namespace || !objectId) {
      const vr = this.db.raw.prepare('SELECT namespace, object_id FROM object_versions WHERE version_id = ? LIMIT 1').get(versionId) as
        | { namespace: string; object_id: string }
        | undefined;
      if (vr) {
        namespace = namespace || vr.namespace;
        objectId = objectId ?? vr.object_id;
      }
    }
    const now = Date.now();
    const expiresAt = o.expiresAt ?? now + (o.ttlMs !== undefined ? o.ttlMs : 30 * DAY_MS);
    const pinRec: PinRecord = {
      pinId: `pin_${ulid()}`,
      versionId,
      namespace,
      holderTaskId: o.holderTaskId ?? 'manual',
      nodeId: o.nodeId ?? this.nodeId,
      expiresAt,
      ...(objectId !== undefined ? { objectId } : {}),
    };
    this.db.raw
      .prepare(
        'INSERT INTO object_pins(pin_id, version_id, namespace, holder_task_id, node_id, expires_at) VALUES (?, ?, ?, ?, ?, ?)',
      )
      .run(pinRec.pinId, pinRec.versionId, pinRec.namespace, pinRec.holderTaskId, pinRec.nodeId, pinRec.expiresAt);
    return pinRec;
  }

  unpin(pinIdOrFilter: string | { pinId?: string; versionId?: string; holderTaskId?: string }): boolean {
    let changes = 0;
    if (typeof pinIdOrFilter === 'object' && pinIdOrFilter !== null) {
      if (pinIdOrFilter.pinId) {
        changes = Number(this.db.raw.prepare('DELETE FROM object_pins WHERE pin_id = ?').run(pinIdOrFilter.pinId).changes ?? 0);
      } else if (pinIdOrFilter.versionId) {
        if (pinIdOrFilter.holderTaskId) {
          changes = Number(
            this.db.raw
              .prepare('DELETE FROM object_pins WHERE version_id = ? AND holder_task_id = ?')
              .run(pinIdOrFilter.versionId, pinIdOrFilter.holderTaskId).changes ?? 0,
          );
        } else {
          changes = Number(this.db.raw.prepare('DELETE FROM object_pins WHERE version_id = ?').run(pinIdOrFilter.versionId).changes ?? 0);
        }
      }
    } else {
      const id = String(pinIdOrFilter);
      changes = Number(this.db.raw.prepare('DELETE FROM object_pins WHERE pin_id = ?').run(id).changes ?? 0);
      if (changes === 0 && id.startsWith('sha256:')) {
        changes = Number(this.db.raw.prepare('DELETE FROM object_pins WHERE version_id = ?').run(id).changes ?? 0);
      }
    }
    return changes > 0;
  }

  isPinned(versionId: string, now = Date.now()): boolean {
    const row = this.db.raw
      .prepare('SELECT 1 AS x FROM object_pins WHERE version_id = ? AND expires_at > ? LIMIT 1')
      .get(versionId, now) as { x?: number } | undefined;
    return Boolean(row);
  }

  getPins(namespace?: string, now = Date.now()): PinRecord[] {
    const rows = (namespace
      ? this.db.raw.prepare('SELECT * FROM object_pins WHERE namespace = ? AND expires_at > ? ORDER BY expires_at ASC').all(namespace, now)
      : this.db.raw.prepare('SELECT * FROM object_pins WHERE expires_at > ? ORDER BY expires_at ASC').all(now)) as Array<{
      pin_id: string;
      version_id: string;
      namespace: string;
      holder_task_id: string | null;
      node_id: string | null;
      expires_at: number;
    }>;
    return rows.map((r) => ({
      pinId: r.pin_id,
      versionId: r.version_id,
      namespace: r.namespace,
      holderTaskId: r.holder_task_id ?? '',
      nodeId: r.node_id ?? '',
      expiresAt: r.expires_at,
    }));
  }

  getRetainedVersionIds(namespace?: string, opts?: { pinRetain?: boolean }): string[] {
    const set = new Set<string>();
    const now = Date.now();
    const pinRows = (namespace
      ? this.db.raw.prepare('SELECT version_id FROM object_pins WHERE namespace = ? AND expires_at > ?').all(namespace, now)
      : this.db.raw.prepare('SELECT version_id FROM object_pins WHERE expires_at > ?').all(now)) as Array<{ version_id: string }>;
    for (const r of pinRows) set.add(r.version_id);

    const headRows = (namespace
      ? this.db.raw.prepare('SELECT namespace, object_id, meta_json FROM object_meta WHERE namespace = ?').all(namespace)
      : this.db.raw.prepare('SELECT namespace, object_id, meta_json FROM object_meta').all()) as Array<{
      namespace: string;
      object_id: string;
      meta_json: string;
    }>;
    const activeObjKeys = new Set<string>();
    for (const r of headRows) {
      const m = JSON.parse(r.meta_json) as PigObjectMeta;
      if (m.lifecycle !== 'deleted_tombstone' && m.headVersionId) set.add(m.headVersionId);
      if (m.lifecycle === 'active') activeObjKeys.add(`${r.namespace}:${m.objectId}`);
    }

    // Active Pinned backlinks retain target pinned versions (resolve @v<hash16> / @v<rev> shorthand to full sha256:<64hex>).
    const pinRetain = opts?.pinRetain ?? this.opts.pinRetain ?? true;
    if (pinRetain) {
      const backlinkRows = (namespace
        ? this.db.raw.prepare("SELECT * FROM backlinks WHERE ref_kind = 'pinned' AND status = 'ok' AND from_namespace = ?").all(namespace)
        : this.db.raw.prepare("SELECT * FROM backlinks WHERE ref_kind = 'pinned' AND status = 'ok'").all()) as Array<Record<string, unknown>>;
      for (const b of backlinkRows) {
        if (!activeObjKeys.has(`${b.from_namespace}:${b.from_object_id}`)) continue;
        const toRef = String(b.to_ref ?? '');
        try {
          const p = parseObjectRef(toRef);
          if (!p.pinned) continue;
          const tMeta = this.getMeta(p.namespace, p.objectId) ?? this.findMeta(p.objectId, p.namespace);
          if (tMeta) {
            const pv = this.resolvePinnedVersionSafe(tMeta, p);
            if (pv) set.add(pv.versionId);
            else if (p.versionId && p.versionId.startsWith('sha256:')) set.add(p.versionId);
          }
        } catch {
          // ignore unresolvable backlink ref
        }
      }
    }
    return [...set].sort();
  }

  private resolvePinnedVersionSafe(meta: PigObjectMeta, p: ParsedObjectRef): ObjectVersion | null {
    try {
      return this.resolvePinnedVersion(meta, p);
    } catch {
      return null;
    }
  }

  retainedVersionIds(namespace?: string): string[] {
    return this.getRetainedVersionIds(namespace);
  }

  localStorageStatus(namespace: string, objectId: string): string {
    return this.localStorageStatusDetail(namespace, objectId).status;
  }

  localStorageStatusDetail(namespace: string, objectId: string): {
    status: string;
    localizedReady: boolean;
    versionId?: string;
    role?: string;
    pinned: boolean;
    sizeBytes?: number;
    desiredReplicaCount?: number;
    persistentReplicaCount?: number;
  } {
    const meta = this.resolveMetaArg(objectId, namespace);
    if (!meta || meta.namespace !== namespace) return { status: 'not_found', localizedReady: false, pinned: false };
    const vid = meta.headVersionId;
    const policy = this.resolveStoragePolicy(namespace, meta.logicalPath, meta.storagePolicyOverride);
    const desiredReplicaCount = Number(policy.replicaCount ?? 0);
    const pl = this.db.raw
      .prepare('SELECT role, state FROM placement WHERE namespace = ? AND version_id = ? AND node_id = ?')
      .get(namespace, vid, this.nodeId) as { role: string; state: string } | undefined;
    const persistentReplicaCount = Number(
      (this.db.raw
        .prepare("SELECT COUNT(DISTINCT node_id) AS c FROM placement WHERE version_id = ? AND state = 'complete' AND role != 'cache'")
        .get(vid) as { c: number } | undefined)?.c ?? 0,
    );
    const pinned = this.isPinned(vid);
    let blobLocal = false;
    const v = this.getVersion(namespace, meta.objectId, vid);
    if (v) blobLocal = this.readLocalBlobForVersion(v, namespace) !== null;

    const role = pl?.role;
    const extra = { desiredReplicaCount, persistentReplicaCount };
    const ready = Boolean(pl && pl.state === 'complete' && (pinned || role === 'primary' || role === 'replica') && (meta.carrier !== 'blob' || blobLocal));
    if (ready) return { status: 'localized_ready', localizedReady: true, versionId: vid, role, pinned, sizeBytes: meta.sizeBytes, ...extra };
    if (pl?.state === 'complete' && (meta.carrier !== 'blob' || blobLocal)) {
      return { status: 'cached_unpinned', localizedReady: false, versionId: vid, role, pinned, sizeBytes: meta.sizeBytes, ...extra };
    }
    return { status: 'remote_unavailable', localizedReady: false, versionId: vid, role, pinned, sizeBytes: meta.sizeBytes, ...extra };
  }

  runSafeGC(opts?: { retentionDaysDefault?: number; now?: number; pinRetain?: boolean }): GcReport {
    const retentionDays = opts?.retentionDaysDefault ?? this.opts.defaultRetentionDays ?? 30;
    const windowMs = retentionDays * DAY_MS;
    const now = opts?.now ?? Date.now();

    const metas = (this.db.raw.prepare('SELECT meta_json FROM object_meta').all() as Array<{ meta_json: string }>).map(
      (r) => JSON.parse(r.meta_json) as PigObjectMeta,
    );
    const activeHeads = new Set<string>();
    const conflictAlts = new Set<string>();
    const metaByKey = new Map<string, PigObjectMeta>();
    for (const m of metas) {
      metaByKey.set(`${m.namespace}:${m.objectId}`, m);
      if (m.lifecycle !== 'deleted_tombstone' && m.headVersionId) activeHeads.add(m.headVersionId);
      if (m.lifecycle === 'deleted_tombstone') {
        // Non-expired tombstones are still in Manifest buckets -> their head is manifest-reachable.
        activeHeads.add(m.headVersionId);
      }
      for (const alt of m.conflictAlternatives ?? []) conflictAlts.add(alt);
    }
    const retainedSet = new Set(this.getRetainedVersionIds(undefined, { ...(opts?.pinRetain !== undefined ? { pinRetain: opts.pinRetain } : {}) }));

    const vRows = this.db.raw.prepare('SELECT version_id, object_id, namespace, version_json FROM object_versions').all() as Array<{
      version_id: string;
      object_id: string;
      namespace: string;
      version_json: string;
    }>;

    interface Candidate {
      versionId: string;
      namespace: string;
      hex: string | null;
      reasons: string[];
    }
    const keptReasons: Record<string, string[]> = {};
    const candidates: Candidate[] = [];

    const localOnlyPlRows = this.db.raw
      .prepare('SELECT namespace, version_id, updated_at FROM placement WHERE node_id = ?')
      .all(this.nodeId) as Array<{ namespace: string; version_id: string; updated_at: string }>;
    const seenVids = new Set<string>();

    for (const row of vRows) {
      const v = JSON.parse(row.version_json) as ObjectVersion;
      const meta = metaByKey.get(`${row.namespace}:${row.object_id}`);
      const reasons: string[] = [];
      const vid = v.versionId;
      if (seenVids.has(vid)) continue;
      seenVids.add(vid);
      const hex = this.blobHexForVersion(v);

      // Check local body presence.
      const vidVariants = [...new Set([vid, hex ? `sha256:${hex}` : vid].filter(Boolean))];
      const ph = vidVariants.map(() => '?').join(',');
      const localPl = this.db.raw
        .prepare(`SELECT role, state, updated_at FROM placement WHERE version_id IN (${ph}) AND node_id = ?`)
        .all(...vidVariants, this.nodeId) as Array<{ role: string; state: string; updated_at: string }>;
      const localFileExists = hex
        ? fs.existsSync(path.join(this.blobsDir, hex.slice(0, 2), hex))
        : false;
      if (localPl.length === 0 && !localFileExists) {
        continue; // nothing local to evict
      }

      // Condition 1: unreachable from current ManifestRoot heads AND older than retention window.
      if (activeHeads.has(vid)) reasons.push('head_in_current_manifest');
      const createdMs = Date.parse(v.createdAt) || 0;
      const plMs = localPl.length > 0 ? Date.parse(localPl[0].updated_at) || 0 : 0;
      const refMs = createdMs && plMs ? Math.min(createdMs, plMs) : createdMs || plMs || now;
      const ageMs = now - refMs;
      if (retentionDays > 0 && ageMs < windowMs) reasons.push('within_retention_window');

      // Condition 2: no valid ObjectPin (also respect retainedVersionIds from pinned backlinks).
      if (this.isPinned(vid, now) || retainedSet.has(vid)) reasons.push('pinned_or_retained');

      // Condition 3: not referenced by conflictAlternatives.
      if (conflictAlts.has(vid)) reasons.push('referenced_by_conflict_alternatives');

      // Condition 4: deletion tombstones must be older than 30 days (and tombstoned versions protected via 1/3).
      if (meta?.lifecycle === 'deleted_tombstone') {
        const aux = this.db.raw
          .prepare('SELECT deleted_at_ms FROM object_aux WHERE namespace = ? AND object_id = ?')
          .get(row.namespace, row.object_id) as { deleted_at_ms?: number | null } | undefined;
        const delMs = aux?.deleted_at_ms ?? createdMs;
        if (now - delMs < 30 * DAY_MS) reasons.push('tombstone_within_30_days');
      }

      // Condition 5: another persistent node complete replica OR local role is cache with another complete holder.
      const allPl = this.db.raw
        .prepare(`SELECT node_id, role, state FROM placement WHERE version_id IN (${ph})`)
        .all(...vidVariants) as Array<{ node_id: string; role: string; state: string }>;
      const otherCompleteAny = this.filterVerifiedRemotePlacements(allPl);
      const otherCompletePersistent = otherCompleteAny.filter((p) => p.role !== 'cache');
      const localRole = localPl[0]?.role;
      const fifthOk =
        otherCompletePersistent.length > 0 || (localRole === 'cache' && otherCompleteAny.length > 0);
      if (!fifthOk) reasons.push('unique_local_original_no_persistent_replica');

      const key = vid;
      if (reasons.length > 0) {
        if (!keptReasons[key]) keptReasons[key] = [];
        for (const r of reasons) if (!keptReasons[key].includes(r)) keptReasons[key].push(r);
      } else {
        candidates.push({ versionId: vid, namespace: row.namespace, hex, reasons: [] });
      }
    }

    // Also consider local cache blobs tracked only in placement/object_blobs (no object_versions row).
    for (const lp of localOnlyPlRows) {
      const vid = lp.version_id;
      if (seenVids.has(vid)) continue;
      seenVids.add(vid);
      const hex = vid.startsWith('sha256:') ? vid.slice(7).toLowerCase() : null;
      const reasons: string[] = [];
      const fileExists = hex ? fs.existsSync(path.join(this.blobsDir, hex.slice(0, 2), hex)) : false;
      if (!fileExists) continue;
      if (activeHeads.has(vid)) reasons.push('head_in_current_manifest');
      const ageMs = now - (Date.parse(lp.updated_at) || now);
      if (retentionDays > 0 && ageMs < windowMs) reasons.push('within_retention_window');
      if (this.isPinned(vid, now) || retainedSet.has(vid)) reasons.push('pinned_or_retained');
      if (conflictAlts.has(vid)) reasons.push('referenced_by_conflict_alternatives');
      const plRows = this.db.raw
        .prepare('SELECT node_id, role, state FROM placement WHERE version_id = ?')
        .all(vid) as Array<{ node_id: string; role: string; state: string }>;
      const localRole = plRows.find((p) => p.node_id === this.nodeId)?.role;
      const otherComplete = this.filterVerifiedRemotePlacements(plRows);
      const otherPersistent = otherComplete.filter((p) => p.role !== 'cache');
      if (!(otherPersistent.length > 0 || (localRole === 'cache' && otherComplete.length > 0))) {
        reasons.push('unique_local_original_no_persistent_replica');
      }
      if (reasons.length > 0) keptReasons[vid] = reasons;
      else candidates.push({ versionId: vid, namespace: lp.namespace, hex, reasons: [] });
    }

    // Never unlink a shared physical blob still referenced by a kept version.
    const candidateVids = new Set(candidates.map((c) => c.versionId));
    const keptHexes = new Set<string>();
    for (const row of vRows) {
      if (candidateVids.has(row.version_id)) continue;
      const v = JSON.parse(row.version_json) as ObjectVersion;
      const h = this.blobHexForVersion(v);
      if (h) keptHexes.add(h);
    }

    const deletedSet = new Set<string>();
    const deletedVersions: string[] = [];
    for (const c of candidates) {
      if (c.hex && keptHexes.has(c.hex)) {
        keptReasons[c.versionId] = ['blob_shared_with_retained_version'];
        continue;
      }
      this.runTx(() => {
        if (c.hex) {
          const file = path.join(this.blobsDir, c.hex.slice(0, 2), c.hex);
          try {
            fs.rmSync(file, { force: true });
          } catch {
            // ignore unlink errors
          }
        }
        this.db.raw.prepare('DELETE FROM placement WHERE version_id = ? AND node_id = ?').run(c.versionId, this.nodeId);
      });
      deletedVersions.push(c.versionId);
      deletedSet.add(c.versionId);
    }

    const keptVersions = Object.keys(keptReasons).filter((v) => !deletedSet.has(v));
    return { deletedVersions, keptVersions, keptReasons };
  }

  /** Filter remote placement rows to verified, online persistent holders (never count unverified/offline replicas). */
  private filterVerifiedRemotePlacements<T extends { node_id: string; state: string }>(rows: T[]): T[] {
    const onlineMap = this.getKv<Record<string, string>>('node_online_status') ?? {};
    return rows.filter(
      (p) =>
        p.node_id !== this.nodeId &&
        (p.state === 'complete' || p.state === 'verified') &&
        (onlineMap[p.node_id] === undefined || onlineMap[p.node_id] === 'online'),
    );
  }

  /** Mark a remote node's placement visibility (online/offline/unverified) used by GC safety checks. */
  setNodeOnlineStatus(nodeId: string, status: 'online' | 'offline' | 'unverified'): void {
    const cur = this.getKv<Record<string, string>>('node_online_status') ?? {};
    cur[nodeId] = status;
    this.setKv('node_online_status', cur);
  }

  // ---------------------------------------------------------------------------
  // Three-way merge (ADR-0031)
  // ---------------------------------------------------------------------------

  private findLca(ns: string, objectId: string, ours: string, theirs: string): string | null {
    const versions = this.listVersions(ns, objectId);
    const byId = new Map<string, ObjectVersion>();
    for (const v of versions) byId.set(v.versionId, v);
    const dist = (start: string): Map<string, number> => {
      const map = new Map<string, number>();
      if (!byId.has(start)) return map;
      map.set(start, 0);
      const queue = [start];
      while (queue.length > 0) {
        const cur = queue.shift()!;
        const d = map.get(cur)!;
        const p = byId.get(cur)?.parents ?? [];
        for (const par of p) {
          if (!byId.has(par)) continue;
          const prev = map.get(par);
          if (prev === undefined || d + 1 < prev) {
            map.set(par, d + 1);
            queue.push(par);
          }
        }
      }
      return map;
    };
    const dOurs = dist(ours);
    const dTheirs = dist(theirs);
    let best: string | null = null;
    let bestScore = Infinity;
    for (const [id, do_] of dOurs) {
      const dt = dTheirs.get(id);
      if (dt === undefined) continue;
      const score = do_ + dt;
      if (score < bestScore || (score === bestScore && best !== null && (dOurs.get(best) ?? 99) > do_)) {
        best = id;
        bestScore = score;
      }
    }
    return best;
  }

  private versionBlobOrEmpty(ns: string, v: ObjectVersion | null): Buffer {
    if (!v) return Buffer.from('', 'utf8');
    const buf = this.readLocalBlobForVersion(v, ns);
    if (buf) return buf;
    if (v.dataBase64) return Buffer.from(v.dataBase64, 'base64');
    return Buffer.from('', 'utf8');
  }

  mergeObject(
    objectId: string,
    oursVersionId: string,
    theirsVersionId: string,
    opts?: {
      namespace?: string;
      removedTags?: string[];
      tags?: string[];
      message?: string;
      baseVersionId?: string;
      onNotification?: (n: unknown) => void;
      caller?: unknown;
    },
  ): MergeResult {
    const meta = this.resolveMetaArg(objectId, opts?.namespace);
    if (!meta) throw pigError('PIG_NOT_FOUND', `Object not found: ${objectId}`);
    const ns = meta.namespace;
    const oursV = this.getVersion(ns, meta.objectId, oursVersionId);
    const theirsV = this.getVersion(ns, meta.objectId, theirsVersionId);
    if (!oursV || !theirsV) {
      throw pigError('PIG_NOT_FOUND', `mergeObject branch version missing: ours=${oursVersionId} theirs=${theirsVersionId}`, {
        oursFound: Boolean(oursV),
        theirsFound: Boolean(theirsV),
      });
    }
    const baseVersionId = opts?.baseVersionId ?? this.findLca(ns, meta.objectId, oursVersionId, theirsVersionId) ?? undefined;
    const baseV = baseVersionId ? this.getVersion(ns, meta.objectId, baseVersionId) : null;

    const oursDeleted = opts && (opts as { oursDeleted?: boolean }).oursDeleted !== undefined
      ? Boolean((opts as { oursDeleted?: boolean }).oursDeleted)
      : oursV.deleted === true;
    const theirsDeleted = opts && (opts as { theirsDeleted?: boolean }).theirsDeleted !== undefined
      ? Boolean((opts as { theirsDeleted?: boolean }).theirsDeleted)
      : theirsV.deleted === true;

    const principalId = principalFromActor(opts?.caller, this.defaultPrincipal);

    return this.runTx(() => {
      const freshMeta = this.getMeta(ns, meta.objectId)!;
      const nowIso = new Date().toISOString();
      const hlc = this.nowHlc();

      // Tags: add-wins union minus explicit removedTags.
      const baseTags = new Set(baseV?.tags ?? []);
      const removedTagsSet = new Set<string>([
        ...(opts?.removedTags ?? []),
        ...(oursV.removedTags ?? []),
        ...(theirsV.removedTags ?? []),
      ]);
      // Add-wins: explicit additions on either side survive implicit base diff; explicit removedTags subtract from union.
      const tagUnion = new Set<string>([
        ...(freshMeta.tags ?? []),
        ...(oursV.tags ?? [...baseTags]),
        ...(theirsV.tags ?? [...baseTags]),
      ]);
      for (const t of removedTagsSet) tagUnion.delete(t);
      for (const t of opts?.tags ?? []) tagUnion.add(t);

      let headVersionId = '';
      let mergedPayloadRef: ObjectVersion['payloadRef'];
      let mergedData: Buffer | undefined;
      let sizeBytes = 0;
      let mimeType = freshMeta.mimeType;
      let conflictStatus: 'clean' | 'conflicted' = 'clean';
      let conflictAlternatives: string[] | undefined;
      let mergeConflicts: MergeConflict[] = [];
      let lifecycle: Lifecycle = 'active';
      let message = opts?.message ?? 'three-way merge';
      const extraTags: string[] = [];
      const notifications: unknown[] = [];

      if (oursDeleted && theirsDeleted) {
        lifecycle = 'deleted_tombstone';
        conflictStatus = 'clean';
        mergedPayloadRef = oursV.payloadRef;
        headVersionId = `sha256:${pureSha256(canonicalJsonStringify({ tombstoneMerge: true, ours: oursVersionId, theirs: theirsVersionId, parents: [oursVersionId, theirsVersionId] }))}`;
        sizeBytes = 0;
        message = 'both branches deleted (tombstone kept)';
      } else if (oursDeleted !== theirsDeleted) {
        // Deletion vs modification: modification wins (never silently lose data).
        const modV = oursDeleted ? theirsV : oursV;
        lifecycle = 'active';
        conflictStatus = 'clean';
        mergedPayloadRef = modV.payloadRef;
        mergedData = this.readLocalBlobForVersion(modV, ns) ?? undefined;
        sizeBytes = modV.sizeBytes ?? freshMeta.sizeBytes;
        mimeType = modV.mimeType ?? freshMeta.mimeType;
        extraTags.push('resurrected_from_delete_conflict');
        headVersionId = `sha256:${pureSha256(canonicalJsonStringify({ resurrect: true, ours: oursVersionId, theirs: theirsVersionId, modPayload: modV.payloadRef }))}`;
        message = 'resurrected_from_delete_conflict: modification wins over concurrent delete';
        notifications.push({
          type: 'ObjectResurrectedFromDeleteConflict',
          namespace: ns,
          objectId: freshMeta.objectId,
          versionId: headVersionId,
          deletedBranch: oursDeleted ? oursVersionId : theirsVersionId,
          survivingBranch: modV.versionId,
        });
      } else if (freshMeta.carrier === 'record_set') {
        // record_set: never merge SQLite files; hand conflict to domain memory_ops/task_ops.
        mergedPayloadRef = oursV.payloadRef;
        sizeBytes = oursV.sizeBytes ?? freshMeta.sizeBytes;
        headVersionId = `sha256:${pureSha256(canonicalJsonStringify({ recordMerge: true, ours: oursVersionId, theirs: theirsVersionId }))}`;
        conflictStatus = 'conflicted';
        conflictAlternatives = [oursVersionId, theirsVersionId];
      } else if (
        (() => {
          const m = freshMeta.mimeType.split(';')[0].trim().toLowerCase();
          return m === 'text/plain' || m === 'text/markdown';
        })()
      ) {
        const baseText = this.versionBlobOrEmpty(ns, baseV).toString('utf8');
        const oursText = this.versionBlobOrEmpty(ns, oursV).toString('utf8');
        const theirsText = this.versionBlobOrEmpty(ns, theirsV).toString('utf8');
        const merged = mergeText3(baseText, oursText, theirsText);
        mergedData = Buffer.from(merged.text, 'utf8');
        const b = this.putBlob(mergedData, { mimeType, namespace: ns });
        headVersionId = b.versionId;
        mergedPayloadRef = b.versionId;
        sizeBytes = b.sizeBytes;
        conflictStatus = merged.hasConflicts ? 'conflicted' : 'clean';
        if (merged.hasConflicts) conflictAlternatives = [oursVersionId, theirsVersionId];
      } else if (freshMeta.mimeType === 'application/json' || freshMeta.mimeType.endsWith('+json')) {
        try {
          const baseJson = JSON.parse(this.versionBlobOrEmpty(ns, baseV).toString('utf8') || 'null');
          const oursJson = JSON.parse(this.versionBlobOrEmpty(ns, oursV).toString('utf8') || 'null');
          const theirsJson = JSON.parse(this.versionBlobOrEmpty(ns, theirsV).toString('utf8') || 'null');
          const merged = mergeJson3(baseJson, oursJson, theirsJson);
          mergeConflicts = merged.mergeConflicts;
          mergedData = Buffer.from(JSON.stringify(merged.value, null, 2), 'utf8');
          const b = this.putBlob(mergedData, { mimeType, namespace: ns });
          headVersionId = b.versionId;
          mergedPayloadRef = b.versionId;
          sizeBytes = b.sizeBytes;
          conflictStatus = mergeConflicts.length > 0 ? 'conflicted' : 'clean';
          if (mergeConflicts.length > 0) conflictAlternatives = [oursVersionId, theirsVersionId];
        } catch {
          mergedData = this.readLocalBlobForVersion(oursV, ns) ?? undefined;
          mergedPayloadRef = oursV.payloadRef;
          headVersionId = oursVersionId;
          conflictStatus = 'conflicted';
          conflictAlternatives = [oursVersionId, theirsVersionId];
        }
      } else {
        // Binary / rich media: do not auto-merge content. Head points to ours candidate; both pure branches pinned & retained.
        mergedData = this.readLocalBlobForVersion(oursV, ns) ?? undefined;
        mergedPayloadRef = oursV.payloadRef;
        sizeBytes = oursV.sizeBytes ?? freshMeta.sizeBytes;
        headVersionId = `sha256:${pureSha256(canonicalJsonStringify({ binaryMerge: true, ours: oursVersionId, theirs: theirsVersionId }))}`;
        conflictStatus = 'conflicted';
        conflictAlternatives = [oursVersionId, theirsVersionId];
      }

      for (const t of extraTags) tagUnion.add(t);
      const mergedTags = [...tagUnion];

      const version: ObjectVersion = {
        versionId: headVersionId,
        objectId: freshMeta.objectId,
        parents: [oursVersionId, theirsVersionId],
        payloadRef: mergedPayloadRef,
        createdBy: { nodeId: this.nodeId, principalId },
        createdAt: nowIso,
        hlc,
        message,
        ...(sizeBytes !== undefined ? { sizeBytes } : {}),
        mimeType,
        tags: mergedTags,
        removedTags: [...removedTagsSet],
        deleted: lifecycle === 'deleted_tombstone',
        ...(mergeConflicts.length > 0 ? { mergeConflicts } : {}),
      };

      const nextMeta: PigObjectMeta = {
        ...freshMeta,
        headVersionId,
        mimeType,
        sizeBytes: sizeBytes ?? freshMeta.sizeBytes,
        conflictStatus,
        ...(conflictAlternatives ? { conflictAlternatives } : {}),
        tags: mergedTags,
        lifecycle,
        updatedAtHlc: hlc,
      };
      if (!conflictAlternatives) nextMeta.conflictAlternatives = undefined;

      this.saveMetaTx(nextMeta);
      this.saveVersionTx(version, ns);
      this.saveObjectAclAux(ns, freshMeta.objectId, undefined, {
        removedTags: [...removedTagsSet],
        deletedAtMs: lifecycle === 'deleted_tombstone' ? Date.now() : null,
        mergeConflicts,
      });

      // Pin both pure conflict branches so GC can never collect them while unresolved.
      if (conflictStatus === 'conflicted') {
        for (const altVid of [oursVersionId, theirsVersionId]) {
          this.pin(altVid, {
            holderTaskId: 'conflict-preserve',
            ttlMs: LONG_PIN_TTL_MS,
            namespace: ns,
          });
        }
        // Ensure pure blobs remain locally retrievable by versionId lookup (placement already primary).
      }

      this.db.raw.prepare('DELETE FROM backlinks WHERE from_namespace = ? AND from_object_id = ?').run(ns, freshMeta.objectId);
      if (mergedData && isTextMime(mimeType)) {
        this.refreshBacklinksFromText(ns, freshMeta.objectId, headVersionId, mergedData.toString('utf8'));
      }

      this.commitManifestIfAuthority(ns);
      for (const n of notifications) {
        this.emitEvent('ObjectResurrectedFromDeleteConflict', n);
        try {
          opts?.onNotification?.(n);
          (this.opts as any).onNotification?.(n);
        } catch {
          // ignore callback errors
        }
      }

      // Refresh derived index (search read-time filters conflicted by default; clean resolutions become searchable immediately).
      try {
        if (lifecycle === 'active') this.searchIndex.indexObject(freshMeta.objectId, ns);
      } catch {
        // ignore derived index errors
      }

      return {
        versionId: headVersionId,
        headVersionId,
        ...(baseVersionId ? { baseVersionId } : {}),
        version,
        meta: nextMeta,
        conflictStatus,
        ...(conflictAlternatives ? { conflictAlternatives } : {}),
        mergeConflicts,
        conflicts: mergeConflicts,
        hasConflicts: conflictStatus === 'conflicted',
        ...(mergedData !== undefined ? { data: mergedData } : {}),
      };
    });
  }

  // ---------------------------------------------------------------------------
  // Cross-node synchronization landing (HTTP sync protocol in ./sync.ts)
  // ---------------------------------------------------------------------------

  /**
   * Land a synced object package locally while preserving version DAG and idempotency:
   * - verifies and imports inline blobs (sha256 checked via importBlob)
   * - stores missing versions without clobbering existing version records
   * - fast-forwards when remote head strictly descends from local head
   * - runs three-way mergeObject (preserving conflict alternatives) on divergent heads
   */
  getNamespaceEpochInfo(ns: string): {
    epoch: number;
    manifestCommitSeq: number;
    authoritativeNodeId: string;
    acl: NamespaceAclConfig;
    storagePolicy: StoragePolicySpec;
  } {
    const row = this.getNsRow(ns);
    return {
      epoch: Number(row?.epoch ?? 1),
      manifestCommitSeq: Number(row?.manifest_commit_seq ?? 0),
      authoritativeNodeId: String(row?.authoritative_node_id ?? this.nodeId),
      acl: this.getNsAcl(ns),
      storagePolicy: this.getNamespaceStoragePolicy(ns),
    };
  }

  listObjectPlacements(ns: string, objectId: string): PlacementSyncInfo[] {
    const versions = this.listVersions(ns, objectId).map((v) => v.versionId);
    if (versions.length === 0) return [];
    const rows = this.db.raw
      .prepare(`SELECT namespace, version_id, node_id, role, state, updated_at FROM placement WHERE namespace = ?`)
      .all(ns) as Array<{ namespace: string; version_id: string; node_id: string; role: string; state: string; updated_at: string }>;
    const vset = new Set(versions);
    return rows
      .filter((r) => vset.has(r.version_id))
      .map((r) => ({ versionId: r.version_id, nodeId: r.node_id, role: r.role, state: r.state, updatedAt: r.updated_at }));
  }

  isAncestorVersion(ns: string, objectId: string, anc: string, desc: string): boolean {
    if (anc === desc) return true;
    const byId = new Map<string, ObjectVersion>();
    for (const v of this.listVersions(ns, objectId)) byId.set(v.versionId, v);
    const seen = new Set<string>();
    const queue = [desc];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const p of byId.get(cur)?.parents ?? []) {
        if (p === anc) return true;
        if (!seen.has(p)) queue.push(p);
      }
    }
    return false;
  }

  private sanitizeSyncedAcl(ns: string, spec: ObjectAclSpec): ObjectAclSpec {
    const nsRead = this.getEffectiveNsReadPrincipals(ns);
    const nsWrite = this.getEffectiveNsWritePrincipals(ns);
    const out: ObjectAclSpec = { ...spec };
    if (Array.isArray(out.allowedPrincipals)) {
      out.allowedPrincipals = nsRead.publicRead
        ? out.allowedPrincipals.filter((p) => String(p) !== '*')
        : out.allowedPrincipals.map(String).filter((p) => nsRead.principals.has(p));
    }
    if (Array.isArray(out.readPrincipals)) {
      out.readPrincipals = nsRead.publicRead
        ? out.readPrincipals.map(String)
        : out.readPrincipals.map(String).filter((p) => nsRead.principals.has(p));
    }
    if (Array.isArray(out.writePrincipals)) {
      out.writePrincipals = out.writePrincipals.map(String).filter((p) => nsWrite.has(p));
    }
    out.isPublic = Boolean((spec.isPublic || spec.publicRead) && nsRead.publicRead);
    out.publicRead = out.isPublic;
    return out;
  }

  private persistObjectAclSpecTx(ns: string, objectId: string, spec: ObjectAclSpec | null, meta: PigObjectMeta): void {
    const gKey = `${ns}/${objectId}`;
    if (spec === null) {
      meta.aclOverrideRef = undefined;
      this.saveObjectAclAux(ns, objectId, null);
      this.db.raw.prepare('DELETE FROM object_grants WHERE object_key = ?').run(gKey);
      return;
    }
    const clean = this.sanitizeSyncedAcl(ns, spec);
    this.db.raw
      .prepare('INSERT OR REPLACE INTO object_grants(object_key, allow_principals_json, is_public) VALUES (?, ?, ?)')
      .run(gKey, JSON.stringify(clean.allowedPrincipals ?? clean.readPrincipals ?? []), clean.isPublic || clean.publicRead ? 1 : 0);
    meta.aclOverrideRef = gKey;
    this.saveObjectAclAux(ns, objectId, clean);
  }

  /** Land metadata + version DAG (+ placement + ACL) without requiring blobs to be present locally (Meta-first). */
  landSyncedMetadataOnly(input: {
    namespace: string;
    meta: PigObjectMeta;
    versions: ObjectVersion[];
    acl?: ObjectAclSpec | null;
    placements?: PlacementSyncInfo[];
    authoritativeNodeId?: string;
    baseEpoch?: number;
    baseManifestCommitSeq?: number;
    epoch?: number;
    manifestRoot?: ManifestRoot;
    authorityCert?: AuthorityTransferCert;
    publicKeyPem?: string;
  }): SyncApplyResult {
    return this.applySyncedObject({ ...input, deferMerge: true, deferCommit: true });
  }

  applySyncedObject(input: {
    namespace: string;
    meta: PigObjectMeta;
    versions: ObjectVersion[];
    blobsBase64?: Record<string, string>;
    authoritativeNodeId?: string;
    acl?: ObjectAclSpec | null;
    placements?: PlacementSyncInfo[];
    baseEpoch?: number;
    baseManifestCommitSeq?: number;
    epoch?: number;
    sourceNodeId?: string;
    authorityCert?: AuthorityTransferCert;
    manifestRoot?: ManifestRoot;
    publicKeyPem?: string;
    deferMerge?: boolean;
    deferCommit?: boolean;
  }): SyncApplyResult {
    const ns = input.meta?.namespace || input.namespace;
    if (!ns || !input.meta?.objectId) {
      throw pigError('PIG_INVALID_ARGUMENT', 'applySyncedObject requires namespace and meta.objectId');
    }
    const objectId = input.meta.objectId;
    const versions = Array.isArray(input.versions) ? input.versions : [];

    // Epoch fencing BEFORE any blob/meta write: stale-epoch pushes never land or advance state.
    if (!this.getNsRow(ns)) {
      this.ensureNamespace(ns, { authoritativeNodeId: input.authoritativeNodeId ?? this.nodeId });
    }
    const nsRowBefore = this.getNsRow(ns)!;
    const currentEpoch = Number(nsRowBefore.epoch ?? 1);
    const writerEpoch = input.baseEpoch ?? input.epoch;
    if (writerEpoch !== undefined && Number(writerEpoch) < currentEpoch) {
      throw pigError('PIG_PRECONDITION_FAILED', `Synced package epoch ${writerEpoch} is behind current namespace epoch ${currentEpoch} (fencing)`, {
        reason: 'stale_epoch',
        currentEpoch,
        baseEpoch: Number(writerEpoch),
        epoch: Number(writerEpoch),
      });
    }
    const higherEpochCandidate = input.manifestRoot?.epoch ?? input.authorityCert?.newEpoch ?? (input.epoch !== undefined && input.epoch > currentEpoch ? input.epoch : undefined);
    if (higherEpochCandidate !== undefined && Number(higherEpochCandidate) > currentEpoch) {
      const nextAuth =
        input.manifestRoot?.createdByAuthority ??
        input.authorityCert?.newAuthorityNodeId ??
        (input.authoritativeNodeId && input.authoritativeNodeId !== nsRowBefore.authoritative_node_id ? input.authoritativeNodeId : undefined) ??
        this.getAuthoritativeNodeId(ns);
      const remoteHeads: Record<string, string> = {};
      for (const m of this.getAllActiveMetas(ns)) remoteHeads[m.objectId] = m.headVersionId;
      this.applyHigherEpochAuthority({
        namespace: ns,
        epoch: Number(higherEpochCandidate),
        authoritativeNodeId: nextAuth === nsRowBefore.authoritative_node_id && input.authorityCert?.newAuthorityNodeId ? input.authorityCert.newAuthorityNodeId : nextAuth,
        ...(input.authorityCert ? { authorityCert: input.authorityCert } : {}),
        ...(input.manifestRoot ? { manifestRoot: input.manifestRoot } : {}),
        ...(input.publicKeyPem ? { publicKeyPem: input.publicKeyPem } : {}),
        remoteHeads,
      });
    }

    if (input.blobsBase64 && typeof input.blobsBase64 === 'object') {
      for (const [rawHex, b64] of Object.entries(input.blobsBase64)) {
        const hex = String(rawHex).replace(/^sha256:/i, '').toLowerCase();
        if (!/^[0-9a-f]{64}$/.test(hex) || typeof b64 !== 'string') continue;
        const buf = Buffer.from(b64, 'base64');
        this.importBlob(buf, { expectedHash: hex, namespace: ns, mimeType: input.meta.mimeType, role: 'replica' });
      }
    }

    const status: SyncApplyResult['status'] = this.runTx((): SyncApplyResult['status'] => {
      this.ensureNamespace(ns, { authoritativeNodeId: input.authoritativeNodeId ?? this.getAuthoritativeNodeId(ns) });
      let insertedVersions = 0;
      for (const v of versions) {
        if (!v || !v.versionId) continue;
        const versionRow: ObjectVersion = { ...v, objectId, parents: Array.isArray(v.parents) ? v.parents : [] };
        if (!this.getVersion(ns, objectId, versionRow.versionId)) {
          this.saveVersionTx(versionRow, ns);
          insertedVersions++;
        }
        const hex = this.blobHexForVersion(versionRow);
        const filePath = hex ? path.join(this.blobsDir, hex.slice(0, 2), hex) : '';
        if (hex && filePath && fs.existsSync(filePath)) {
          const curPl = this.db.raw
            .prepare('SELECT role, state FROM placement WHERE namespace = ? AND version_id = ? AND node_id = ?')
            .get(ns, versionRow.versionId, this.nodeId) as { role?: string; state?: string } | undefined;
          this.upsertLocalPlacement(ns, versionRow.versionId, curPl?.role ?? 'replica', curPl?.state === 'corrupt' ? 'corrupt' : 'complete');
        }
      }

      // Land remote Placement Registry rows for their respective nodeIds (do not clobber local complete rows).
      if (Array.isArray(input.placements)) {
        for (const p of input.placements) {
          if (!p || !p.versionId || !p.nodeId) continue;
          if (p.nodeId === this.nodeId) continue;
          this.db.raw
            .prepare('INSERT OR REPLACE INTO placement(namespace, version_id, node_id, role, state, updated_at) VALUES (?, ?, ?, ?, ?, ?)')
            .run(ns, p.versionId, p.nodeId, p.role ?? 'replica', p.state ?? 'complete', p.updatedAt ?? new Date().toISOString());
        }
      }

      // Only apply a concrete ACL spec (never clear local override on null/undefined from peer).
      const aclSpec: ObjectAclSpec | null = isPlainObj(input.acl) ? (input.acl as ObjectAclSpec) : null;
      const aclProvided = aclSpec !== null;
      const localMeta = this.getMeta(ns, objectId);
      if (!localMeta) {
        const desiredPath = input.meta.logicalPath || `/${objectId}`;
        const owner = this.resolvePath(ns, desiredPath);
        const logicalPath = owner && owner !== objectId ? this.uniqueLogicalPath(ns, desiredPath).logicalPath : desiredPath;
        const cleanMeta: PigObjectMeta = { ...input.meta, namespace: ns, logicalPath };
        if (aclSpec) {
          this.persistObjectAclSpecTx(ns, objectId, aclSpec, cleanMeta);
          this.saveObjectAclAux(ns, objectId, undefined, { removedTags: [], deletedAtMs: cleanMeta.lifecycle === 'deleted_tombstone' ? Date.now() : null, mergeConflicts: [] });
        } else {
          if (cleanMeta.aclOverrideRef) {
            const g = this.db.raw.prepare('SELECT 1 AS x FROM object_grants WHERE object_key = ?').get(cleanMeta.aclOverrideRef);
            if (!g) delete cleanMeta.aclOverrideRef;
          }
          this.saveObjectAclAux(ns, objectId, null, { removedTags: [], deletedAtMs: cleanMeta.lifecycle === 'deleted_tombstone' ? Date.now() : null, mergeConflicts: [] });
        }
        this.saveMetaTx(cleanMeta);
        if (!input.deferCommit) this.commitManifestIfAuthority(ns);
        return 'inserted';
      }

      const localHead = localMeta.headVersionId;
      const remoteHead = input.meta.headVersionId || cleanHeadFallback(versions);
      if (!remoteHead || localHead === remoteHead) {
        if (aclSpec) {
          const updatedMeta: PigObjectMeta = { ...localMeta };
          this.persistObjectAclSpecTx(ns, objectId, aclSpec, updatedMeta);
          updatedMeta.updatedAtHlc = this.nowHlc();
          this.saveMetaTx(updatedMeta);
        }
        if (!input.deferCommit && (insertedVersions > 0 || aclProvided)) this.commitManifestIfAuthority(ns);
        return 'noop';
      }

      const byId = new Map<string, ObjectVersion>();
      for (const v of this.listVersions(ns, objectId)) byId.set(v.versionId, v);
      const isAncestor = (anc: string, desc: string): boolean => {
        if (anc === desc) return true;
        const seen = new Set<string>();
        const queue = [desc];
        while (queue.length > 0) {
          const cur = queue.shift()!;
          if (seen.has(cur)) continue;
          seen.add(cur);
          const parents = byId.get(cur)?.parents ?? [];
          for (const p of parents) {
            if (p === anc) return true;
            if (!seen.has(p)) queue.push(p);
          }
        }
        return false;
      };

      if (isAncestor(remoteHead, localHead)) {
        if (aclSpec) {
          const updatedMeta: PigObjectMeta = { ...localMeta };
          this.persistObjectAclSpecTx(ns, objectId, aclSpec, updatedMeta);
          updatedMeta.updatedAtHlc = this.nowHlc();
          this.saveMetaTx(updatedMeta);
          if (!input.deferCommit) this.commitManifestIfAuthority(ns);
        }
        return 'local_ahead';
      }

      if (isAncestor(localHead, remoteHead) && byId.has(remoteHead)) {
        const nextMeta: PigObjectMeta = {
          ...localMeta,
          headVersionId: remoteHead,
          sizeBytes: input.meta.sizeBytes ?? localMeta.sizeBytes,
          mimeType: input.meta.mimeType ?? localMeta.mimeType,
          lifecycle: input.meta.lifecycle ?? localMeta.lifecycle,
          conflictStatus: input.meta.conflictStatus ?? 'clean',
          ...(input.meta.conflictAlternatives ? { conflictAlternatives: input.meta.conflictAlternatives } : {}),
          tags: input.meta.tags ?? localMeta.tags,
          updatedAtHlc: this.nowHlc(),
        };
        if (aclSpec) {
          this.persistObjectAclSpecTx(ns, objectId, aclSpec, nextMeta);
        } else if (input.meta.aclOverrideRef) {
          const g = this.db.raw.prepare('SELECT 1 AS x FROM object_grants WHERE object_key = ?').get(input.meta.aclOverrideRef);
          if (!g) nextMeta.aclOverrideRef = undefined;
        }
        if (!nextMeta.conflictAlternatives) nextMeta.conflictAlternatives = undefined;
        this.saveMetaTx(nextMeta);
        if (!input.deferCommit) this.commitManifestIfAuthority(ns);
        return 'fast_forwarded';
      }

      if (!byId.has(remoteHead)) {
        return 'noop';
      }
      if (input.deferMerge) {
        return 'local_ahead';
      }
      const merged = this.mergeObject(objectId, localHead, remoteHead, {
        namespace: ns,
        message: 'data-core sync three-way merge',
      });
      if (aclSpec) {
        const m = this.getMeta(ns, objectId)!;
        this.persistObjectAclSpecTx(ns, objectId, aclSpec, m);
        this.saveMetaTx(m);
        if (!input.deferCommit) this.commitManifestIfAuthority(ns);
      }
      return merged.conflictStatus === 'conflicted' ? 'conflicted' : 'merged';
    });

    try {
      const m = this.getMeta(ns, objectId);
      if (m && m.lifecycle === 'active') this.searchIndex.indexObject(objectId, ns);
    } catch {
      // derived index only
    }
    const finalMeta = this.getMeta(ns, objectId);
    return {
      namespace: ns,
      objectId,
      status,
      conflicted: status === 'conflicted' || finalMeta?.conflictStatus === 'conflicted',
      headVersionId: finalMeta?.headVersionId ?? input.meta.headVersionId,
    };
  }

  /** Pull/push namespace objects, versions and CAS blobs with a peer over real HTTP. */
  async syncWithPeer(peerBaseUrl: string, opts: SyncWithPeerOptions): Promise<SyncWithPeerResult> {
    return runDataSync(this, peerBaseUrl, opts);
  }

  // ---------------------------------------------------------------------------
  // Search Index & real-time ACL verified search
  // ---------------------------------------------------------------------------

  indexObject(
    target: string | PigObjectMeta | { namespace: string; objectId: string },
    opts?: string | { namespace?: string; embeddingModelId?: string },
  ): { indexed: boolean; versionId?: string; chunks?: number; pending?: boolean; conflicted?: boolean } {
    const namespace = typeof opts === 'string' ? opts : opts?.namespace;
    let objectId: string;
    if (typeof target === 'string') objectId = target;
    else objectId = target.objectId;
    return this.searchIndex.indexObject(objectId, namespace, {
      ...(typeof opts === 'object' && opts?.embeddingModelId ? { embeddingModelId: opts.embeddingModelId } : {}),
    });
  }

  rebuildIndex(opts?: {
    embeddingModelId?: string;
    namespace?: string;
    batchSize?: number;
    resume?: boolean;
    stopAfterBatches?: number;
  }) {
    return this.searchIndex.rebuildIndex(opts);
  }

  getIndexStatus() {
    return this.searchIndex.getStatus();
  }

  async flushPendingEmbeddings(): Promise<void> {
    return this.searchIndex.flushPendingEmbeddings();
  }

  async flushIndexWrites(): Promise<void> {
    return this.searchIndex.flushPendingEmbeddings();
  }

  search(opts: {
    namespace?: string;
    query?: string;
    text?: string;
    limit?: number;
    caller?: unknown;
    embedding?: Float32Array | number[];
    embeddingModelId?: string;
    includeStale?: boolean;
    includeConflicted?: boolean;
    requireCaller?: boolean;
  }): SearchHit[] {
    const query = opts?.query ?? opts?.text ?? '';
    return this.searchIndex.search({ ...opts, query });
  }

  private getAllActiveMetas(namespace?: string): PigObjectMeta[] {
    const rows = (namespace
      ? this.db.raw.prepare('SELECT meta_json FROM object_meta WHERE namespace = ? ORDER BY object_id ASC').all(namespace)
      : this.db.raw.prepare('SELECT meta_json FROM object_meta ORDER BY namespace ASC, object_id ASC').all()) as Array<{ meta_json: string }>;
    return rows.map((r) => JSON.parse(r.meta_json) as PigObjectMeta).filter((m) => m.lifecycle === 'active');
  }

  private listActiveObjectsPage(namespace: string, cursor: string | null, limit: number): PigObjectMeta[] {
    const rows = (cursor === null
      ? this.db.raw.prepare('SELECT meta_json FROM object_meta WHERE namespace = ? AND object_id > ? ORDER BY object_id ASC LIMIT ?').all(namespace, '', limit)
      : this.db.raw
          .prepare('SELECT meta_json FROM object_meta WHERE namespace = ? AND object_id > ? ORDER BY object_id ASC LIMIT ?')
          .all(namespace, cursor, limit)) as Array<{ meta_json: string }>;
    return rows.map((r) => JSON.parse(r.meta_json) as PigObjectMeta).filter((m) => m.lifecycle === 'active');
  }

  private getIndexableText(meta: PigObjectMeta): { text: string | null; pendingFetch: boolean } {
    const title = meta.attrs && typeof meta.attrs.title === 'string' ? (meta.attrs.title as string) : '';
    const metaText = [meta.logicalPath, title, ...(meta.tags ?? [])].filter(Boolean).join(' ');
    if (meta.lifecycle !== 'active') return { text: null, pendingFetch: false };

    const v = this.getVersion(meta.namespace, meta.objectId, meta.headVersionId);
    if (meta.carrier === 'record_set') {
      let recText = '';
      try {
        const pr = v?.payloadRef as RecordPayloadRef | undefined;
        const rec = pr && this.opts.recordResolver ? this.opts.recordResolver(pr) : (pr ?? v?.payloadRef);
        recText = JSON.stringify(rec) ?? '';
      } catch {
        recText = v ? JSON.stringify(v.payloadRef) : '';
      }
      return { text: `${metaText} ${recText}`.trim(), pendingFetch: false };
    }
    if (isTextMime(meta.mimeType) || meta.kind === 'note' || meta.kind === 'document') {
      if (v) {
        try {
          const buf = this.readLocalBlobForVersion(v, meta.namespace);
          if (buf) return { text: `${metaText}\n${buf.toString('utf8')}`, pendingFetch: false };
        } catch {
          return { text: null, pendingFetch: true };
        }
      }
      // If blob is genuinely absent on disk (and not a zero-byte metadata external_link), report pending fetch honestly.
      if (meta.kind === 'external_link' || meta.sizeBytes === 0) return { text: metaText, pendingFetch: false };
      return { text: null, pendingFetch: true };
    }
    return { text: metaText, pendingFetch: false };
  }
}

function cleanHeadFallback(versions: ObjectVersion[]): string {
  return versions.length > 0 ? versions[versions.length - 1].versionId : '';
}

function toRefPinned(ref: string): boolean {
  try {
    return parseObjectRef(ref).pinned;
  } catch {
    return false;
  }
}
