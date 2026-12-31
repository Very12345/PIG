import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { MemoryCore } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { fn(); } catch { /* ignore */ }
  }
});

function makeCore(): { core: MemoryCore; db: SqliteDb } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-mem-reext-'));
  const db = new SqliteDb(path.join(dir, 'memory.db'));
  cleanups.push(() => {
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  const core = new MemoryCore({ db, nodeId: 'node_reext_test' });
  return { core, db };
}

async function makePending(core: MemoryCore, body: string): Promise<string> {
  const res = await core.propose({
    body,
    kind: 'note',
    sourceKind: 'user_stated',
    subject: { type: 'user', id: 'u1' },
    namespace: 'personal',
    scopeNamespace: 'personal',
  });
  if (!res.item || res.item.pendingEdges !== true) {
    // Fallback deterministic pending fixture via ontology rejection path if pure body was deduped/skipped
    const r2 = await core.propose({
      body: `${body}（补抽标记）${Math.random().toString(36).slice(2)}`,
      kind: 'note',
      sourceKind: 'user_stated',
      subject: { type: 'user', id: 'u1' },
      namespace: 'personal',
      scopeNamespace: 'personal',
      edge: { predicate: 'INVALID_PREDICATE_FOR_PENDING_TEST', objectLiteral: '占位对象' },
    });
    if (!r2.item) throw new Error(`failed to create pending memory fixture: ${JSON.stringify(r2)}`);
    return r2.item.memoryId;
  }
  return res.item.memoryId;
}

describe('F-62 MemoryCore pending_edges background re-extraction apply API (PLAN §6.2 待补抽)', () => {
  it('applyExtractedEdgeForMemory writes validated triple to SAME memoryId, clears pending_edges atomically without touching body/maturity/confidence, and is idempotent against overwrite', async () => {
    const { core, db } = makeCore();
    const id = await makePending(core, '用户冷原子实验室常驻地点待结构化抽取甲');
    const before = core.getItem(id)!;
    expect(before.pendingEdges).toBe(true);
    expect(core.getEdge(id)).toBeNull();

    const r = core.applyExtractedEdgeForMemory(id, {
      edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '北京', polarity: 'positive' },
    });
    expect(r.status).toBe('applied');
    const after = core.getItem(id)!;
    expect(after.memoryId).toBe(id);
    expect(after.body).toBe(before.body); // body never rewritten by backfill
    expect(after.maturity).toBe(before.maturity);
    expect(after.confidence).toBe(before.confidence); // no artificial confidence boost
    expect(after.rev).toBe(before.rev + 1);
    expect(after.pendingEdges).toBe(false);
    expect(after.attrs?.pending_edges).toBeUndefined();
    expect(Number((db.raw.prepare('SELECT pending_edges FROM memory_items WHERE memory_id=?').get(id) as any).pending_edges)).toBe(0);

    const edge = core.getEdge(id);
    expect(edge).toMatchObject({ memoryId: id, predicate: 'LIVES_AT', objectLiteral: '北京' });
    expect(core.listPendingEdges().some((it) => it.memoryId === id)).toBe(false);

    // Audit op recorded with edge_backfill
    const opRow: any = db.raw.prepare("SELECT op_type FROM memory_ops WHERE memory_id=? AND op_type='edge_backfill'").get(id);
    expect(opRow?.op_type).toBe('edge_backfill');

    // Second apply on non-pending item must NOT overwrite existing edge
    const again = core.applyExtractedEdgeForMemory(id, { edge: { predicate: 'LIVES_AT', objectLiteral: '上海' } });
    expect(again.status).toBe('not_pending');
    expect(core.getEdge(id)?.objectLiteral).toBe('北京');

    // Unknown memoryId -> not_found
    expect(core.applyExtractedEdgeForMemory('mem_missing_999', { edge: { predicate: 'LIVES_AT', objectLiteral: 'x' } }).status).toBe('not_found');
  }, 30_000);

  it('never fabricates edges on missing object, rejects invalid ontology with PIG_INVALID_ARGUMENT without partial writes, and keeps pending state', async () => {
    const { core } = makeCore();
    const id = await makePending(core, '用户某项尚未核实的归属信息乙');

    const noObj = core.applyExtractedEdgeForMemory(id, { predicate: 'LIVES_AT' });
    expect(noObj.status).toBe('no_reliable_edge');
    expect(core.getEdge(id)).toBeNull();
    expect(core.getItem(id)!.pendingEdges).toBe(true);
    const revBefore = core.getItem(id)!.rev;
    expect(revBefore).toBe(1);

    let caught: any;
    try {
      core.applyExtractedEdgeForMemory(id, { edge: { predicate: 'BOGUS_NOT_ONTOLOGY_PREDICATE_123', objectLiteral: '某地' } });
    } catch (e) { caught = e; }
    expect(caught?.code).toBe('PIG_INVALID_ARGUMENT');
    expect(core.getEdge(id)).toBeNull();
    expect(core.getItem(id)!.pendingEdges).toBe(true);
    expect(core.getItem(id)!.rev).toBe(revBefore);
  }, 30_000);

  it('reextractPendingEdges calls async extractFn for each pending item, accounts exact applied/noReliableEdge/failed/skipped and never processes non-pending items twice', async () => {
    const { core } = makeCore();
    const goodA = await makePending(core, 'REEXT_GOOD_A 物理组常驻城市信息');
    const goodB = await makePending(core, 'REEXT_GOOD_B 天文台合作单位城市');
    const emptyId = await makePending(core, 'REEXT_EMPTY 尚不能确定三元组的纯散文描述');
    const throwId = await makePending(core, 'REEXT_THROW 模拟 LLM 网络超时抽取项');
    const badPredId = await makePending(core, 'REEXT_BADPRED 模拟模型输出越界谓词项');
    // Ensure unique ids (dedup could merge near-identical bodies only if identical — bodies above distinct)
    expect(new Set([goodA, goodB, emptyId, throwId, badPredId]).size).toBe(5);

    const seenIds: string[] = [];
    const summary = await core.reextractPendingEdges(async (item) => {
      await new Promise((r) => setTimeout(r, 3)); // genuine async extractor
      seenIds.push(item.memoryId);
      if (item.memoryId === goodA) return { predicate: 'LIVES_AT', objectLiteral: '上海' };
      if (item.memoryId === goodB) return { predicate: 'LIVES_AT', objectLiteral: '合肥' };
      if (item.memoryId === emptyId) return null;
      if (item.memoryId === throwId) throw new Error('simulated provider timeout');
      return { predicate: 'NONSENSE_PREDICATE_987', objectLiteral: 'x' };
    });

    expect(seenIds.sort()).toEqual([goodA, goodB, emptyId, throwId, badPredId].sort());
    expect(summary).toMatchObject({ scanned: 5, attempted: 5, applied: 2, noReliableEdge: 1, failed: 2, skipped: 0 });
    expect(core.getEdge(goodA)?.objectLiteral).toBe('上海');
    expect(core.getEdge(goodB)?.objectLiteral).toBe('合肥');
    const remainingPending = core.listPendingEdges().map((x) => x.memoryId).sort();
    expect(remainingPending).toEqual([emptyId, throwId, badPredId].sort());

    // Second pass with null extractor only sees the 3 still-pending items (never re-applies completed ones)
    const s2 = await core.reextractPendingEdges(async () => null);
    expect(s2).toMatchObject({ scanned: 3, attempted: 3, applied: 0, noReliableEdge: 3, failed: 0, skipped: 0 });

    // Invalid extractFn type throws PIG_INVALID_ARGUMENT
    await expect(core.reextractPendingEdges(null as any)).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
  }, 30_000);
});
