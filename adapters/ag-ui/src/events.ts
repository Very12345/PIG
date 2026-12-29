import { EventType, PROTOCOL_VERSION } from '@ag-ui/core';

/** Official AG-UI protocol version pinned by ADR-0018 (@ag-ui/core 1.0.7). */
export const AG_UI_PROTOCOL_VERSION = String(PROTOCOL_VERSION || '1.0');

/** Full official AG-UI 1.0 event type set, sourced directly from @ag-ui/core EventType. */
export const AG_UI_EVENT_TYPES: readonly string[] = Object.freeze(Object.values(EventType));

export type AgUiEventType = `${EventType}`;

export const AG_UI_EVENT = Object.freeze(
  Object.fromEntries(Object.values(EventType).map((t) => [t, t])) as Record<AgUiEventType, AgUiEventType>,
);

export interface AgUiEvent {
  type: string;
  [key: string]: any;
}

export interface DisplayHint {
  kind: string;
  label?: string;
  status?: string;
  severity?: string;
  message?: string;
  text?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

export interface AgUiMapperContext {
  threadId: string;
  runId: string;
  /** When true, human approval/input pauses emit official AG-UI 1.0 RUN_FINISHED(outcome.type='interrupt'). */
  nativeInterrupt?: boolean;
}
