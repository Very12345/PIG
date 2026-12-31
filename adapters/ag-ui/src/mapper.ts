import crypto from 'node:crypto';
import type { StreamChunk } from '@pig/contract';
import type { AgUiEvent, AgUiMapperContext, DisplayHint } from './events.js';

export type StreamChunkLike =
  | StreamChunk
  | { streamId?: string; chunkSeq?: number; type: string; payload: any; taskId?: string; status?: string };

export const CANCELLED_CODE = 'PIG_CANCELLED';

export const AG_UI_PAUSE_STATUSES = new Set(['paused_checkpoint', 'paused_input_required', 'paused_auth_required', 'paused', 'uncertain']);

export function isAgUiPauseStatus(status: unknown): status is string {
  return typeof status === 'string' && AG_UI_PAUSE_STATUSES.has(status);
}

function normalizeAgUiInterruptStatus(status: string): string {
  return status === 'paused' ? 'paused_checkpoint' : status;
}

export const INTERRUPT_DOWNGRADE_WARNING =
  'interrupt mapped to CUSTOM pig.interrupt (AG-UI native interrupt outcome not assumed; lossy)';

function asRecord(payload: unknown): Record<string, any> {
  return payload && typeof payload === 'object' && !Array.isArray(payload)
    ? (payload as Record<string, any>)
    : {};
}

function extractDelta(payload: unknown): string {
  if (typeof payload === 'string') return payload;
  const p = asRecord(payload);
  if (typeof p.delta === 'string') return p.delta;
  if (typeof p.text === 'string') return p.text;
  if (typeof p.content === 'string') return p.content;
  return '';
}

function extractToolDelta(payload: Record<string, any>): string {
  if (typeof payload.argsDelta === 'string') return payload.argsDelta;
  if (typeof payload.delta === 'string') return payload.delta;
  if (payload.arguments !== undefined) {
    return typeof payload.arguments === 'string' ? payload.arguments : JSON.stringify(payload.arguments);
  }
  if (payload.args !== undefined) {
    return typeof payload.args === 'string' ? payload.args : JSON.stringify(payload.args);
  }
  return '';
}

function extractErrorInfo(payload: unknown): { message: string; code: string } {
  if (typeof payload === 'string') return { message: payload, code: 'PIG_INTERNAL' };
  const p = asRecord(payload);
  const message =
    typeof p.message === 'string'
      ? p.message
      : typeof p.error === 'string'
        ? p.error
        : p.error && typeof p.error.message === 'string'
          ? p.error.message
          : 'Stream error';
  const code =
    typeof p.code === 'string'
      ? p.code
      : p.error && typeof p.error.code === 'string'
        ? p.error.code
        : 'PIG_INTERNAL';
  return { message, code };
}

function mapProgress(chunk: StreamChunkLike): AgUiEvent {
  const p = asRecord(chunk.payload);
  const phase = typeof p.phase === 'string' ? p.phase.toLowerCase() : '';
  const stepName = String(p.stepName ?? p.stepId ?? p.name ?? 'step');
  if (['start', 'started', 'begin', 'running'].includes(phase)) {
    return { type: 'STEP_STARTED', stepName, phase: p.phase, progress: p.progress, value: p };
  }
  if (['end', 'ended', 'finish', 'finished', 'done', 'complete', 'completed', 'succeeded'].includes(phase)) {
    return { type: 'STEP_FINISHED', stepName, phase: p.phase, progress: p.progress, value: p };
  }
  return { type: 'CUSTOM', name: 'pig.progress', value: chunk.payload };
}

function extractStatus(chunk: StreamChunkLike): string | undefined {
  const p = asRecord(chunk.payload);
  const raw = (chunk as { status?: unknown }).status ?? p.status;
  return typeof raw === 'string' && raw ? raw : undefined;
}

function mapInterrupt(chunk: StreamChunkLike, explicitStatus?: string): AgUiEvent {
  const status = explicitStatus ?? extractStatus(chunk);
  const p = asRecord(chunk.payload);
  const isUncertain =
    chunk.type === 'uncertain' ||
    status === 'uncertain' ||
    p.reason === 'uncertain_side_effect' ||
    p.stepStatus === 'uncertain';
  const event: AgUiEvent = {
    type: 'CUSTOM',
    name: 'pig.interrupt',
    value: chunk.payload ?? null,
    downgradeWarnings: [INTERRUPT_DOWNGRADE_WARNING],
  };
  if (status) event.status = status;
  if (p.interruptId !== undefined) event.interruptId = p.interruptId;
  if (isUncertain) event.category = 'uncertain';
  return event;
}

function mapRunEnd(
  chunk: StreamChunkLike,
  ctx: AgUiMapperContext,
  opts?: { fallbackStatus?: string; nativeInterrupt?: boolean },
): AgUiEvent {
  const p = asRecord(chunk.payload);
  const status = extractStatus(chunk) ?? opts?.fallbackStatus ?? 'succeeded';
  if (status === 'cancelled') {
    return {
      type: 'RUN_ERROR',
      code: CANCELLED_CODE,
      message: typeof p.message === 'string' ? p.message : 'Run cancelled',
      status: 'cancelled',
      threadId: ctx.threadId,
      runId: ctx.runId,
    };
  }
  if (status === 'failed') {
    const errObj = p.error && typeof p.error === 'object' ? (p.error as Record<string, unknown>) : undefined;
    const code = String(p.code ?? errObj?.code ?? 'PIG_INTERNAL');
    const message = String(p.message ?? errObj?.message ?? 'Run failed');
    return { type: 'RUN_ERROR', code, message, status: 'failed', threadId: ctx.threadId, runId: ctx.runId };
  }
  if (status === 'rejected') {
    return {
      type: 'RUN_ERROR',
      code: 'PIG_FORBIDDEN',
      message: typeof p.reason === 'string' ? p.reason : 'Run rejected',
      status: 'rejected',
      threadId: ctx.threadId,
      runId: ctx.runId,
    };
  }
  if (isAgUiPauseStatus(status)) {
    const st = normalizeAgUiInterruptStatus(status);
    const native = opts?.nativeInterrupt ?? ctx.nativeInterrupt;
    if (native) {
      const withId = { ...p, id: p.id ?? p.interruptId ?? `end_${ctx.runId}_${chunk.chunkSeq ?? st}` };
      return pigInterruptToAgUiRunFinished(ctx.threadId, ctx.runId, withId, st);
    }
    return mapTaskStatus(chunk, ctx, st);
  }
  if (status !== 'succeeded' && status !== 'completed') {
    return mapTaskStatus(chunk, ctx, status);
  }
  return { type: 'RUN_FINISHED', threadId: ctx.threadId, runId: ctx.runId };
}

function mapTaskStatus(chunk: StreamChunkLike, ctx: AgUiMapperContext, forcedStatus?: string): AgUiEvent {
  const status = forcedStatus ?? extractStatus(chunk) ?? 'unknown';
  return {
    type: 'CUSTOM',
    name: 'pig.task.status',
    status,
    value: chunk.payload ?? null,
    threadId: ctx.threadId,
    runId: ctx.runId,
    ...(chunk.taskId ? { taskId: chunk.taskId } : {}),
  };
}

/**
 * Stateless single-chunk mapper.
 * - text_delta -> single TEXT_MESSAGE_CONTENT event (stateful START/END handled by AgUiStreamMapper)
 * - interrupt  -> CUSTOM { name: 'pig.interrupt', downgradeWarnings } (documented lossy form)
 */
export function streamChunkToAgUi(
  chunk: StreamChunkLike,
  ctx: AgUiMapperContext,
): AgUiEvent | AgUiEvent[] {
  const p = asRecord(chunk.payload);
  const defaultMessageId = `msg_${ctx.runId}_${chunk.chunkSeq ?? 0}`;
  const messageId = typeof p.messageId === 'string' && p.messageId ? p.messageId : defaultMessageId;

  switch (chunk.type) {
    case 'text_delta':
    case 'text_message_content':
      return { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: extractDelta(chunk.payload) };

    case 'tool_call_delta': {
      const toolCallId = String(p.toolCallId ?? p.id ?? `tool_${ctx.runId}_${chunk.chunkSeq ?? 0}`);
      const toolCallName = String(p.toolCallName ?? p.toolName ?? p.name ?? toolCallId);
      const phase = typeof p.phase === 'string' ? p.phase.toLowerCase() : '';
      const delta = extractToolDelta(p);

      if (phase === 'end' || p.done === true) {
        const events: AgUiEvent[] = [];
        if (delta) events.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
        events.push({ type: 'TOOL_CALL_END', toolCallId });
        return events.length === 1 ? events[0]! : events;
      }
      if (phase === 'start' || (p.toolCallName || p.toolName || p.name) !== undefined) {
        const events: AgUiEvent[] = [
          { type: 'TOOL_CALL_START', toolCallId, toolCallName, parentMessageId: p.messageId },
        ];
        if (delta) events.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
        return events.length === 1 ? events[0]! : events;
      }
      return { type: 'TOOL_CALL_ARGS', toolCallId, delta };
    }

    case 'progress': {
      const st = extractStatus(chunk);
      if (st && ['paused_input_required', 'paused_auth_required', 'uncertain', 'cancelled', 'paused_checkpoint'].includes(st)) {
        if (st === 'cancelled') return mapRunEnd({ ...chunk, type: 'end' }, ctx);
        return mapTaskStatus(chunk, ctx, st);
      }
      return mapProgress(chunk);
    }

    case 'checkpoint_notice': {
      const st = extractStatus(chunk);
      if (isAgUiPauseStatus(st)) {
        const norm = normalizeAgUiInterruptStatus(st);
        return [
          { type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload },
          mapTaskStatus(chunk, ctx, norm),
        ];
      }
      return { type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload };
    }

    case 'state_snapshot':
      return { type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload };

    case 'state_delta':
      return { type: 'STATE_DELTA', delta: p.delta ?? p.patch ?? chunk.payload };

    case 'interrupt':
      return mapInterrupt(chunk);

    case 'paused_input_required':
    case 'paused_auth_required':
      return mapInterrupt(chunk, chunk.type);

    case 'uncertain':
      return mapInterrupt(chunk, 'uncertain');

    case 'task_status':
    case 'status':
      return mapTaskStatus(chunk, ctx);

    case 'cancelled':
    case 'run_cancelled':
    case 'cancel':
      return {
        type: 'RUN_ERROR',
        code: CANCELLED_CODE,
        message: typeof p.message === 'string' ? p.message : 'Run cancelled',
        status: 'cancelled',
        threadId: ctx.threadId,
        runId: ctx.runId,
      };

    case 'end':
    case 'run_finished':
      return mapRunEnd(chunk, ctx);

    case 'error':
    case 'run_error': {
      const { message, code } = extractErrorInfo(chunk.payload);
      return { type: 'RUN_ERROR', message, code, threadId: ctx.threadId, runId: ctx.runId };
    }

    case 'artifact_ref':
      return { type: 'CUSTOM', name: 'pig.artifact', value: chunk.payload };

    case 'usage':
      return { type: 'CUSTOM', name: 'pig.usage', value: chunk.payload };

    default:
      return { type: 'CUSTOM', name: `pig.${chunk.type}`, value: chunk.payload ?? null };
  }
}

export class AgUiStreamMapper {
  readonly threadId: string;
  readonly runId: string;

  private started = false;
  private finished = false;
  private messageCounter = 0;
  private activeMessageId: string | null = null;
  private readonly openMessages = new Set<string>();
  private readonly openToolCalls = new Set<string>();
  private readonly context: AgUiMapperContext;
  private readonly nativeInterrupt: boolean;
  private lastStatus?: string;
  private lastPauseStatusEmitted?: string;

  constructor(opts: AgUiMapperContext) {
    if (!opts || typeof opts.threadId !== 'string' || !opts.threadId) {
      throw new Error('AgUiStreamMapper requires threadId');
    }
    if (typeof opts.runId !== 'string' || !opts.runId) {
      throw new Error('AgUiStreamMapper requires runId');
    }
    this.threadId = opts.threadId;
    this.runId = opts.runId;
    this.nativeInterrupt = opts.nativeInterrupt === true;
    this.context = { threadId: opts.threadId, runId: opts.runId, nativeInterrupt: this.nativeInterrupt };
  }

  /** 最近一次映射出的任务业务状态（如 paused_input_required / cancelled / succeeded）。 */
  get currentStatus(): string | undefined {
    return this.lastStatus;
  }

  get isFinished(): boolean {
    return this.finished;
  }

  /** Emit RUN_STARTED (once). Optional convenience for consumers that do not feed an explicit start chunk. */
  start(): AgUiEvent[] {
    if (this.started) return [];
    this.started = true;
    return [{ type: 'RUN_STARTED', threadId: this.threadId, runId: this.runId }];
  }

  private allocateMessageId(): string {
    this.messageCounter += 1;
    return `msg_${this.runId}_${this.messageCounter}`;
  }

  private closeMessage(messageId: string): AgUiEvent[] {
    if (!this.openMessages.has(messageId)) return [];
    this.openMessages.delete(messageId);
    if (this.activeMessageId === messageId) {
      this.activeMessageId = this.openMessages.values().next().value ?? null;
    }
    return [{ type: 'TEXT_MESSAGE_END', messageId }];
  }

  private closeAllMessages(): AgUiEvent[] {
    const out: AgUiEvent[] = [];
    for (const messageId of Array.from(this.openMessages)) {
      out.push({ type: 'TEXT_MESSAGE_END', messageId });
    }
    this.openMessages.clear();
    this.activeMessageId = null;
    return out;
  }

  private closeAllToolCalls(): AgUiEvent[] {
    const out: AgUiEvent[] = [];
    for (const toolCallId of Array.from(this.openToolCalls)) {
      out.push({ type: 'TOOL_CALL_END', toolCallId });
    }
    this.openToolCalls.clear();
    return out;
  }

  mapChunk(chunk: StreamChunkLike): AgUiEvent[] {
    if (!chunk || typeof chunk.type !== 'string') return [];
    if (this.finished) return [];
    const p = asRecord(chunk.payload);

    switch (chunk.type) {
      case 'text_delta':
      case 'text_message_content': {
        this.lastPauseStatusEmitted = undefined;
        const requestedId = typeof p.messageId === 'string' && p.messageId ? p.messageId : undefined;
        const messageId = requestedId ?? this.activeMessageId ?? this.allocateMessageId();
        const out: AgUiEvent[] = [];
        if (!this.openMessages.has(messageId)) {
          out.push({
            type: 'TEXT_MESSAGE_START',
            messageId,
            role: 'assistant',
            threadId: this.threadId,
            runId: this.runId,
          });
          this.openMessages.add(messageId);
        }
        this.activeMessageId = messageId;
        out.push({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: extractDelta(chunk.payload) });
        if (p.done === true || p.end === true) {
          out.push(...this.closeMessage(messageId));
        }
        return out;
      }

      case 'text_message_start': {
        const messageId = typeof p.messageId === 'string' && p.messageId ? p.messageId : this.allocateMessageId();
        if (this.openMessages.has(messageId)) return [];
        this.openMessages.add(messageId);
        this.activeMessageId = messageId;
        return [
          { type: 'TEXT_MESSAGE_START', messageId, role: p.role ?? 'assistant', threadId: this.threadId, runId: this.runId },
        ];
      }

      case 'text_message_end': {
        const messageId = typeof p.messageId === 'string' ? p.messageId : this.activeMessageId;
        return messageId ? this.closeMessage(messageId) : [];
      }

      case 'tool_call_delta':
      case 'tool_call_start':
      case 'tool_call_end': {
        const toolCallId = String(p.toolCallId ?? p.id ?? `tool_${this.runId}_${this.openToolCalls.size + 1}`);
        const toolCallName = String(p.toolCallName ?? p.toolName ?? p.name ?? toolCallId);
        const phase = typeof p.phase === 'string' ? p.phase.toLowerCase() : '';
        const delta = extractToolDelta(p);
        const out: AgUiEvent[] = [];

        const isEnd = chunk.type === 'tool_call_end' || phase === 'end' || p.done === true;
        const forceStart = chunk.type === 'tool_call_start';

        if (forceStart && !this.openToolCalls.has(toolCallId)) {
          out.push({
            type: 'TOOL_CALL_START',
            toolCallId,
            toolCallName,
            ...(this.activeMessageId ? { parentMessageId: this.activeMessageId } : {}),
          });
          this.openToolCalls.add(toolCallId);
          if (delta) out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
          return out;
        }

        if (isEnd) {
          if (!this.openToolCalls.has(toolCallId) && (p.toolCallName || p.toolName || p.name || delta)) {
            out.push({
              type: 'TOOL_CALL_START',
              toolCallId,
              toolCallName,
              ...(this.activeMessageId ? { parentMessageId: this.activeMessageId } : {}),
            });
          }
          if (delta) out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
          if (this.openToolCalls.has(toolCallId) || out.length > 0) {
            this.openToolCalls.delete(toolCallId);
            out.push({ type: 'TOOL_CALL_END', toolCallId });
          }
          return out;
        }

        const shouldStart =
          phase === 'start' ||
          (!this.openToolCalls.has(toolCallId) && Boolean(p.toolCallName || p.toolName || p.name || !delta));

        if (shouldStart && !this.openToolCalls.has(toolCallId)) {
          out.push({
            type: 'TOOL_CALL_START',
            toolCallId,
            toolCallName,
            ...(this.activeMessageId ? { parentMessageId: this.activeMessageId } : {}),
          });
          this.openToolCalls.add(toolCallId);
        }
        if (delta || out.length === 0) {
          out.push({ type: 'TOOL_CALL_ARGS', toolCallId, delta });
        }
        return out;
      }

      case 'progress': {
        const st = extractStatus(chunk);
        if (this.nativeInterrupt && st && ['paused_input_required', 'paused_auth_required', 'uncertain', 'paused_checkpoint'].includes(st)) {
          this.lastStatus = st;
          this.finished = true;
          return [...this.closeAllToolCalls(), ...this.closeAllMessages(), pigInterruptToAgUiRunFinished(this.threadId, this.runId, chunk.payload, st)];
        }
        if (st && ['paused_input_required', 'paused_auth_required', 'uncertain', 'paused_checkpoint'].includes(st)) {
          this.lastStatus = st;
          this.lastPauseStatusEmitted = st;
          return [...this.closeAllMessages(), mapTaskStatus(chunk, this.context, st)];
        }
        if (st === 'cancelled') {
          if (this.finished) return [];
          this.finished = true;
          return [
            ...this.closeAllToolCalls(),
            ...this.closeAllMessages(),
            mapRunEnd({ ...chunk, type: 'end' }, this.context),
          ];
        }
        this.lastPauseStatusEmitted = undefined;
        return [mapProgress(chunk)];
      }

      case 'checkpoint_notice': {
        const st = extractStatus(chunk);
        if (isAgUiPauseStatus(st)) {
          const norm = normalizeAgUiInterruptStatus(st);
          this.lastStatus = norm;
          if (this.nativeInterrupt) {
            this.finished = true;
            const snapEv = p.snapshot !== undefined ? [{ type: 'STATE_SNAPSHOT', snapshot: p.snapshot }] : [];
            const withId = { ...p, id: p.id ?? p.interruptId ?? `chk_${this.runId}_${chunk.chunkSeq ?? norm}` };
            return [
              ...this.closeAllToolCalls(),
              ...this.closeAllMessages(),
              ...snapEv,
              pigInterruptToAgUiRunFinished(this.threadId, this.runId, withId, norm),
            ];
          }
          this.lastPauseStatusEmitted = norm;
          return [
            ...this.closeAllMessages(),
            { type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload },
            mapTaskStatus(chunk, this.context, norm),
          ];
        }
        return [{ type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload }];
      }

      case 'state_snapshot':
        return [{ type: 'STATE_SNAPSHOT', snapshot: p.snapshot !== undefined ? p.snapshot : chunk.payload }];

      case 'state_delta':
        return [{ type: 'STATE_DELTA', delta: p.delta ?? p.patch ?? chunk.payload }];

      case 'interrupt': {
        this.lastStatus = extractStatus(chunk) ?? 'paused_input_required';
        if (this.nativeInterrupt) {
          this.finished = true;
          return [...this.closeAllToolCalls(), ...this.closeAllMessages(), pigInterruptToAgUiRunFinished(this.threadId, this.runId, chunk.payload, this.lastStatus)];
        }
        return [...this.closeAllMessages(), mapInterrupt(chunk)];
      }

      case 'paused_input_required':
      case 'paused_auth_required':
      case 'uncertain': {
        this.lastStatus = chunk.type === 'uncertain' ? 'uncertain' : chunk.type;
        if (this.nativeInterrupt) {
          this.finished = true;
          return [...this.closeAllToolCalls(), ...this.closeAllMessages(), pigInterruptToAgUiRunFinished(this.threadId, this.runId, chunk.payload, this.lastStatus)];
        }
        return [...this.closeAllMessages(), mapInterrupt(chunk, this.lastStatus)];
      }

      case 'task_status':
      case 'status': {
        const st = extractStatus(chunk);
        this.lastStatus = st ?? this.lastStatus;
        if (!isAgUiPauseStatus(st)) this.lastPauseStatusEmitted = undefined;
        else this.lastPauseStatusEmitted = st;
        return st ? [...this.closeAllMessages(), mapTaskStatus(chunk, this.context, st)] : [mapTaskStatus(chunk, this.context)];
      }

      case 'cancelled':
      case 'run_cancelled':
      case 'cancel': {
        if (this.finished) return [];
        this.finished = true;
        this.lastStatus = 'cancelled';
        return [
          ...this.closeAllToolCalls(),
          ...this.closeAllMessages(),
          streamChunkToAgUi({ ...chunk, type: 'cancelled' }, this.context) as AgUiEvent,
        ];
      }

      case 'end':
      case 'run_finished': {
        if (this.finished) return [];
        const effStatus = extractStatus(chunk) ?? this.lastStatus ?? 'succeeded';
        this.finished = true;
        this.lastStatus = effStatus;
        if (isAgUiPauseStatus(effStatus) && !this.nativeInterrupt && this.lastPauseStatusEmitted === effStatus) {
          return [...this.closeAllToolCalls(), ...this.closeAllMessages()];
        }
        const ev = mapRunEnd(chunk, this.context, { fallbackStatus: effStatus, nativeInterrupt: this.nativeInterrupt });
        return [
          ...this.closeAllToolCalls(),
          ...this.closeAllMessages(),
          ev,
        ];
      }

      case 'error':
      case 'run_error': {
        if (this.finished) return [];
        this.finished = true;
        const { message, code } = extractErrorInfo(chunk.payload);
        return [
          ...this.closeAllToolCalls(),
          ...this.closeAllMessages(),
          { type: 'RUN_ERROR', message, code, threadId: this.threadId, runId: this.runId },
        ];
      }

      case 'artifact_ref':
        return [{ type: 'CUSTOM', name: 'pig.artifact', value: chunk.payload }];

      case 'usage':
        return [{ type: 'CUSTOM', name: 'pig.usage', value: chunk.payload }];

      default:
        return [{ type: 'CUSTOM', name: `pig.${chunk.type}`, value: chunk.payload ?? null }];
    }
  }

  /** Close any dangling text messages (and unclosed tool calls) at end of input. */
  finish(): AgUiEvent[] {
    return [...this.closeAllToolCalls(), ...this.closeAllMessages()];
  }
}

/** Official AG-UI 1.0 Interrupt record conversion from a PIG interrupt chunk. */
export function pigInterruptToAgUiInterrupt(payload: unknown, status?: string): Record<string, unknown> {
  const p = asRecord(payload);
  const rawId = p.interruptId ?? p.id;
  const id = typeof rawId === 'string' && rawId ? rawId : `int_${crypto.randomUUID()}`;
  const reason = typeof p.reason === 'string' && p.reason
    ? p.reason
    : status === 'paused_auth_required'
      ? 'auth_required'
      : status === 'paused_input_required'
        ? 'input_required'
        : status === 'paused_checkpoint' || status === 'paused'
          ? (typeof p.deferredReason === 'string' && p.deferredReason ? p.deferredReason : 'checkpoint_pause')
          : status === 'uncertain'
            ? 'uncertain_side_effect'
            : 'human_approval';
  const message = typeof p.message === 'string' ? p.message : undefined;
  const toolCallId = typeof p.toolCallId === 'string' ? p.toolCallId : undefined;
  return {
    id,
    reason,
    ...(message ? { message } : {}),
    ...(toolCallId ? { toolCallId } : {}),
    metadata: {
      ...(status ? { pigStatus: status } : {}),
      ...(typeof p.deferredReason === 'string' ? { deferredReason: p.deferredReason } : {}),
      ...(p.category !== undefined ? { category: p.category } : {}),
      pigPayload: payload ?? null,
    },
  };
}

/** Official AG-UI 1.0 RUN_FINISHED event with outcome.type='interrupt'. */
export function pigInterruptToAgUiRunFinished(
  threadId: string,
  runId: string,
  payload: unknown,
  status?: string,
): AgUiEvent {
  return {
    type: 'RUN_FINISHED',
    threadId,
    runId,
    outcome: {
      type: 'interrupt',
      interrupts: [pigInterruptToAgUiInterrupt(payload, status)],
    },
  };
}

/** Convert official AG-UI 1.0 ResumeEntry[] back to PIG resumeTask parameters. */
export function agUiResumeEntriesToPig(resume: unknown): Array<{
  interruptId: string;
  status: 'resolved' | 'cancelled';
  input?: Record<string, unknown>;
  userDecision?: string;
  metadata?: Record<string, unknown>;
}> {
  if (!Array.isArray(resume)) return [];
  const out: Array<{ interruptId: string; status: 'resolved' | 'cancelled'; input?: Record<string, unknown>; userDecision?: string; metadata?: Record<string, unknown> }> = [];
  for (const item of resume) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.interruptId !== 'string' || !r.interruptId) continue;
    const status = r.status === 'cancelled' ? 'cancelled' : 'resolved';
    const entry: { interruptId: string; status: 'resolved' | 'cancelled'; input?: Record<string, unknown>; userDecision?: string; metadata?: Record<string, unknown> } = {
      interruptId: r.interruptId,
      status,
    };
    if (r.payload && typeof r.payload === 'object' && !Array.isArray(r.payload)) {
      entry.input = r.payload as Record<string, unknown>;
    } else if (r.payload !== undefined) {
      entry.input = { value: r.payload };
    }
    if (status === 'cancelled') entry.userDecision = 'reject';
    else if (entry.input && typeof entry.input.userDecision === 'string') entry.userDecision = entry.input.userDecision;
    if (r.metadata && typeof r.metadata === 'object') entry.metadata = r.metadata as Record<string, unknown>;
    out.push(entry);
  }
  return out;
}

/** Simple AG-UI -> DisplayCore display hint mapping for downstream UI consumption. */
export function agUiEventToDisplayHint(event: AgUiEvent): DisplayHint {
  switch (event.type) {
    case 'RUN_STARTED':
      return { kind: 'status', status: 'running', label: 'Run started', threadId: event.threadId, runId: event.runId };
    case 'RUN_FINISHED': {
      if (event.outcome?.type === 'interrupt' && Array.isArray(event.outcome.interrupts) && event.outcome.interrupts.length > 0) {
        const first = event.outcome.interrupts[0] as Record<string, any>;
        return {
          kind: 'interrupt',
          status: (first.metadata as Record<string, unknown> | undefined)?.pigStatus as string | undefined ?? 'paused_input_required',
          interruptId: first.id,
          message: first.message,
          outcome: event.outcome,
        };
      }
      return { kind: 'status', status: 'completed', label: 'Run finished', threadId: event.threadId, runId: event.runId };
    }
    case 'RUN_ERROR': {
      const isCancel = event.code === CANCELLED_CODE || event.status === 'cancelled';
      return {
        kind: isCancel ? 'status' : 'error',
        severity: isCancel ? 'warning' : 'error',
        status: isCancel ? 'cancelled' : (event.status as string | undefined),
        message: String(event.message ?? 'Run error'),
        code: event.code,
        threadId: event.threadId,
        runId: event.runId,
      };
    }
    case 'TEXT_MESSAGE_START':
      return { kind: 'text_message', phase: 'start', messageId: event.messageId, data: { role: event.role } };
    case 'TEXT_MESSAGE_CONTENT':
      return {
        kind: 'text_message',
        phase: 'delta',
        messageId: event.messageId,
        text: String(event.delta ?? ''),
        data: { delta: event.delta },
      };
    case 'TEXT_MESSAGE_END':
      return { kind: 'text_message', phase: 'end', messageId: event.messageId };
    case 'TOOL_CALL_START':
      return { kind: 'tool_call', phase: 'start', label: event.toolCallName, toolCallId: event.toolCallId, toolName: event.toolCallName };
    case 'TOOL_CALL_ARGS':
      return { kind: 'tool_call', phase: 'args', toolCallId: event.toolCallId, data: { delta: event.delta } };
    case 'TOOL_CALL_END':
      return { kind: 'tool_call', phase: 'end', toolCallId: event.toolCallId };
    case 'STEP_STARTED':
      return { kind: 'step', status: 'running', label: event.stepName, stepName: event.stepName };
    case 'STEP_FINISHED':
      return { kind: 'step', status: 'completed', label: event.stepName, stepName: event.stepName };
    case 'STATE_SNAPSHOT':
      return { kind: 'state_snapshot', data: { snapshot: event.snapshot } };
    case 'CUSTOM': {
      if (event.name === 'pig.task.status') {
        return {
          kind: 'status',
          status: String(event.status ?? (asRecord(event.value).status) ?? 'unknown'),
          value: event.value,
          threadId: event.threadId,
          runId: event.runId,
          taskId: event.taskId,
        };
      }
      const v = asRecord(event.value);
      const hint: DisplayHint = {
        kind: event.name === 'pig.interrupt' ? 'interrupt' : 'custom',
        name: event.name,
        value: event.value,
        threadId: event.threadId,
        runId: event.runId,
      };
      const st = event.status ?? v.status;
      if (typeof st === 'string') hint.status = st;
      if (event.interruptId ?? v.interruptId) hint.interruptId = event.interruptId ?? v.interruptId;
      if (event.category) hint.category = event.category;
      if (Array.isArray(event.downgradeWarnings)) {
        hint.downgradeWarnings = event.downgradeWarnings;
      }
      return hint;
    }
    default:
      return { kind: 'custom', name: event.type, value: event };
  }
}
