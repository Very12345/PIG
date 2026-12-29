import { describe, it, expect } from 'vitest';
import { EventType, PROTOCOL_VERSION } from '@ag-ui/core';
import { InterruptSchema, ResumeEntrySchema } from '@ag-ui/core/schemas';
import {
  AG_UI_EVENT_TYPES,
  AG_UI_PROTOCOL_VERSION,
  AgUiStreamMapper,
  validateAgUiEvent,
  pigInterruptToAgUiInterrupt,
  agUiResumeEntriesToPig,
  agUiEventToDisplayHint,
} from '../src/index.js';

const ctx = { threadId: 'thread-official', runId: 'run-official' };

describe('AG-UI 1.0 alignment with official @ag-ui/core@1.0.7 schemas', () => {
  it('AG_UI_EVENT_TYPES matches full official EventType set (32 events) and protocol version 1.0', () => {
    expect(new Set(AG_UI_EVENT_TYPES)).toEqual(new Set(Object.values(EventType)));
    expect(AG_UI_EVENT_TYPES.length).toBe(Object.keys(EventType).length);
    expect(AG_UI_PROTOCOL_VERSION).toBe(String(PROTOCOL_VERSION || '1.0'));
  });

  it('every lifecycle event emitted by AgUiStreamMapper (default mode) passes official EventSchema validation', () => {
    const mapper = new AgUiStreamMapper(ctx);
    const emitted = [
      ...mapper.start(),
      ...mapper.mapChunk({ chunkSeq: 1, type: 'progress', payload: { phase: 'start', stepId: 'step-a' } }),
      ...mapper.mapChunk({ chunkSeq: 2, type: 'text_delta', payload: { delta: 'Hello ', messageId: 'msg-a' } }),
      ...mapper.mapChunk({ chunkSeq: 3, type: 'text_delta', payload: { delta: 'AG-UI' } }),
      ...mapper.mapChunk({ chunkSeq: 4, type: 'text_message_end', payload: { messageId: 'msg-a' } }),
      ...mapper.mapChunk({ chunkSeq: 5, type: 'tool_call_delta', payload: { toolCallId: 'tc-1', toolCallName: 'calc', phase: 'start' } }),
      ...mapper.mapChunk({ chunkSeq: 6, type: 'tool_call_delta', payload: { toolCallId: 'tc-1', argsDelta: '{"x":1}' } }),
      ...mapper.mapChunk({ chunkSeq: 7, type: 'tool_call_delta', payload: { toolCallId: 'tc-1', phase: 'end' } }),
      ...mapper.mapChunk({ chunkSeq: 8, type: 'checkpoint_notice', payload: { snapshot: { progress: 0.5 } } }),
      ...mapper.mapChunk({ chunkSeq: 9, type: 'state_delta', payload: { delta: [{ op: 'replace', path: '/progress', value: 0.8 }] } }),
      ...mapper.mapChunk({ chunkSeq: 10, type: 'progress', payload: { phase: 'done', stepId: 'step-a' } }),
      ...mapper.mapChunk({ chunkSeq: 11, type: 'end', payload: { status: 'succeeded' } }),
    ];

    expect(emitted.length).toBeGreaterThanOrEqual(12);
    for (const ev of emitted) {
      const v = validateAgUiEvent(ev);
      expect(v.ok, `Event ${ev.type} failed official EventSchema: ${JSON.stringify(v.errors)}`).toBe(true);
    }
  });

  it('nativeInterrupt=true emits official RUN_FINISHED(outcome.type=interrupt) validated by InterruptSchema and blocks post-run events', () => {
    const mapper = new AgUiStreamMapper({ ...ctx, nativeInterrupt: true });
    mapper.start();
    mapper.mapChunk({ chunkSeq: 1, type: 'text_delta', payload: { delta: 'draft' } });
    const out = mapper.mapChunk({
      chunkSeq: 2,
      type: 'interrupt',
      status: 'paused_input_required',
      payload: { interruptId: 'int-42', reason: 'require_approval', message: '需要用户批准删除操作', toolCallId: 'tc-9' },
    });

    expect(out[out.length - 1].type).toBe('RUN_FINISHED');
    const last = out[out.length - 1];
    expect(last.outcome?.type).toBe('interrupt');
    const intr = last.outcome.interrupts[0];
    expect(InterruptSchema.safeParse(intr).success).toBe(true);
    expect(intr.id).toBe('int-42');
    expect(intr.reason).toBe('require_approval');
    expect(validateAgUiEvent(last).ok).toBe(true);
    expect(mapper.isFinished).toBe(true);

    // AG-UI run ends with interrupt outcome; subsequent chunks produce no trailing events
    expect(mapper.mapChunk({ chunkSeq: 3, type: 'text_delta', payload: { delta: 'after' } })).toEqual([]);

    // ResumeEntry[] official schema -> PIG resume mapping
    const resumeEntries = [{ interruptId: 'int-42', status: 'resolved', payload: { userDecision: 'approve', note: 'looks safe' } }];
    expect(ResumeEntrySchema.safeParse(resumeEntries[0]).success).toBe(true);
    const pigResume = agUiResumeEntriesToPig(resumeEntries);
    expect(pigResume).toHaveLength(1);
    expect(pigResume[0]).toMatchObject({ interruptId: 'int-42', status: 'resolved', userDecision: 'approve', input: { userDecision: 'approve' } });

    // Display hint for native interrupt outcome maps to interrupt kind, not generic completed
    const hint = agUiEventToDisplayHint(last);
    expect(hint.kind).toBe('interrupt');

    // Standalone interrupt record without explicit id still produces valid Interrupt
    const autoInt = pigInterruptToAgUiInterrupt({ reason: 'need_input' }, 'paused_input_required');
    expect(InterruptSchema.safeParse(autoInt).success).toBe(true);
  });
});
