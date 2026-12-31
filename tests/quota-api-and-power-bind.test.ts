import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { DualChannelCaptureSession } from '../packages/runtime/src/audio-capture.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-12 Provider quota ledger HTTP API and F-13 capture session EnergyCore auto-binding', () => {
  it('serves quota-policy POST and quota-ledger GET over HTTP with validation and honest null cost for unpriced', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-quota-api-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const post = await fetch(`${srv.url}/v1/providers/quota-policy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'prov_api_test', dailyTokenLimit: 500, inputPerMillionUsd: 2, outputPerMillionUsd: 4 }),
    });
    expect(post.status).toBe(200);
    const pj: any = await post.json();
    expect(pj.ok).toBe(true);
    expect(pj.quotaStatus.dailyTokenLimit).toBe(500);

    // Record explicit priced usage (100 prompt @2 + 50 completion @4 => $0.0004) and unpriced provider usage
    (rt.provider as any).recordTokenUsage('prov_api_test', 'm1', { prompt_tokens: 100, completion_tokens: 50, total_tokens: 150 });
    (rt.provider as any).recordTokenUsage('prov_unpriced_api', 'm1', { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 });

    const getRes = await fetch(`${srv.url}/v1/providers/quota-ledger?providerId=prov_api_test`);
    const gj: any = await getRes.json();
    expect(gj.ok).toBe(true);
    expect(gj.ledger.length).toBe(1);
    expect(gj.ledger[0]).toMatchObject({ providerId: 'prov_api_test', totalTokens: 150, costStatus: 'priced', dailyTokenLimit: 500 });
    expect(gj.ledger[0].estimatedCostUsd).toBeCloseTo(0.0004, 9);

    // Unpriced ledger returns null estimatedCostUsd
    (rt.provider as any).setProviderQuotaPolicy('prov_unpriced_api', { dailyTokenLimit: 1000 });
    const gj2: any = await (await fetch(`${srv.url}/v1/providers/quota-ledger?providerId=prov_unpriced_api`)).json();
    expect(gj2.ledger[0].estimatedCostUsd).toBeNull();
    expect(gj2.ledger[0].costStatus).toBe('unknown_price');

    // Invalid dailyTokenLimit negative -> 400
    const bad = await fetch(`${srv.url}/v1/providers/quota-policy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ providerId: 'prov_api_test', dailyTokenLimit: -5 }),
    });
    expect(bad.status).toBe(400);
  }, 60_000);

  it('automatically pauses summary LLM on real EnergyCore low-battery snapshot and resumes on AC without manual updatePowerState', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pbind-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    let llmCalls = 0;
    const segDir = path.join(dir, 'segments');
    const session = new DualChannelCaptureSession({
      micSource: { channel: 'mic', isRealDevice: false, start() {}, stop() {} },
      loopbackSource: { channel: 'loopback', isRealDevice: false, start() {}, stop() {} },
      persistDir: segDir,
      autoSummarizeSegments: true,
      transcribeSegment: async (s) => `seg ${s.index}`,
      summarize: async () => { llmCalls++; return `summary ${llmCalls}`; },
    });
    cleanups.push(async () => { await session.stop(); });

    await session.start();
    const detach = session.bindToEnergyCore(rt.energy);

    // AC snapshot via real EnergyCore.setSnapshot
    rt.energy.setSnapshot({ nodeId: rt.nodeId, powerSource: 'ac', socPercent: 90, isCharging: true, chargingState: 'charging', thermal: { status: 'nominal' } } as any);
    session.ingestChunk('mic', Buffer.alloc(32000, 1), 0);
    session.ingestChunk('mic', Buffer.alloc(32000, 1), 15_000);
    session.ingestChunk('mic', Buffer.alloc(32000, 1), 30_000);
    await session.drainSummaries();
    expect(llmCalls).toBeGreaterThanOrEqual(1);
    const llmBeforeLow = llmCalls;
    const bytesBeforeLow = session.persistedDataByteCount;

    // Low battery snapshot (10% discharging battery) directly via EnergyCore -> auto pauses summary LLM synchronously
    rt.energy.setSnapshot({
      nodeId: rt.nodeId, powerSource: 'battery', socPercent: 10, batteryPercent: { value: 10, meta: { quality: 'measured', source: 'test' } },
      isCharging: false, chargingState: 'discharging', thermal: { status: 'nominal' },
    } as any);
    expect(session.summaryPaused).toBe(true);
    expect(session.status).toBe('recording_low_battery_summary_paused');

    // Keep recording across multiple windows during low battery
    for (const t of [60_000, 75_000, 90_000, 105_000, 120_000]) {
      session.ingestChunk('mic', Buffer.alloc(32000, 2), t);
      session.ingestChunk('loopback', Buffer.alloc(32000, 3), t);
    }
    await session.drainSummaries();
    expect(llmCalls).toBe(llmBeforeLow); // 0 LLM calls during low battery
    expect(session.persistedDataByteCount).toBeGreaterThan(bytesBeforeLow); // recording kept persisting

    // Restore AC via EnergyCore -> auto resumes deferred summaries
    rt.energy.setSnapshot({ nodeId: rt.nodeId, powerSource: 'ac', socPercent: 40, isCharging: true, chargingState: 'charging', thermal: { status: 'nominal' } } as any);
    expect(session.summaryPaused).toBe(false);
    await session.drainSummaries();
    expect(llmCalls).toBeGreaterThan(llmBeforeLow);

    // Detach listener -> further low battery does not pause session
    detach();
    rt.energy.setSnapshot({ nodeId: rt.nodeId, powerSource: 'battery', socPercent: 8, isCharging: false, chargingState: 'discharging', thermal: { status: 'nominal' } } as any);
    expect(session.summaryPaused).toBe(false);
  }, 60_000);
});
