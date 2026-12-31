import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function seedPending(rt: NodeRuntime, body: string): Promise<string> {
  const res: any = await (rt.memory as any).propose({
    body, kind: 'note', sourceKind: 'user_stated',
    subject: { type: 'user', id: 'u1' }, namespace: 'personal', scopeNamespace: 'personal',
  });
  if (res?.item?.pendingEdges === true) return res.item.memoryId;
  const r2: any = await (rt.memory as any).propose({
    body: `${body}-${Math.random().toString(36).slice(2)}`,
    kind: 'note', sourceKind: 'user_stated',
    subject: { type: 'user', id: 'u1' }, namespace: 'personal', scopeNamespace: 'personal',
    edge: { predicate: 'INVALID_PRED_FOR_SEED_ONLY', objectLiteral: 'x' },
  });
  if (!r2?.item?.memoryId) throw new Error('failed to seed pending memory: ' + JSON.stringify(r2));
  expect(rt.memory.getItem(r2.item.memoryId)!.pendingEdges).toBe(true);
  return r2.item.memoryId;
}

async function makeRt(tag: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-mre-${tag}-`));
  cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  await rt.start();
  return rt;
}

const ticks = String.fromCharCode(96, 96, 96);

describe('F-66 NodeRuntime pending_edges re-extraction with real provider.complete and scoped HTTP routes', () => {
  it('scopes mapped correctly (memory:read for GET, memory:write for POST reextract), OpenAPI has both, approvedBy required before any LLM call', async () => {
    expect(requiredScopeForRequest('GET', '/v1/memory/pending-edges')).toBe('memory:read');
    expect(requiredScopeForRequest('POST', '/v1/memory/pending-edges/reextract')).toBe('memory:write');
    const spec = JSON.parse(fs.readFileSync('docs/api/openapi.json', 'utf8'));
    expect(spec.paths['/v1/memory/pending-edges']?.get).toBeTruthy();
    expect(spec.paths['/v1/memory/pending-edges/reextract']?.post).toBeTruthy();

    const rt = await makeRt('a');
    let llmCalls = 0;
    (rt.provider as any).complete = async () => { llmCalls++; return '{}'; };
    await expect(rt.reextractPendingMemoryEdges()).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    await expect(rt.reextractPendingMemoryEdges({ approvedBy: '   ' })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(llmCalls).toBe(0);
  }, 60_000);

  it('default provider.complete extractor parses fenced JSON, rejects hallucinated predicates via ontology, honors {none:true}, and never sends restricted bodies to LLM', async () => {
    const rt = await makeRt('b');
    const goodId = await seedPending(rt, 'REEXT_ENTITY_GOOD 常驻地点陈述');
    const noneId = await seedPending(rt, 'REEXT_ENTITY_NONE 含混无法确定关系的散文');
    const badId = await seedPending(rt, 'REEXT_ENTITY_BADPRED 另一个待抽句子');
    const restrictedId = await seedPending(rt, 'RESTRICTED_BODY_DO_NOT_SEND_SECRET_CONTENT');
    (rt as any).memory.db.raw.prepare("UPDATE memory_items SET sensitivity='restricted' WHERE memory_id=?").run(restrictedId);

    const prompts: string[] = [];
    (rt.provider as any).complete = async (req: any) => {
      const userMsg = String(req.messages?.[1]?.content ?? '');
      prompts.push(userMsg);
      if (userMsg.includes('REEXT_ENTITY_GOOD')) return { text: `${ticks}json\n{"predicate":"LIVES_AT","objectLiteral":"杭州"}\n${ticks}` };
      if (userMsg.includes('REEXT_ENTITY_NONE')) return '{"none": true}';
      return '{"predicate":"HALLUCINATED_PREDICATE_X","objectLiteral":"火星"}';
    };

    const out: any = await rt.reextractPendingMemoryEdges({ approvedBy: 'reviewer-1' });
    expect(out.ok).toBe(true);
    expect(out.sourceMode).toBe('provider_llm_strict_json');
    expect(out.approvedBy).toBe('reviewer-1');
    expect(out).toMatchObject({ scanned: 3, attempted: 3, applied: 1, noReliableEdge: 1, failed: 1, skippedByFilter: 1 });
    expect(prompts).toHaveLength(3);
    expect(prompts.some((p) => p.includes('RESTRICTED_BODY_DO_NOT_SEND_SECRET_CONTENT'))).toBe(false); // restricted never sent to external LLM!

    expect(rt.memory.getEdge(goodId)).toMatchObject({ predicate: 'LIVES_AT', objectLiteral: '杭州' });
    expect(rt.memory.getItem(goodId)!.pendingEdges).toBe(false);
    expect(rt.memory.getItem(noneId)!.pendingEdges).toBe(true);
    expect(rt.memory.getItem(badId)!.pendingEdges).toBe(true);
    expect(rt.memory.getItem(restrictedId)!.pendingEdges).toBe(true);
    expect(rt.memory.getEdge(noneId)).toBeNull();
    expect(rt.memory.getEdge(badId)).toBeNull();

    // Provider outage -> failed items counted honestly, zero edges fabricated, method resolves summary without throwing
    (rt.provider as any).complete = async () => { throw new Error('provider network down'); };
    const out2: any = await rt.reextractPendingMemoryEdges({ approvedBy: 'reviewer-1' });
    expect(out2).toMatchObject({ applied: 0, failed: 2, skippedByFilter: 1 });
    expect(rt.memory.getItem(noneId)!.pendingEdges).toBe(true);
  }, 60_000);

  it('real HTTP GET /v1/memory/pending-edges and POST /reextract work end-to-end with scopes/status codes', async () => {
    const rt = await makeRt('c');
    await seedPending(rt, 'HTTP_REEXTRACT_ITEM_1 待补抽正文一');
    await seedPending(rt, 'HTTP_REEXTRACT_ITEM_2 待补抽正文二');
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const l1 = await (await fetch(`${srv.url}/v1/memory/pending-edges?limit=1`)).json() as any;
    expect(l1.ok).toBe(true);
    expect(l1.items).toHaveLength(1);
    const all0 = await (await fetch(`${srv.url}/v1/memory/pending-edges`)).json() as any;
    expect(all0.items.length).toBeGreaterThanOrEqual(2);

    const badPost = await fetch(`${srv.url}/v1/memory/pending-edges/reextract`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 1 }),
    });
    expect(badPost.status).toBe(400);

    (rt.provider as any).complete = async () => '{"predicate":"LIVES_AT","objectLiteral":"南京"}';
    const post = await fetch(`${srv.url}/v1/memory/pending-edges/reextract`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ limit: 1, approvedBy: 'ops-http' }),
    });
    expect(post.status).toBe(200);
    const body: any = await post.json();
    expect(body).toMatchObject({ ok: true, applied: 1, attempted: 1 });

    const all1 = await (await fetch(`${srv.url}/v1/memory/pending-edges`)).json() as any;
    expect(all1.items.length).toBe(all0.items.length - 1);
  }, 60_000);
});
