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

function makeCore(nodeId: string): MemoryCore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-bfsync-${nodeId}-`));
  const db = new SqliteDb(path.join(dir, 'memory.db'));
  cleanups.push(() => {
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return new MemoryCore({ db, nodeId });
}

async function seedPending(core: MemoryCore, body: string): Promise<{ id: string; addOps: any[] }> {
  const res: any = await core.propose({
    body, kind: 'note', sourceKind: 'user_stated',
    subject: { type: 'user', id: 'u1' }, namespace: 'personal', scopeNamespace: 'personal',
  });
  if (!res?.item || res.item.pendingEdges !== true) throw new Error('expected pending memory fixture, got: ' + JSON.stringify(res).slice(0, 200));
  const batchId = String(res.diffBatchId ?? res.batchId);
  return { id: res.item.memoryId, addOps: core.batchOps(batchId) };
}

describe('F-67 edge_backfill incremental sync fold propagation (MemoryCore.mergeRemoteOps)', () => {
  it('propagates edge_backfill ops to a replica over real mergeRemoteOps, clearing replica pending_edges and applying edge atomically & idempotently', async () => {
    const coreA = makeCore('node_a');
    const coreB = makeCore('node_b');
    const { id, addOps } = await seedPending(coreA, '跨节点补抽同步用例甲');
    expect(coreB.mergeRemoteOps(addOps).applied).toBe(addOps.length);
    expect(coreB.getItem(id)?.pendingEdges).toBe(true);
    expect(coreB.getEdge(id)).toBeNull();

    coreA.applyExtractedEdgeForMemory(id, { edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '北京', polarity: 'positive' } }, { batchId: 'bf-sync-one' });
    const bfOps = coreA.batchOps('bf-sync-one');
    expect(bfOps).toHaveLength(1);
    expect(bfOps[0]!.opType).toBe('edge_backfill');

    const m1 = coreB.mergeRemoteOps(bfOps);
    expect(m1.applied).toBe(1);
    expect(coreB.getEdge(id)).toMatchObject({ memoryId: id, predicate: 'LIVES_AT', objectLiteral: '北京' });
    const itemB = coreB.getItem(id)!;
    expect(itemB.pendingEdges).toBe(false);
    expect(itemB.attrs?.pending_edges).toBeUndefined();
    expect(itemB.body).toBe('跨节点补抽同步用例甲');

    // Replay same ops -> deduplicated, state unchanged
    const m2 = coreB.mergeRemoteOps(bfOps);
    expect(m2.applied).toBe(0);
    expect(m2.skippedDuplicate).toBe(1);
    expect(coreB.getEdge(id)?.objectLiteral).toBe('北京');
  }, 30_000);

  it('forged or invalid remote edge_backfill payloads are ignored by sanitizeRemoteEdge without throwing or corrupting established edges', async () => {
    const coreA = makeCore('node_src');
    const coreB = makeCore('node_rep');
    const { id, addOps } = await seedPending(coreA, '恶意远端补抽防御用例乙');
    coreB.mergeRemoteOps(addOps);
    coreA.applyExtractedEdgeForMemory(id, { edge: { predicate: 'LIVES_AT', objectLiteral: '南京' } }, { batchId: 'bf-valid' });
    coreB.mergeRemoteOps(coreA.batchOps('bf-valid'));
    expect(coreB.getEdge(id)?.objectLiteral).toBe('南京');

    const now = new Date().toISOString();
    const forged = [
      {
        opId: 'op_forged_bad_pred', batchId: 'fake', memoryId: id, opType: 'edge_backfill',
        payload: { edge: { subjectEntityId: 'u1', predicate: 'PWNED_NOT_PRED', objectLiteral: '火星' } },
        causalDeps: [], hlc: '99999999999999-000000000001-00aa00aa00aa00aa-00', createdAt: now,
      },
      {
        opId: 'op_forged_no_obj', batchId: 'fake', memoryId: id, opType: 'edge_backfill',
        payload: { edge: { subjectEntityId: 'u1', predicate: 'LIVES_AT' } },
        causalDeps: [], hlc: '99999999999999-000000000002-00aa00aa00aa00aa-00', createdAt: now,
      },
    ];
    expect(() => coreB.mergeRemoteOps(forged)).not.toThrow();
    expect(coreB.getEdge(id)).toMatchObject({ predicate: 'LIVES_AT', objectLiteral: '南京' });
  }, 30_000);

  it('converges deterministically on concurrent backfill ops regardless of delivery array order', async () => {
    const src = makeCore('node_origin');
    const { id, addOps } = await seedPending(src, '双源并发补抽收敛用例丙');
    src.applyExtractedEdgeForMemory(id, { edge: { predicate: 'LIVES_AT', objectLiteral: '杭州' } }, { batchId: 'bf-first' });
    // Apply second backfill on a separate clone branch (non-pending after first, so construct second via apply on another clone that stayed pending? Instead build opY directly on another fresh MemoryCore? Simpler: apply on A2 with same initial item — use direct synthetic valid ops with distinct HLCs and causalDeps linking addOps[0])
    const opAdd = addOps[0]!;
    const baseOps = [
      ...addOps,
      {
        opId: 'op_bf_hz', batchId: 'bf_x', memoryId: id, opType: 'edge_backfill',
        payload: { edge: { memoryId: id, subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '杭州', polarity: 'positive' } },
        causalDeps: [opAdd.opId], hlc: '20260101000000000-000000000001-00aa00aa00aa00bb-00', createdAt: new Date().toISOString(),
      },
      {
        opId: 'op_bf_hf', batchId: 'bf_y', memoryId: id, opType: 'edge_backfill',
        payload: { edge: { memoryId: id, subjectEntityId: 'u1', predicate: 'LIVES_AT', objectLiteral: '合肥', polarity: 'positive' } },
        causalDeps: [opAdd.opId], hlc: '20260101000000001-000000000002-00aa00aa00aa00cc-00', createdAt: new Date().toISOString(),
      },
    ];
    const r1 = makeCore('node_r1');
    const r2 = makeCore('node_r2');
    r1.mergeRemoteOps(baseOps); // delivers [.., hz, hf]
    r2.mergeRemoteOps([...baseOps.slice(0, -2), baseOps[baseOps.length - 1], baseOps[baseOps.length - 2]]); // reversed hf/hz delivery order
    expect(r1.getEdge(id)?.objectLiteral).toBe(r2.getEdge(id)?.objectLiteral);
    expect(r1.getEdge(id)?.objectLiteral).toBe('合肥'); // later HLC in topo order wins consistently on both
    expect(r1.getItem(id)?.pendingEdges).toBe(false);
    expect(r2.getItem(id)?.pendingEdges).toBe(false);
  }, 30_000);
});
