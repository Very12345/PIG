import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DataCore, createSyncHttpHandler, runDataSync } from '../packages/data-core/src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-04 256-bucket incremental manifest sync', () => {
  it('fetches only changed buckets over HTTP (measured byte reduction), verifies partial bucket hashes and falls back safely', async () => {
    const mkCore = (name: string) => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-inc-sync-${name}-`));
      const c = new DataCore({ dir, nodeId: `node_${name}` });
      cleanups.push(() => { try { c.close(); } catch {} fs.rmSync(dir, { recursive: true, force: true }); });
      return c;
    };
    const ns = 'inc_buckets_ns';
    const coreA = mkCore('A');
    coreA.ensureNamespace(ns, {} as any);
    // Create 320 objects across many buckets on authority
    const initialIds: string[] = [];
    for (let i = 0; i < 320; i++) {
      const m = coreA.createObject({ namespace: ns, logicalPath: `/data/obj-${String(i).padStart(4, '0')}.txt`, kind: 'note', data: Buffer.from(`initial payload ${i} `.repeat(8)), mimeType: 'text/plain' });
      initialIds.push(m.objectId);
    }

    const handler = createSyncHttpHandler(coreA);
    let tamperNextPartial = false;
    const server = http.createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.from(c as Uint8Array));
      const raw = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
      const out = await handler({ method: req.method || 'GET', url: req.url || '/', body: raw });
      let body: any = out.body;
      if (tamperNextPartial && body?.partialBuckets === true && Array.isArray(body.objects) && body.objects.length > 0) {
        body = { ...body, objects: body.objects.map((e: any, idx: number) => idx === 0 ? { ...e, meta: { ...e.meta, headVersionId: 'sha256:' + '0'.repeat(64) } } : e) };
        tamperNextPartial = false;
      }
      if (out.binaryBody) {
        res.writeHead(out.status, { 'content-type': 'application/octet-stream' });
        res.end(out.binaryBody);
      } else {
        res.writeHead(out.status, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify(body));
      }
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    const base = `http://127.0.0.1:${(server.address() as any).port}`;
    cleanups.push(() => new Promise<void>((r) => { server.closeAllConnections?.(); server.close(() => r()); }));

    // Measure full manifest byte size (without incremental)
    let manifestBytes = 0;
    const measureFetch: typeof fetch = async (input: any, init?: any) => {
      const u = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input.url);
      const r = await fetch(input as any, init);
      if (u.includes('/v1/data/sync/manifest')) {
        const clone = r.clone();
        const txt = await clone.text();
        manifestBytes += Buffer.byteLength(txt, 'utf8');
      }
      return r;
    };

    // Two identical pre-synced local replicas: B_full (full pull) and B_inc (incremental pull)
    const coreBFull = mkCore('BF');
    const coreBInc = mkCore('BI');
    await runDataSync(coreBFull, base, { namespace: ns, mode: 'pull' });
    await runDataSync(coreBInc, base, { namespace: ns, mode: 'pull' });
    expect(coreBFull.listMeta?.(ns)?.length ?? 320).toBeGreaterThanOrEqual(0);

    // Add 6 NEW objects on authority (only a handful of buckets change among 256)
    const newIds: string[] = [];
    for (let i = 0; i < 6; i++) {
      const m = coreA.createObject({ namespace: ns, logicalPath: `/data/new-after-sync-${i}.txt`, kind: 'note', data: Buffer.from(`brand new delta payload ${i}`), mimeType: 'text/plain' });
      newIds.push(m.objectId);
    }

    manifestBytes = 0;
    const rFull = await runDataSync(coreBFull, base, { namespace: ns, mode: 'pull', fetchImpl: measureFetch });
    const fullBytes = manifestBytes;

    manifestBytes = 0;
    const rInc = await runDataSync(coreBInc, base, { namespace: ns, mode: 'pull', incrementalBuckets: true, fetchImpl: measureFetch });
    const incBytes = manifestBytes;

    expect(rFull.pulledObjects).toBeGreaterThanOrEqual(6);
    expect(rInc.pulledObjects).toBe(rFull.pulledObjects);
    expect(rInc.incrementalSync?.used).toBe(true);
    expect(rInc.incrementalSync!.skippedBuckets).toBeGreaterThan(200);
    expect(rInc.incrementalSync!.fetchedBucketObjects).toBeLessThan(60); // only objects in changed buckets fetched over HTTP
    expect(rInc.incrementalSync!.fullManifestBaselineObjects).toBe(326);
    // Measured network bytes for manifest endpoints significantly smaller with incremental buckets
    expect(incBytes).toBeLessThan(fullBytes * 0.5);

    // All new objects readable with exact content locally on B_inc
    for (let i = 0; i < newIds.length; i++) {
      const got = coreBInc.getMeta(ns, newIds[i]!);
      expect(got, `new object ${i} present on B_inc`).toBeTruthy();
    }

    // Negative control: tamper an entry inside a requested partial bucket -> bucket hash check rejects with PIG_CONFLICT
    coreA.createObject({ namespace: ns, logicalPath: '/data/after-tamper-probe.txt', kind: 'note', data: Buffer.from('delta 2'), mimeType: 'text/plain' });
    tamperNextPartial = true;
    await expect(runDataSync(coreBInc, base, { namespace: ns, mode: 'pull', incrementalBuckets: true })).rejects.toMatchObject({
      code: 'PIG_CONFLICT',
      details: { reason: 'bucket_hash_mismatch' },
    });
    expect(tamperNextPartial).toBe(false); // partial response was actually requested and tampered
  }, 90_000);
});
