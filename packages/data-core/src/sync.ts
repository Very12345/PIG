/**
 * Cross-node DataCore HTTP synchronization protocol.
 *
 * Endpoints served by createSyncHttpHandler(dataCore, opts?):
 *   GET  /v1/data/sync/manifest?ns=...            (Merkle summary; supports metaOnly=1)
 *   GET  /v1/data/sync/object?ns=...&objectId=... (metadata + version DAG + ACL + placements)
 *   GET  /v1/data/sync/blob?hash=...              (JSON base64; client also accepts octet-stream)
 *   POST /v1/data/sync/propose                    (object packages or manifest proposal)
 *
 * Client: DataCore.syncWithPeer(peerBaseUrl, opts) or new DataSyncClient(core).syncWithPeer(...).
 */
import fs from 'node:fs';
import path from 'node:path';
import { PigException } from '@pig/contract';
import { computeBucketHash, computeManifestRootHash } from './core.js';
import { bucketIndex } from './refs.js';
import type { DataCore } from './core.js';
import type {
  AuthorityTransferCert,
  AuthorizeSyncFn,
  ManifestRoot,
  NamespaceAclConfig,
  ObjectAclSpec,
  ObjectVersion,
  PigObjectMeta,
  PlacementSyncInfo,
  StoragePolicySpec,
} from './types.js';

export interface SyncWithPeerOptions {
  namespace: string;
  mode?: 'pull' | 'push' | 'both';
  timeoutMs?: number;
  /** Separate timeout for individual blob downloads (defaults to timeoutMs) so Meta-first never blocks on huge blobs. */
  blobTimeoutMs?: number;
  fetchImpl?: typeof fetch;
  /** Outbound auth header hook (Wave 2 NodeRuntime passes signRemoteRequest). */
  getAuthHeaders?: (method: string, urlPath: string, bodyObj?: unknown) => Record<string, string>;
  /** Pull historical (non-head) version blobs as well. Default false (only head blobs are pulled). */
  includeHistoryBlobs?: boolean;
  /** Explicit caller principal carried to peer for ACL verification. */
  principal?: string;
  /** Prefer binary chunked Range streaming into `.part` with resume (default true; falls back to JSON base64 for older peers). */
  streamBlobs?: boolean;
  /** Chunk size in bytes for resumable `.part` streaming blob pulls (default 256 KiB). */
  blobChunkBytes?: number;
  /** Opt-in 256-bucket hash incremental manifest pull: fetch only changed-bucket entries over HTTP and skip unchanged buckets. */
  incrementalBuckets?: boolean;
}

export interface PendingBlobInfo {
  objectId: string;
  versionId: string;
  sha256Hex: string;
  error?: string;
}

export interface SyncWithPeerResult {
  namespace: string;
  pulledObjects: number;
  pulledBlobs: number;
  pushedObjects: number;
  conflicts: number;
  authoritativeNodeId: string;
  manifestRoot: ManifestRoot | null;
  conflictObjectIds: string[];
  /** Meta-first deferred / failed blob fetches (metadata already visible locally). */
  pendingBlobs?: PendingBlobInfo[];
  metaStagedObjects?: number;
  incrementalSync?: IncrementalBucketSyncStats;
}

export interface IncrementalBucketSyncStats {
  used: boolean;
  skippedBuckets: number;
  fetchedBuckets: number;
  skippedObjects: number;
  fetchedBucketObjects: number;
  manifestResponseBytes: number;
  fullManifestBaselineObjects: number;
  fallbackReason?: string;
}

export interface SyncObjectPackage {
  namespace: string;
  meta: PigObjectMeta;
  versions: ObjectVersion[];
  blobsBase64?: Record<string, string>;
  authoritativeNodeId?: string;
  baseManifestCommitSeq?: number;
  baseEpoch?: number;
  sourceNodeId?: string;
  acl?: ObjectAclSpec | null;
  placements?: PlacementSyncInfo[];
}

export interface SyncApplyResult {
  namespace: string;
  objectId: string;
  status: 'inserted' | 'fast_forwarded' | 'merged' | 'conflicted' | 'noop' | 'local_ahead';
  conflicted: boolean;
  headVersionId: string;
}

export interface SyncManifestObjectEntry {
  objectId: string;
  headVersionId: string;
  meta: PigObjectMeta;
  versionIds: string[];
  acl?: ObjectAclSpec | null;
}

export interface SyncManifestSummary {
  namespace: string;
  exists: boolean;
  nodeId: string;
  authoritativeNodeId: string;
  epoch: number;
  manifestCommitSeq: number;
  manifestRoot: ManifestRoot | null;
  bucketHashes?: string[];
  objects: SyncManifestObjectEntry[];
  nsAcl?: NamespaceAclConfig;
  storagePolicy?: StoragePolicySpec;
  authorityPublicKeyPem?: string;
  authorityCert?: AuthorityTransferCert | null;
  metaOnly?: boolean;
  aclFiltered?: boolean;
  partialBuckets?: boolean;
  requestedBuckets?: number[];
}

export type SyncHttpHandler = (req: {
  method: string;
  url: string;
  body?: any;
  headers?: Record<string, unknown>;
  principal?: string;
  remoteAddress?: string;
}) => Promise<{ status: number; body: any; binaryBody?: Buffer; headers?: Record<string, string> }>;

export interface SyncHttpHandlerOptions {
  authorizeSync?: AuthorizeSyncFn;
  requireSyncAuth?: boolean;
  /** Enable raw binary octet-stream + HTTP 206 Range responses on GET /v1/data/sync/blob. */
  supportsBinaryStream?: boolean;
}

function headerValue(headers: Record<string, unknown> | undefined, name: string): string | undefined {
  if (!headers) return undefined;
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== target) continue;
    if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : undefined;
    if (typeof v === 'string') return v;
  }
  return undefined;
}

const STATUS_BY_CODE: Record<string, number> = {
  PIG_INVALID_ARGUMENT: 400,
  PIG_SCHEMA_MISMATCH: 400,
  PIG_UNAUTHENTICATED: 401,
  PIG_FORBIDDEN: 403,
  PIG_NOT_FOUND: 404,
  PIG_LEASE_LOST: 409,
  PIG_CONFLICT: 409,
  PIG_PRECONDITION_FAILED: 409,
  PIG_RATE_LIMITED: 429,
  PIG_TIMEOUT: 504,
  PIG_CAPABILITY_UNAVAILABLE: 503,
  PIG_PLATFORM_UNSUPPORTED: 501,
};

function statusForCode(code: string): number {
  return STATUS_BY_CODE[code] ?? 500;
}

function normalizeHex(hash: string): string {
  const h = String(hash ?? '').replace(/^sha256:/i, '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(h)) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Invalid blob sha256 hash: ${String(hash)}`);
  }
  return h;
}

function versionBlobHex(v: ObjectVersion, carrier?: string): string | null {
  if (typeof v.payloadRef === 'string') {
    const pr = v.payloadRef;
    if (pr.startsWith('sha256:') && /^[0-9a-f]{64}$/i.test(pr.slice(7))) return pr.slice(7).toLowerCase();
    if (/^[0-9a-f]{64}$/.test(pr)) return pr.toLowerCase();
    return null;
  }
  if (carrier !== 'record_set' && typeof v.versionId === 'string' && v.versionId.startsWith('sha256:')) {
    const hex = v.versionId.slice(7).toLowerCase();
    return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
  }
  return null;
}

function getAuthoritativeNodeId(core: DataCore, ns: string): string {
  const row = core.db.raw.prepare('SELECT authoritative_node_id FROM namespaces WHERE ns = ?').get(ns) as
    | { authoritative_node_id?: string }
    | undefined;
  return row?.authoritative_node_id ? String(row.authoritative_node_id) : core.nodeId;
}

function exportManifestSummary(core: DataCore, ns: string, opts?: { metaOnly?: boolean; buckets?: Set<number> }): SyncManifestSummary {
  if (opts?.buckets) {
    const requested = [...opts.buckets].filter((b) => Number.isInteger(b) && b >= 0 && b < 256).sort((a, b) => a - b);
    const root = core.getManifestRoot(ns) ?? core.snapshotManifestRootForSync(ns);
    const objects: SyncManifestObjectEntry[] = [];
    for (const b of requested) {
      const entries = core.exportBucketEntries(ns, b);
      for (const meta of entries) {
        objects.push({
          objectId: meta.objectId,
          headVersionId: meta.headVersionId,
          meta,
          versionIds: core.listVersions(ns, meta.objectId).map((v) => v.versionId),
          ...(core.getObjectAclSpec(ns, meta.objectId) ? { acl: core.getObjectAclSpec(ns, meta.objectId) } : {}),
        });
      }
    }
    objects.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
    const nsInfo = core.getNamespaceEpochInfo(ns);
    return {
      namespace: ns,
      exists: objects.length > 0 || root !== null,
      nodeId: core.nodeId,
      authoritativeNodeId: getAuthoritativeNodeId(core, ns),
      epoch: root?.epoch ?? nsInfo.epoch,
      manifestCommitSeq: root?.manifestCommitSeq ?? nsInfo.manifestCommitSeq,
      manifestRoot: root,
      bucketHashes: root?.bucketHashes,
      objects,
      nsAcl: core.getNsAcl(ns),
      storagePolicy: nsInfo.storagePolicy,
      authorityPublicKeyPem: root?.signerPublicKeyPem ?? core.getPublicKeyPem(),
      authorityCert: core.getAuthorityCert(ns),
      partialBuckets: true,
      requestedBuckets: requested,
    };
  }
  const metaOnly = opts?.metaOnly === true;
  const objects: SyncManifestObjectEntry[] = [];
  for (let i = 0; i < 256; i++) {
    const entries = core.exportBucketEntries(ns, i);
    for (const meta of entries) {
      objects.push({
        objectId: meta.objectId,
        headVersionId: meta.headVersionId,
        meta,
        versionIds: metaOnly ? [] : core.listVersions(ns, meta.objectId).map((v) => v.versionId),
        ...(core.getObjectAclSpec(ns, meta.objectId) ? { acl: core.getObjectAclSpec(ns, meta.objectId) } : {}),
      });
    }
  }
  objects.sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));

  const storedRoot = core.getManifestRoot(ns);
  const liveBucketHashes: string[] = Array.from({ length: 256 }, () => computeBucketHash([]));
  const byBucket: PigObjectMeta[][] = Array.from({ length: 256 }, () => []);
  for (const o of objects) byBucket[bucketIndex(o.objectId)].push(o.meta);
  for (let i = 0; i < 256; i++) liveBucketHashes[i] = computeBucketHash(byBucket[i]);

  let root = storedRoot;
  const storedMatchesLive =
    storedRoot &&
    storedRoot.bucketHashes.length === 256 &&
    storedRoot.bucketHashes.every((h, i) => String(h).replace(/^sha256:/, '') === String(liveBucketHashes[i]).replace(/^sha256:/, ''));
  if (!storedRoot || !storedMatchesLive) {
    root = core.snapshotManifestRootForSync(ns);
  }

  const nsInfo = core.getNamespaceEpochInfo(ns);
  return {
    namespace: ns,
    exists: objects.length > 0 || root !== null,
    nodeId: core.nodeId,
    authoritativeNodeId: getAuthoritativeNodeId(core, ns),
    epoch: root?.epoch ?? nsInfo.epoch,
    manifestCommitSeq: root?.manifestCommitSeq ?? nsInfo.manifestCommitSeq,
    manifestRoot: root,
    bucketHashes: root?.bucketHashes ?? liveBucketHashes,
    objects,
    nsAcl: core.getNsAcl(ns),
    storagePolicy: nsInfo.storagePolicy,
    authorityPublicKeyPem: root?.signerPublicKeyPem ?? core.getPublicKeyPem(),
    authorityCert: core.getAuthorityCert(ns),
    ...(metaOnly ? { metaOnly: true } : {}),
  };
}

function resolveReqCaller(
  dataCore: DataCore,
  req: { headers?: Record<string, unknown>; principal?: string; body?: any },
  u: URL,
): string | undefined {
  const q = u.searchParams.get('principal') ?? u.searchParams.get('caller');
  const hdrRaw = req.headers ? (req.headers['x-pig-principal'] ?? req.headers['X-PIG-Principal']) : undefined;
  const hdr = Array.isArray(hdrRaw) ? String(hdrRaw[0] ?? '') : hdrRaw !== undefined ? String(hdrRaw) : '';
  const b = req.body && typeof req.body === 'object' ? (req.body.principal ?? (typeof req.body.caller === 'string' ? req.body.caller : undefined)) : undefined;
  // Server-injected verified principal (req.principal) always takes precedence over client-supplied query/header/body values.
  const v = req.principal || q || hdr || (typeof b === 'string' && b ? b : undefined);
  return v && String(v).length > 0 ? String(v) : undefined;
}

async function checkSyncPermission(
  dataCore: DataCore,
  handlerOpts: SyncHttpHandlerOptions,
  explicitCaller: string | undefined,
  action: 'read' | 'write',
  syncAction: string,
  namespace: string,
  objectId?: string,
): Promise<{ ok: true; principal: string } | { ok: false; code: string; message: string }> {
  if (handlerOpts.requireSyncAuth === true && !explicitCaller) {
    return { ok: false, code: 'PIG_UNAUTHENTICATED', message: 'Sync request requires explicit principal when requireSyncAuth is enabled' };
  }
  const principal = explicitCaller ?? dataCore.defaultPrincipal;
  const aclAction = action === 'write' ? 'write' : 'read';
  if (!dataCore.checkAccess(principal, namespace, objectId, aclAction)) {
    return { ok: false, code: 'PIG_FORBIDDEN', message: `Sync caller ${principal} lacks ${aclAction} permission on ${namespace}${objectId ? `/${objectId}` : ''}` };
  }
  const authz = handlerOpts.authorizeSync ?? dataCore.getSyncOptions().authorizeSync;
  if (authz) {
    try {
      const r = await authz(principal, syncAction, namespace, objectId);
      if (!r) {
        return { ok: false, code: 'PIG_FORBIDDEN', message: `authorizeSync denied ${syncAction} for caller ${principal} on ${namespace}` };
      }
    } catch (err) {
      return { ok: false, code: 'PIG_FORBIDDEN', message: `authorizeSync error: ${String((err as Error)?.message || err)}` };
    }
  }
  return { ok: true, principal };
}

/** Build the four /v1/data/sync/* route handlers for mounting by RuntimeHttpServer or custom HTTP servers. */
export function createSyncHttpHandler(dataCore: DataCore, opts?: SyncHttpHandlerOptions): SyncHttpHandler {
  const coreSyncOpts = dataCore.getSyncOptions();
  const handlerOpts: SyncHttpHandlerOptions = {
    ...coreSyncOpts,
    ...(opts ?? {}),
  };

  return async (req: {
    method: string;
    url: string;
    body?: any;
    headers?: Record<string, unknown>;
    principal?: string;
    remoteAddress?: string;
  }): Promise<{ status: number; body: any; binaryBody?: Buffer; headers?: Record<string, string> }> => {
    try {
      const method = String(req.method || 'GET').toUpperCase();
      const u = new URL(req.url || '/', 'http://127.0.0.1');
      const pathname = u.pathname.replace(/\/+$/, '') || '/';
      const explicitCaller = resolveReqCaller(dataCore, req, u);

      if (pathname === '/v1/data/sync/manifest' && method === 'GET') {
        const ns = u.searchParams.get('ns');
        if (!ns) throw new PigException('PIG_INVALID_ARGUMENT', 'query parameter ns is required');
        const nsExists = typeof (dataCore as any).getNsRow === 'function'
          ? Boolean((dataCore as any).getNsRow(ns))
          : (dataCore.listNamespaces?.() || []).some((x: any) => (typeof x === 'string' ? x : x?.namespace) === ns);
        if (!nsExists) {
          return { status: 404, body: { ok: false, error: { code: 'PIG_NOT_FOUND', message: `Namespace ${ns} not found` } } };
        }
        const perm = await checkSyncPermission(dataCore, handlerOpts, explicitCaller, 'read', 'read', ns, undefined);
        if (!perm.ok) return { status: statusForCode(perm.code), body: { ok: false, error: { code: perm.code, message: perm.message } } };

        let bucketsOpt: Set<number> | undefined;
        if (u.searchParams.has('buckets')) {
          const rawB = u.searchParams.get('buckets') || '';
          if (rawB.trim() === '') {
            bucketsOpt = new Set<number>();
          } else {
            const parts = rawB.split(',').map((x) => Number(x.trim()));
            if (parts.length > 256 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
              throw new PigException('PIG_INVALID_ARGUMENT', 'buckets query must be 0..255 comma-separated integers (max 256)', { retryable: false });
            }
            bucketsOpt = new Set<number>(parts);
          }
        }
        const summary = exportManifestSummary(dataCore, ns, { metaOnly: u.searchParams.get('metaOnly') === '1', ...(bucketsOpt ? { buckets: bucketsOpt } : {}) });
        // Filter per-object ACL-restricted entries so private object titles do not leak to namespace-only readers.
        const visible = summary.objects.filter((e) => dataCore.checkAccess(perm.principal, ns, e.objectId, 'read'));
        if (visible.length !== summary.objects.length) {
          return { status: 200, body: { ...summary, objects: visible, aclFiltered: true } };
        }
        return { status: 200, body: summary };
      }

      if (pathname === '/v1/data/sync/object' && method === 'GET') {
        const ns = u.searchParams.get('ns');
        const objectId = u.searchParams.get('objectId');
        if (!ns || !objectId) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'query parameters ns and objectId are required');
        }
        const perm = await checkSyncPermission(dataCore, handlerOpts, explicitCaller, 'read', 'read', ns, objectId);
        if (!perm.ok) return { status: statusForCode(perm.code), body: { ok: false, error: { code: perm.code, message: perm.message } } };
        const meta = dataCore.getMeta(ns, objectId);
        if (!meta) throw new PigException('PIG_NOT_FOUND', `Object not found: ${ns}/${objectId}`);
        const nsInfo = dataCore.getNamespaceEpochInfo(ns);
        const objAcl = dataCore.getObjectAclSpec(ns, objectId);
        return {
          status: 200,
          body: {
            namespace: ns,
            nodeId: dataCore.nodeId,
            authoritativeNodeId: getAuthoritativeNodeId(dataCore, ns),
            meta,
            headVersionId: meta.headVersionId,
            versions: dataCore.listVersions(ns, objectId),
            ...(objAcl ? { acl: objAcl } : {}),
            placements: dataCore.listObjectPlacements(ns, objectId),
            baseEpoch: nsInfo.epoch,
            epoch: nsInfo.epoch,
            baseManifestCommitSeq: nsInfo.manifestCommitSeq,
            authorityCert: dataCore.getAuthorityCert(ns),
          },
        };
      }

      if (pathname === '/v1/data/sync/blob' && method === 'GET') {
        const rawHash = u.searchParams.get('hash');
        if (!rawHash) throw new PigException('PIG_INVALID_ARGUMENT', 'query parameter hash is required');
        const hex = normalizeHex(rawHash);
        const nsParam = u.searchParams.get('ns') ?? undefined;
        const objParam = u.searchParams.get('objectId') ?? undefined;

        // Find referencing objects so blob download NEVER bypasses Namespace/Object read ACL via allowUnpinned.
        const vRows = dataCore.db.raw
          .prepare('SELECT namespace, object_id, version_id, version_json FROM object_versions WHERE version_json LIKE ?')
          .all(`%${hex}%`) as Array<{ namespace: string; object_id: string; version_id: string; version_json: string }>;
        const refs: Array<{ namespace: string; objectId: string }> = [];
        for (const r of vRows) {
          try {
            const v = JSON.parse(r.version_json) as ObjectVersion;
            const vHex = versionBlobHex(v);
            if (vHex === hex && !refs.some((x) => x.namespace === r.namespace && x.objectId === r.object_id)) {
              refs.push({ namespace: r.namespace, objectId: r.object_id });
            }
          } catch {
            // ignore malformed row
          }
        }

        if (refs.length === 0) {
          const nsForCheck = nsParam ?? '';
          const perm = await checkSyncPermission(
            dataCore,
            handlerOpts,
            explicitCaller,
            'read',
            'read',
            nsForCheck,
            objParam,
          );
          if (!perm.ok) return { status: statusForCode(perm.code), body: { ok: false, error: { code: perm.code, message: perm.message } } };
        } else {
          // If explicit objectId+ns given, prefer that context; caller must be able to read at least one referencing object.
          const preferred = objParam ? refs.filter((r) => r.objectId === objParam && (!nsParam || r.namespace === nsParam)) : refs;
          const candidates = preferred.length > 0 ? preferred : refs;
          let allowedPair: { namespace: string; objectId: string } | undefined;
          for (const pair of candidates) {
            const perm = await checkSyncPermission(dataCore, handlerOpts, explicitCaller, 'read', 'read', pair.namespace, pair.objectId);
            if (perm.ok) {
              allowedPair = pair;
              break;
            }
          }
          if (!allowedPair) {
            return {
              status: 403,
              body: { ok: false, error: { code: 'PIG_FORBIDDEN', message: `Caller lacks read ACL for blob sha256:${hex}` } },
            };
          }
        }

        const filePath = path.join(dataCore.blobsDir, hex.slice(0, 2), hex);
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
          throw new PigException('PIG_NOT_FOUND', `Blob not found in local CAS: sha256:${hex}`);
        }
        const rangeHeader = headerValue(req.headers, 'range');
        const acceptHeader = headerValue(req.headers, 'accept') ?? '';
        const wantsBinary =
          handlerOpts?.supportsBinaryStream === true &&
          (u.searchParams.get('stream') === '1' ||
            Boolean(rangeHeader) ||
            acceptHeader.toLowerCase().includes('application/octet-stream'));

        if (wantsBinary) {
          const stat = fs.statSync(filePath);
          const totalSize = stat.size;
          let start = 0;
          let end = totalSize > 0 ? totalSize - 1 : 0;
          let partial = false;
          if (rangeHeader) {
            const m = rangeHeader.trim().match(/^bytes=(\d+)-(\d*)$/i);
            if (!m) {
              return {
                status: 416,
                headers: { 'content-range': `bytes */${totalSize}`, 'accept-ranges': 'bytes' },
                body: { ok: false, error: { code: 'PIG_INVALID_ARGUMENT', message: `Invalid Range header: ${rangeHeader}` } },
              };
            }
            start = Number(m[1]);
            end = m[2] ? Math.min(Number(m[2]), Math.max(0, totalSize - 1)) : Math.max(0, totalSize - 1);
            if (totalSize === 0 && start === 0) {
              partial = false;
            } else if (start >= totalSize || start > end) {
              return {
                status: 416,
                headers: { 'content-range': `bytes */${totalSize}`, 'accept-ranges': 'bytes' },
                body: { ok: false, error: { code: 'PIG_INVALID_ARGUMENT', message: `Range not satisfiable for size ${totalSize}` } },
              };
            } else {
              partial = true;
            }
          }
          const sliceLen = totalSize === 0 ? 0 : end - start + 1;
          const sliceBuf = Buffer.allocUnsafe(sliceLen);
          if (sliceLen > 0) {
            const fd = fs.openSync(filePath, 'r');
            try {
              let copied = 0;
              while (copied < sliceLen) {
                const n = fs.readSync(fd, sliceBuf, copied, sliceLen - copied, start + copied);
                if (n <= 0) break;
                copied += n;
              }
            } finally {
              fs.closeSync(fd);
            }
          }
          const headers: Record<string, string> = {
            'content-type': 'application/octet-stream',
            'accept-ranges': 'bytes',
            'content-length': String(sliceBuf.length),
            'x-blob-size': String(totalSize),
            'x-blob-sha256': hex,
          };
          if (partial) headers['content-range'] = `bytes ${start}-${end}/${totalSize}`;
          return {
            status: partial ? 206 : 200,
            headers,
            binaryBody: sliceBuf,
            body: null,
          };
        }

        const buf = dataCore.getBlobByVersion(`sha256:${hex}`, { allowUnpinned: true });
        return {
          status: 200,
          body: {
            hash: hex,
            sha256: hex,
            sizeBytes: buf.length,
            encoding: 'base64',
            dataBase64: buf.toString('base64'),
          },
        };
      }

      if (pathname === '/v1/data/sync/propose' && method === 'POST') {
        const body = (req.body ?? {}) as Record<string, any>;
        const rawPkgsProbe: any[] = Array.isArray(body.packages)
          ? body.packages
          : body.package
            ? [body.package]
            : body.meta && Array.isArray(body.versions)
              ? [body]
              : [];
        const ns = String(
          body.proposal?.namespace ??
            body.namespace ??
            rawPkgsProbe[0]?.namespace ??
            '',
        );
        if (!ns) throw new PigException('PIG_INVALID_ARGUMENT', 'propose requires namespace');

        const perm = await checkSyncPermission(dataCore, handlerOpts, explicitCaller, 'write', 'write', ns, undefined);
        if (!perm.ok) return { status: statusForCode(perm.code), body: { ok: false, error: { code: perm.code, message: perm.message } } };

        // Raw manifest proposal passthrough onto authority submitProposal (submitProposal enforces baseEpoch).
        if (body.proposal && typeof body.proposal === 'object') {
          const pns = String(body.proposal.namespace ?? ns);
          const res = dataCore.submitProposal({ ...body.proposal, namespace: pns });
          return {
            status: 200,
            body: { ok: true, namespace: pns, proposalResult: res, manifestRoot: dataCore.getManifestRoot(pns), authoritativeNodeId: getAuthoritativeNodeId(dataCore, pns), epoch: dataCore.getNamespaceEpochInfo(pns).epoch },
          };
        }
        const rawPkgs: any[] = rawPkgsProbe;
        if (rawPkgs.length === 0) {
          throw new PigException('PIG_INVALID_ARGUMENT', 'propose requires namespace and non-empty packages[]');
        }
        const results: SyncApplyResult[] = [];
        for (const p of rawPkgs) {
          const pkgNs = String(p.namespace ?? ns);
          if (pkgNs !== ns) throw new PigException('PIG_INVALID_ARGUMENT', 'Mixed namespaces in one sync proposal batch are not allowed');

          // Epoch fencing on package push: stale baseEpoch is rejected before any write.
          const curInfo = dataCore.getNamespaceEpochInfo(pkgNs);
          const pkgBaseEpoch = p.baseEpoch ?? body.baseEpoch;
          if (pkgBaseEpoch !== undefined && Number(pkgBaseEpoch) < curInfo.epoch) {
            throw new PigException('PIG_PRECONDITION_FAILED', `Package baseEpoch ${pkgBaseEpoch} is behind current namespace epoch ${curInfo.epoch} (stale epoch rejected)`, {
              details: { reason: 'stale_epoch', currentEpoch: curInfo.epoch, baseEpoch: Number(pkgBaseEpoch) },
            });
          }
          // Per-object write ACL for existing objects (namespace write already checked).
          if (p.meta?.objectId && dataCore.getMeta(pkgNs, String(p.meta.objectId))) {
            if (!dataCore.checkAccess(perm.principal, pkgNs, String(p.meta.objectId), 'write')) {
              throw new PigException('PIG_FORBIDDEN', `Caller ${perm.principal} lacks write ACL for object ${pkgNs}/${p.meta.objectId}`);
            }
          }
          results.push(
            dataCore.applySyncedObject({
              namespace: pkgNs,
              meta: p.meta,
              versions: p.versions ?? [],
              ...(p.blobsBase64 ? { blobsBase64: p.blobsBase64 } : {}),
              ...(p.authoritativeNodeId ? { authoritativeNodeId: p.authoritativeNodeId } : {}),
              ...(p.acl !== undefined ? { acl: p.acl } : {}),
              ...(p.placements ? { placements: p.placements } : {}),
              ...(p.baseEpoch !== undefined || body.baseEpoch !== undefined
                ? { baseEpoch: Number(p.baseEpoch ?? body.baseEpoch) }
                : {}),
              ...(p.baseManifestCommitSeq !== undefined ? { baseManifestCommitSeq: p.baseManifestCommitSeq } : {}),
            }),
          );
        }
        const afterInfo = dataCore.getNamespaceEpochInfo(ns);
        return {
          status: 200,
          body: {
            ok: true,
            namespace: ns,
            results,
            applied: results.filter((r) => r.status !== 'noop' && r.status !== 'local_ahead').length,
            conflicts: results.filter((r) => r.conflicted).map((r) => r.objectId),
            manifestRoot: dataCore.getManifestRoot(ns),
            authoritativeNodeId: getAuthoritativeNodeId(dataCore, ns),
            epoch: afterInfo.epoch,
            manifestCommitSeq: afterInfo.manifestCommitSeq,
          },
        };
      }

      return {
        status: 404,
        body: { ok: false, error: { code: 'PIG_NOT_FOUND', message: `No sync route for ${method} ${pathname}` } },
      };
    } catch (err) {
      const e = err as { code?: string; message?: string; details?: Record<string, unknown> };
      const code = typeof e?.code === 'string' ? e.code : 'PIG_INTERNAL';
      return {
        status: statusForCode(code),
        body: { ok: false, error: { code, message: e?.message || String(err), ...(e?.details ? { details: e.details } : {}) } },
      };
    }
  };
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number,
): Promise<Response> {
  const signal = init?.signal ?? AbortSignal.timeout(Math.max(50, timeoutMs));
  const res = await fetchImpl(url, { ...(init ?? {}), signal });
  if (!res.ok) {
    let code = res.status === 403 ? 'PIG_FORBIDDEN' : res.status === 404 ? 'PIG_NOT_FOUND' : res.status === 409 ? 'PIG_CONFLICT' : 'PIG_UPSTREAM_ERROR';
    let message = `Sync peer HTTP ${res.status} for ${url}`;
    let details: Record<string, unknown> = { status: res.status, url };
    try {
      const j = (await res.json()) as any;
      if (j?.error?.code) code = String(j.error.code);
      if (j?.error?.message) message = String(j.error.message);
      if (j?.error?.details) details = { ...details, ...j.error.details };
    } catch {
      // non-JSON error body — keep HTTP status derived code
    }
    throw new PigException(code, message, { details });
  }
  return res;
}

function normHash(s: string | undefined): string {
  return String(s ?? '').replace(/^sha256:/i, '').toLowerCase();
}

function isIntegrityError(err: unknown): boolean {
  const code = (err as { code?: string } | undefined)?.code;
  const reason = (err as { details?: { reason?: unknown } } | undefined)?.details?.reason;
  return (
    code === 'PIG_FORBIDDEN' ||
    reason === 'blob_hash_mismatch' ||
    reason === 'replica_hash_mismatch' ||
    reason === 'manifest_root_hash_mismatch' ||
    reason === 'manifest_signature_invalid' ||
    reason === 'bucket_hash_mismatch' ||
    reason === 'stale_epoch' ||
    reason === 'authority_cert_signature_invalid'
  );
}

export async function runDataSync(
  core: DataCore,
  peerBaseUrl: string,
  opts: SyncWithPeerOptions,
): Promise<SyncWithPeerResult> {
  if (!opts || !opts.namespace || typeof opts.namespace !== 'string') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'syncWithPeer requires opts.namespace');
  }
  if (!peerBaseUrl || typeof peerBaseUrl !== 'string') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'syncWithPeer requires a peerBaseUrl');
  }
  const ns = opts.namespace;
  const base = peerBaseUrl.replace(/\/+$/, '');
  const fetchImpl = opts.fetchImpl ?? fetch;
  const timeoutMs = opts.timeoutMs ?? 30_000;
  const blobTimeoutMs = opts.blobTimeoutMs ?? timeoutMs;
  const mode = opts.mode ?? 'both';
  const includeHistoryBlobs = opts.includeHistoryBlobs === true;
  const callerPrincipal = opts.principal ?? core.defaultPrincipal;
  const coreGetAuth = core.getSyncOptions().getAuthHeaders;

  const buildHeaders = (method: string, pathWithQuery: string, bodyObj?: unknown, extra?: Record<string, string>): Record<string, string> => {
    const h: Record<string, string> = { ...(extra ?? {}) };
    h['x-pig-node-id'] = core.nodeId;
    h['x-pig-principal'] = callerPrincipal;
    if (coreGetAuth) Object.assign(h, coreGetAuth(method, pathWithQuery, bodyObj));
    if (opts.getAuthHeaders) Object.assign(h, opts.getAuthHeaders(method, pathWithQuery, bodyObj));
    return h;
  };

  let pulledBlobs = 0;
  let pushedObjects = 0;
  const pulledObjectIds = new Set<string>();
  const conflictIds = new Set<string>();
  const pendingBlobsMap = new Map<string, PendingBlobInfo>();
  let metaStagedObjects = 0;

  const doGetJson = async <T,>(pathOnly: string, params: Record<string, string | undefined>): Promise<T> => {
    const q = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
    q.set('principal', callerPrincipal);
    const pathWithQuery = `${pathOnly}?${q.toString()}`;
    const res = await fetchWithTimeout(
      fetchImpl,
      `${base}${pathWithQuery}`,
      { method: 'GET', headers: buildHeaders('GET', pathOnly) },
      timeoutMs,
    );
    return (await res.json()) as T;
  };

  const doPostJson = async <T,>(pathOnly: string, bodyObj: Record<string, unknown>): Promise<T> => {
    const q = new URLSearchParams({ principal: callerPrincipal });
    const pathWithQuery = `${pathOnly}?${q.toString()}`;
    const bodyWithPrincipal = { ...bodyObj, principal: bodyObj.principal ?? callerPrincipal };
    const headers = buildHeaders('POST', pathOnly, bodyWithPrincipal, { 'content-type': 'application/json' });
    const res = await fetchWithTimeout(
      fetchImpl,
      `${base}${pathWithQuery}`,
      { method: 'POST', headers, body: JSON.stringify(bodyWithPrincipal) },
      timeoutMs,
    );
    return (await res.json()) as T;
  };

  const verifyRemoteSummary = (m: SyncManifestSummary): void => {
    const root = m.manifestRoot;
    if (!root) return;
    const norm = (s: string) => s.replace(/^sha256:/, '').toLowerCase();
    if (norm(computeManifestRootHash(root)) !== norm(root.rootHash)) {
      throw new PigException('PIG_CONFLICT', 'Remote ManifestRoot rootHash mismatch', {
        details: { reason: 'manifest_root_hash_mismatch' },
      });
    }
    if (!core.verifyManifest(root, m.authorityPublicKeyPem ?? root.signerPublicKeyPem)) {
      throw new PigException('PIG_CONFLICT', 'Remote ManifestRoot Ed25519 signature verification failed', {
        details: { reason: 'manifest_signature_invalid' },
      });
    }
    if (m.partialBuckets === true && !m.aclFiltered) {
      // Partial bucket manifest: verify rootHash & signature above and each requested bucket hash over its returned entries.
      const requested = Array.isArray(m.requestedBuckets) ? m.requestedBuckets : [];
      const byBucket: PigObjectMeta[][] = Array.from({ length: 256 }, () => []);
      for (const e of m.objects) {
        const b = bucketIndex(e.objectId);
        if (requested.includes(b)) byBucket[b].push(e.meta);
      }
      for (const b of requested) {
        byBucket[b].sort((a, b2) => (a.objectId < b2.objectId ? -1 : a.objectId > b2.objectId ? 1 : 0));
        const actual = computeBucketHash(byBucket[b]);
        const expected = root.bucketHashes[b];
        if (norm(expected) !== norm(actual)) {
          throw new PigException('PIG_CONFLICT', `Remote partial manifest bucket ${b} hash mismatch`, {
            details: { reason: 'bucket_hash_mismatch', bucketIndex: b, expected, actual },
          });
        }
      }
      return;
    }
    if (!m.aclFiltered && m.objects.length > 0) {
      // Verify 256-bucket hashes over manifest objects (tamper on entries or bucketHashes is caught here).
      const byBucket: PigObjectMeta[][] = Array.from({ length: 256 }, () => []);
      for (const e of m.objects) byBucket[bucketIndex(e.objectId)].push(e.meta);
      for (let i = 0; i < 256; i++) {
        byBucket[i].sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
        const actual = computeBucketHash(byBucket[i]);
        const expected = root.bucketHashes[i];
        if (norm(expected) !== norm(actual)) {
          throw new PigException('PIG_CONFLICT', `Remote manifest bucket ${i} hash mismatch`, {
            details: { reason: 'bucket_hash_mismatch', bucketIndex: i, expected, actual },
          });
        }
      }
    }
  };

  let lastIncrementalStats: IncrementalBucketSyncStats | undefined;
  const fetchFullRemoteManifest = async (): Promise<SyncManifestSummary> => {
    const j = await doGetJson<SyncManifestSummary>('/v1/data/sync/manifest', { ns });
    const summary = { ...j, objects: Array.isArray(j?.objects) ? j.objects : [] };
    verifyRemoteSummary(summary);
    return summary;
  };

  const normBh = (s: string | undefined) => String(s ?? '').replace(/^sha256:/i, '').toLowerCase();
  const fetchRemoteManifest = async (forInitialPull = false): Promise<SyncManifestSummary> => {
    if (!forInitialPull || opts.incrementalBuckets !== true) {
      lastIncrementalStats = undefined;
      return fetchFullRemoteManifest();
    }

    // Step 1: fetch lightweight root summary with 0 requested buckets (no per-object version listing on server).
    const head = await doGetJson<SyncManifestSummary>('/v1/data/sync/manifest', { ns, buckets: '' });
    verifyRemoteSummary({ ...head, objects: [], partialBuckets: true, requestedBuckets: [] });
    let bytes = Buffer.byteLength(JSON.stringify(head), 'utf8');

    // Safety fallbacks -> full fetch: missing root/256 hashes, higher remote epoch, or ACL filtering
    let localEpoch: number | undefined;
    try { localEpoch = core.getNamespaceEpochInfo(ns).epoch; } catch { localEpoch = undefined; }
    const canUseIncremental = Boolean(
      head.manifestRoot && Array.isArray(head.bucketHashes) && head.bucketHashes.length === 256
      && localEpoch !== undefined && head.epoch <= localEpoch,
    );
    if (!canUseIncremental) {
      lastIncrementalStats = { used: false, skippedBuckets: 0, fetchedBuckets: 256, skippedObjects: 0, fetchedBucketObjects: 0, manifestResponseBytes: bytes, fullManifestBaselineObjects: 0, fallbackReason: 'no_local_root_or_epoch_mismatch' };
      const full = await fetchFullRemoteManifest();
      lastIncrementalStats.fullManifestBaselineObjects = full.objects.length;
      return full;
    }

    // Compute local 256 bucket hashes from local bucket entries (local SQL only, zero network transfer).
    const changedBuckets: number[] = [];
    const localMetaByBucket: PigObjectMeta[][] = [];
    for (let b = 0; b < 256; b++) {
      const metas = core.exportBucketEntries(ns, b);
      localMetaByBucket.push(metas);
      if (normBh(computeBucketHash(metas)) !== normBh(head.bucketHashes![b])) changedBuckets.push(b);
    }

    // Step 2: fetch only changed buckets from remote.
    const part: SyncManifestSummary = changedBuckets.length === 0
      ? { ...head, objects: [], partialBuckets: true, requestedBuckets: [] }
      : await (async () => {
          const p = await doGetJson<SyncManifestSummary>('/v1/data/sync/manifest', { ns, buckets: changedBuckets.join(',') });
          bytes += Buffer.byteLength(JSON.stringify(p), 'utf8');
          return p;
        })();

    // Snapshot consistency & integrity: rootHash of second fetch must equal head rootHash; partial bucket hashes must match; no ACL filtering.
    const rootStable = part.manifestRoot && head.manifestRoot && normBh(part.manifestRoot.rootHash) === normBh(head.manifestRoot.rootHash);
    verifyRemoteSummary(part);
    if (!rootStable || part.aclFiltered || (part.requestedBuckets || []).length !== changedBuckets.length) {
      lastIncrementalStats = { used: false, skippedBuckets: 0, fetchedBuckets: 256, skippedObjects: 0, fetchedBucketObjects: 0, manifestResponseBytes: bytes, fullManifestBaselineObjects: 0, fallbackReason: 'concurrent_root_change_or_acl_filtered' };
      const full = await fetchFullRemoteManifest();
      lastIncrementalStats.fullManifestBaselineObjects = full.objects.length;
      return full;
    }

    // Reconstruct complete downstream view from verified remote changed buckets + local unchanged buckets
    // (unchanged bucket hashes equal remote -> local object meta/head identical, so pullPhase/convergeCanonicalView see identical view).
    const localUnchangedCount = localMetaByBucket.reduce((sum, arr, b) => sum + (changedBuckets.includes(b) ? 0 : arr.length), 0);
    const reconstructedLocalEntries: SyncManifestObjectEntry[] = [];
    for (let b = 0; b < 256; b++) {
      if (changedBuckets.includes(b)) continue;
      for (const meta of localMetaByBucket[b]!) {
        reconstructedLocalEntries.push({
          objectId: meta.objectId,
          headVersionId: meta.headVersionId,
          meta,
          versionIds: core.listVersions(ns, meta.objectId).map((v) => v.versionId),
          ...(core.getObjectAclSpec(ns, meta.objectId) ? { acl: core.getObjectAclSpec(ns, meta.objectId) } : {}),
        });
      }
    }
    const fullObjects = [...part.objects, ...reconstructedLocalEntries].sort((a, b) => (a.objectId < b.objectId ? -1 : a.objectId > b.objectId ? 1 : 0));
    lastIncrementalStats = {
      used: true,
      skippedBuckets: 256 - changedBuckets.length,
      fetchedBuckets: changedBuckets.length,
      skippedObjects: localUnchangedCount,
      fetchedBucketObjects: part.objects.length,
      manifestResponseBytes: bytes,
      fullManifestBaselineObjects: fullObjects.length,
    };
    return { ...part, manifestRoot: head.manifestRoot, bucketHashes: head.bucketHashes, objects: fullObjects };
  };

  const syncNamespaceMetadataFromPeer = (remoteManifest: SyncManifestSummary): void => {
    const localInfo = core.getNamespaceEpochInfo(ns);
    if (remoteManifest.epoch > localInfo.epoch) {
      const remoteHeads: Record<string, string> = {};
      for (const e of remoteManifest.objects) remoteHeads[e.objectId] = e.headVersionId;
      core.applyHigherEpochAuthority({
        namespace: ns,
        epoch: remoteManifest.epoch,
        authoritativeNodeId: remoteManifest.authoritativeNodeId,
        ...(remoteManifest.authorityCert ? { authorityCert: remoteManifest.authorityCert } : {}),
        ...(remoteManifest.manifestRoot ? { manifestRoot: remoteManifest.manifestRoot } : {}),
        ...(remoteManifest.authorityPublicKeyPem ? { publicKeyPem: remoteManifest.authorityPublicKeyPem } : {}),
        remoteHeads,
      });
    } else {
      core.ensureNamespace(ns, { ownerPrincipalId: core.defaultPrincipal, authoritativeNodeId: remoteManifest.authoritativeNodeId });
      core.updateLocalAuthorityPointer(ns, remoteManifest.authoritativeNodeId, remoteManifest.epoch);
    }
    core.applyRemoteNsPolicy(ns, {
      ...(remoteManifest.nsAcl ? { acl: remoteManifest.nsAcl } : {}),
      ...(remoteManifest.storagePolicy ? { storagePolicy: remoteManifest.storagePolicy } : {}),
    });
  };

  const hasUsableLocalBlob = (hex: string): boolean => {
    const p = path.join(core.blobsDir, hex.slice(0, 2), hex);
    if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
    const rows = core.db.raw
      .prepare('SELECT state FROM placement WHERE version_id = ? AND node_id = ?')
      .all(`sha256:${hex}`, core.nodeId) as Array<{ state: string }>;
    if (rows.length > 0 && rows.every((r) => r.state === 'corrupt')) return false;
    return true;
  };

  const pullPhase = async (remoteManifest: SyncManifestSummary): Promise<void> => {
    syncNamespaceMetadataFromPeer(remoteManifest);

    interface StagedItem {
      objectId: string;
      meta: PigObjectMeta;
      versions: ObjectVersion[];
      acl?: ObjectAclSpec | null;
      placements?: PlacementSyncInfo[];
      isNew: boolean;
      neededHexes: Array<{ hex: string; versionId: string }>;
      wasDivergent: boolean;
    }
    const staged: StagedItem[] = [];

    // ---- Phase 1: Meta-first — fetch metadata + version DAG and persist locally BEFORE any blob download. ----
    for (const entry of remoteManifest.objects) {
      const localMeta = core.getMeta(ns, entry.objectId);
      const unchanged = localMeta && localMeta.headVersionId === entry.headVersionId;

      if (unchanged && localMeta) {
        // Apply ACL tightening / placements if carried in manifest entry even when head unchanged.
        if (entry.acl !== undefined || entry.meta.aclOverrideRef) {
          core.applySyncedObject({
            namespace: ns,
            meta: entry.meta,
            versions: [],
            ...(entry.acl !== undefined ? { acl: entry.acl } : {}),
            ...(remoteManifest.authoritativeNodeId ? { authoritativeNodeId: remoteManifest.authoritativeNodeId } : {}),
            baseEpoch: remoteManifest.epoch,
            deferCommit: true,
          });
        }
        // If head blob was deferred in an earlier Meta-first run, still fetch missing head blob below.
        const headV = core.getVersion(ns, entry.objectId, entry.headVersionId);
        const headHex = headV ? versionBlobHex(headV, entry.meta.carrier) : entry.headVersionId.startsWith('sha256:') ? entry.headVersionId.slice(7) : null;
        if (headHex && !hasUsableLocalBlob(headHex) && entry.meta.carrier !== 'record_set') {
          staged.push({
            objectId: entry.objectId,
            meta: localMeta,
            versions: core.listVersions(ns, entry.objectId),
            placements: [],
            isNew: false,
            neededHexes: [{ hex: headHex, versionId: entry.headVersionId }],
            wasDivergent: false,
          });
        }
        continue;
      }

      // Fetch object version DAG metadata (no blobs downloaded in this phase).
      const pkg = await doGetJson<{
        meta: PigObjectMeta;
        versions: ObjectVersion[];
        acl?: ObjectAclSpec | null;
        placements?: PlacementSyncInfo[];
        authoritativeNodeId?: string;
      }>('/v1/data/sync/object', { ns, objectId: entry.objectId });

      const versions = Array.isArray(pkg.versions) ? pkg.versions : [];
      // Keep head consistent with verified manifest entry when available in DAG.
      const useMeta: PigObjectMeta = versions.some((v) => v.versionId === entry.headVersionId)
        ? { ...pkg.meta, headVersionId: entry.headVersionId }
        : pkg.meta;

      const isNew = !localMeta;
      const wasDivergent = Boolean(
        localMeta &&
          localMeta.headVersionId !== useMeta.headVersionId &&
          !core.isAncestorVersion(ns, entry.objectId, localMeta.headVersionId, useMeta.headVersionId) &&
          !core.isAncestorVersion(ns, entry.objectId, useMeta.headVersionId, localMeta.headVersionId),
      );

      const applied = core.landSyncedMetadataOnly({
        namespace: ns,
        meta: useMeta,
        versions,
        ...(pkg.acl !== undefined ? { acl: pkg.acl } : entry.acl !== undefined ? { acl: entry.acl } : {}),
        ...(pkg.placements ? { placements: pkg.placements } : {}),
        ...(remoteManifest.authoritativeNodeId ? { authoritativeNodeId: remoteManifest.authoritativeNodeId } : {}),
        baseEpoch: remoteManifest.epoch,
        baseManifestCommitSeq: remoteManifest.manifestCommitSeq,
      });

      if (applied.status === 'inserted' || applied.status === 'fast_forwarded' || applied.status === 'merged') {
        pulledObjectIds.add(entry.objectId);
        if (applied.conflicted) conflictIds.add(entry.objectId);
      } else if (wasDivergent) {
        // Divergent head will be merged after its blobs land.
        pulledObjectIds.add(entry.objectId);
      }

      const targetVersions = includeHistoryBlobs
        ? versions
        : versions.filter((v) => v.versionId === useMeta.headVersionId || v.versionId === entry.headVersionId);
      const seenHex = new Set<string>();
      const neededHexes: Array<{ hex: string; versionId: string }> = [];
      for (const v of targetVersions) {
        const hex = versionBlobHex(v, useMeta.carrier);
        if (!hex || seenHex.has(hex)) continue;
        seenHex.add(hex);
        if (!hasUsableLocalBlob(hex)) neededHexes.push({ hex, versionId: v.versionId });
      }
      metaStagedObjects++;
      staged.push({
        objectId: entry.objectId,
        meta: useMeta,
        versions,
        ...(pkg.acl !== undefined ? { acl: pkg.acl } : entry.acl !== undefined ? { acl: entry.acl } : {}),
        ...(pkg.placements ? { placements: pkg.placements } : {}),
        isNew,
        neededHexes,
        wasDivergent,
      });
    }

    // ---- Phase 2: Blob fetch (only head blobs by default). Supports streaming `.part` chunked resume with JSON base64 fallback. ----
    const preferStreaming = opts.streamBlobs !== false;
    const chunkBytes = Math.max(1024, Math.floor(opts.blobChunkBytes ?? 256 * 1024));
    for (const item of staged) {
      for (const { hex, versionId } of item.neededHexes) {
        const partDir = path.join(core.blobsDir, hex.slice(0, 2));
        const partPath = path.join(partDir, `${hex}.part`);
        try {
          const q = new URLSearchParams({
            hash: hex,
            ns,
            objectId: item.objectId,
            versionId,
            principal: callerPrincipal,
            ...(preferStreaming ? { stream: '1' } : {}),
          });
          const pathWithQuery = `/v1/data/sync/blob?${q.toString()}`;

          if (preferStreaming) {
            fs.mkdirSync(partDir, { recursive: true });
            let offset = fs.existsSync(partPath) ? fs.statSync(partPath).size : 0;
            let totalSize: number | null = null;
            let fellBackToJson = false;

            while (totalSize === null || offset < totalSize) {
              const rangeEnd = offset + chunkBytes - 1;
              const reqHeaders: Record<string, string> = {
                ...buildHeaders('GET', '/v1/data/sync/blob'),
                accept: 'application/octet-stream, application/json',
                range: `bytes=${offset}-${rangeEnd}`,
              };
              let blobRes: Response;
              try {
                blobRes = await fetchWithTimeout(
                  fetchImpl,
                  `${base}${pathWithQuery}`,
                  { method: 'GET', headers: reqHeaders },
                  blobTimeoutMs,
                );
              } catch (fetchErr) {
                const st = (fetchErr as { details?: { status?: number } })?.details?.status;
                if (st === 416 && offset > 0) {
                  // Local `.part` was larger than remote blob (stale partial); restart cleanly from 0 once.
                  try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
                  offset = 0;
                  totalSize = null;
                  continue;
                }
                throw fetchErr;
              }
              const hdrs = blobRes.headers as unknown as { get?: (k: string) => string | null };
              const ctype = (hdrs?.get?.('content-type') ?? '').toLowerCase();

              if (!ctype.includes('octet-stream')) {
                // Peer returned legacy JSON base64 response: clean up any partial file and import directly.
                try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
                const bj = (await blobRes.json()) as { dataBase64?: string; base64?: string };
                const b64 = bj.dataBase64 ?? bj.base64;
                if (typeof b64 !== 'string') {
                  throw new PigException('PIG_UPSTREAM_ERROR', 'Sync blob JSON response missing dataBase64');
                }
                const buf = Buffer.from(b64, 'base64');
                core.importBlob(buf, { expectedHash: hex, namespace: ns, mimeType: item.meta.mimeType, role: 'replica' });
                fellBackToJson = true;
                break;
              }

              const chunkBuf = Buffer.from(await blobRes.arrayBuffer());
              const contentRange = hdrs?.get?.('content-range') ?? '';
              const rangeMatch = contentRange.match(/^bytes\s+(\d+)-(\d+)\/(\d+)$/i);
              const xBlobSize = Number(hdrs?.get?.('x-blob-size') ?? '');

              if (blobRes.status === 206 && rangeMatch) {
                const srvStart = Number(rangeMatch[1]);
                const srvTotal = Number(rangeMatch[3]);
                if (srvStart !== offset) {
                  throw new PigException('PIG_UPSTREAM_ERROR', `Unexpected Content-Range start ${srvStart} != ${offset}`);
                }
                totalSize = srvTotal;
                fs.appendFileSync(partPath, chunkBuf);
                offset += chunkBuf.length;
                if (chunkBuf.length === 0 && offset < totalSize) {
                  throw new PigException('PIG_UPSTREAM_ERROR', 'Zero-length 206 chunk during streaming blob sync');
                }
              } else {
                // Full 200 octet-stream body (peer ignored Range or blob is empty).
                fs.writeFileSync(partPath, chunkBuf);
                totalSize = Number.isFinite(xBlobSize) && xBlobSize >= 0 ? xBlobSize : chunkBuf.length;
                offset = chunkBuf.length;
                break;
              }
            }

            if (!fellBackToJson) {
              // Streaming SHA-256 verification + atomic rename `.part` -> CAS final path.
              core.importBlobFile(partPath, { expectedHash: hex, namespace: ns, mimeType: item.meta.mimeType, role: 'replica' });
            }
          } else {
            const blobRes = await fetchWithTimeout(
              fetchImpl,
              `${base}${pathWithQuery}`,
              { method: 'GET', headers: buildHeaders('GET', '/v1/data/sync/blob') },
              blobTimeoutMs,
            );
            const ctype = (blobRes.headers as unknown as { get?: (k: string) => string | null })?.get?.('content-type') ?? '';
            let buf: Buffer;
            if (ctype.includes('octet-stream')) {
              buf = Buffer.from(await blobRes.arrayBuffer());
            } else {
              const bj = (await blobRes.json()) as { dataBase64?: string; base64?: string };
              const b64 = bj.dataBase64 ?? bj.base64;
              if (typeof b64 !== 'string') {
                throw new PigException('PIG_UPSTREAM_ERROR', 'Sync blob JSON response missing dataBase64');
              }
              buf = Buffer.from(b64, 'base64');
            }
            core.importBlob(buf, { expectedHash: hex, namespace: ns, mimeType: item.meta.mimeType, role: 'replica' });
          }

          pulledBlobs++;
          pendingBlobsMap.delete(`${item.objectId}:${versionId}`);
        } catch (err) {
          const e = err as { code?: string; details?: { reason?: unknown } };
          const isHashMismatch = e?.code === 'PIG_CONFLICT' || e?.details?.reason === 'blob_hash_mismatch';
          if (isHashMismatch || isIntegrityError(err)) {
            try { fs.rmSync(partPath, { force: true }); } catch { /* ignore */ }
            // Integrity/tamper failure: if we created a placeholder meta for a brand-new object, remove it so tampered
            // content never appears in local file listings; never persist corrupt bytes.
            if (item.isNew) {
              core.db.raw.prepare('DELETE FROM object_meta WHERE namespace = ? AND object_id = ?').run(ns, item.objectId);
              core.db.raw.prepare('DELETE FROM object_versions WHERE namespace = ? AND object_id = ?').run(ns, item.objectId);
              core.db.raw.prepare('DELETE FROM object_aux WHERE namespace = ? AND object_id = ?').run(ns, item.objectId);
              core.db.raw.prepare('DELETE FROM object_grants WHERE object_key = ?').run(`${ns}/${item.objectId}`);
              core.db.raw.prepare('DELETE FROM placement WHERE namespace = ? AND node_id = ? AND version_id = ?').run(ns, core.nodeId, `sha256:${hex}`);
            }
            throw err;
          }
          // Transient failure (timeout, offline, HTTP 503): KEEP `.part` on disk for resume and record pending blob fetch.
          pendingBlobsMap.set(`${item.objectId}:${versionId}`, {
            objectId: item.objectId,
            versionId,
            sha256Hex: hex,
            error: String(e?.code ?? (err as Error)?.name ?? 'fetch_failed'),
          });
          core.setPlacement({ namespace: ns, versionId: `sha256:${hex}`, nodeId: core.nodeId, role: 'cache', state: 'partial' });
        }
      }
    }

    // ---- Phase 3: Converge deferred divergent heads now that remote head blobs (should) exist locally. ----
    for (const item of staged) {
      if (!item.wasDivergent) continue;
      const curMeta = core.getMeta(ns, item.objectId);
      if (!curMeta || curMeta.headVersionId === item.meta.headVersionId) continue;
      const localHead = curMeta.headVersionId;
      const remoteHead = item.meta.headVersionId;
      if (core.isAncestorVersion(ns, item.objectId, remoteHead, localHead)) continue; // local already descends from remote
      if (core.isAncestorVersion(ns, item.objectId, localHead, remoteHead)) continue; // already fast-forwarded

      const remoteV = item.versions.find((v) => v.versionId === remoteHead);
      const rHex = remoteV ? versionBlobHex(remoteV, item.meta.carrier) : null;
      if (rHex && item.meta.carrier !== 'record_set' && !hasUsableLocalBlob(rHex)) {
        // Cannot 3-way merge bytes that are still offline; preserve local branch and retry on next sync.
        continue;
      }
      try {
        const merged = core.mergeObject(item.objectId, localHead, remoteHead, {
          namespace: ns,
          message: 'Meta-first sync three-way merge',
        });
        pulledObjectIds.add(item.objectId);
        if (merged.conflictStatus === 'conflicted') conflictIds.add(item.objectId);
      } catch {
        // Keep local branch head; pending_changes / next sync can retry merge.
      }
    }

    // Re-index objects whose metadata landed in Phase 1 (now blobs may be local; conflicted skipped automatically).
    for (const item of staged) {
      try {
        core.indexObject(item.objectId, { namespace: ns });
      } catch {
        // derived index only
      }
    }
    if (pendingBlobsMap.size > 0) core.setKv(`pending_blob_fetch:${ns}`, [...pendingBlobsMap.values()]);
    else core.deleteKv(`pending_blob_fetch:${ns}`);
  };

  const pushPhase = async (): Promise<{ remoteManifest: SyncManifestSummary; responseAuthorityId?: string; responseEpoch?: number }> => {
    const remoteManifest = await fetchRemoteManifest();
    const remoteById = new Map<string, SyncManifestObjectEntry>();
    for (const e of remoteManifest.objects) remoteById.set(e.objectId, e);

    const localRows = core.db.raw
      .prepare('SELECT object_id FROM object_meta WHERE namespace = ? ORDER BY object_id ASC')
      .all(ns) as Array<{ object_id: string }>;

    let responseAuthorityId: string | undefined;
    let responseEpoch: number | undefined;

    for (const row of localRows) {
      const meta = core.getMeta(ns, row.object_id);
      if (!meta) continue;
      const re = remoteById.get(meta.objectId);
      const remoteVids = new Set(re?.versionIds ?? []);
      const hasUnpushedHead = !re || !remoteVids.has(meta.headVersionId);
      if (!hasUnpushedHead) continue;

      const versions = core.listVersions(ns, meta.objectId);
      const missingVersions = re ? versions.filter((v) => !remoteVids.has(v.versionId)) : versions;
      const blobsBase64: Record<string, string> = {};
      const seenHex = new Set<string>();
      const versionsForBlob = [...missingVersions, ...versions.filter((v) => v.versionId === meta.headVersionId)];
      for (const v of versionsForBlob) {
        const hex = versionBlobHex(v, meta.carrier);
        if (!hex || seenHex.has(hex)) continue;
        seenHex.add(hex);
        try {
          const buf = core.getBlobByVersion(`sha256:${hex}`, { namespace: ns, allowUnpinned: true });
          blobsBase64[hex] = buf.toString('base64');
        } catch {
          // blob body not local — peer can still fetch version metadata; never fabricate bytes
        }
      }

      const pkg: SyncObjectPackage = {
        namespace: ns,
        meta,
        versions,
        ...(Object.keys(blobsBase64).length > 0 ? { blobsBase64 } : {}),
        authoritativeNodeId: getAuthoritativeNodeId(core, ns),
        baseManifestCommitSeq: remoteManifest.manifestCommitSeq,
        baseEpoch: remoteManifest.epoch,
        sourceNodeId: core.nodeId,
        acl: core.getObjectAclSpec(ns, meta.objectId),
        placements: core.listObjectPlacements(ns, meta.objectId),
      };
      try {
        const rj = await doPostJson<{
          ok?: boolean;
          results?: SyncApplyResult[];
          applied?: number;
          authoritativeNodeId?: string;
          epoch?: number;
        }>('/v1/data/sync/propose', { namespace: ns, packages: [pkg], baseEpoch: remoteManifest.epoch });
        responseAuthorityId = rj.authoritativeNodeId ?? responseAuthorityId;
        responseEpoch = rj.epoch ?? responseEpoch;
        const appliedList = Array.isArray(rj.results) ? rj.results : [];
        if (appliedList.length > 0) {
          for (const r of appliedList) {
            if (r.status !== 'noop' && r.status !== 'local_ahead') pushedObjects++;
            if (r.conflicted) conflictIds.add(r.objectId);
          }
        } else {
          pushedObjects += Number(rj.applied ?? 1);
        }
      } catch (err) {
        // Stale epoch fencing on push: queue local branch into pending_changes and surface rejection to caller.
        if ((err as { code?: string })?.code === 'PIG_PRECONDITION_FAILED') {
          try {
            core.queuePendingProposal(ns, {
              origin: 'push_rejected_stale_epoch',
              objectId: meta.objectId,
              localHeadVersionId: meta.headVersionId,
              pkg: { ...pkg, blobsBase64: undefined },
            });
          } catch {
            // ignore queue persistence error while rethrowing fencing failure
          }
        }
        throw err;
      }
    }
    return { remoteManifest, ...(responseAuthorityId ? { responseAuthorityId } : {}), ...(responseEpoch !== undefined ? { responseEpoch } : {}) };
  };

  // After exchanging proposals, adopt canonical ManifestRoot from authority & close merged pending_changes rows.
  const convergeCanonicalView = async (remoteManifest: SyncManifestSummary, peerAuthorityId?: string): Promise<ManifestRoot | null> => {
    const authorityId = peerAuthorityId ?? remoteManifest.authoritativeNodeId;
    if (authorityId && authorityId !== getAuthoritativeNodeId(core, ns)) {
      core.updateLocalAuthorityPointer(ns, authorityId, remoteManifest.epoch);
    }
    // Check whether every local head is contained in remote DAG (no unmerged local-only branch).
    let unmergedLocal = false;
    const localRows = core.db.raw.prepare('SELECT object_id FROM object_meta WHERE namespace = ?').all(ns) as Array<{ object_id: string }>;
    const remoteById = new Map<string, SyncManifestObjectEntry>();
    for (const e of remoteManifest.objects) remoteById.set(e.objectId, e);
    for (const r of localRows) {
      const m = core.getMeta(ns, r.object_id);
      if (!m) continue;
      const re = remoteById.get(r.object_id);
      if (re && !re.versionIds.includes(m.headVersionId)) unmergedLocal = true;
      if (!re && m.lifecycle !== 'deleted_tombstone') unmergedLocal = true;
    }

    if (!unmergedLocal && remoteManifest.manifestRoot) {
      try {
        core.adoptCanonicalManifestRoot(remoteManifest.manifestRoot, {
          ...(remoteManifest.authorityPublicKeyPem ? { publicKeyPem: remoteManifest.authorityPublicKeyPem } : {}),
          authoritativeNodeId: remoteManifest.authoritativeNodeId,
        });
        // Mark pending proposals whose branch head is now part of canonical version DAG as merged.
        for (const p of core.listPendingChanges(ns)) {
          if (p.status !== 'pending') continue;
          const lvid = String(p.proposal.localHeadVersionId ?? '');
          const oid = String(p.proposal.objectId ?? '');
          const re = oid ? remoteById.get(oid) : undefined;
          if (lvid && re && (re.versionIds.includes(lvid) || core.isAncestorVersion(ns, oid, lvid, re.headVersionId))) {
            const row = core.db.raw.prepare('SELECT proposal_json FROM pending_changes WHERE id = ?').get(p.id) as { proposal_json: string };
            const j = JSON.parse(row.proposal_json) as Record<string, unknown>;
            j.status = 'merged';
            j.mergedByAuthority = remoteManifest.authoritativeNodeId;
            core.db.raw.prepare('UPDATE pending_changes SET proposal_json = ? WHERE id = ?').run(JSON.stringify(j), p.id);
          }
        }
      } catch {
        // Canonical adopt failed verification — keep current local root; integrity error already surfaced if earlier.
      }
    }
    return core.getManifestRoot(ns);
  };

  let lastRemoteManifest: SyncManifestSummary | null = null;
  if (mode === 'pull' || mode === 'both') {
    lastRemoteManifest = await fetchRemoteManifest(true);
    await pullPhase(lastRemoteManifest);
  } else if (mode === 'push') {
    lastRemoteManifest = await fetchRemoteManifest();
    const nsAuthority = getAuthoritativeNodeId(core, ns);
    if (core.getManifestRoot(ns) === null || nsAuthority !== core.nodeId) {
      await pullPhase(lastRemoteManifest);
    }
  }

  const initialPullIncrementalStats = lastIncrementalStats;
  if (mode === 'push' || mode === 'both') {
    await pushPhase();
    // Refresh remote view after push so any authority-side merges/fast-forwards land locally too.
    const postPushRemote = await fetchRemoteManifest();
    lastRemoteManifest = postPushRemote;
    // Pull any objects changed on authority during push (e.g. server merged concurrent branches).
    const hasRemoteNewer = postPushRemote.objects.some((e) => {
      const lm = core.getMeta(ns, e.objectId);
      return lm && lm.headVersionId !== e.headVersionId && !core.isAncestorVersion(ns, e.objectId, e.headVersionId, lm.headVersionId);
    });
    if (hasRemoteNewer) {
      await pullPhase(postPushRemote);
    }
    await convergeCanonicalView(postPushRemote);
  } else if (lastRemoteManifest && mode === 'pull') {
    await convergeCanonicalView(lastRemoteManifest);
  }

  let localAuthority = getAuthoritativeNodeId(core, ns);
  if (core.getManifestRoot(ns) === null && lastRemoteManifest?.authoritativeNodeId) {
    localAuthority = lastRemoteManifest.authoritativeNodeId;
  }
  const localRoot = core.getManifestRoot(ns);
  return {
    namespace: ns,
    pulledObjects: pulledObjectIds.size,
    pulledBlobs,
    pushedObjects,
    conflicts: conflictIds.size,
    authoritativeNodeId: localAuthority,
    manifestRoot: localRoot ?? lastRemoteManifest?.manifestRoot ?? null,
    conflictObjectIds: [...conflictIds],
    ...(pendingBlobsMap.size > 0 ? { pendingBlobs: [...pendingBlobsMap.values()] } : {}),
    ...(metaStagedObjects > 0 ? { metaStagedObjects } : {}),
    ...(initialPullIncrementalStats ? { incrementalSync: initialPullIncrementalStats } : {}),
  };
}

export class DataSyncClient {
  constructor(private readonly core: DataCore) {}

  syncWithPeer(peerBaseUrl: string, opts: SyncWithPeerOptions): Promise<SyncWithPeerResult> {
    return runDataSync(this.core, peerBaseUrl, opts);
  }
}
