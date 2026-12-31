import { randomBytes } from 'node:crypto';
import { PigException, parseTraceparent } from '@pig/contract';
import type { CloudEvent } from './cloud-event.js';

export interface OtlpKeyValue {
  key: string;
  value: { stringValue: string } | { intValue: number };
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
}

export interface OtlpTracePayload {
  resourceSpans: Array<{
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: Array<{
      scope: { name: string; version: string };
      spans: OtlpSpan[];
    }>;
  }>;
}

export interface OtlpTraceExporterOptions {
  endpoint: string;
  /** Default false: when disabled, no subscription is attached, no timer starts and zero network requests are sent. */
  enabled?: boolean;
  serviceName?: string;
  serviceInstanceId?: string;
  maxQueueSize?: number;
  batchSize?: number;
  flushIntervalMs?: number;
  timeoutMs?: number;
  /** When true allows plaintext http:// on non-loopback hosts. Default false (plaintext LAN/WAN telemetry forbidden). */
  allowInsecureHttp?: boolean;
  headers?: Record<string, string>;
  fetchFn?: typeof fetch;
}

export interface OtlpFlushReport {
  exportedSpans: number;
  failedSpans: number;
  batchesAttempted: number;
  batchesSucceeded: number;
  remainingInQueue: number;
}

function nonZeroHex(byteLen: number): string {
  for (;;) {
    const hex = randomBytes(byteLen).toString('hex');
    if (!/^0+$/.test(hex)) return hex;
  }
}

function isLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase();
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
}

/** Validate OTLP endpoint URL and append /v1/traces when given a bare origin. Never allows embedded userinfo. */
export function normalizeOtlpEndpoint(rawEndpoint: string, allowInsecureHttp = false): string {
  if (typeof rawEndpoint !== 'string' || !rawEndpoint.trim()) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'OTLP endpoint must be a non-empty URL string', { retryable: false });
  }
  let u: URL;
  try { u = new URL(rawEndpoint.trim()); } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', 'OTLP endpoint must be a valid http(s) URL', { retryable: false });
  }
  if (u.username || u.password) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'OTLP endpoint must not embed userinfo credentials (use headers instead)', { retryable: false });
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'OTLP endpoint protocol must be https: (or http: for loopback / explicit allowInsecureHttp)', { retryable: false });
  }
  if (u.protocol === 'http:' && !isLoopbackHost(u.hostname) && allowInsecureHttp !== true) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Plaintext http OTLP endpoint on non-loopback host requires explicit allowInsecureHttp=true', { retryable: false });
  }
  if (u.pathname === '' || u.pathname === '/') u.pathname = '/v1/traces';
  return u.toString();
}

/** Convert a CloudEvent (with W3C traceparent) into an OTLP span without exporting event.data payload bodies. */
export function cloudEventToOtlpSpan(event: CloudEvent | Record<string, unknown>): OtlpSpan {
  if (!event || typeof event !== 'object' || typeof (event as Record<string, unknown>).type !== 'string' || !(event as Record<string, unknown>).type) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'cloudEventToOtlpSpan requires an event with non-empty string type', { retryable: false });
  }
  const ev = event as Record<string, unknown>;
  const tp = parseTraceparent(ev.traceparent);
  const traceId = tp ? tp.traceId : nonZeroHex(16);
  const spanId = nonZeroHex(8);
  const timeMs = Date.parse(String(ev.time ?? ''));
  const startMs = Number.isFinite(timeMs) ? timeMs : Date.now();
  const data = ev.data && typeof ev.data === 'object' ? (ev.data as Record<string, unknown>) : undefined;
  const durRaw = data && typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) ? data.durationMs : 1;
  const durationNs = BigInt(Math.max(1, Math.min(300_000, Math.round(durRaw)))) * 1_000_000n;
  const startNs = BigInt(Math.round(startMs)) * 1_000_000n;

  const attributes: OtlpKeyValue[] = [
    { key: 'pig.event.id', value: { stringValue: String(ev.id ?? '') } },
    { key: 'pig.event.type', value: { stringValue: String(ev.type) } },
    { key: 'pig.event.source', value: { stringValue: String(ev.source ?? '') } },
  ];
  if (typeof ev.subject === 'string' && ev.subject) {
    attributes.push({ key: 'pig.event.subject', value: { stringValue: ev.subject } });
  }
  if (data && typeof data.dataFlow === 'string' && data.dataFlow) {
    attributes.push({ key: 'pig.event.dataFlow', value: { stringValue: data.dataFlow } });
  }

  return {
    traceId,
    spanId,
    ...(tp ? { parentSpanId: tp.parentId } : {}),
    name: String(ev.type),
    kind: 1,
    startTimeUnixNano: startNs.toString(),
    endTimeUnixNano: (startNs + durationNs).toString(),
    attributes,
  };
}

export function buildOtlpTracePayload(spans: OtlpSpan[], serviceName: string, serviceInstanceId?: string): OtlpTracePayload {
  const attrs: OtlpKeyValue[] = [{ key: 'service.name', value: { stringValue: serviceName } }];
  if (serviceInstanceId) attrs.push({ key: 'service.instance.id', value: { stringValue: serviceInstanceId } });
  return {
    resourceSpans: [{
      resource: { attributes: attrs },
      scopeSpans: [{
        scope: { name: 'pig.events', version: '1' },
        spans,
      }],
    }],
  };
}

export class OtlpTraceExporter {
  readonly enabled: boolean;
  readonly endpoint: string;

  private readonly serviceName: string;
  private readonly serviceInstanceId?: string;
  private readonly maxQueueSize: number;
  private readonly batchSize: number;
  private readonly flushIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly headers: Record<string, string>;
  private readonly fetchFn: typeof fetch;

  private queue: OtlpSpan[] = [];
  private timer: NodeJS.Timeout | null = null;
  private closed = false;
  private inFlightFlush: Promise<OtlpFlushReport> | null = null;

  private enqueuedTotal = 0;
  private exportedTotal = 0;
  private failedTotal = 0;
  private droppedQueueFull = 0;
  private exportErrors = 0;
  private lastError: string | null = null;

  constructor(opts: OtlpTraceExporterOptions) {
    if (!opts || typeof opts !== 'object') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'OtlpTraceExporter options required', { retryable: false });
    }
    this.enabled = opts.enabled === true; // default OFF
    this.endpoint = normalizeOtlpEndpoint(opts.endpoint, opts.allowInsecureHttp === true);
    this.serviceName = typeof opts.serviceName === 'string' && opts.serviceName.trim() ? opts.serviceName.trim() : 'pig';
    this.serviceInstanceId = opts.serviceInstanceId;

    const intIn = (v: unknown, def: number, min: number, max: number, label: string): number => {
      if (v === undefined) return def;
      if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
        throw new PigException('PIG_INVALID_ARGUMENT', `${label} must be an integer in [${min}, ${max}]`, { retryable: false });
      }
      return v;
    };
    this.maxQueueSize = intIn(opts.maxQueueSize, 512, 16, 10_000, 'maxQueueSize');
    this.batchSize = intIn(opts.batchSize, 32, 1, 512, 'batchSize');
    this.flushIntervalMs = intIn(opts.flushIntervalMs, 5_000, 50, 60_000, 'flushIntervalMs');
    this.timeoutMs = intIn(opts.timeoutMs, 5_000, 100, 30_000, 'timeoutMs');

    this.headers = {};
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      if (typeof v !== 'string') throw new PigException('PIG_INVALID_ARGUMENT', 'OTLP headers values must be strings', { retryable: false });
      this.headers[k] = v;
    }
    this.fetchFn = opts.fetchFn ?? globalThis.fetch.bind(globalThis);
  }

  private redactHeaderValues(text: string): string {
    let out = String(text);
    for (const v of Object.values(this.headers)) {
      if (v && v.length >= 4) out = out.split(v).join('[redacted]');
    }
    return out.slice(0, 300);
  }

  recordEvent(event: CloudEvent | Record<string, unknown>): boolean {
    if (!this.enabled || this.closed) return false;
    if (this.queue.length >= this.maxQueueSize) {
      this.droppedQueueFull++;
      return false;
    }
    const span = cloudEventToOtlpSpan(event);
    this.queue.push(span);
    this.enqueuedTotal++;
    return true;
  }

  recordSpan(span: OtlpSpan): boolean {
    if (!this.enabled || this.closed || !span || !Array.isArray(span.attributes)) return false;
    if (this.queue.length >= this.maxQueueSize) {
      this.droppedQueueFull++;
      return false;
    }
    this.queue.push(span);
    this.enqueuedTotal++;
    return true;
  }

  /** Attach to an EventBus with non-async lightweight enqueue callback; never blocks publisher on network I/O. */
  attachEventBus(bus: { subscribe: (pattern: string, handler: (ev: CloudEvent) => void, opts?: Record<string, unknown>) => () => void }, pattern = '*'): () => void {
    if (!this.enabled || this.closed) return () => undefined;
    const unsub = bus.subscribe(pattern, (ev) => {
      try { this.recordEvent(ev); } catch { /* never throw into publisher */ }
    });
    let detached = false;
    return () => {
      if (detached) return;
      detached = true;
      try { unsub(); } catch { /* ignore */ }
    };
  }

  /** Start periodic flush timer (unref'd). No-op returning false when disabled/closed/already started. */
  start(): boolean {
    if (!this.enabled || this.closed || this.timer) return false;
    this.timer = setInterval(() => {
      void this.flush().catch(() => undefined);
    }, this.flushIntervalMs);
    this.timer.unref?.();
    return true;
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.stop();
    try { await this.flush(); } finally { this.closed = true; }
  }

  flush(): Promise<OtlpFlushReport> {
    if (!this.enabled || this.queue.length === 0) {
      return Promise.resolve({ exportedSpans: 0, failedSpans: 0, batchesAttempted: 0, batchesSucceeded: 0, remainingInQueue: this.queue.length });
    }
    if (!this.inFlightFlush) {
      this.inFlightFlush = this.doFlush().finally(() => { this.inFlightFlush = null; });
    }
    return this.inFlightFlush;
  }

  private async doFlush(): Promise<OtlpFlushReport> {
    const effectiveBatch = Math.min(this.batchSize, this.maxQueueSize);
    let exportedSpans = 0;
    let failedSpans = 0;
    let batchesAttempted = 0;
    let batchesSucceeded = 0;
    const maxBatchesPerFlush = 64;

    while (this.queue.length > 0 && batchesAttempted < maxBatchesPerFlush) {
      const batch = this.queue.splice(0, effectiveBatch);
      batchesAttempted++;
      try {
        const res = await this.fetchFn(this.endpoint, {
          method: 'POST',
          headers: { ...this.headers, 'content-type': 'application/json' },
          body: JSON.stringify(buildOtlpTracePayload(batch, this.serviceName, this.serviceInstanceId)),
          signal: AbortSignal.timeout(this.timeoutMs),
        });
        if (res.status >= 200 && res.status < 300) {
          exportedSpans += batch.length;
          this.exportedTotal += batch.length;
          batchesSucceeded++;
        } else {
          failedSpans += batch.length;
          this.failedTotal += batch.length;
          this.exportErrors++;
          this.lastError = `OTLP collector HTTP ${res.status}`;
        }
      } catch (err) {
        failedSpans += batch.length;
        this.failedTotal += batch.length;
        this.exportErrors++;
        this.lastError = this.redactHeaderValues((err as Error)?.message || String(err));
      }
    }

    return {
      exportedSpans,
      failedSpans,
      batchesAttempted,
      batchesSucceeded,
      remainingInQueue: this.queue.length,
    };
  }

  stats(): {
    enabled: boolean;
    started: boolean;
    closed: boolean;
    queueDepth: number;
    enqueuedSpans: number;
    exportedSpans: number;
    failedSpans: number;
    droppedQueueFull: number;
    exportErrors: number;
    lastError: string | null;
    endpoint: string;
  } {
    return {
      enabled: this.enabled,
      started: this.timer !== null,
      closed: this.closed,
      queueDepth: this.queue.length,
      enqueuedSpans: this.enqueuedTotal,
      exportedSpans: this.exportedTotal,
      failedSpans: this.failedTotal,
      droppedQueueFull: this.droppedQueueFull,
      exportErrors: this.exportErrors,
      lastError: this.lastError,
      endpoint: this.endpoint,
    };
  }
}
