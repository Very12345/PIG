import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export type AudioCaptureChannel = 'mic' | 'loopback';

export interface AudioCaptureChunk {
  channel: AudioCaptureChannel;
  data: Buffer | Uint8Array;
  /** Offset in milliseconds relative to session start. Defaults to session clock offset. */
  timestampMs?: number;
}

/**
 * Dual-channel audio source abstraction (ADR / S06 T-09).
 * Native Windows WASAPI (mic + loopback) adapters implement this interface;
 * tests and dry runs inject simulated sources with `isRealDevice: false`.
 */
export interface AudioCaptureSource {
  readonly channel: AudioCaptureChannel;
  /** True ONLY for an actual hardware/OS capture backend, never for simulated streams. */
  readonly isRealDevice: boolean;
  readonly deviceId?: string;
  start(onChunk: (chunk: AudioCaptureChunk) => void, onError?: (err: Error) => void): Promise<void> | void;
  stop(): Promise<void> | void;
}

export interface PowerStateInput {
  batteryPercent: number | null;
  charging: boolean;
}

export type CaptureSessionStatus =
  | 'idle'
  | 'recording'
  | 'recording_low_battery_summary_paused'
  | 'stopped'
  | 'missing_external';

export interface CapturedAudioSegment {
  index: number;
  startMs: number;
  endMs: number;
  durationMs: number;
  micBytes: number;
  loopbackBytes: number;
  channelTags: AudioCaptureChannel[];
  micPcm: Buffer;
  loopbackPcm: Buffer;
  sha256: string;
  simulated: boolean;
  files: string[];
  persistedDataBytes: number;
  transcript?: string;
}

export interface SummaryOutcome {
  status: 'succeeded' | 'deferred_low_battery' | 'missing_external' | 'no_transcript' | 'not_recording';
  llmCalled: boolean;
  summaryText?: string;
  reason?: string;
  fromMs: number;
  toMs: number;
}

export interface CaptureSessionEvidence {
  status: CaptureSessionStatus;
  captureMode: 'missing_external' | 'simulated' | 'live_dual_channel' | 'live_partial_channel';
  simulated: boolean;
  missingExternal: string[];
  realMicrophone: boolean;
  realLoopback: boolean;
  micBytesReceived: number;
  loopbackBytesReceived: number;
  totalBytesReceived: number;
  persistedDataBytes: number;
  segmentsCount: number;
  segmentDurationMs: number;
  summaryPaused: boolean;
  summaryLlmCalls: number;
  asrCalls: number;
  deferredSummaries: number;
  completedSummaries: number;
  /** Only true when BOTH physical channels are real devices with captured bytes (and session not missing_external). */
  matrixReadyEligible: boolean;
  matrixReadyContribution: 'none_missing_or_simulated' | 'candidate_capture_evidence_only';
  boundaryNote: string;
}

export interface DualChannelCaptureOptions {
  micSource?: AudioCaptureSource | null;
  loopbackSource?: AudioCaptureSource | null;
  segmentDurationMs?: number;
  lowBatteryThresholdPercent?: number;
  resumeBatteryThresholdPercent?: number;
  sampleRate?: number;
  /** Bytes per second per mono channel used to estimate chunk duration when estimating endMs. */
  bytesPerSecond?: number;
  persistDir?: string;
  /** Automatically request per-segment LLM summary on window close (subject to low-battery pause). */
  autoSummarizeSegments?: boolean;
  clock?: () => number;
  transcribeSegment?: (segment: CapturedAudioSegment) => Promise<string>;
  summarize?: (transcripts: string[], range: { fromMs: number; toMs: number }) => Promise<string>;
}

export function encodePcmWav(pcm: Buffer, sampleRate = 16000, channels = 1): Buffer {
  const dataSize = pcm.length - (pcm.length % 2);
  const data = dataSize === pcm.length ? pcm : pcm.subarray(0, dataSize);
  const buf = Buffer.alloc(44 + data.length);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + data.length, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(16, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * channels * 2, 28);
  buf.writeUInt16LE(channels * 2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(data.length, 40);
  data.copy(buf, 44);
  return buf;
}

export function mixPcm16Mono(a: Buffer, b: Buffer): Buffer {
  const evenA = a.subarray(0, a.length - (a.length % 2));
  const evenB = b.subarray(0, b.length - (b.length % 2));
  const n = Math.max(evenA.length, evenB.length) / 2;
  const out = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) {
    const sa = i * 2 < evenA.length ? evenA.readInt16LE(i * 2) : 0;
    const sb = i * 2 < evenB.length ? evenB.readInt16LE(i * 2) : 0;
    out.writeInt16LE(Math.round((sa + sb) / 2), i * 2);
  }
  return out;
}

interface OpenWindow {
  index: number;
  micChunks: Buffer[];
  loopbackChunks: Buffer[];
  micBytes: number;
  loopbackBytes: number;
}

/**
 * Dual-channel 30s-window capture session state machine.
 * - Windows are sliced by capture-relative timestamps into exact 30_000ms slots.
 * - Low battery pauses ONLY LLM summarization; capture and disk persistence never stop.
 * - Simulated sources are flagged `simulated: true`; absent sources yield `missing_external` and never count toward matrixReady.
 */
export class DualChannelCaptureSession {
  readonly segmentDurationMs: number;
  readonly lowBatteryThresholdPercent: number;
  readonly resumeBatteryThresholdPercent: number;
  readonly sampleRate: number;
  readonly bytesPerSecond: number;
  readonly persistDir?: string;

  private readonly micSource: AudioCaptureSource | null;
  private readonly loopbackSource: AudioCaptureSource | null;
  private readonly autoSummarizeSegments: boolean;
  private readonly clock: () => number;
  private readonly transcribeSegment?: (segment: CapturedAudioSegment) => Promise<string>;
  private readonly summarize?: (transcripts: string[], range: { fromMs: number; toMs: number }) => Promise<string>;

  private statusValue: CaptureSessionStatus = 'idle';
  private startWallMs = 0;
  private highWaterMs = 0;
  private windows = new Map<number, OpenWindow>();
  private segments: CapturedAudioSegment[] = [];
  private micBytesReceived = 0;
  private loopbackBytesReceived = 0;
  private persistedDataBytes = 0;
  private summaryPausedValue = false;
  private summaryLlmCallsValue = 0;
  private asrCallsValue = 0;
  private completedSummariesValue = 0;
  private deferredQueue: Array<{ fromMs: number; toMs: number }> = [];
  private asrChain: Promise<void> = Promise.resolve();
  private summaryChain: Promise<void> = Promise.resolve();
  private captureErrors: string[] = [];
  private missingExternalList: string[] = [];

  constructor(opts: DualChannelCaptureOptions = {}) {
    this.micSource = opts.micSource && opts.micSource.channel === 'mic' ? opts.micSource : null;
    this.loopbackSource = opts.loopbackSource && opts.loopbackSource.channel === 'loopback' ? opts.loopbackSource : null;
    this.segmentDurationMs = opts.segmentDurationMs && opts.segmentDurationMs > 0 ? opts.segmentDurationMs : 30_000;
    this.lowBatteryThresholdPercent = opts.lowBatteryThresholdPercent ?? 20;
    this.resumeBatteryThresholdPercent = Math.max(
      this.lowBatteryThresholdPercent,
      opts.resumeBatteryThresholdPercent ?? this.lowBatteryThresholdPercent + 5,
    );
    this.sampleRate = opts.sampleRate && opts.sampleRate > 0 ? opts.sampleRate : 16000;
    this.bytesPerSecond = opts.bytesPerSecond && opts.bytesPerSecond > 0 ? opts.bytesPerSecond : this.sampleRate * 2;
    this.persistDir = opts.persistDir;
    this.autoSummarizeSegments = opts.autoSummarizeSegments === true;
    this.clock = opts.clock ?? (() => Date.now());
    this.transcribeSegment = opts.transcribeSegment;
    this.summarize = opts.summarize;
  }

  get status(): CaptureSessionStatus {
    return this.statusValue;
  }

  get summaryPaused(): boolean {
    return this.summaryPausedValue;
  }

  get summaryLlmCalls(): number {
    return this.summaryLlmCallsValue;
  }

  get persistedDataByteCount(): number {
    return this.persistedDataBytes;
  }

  get totalBytesReceived(): number {
    return this.micBytesReceived + this.loopbackBytesReceived;
  }

  get closedSegments(): ReadonlyArray<CapturedAudioSegment> {
    return this.segments;
  }

  async start(): Promise<CaptureSessionEvidence> {
    if (this.statusValue === 'recording' || this.statusValue === 'recording_low_battery_summary_paused') {
      return this.getEvidence();
    }
    const missing: string[] = [];
    if (!this.micSource) missing.push('microphone_capture_source');
    if (!this.loopbackSource) missing.push('system_loopback_capture_source');
    this.missingExternalList = missing;

    // T-09 honesty rule: without capture sources, never pretend to record or run summary LLM.
    if (!this.micSource && !this.loopbackSource) {
      this.statusValue = 'missing_external';
      return this.getEvidence();
    }

    this.startWallMs = this.clock();
    this.highWaterMs = 0;
    this.statusValue = this.summaryPausedValue ? 'recording_low_battery_summary_paused' : 'recording';
    if (this.persistDir) fs.mkdirSync(this.persistDir, { recursive: true });

    const bind = (source: AudioCaptureSource) => {
      const handle = (raw: AudioCaptureChunk) => {
        if (this.statusValue !== 'recording' && this.statusValue !== 'recording_low_battery_summary_paused') return;
        this.ingestChunk(source.channel, raw.data, raw.timestampMs);
      };
      const errHandle = (err: Error) => {
        this.captureErrors.push(String(err?.message || err).slice(0, 200));
      };
      return Promise.resolve(source.start(handle, errHandle)).catch((err) => {
        this.captureErrors.push(`source_start_failed:${source.channel}:${String(err?.message || err).slice(0, 120)}`);
      });
    };

    await Promise.all([
      this.micSource ? bind(this.micSource) : Promise.resolve(),
      this.loopbackSource ? bind(this.loopbackSource) : Promise.resolve(),
    ]);
    return this.getEvidence();
  }

  /**
   * Bind session to an EnergyCore-compatible source so low-battery summary pause and recovery happen automatically
   * on power snapshot changes. Returns detach function (unsubscribes listener).
   */
  bindToEnergyCore(energy: {
    getPowerSnapshot: () => Promise<unknown> | unknown;
    onPowerSnapshot?: (fn: (snap: any) => void) => () => void;
  }): () => void {
    const applySnap = (snap: any): void => {
      if (!snap || typeof snap !== 'object') return;
      const bpVal = snap.batteryPercent?.value ?? snap.socPercent ?? null;
      const batteryPercent = typeof bpVal === 'number' && Number.isFinite(bpVal) ? bpVal : null;
      const charging = snap.powerSource === 'ac' || snap.isCharging === true || snap.chargingState === 'charging';
      this.updatePowerState({ batteryPercent, charging });
    };
    if (energy.onPowerSnapshot && typeof energy.onPowerSnapshot === 'function') {
      const unsub = energy.onPowerSnapshot((s) => applySnap(s));
      Promise.resolve(energy.getPowerSnapshot()).then(applySnap).catch(() => undefined);
      return () => { try { unsub(); } catch { /* ignore */ } };
    }
    Promise.resolve(energy.getPowerSnapshot()).then(applySnap).catch(() => undefined);
    return () => undefined;
  }

  updatePowerState(power: PowerStateInput): { summaryPaused: boolean; status: CaptureSessionStatus; resumedSummaries: number } {
    const lowBattery = !power.charging
      && power.batteryPercent !== null
      && power.batteryPercent <= this.lowBatteryThresholdPercent;
    const recovered = power.charging
      || power.batteryPercent === null
      || power.batteryPercent >= this.resumeBatteryThresholdPercent;

    if (lowBattery && !this.summaryPausedValue) {
      this.summaryPausedValue = true;
    } else if (this.summaryPausedValue && recovered) {
      this.summaryPausedValue = false;
    }

    if (this.statusValue === 'recording' || this.statusValue === 'recording_low_battery_summary_paused') {
      this.statusValue = this.summaryPausedValue ? 'recording_low_battery_summary_paused' : 'recording';
    }

    let resumedSummaries = 0;
    if (!this.summaryPausedValue && this.deferredQueue.length > 0) {
      const pending = this.deferredQueue.splice(0);
      resumedSummaries = pending.length;
      for (const item of pending) {
        const run = this.summaryChain.then(() => this.executeSummary(item.fromMs, item.toMs));
        this.summaryChain = run.then(() => undefined, () => undefined);
      }
    }

    return { summaryPaused: this.summaryPausedValue, status: this.statusValue, resumedSummaries };
  }

  /** Close all windows whose endMs <= relMs (deterministic hook for real-time timers and simulated streams). */
  advanceTo(relMs: number): number {
    if (!Number.isFinite(relMs) || relMs <= this.highWaterMs) return 0;
    this.highWaterMs = relMs;
    return this.closeCompletedWindows();
  }

  ingestChunk(channel: AudioCaptureChannel, data: Buffer | Uint8Array, timestampMs?: number): void {
    if (this.statusValue !== 'recording' && this.statusValue !== 'recording_low_battery_summary_paused') return;
    const buf = Buffer.from(data);
    if (buf.length === 0) return;
    const relMs = Math.max(0, Math.floor(timestampMs ?? (this.clock() - this.startWallMs)));
    this.closeWindowsBefore(Math.floor(relMs / this.segmentDurationMs));

    let win = this.windows.get(this.windowIndexAt(relMs));
    if (!win) {
      win = { index: this.windowIndexAt(relMs), micChunks: [], loopbackChunks: [], micBytes: 0, loopbackBytes: 0 };
      this.windows.set(win.index, win);
    }
    if (channel === 'mic') {
      win.micChunks.push(buf);
      win.micBytes += buf.length;
      this.micBytesReceived += buf.length;
    } else {
      win.loopbackChunks.push(buf);
      win.loopbackBytes += buf.length;
      this.loopbackBytesReceived += buf.length;
    }
    const estDurMs = Math.max(1, Math.round((buf.length / this.bytesPerSecond) * 1000));
    this.highWaterMs = Math.max(this.highWaterMs, relMs + estDurMs);
    this.closeCompletedWindows();
  }

  private windowIndexAt(relMs: number): number {
    return Math.floor(relMs / this.segmentDurationMs);
  }

  private closeWindowsBefore(windowIndex: number): number {
    let closed = 0;
    const indices = [...this.windows.keys()].filter((i) => i < windowIndex).sort((a, b) => a - b);
    for (const i of indices) {
      this.closeWindow(this.windows.get(i)!, (i + 1) * this.segmentDurationMs);
      closed++;
    }
    return closed;
  }

  private closeCompletedWindows(): number {
    let closed = 0;
    const complete = [...this.windows.keys()]
      .filter((i) => (i + 1) * this.segmentDurationMs <= this.highWaterMs)
      .sort((a, b) => a - b);
    for (const i of complete) {
      this.closeWindow(this.windows.get(i)!, (i + 1) * this.segmentDurationMs);
      closed++;
    }
    return closed;
  }

  private closeWindow(win: OpenWindow, windowEndMs: number): void {
    this.windows.delete(win.index);
    const startMs = win.index * this.segmentDurationMs;
    const endMs = Math.max(startMs, windowEndMs);
    const micPcm = Buffer.concat(win.micChunks);
    const loopbackPcm = Buffer.concat(win.loopbackChunks);
    const channelTags: AudioCaptureChannel[] = [];
    if (win.micBytes > 0) channelTags.push('mic');
    if (win.loopbackBytes > 0) channelTags.push('loopback');
    const simulated = !this.micSource?.isRealDevice || !this.loopbackSource?.isRealDevice;

    const files: string[] = [];
    let persistedHere = 0;
    if (this.persistDir) {
      fs.mkdirSync(this.persistDir, { recursive: true });
      const base = path.join(this.persistDir, `seg-${String(win.index).padStart(5, '0')}`);
      if (micPcm.length > 0) {
        const f = `${base}-mic.wav`;
        const wav = encodePcmWav(micPcm, this.sampleRate, 1);
        fs.writeFileSync(f, wav);
        files.push(f);
        persistedHere += wav.length - 44;
      }
      if (loopbackPcm.length > 0) {
        const f = `${base}-loopback.wav`;
        const wav = encodePcmWav(loopbackPcm, this.sampleRate, 1);
        fs.writeFileSync(f, wav);
        files.push(f);
        persistedHere += wav.length - 44;
      }
      const mixPcm = mixPcm16Mono(micPcm, loopbackPcm);
      const mixFile = `${base}-mix.wav`;
      fs.writeFileSync(mixFile, encodePcmWav(mixPcm, this.sampleRate, 1));
      files.push(mixFile);
    }

    this.persistedDataBytes += persistedHere;
    const seg: CapturedAudioSegment = {
      index: win.index,
      startMs,
      endMs,
      durationMs: endMs - startMs,
      micBytes: micPcm.length,
      loopbackBytes: loopbackPcm.length,
      channelTags,
      micPcm,
      loopbackPcm,
      sha256: crypto.createHash('sha256').update(micPcm).update(loopbackPcm).digest('hex'),
      simulated,
      files,
      persistedDataBytes: persistedHere,
    };
    this.segments.push(seg);

    if (this.transcribeSegment) {
      this.asrChain = this.asrChain.then(async () => {
        this.asrCallsValue++;
        try {
          seg.transcript = String(await this.transcribeSegment!(seg)).trim();
        } catch (err) {
          this.captureErrors.push(`asr_failed_seg_${seg.index}:${String((err as Error)?.message || err).slice(0, 120)}`);
        }
      }).catch(() => undefined);
    }

    if (this.autoSummarizeSegments) {
      // Low battery must pause LLM summaries immediately, never queue-then-flush mid-window before pause check.
      this.requestSummary({ fromMs: startMs, toMs: endMs }).catch(() => undefined);
    }
  }

  async requestSummary(range?: { fromMs: number; toMs: number }): Promise<SummaryOutcome> {
    const fromMs = range?.fromMs ?? 0;
    const toMs = range?.toMs ?? Math.max(this.highWaterMs, this.segmentDurationMs);
    if (this.statusValue === 'missing_external') {
      return { status: 'missing_external', llmCalled: false, reason: 'missing_external_capture_sources', fromMs, toMs };
    }
    if (this.statusValue !== 'recording' && this.statusValue !== 'recording_low_battery_summary_paused' && this.statusValue !== 'stopped') {
      return { status: 'not_recording', llmCalled: false, reason: `session_status_${this.statusValue}`, fromMs, toMs };
    }
    if (this.summaryPausedValue) {
      this.deferredQueue.push({ fromMs, toMs });
      return { status: 'deferred_low_battery', llmCalled: false, reason: 'low_battery_keep_recording_summary_paused', fromMs, toMs };
    }
    const run = this.summaryChain.then(() => this.executeSummary(fromMs, toMs));
    this.summaryChain = run.then(() => undefined, () => undefined);
    return run;
  }

  async drainSummaries(): Promise<void> {
    await this.asrChain;
    await this.summaryChain;
    await this.asrChain;
  }

  private async executeSummary(fromMs: number, toMs: number): Promise<SummaryOutcome> {
    if (this.summaryPausedValue) {
      this.deferredQueue.unshift({ fromMs, toMs });
      return { status: 'deferred_low_battery', llmCalled: false, reason: 'low_battery_keep_recording_summary_paused', fromMs, toMs };
    }
    await this.asrChain;
    const texts = this.segments
      .filter((s) => s.endMs > fromMs && s.startMs < toMs && typeof s.transcript === 'string' && s.transcript.length > 0)
      .map((s) => s.transcript!);
    if (texts.length === 0) {
      return { status: 'no_transcript', llmCalled: false, reason: 'no_transcript_in_range', fromMs, toMs };
    }
    if (!this.summarize) {
      return { status: 'no_transcript', llmCalled: false, reason: 'no_summarize_callback_configured', fromMs, toMs };
    }
    this.summaryLlmCallsValue++;
    const summaryText = String(await this.summarize(texts, { fromMs, toMs }));
    this.completedSummariesValue++;
    return { status: 'succeeded', llmCalled: true, summaryText, fromMs, toMs };
  }

  async flushAsr(): Promise<void> {
    await this.asrChain;
  }

  async stop(): Promise<CaptureSessionEvidence> {
    if (this.statusValue === 'missing_external') return this.getEvidence();
    await Promise.all([
      this.micSource ? Promise.resolve(this.micSource.stop()).catch(() => undefined) : Promise.resolve(),
      this.loopbackSource ? Promise.resolve(this.loopbackSource.stop()).catch(() => undefined) : Promise.resolve(),
    ]);
    const remaining = [...this.windows.keys()].sort((a, b) => a - b);
    for (const i of remaining) {
      const win = this.windows.get(i)!;
      const startMs = i * this.segmentDurationMs;
      const endMs = Math.max(this.highWaterMs, startMs + Math.ceil(Math.max(win.micBytes, win.loopbackBytes) / this.bytesPerSecond * 1000));
      this.closeWindow(win, Math.min(endMs, (i + 1) * this.segmentDurationMs));
    }
    await this.asrChain;
    await this.summaryChain;
    await this.asrChain;
    this.statusValue = 'stopped';
    return this.getEvidence();
  }

  getEvidence(): CaptureSessionEvidence {
    const realMicrophone = Boolean(this.micSource?.isRealDevice) && this.micBytesReceived > 0;
    const realLoopback = Boolean(this.loopbackSource?.isRealDevice) && this.loopbackBytesReceived > 0;
    const simulated = Boolean(this.micSource && !this.micSource.isRealDevice)
      || Boolean(this.loopbackSource && !this.loopbackSource.isRealDevice);

    let captureMode: CaptureSessionEvidence['captureMode'];
    if (this.statusValue === 'missing_external') captureMode = 'missing_external';
    else if (simulated) captureMode = 'simulated';
    else if (this.micSource && this.loopbackSource) captureMode = 'live_dual_channel';
    else captureMode = 'live_partial_channel';

    const missingExternal = this.statusValue === 'missing_external'
      ? [...this.missingExternalList]
      : [
          ...(this.micSource ? [] : ['microphone_capture_source']),
          ...(this.loopbackSource ? [] : ['system_loopback_capture_source']),
        ];

    const matrixReadyEligible = captureMode === 'live_dual_channel' && realMicrophone && realLoopback;

    return {
      status: this.statusValue,
      captureMode,
      simulated,
      missingExternal,
      realMicrophone,
      realLoopback,
      micBytesReceived: this.micBytesReceived,
      loopbackBytesReceived: this.loopbackBytesReceived,
      totalBytesReceived: this.totalBytesReceived,
      persistedDataBytes: this.persistedDataBytes,
      segmentsCount: this.segments.length,
      segmentDurationMs: this.segmentDurationMs,
      summaryPaused: this.summaryPausedValue,
      summaryLlmCalls: this.summaryLlmCallsValue,
      asrCalls: this.asrCallsValue,
      deferredSummaries: this.deferredQueue.length,
      completedSummaries: this.completedSummariesValue,
      matrixReadyEligible,
      matrixReadyContribution: matrixReadyEligible ? 'candidate_capture_evidence_only' : 'none_missing_or_simulated',
      boundaryNote: captureMode === 'simulated'
        ? '当前双路输入来自注入的模拟采集源（simulated=true），仅验证 30s 切片与低电状态机，不作为真实麦克风+系统回环 matrixReady 证据。'
        : captureMode === 'missing_external'
          ? '未配置真实音频采集源（missing_external），未录音也未触发摘要 LLM。'
          : captureMode === 'live_partial_channel'
            ? '仅接入单路真实采集源（非麦克风+系统回环双路齐全），不计完整双路 matrixReady。'
            : '真实双路采集会话；matrixReadyEligible 仅代表采集通道条件满足，仍需结合时长、转写、摘要与故障注入验收。',
      ...(this.captureErrors.length ? { errors: [...this.captureErrors] } : {}),
    } as CaptureSessionEvidence & { errors?: string[] };
  }
}
