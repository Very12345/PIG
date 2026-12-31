import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { SqliteDb, tokenizeForFts, buildFtsQuery, cosine } from '@pig/storage';
import type { PigObjectMeta, SearchHit } from './types.js';

export interface SearchHost {
  readonly dir: string;
  readonly nodeId: string;
  readonly defaultPrincipal: string;
  readonly defaultEmbeddingModelId?: string;
  activeIndexEpoch: number;
  embedFn?: (texts: string[], modelId?: string) => Promise<number[][]> | number[][];
  listNamespaces(): string[];
  listActiveObjectsPage(namespace: string, cursor: string | null, limit: number): PigObjectMeta[];
  getAllActiveMetas(namespace?: string): PigObjectMeta[];
  getObjectMeta(namespace: string, objectId: string): PigObjectMeta | null;
  hasVersion(namespace: string, objectId: string, versionId: string): boolean;
  getIndexableText(meta: PigObjectMeta): { text: string | null; pendingFetch: boolean };
  checkAccess(principal: string, namespace: string, objectId: string, action: string): boolean;
  getManifestCommitSeq(namespace: string): number;
  getKv<T>(key: string): T | undefined;
  setKv(key: string, value: unknown): void;
  deleteKv(key: string): void;
  runKvTx(fn: () => void): void;
}

export interface BuildState {
  indexEpoch: number;
  state: 'building' | 'done';
  batchSize: number;
  embeddingModelId?: string;
  namespaces: string[];
  cursors: Record<string, string | null>;
  startSeqs: Record<string, number>;
  pendingBlobFetch: Array<{ namespace: string; objectId: string; versionId: string }>;
  startedAt: string;
}

export class SearchIndexManager {
  readonly searchRoot: string;
  private handles = new Map<string, SqliteDb>();
  private host: SearchHost;
  private pendingEmbeddings = new Set<Promise<void>>();
  private closed = false;

  constructor(host: SearchHost) {
    this.host = host;
    this.searchRoot = path.join(host.dir, 'search-index');
    fs.mkdirSync(this.searchRoot, { recursive: true });
  }

  private indexFilePath(ns: string, epoch: number): string {
    return path.join(this.searchRoot, ns, `index_${epoch}.db`);
  }

  private getDb(ns: string, epoch: number, create = true): SqliteDb | null {
    const key = `${ns}:${epoch}`;
    const cached = this.handles.get(key);
    if (cached) return cached;
    const file = this.indexFilePath(ns, epoch);
    if (!create && !fs.existsSync(file)) return null;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const db = new SqliteDb(file);
    db.raw.exec(`
CREATE TABLE IF NOT EXISTS chunks(
  object_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  indexed_version_id TEXT NOT NULL,
  chunk_id TEXT NOT NULL,
  text TEXT NOT NULL,
  tokenized TEXT NOT NULL,
  ordinal INTEGER NOT NULL,
  PRIMARY KEY(object_id, chunk_id)
);
CREATE INDEX IF NOT EXISTS idx_chunks_object_id ON chunks(object_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(tokenized, object_id UNINDEXED, chunk_id UNINDEXED);
CREATE TABLE IF NOT EXISTS index_meta(
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`);
    this.handles.set(key, db);
    return db;
  }

  private closeEpochDbs(epoch: number): void {
    for (const [key, db] of [...this.handles.entries()]) {
      if (key.endsWith(`:${epoch}`)) {
        try {
          db.close();
        } catch {
          // ignore close error
        }
        this.handles.delete(key);
      }
    }
  }

  private removeEpochFiles(epoch: number): void {
    this.closeEpochDbs(epoch);
    for (const ns of this.host.listNamespaces()) {
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          fs.rmSync(this.indexFilePath(ns, epoch) + suffix, { force: true });
        } catch {
          // best-effort async cleanup
        }
      }
    }
  }

  private ensureModelTable(db: SqliteDb, modelId: string): string {
    const hash = createHash('sha256').update(modelId).digest('hex').slice(0, 16);
    const table = `embeddings_${hash}`;
    db.raw.exec(
      `CREATE TABLE IF NOT EXISTS ${table}(chunk_id TEXT PRIMARY KEY, object_id TEXT NOT NULL, model_id TEXT NOT NULL, vector_json TEXT NOT NULL)`,
    );
    return table;
  }

  private chunkText(text: string): string[] {
    const size = 1500;
    const overlap = 200;
    const step = size - overlap;
    if (text.length === 0) return [''];
    const chunks: string[] = [];
    for (let i = 0; i < text.length; i += step) {
      chunks.push(text.slice(i, i + size));
      if (i + size >= text.length) break;
    }
    return chunks;
  }

  private removeVectorsForObject(db: SqliteDb, objectId: string): void {
    try {
      const tables = db.raw
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'embeddings_%'")
        .all() as Array<{ name: string }>;
      for (const t of tables) {
        db.raw.prepare(`DELETE FROM ${t.name} WHERE object_id = ?`).run(objectId);
      }
    } catch {
      // best-effort cleanup of derived vectors
    }
  }

  private writeObjectChunks(db: SqliteDb, meta: PigObjectMeta, text: string, modelId?: string): number {
    const effectiveModelId = modelId ?? this.host.defaultEmbeddingModelId;
    const versionId = meta.headVersionId;
    const pieces = this.chunkText(text);
    const tokenizedPieces = pieces.map((p) => tokenizeForFts(p));
    let vectors: Array<number[] | Float32Array> | null = null;
    let pendingVectorsPromise: Promise<unknown> | null = null;
    let modelTable: string | null = null;

    if (effectiveModelId && this.host.embedFn) {
      try {
        const res = this.host.embedFn(pieces, effectiveModelId);
        if (Array.isArray(res)) {
          vectors = res as Array<number[] | Float32Array>;
        } else if (res && typeof (res as Promise<unknown>).then === 'function') {
          pendingVectorsPromise = Promise.resolve(res);
        }
      } catch {
        vectors = null;
        pendingVectorsPromise = null;
      }
      if (vectors || pendingVectorsPromise) modelTable = this.ensureModelTable(db, effectiveModelId);
    }

    db.tx(() => {
      db.raw.prepare('DELETE FROM chunks WHERE object_id = ?').run(meta.objectId);
      db.raw.prepare('DELETE FROM chunks_fts WHERE object_id = ?').run(meta.objectId);
      if (modelTable) {
        db.raw.prepare(`DELETE FROM ${modelTable} WHERE object_id = ?`).run(meta.objectId);
      } else {
        this.removeVectorsForObject(db, meta.objectId);
      }
      const insChunk = db.raw.prepare(
        'INSERT INTO chunks(object_id, namespace, indexed_version_id, chunk_id, text, tokenized, ordinal) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const insFts = db.raw.prepare('INSERT INTO chunks_fts(tokenized, object_id, chunk_id) VALUES (?, ?, ?)');
      const insVec = modelTable
        ? db.raw.prepare(`INSERT OR REPLACE INTO ${modelTable}(chunk_id, object_id, model_id, vector_json) VALUES (?, ?, ?, ?)`)
        : null;
      for (let i = 0; i < pieces.length; i++) {
        const cid = `${meta.objectId}#${i}`;
        insChunk.run(meta.objectId, meta.namespace, versionId, cid, pieces[i], tokenizedPieces[i], i);
        insFts.run(tokenizedPieces[i], meta.objectId, cid);
        const vec = vectors?.[i];
        if (insVec && vec && effectiveModelId) {
          const arr = vec instanceof Float32Array ? Array.from(vec) : vec;
          if (Array.isArray(arr)) insVec.run(cid, meta.objectId, effectiveModelId, JSON.stringify(arr));
        }
      }
      db.raw
        .prepare('INSERT OR REPLACE INTO index_meta(key, value) VALUES (?, ?)')
        .run(`indexed_version:${meta.objectId}`, versionId);
    });

    if (pendingVectorsPromise && effectiveModelId) {
      const mId = effectiveModelId;
      const chunkIds = pieces.map((_, i) => `${meta.objectId}#${i}`);
      const task: Promise<void> = pendingVectorsPromise
        .then((raw) => {
          if (this.closed || !Array.isArray(raw) || raw.length === 0) return;
          db.tx(() => {
            const tbl = this.ensureModelTable(db, mId);
            const insVec = db.raw.prepare(
              `INSERT OR REPLACE INTO ${tbl}(chunk_id, object_id, model_id, vector_json) VALUES (?, ?, ?, ?)`,
            );
            for (let i = 0; i < chunkIds.length; i++) {
              const v = raw[i] as number[] | Float32Array | undefined;
              if (!v) continue;
              const arr = v instanceof Float32Array ? Array.from(v) : Array.isArray(v) ? v : null;
              if (!arr) continue;
              const row = db.raw
                .prepare('SELECT object_id, indexed_version_id FROM chunks WHERE chunk_id = ?')
                .get(chunkIds[i]) as { object_id?: string; indexed_version_id?: string } | undefined;
              // Version fence: never let a slow older-version embedding overwrite newer version vectors.
              if (row?.object_id === meta.objectId && row.indexed_version_id === versionId) {
                insVec.run(chunkIds[i], meta.objectId, mId, JSON.stringify(arr));
              }
            }
          });
        })
        .catch(() => {
          // Embedding failure never corrupts FTS or creates unhandled rejections.
        })
        .finally(() => {
          this.pendingEmbeddings.delete(task);
        });
      this.pendingEmbeddings.add(task);
    }

    return pieces.length;
  }

  /** Wait for all outstanding async embedding vector writes to commit to SQLite. */
  async flushPendingEmbeddings(): Promise<void> {
    while (this.pendingEmbeddings.size > 0) {
      await Promise.all([...this.pendingEmbeddings]);
    }
  }

  /** Alias used by preflight / shutdown hooks. */
  async flushIndexWrites(): Promise<void> {
    return this.flushPendingEmbeddings();
  }

  indexObject(objectId: string, namespace?: string, opts?: { embeddingModelId?: string }): { indexed: boolean; versionId?: string; chunks?: number; pending?: boolean; conflicted?: boolean } {
    let meta: PigObjectMeta | null = namespace ? this.host.getObjectMeta(namespace, objectId) : null;
    if (!meta) {
      for (const ns of this.host.listNamespaces()) {
        const m = this.host.getObjectMeta(ns, objectId);
        if (m) {
          meta = m;
          break;
        }
      }
    }
    if (!meta) return { indexed: false };
    const db = this.getDb(meta.namespace, this.host.activeIndexEpoch, true)!;
    if (meta.lifecycle !== 'active') {
      db.tx(() => {
        db.raw.prepare('DELETE FROM chunks WHERE object_id = ?').run(meta.objectId);
        db.raw.prepare('DELETE FROM chunks_fts WHERE object_id = ?').run(meta.objectId);
      });
      return { indexed: false, versionId: meta.headVersionId };
    }
    const { text } = this.host.getIndexableText(meta);
    if (text === null) {
      return { indexed: false, versionId: meta.headVersionId, pending: true };
    }
    const chunks = this.writeObjectChunks(db, meta, text, opts?.embeddingModelId);
    return { indexed: true, versionId: meta.headVersionId, chunks };
  }

  removeObject(namespace: string, objectId: string): void {
    const db = this.getDb(namespace, this.host.activeIndexEpoch, false);
    if (!db) return;
    db.tx(() => {
      db.raw.prepare('DELETE FROM chunks WHERE object_id = ?').run(objectId);
      db.raw.prepare('DELETE FROM chunks_fts WHERE object_id = ?').run(objectId);
      this.removeVectorsForObject(db, objectId);
    });
  }

  rebuildIndex(opts?: {
    embeddingModelId?: string;
    namespace?: string;
    batchSize?: number;
    resume?: boolean;
    stopAfterBatches?: number;
  }): {
    completed: boolean;
    activeIndexEpoch: number;
    indexEpoch: number;
    previousEpoch: number;
    rebuildCursor: Record<string, string | null>;
    indexedObjects: number;
    pendingBlobFetch: Array<{ namespace: string; objectId: string; versionId: string }>;
    startSeqs: Record<string, number>;
  } {
    let build: BuildState | undefined = opts?.resume ? this.host.getKv<BuildState>('search_index_build') : undefined;
    if (build && build.state !== 'building') build = undefined;
    const previousEpoch = this.host.activeIndexEpoch;

    if (!build) {
      let nextEpoch = previousEpoch + 1;
      // Avoid colliding with leftover building DB files from interrupted earlier runs.
      const nsList = this.host.listNamespaces();
      const usedEpochs = new Set<number>();
      for (const ns of nsList) {
        const dir = path.join(this.searchRoot, ns);
        if (fs.existsSync(dir)) {
          for (const f of fs.readdirSync(dir)) {
            const m = /^index_(\d+)\.db$/.exec(f);
            if (m) usedEpochs.add(Number(m[1]));
          }
        }
      }
      while (usedEpochs.has(nextEpoch) && nextEpoch !== previousEpoch) nextEpoch++;
      build = {
        indexEpoch: nextEpoch,
        state: 'building',
        batchSize: Math.max(1, opts?.batchSize ?? 50),
        embeddingModelId: opts?.embeddingModelId,
        namespaces: nsList,
        cursors: Object.fromEntries(nsList.map((ns) => [ns, null])),
        startSeqs: Object.fromEntries(nsList.map((ns) => [ns, this.host.getManifestCommitSeq(ns)])),
        pendingBlobFetch: [],
        startedAt: new Date().toISOString(),
      };
      // Fresh green DB files for this build epoch.
      for (const ns of nsList) {
        this.closeEpochDbs(nextEpoch);
        for (const suffix of ['', '-wal', '-shm']) {
          fs.rmSync(this.indexFilePath(ns, nextEpoch) + suffix, { force: true });
        }
      }
      this.host.setKv('search_index_build', build);
    }

    const st = build;
    for (const ns of st.namespaces) this.getDb(ns, st.indexEpoch, true);

    const pendingMap = new Map<string, { namespace: string; objectId: string; versionId: string }>();
    for (const p of st.pendingBlobFetch) pendingMap.set(`${p.namespace}:${p.objectId}`, p);
    const indexedObjectIds = new Set<string>();

    let batchesRun = 0;
    let hasMore = true;
    while (hasMore) {
      hasMore = false;
      for (const ns of st.namespaces) {
        const cursor = st.cursors[ns] ?? null;
        const batch = this.host.listActiveObjectsPage(ns, cursor, st.batchSize);
        if (batch.length === 0) continue;
        const db = this.getDb(ns, st.indexEpoch, true)!;
        for (const meta of batch) {
          st.cursors[ns] = meta.objectId;
          if (meta.lifecycle !== 'active') continue;
          const { text, pendingFetch } = this.host.getIndexableText(meta);
          if (text === null) {
            if (pendingFetch) pendingMap.set(`${ns}:${meta.objectId}`, { namespace: ns, objectId: meta.objectId, versionId: meta.headVersionId });
            continue;
          }
          this.writeObjectChunks(db, meta, text, st.embeddingModelId);
          indexedObjectIds.add(`${ns}:${meta.objectId}`);
        }
        this.host.setKv('search_index_build', st);
        if (batch.length === st.batchSize) hasMore = true;
      }
      batchesRun++;
      if (opts?.stopAfterBatches && batchesRun >= opts.stopAfterBatches && hasMore) {
        return {
          completed: false,
          activeIndexEpoch: previousEpoch,
          indexEpoch: st.indexEpoch,
          previousEpoch,
          rebuildCursor: { ...st.cursors },
          indexedObjects: indexedObjectIds.size,
          pendingBlobFetch: [...pendingMap.values()],
          startSeqs: st.startSeqs,
        };
      }
    }

    // Catch-up pass: ensure every current active object has its latest head indexed in the green DB,
    // and remove any object that is no longer active (handles writes between batches / resumes).
    let expectedIndexable = 0;
    for (const ns of st.namespaces) {
      const db = this.getDb(ns, st.indexEpoch, true)!;
      const activeMetas = this.host.getAllActiveMetas(ns).filter((m) => m.lifecycle === 'active');
      const activeIds = new Set(activeMetas.map((m) => m.objectId));
      for (const m of activeMetas) {
        const { text, pendingFetch } = this.host.getIndexableText(m);
        if (text === null) {
          if (pendingFetch) pendingMap.set(`${ns}:${m.objectId}`, { namespace: ns, objectId: m.objectId, versionId: m.headVersionId });
          continue;
        }
        expectedIndexable++;
        const row = db.raw
          .prepare('SELECT indexed_version_id FROM chunks WHERE object_id = ? LIMIT 1')
          .get(m.objectId) as { indexed_version_id?: string } | undefined;
        if (!row || row.indexed_version_id !== m.headVersionId) {
          this.writeObjectChunks(db, m, text, st.embeddingModelId);
        }
      }
      const existing = db.raw.prepare('SELECT DISTINCT object_id AS oid FROM chunks').all() as Array<{ oid: string }>;
      for (const { oid } of existing) {
        if (!activeIds.has(oid)) {
          db.tx(() => {
            db.raw.prepare('DELETE FROM chunks WHERE object_id = ?').run(oid);
            db.raw.prepare('DELETE FROM chunks_fts WHERE object_id = ?').run(oid);
          });
        }
      }
    }

    // Atomic switch of activeIndexEpoch in manifest DB transaction, then swap in-memory epoch.
    this.host.runKvTx(() => {
      this.host.setKv('activeIndexEpoch', st.indexEpoch);
      this.host.setKv('activeIndexNamespaces', st.namespaces);
      st.state = 'done';
      st.pendingBlobFetch = [...pendingMap.values()];
      this.host.setKv('search_index_build', st);
    });
    this.host.activeIndexEpoch = st.indexEpoch;

    // Clean old blue index files after switch (close SQLite handles first for Windows file locks).
    if (previousEpoch !== st.indexEpoch) this.removeEpochFiles(previousEpoch);

    return {
      completed: true,
      activeIndexEpoch: st.indexEpoch,
      indexEpoch: st.indexEpoch,
      previousEpoch,
      rebuildCursor: { ...st.cursors },
      indexedObjects: expectedIndexable,
      pendingBlobFetch: [...pendingMap.values()],
      startSeqs: st.startSeqs,
    };
  }

  getStatus(): { activeIndexEpoch: number; building?: BuildState } {
    return {
      activeIndexEpoch: this.host.activeIndexEpoch,
      building: this.host.getKv<BuildState>('search_index_build'),
    };
  }

  search(opts: {
    namespace?: string;
    query: string;
    limit?: number;
    caller?: unknown;
    embedding?: Float32Array | number[];
    embeddingModelId?: string;
    includeStale?: boolean;
    includeConflicted?: boolean;
    requireCaller?: boolean;
  }): SearchHit[] {
    if (opts?.requireCaller === true && (opts.caller === undefined || opts.caller === null)) {
      return [];
    }
    const query = opts?.query ?? '';
    const ftsQuery = buildFtsQuery(query);
    if (!ftsQuery) return [];
    const limit = opts?.limit ?? 20;
    const candidateLimit = Math.max(50, limit);
    const nsList = opts?.namespace ? [opts.namespace] : this.host.listNamespaces();
    const epoch = this.host.activeIndexEpoch;

    interface Candidate {
      objectId: string;
      namespace: string;
      indexedVersionId: string;
      chunkId: string;
      text: string;
      bm25Rank?: number;
      vecSim?: number;
      rrf: number;
    }
    const byChunk = new Map<string, Candidate>();

    for (const ns of nsList) {
      const db = this.getDb(ns, epoch, false);
      if (!db) continue;
      let rows: Array<{ object_id: string; chunk_id: string; rank: number }> = [];
      try {
        rows = db.raw
          .prepare(
            `SELECT object_id AS object_id, chunk_id AS chunk_id, bm25(chunks_fts) AS rank
             FROM chunks_fts
             WHERE chunks_fts MATCH ?
             ORDER BY rank ASC LIMIT ?`,
          )
          .all(ftsQuery, candidateLimit) as typeof rows;
      } catch {
        rows = [];
      }
      rows.forEach((r, idx) => {
        const cRow = db.raw
          .prepare('SELECT text, indexed_version_id FROM chunks WHERE chunk_id = ?')
          .get(r.chunk_id) as { text: string; indexed_version_id: string } | undefined;
        if (!cRow) return;
        const key = `${ns}:${r.chunk_id}`;
        const prev = byChunk.get(key);
        const add = 1 / (60 + idx + 1);
        byChunk.set(key, {
          objectId: r.object_id,
          namespace: ns,
          indexedVersionId: cRow.indexed_version_id,
          chunkId: r.chunk_id,
          text: cRow.text,
          bm25Rank: r.rank,
          rrf: (prev ? prev.rrf : 0) + add,
        });
      });

      // Optional vector similarity fusion strictly isolated by embeddingModelId.
      if (opts?.embedding && opts?.embeddingModelId) {
        const tableHash = createHash('sha256').update(opts.embeddingModelId).digest('hex').slice(0, 16);
        const table = `embeddings_${tableHash}`;
        const tExists = db.raw
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name=?")
          .get(table);
        if (tExists) {
          const qVec = opts.embedding instanceof Float32Array ? opts.embedding : new Float32Array(opts.embedding);
          const vRows = db.raw.prepare(`SELECT chunk_id, vector_json FROM ${table} WHERE model_id = ?`).all(opts.embeddingModelId) as Array<{
            chunk_id: string;
            vector_json: string;
          }>;
          const scored: Array<{ chunk_id: string; sim: number }> = [];
          for (const vr of vRows) {
            try {
              const arr = JSON.parse(vr.vector_json) as number[];
              scored.push({ chunk_id: vr.chunk_id, sim: cosine(qVec, new Float32Array(arr)) });
            } catch {
              // skip malformed vector
            }
          }
          scored.sort((a, b) => b.sim - a.sim);
          scored.slice(0, candidateLimit).forEach((s, idx) => {
            const cRow = db.raw
              .prepare('SELECT object_id, indexed_version_id, text FROM chunks WHERE chunk_id = ?')
              .get(s.chunk_id) as { object_id: string; indexed_version_id: string; text: string } | undefined;
            if (!cRow) return;
            const key = `${ns}:${s.chunk_id}`;
            const prev = byChunk.get(key);
            if (prev) {
              prev.vecSim = s.sim;
              prev.rrf += 1 / (60 + idx + 1);
            } else {
              byChunk.set(key, {
                objectId: cRow.object_id,
                namespace: ns,
                indexedVersionId: cRow.indexed_version_id,
                chunkId: s.chunk_id,
                text: cRow.text,
                vecSim: s.sim,
                rrf: 1 / (60 + idx + 1),
              });
            }
          });
        }
      }
    }

    const principal = opts.caller !== undefined && opts.caller !== null
      ? (typeof opts.caller === 'string' ? opts.caller : (opts.caller as Record<string, string>).principalId ?? (opts.caller as Record<string, string>).id)
      : this.host.defaultPrincipal;

    const sorted = [...byChunk.values()].sort((a, b) => b.rrf - a.rrf);
    const hits: SearchHit[] = [];
    for (const c of sorted) {
      if (hits.length >= limit) break;
      const meta = this.host.getObjectMeta(c.namespace, c.objectId);
      // Real-time manifest meta lifecycle + ACL + current headVersionId checks (never trust index).
      if (!meta || meta.lifecycle !== 'active') continue;
      const isConflicted = meta.conflictStatus === 'conflicted';
      if (isConflicted && !opts.includeConflicted) continue;
      if (!this.host.checkAccess(principal, c.namespace, c.objectId, 'read')) continue;
      if (meta.headVersionId !== c.indexedVersionId) {
        if (!opts.includeStale) continue;
        if (!this.host.hasVersion(c.namespace, c.objectId, c.indexedVersionId)) continue;
      } else if (!this.host.hasVersion(c.namespace, c.objectId, meta.headVersionId)) {
        continue;
      }
      const title = meta.attrs && typeof meta.attrs.title === 'string' ? (meta.attrs.title as string) : undefined;
      hits.push({
        objectId: c.objectId,
        namespace: c.namespace,
        versionId: meta.headVersionId,
        indexedVersionId: c.indexedVersionId,
        resolvedVersion: meta.headVersionId,
        chunkId: c.chunkId,
        text: c.text,
        snippet: c.text.slice(0, 200),
        score: c.rrf,
        rank: c.bm25Rank,
        ...(meta.headVersionId !== c.indexedVersionId ? { stale_index: true } : {}),
        logicalPath: meta.logicalPath,
        ...(title !== undefined ? { title } : {}),
        meta,
        ...(isConflicted
          ? {
              conflict: true,
              conflictStatus: 'conflicted' as const,
              conflictWarning: `Object ${meta.objectId} has unresolved merge conflicts — do not treat content as established fact.`,
            }
          : {}),
      });
    }
    return hits;
  }

  closeAll(): void {
    this.closed = true;
    for (const db of this.handles.values()) {
      try {
        db.close();
      } catch {
        // ignore
      }
    }
    this.handles.clear();
  }
}
