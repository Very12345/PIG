import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DualChannelCaptureSession,
  type AudioCaptureSource,
  type AudioCaptureChannel,
} from '../packages/runtime/src/audio-capture.js';

class SimulatedSource implements AudioCaptureSource {
  readonly isRealDevice: boolean;
  readonly deviceId: string;
  started = false;
  stopped = false;
  private onChunk?: (chunk: { channel: AudioCaptureChannel; data: Buffer; timestampMs?: number }) => void;
  constructor(readonly channel: AudioCaptureChannel, isRealDevice = false) {
    this.isRealDevice = isRealDevice;
    this.deviceId = `sim-${channel}`;
  }
  start(onChunk: (chunk: { channel: AudioCaptureChannel; data: Buffer; timestampMs?: number }) => void): void {
    this.started = true;
    this.onChunk = onChunk;
  }
  emit(data: Buffer, timestampMs: number): void {
    this.onChunk?.({ channel: this.channel, data, timestampMs });
  }
  stop(): void {
    this.stopped = true;
  }
}

function pcmBytes(n: number, fill = 1): Buffer {
  const even = n - (n % 2);
  return Buffer.alloc(even, fill);
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('T-09 DualChannelCaptureSession：双路 30s 切片与低电保录音状态机', () => {
  it('模拟双路流按精确 30s 窗口切片，时间戳/通道标记/落盘 WAV 大小准确，且诚实标 simulated 不计 matrixReady', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-audio-slice-'));
    const mic = new SimulatedSource('mic');
    const loop = new SimulatedSource('loopback');
    const session = new DualChannelCaptureSession({ micSource: mic, loopbackSource: loop, persistDir: dir });
    cleanups.push(async () => { await session.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

    await session.start();
    expect(mic.started).toBe(true);
    expect(loop.started).toBe(true);

    const micChunk = pcmBytes(32_000, 3); // 1s of 16kHz 16-bit PCM per source timestamp step
    const loopChunk = pcmBytes(16_000, 5); // 0.5s equivalent byte volume
    for (let t = 0; t <= 120_000; t += 15_000) {
      mic.emit(micChunk, t);
      loop.emit(loopChunk, t);
    }

    const evBeforeStop = session.getEvidence();
    expect(evBeforeStop.captureMode).toBe('simulated');
    expect(evBeforeStop.simulated).toBe(true);
    expect(evBeforeStop.matrixReadyEligible).toBe(false);
    expect(evBeforeStop.matrixReadyContribution).toBe('none_missing_or_simulated');

    const ev = await session.stop();
    expect(ev.status).toBe('stopped');
    expect(ev.segmentsCount).toBe(5);

    const segs = session.closedSegments;
    expect(segs.map((s) => s.index)).toEqual([0, 1, 2, 3, 4]);
    expect(segs.map((s) => s.startMs)).toEqual([0, 30_000, 60_000, 90_000, 120_000]);
    expect(segs.map((s) => s.endMs)).toEqual([30_000, 60_000, 90_000, 120_000, 121_000]);
    for (const s of segs) {
      expect(s.durationMs).toBe(s.endMs - s.startMs);
      const expectedChunks = s.index < 4 ? 2 : 1; // 15s step -> 2 chunks per [0,30000) window; trailing window holds t=120_000
      expect(s.micBytes).toBe(expectedChunks * micChunk.length);
      expect(s.loopbackBytes).toBe(expectedChunks * loopChunk.length);
      expect(s.channelTags).toEqual(['mic', 'loopback']);
      expect(s.simulated).toBe(true);

      const micFile = s.files.find((f) => f.endsWith('-mic.wav'))!;
      const wav = fs.readFileSync(micFile);
      expect(wav.toString('ascii', 0, 4)).toBe('RIFF');
      expect(wav.toString('ascii', 8, 12)).toBe('WAVE');
      expect(wav.length).toBe(44 + s.micBytes);
    }
    expect(mic.stopped).toBe(true);
    expect(loop.stopped).toBe(true);
  });

  it('低电触发时录音字节与磁盘 WAV 持续增长而摘要 LLM 调用为 0，电量恢复后自动补跑积压摘要', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-audio-lowbat-'));
    const mic = new SimulatedSource('mic');
    const loop = new SimulatedSource('loopback');
    let llmCalls = 0;
    const session = new DualChannelCaptureSession({
      micSource: mic,
      loopbackSource: loop,
      persistDir: dir,
      autoSummarizeSegments: true,
      transcribeSegment: async (seg) => `片段 ${seg.index} 转写文本`,
      summarize: async (texts) => {
        llmCalls++;
        return `纪要(${llmCalls}): ${texts.length}段`;
      },
    });
    cleanups.push(async () => { await session.stop(); fs.rmSync(dir, { recursive: true, force: true }); });

    session.updatePowerState({ batteryPercent: 85, charging: false });
    await session.start();

    // Normal battery: t=0..45s -> window 0 closes and summarizes via LLM
    for (const t of [0, 15_000, 30_000, 45_000]) {
      mic.emit(pcmBytes(32_000, 1), t);
      loop.emit(pcmBytes(32_000, 2), t);
    }
    await session.drainSummaries();
    expect(llmCalls).toBe(1);
    expect(session.summaryLlmCalls).toBe(1);
    expect(session.summaryPaused).toBe(false);

    // Trigger low battery (<=20%, discharging)
    const low = session.updatePowerState({ batteryPercent: 15, charging: false });
    expect(low.summaryPaused).toBe(true);
    expect(low.status).toBe('recording_low_battery_summary_paused');

    const bytesBeforeLow = session.persistedDataByteCount;
    const filesBeforeLow = fs.readdirSync(dir).length;
    const llmBeforeLow = llmCalls;

    // Continue recording across 4 more 30s windows while battery stays low
    for (let t = 60_000; t <= 165_000; t += 15_000) {
      mic.emit(pcmBytes(32_000, 3), t);
      loop.emit(pcmBytes(32_000, 4), t);
      session.updatePowerState({ batteryPercent: 14, charging: false });
    }
    await session.drainSummaries();

    expect(llmCalls).toBe(llmBeforeLow); // 0 new LLM calls during low battery
    expect(session.summaryLlmCalls).toBe(llmBeforeLow);
    expect(session.persistedDataByteCount).toBeGreaterThan(bytesBeforeLow);
    expect(fs.readdirSync(dir).length).toBeGreaterThan(filesBeforeLow);
    expect(session.getEvidence().deferredSummaries).toBeGreaterThan(0);
    expect(session.status).toBe('recording_low_battery_summary_paused');

    // Battery recovers -> summaries resume and drain deferred backlog
    const rec = session.updatePowerState({ batteryPercent: 60, charging: true });
    expect(rec.summaryPaused).toBe(false);
    expect(rec.status).toBe('recording');
    await session.drainSummaries();
    expect(llmCalls).toBeGreaterThan(llmBeforeLow);
    expect(session.getEvidence().deferredSummaries).toBe(0);

    const ev = await session.stop();
    expect(ev.summaryLlmCalls).toBe(llmCalls);
  });

  it('无采集源时返回 missing_external，不录音不调 LLM 且不计 matrixReady；单路或真实双路状态如实区分', async () => {
    let llmCalls = 0;
    const none = new DualChannelCaptureSession({
      summarize: async () => { llmCalls++; return 'should never run'; },
    });
    const evStart = await none.start();
    expect(evStart.status).toBe('missing_external');
    expect(evStart.captureMode).toBe('missing_external');
    expect(evStart.missingExternal).toContain('microphone_capture_source');
    expect(evStart.missingExternal).toContain('system_loopback_capture_source');
    expect(evStart.matrixReadyEligible).toBe(false);

    none.ingestChunk('mic', pcmBytes(3200, 1), 0);
    const sum = await none.requestSummary();
    expect(sum.llmCalled).toBe(false);
    expect(sum.status).toBe('missing_external');
    expect(llmCalls).toBe(0);
    expect((await none.stop()).status).toBe('missing_external');

    // Partial real source (only mic) -> live_partial_channel, not matrixReadyEligible
    const micOnly = new SimulatedSource('mic', true);
    const partial = new DualChannelCaptureSession({ micSource: micOnly });
    cleanups.push(() => partial.stop());
    await partial.start();
    micOnly.emit(pcmBytes(6400), 0);
    expect(partial.getEvidence().captureMode).toBe('live_partial_channel');
    expect(partial.getEvidence().matrixReadyEligible).toBe(false);
    await partial.stop();

    // Positive control: both real devices emitting data -> live_dual_channel eligible
    const realMic = new SimulatedSource('mic', true);
    const realLoop = new SimulatedSource('loopback', true);
    const bothReal = new DualChannelCaptureSession({ micSource: realMic, loopbackSource: realLoop });
    cleanups.push(() => bothReal.stop());
    await bothReal.start();
    realMic.emit(pcmBytes(6400), 0);
    realLoop.emit(pcmBytes(6400), 0);
    const bothEv = bothReal.getEvidence();
    expect(bothEv.captureMode).toBe('live_dual_channel');
    expect(bothEv.matrixReadyEligible).toBe(true);
    expect(bothEv.matrixReadyContribution).toBe('candidate_capture_evidence_only');
    await bothReal.stop();
  });
});
