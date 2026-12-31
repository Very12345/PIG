import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import {
  EventBus,
  OtlpTraceExporter,
  cloudEventToOtlpSpan,
  normalizeOtlpEndpoint,
} from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
}

function makeCollector(handler?: (body: string) => number): Promise<{ url: string; bodies: string[]; close: () => Promise<void> }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c.toString(); });
    req.on('end', () => {
      bodies.push(buf);
      const status = handler ? handler(buf) : 200;
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(status === 200 ? '{"partialSuccess":{}}' : '{"error":"collector unavailable"}');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address() as { port: number };
      const url = `http://127.0.0.1:${addr.port}`;
      resolve({
        url,
        bodies,
        close: () => new Promise<void>((r) => server.close(() => r())),
      });
    });
  });
}

describe('F-60 Opt-in OTLP/HTTP JSON trace exporter (PLAN §2.4 OTLP exporter gap, default OFF zero egress)', () => {
  it('cloudEventToOtlpSpan maps traceparent traceId/parentSpanId accurately, mints fresh spanId, formats nanos and never leaks event.data payload', () => {
    const traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
    const span = cloudEventToOtlpSpan({
      id: 'e1', specversion: '1.0', source: 'node-a', type: 'ai.pig.workflow.step',
      subject: 'task-1', time: '2026-01-01T00:00:00.100Z',
      data: { durationMs: 25, secretBody: 'CONFIDENTIAL_PAYLOAD_MUST_NOT_EXPORT' },
      traceparent,
    });
    expect(span.traceId).toBe('4bf92f3577b34da6a3ce929d0e0e4736');
    expect(span.parentSpanId).toBe('00f067aa0ba902b7');
    expect(span.spanId).toMatch(/^[0-9a-f]{16}$/);
    expect(span.spanId).not.toBe(span.parentSpanId);
    expect(span.name).toBe('ai.pig.workflow.step');
    expect(span.kind).toBe(1);
    expect(BigInt(span.endTimeUnixNano) > BigInt(span.startTimeUnixNano)).toBe(true);
    expect(BigInt(span.startTimeUnixNano) % 1_000_000n).toBe(0n);
    expect(JSON.stringify(span)).not.toContain('CONFIDENTIAL_PAYLOAD_MUST_NOT_EXPORT');

    // Invalid or absent traceparent mints fresh valid non-zero traceId and no parentSpanId
    for (const badTp of ['00-00000000000000000000000000000000-00f067aa0ba902b7-01', 'not-a-tp', undefined]) {
      const s2 = cloudEventToOtlpSpan({ id: 'e2', type: 'ai.pig.x', source: 'n', traceparent: badTp } as any);
      expect(s2.traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(s2.traceId).not.toBe('0'.repeat(32));
      expect(s2.parentSpanId).toBeUndefined();
    }

    expect(normalizeOtlpEndpoint('http://127.0.0.1:4318')).toBe('http://127.0.0.1:4318/v1/traces');
    expect(normalizeOtlpEndpoint('http://127.0.0.1:4318/custom/v1/traces')).toBe('http://127.0.0.1:4318/custom/v1/traces');
  });

  it('enforces URL security (loopback http ok, non-loopback http requires allowInsecureHttp, embedded userinfo and non-http schemes rejected) and option bounds', () => {
    expect(() => new OtlpTraceExporter({ endpoint: 'http://192.0.2.50:4318' })).toThrowError(/allowInsecureHttp/);
    expect(new OtlpTraceExporter({ endpoint: 'http://192.0.2.50:4318', allowInsecureHttp: true }).enabled).toBe(false);
    expect(new OtlpTraceExporter({ endpoint: 'http://localhost:4318' }).endpoint).toBe('http://localhost:4318/v1/traces');
    expect(() => new OtlpTraceExporter({ endpoint: 'http://u:p@127.0.0.1:4318' })).toThrowError(/userinfo/);
    expect(() => new OtlpTraceExporter({ endpoint: 'ftp://127.0.0.1:21/traces' })).toThrowError(/protocol/);
    for (const badOpts of [{ batchSize: 0 }, { maxQueueSize: 5 }, { timeoutMs: 10 }, { flushIntervalMs: 1 }]) {
      expect(() => new OtlpTraceExporter({ endpoint: 'http://127.0.0.1:4318', ...badOpts })).toThrowError(/integer/);
    }
  });

  it('default disabled exporter never subscribes to EventBus, never starts timer and makes zero network fetch calls', async () => {
    let fetchCalls = 0;
    let subCalls = 0;
    const fakeFetch = (async () => { fetchCalls++; throw new Error('must never fetch'); }) as unknown as typeof fetch;
    const fakeBus = {
      subscribe: () => { subCalls++; return () => undefined; },
    };
    const exp = new OtlpTraceExporter({ endpoint: 'http://127.0.0.1:9', fetchFn: fakeFetch });
    expect(exp.enabled).toBe(false);
    exp.attachEventBus(fakeBus);
    expect(subCalls).toBe(0);
    expect(exp.recordEvent({ id: 'x', type: 'ai.pig.x', source: 'n' })).toBe(false);
    expect(exp.start()).toBe(false);
    expect(exp.stats().started).toBe(false);
    const r = await exp.flush();
    expect(r.exportedSpans).toBe(0);
    await exp.close();
    expect(fetchCalls).toBe(0);
    expect(exp.stats().exportedSpans).toBe(0);
  });

  it('enabled exporter attached to a real EventBus exports spans with exact traceId/parentSpanId via HTTP 2xx and never exports payload body', async () => {
    const collector = await makeCollector();
    cleanups.push(collector.close);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-otlp-bus-'));
    const db = new SqliteDb(path.join(dir, 'events.db'));
    cleanups.push(async () => { try { db.close(); } finally { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } } });
    const bus = new EventBus({ db, nodeId: 'node-otlp-test' });

    const tp1 = '00-11111111111111111111111111111111-2222222222222222-01';
    const tp2 = '00-33333333333333333333333333333333-4444444444444444-01';
    const exp = new OtlpTraceExporter({
      endpoint: collector.url,
      enabled: true,
      batchSize: 10,
      flushIntervalMs: 60_000,
      serviceName: 'pig-test',
      serviceInstanceId: 'node-otlp-test',
      headers: { Authorization: 'Bearer tok_auth_secret_999888' },
    });
    cleanups.push(() => exp.close());
    const detach = exp.attachEventBus(bus, 'ai.pig.test.*');
    expect(exp.start()).toBe(true);

    const pub1 = bus.publish({ type: 'ai.pig.test.one', source: 'node-otlp-test', data: { secretBody: 'CONFIDENTIAL_PAYLOAD_MUST_NOT_EXPORT' }, traceparent: tp1 } as any);
    bus.publish({ type: 'ai.pig.test.two', source: 'node-otlp-test', data: { x: 1 }, traceparent: tp2 } as any);
    await Promise.resolve(pub1).catch(() => undefined);
    await waitFor(() => exp.stats().queueDepth >= 2, 5000);

    const report = await exp.flush();
    expect(report.failedSpans).toBe(0);
    expect(report.exportedSpans).toBeGreaterThanOrEqual(2);
    await waitFor(() => collector.bodies.length >= 1, 5000);

    const rawAll = collector.bodies.join('\n');
    expect(rawAll).not.toContain('CONFIDENTIAL_PAYLOAD_MUST_NOT_EXPORT');
    expect(rawAll).not.toContain('tok_auth_secret_999888'); // header must not appear in body
    expect(JSON.stringify(exp.stats())).not.toContain('tok_auth_secret_999888'); // nor stats

    const decodedSpans = collector.bodies.flatMap((b) => {
      const j = JSON.parse(b);
      return j.resourceSpans.flatMap((rs: any) => rs.scopeSpans.flatMap((ss: any) => ss.spans));
    });
    const ours = decodedSpans.filter((s: any) => s.traceId === '11111111111111111111111111111111' || s.traceId === '33333333333333333333333333333333');
    expect(ours.length).toBe(2);
    const s1 = ours.find((s: any) => s.traceId.startsWith('1111'));
    expect(s1.parentSpanId).toBe('2222222222222222');
    expect(s1.spanId).toMatch(/^[0-9a-f]{16}$/);

    const stBeforeDetach = exp.stats();
    expect(stBeforeDetach.exportedSpans).toBe(2);
    expect(stBeforeDetach.queueDepth).toBe(0);

    detach();
    bus.close();
    await exp.close();
    expect(exp.stats().started).toBe(false);
    expect(exp.stats().closed).toBe(true);
    expect(exp.recordEvent({ id: 'late', type: 'ai.pig.test.late', source: 'n' })).toBe(false);
  }, 60_000);

  it('accounts failed HTTP batches honestly without throwing into callers, redacts auth header secrets and enforces bounded queue drop accounting', async () => {
    const failing = await makeCollector(() => 503);
    cleanups.push(failing.close);

    // Queue bound: maxQueueSize=16, enqueue 30 -> queueDepth=16, droppedQueueFull=14
    const exp = new OtlpTraceExporter({
      endpoint: failing.url, enabled: true,
      maxQueueSize: 16, batchSize: 8,
      headers: { Authorization: 'Bearer supersecret-header-value-12345' },
    });
    cleanups.push(() => exp.close());
    let accepted = 0;
    for (let i = 0; i < 30; i++) {
      if (exp.recordEvent({ id: `e${i}`, type: 'ai.pig.t', source: 'n' })) accepted++;
    }
    expect(accepted).toBe(16);
    expect(exp.stats().queueDepth).toBe(16);
    expect(exp.stats().droppedQueueFull).toBe(14);

    const r = await exp.flush();
    expect(r.exportedSpans).toBe(0);
    expect(r.failedSpans).toBe(16);
    expect(r.batchesAttempted).toBe(2);
    expect(r.batchesSucceeded).toBe(0);
    expect(r.remainingInQueue).toBe(0);
    const st = exp.stats();
    expect(st.exportedSpans).toBe(0);
    expect(st.failedSpans).toBe(16);
    expect(st.exportErrors).toBe(2);
    expect(st.lastError).toContain('503');
    expect(JSON.stringify(st)).not.toContain('supersecret-header-value-12345');

    // Network rejection via injected fetchFn rejecting with header value inside message must also redact header value
    const secretHdr = 'another-top-secret-value-777';
    const expNet = new OtlpTraceExporter({
      endpoint: failing.url, enabled: true,
      headers: { Authorization: secretHdr },
      fetchFn: (async () => { throw new Error(`network failed with auth ${secretHdr}`); }) as any,
    });
    expNet.recordEvent({ id: 'n1', type: 'ai.pig.t', source: 'n' });
    const rn = await expNet.flush();
    expect(rn.failedSpans).toBe(1);
    expect(rn.exportedSpans).toBe(0);
    expect(expNet.stats().lastError).not.toContain(secretHdr);
  }, 60_000);
});
