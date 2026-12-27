import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { PigException } from '@pig/contract';
import { DataCore, createSyncHttpHandler, runDataSync } from '@pig/data-core';
import { WorkflowEngine } from '@pig/workflow-core';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

function makeDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

afterEach(async () => {
  while (cleanups.length) {
    try { await cleanups.pop()!(); } catch { /* ignore */ }
  }
  while (tmpDirs.length) {
    try { fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('WorkflowEngine parallel DAG execution', () => {
  it('executes independent fan-out steps concurrently in the same wave and passes all outputs to join step', async () => {
    const dir = makeDir('pig-wf-par-');
    let active = 0;
    let peakActive = 0;
    const executed: string[] = [];

    const wf = new WorkflowEngine({
      dbPath: path.join(dir, 'wf.db'),
      maxStepConcurrency: 4,
      gateway: {
        invoke: async (capId: string, input: any) => {
          executed.push(capId);
          if (capId.startsWith('branch.')) {
            active++;
            peakActive = Math.max(peakActive, active);
            await new Promise((r) => setTimeout(r, 90));
            active--;
            return { branch: capId, doubled: Number(input?.v ?? 0) * 2 };
          }
          if (capId === 'seed') return { base: 10 };
          if (capId === 'join') return { total: input.a + input.b + input.c };
          return { ok: true };
        },
      },
    });
    cleanups.push(() => wf.close());

    const taskId = wf.createTask({
      goal: 'diamond parallel dag',
      dag: {
        steps: [
          { stepId: 's0', capabilityId: 'seed', dependsOn: [] },
          { stepId: 's1', capabilityId: 'branch.a', dependsOn: ['s0'], input: { v: 1 } },
          { stepId: 's2', capabilityId: 'branch.b', dependsOn: ['s0'], input: { v: 2 } },
          { stepId: 's3', capabilityId: 'branch.c', dependsOn: ['s0'], input: { v: 3 } },
          {
            stepId: 's4',
            capabilityId: 'join',
            dependsOn: ['s1', 's2', 's3'],
            input: { a: '{{outputs.s1.doubled}}', b: '{{outputs.s2.doubled}}', c: '{{outputs.s3.doubled}}' },
          },
        ],
      },
    });

    const t0 = Date.now();
    const res = await wf.executeTask(taskId);
    const elapsed = Date.now() - t0;

    expect(res.status).toBe('succeeded');
    expect(peakActive).toBe(3);
    expect(elapsed).toBeLessThan(240);
    expect(res.outputs.s1).toEqual({ branch: 'branch.a', doubled: 2 });
    expect(res.outputs.s2).toEqual({ branch: 'branch.b', doubled: 4 });
    expect(res.outputs.s3).toEqual({ branch: 'branch.c', doubled: 6 });
    expect(res.outputs.s4).toEqual({ total: 12 });
    expect(executed[0]).toBe('seed');
    expect(executed[executed.length - 1]).toBe('join');
  });

  it('respects maxConcurrency cap on wide parallel waves', async () => {
    const dir = makeDir('pig-wf-cap-');
    let active = 0;
    let peakActive = 0;

    const wf = new WorkflowEngine({
      dbPath: path.join(dir, 'wf.db'),
      maxStepConcurrency: 2,
      gateway: {
        invoke: async (capId: string) => {
          active++;
          peakActive = Math.max(peakActive, active);
          await new Promise((r) => setTimeout(r, 40));
          active--;
          return { capId };
        },
      },
    });
    cleanups.push(() => wf.close());

    const taskId = wf.createTask({
      goal: 'bounded concurrency wave',
      dag: {
        maxConcurrency: 2,
        steps: [
          { stepId: 'a', capabilityId: 'work.a', dependsOn: [] },
          { stepId: 'b', capabilityId: 'work.b', dependsOn: [] },
          { stepId: 'c', capabilityId: 'work.c', dependsOn: [] },
          { stepId: 'd', capabilityId: 'work.d', dependsOn: [] },
        ],
      },
    });

    const res = await wf.executeTask(taskId);
    expect(res.status).toBe('succeeded');
    expect(peakActive).toBe(2);
  });

  it('preserves succeeded sibling outputs when another sibling in the same wave pauses for approval, and skips completed sibling on resume', async () => {
    const dir = makeDir('pig-wf-partial-');
    const runCounts: Record<string, number> = { fast: 0, gated: 0, after: 0 };

    const wf = new WorkflowEngine({
      dbPath: path.join(dir, 'wf.db'),
      gateway: {
        invoke: async (capId: string, _input: any, opts?: any) => {
          runCounts[capId] = (runCounts[capId] ?? 0) + 1;
          if (capId === 'fast') return { fastVal: 'saved_once' };
          if (capId === 'gated') {
            if (!opts?.permitTicket) {
              throw new PigException('PIG_FORBIDDEN', 'approval needed', {
                retryable: false,
                details: { decision: 'require_approval' },
              });
            }
            return { gatedVal: 'approved_now' };
          }
          return { merged: true };
        },
      },
    });
    cleanups.push(() => wf.close());

    const taskId = wf.createTask({
      goal: 'partial wave pause resume',
      dag: {
        steps: [
          { stepId: 'fast', capabilityId: 'fast', dependsOn: [] },
          { stepId: 'gated', capabilityId: 'gated', dependsOn: [] },
          { stepId: 'after', capabilityId: 'after', dependsOn: ['fast', 'gated'] },
        ],
      },
    });

    const first = await wf.executeTask(taskId);
    expect(first.status).toBe('paused_input_required');
    expect(runCounts.fast).toBe(1);
    expect(runCounts.gated).toBe(1);
    expect(runCounts.after).toBe(0);

    const resumed = await wf.resumeTask(taskId, {
      interruptId: first.interruptId,
      userDecision: 'approve_once',
      permitTicket: { permitId: 'perm_ok' },
    });
    expect(resumed.status).toBe('succeeded');
    // fast sibling was persisted in wave 1 and must NOT re-execute on resume
    expect(runCounts.fast).toBe(1);
    expect(runCounts.gated).toBe(2);
    expect(runCounts.after).toBe(1);
    expect(resumed.outputs.fast).toEqual({ fastVal: 'saved_once' });
    expect(resumed.outputs.gated).toEqual({ gatedVal: 'approved_now' });
  });
});

describe('SSE /v1/stream/:taskId continuity, monotonic chunkSeq, lastSeq replay & stable attemptId across resumeTask', () => {
  it('keeps live HTTP SSE stream connected across pause/resume with strictly monotonic chunkSeq, zero-loss lastSeq reconnect replay, and stable attemptId for cancel', async () => {
    const dir = makeDir('pig-sse-resume-');
    const rt = new NodeRuntime({ dataDir: dir, startHttp: false });
    cleanups.push(() => rt.stop());
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    rt.capabilities.register({
      capabilityId: 'test.pause_then_ok',
      description: 'succeeds after approval step on resume',
      riskClass: 'read_only',
      handler: async () => ({ done: 'resumed_ok' }),
    });
    const taskId = rt.workflow.createTask({
      goal: 'sse resume continuity & monotonic chunkSeq',
      dag: {
        steps: [
          { stepId: 's0', kind: 'approval', title: 'confirm', dependsOn: [] },
          { stepId: 's1', capabilityId: 'test.pause_then_ok', dependsOn: ['s0'] },
        ],
      },
    });

    // Open ONE persistent SSE connection BEFORE executeTask & keep it open across resumeTask.
    const receivedChunks: Array<Record<string, any>> = [];
    const ac = new AbortController();
    cleanups.push(() => ac.abort());

    const sseRes = await fetch(`${srv.url}/v1/stream/${encodeURIComponent(taskId)}`, {
      headers: { Accept: 'text/event-stream' },
      signal: ac.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseBuf = '';

    const pumpPromise = (async () => {
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          sseBuf += decoder.decode(value, { stream: true });
          const frames = sseBuf.split('\n\n');
          sseBuf = frames.pop() ?? '';
          for (const f of frames) {
            const dataLine = f.split('\n').find((l) => l.startsWith('data: '));
            if (!dataLine) continue;
            try {
              receivedChunks.push(JSON.parse(dataLine.slice(6)));
            } catch { /* ignore */ }
          }
        }
      } catch {
        // aborted on cleanup
      }
    })();

    const paused = await rt.workflow.executeTask(taskId);
    expect(paused.status).toBe('paused_input_required');
    const savedAttemptId = paused.attemptId;

    // Wait until pause chunk arrives on live SSE stream and record lastSeqBeforeResume.
    const pauseDeadline = Date.now() + 3000;
    while (Date.now() < pauseDeadline) {
      if (receivedChunks.some((c) => c.status === 'paused_input_required')) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const lastSeqBeforeResume = receivedChunks[receivedChunks.length - 1]?.chunkSeq ?? 0;
    expect(lastSeqBeforeResume).toBeGreaterThan(0);

    // Resume task on the backend while the SAME SSE client stays connected.
    const resumed = await rt.workflow.resumeTask(taskId, {
      interruptId: paused.interruptId,
      userDecision: 'approve_once',
    });
    expect(resumed.status).toBe('succeeded');
    // Preserves external attemptId contract across resume.
    expect(resumed.attemptId).toBe(savedAttemptId);

    // Wait for final SSE frame on the existing stream without reconnecting.
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline) {
      if (receivedChunks.some((c) => c.type === 'end' && c.status === 'succeeded')) break;
      await new Promise((r) => setTimeout(r, 25));
    }

    ac.abort();
    await pumpPromise;

    // 1. Live SSE received both pre-resume and post-resume chunks over the same stream.
    expect(receivedChunks.some((c) => c.type === 'end' && c.status === 'succeeded')).toBe(true);
    const seqs = receivedChunks.map((c) => Number(c.chunkSeq));
    expect(seqs.length).toBeGreaterThan(lastSeqBeforeResume);
    // 2. Strictly monotonic chunkSeq (never resets to 1 after resume).
    for (let i = 1; i < seqs.length; i++) {
      expect(seqs[i]).toBe(seqs[i - 1]! + 1);
    }
    // 3. Reconnecting with lastSeqBeforeResume replays ALL post-resume chunks with zero loss.
    const replayed: Array<Record<string, any>> = [];
    const unsub = rt.workflow.subscribeStream(taskId, lastSeqBeforeResume, (c) => replayed.push(c));
    unsub();
    const expectedPostResumeSeqs = seqs.filter((s) => s > lastSeqBeforeResume);
    expect(replayed.length).toBe(expectedPostResumeSeqs.length);
    expect(replayed.map((c) => Number(c.chunkSeq))).toEqual(expectedPostResumeSeqs);
    expect(replayed.some((c) => c.type === 'end' && c.status === 'succeeded')).toBe(true);

    // 4. Saved original attemptId remains valid for cancel(taskId, { attemptId }) after resume.
    let releaseSlow!: () => void;
    const slowStarted = new Promise<void>((r) => {
      rt.capabilities.register({
        capabilityId: 'test.slow_cancellable',
        description: 'waits until cancelled',
        riskClass: 'read_only',
        handler: async (_input: any, ctx: any) => {
          r();
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
            ctx?.signal?.addEventListener?.('abort', () => resolve(), { once: true });
          });
          return { ok: true };
        },
      });
    });
    const taskId2 = rt.workflow.createTask({
      goal: 'cancel with original attemptId after resume',
      dag: {
        steps: [
          { stepId: 'a0', kind: 'approval', title: 'confirm', dependsOn: [] },
          { stepId: 'a1', capabilityId: 'test.slow_cancellable', dependsOn: ['a0'] },
        ],
      },
    });
    const paused2 = await rt.workflow.executeTask(taskId2);
    expect(paused2.status).toBe('paused_input_required');
    const origAttempt2 = paused2.attemptId;

    const resumePromise2 = rt.workflow.resumeTask(taskId2, {
      interruptId: paused2.interruptId,
      userDecision: 'approve_once',
    });
    await slowStarted;
    const cancelRes = rt.workflow.cancel(taskId2, { attemptId: origAttempt2 });
    expect(cancelRes).toBeTruthy();
    releaseSlow?.();
    const final2 = await resumePromise2;
    expect(final2.status).toBe('cancelled');
  });
});

describe('DataCore streaming chunked .part blob sync with resume', () => {
  function startSyncServer(core: DataCore): Promise<{ url: string; close: () => Promise<void>; requests: Array<{ url: string; range?: string }> }> {
    const handler = createSyncHttpHandler(core, { supportsBinaryStream: true });
    const requests: Array<{ url: string; range?: string }> = [];
    const srv = http.createServer(async (req, res) => {
      const url = req.url || '/';
      requests.push({ url, range: typeof req.headers.range === 'string' ? req.headers.range : undefined });
      const chunks: Buffer[] = [];
      for await (const c of req) chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c));
      const raw = Buffer.concat(chunks).toString('utf8');
      const body = raw.trim() ? JSON.parse(raw) : undefined;
      const out = await handler({
        method: req.method || 'GET',
        url,
        body,
        headers: req.headers as Record<string, unknown>,
      });
      res.statusCode = out.status;
      if (out.headers) {
        for (const [k, v] of Object.entries(out.headers)) res.setHeader(k, v);
      }
      if (out.binaryBody) {
        res.end(out.binaryBody);
      } else {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(out.body));
      }
    });
    return new Promise((resolve) => {
      srv.listen(0, '127.0.0.1', () => {
        const port = (srv.address() as AddressInfo).port;
        resolve({
          url: `http://127.0.0.1:${port}`,
          requests,
          close: () => new Promise<void>((r) => { srv.close(() => r()); (srv as any).closeAllConnections?.(); }),
        });
      });
    });
  }

  it('streams multi-chunk binary blobs via 206 Range into .part, resumes after mid-transfer disconnect, and verifies SHA-256', async () => {
    const dirA = makeDir('pig-stream-a-');
    const dirB = makeDir('pig-stream-b-');
    const coreA = new DataCore({ dir: dirA, nodeId: 'node_stream_A' });
    const coreB = new DataCore({ dir: dirB, nodeId: 'node_stream_B' });
    cleanups.push(() => coreA.close());
    cleanups.push(() => coreB.close());

    // 200 KiB deterministic binary payload -> with 32 KiB chunks, requires 7 Range requests.
    const payload = crypto.randomBytes(200 * 1024);
    const expectedHex = crypto.createHash('sha256').update(payload).digest('hex');
    const created = coreA.createObject({
      namespace: 'media',
      kind: 'dataset',
      logicalPath: '/large.bin',
      mimeType: 'application/octet-stream',
      data: payload,
    });
    const srvA = await startSyncServer(coreA);
    cleanups.push(() => srvA.close());

    // Sync #1: simulate transient network failure on the 4th blob Range request (after 3 chunks = 96 KiB saved to .part).
    let blobRangeCalls = 0;
    const flakyFetch: typeof fetch = async (input, init) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('/v1/data/sync/blob')) {
        blobRangeCalls++;
        if (blobRangeCalls === 4) {
          throw new Error('simulated_mid_transfer_disconnect');
        }
      }
      return fetch(input, init);
    };

    const res1 = await runDataSync(coreB, srvA.url, {
      namespace: 'media',
      mode: 'pull',
      principal: 'core',
      blobChunkBytes: 32 * 1024,
      fetchImpl: flakyFetch,
    });

    // Meta-first: object metadata landed, blob is pending, and `.part` holds the 96 KiB already downloaded.
    expect(res1.pendingBlobs?.length).toBe(1);
    const partPath = path.join(coreB.blobsDir, expectedHex.slice(0, 2), `${expectedHex}.part`);
    expect(fs.existsSync(partPath)).toBe(true);
    expect(fs.statSync(partPath).size).toBe(96 * 1024);
    expect(coreB.getMeta('media', created.objectId)?.logicalPath).toBe('/large.bin');

    // Sync #2: resumes cleanly from byte 98304 (96 KiB) without re-downloading bytes 0..98303!
    const rangesBeforeResume = srvA.requests.length;
    const res2 = await runDataSync(coreB, srvA.url, {
      namespace: 'media',
      mode: 'pull',
      principal: 'core',
      blobChunkBytes: 32 * 1024,
    });
    expect(res2.pulledBlobs).toBe(1);
    expect(res2.pendingBlobs ?? []).toHaveLength(0);
    expect(fs.existsSync(partPath)).toBe(false);

    const resumedBlobRanges = srvA.requests
      .slice(rangesBeforeResume)
      .filter((r) => r.url.includes('/v1/data/sync/blob'))
      .map((r) => r.range);
    expect(resumedBlobRanges[0]).toBe(`bytes=${96 * 1024}-${128 * 1024 - 1}`);
    expect(resumedBlobRanges.length).toBe(4); // remaining 104 KiB in 4 chunks (32+32+32+8)

    const readBack = coreB.readObject(`pig://media/${created.objectId}`);
    expect(readBack.data?.equals(payload)).toBe(true);
  });

  it('rejects tampered streaming blob chunks with PIG_CONFLICT and removes .part file without corrupting CAS', async () => {
    const dirA = makeDir('pig-tamper-a-');
    const dirB = makeDir('pig-tamper-b-');
    const coreA = new DataCore({ dir: dirA, nodeId: 'node_tamper_A' });
    const coreB = new DataCore({ dir: dirB, nodeId: 'node_tamper_B' });
    cleanups.push(() => coreA.close());
    cleanups.push(() => coreB.close());

    const payload = crypto.randomBytes(80 * 1024);
    const expectedHex = crypto.createHash('sha256').update(payload).digest('hex');
    coreA.createObject({
      namespace: 'secure',
      kind: 'dataset',
      logicalPath: '/doc.bin',
      mimeType: 'application/octet-stream',
      data: payload,
    });
    const srvA = await startSyncServer(coreA);
    cleanups.push(() => srvA.close());

    // Tamper 1 byte in the second chunk while preserving Content-Range headers.
    let chunkNum = 0;
    const tamperFetch: typeof fetch = async (input, init) => {
      const res = await fetch(input, init);
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (urlStr.includes('/v1/data/sync/blob')) {
        chunkNum++;
        if (chunkNum === 2) {
          const buf = Buffer.from(await res.arrayBuffer());
          buf[0] = buf[0]! ^ 0xff;
          return new Response(buf, { status: res.status, headers: res.headers });
        }
      }
      return res;
    };

    await expect(
      runDataSync(coreB, srvA.url, {
        namespace: 'secure',
        mode: 'pull',
        principal: 'core',
        blobChunkBytes: 32 * 1024,
        fetchImpl: tamperFetch,
      }),
    ).rejects.toMatchObject({ code: 'PIG_CONFLICT' });

    const partPath = path.join(coreB.blobsDir, expectedHex.slice(0, 2), `${expectedHex}.part`);
    const casPath = path.join(coreB.blobsDir, expectedHex.slice(0, 2), expectedHex);
    expect(fs.existsSync(partPath)).toBe(false);
    expect(fs.existsSync(casPath)).toBe(false);
  });
});
