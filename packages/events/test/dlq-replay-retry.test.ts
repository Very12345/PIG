import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteDb } from '@pig/storage';
import { EventBus } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    try { cleanups.pop()!(); } catch { /* ignore */ }
  }
});

async function waitFor(cond: () => boolean, timeoutMs = 4000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function makeBus(maxAttempts = 2): EventBus {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dlq-f75-'));
  const db = new SqliteDb(path.join(dir, 'events.db'));
  const bus = new EventBus({ db, nodeId: 'node-dlq-f75', inboxMaxAttempts: maxAttempts, inboxRetryBaseMs: 15, inboxRetryMaxMs: 40 });
  cleanups.push(() => {
    try { bus.close(); } catch { /* ignore */ }
    try { db.close(); } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  });
  return bus;
}

describe('F-75 EventBus DLQ replay/retry consistency, no-vanish guard and explicit filter safety', () => {
  it('retryInbox on a dlq row actually redelivers to handler and clears DLQ on success (was permanently stuck in dlq)', async () => {
    const bus = makeBus(2);
    let shouldFail = true;
    let calls = 0;
    bus.subscribe('f75.retry', () => {
      calls++;
      if (shouldFail) throw new Error('boom');
    }, { consumerId: 'c-retry' });

    const ev = bus.publish({ type: 'f75.retry', source: 'test', data: { v: 1 } });
    await waitFor(() => bus.getInboxRowStatus('c-retry', ev.id)?.status === 'dlq');
    expect(bus.listDlq()).toHaveLength(1);
    const callsAtDlq = calls;

    // Handler still failing -> retryInbox must still invoke handler (was skipped entirely before) and return false
    const failedRetry = await bus.retryInbox('c-retry', ev.id);
    expect(failedRetry).toBe(false);
    expect(calls).toBeGreaterThan(callsAtDlq);
    await waitFor(() => bus.getInboxRowStatus('c-retry', ev.id)?.status === 'dlq' || bus.getInboxRowStatus('c-retry', ev.id)?.status === 'failed');
    await waitFor(() => bus.getInboxRowStatus('c-retry', ev.id)?.status === 'dlq');

    // Handler fixed -> retryInbox delivers once and atomically removes DLQ record
    shouldFail = false;
    const okRetry = await bus.retryInbox('c-retry', ev.id);
    expect(okRetry).toBe(true);
    expect(bus.getInboxRowStatus('c-retry', ev.id)?.status).toBe('delivered');
    expect(bus.listDlq()).toHaveLength(0);
  });

  it('replayDlq never deletes/vanishes inbox DLQ entries that have no active matching subscriber; replays cleanly after re-subscribe', async () => {
    const bus = makeBus(2);
    const unsub = bus.subscribe('f75.resub', () => { throw new Error('initial poison'); }, { consumerId: 'c-resub' });
    const ev = bus.publish({ type: 'f75.resub', source: 'test', data: {} });
    await waitFor(() => bus.getInboxRowStatus('c-resub', ev.id)?.status === 'dlq');
    expect(bus.listDlq()).toHaveLength(1);
    unsub(); // subscriber no longer active

    const skipped = await bus.replayDlq(bus.listDlq()[0]!.id) as any;
    expect(skipped.skippedNoSubscriber).toBe(1);
    expect(skipped.replayed).toBe(0);
    expect(skipped.delivered).toBe(0);
    // Critical: message must NOT vanish from DLQ or sit orphaned in 'pending' with zero retry timers
    expect(bus.listDlq()).toHaveLength(1);
    expect(bus.getInboxRowStatus('c-resub', ev.id)?.status).toBe('dlq');

    // Re-subscribe active handler and replay -> succeeds and clears DLQ atomically
    const seen: string[] = [];
    bus.subscribe('f75.resub', (e) => { seen.push(e.id); }, { consumerId: 'c-resub' });
    const replayed = await bus.replayDlq(bus.listDlq()[0]!.id) as any;
    expect(replayed.replayed).toBe(1);
    expect(replayed.delivered).toBe(1);
    expect(seen).toEqual([ev.id]);
    expect(bus.listDlq()).toHaveLength(0);
    expect(bus.getInboxRowStatus('c-resub', ev.id)?.status).toBe('delivered');
  });

  it('replayDlq honors explicit id filter and rejects unknown/empty implicit filters instead of mass-replaying everything', async () => {
    const bus = makeBus(1);
    const flags = { okA: false };
    bus.subscribe('f75.a', () => { if (!flags.okA) throw new Error('fail a'); }, { consumerId: 'ca' });
    bus.subscribe('f75.b', () => { throw new Error('fail b'); }, { consumerId: 'cb' });
    const evA = bus.publish({ type: 'f75.a', source: 'test', data: {} });
    bus.publish({ type: 'f75.b', source: 'test', data: {} });
    await waitFor(() => bus.listDlq().length === 2);

    // Unknown filter keys (e.g. typo or unsupported) must fail closed with PIG_INVALID_ARGUMENT, touching nothing
    await expect(bus.replayDlq({ typoConsumer: 'ca' } as any)).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    await expect(bus.replayDlq({} as any)).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    await expect(bus.replayDlq({ limit: 'abc' } as any)).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(bus.listDlq()).toHaveLength(2);

    // Explicit id object targets only that single DLQ record (previously ignored id and mass-replayed both)
    flags.okA = true;
    const entryA = bus.listDlq().find((e) => e.eventId === evA.id)!;
    const byId = await bus.replayDlq({ id: entryA.id } as any);
    expect(byId.replayed).toBe(1);
    expect(byId.delivered).toBe(1);
    expect(bus.listDlq().map((e) => e.eventId)).not.toContain(evA.id);
    expect(bus.listDlq()).toHaveLength(1);

    // Explicit all:true opt-in attempts bulk replay of the remaining row(s); failed redelivery stays in DLQ (never lost)
    const allRes = await bus.replayDlq({ all: true } as any);
    expect(allRes.replayed).toBe(1);
    expect(allRes.failed).toBe(1);
    expect(bus.listDlq()).toHaveLength(1);
  });

  it('listDlq filters by type (and replayDlq by type) matching HTTP /v1/events/dlq?type= expectation', async () => {
    const bus = makeBus(1);
    const flags = { okType1: false };
    bus.subscribe('f75.type1', () => { if (!flags.okType1) throw new Error('x'); }, { consumerId: 'ct' });
    bus.subscribe('f75.type2', () => { throw new Error('y'); }, { consumerId: 'ct2' });
    bus.publish({ type: 'f75.type1', source: 's', data: {} });
    bus.publish({ type: 'f75.type2', source: 's', data: {} });
    await waitFor(() => bus.listDlq().length === 2);

    const onlyType1 = bus.listDlq({ type: 'f75.type1' } as any);
    expect(onlyType1).toHaveLength(1);
    expect(onlyType1[0]!.type).toBe('f75.type1');

    flags.okType1 = true;
    const res = await bus.replayDlq({ type: 'f75.type1' } as any);
    expect(res.replayed).toBe(1);
    expect(bus.listDlq()).toHaveLength(1);
    expect(bus.listDlq()[0]!.type).toBe('f75.type2');
  });
});
