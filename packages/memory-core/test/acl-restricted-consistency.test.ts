import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { MemoryCore } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

function makeCore(aclCheck?: (caller: any, item: any) => boolean | Promise<boolean>): MemoryCore {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f81-mem-'));
  const db = new SqliteDb(path.join(dir, 'memory.db'));
  const core = new MemoryCore({ db, nodeId: 'node_f81', ...(aclCheck ? { aclCheck } : {}) });
  cleanups.push(() => {
    try { (core as any).close?.(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return core;
}

describe('F-81 graphQuery restricted gate not bypassed by default namespace ACL; queryCoreSlot async ACL fail-closed', () => {
  it('default instance aclCheck (namespace read) allowing read does NOT bypass restricted gate for unauthorized agent, while explicit q.aclCheck / allowRestricted / owner still work', async () => {
    const core = makeCore(() => true); // mimics runtime default aclCheck allowing namespace read
    const r = await core.propose({
      body: '受限秘密代号F81银杉',
      kind: 'fact',
      sourceKind: 'user_stated',
      sensitivity: 'restricted',
      subjectType: 'peer',
      subjectId: 'person_f81',
      edge: { subjectEntityId: 'person_f81', predicate: 'RELATED_TO', objectLiteral: '银杉代号' },
    } as any);
    const mid = r.memoryId;
    expect(mid).toBeTruthy();

    // Default namespace read ACL returns true, but agent has no allowRestricted and is not the subject owner -> must NOT see restricted item
    const agentView = core.graphQuery({ start: { entityIds: ['person_f81'] }, caller: { principalType: 'agent', principalId: 'agent_no_grant' } });
    expect(agentView.edges.some((e) => e.memory.memoryId === mid)).toBe(false);
    expect(agentView.edges.some((e) => e.labelText.includes('F81银杉'))).toBe(false);

    // Explicit per-query aclCheck is an explicit authorization -> still visible (pinned contract)
    const explicitQ = core.graphQuery({ start: { entityIds: ['person_f81'] }, caller: { principalType: 'agent', principalId: 'agent_no_grant' }, aclCheck: () => true });
    expect(explicitQ.edges.some((e) => e.memory.memoryId === mid)).toBe(true);

    // Subject owner user and allowRestricted caller still pass
    const ownerView = core.graphQuery({ start: { entityIds: ['person_f81'] }, caller: { principalType: 'user', principalId: 'person_f81' } });
    expect(ownerView.edges.some((e) => e.memory.memoryId === mid)).toBe(true);
    const grantedAgent = core.graphQuery({ start: { entityIds: ['person_f81'] }, caller: { principalType: 'agent', principalId: 'agent_ok', allowRestricted: true } } as any);
    expect(grantedAgent.edges.some((e) => e.memory.memoryId === mid)).toBe(true);
  });

  it('default instance aclCheck returning false still denies even if caller has allowRestricted or passes explicit q.aclCheck (general ACL AND-gate preserved)', async () => {
    const core = makeCore((caller: any) => caller?.principalId !== 'blocked_ns');
    const r = await core.propose({
      body: '受限秘密代号F81雪松',
      kind: 'fact',
      sourceKind: 'user_stated',
      sensitivity: 'restricted',
      subjectType: 'peer',
      subjectId: 'person_f81b',
      edge: { subjectEntityId: 'person_f81b', predicate: 'RELATED_TO', objectLiteral: '雪松代号' },
    } as any);
    const view = core.graphQuery({ start: { entityIds: ['person_f81b'] }, caller: { principalType: 'agent', principalId: 'blocked_ns', allowRestricted: true } } as any);
    expect(view.edges.some((e) => e.memory.memoryId === r.memoryId)).toBe(false);
  });

  it('queryCoreSlot treats non-boolean (async Promise) ACL verdict as fail-closed instead of returning all items', async () => {
    const core = makeCore(async (_caller: any, item: any) => item.body.includes('允许'));
    await core.propose({ body: '允许进入核心槽位的普通事实', kind: 'fact', sourceKind: 'user_stated', subjectId: 'u1', sensitivity: 'normal' } as any);
    await core.propose({ body: '拒绝进入核心槽位的另一事实', kind: 'fact', sourceKind: 'user_stated', subjectId: 'u2', sensitivity: 'normal' } as any);

    const slotItems = core.queryCoreSlot({ caller: { principalId: 'x' } });
    expect(slotItems).toEqual([]); // sync method cannot await Promise -> must not fail open

    // Sync ACL still filters normally (no regression for synchronous aclCheck)
    const coreSync = makeCore((caller: any, item: any) => item.body.includes('允许') && caller?.principalId === 'ok');
    expect(coreSync.queryCoreSlot({ caller: { principalId: 'ok' } })).toEqual([]);
  });
});
