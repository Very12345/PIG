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

async function waitFor(cond: () => boolean, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function makeCollector(): Promise<{ url: string; bodies: string[]; close: () => Promise<void> }> {
  const bodies: string[] = [];
  const server = http.createServer((req, res) => {
    let buf = '';
    req.on('data', (c) => { buf += c.toString(); });
    req.on('end', () => {
      bodies.push(buf);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"partialSuccess":{}}');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${addr.port}`,
    bodies,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function makeRt(tag: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-otlp-rt-${tag}-`));
  cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  const rt = new NodeRuntime({ dataDir: dir });
  cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
  await rt.start();
  return rt;
}

describe('F-61 NodeRuntime lifecycle management and scoped HTTP control for opt-in OtlpTraceExporter', () => {
  it('default runtime has no active OTLP exporter; scope mappings exact; start requires enabled:true and approvedBy; invalid replacement leaves healthy exporter active', async () => {
    expect(requiredScopeForRequest('GET', '/v1/observability/otlp')).toBe('cores:read');
    expect(requiredScopeForRequest('POST', '/v1/observability/otlp/start')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/observability/otlp/stop')).toBe('admin');

    const rt = await makeRt('a');
    expect(rt.getOtlpTraceExporterStatus()).toEqual({ active: false, stats: null });

    const collector = await makeCollector();
    cleanups.push(collector.close);

    await expect(rt.startOtlpTraceExporter({ endpoint: collector.url, enabled: true })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    await expect(rt.startOtlpTraceExporter({ endpoint: collector.url, approvedBy: 'ops-1' } as any)).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(rt.getOtlpTraceExporterStatus().active).toBe(false);
    expect(collector.bodies).toHaveLength(0);

    // Valid start (pattern restricted to test events only so count assertions are exact)
    await rt.startOtlpTraceExporter({
      endpoint: collector.url, enabled: true, approvedBy: 'ops-1',
      pattern: 'ai.pig.test.otlp', flushIntervalMs: 60_000,
    });
    expect(rt.getOtlpTraceExporterStatus().active).toBe(true);

    // Attempt invalid replacement (non-loopback http without allowInsecureHttp) must NOT kill healthy current exporter
    await expect(rt.startOtlpTraceExporter({
      endpoint: 'http://192.0.2.99:4318', enabled: true, approvedBy: 'ops-2',
    })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(rt.getOtlpTraceExporterStatus().active).toBe(true);

    const tpA = '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01';
    const tpB = '00-cccccccccccccccccccccccccccccccc-dddddddddddddddd-01';
    rt.events.publish({ type: 'ai.pig.test.otlp', source: rt.nodeId, data: { n: 1 }, traceparent: tpA } as any);
    rt.events.publish({ type: 'ai.pig.test.otlp', source: rt.nodeId, data: { n: 2 }, traceparent: tpB } as any);
    await waitFor(() => (rt.getOtlpTraceExporterStatus().stats?.queueDepth ?? 0) >= 2, 8000);

    const stopped = await rt.stopOtlpTraceExporter();
    expect(stopped.active).toBe(false);
    expect(stopped.stats).toMatchObject({ closed: true, exportedSpans: 2, failedSpans: 0 });
    const spans = collector.bodies.flatMap((b) => JSON.parse(b).resourceSpans.flatMap((rs: any) => rs.scopeSpans.flatMap((ss: any) => ss.spans)));
    const traceIds = spans.map((s: any) => s.traceId).sort();
    expect(traceIds).toEqual(['aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 'cccccccccccccccccccccccccccccccc']);
    const parentIds = spans.map((s: any) => s.parentSpanId).sort();
    expect(parentIds).toEqual(['bbbbbbbbbbbbbbbb', 'dddddddddddddddd']);
  }, 60_000);

  it('HTTP routes enforce scopes/validation, never expose Authorization header in status, and rt.stop() auto-closes active exporter', async () => {
    const collector = await makeCollector();
    cleanups.push(collector.close);
    const rt = await makeRt('b');
    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const hdrSecret = 'http-otlp-bearer-secret-abcdef-123456';

    const g0 = await (await fetch(`${srv.url}/v1/observability/otlp`)).json() as any;
    expect(g0).toMatchObject({ ok: true, active: false });

    const badNoApprover = await fetch(`${srv.url}/v1/observability/otlp/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: collector.url, enabled: true }),
    });
    expect(badNoApprover.status).toBe(400);

    const badInsecure = await fetch(`${srv.url}/v1/observability/otlp/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'http://192.0.2.55:4318', enabled: true, approvedBy: 'ops' }),
    });
    expect(badInsecure.status).toBe(400);

    const startRes = await fetch(`${srv.url}/v1/observability/otlp/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        endpoint: collector.url, enabled: true, approvedBy: 'ops-http',
        pattern: 'ai.pig.test.httpotlp', flushIntervalMs: 60_000,
        headers: { Authorization: `Bearer ${hdrSecret}` },
      }),
    });
    expect(startRes.status).toBe(200);
    const startText = await startRes.text();
    expect(startText).not.toContain(hdrSecret);
    expect(JSON.parse(startText).active).toBe(true);

    const stText = await (await fetch(`${srv.url}/v1/observability/otlp`)).text();
    expect(stText).not.toContain(hdrSecret);

    const tp = '00-fedcba9876543210fedcba9876543210-0123456789abcdef-01';
    rt.events.publish({ type: 'ai.pig.test.httpotlp', source: rt.nodeId, data: { ok: true }, traceparent: tp } as any);
    await waitFor(() => (rt.getOtlpTraceExporterStatus().stats?.queueDepth ?? 0) >= 1, 8000);

    const stopRes = await fetch(`${srv.url}/v1/observability/otlp/stop`, { method: 'POST' });
    expect(stopRes.status).toBe(200);
    const stopBody: any = await stopRes.json();
    expect(stopBody.active).toBe(false);
    expect(stopBody.stats.exportedSpans).toBe(1);
    expect(collector.bodies.join('')).toContain('fedcba9876543210fedcba9876543210');
    expect(collector.bodies.join('')).not.toContain(hdrSecret);

    // Start again via HTTP and let rt.stop() clean it up automatically (no timer/subscription leak)
    const start2 = await fetch(`${srv.url}/v1/observability/otlp/start`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: collector.url, enabled: true, approvedBy: 'ops-http', flushIntervalMs: 200 }),
    });
    expect(start2.status).toBe(200);
    await rt.stop();
    const afterStop = rt.getOtlpTraceExporterStatus();
    expect(afterStop.active).toBe(false);
    expect(afterStop.stats?.closed).toBe(true);
    expect(afterStop.stats?.started).toBe(false);
  }, 60_000);
});
