import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(dataDir?: string, nodeId?: string): Promise<{ rt: NodeRuntime; dataDir: string }> {
  const dir = dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-oob-'));
  if (!dataDir) cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir, ...(nodeId ? { nodeId } : {}) });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  return { rt, dataDir: dir };
}

async function makeToggleProxy(targetUrl: string): Promise<{ url: string; state: { up: boolean; requests: number }; close: () => Promise<void> }> {
  const state = { up: true, requests: 0 };
  const server = http.createServer(async (req, res) => {
    state.requests++;
    if (!state.up) {
      res.writeHead(503, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: false, error: { code: 'PIG_UPSTREAM_ERROR', message: 'simulated peer offline' } }));
      return;
    }
    let raw = '';
    req.on('data', (c) => { raw += c.toString(); });
    req.on('end', async () => {
      try {
        const r = await fetch(`${targetUrl}${req.url}`, {
          method: req.method,
          headers: { 'content-type': 'application/json' },
          body: req.method === 'GET' || req.method === 'HEAD' ? undefined : raw,
        });
        const txt = await r.text();
        res.writeHead(r.status, { 'content-type': 'application/json' });
        res.end(txt);
      } catch {
        res.writeHead(502, { 'content-type': 'application/json' });
        res.end('{"error":"proxy upstream connect failed"}');
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as { port: number }).port;
  return { url: `http://127.0.0.1:${port}`, state, close: () => new Promise<void>((r) => server.close(() => r())) };
}

describe('F-72 Durable SQLite Display peer relay outbox with backoff, terminal conflict parking and cross-restart persistence', () => {
  it('queues while peer down, respects exponential backoff unless force, delivers after peer recovers, and persists across full runtime stop/restart', async () => {
    const { rt: rtB } = await makeRt();
    await rtB.start();
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');

    const { rt: rtA, dataDir: dirA } = await makeRt();
    await rtA.start();
    const proxy = await makeToggleProxy(srvB.url);
    cleanups.push(proxy.close);

    const outbox = rtA.getDisplayPeerRelayOutbox();
    const { id } = outbox.enqueue(proxy.url, 'open', { documentId: 'doc_oob_1', title: 'OOB1', content: 'queued body' }, { maxAttempts: 5, backoffBaseMs: 60_000 });

    proxy.state.up = false;
    const f1 = await outbox.flush();
    expect(f1).toMatchObject({ attempted: 1, delivered: 0, retryScheduled: 1, remainingPending: 1 });
    const r1 = outbox.get(id)!;
    expect(r1.status).toBe('pending');
    expect(r1.attempts).toBe(1);
    expect(r1.nextAttemptAt).toBeGreaterThan(Date.now() + 30_000); // 60s exponential backoff scheduled

    // Non-force flush before nextAttemptAt must NOT hit peer again
    const f2 = await outbox.flush();
    expect(f2.attempted).toBe(0);
    expect(proxy.state.requests).toBe(1);

    // Force flush while still down attempts again and schedules retry
    const f3 = await outbox.flush({ force: true });
    expect(f3).toMatchObject({ attempted: 1, retryScheduled: 1 });
    expect(outbox.get(id)!.attempts).toBe(2);

    // Peer recovers -> force flush delivers and marks delivered with deliveredAt
    proxy.state.up = true;
    const f4 = await outbox.flush({ force: true });
    expect(f4).toMatchObject({ delivered: 1, remainingPending: 0 });
    expect(outbox.get(id)!.status).toBe('delivered');
    expect(outbox.get(id)!.deliveredAt).toBeTruthy();
    expect(rtB.display.getDocument('doc_oob_1')?.content).toBe('queued body');

    // Cross-restart persistence: enqueue id2 while peer down, stop rtA entirely, reopen on same dataDir
    proxy.state.up = false;
    const { id: id2 } = outbox.enqueue(proxy.url, 'open', { documentId: 'doc_oob_2', title: 'OOB2', content: 'restart survives' }, { backoffBaseMs: 60_000 });
    await outbox.flush({ force: true });
    expect(outbox.get(id2)!.status).toBe('pending');
    await rtA.stop();

    const { rt: rtA2 } = await makeRt(dirA, 'node_oob_reopen');
    await rtA2.start();
    const persisted = rtA2.getDisplayPeerRelayOutbox().get(id2);
    expect(persisted).toBeTruthy();
    expect(persisted!.status).toBe('pending');
    expect(persisted!.body).toMatchObject({ documentId: 'doc_oob_2', content: 'restart survives' });

    proxy.state.up = true;
    const fRestart = await rtA2.getDisplayPeerRelayOutbox().flush({ force: true });
    expect(fRestart.delivered).toBe(1);
    expect(rtB.display.getDocument('doc_oob_2')?.content).toBe('restart survives');
  }, 90_000);

  it('parks non-retryable 409 PIG_CONFLICT terminally without blind retries or overwriting peer content; dead-letters retryable failures after maxAttempts', async () => {
    const { rt: rtB } = await makeRt();
    await rtB.start();
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');
    rtB.display.pushDocument({ documentId: 'doc_conf_oob', title: 'T', content: 'v1' } as any);

    const { rt: rtA } = await makeRt();
    await rtA.start();
    const proxy = await makeToggleProxy(srvB.url);
    cleanups.push(proxy.close);
    const outbox = rtA.getDisplayPeerRelayOutbox();

    // Stale baseRev=99 -> peer 409 PIG_CONFLICT (non-retryable) -> terminal 'failed', never retried
    const { id: cId } = outbox.enqueue(srvB.url, 'patch', { documentId: 'doc_conf_oob', baseRev: 99, ops: [{ op: 'insert', offset: 0, text: 'overwrite' }] });
    const fc1 = await outbox.flush({ force: true });
    expect(fc1).toMatchObject({ attempted: 1, failedTerminal: 1, retryScheduled: 0, delivered: 0 });
    const cr = outbox.get(cId)!;
    expect(cr.status).toBe('failed');
    expect(cr.lastErrorCode).toBe('PIG_CONFLICT');
    expect(cr.attempts).toBe(1);

    expect((await outbox.flush({ force: true })).attempted).toBe(0); // terminal failed excluded from future flushes
    expect((await outbox.flush()).attempted).toBe(0);
    expect(rtB.display.getDocument('doc_conf_oob')?.content).toBe('v1'); // peer never overwritten

    // Retryable upstream failure with maxAttempts=3 -> dead after 3 attempts
    proxy.state.up = false;
    const { id: dId } = outbox.enqueue(proxy.url, 'open', { documentId: 'doc_dead_1', content: 'd' }, { maxAttempts: 3, backoffBaseMs: 100 });
    expect((await outbox.flush({ force: true })).retryScheduled).toBe(1);
    expect((await outbox.flush({ force: true })).retryScheduled).toBe(1);
    const lastF = await outbox.flush({ force: true });
    expect(lastF.deadLettered).toBe(1);
    expect(outbox.get(dId)!.status).toBe('dead');
    expect(outbox.get(dId)!.attempts).toBe(3);
    expect((await outbox.flush({ force: true })).attempted).toBe(0); // dead letter excluded
  }, 90_000);

  it('validates enqueue synchronously and exposes scoped HTTP endpoints where enqueue only queues (does not deliver until explicit flush)', async () => {
    expect(requiredScopeForRequest('GET', '/v1/display/documents/relay-outbox')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/display/documents/relay-enqueue')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/display/documents/relay-flush')).toBe('admin');
    const spec = JSON.parse(fs.readFileSync('docs/api/openapi.json', 'utf8'));
    expect(spec.paths['/v1/display/documents/relay-outbox']?.get).toBeTruthy();
    expect(spec.paths['/v1/display/documents/relay-enqueue']?.post).toBeTruthy();
    expect(spec.paths['/v1/display/documents/relay-flush']?.post).toBeTruthy();

    const { rt: rtB } = await makeRt();
    await rtB.start();
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');
    const { rt: rtA } = await makeRt();
    await rtA.start();

    const ob = rtA.getDisplayPeerRelayOutbox();
    expect(() => ob.enqueue('http://user:pw@127.0.0.1:99', 'open', {})).toThrowError(/userinfo/);
    expect(() => ob.enqueue(srvB.url, 'bad-action', {})).toThrowError(/Invalid relay action/);
    expect(() => ob.enqueue(srvB.url, 'open', {}, { maxAttempts: 99 })).toThrowError(/maxAttempts/);
    expect(ob.list()).toHaveLength(0);

    const srvA = await rtA.startHttpServer(0, '127.0.0.1');
    const enq = await fetch(`${srvA.url}/v1/display/documents/relay-enqueue`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ peerBaseUrl: srvB.url, action: 'open', body: { documentId: 'doc_http_oob', title: 'Via HTTP', content: 'via http' } }),
    });
    expect(enq.status).toBe(200);
    const enqJ: any = await enq.json();
    expect(enqJ.status).toBe('pending');
    expect(rtB.display.getDocument('doc_http_oob')).toBeNull(); // NOT delivered on enqueue

    const listed: any = await (await fetch(`${srvA.url}/v1/display/documents/relay-outbox?status=pending`)).json();
    expect(listed.items.some((i: any) => i.id === enqJ.id)).toBe(true);

    const flushRes = await fetch(`${srvA.url}/v1/display/documents/relay-flush`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ force: true }),
    });
    expect(flushRes.status).toBe(200);
    expect((await flushRes.json() as any).delivered).toBe(1);
    expect(rtB.display.getDocument('doc_http_oob')?.content).toBe('via http');
  }, 60_000);
});

describe('F-83 DisplayPeerRelayOutbox concurrent flush single-flight lock prevents duplicate send and status overwrite races', () => {
  it('coalesces concurrent flush() calls into one run so a slow first delivery is never duplicated nor overwritten to failed/pending by a racing stale send', async () => {
    const { DisplayPeerRelayOutbox } = await import('../packages/runtime/src/display-relay-outbox.js');
    const { SqliteDb } = await import('@pig/storage');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-oob-conc-'));
    const db = new SqliteDb(path.join(dir, 'rt.db'));
    cleanups.push(() => {
      try { db.close(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    });

    let resolveFirst!: () => void;
    let rejectSecond!: (e: unknown) => void;
    const firstGate = new Promise<void>((r) => { resolveFirst = r; });
    const secondGate = new Promise<void>((_r, rej) => { rejectSecond = rej; });
    void secondGate.catch(() => undefined); // pre-handle in case single-flight means nobody awaits it
    const sendCalls: Array<{ action: string; body: any }> = [];
    let firstDocCalls = 0;

    const outbox = new DisplayPeerRelayOutbox({
      db,
      send: async (_url, action, body: any) => {
        sendCalls.push({ action, body });
        if (body.documentId === 'doc_conc_1') {
          if (firstDocCalls++ === 0) {
            await firstGate;
            return { ok: true };
          }
          await secondGate;
          return { ok: true };
        }
        return { ok: true };
      },
    });

    const { id } = outbox.enqueue('http://127.0.0.1:17899', 'open', { documentId: 'doc_conc_1', title: 'C1', content: 'once only' });
    const f1 = outbox.flush();
    const f2 = outbox.flush(); // starts while f1 is awaiting slow send

    // Give both promises a chance to run synchronous preamble (and for buggy impl to issue duplicate send)
    await new Promise((r) => setTimeout(r, 20));
    expect(sendCalls).toHaveLength(1);

    // Complete first delivery; also settle hypothetical second gate with 409 conflict (must not affect post-fix result)
    resolveFirst();
    rejectSecond(Object.assign(new Error('duplicate conflict from racing flush'), { code: 'PIG_CONFLICT', retryable: false }));

    const [r1, r2] = await Promise.all([f1, f2]);
    expect(r1.delivered).toBe(1);
    expect(r2.delivered).toBe(1);
    const rec = outbox.get(id)!;
    expect(rec.status).toBe('delivered');
    expect(rec.attempts).toBe(1);
    expect(outbox.list({ status: 'pending' })).toHaveLength(0);

    // Lock is released after completion: subsequent flush runs cleanly and can deliver new rows
    const { id: id2 } = outbox.enqueue('http://127.0.0.1:17899', 'open', { documentId: 'doc_conc_2', title: 'C2', content: 'second round' });
    const fNext = await outbox.flush({ force: true });
    expect(fNext.delivered).toBe(1);
    expect(outbox.get(id2)!.status).toBe('delivered');
  }, 30_000);
});
