import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(tag: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-f82-${tag}-`));
  cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir, nodeId: `node_f82_${tag}` });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  await rt.start();
  return rt;
}

async function seedPending(rt: NodeRuntime, body: string, namespace = 'personal'): Promise<string> {
  const r: any = await (rt.memory as any).propose({
    body, kind: 'note', sourceKind: 'user_stated',
    subject: { type: 'user', id: 'u_f82' }, namespace, scopeNamespace: namespace,
    edge: { predicate: 'INVALID_PRED_FOR_F82_SEED', objectLiteral: 'x' },
  });
  if (!r?.item?.memoryId) throw new Error('seed failed: ' + JSON.stringify(r));
  expect(rt.memory.getItem(r.item.memoryId)!.pendingEdges).toBe(true);
  return r.item.memoryId;
}

describe('F-82 pending-edges list/reextract caller ACL & restricted filtering and fence-strip regex fix', () => {
  it('GET /v1/memory/pending-edges and caller-scoped listPendingEdges never expose restricted bodies to ordinary callers, while internal unfiltered call unchanged', async () => {
    const rt = await makeRt('get');
    const normalId = await seedPending(rt, 'F82_NORMAL_PENDING_BODY');
    const restrictedId = await seedPending(rt, 'F82_SECRET_RESTRICTED_BODY_DO_NOT_LEAK');
    (rt as any).memory.db.raw.prepare("UPDATE memory_items SET sensitivity='restricted' WHERE memory_id=?").run(restrictedId);
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const res = await fetch(`${srv.url}/v1/memory/pending-edges`);
    expect(res.status).toBe(200);
    const j: any = await res.json();
    expect(j.items.some((i: any) => i.memoryId === normalId)).toBe(true);
    expect(j.items.some((i: any) => i.memoryId === restrictedId)).toBe(false);
    expect(JSON.stringify(j)).not.toContain('F82_SECRET_RESTRICTED_BODY_DO_NOT_LEAK');

    const devList = rt.memory.listPendingEdges({ caller: { type: 'device', id: 'dev1', principalType: 'device', principalId: 'dev1' } } as any);
    expect(devList.some((i) => i.memoryId === normalId)).toBe(true);
    expect(devList.some((i) => i.memoryId === restrictedId)).toBe(false);

    // Internal call without caller keeps unfiltered behavior (returns both)
    const rawList = rt.memory.listPendingEdges();
    expect(rawList.some((i) => i.memoryId === restrictedId)).toBe(true);
  });

  it('listPendingEdges({ caller }) applies ACL AND-gate with fail-closed non-boolean verdicts and honors restricted owner/grant exemption when ACL allows', async () => {
    const { MemoryCore } = await import('../packages/memory-core/src/index.js');
    const { SqliteDb } = await import('@pig/storage');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f82-core-'));
    const db = new SqliteDb(path.join(dir, 'm.db'));
    const core = new MemoryCore({
      db,
      aclCheck: (caller: any, item: any) => {
        if (caller?.asyncMode) return Promise.resolve(true);
        return caller?.principalId !== 'denied_caller' && item?.namespace !== 'secret_ns';
      },
    });
    cleanups.push(() => {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });
    const mk = async (body: string, ns: string, sens?: string) => {
      const r: any = await (core as any).propose({
        body, kind: 'note', sourceKind: 'user_stated', namespace: ns, scopeNamespace: ns,
        subject: { type: 'user', id: 'u_owner' }, sensitivity: sens ?? 'normal',
        edge: { predicate: 'INVALID_PRED_FOR_F82_SEED', objectLiteral: 'x' },
      });
      return r.item.memoryId as string;
    };
    const okId = await mk('F82_OK_ITEM', 'personal');
    const nsDeniedId = await mk('F82_NS_DENIED_ITEM', 'secret_ns');
    const restrictedId = await mk('F82_RESTRICTED_OWNER_ITEM', 'personal', 'restricted');

    const normalCaller = core.listPendingEdges({ caller: { principalType: 'user', principalId: 'user_ok' } as any });
    expect(normalCaller.some((i) => i.memoryId === okId)).toBe(true);
    expect(normalCaller.some((i) => i.memoryId === nsDeniedId)).toBe(false);
    expect(normalCaller.some((i) => i.memoryId === restrictedId)).toBe(false);

    expect(core.listPendingEdges({ caller: { principalId: 'denied_caller' } as any })).toHaveLength(0);
    expect(core.listPendingEdges({ caller: { asyncMode: true, principalId: 'x' } as any })).toHaveLength(0); // async Promise ACL -> fail closed

    // Owner user with matching subjectId 'u_owner' sees own restricted item through ACL allow
    const ownerView = core.listPendingEdges({ caller: { principalType: 'user', principalId: 'u_owner' } as any });
    expect(ownerView.some((i) => i.memoryId === restrictedId)).toBe(true);
  });

  it('reextractPendingMemoryEdges with caller skips namespaces lacking write ACL before calling extractFn (restricted also never sent)', async () => {
    const rt = await makeRt('reext');
    const okId = await seedPending(rt, 'F82_REEXT_ALLOWED_NS');
    const deniedNsId = await seedPending(rt, 'F82_REEXT_DENIED_NS', 'ns_no_write');
    const origCheck = (rt.policy as any).checkAccess.bind(rt.policy);
    (rt.policy as any).checkAccess = (p: any, ns: string, id: any, act: string) => {
      if (act === 'write' && ns === 'ns_no_write') return false;
      return origCheck(p, ns, id, act);
    };

    const seenIds: string[] = [];
    const out: any = await rt.reextractPendingMemoryEdges({
      approvedBy: 'tester',
      caller: { principalType: 'device', principalId: 'dev1' },
      extractFn: (item: any) => {
        seenIds.push(String(item?.memoryId ?? ''));
        return { predicate: 'LIVES_AT', objectLiteral: '杭州' };
      },
    } as any);
    expect(out).toMatchObject({ attempted: 1, applied: 1, skippedByFilter: 1 });
    expect(seenIds).toEqual([okId]);
    expect(seenIds).not.toContain(deniedNsId);
  });

  it('LLM markdown fence strip regex handles multiline fences containing non-JSON braces outside the fence', async () => {
    const rt = await makeRt('fence');
    const goodId = await seedPending(rt, 'F82_FENCE_BODY_ITEM');
    (rt.provider as any).complete = async () => ({
      text: '```json\n{"predicate":"LIVES_AT","objectLiteral":"苏州"}\n```\n备注：以下是额外说明 } 含右花括号',
    });
    const out: any = await rt.reextractPendingMemoryEdges({ approvedBy: 'reviewer' });
    expect(out.applied).toBe(1);
    expect(rt.memory.getEdge(goodId)).toMatchObject({ predicate: 'LIVES_AT', objectLiteral: '苏州' });
  });
});
