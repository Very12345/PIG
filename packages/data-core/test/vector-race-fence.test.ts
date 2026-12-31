import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataCore } from '../src/index.js';

describe('F-52 SearchIndexManager async embedding version fence (PLAN §6 Search Index vector isolation)', () => {
  const cleanups: Array<() => void> = [];
  afterEach(() => {
    for (const fn of cleanups.splice(0).reverse()) { try { fn(); } catch { /* ignore */ } }
  });

  it('late-arriving older-version async embeddings never overwrite newer-version vectors after flushPendingEmbeddings, and vector fusion uses only current vectors', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vrace-'));
    const deferreds: Array<{ text: string; resolve: (v: number[][]) => void }> = [];
    const core = new DataCore({
      dir,
      nodeId: 'node_vrace_test',
      embeddingModelId: 'model-A',
      embedFn: (texts: string[]) => new Promise<number[][]>((resolve) => {
        deferreds.push({ text: texts.join(' '), resolve });
      }),
    });
    cleanups.push(() => {
      try { core.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    const metaV1 = core.createObject(
      { namespace: 'docs', logicalPath: '/race.txt', kind: 'note', data: 'alpha-v1-only-token body', mimeType: 'text/plain' },
      'local-user',
    );
    const objectId = metaV1.objectId;
    const headV1 = metaV1.headVersionId;
    // Explicit v1 index request -> its embedFn promise stays pending
    core.indexObject(objectId, { namespace: 'docs', embeddingModelId: 'model-A' });

    // Move head to v2 while v1 embeddings are still in flight
    const nv2 = core.newVersion(objectId, { data: 'beta-v2-only-token body', parentVersionIds: [headV1] });
    const headV2 = nv2.versionId ?? nv2.meta?.headVersionId;
    expect(headV2).not.toBe(headV1);
    core.indexObject(objectId, { namespace: 'docs', embeddingModelId: 'model-A' });

    const v2Calls = deferreds.filter((d) => d.text.includes('beta-v2-only-token'));
    const v1Calls = deferreds.filter((d) => d.text.includes('alpha-v1-only-token'));
    expect(v1Calls.length).toBeGreaterThan(0);
    expect(v2Calls.length).toBeGreaterThan(0);

    // Resolve v2 embeddings FIRST and let their transactions commit
    for (const d of v2Calls) d.resolve([[0, 1, 0]]);
    await new Promise((r) => setTimeout(r, 50));

    const findVecRow = () => {
      const idxDb: any = (core as any).searchIndex.getDb('docs', core.activeIndexEpoch, false);
      const tblRow: any = idxDb.raw.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'embeddings_%'").get();
      if (!tblRow) return undefined;
      const tbl = tblRow.name as string;
      return idxDb.raw.prepare(`SELECT vector_json FROM ${tbl} WHERE object_id = ?`).get(objectId) as { vector_json?: string } | undefined;
    };

    const afterV2 = findVecRow();
    expect(afterV2?.vector_json).toBeDefined();
    expect(JSON.parse(afterV2!.vector_json!)).toEqual([0, 1, 0]);

    // Now resolve stale v1 embeddings LATE and flush all pending embedding writes
    for (const d of v1Calls) d.resolve([[1, 0, 0]]);
    await core.flushPendingEmbeddings();
    await core.flushIndexWrites();

    const afterStaleV1 = findVecRow();
    expect(afterStaleV1?.vector_json).toBeDefined();
    expect(JSON.parse(afterStaleV1!.vector_json!)).toEqual([0, 1, 0]); // NOT overwritten by stale [1,0,0]

    // Vector search fusion for current head also returns object with current version (no stale vector corruption)
    const hits: any[] = core.search({ query: 'body', namespace: 'docs', embedding: [0, 1, 0], embeddingModelId: 'model-A' });
    expect(hits.some((h) => h.objectId === objectId && h.versionId === headV2)).toBe(true);
  }, 60_000);
});
