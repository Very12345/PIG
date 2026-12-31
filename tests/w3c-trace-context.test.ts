import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTraceparent, childTraceparent, isValidTraceparent, parseTraceparent } from '../packages/contract/src/trace-context.js';
import { EventBus } from '../packages/events/src/event-bus.js';
import { SqliteDb } from '../packages/storage/src/index.js';
import { H2RpcServer } from '../packages/protocol/src/h2-server.js';
import { H2RpcClient } from '../packages/protocol/src/h2-client.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-44 W3C traceparent helpers & EventBus auto-propagation + F-45 L2 traceparent header propagation', () => {
  it('validates strict W3C traceparent rules, preserves traceId on child spans and sanitizes malformed input', () => {
    const tp = createTraceparent();
    expect(isValidTraceparent(tp)).toBe(true);
    const p = parseTraceparent(tp)!;
    expect(p.traceId).toHaveLength(32);
    expect(p.parentId).toHaveLength(16);

    const child = childTraceparent(tp);
    const cp = parseTraceparent(child)!;
    expect(cp.traceId).toBe(p.traceId);
    expect(cp.flags).toBe(p.flags);
    expect(cp.parentId).not.toBe(p.parentId);

    for (const bad of [
      'ff-00000000000000000000000000000001-0000000000000001-01',
      '00-00000000000000000000000000000000-0000000000000001-01', // all-zero traceId
      '00-00000000000000000000000000000001-0000000000000000-01', // all-zero parentId
      '00-ABCDEF0123456789ABCDEF0123456789-0000000000000001-01', // uppercase hex not allowed
      'not-a-traceparent',
      '',
      123,
      null,
    ]) {
      expect(isValidTraceparent(bad)).toBe(false);
      expect(isValidTraceparent(childTraceparent(String(bad ?? '')))).toBe(true); // malformed never propagates
    }
  });

  it('EventBus.publish auto-fills valid traceparent, preserves valid caller traceparent and sanitizes malformed ones', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tp-ev-'));
    const db = new SqliteDb(path.join(dir, 'ev.db'));
    cleanups.push(async () => { try { db.close(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const bus = new EventBus({ db, nodeId: 'trace-node' });

    const e1 = bus.publish({ type: 'ai.pig.test.t1', data: { n: 1 } });
    expect(isValidTraceparent(e1.traceparent)).toBe(true);

    const explicit = createTraceparent();
    const e2 = bus.publish({ type: 'ai.pig.test.t2', data: { n: 2 }, traceparent: explicit });
    expect(e2.traceparent).toBe(explicit);

    const e3 = bus.publish({ type: 'ai.pig.test.t3', data: { n: 3 }, traceparent: 'bad\r\nheader-injection' });
    expect(isValidTraceparent(e3.traceparent)).toBe(true);
    expect(e3.traceparent).not.toContain('\r');
    expect(e3.traceparent).not.toContain('header-injection');
  });

  it('L2 H2RpcClient/H2RpcServer propagates traceparent header end-to-end with server child span sharing traceId on real HTTP/2', async () => {
    const server = new H2RpcServer({
      nodeId: 'tp-server',
      port: 0,
      handshakeInfo: { publicKeyFingerprint: 'fp-tp' },
      handler: async (_method, payload) => ({ echoed: payload }),
    });
    cleanups.push(() => server.stop());
    const info = await server.start();
    const client = new H2RpcClient(info.url, { timeoutMs: 10_000 });
    cleanups.push(() => client.close());

    // No caller trace -> response still carries valid W3C traceparent
    const r0 = await client.request('GET', '/v1/handshake');
    expect(isValidTraceparent(r0.traceparent)).toBe(true);

    // Caller traceparent -> response shares traceId with new child span
    const root = createTraceparent();
    const rootParsed = parseTraceparent(root)!;
    const r1 = await client.request('GET', `/v1/handshake?ts=${Date.now()}`, undefined, { traceparent: root });
    expect(r1.status).toBe(200);
    const resTp = parseTraceparent(r1.traceparent)!;
    expect(resTp).toBeTruthy();
    expect(resTp.traceId).toBe(rootParsed.traceId);
    expect(resTp.parentId).not.toBe(rootParsed.parentId);

    // rpc() option forwards traceparent and client.lastResponseTraceparent exposes response correlation
    const root2 = createTraceparent();
    const root2Parsed = parseTraceparent(root2)!;
    const echo = await client.rpc<{ echoed: unknown }>('ai.pig.echo', { hello: 'trace' }, { traceparent: root2 });
    expect(echo).toBeTruthy();
    const lastTp = parseTraceparent(client.lastResponseTraceparent)!;
    expect(lastTp).toBeTruthy();
    expect(lastTp.traceId).toBe(root2Parsed.traceId);
    expect(lastTp.parentId).not.toBe(root2Parsed.parentId);
  }, 30_000);
});
