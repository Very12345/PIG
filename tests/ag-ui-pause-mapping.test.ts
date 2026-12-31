import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import {
  AgUiStreamMapper,
  streamChunkToAgUi,
  agUiEventToDisplayHint,
  validateAgUiEvent,
} from '../adapters/ag-ui/src/index.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

const agUiRequire = createRequire(path.resolve('adapters/ag-ui/package.json'));
const { InterruptSchema } = agUiRequire('@ag-ui/core/schemas');

const ctx = { threadId: 'thread-pause', runId: 'run-pause' };

function expectAllOfficialValid(events: any[]): void {
  for (const ev of events) {
    const v = validateAgUiEvent(ev);
    expect(v.ok, `event ${ev.type} failed official EventSchema: ${JSON.stringify(v.errors)}`).toBe(true);
  }
}

async function readSseAgUiEvents(
  baseUrl: string,
  reqPath: string,
  stopWhen: (events: any[]) => boolean,
  timeoutMs = 8000,
): Promise<any[]> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  const events: any[] = [];
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  try {
    const res = await fetch(`${baseUrl}${reqPath}`, { signal: ac.signal });
    expect(res.status).toBe(200);
    reader = res.body!.getReader();
    const dec = new TextDecoder();
    let buf = '';
    while (!stopWhen(events)) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let idx: number;
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        for (const line of frame.split('\n')) {
          if (!line.startsWith('data:')) continue;
          const raw = line.slice(5).trim();
          if (!raw) continue;
          try { events.push(JSON.parse(raw)); } catch { /* non-JSON comment */ }
        }
      }
      if (stopWhen(events)) break;
    }
  } catch (err: any) {
    if (err?.name !== 'AbortError') throw err;
  } finally {
    clearTimeout(timer);
    ac.abort();
    try { await reader?.cancel(); } catch { /* ignore */ }
  }
  return events;
}

describe('F-50 AG-UI suspension mapping fidelity — checkpoint_notice and end never fake completion (PLAN §2.4 AG-UI rule)', () => {
  it('stateless streamChunkToAgUi maps engine-shaped checkpoint_notice pause to STATE_SNAPSHOT + explicit paused status (never plain completed), leaving generic checkpoint_notice unchanged', () => {
    const enginePauseChunk = {
      streamId: 't1:att1', chunkSeq: 4, taskId: 't1',
      type: 'checkpoint_notice', status: 'paused_checkpoint',
      payload: { status: 'paused_checkpoint', deferredReason: 'energy_constraint', checkpointRef: 'pig://obj/chk1', stepIndex: 1 },
    };
    const out = streamChunkToAgUi(enginePauseChunk, ctx) as any[];
    expect(Array.isArray(out)).toBe(true);
    expect(out.map((e) => e.type)).toEqual(['STATE_SNAPSHOT', 'CUSTOM']);
    expect(out[1]).toMatchObject({ name: 'pig.task.status', status: 'paused_checkpoint', taskId: 't1' });
    expectAllOfficialValid(out);
    const hint = agUiEventToDisplayHint(out[1]);
    expect(hint.status).toBe('paused_checkpoint');
    expect(hint.status).not.toBe('completed');

    // Non-pause checkpoint notices keep exact legacy single STATE_SNAPSHOT shape
    expect(streamChunkToAgUi({ chunkSeq: 5, type: 'checkpoint_notice', payload: { checkpointId: 'c1' } }, ctx)).toEqual({
      type: 'STATE_SNAPSHOT', snapshot: { checkpointId: 'c1' },
    });

    // end chunks with pause/running/unknown statuses never map to plain completion RUN_FINISHED
    for (const st of ['paused_checkpoint', 'paused_input_required', 'paused_auth_required', 'uncertain', 'running', 'queued', 'unknown']) {
      const ev = streamChunkToAgUi({ type: 'end', status: st, payload: { status: st } }, ctx) as any;
      expect(ev.type).not.toBe('RUN_FINISHED');
      expect(ev.type).toBe('CUSTOM');
      expect(ev.status).toBe(st);
      expect(agUiEventToDisplayHint(ev).status).toBe(st);
      expectAllOfficialValid([ev]);
    }

    // nativeInterrupt=true on stateless end with pause status yields official interrupt outcome with deferredReason
    const natEnd = streamChunkToAgUi(
      { type: 'end', status: 'paused_checkpoint', payload: { status: 'paused_checkpoint', deferredReason: 'deadline_exceeded' } },
      { ...ctx, nativeInterrupt: true },
    ) as any;
    expect(natEnd.type).toBe('RUN_FINISHED');
    expect(natEnd.outcome?.type).toBe('interrupt');
    expect(natEnd.outcome.interrupts[0].reason).toBe('deadline_exceeded');
    expect(natEnd.outcome.interrupts[0].metadata.pigStatus).toBe('paused_checkpoint');
    expect(InterruptSchema.safeParse(natEnd.outcome.interrupts[0]).success).toBe(true);
    expectAllOfficialValid([natEnd]);
  });

  it('AgUiStreamMapper default mode tracks lastStatus from checkpoint_notice, dedupes trailing status-less end into zero fake RUN_FINISHED, and still completes after real resume', () => {
    const m = new AgUiStreamMapper(ctx);
    const all: any[] = [...m.start()];
    all.push(...m.mapChunk({ chunkSeq: 1, type: 'progress', status: 'running', payload: { status: 'running', phase: 'start', stepId: 's0' } }));
    all.push(...m.mapChunk({ chunkSeq: 2, type: 'text_delta', payload: { delta: 'draft' } }));
    const cp = m.mapChunk({
      chunkSeq: 3, type: 'checkpoint_notice', status: 'paused_checkpoint',
      payload: { status: 'paused_checkpoint', deferredReason: 'energy_constraint', checkpointRef: 'pig://obj/c1', stepIndex: 1 },
    });
    all.push(...cp);
    expect(m.currentStatus).toBe('paused_checkpoint');
    expect(m.isFinished).toBe(false); // non-native stream stays open for future resume
    expect(cp.some((e) => e.type === 'CUSTOM' && e.status === 'paused_checkpoint')).toBe(true);
    expect(cp.some((e) => e.type === 'TEXT_MESSAGE_END')).toBe(true); // open text message closed cleanly before pause status

    // Trailing status-less end (or explicit paused end) must NOT emit plain RUN_FINISHED success nor duplicate pause status
    const tailEnd = m.mapChunk({ chunkSeq: 4, type: 'end', payload: {} });
    all.push(...tailEnd);
    expect(tailEnd.filter((e) => e.type === 'RUN_FINISHED')).toEqual([]);
    expect(tailEnd.filter((e) => e.type === 'CUSTOM' && e.name === 'pig.task.status')).toEqual([]);
    expect(m.isFinished).toBe(true);
    expect(m.currentStatus).toBe('paused_checkpoint');
    expect(all.filter((e) => e.type === 'RUN_FINISHED')).toEqual([]); // zero fake completion across whole run
    expectAllOfficialValid(all);

    // A separate stream that pauses on checkpoint_notice, then genuinely resumes and succeeds, emits real RUN_FINISHED once
    const m2 = new AgUiStreamMapper(ctx);
    const evs: any[] = [...m2.start()];
    evs.push(...m2.mapChunk({ chunkSeq: 1, type: 'checkpoint_notice', status: 'paused_checkpoint', payload: { status: 'paused_checkpoint', deferredReason: 'lease_lost' } }));
    evs.push(...m2.mapChunk({ chunkSeq: 2, type: 'progress', status: 'running', payload: { status: 'running', phase: 'running' } }));
    evs.push(...m2.mapChunk({ chunkSeq: 3, type: 'end', payload: { status: 'succeeded' } }));
    const rf = evs.filter((e) => e.type === 'RUN_FINISHED');
    expect(rf).toHaveLength(1);
    expect(rf[0].outcome).toBeUndefined();
    expect(agUiEventToDisplayHint(rf[0]).status).toBe('completed');
    expectAllOfficialValid(evs);
  });

  it('AgUiStreamMapper nativeInterrupt=true converts real checkpoint_notice pause into official RUN_FINISHED interrupt with deferredReason reason (not human_approval) and stops trailing events', () => {
    for (const deferredReason of ['energy_constraint', 'waiting_partition']) {
      const m = new AgUiStreamMapper({ ...ctx, nativeInterrupt: true });
      m.start();
      m.mapChunk({ chunkSeq: 1, type: 'text_delta', payload: { delta: 'partial answer' } });
      const out = m.mapChunk({
        chunkSeq: 2, type: 'checkpoint_notice', status: 'paused_checkpoint',
        payload: { status: 'paused_checkpoint', deferredReason, checkpointRef: 'pig://obj/chk', stepIndex: 2 },
      });
      const last = out[out.length - 1];
      expect(last.type).toBe('RUN_FINISHED');
      expect(last.outcome?.type).toBe('interrupt');
      expect(out.some((e) => e.type === 'TEXT_MESSAGE_END')).toBe(true);
      const intr = last.outcome.interrupts[0];
      expect(intr.reason).toBe(deferredReason);
      expect(intr.reason).not.toBe('human_approval');
      expect(intr.metadata.pigStatus).toBe('paused_checkpoint');
      expect(intr.metadata.deferredReason).toBe(deferredReason);
      expect(InterruptSchema.safeParse(intr).success).toBe(true);
      expectAllOfficialValid(out);
      expect(agUiEventToDisplayHint(last)).toMatchObject({ kind: 'interrupt', status: 'paused_checkpoint' });
      expect(m.isFinished).toBe(true);
      expect(m.currentStatus).toBe('paused_checkpoint');
      expect(m.mapChunk({ chunkSeq: 3, type: 'end', payload: { status: 'succeeded' } })).toEqual([]);
      expect(m.mapChunk({ chunkSeq: 4, type: 'text_delta', payload: { delta: 'late' } })).toEqual([]);
    }
  });

  it('real HTTP /v1/ag-ui/stream/:taskId emits interrupt outcome / paused status for real paused workflow via replay, live subscription and lastSeq reconnect (zero fake RUN_FINISHED)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-agui-http-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir, nodeId: 'node-agui-local' });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    rt.connectivity.stop();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    rt.capabilities.register({
      capabilityId: 'agui.remote.op', nodeId: 'peer-offline-x', endpointUrl: 'http://127.0.0.1:59996', riskClass: 'read_only',
    });
    rt.connectivity.setMode('grid_partition', { wanReachable: true, reachableNodeIds: [] });

    const taskId = rt.workflow.createTask({
      goal: 'pause then inspect over AG-UI HTTP SSE',
      dag: [{ stepId: 'r0', kind: 'capability', capabilityId: 'agui.remote.op', targetNodeId: 'peer-offline-x', sideEffectClass: 'readonly' }] as any,
    });
    const pr = await rt.workflow.executeTask(taskId);
    expect(pr.status).toBe('paused_checkpoint');
    expect(pr.deferredReason).toBe('waiting_partition');

    // A) Native interrupt mode, full replay from lastSeq=0 (task already paused before SSE connect)
    const nativeEv = await readSseAgUiEvents(
      srv.url,
      `/v1/ag-ui/stream/${taskId}?nativeInterrupt=true&lastSeq=0`,
      (evs) => evs.some((e) => e.type === 'RUN_FINISHED'),
    );
    const rfNative = nativeEv.filter((e) => e.type === 'RUN_FINISHED');
    expect(rfNative).toHaveLength(1);
    expect(rfNative[0].outcome?.type).toBe('interrupt');
    expect(rfNative[0].outcome.interrupts[0].reason).toBe('waiting_partition');
    expectAllOfficialValid(nativeEv);

    // B) Non-native mode via reconnect at latest chunkSeq (replay window empty -> HTTP reconnect current-paused compensation path)
    const taskRow: any = rt.workflow.getTask(taskId);
    const maxSeqRow: any = (rt as any).db.raw
      .prepare('SELECT COALESCE(MAX(chunk_seq), 0) AS m FROM wf_stream_chunks WHERE stream_id = ?')
      .get(`${taskId}:${taskRow.attemptId}`);
    const lastSeq = Number(maxSeqRow.m);
    const reconnectEv = await readSseAgUiEvents(
      srv.url,
      `/v1/ag-ui/stream/${taskId}?lastSeq=${lastSeq}`,
      (evs) => evs.some((e) => e.type === 'CUSTOM' && e.status === 'paused_checkpoint'),
    );
    expect(reconnectEv.some((e) => e.type === 'RUN_STARTED')).toBe(true);
    const statusEv = reconnectEv.find((e) => e.type === 'CUSTOM' && e.status === 'paused_checkpoint');
    expect(statusEv).toBeTruthy();
    expect(agUiEventToDisplayHint(statusEv).status).toBe('paused_checkpoint');
    expect(reconnectEv.filter((e) => e.type === 'RUN_FINISHED')).toEqual([]); // zero fake completion
    expectAllOfficialValid(reconnectEv);

    // C) Reconnect at latest lastSeq in nativeInterrupt=true mode also receives interrupt outcome (not bare RUN_STARTED)
    const reconnectNative = await readSseAgUiEvents(
      srv.url,
      `/v1/ag-ui/stream/${taskId}?nativeInterrupt=1&lastSeq=${lastSeq}`,
      (evs) => evs.some((e) => e.type === 'RUN_FINISHED'),
    );
    const rfs = reconnectNative.filter((e) => e.type === 'RUN_FINISHED');
    expect(rfs).toHaveLength(1);
    expect(rfs[0].outcome?.type).toBe('interrupt');
    expect(rfs[0].outcome.interrupts[0].metadata.pigStatus).toBe('paused_checkpoint');
    expectAllOfficialValid(reconnectNative);
  }, 60_000);
});
