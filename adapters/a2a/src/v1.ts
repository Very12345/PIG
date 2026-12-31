import { randomUUID } from 'node:crypto';
import { PigException, TASK_STATES } from '@pig/contract';

/**
 * Official A2A protocol version 1.0 wire contract (ADR-0018: A2A 1.0.0).
 *
 * Selection note (T-07): @a2a-js/sdk@1.3.0 declares direct dependencies on native `better-sqlite3`
 * (and `pg`/`mysql2`/`@grpc/grpc-js`), which would pull native addons into pnpm-lock.yaml and violate
 * ADR NATIVE-ISOLATION zero-native-in-lockfile hygiene. T-07 explicitly permits "按规范契约实现".
 * All wire field names below were verified against @a2a-js/sdk@1.3.0 dist codecs:
 *   - Task/Message/Part/StreamResponse/AgentCard toJSON & fromJSON (proto3 JSON: Part `{ text }` with no `kind`,
 *     TaskStatus.state `TASK_STATE_*`, Message.role `ROLE_USER`/`ROLE_AGENT`)
 *   - JSON-RPC methods: SendMessage, SendStreamingMessage, SubscribeToTask, GetTask, ListTasks, CancelTask, GetExtendedAgentCard
 *   - StreamResponse result wrapper `{ task | message | statusUpdate | artifactUpdate }` and
 *     `SendMessage` result oneof `{ task | message }` (GetTask/CancelTask return bare Task)
 *   - Error codes & google.rpc.ErrorInfo (`type.googleapis.com/google.rpc.ErrorInfo`, domain `a2a-protocol.org`)
 */

export const A2A_PROTOCOL_VERSION = '1.0';
export const A2A_LEGACY_PROTOCOL_VERSION = '0.3';
export const A2A_VERSION_HEADER = 'A2A-Version';
export const AGENT_CARD_PATH = '.well-known/agent-card.json';
export const A2A_CONTENT_TYPE = 'application/a2a+json';

export const A2A_V1_TASK_STATES = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_REJECTED',
  'TASK_STATE_AUTH_REQUIRED',
] as const;

export type A2aV1TaskState = (typeof A2A_V1_TASK_STATES)[number] | 'TASK_STATE_UNSPECIFIED';
export type A2aV1Role = 'ROLE_UNSPECIFIED' | 'ROLE_USER' | 'ROLE_AGENT';

export const A2A_V1_ERROR_CODE = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  TASK_NOT_FOUND: -32001,
  TASK_NOT_CANCELABLE: -32002,
  PUSH_NOTIFICATION_NOT_SUPPORTED: -32003,
  UNSUPPORTED_OPERATION: -32004,
  CONTENT_TYPE_NOT_SUPPORTED: -32005,
  INVALID_AGENT_RESPONSE: -32006,
  EXTENDED_CARD_NOT_CONFIGURED: -32007,
  EXTENSION_SUPPORT_REQUIRED: -32008,
  VERSION_NOT_SUPPORTED: -32009,
} as const;

const V1_STATE_TO_PIG: Record<string, string> = {
  TASK_STATE_SUBMITTED: 'queued',
  TASK_STATE_WORKING: 'running',
  TASK_STATE_COMPLETED: 'succeeded',
  TASK_STATE_FAILED: 'failed',
  TASK_STATE_CANCELED: 'cancelled',
  TASK_STATE_INPUT_REQUIRED: 'paused_input_required',
  TASK_STATE_REJECTED: 'rejected',
  TASK_STATE_AUTH_REQUIRED: 'paused_auth_required',
};

const PIG_TO_V1_STATE: Record<string, string> = {
  queued: 'TASK_STATE_SUBMITTED',
  submitted: 'TASK_STATE_SUBMITTED',
  running: 'TASK_STATE_WORKING',
  working: 'TASK_STATE_WORKING',
  succeeded: 'TASK_STATE_COMPLETED',
  completed: 'TASK_STATE_COMPLETED',
  failed: 'TASK_STATE_FAILED',
  cancelled: 'TASK_STATE_CANCELED',
  canceled: 'TASK_STATE_CANCELED',
  rejected: 'TASK_STATE_REJECTED',
  paused_input_required: 'TASK_STATE_INPUT_REQUIRED',
  input_required: 'TASK_STATE_INPUT_REQUIRED',
  'input-required': 'TASK_STATE_INPUT_REQUIRED',
  paused_auth_required: 'TASK_STATE_AUTH_REQUIRED',
  auth_required: 'TASK_STATE_AUTH_REQUIRED',
  'auth-required': 'TASK_STATE_AUTH_REQUIRED',
  paused_checkpoint: 'TASK_STATE_WORKING',
};

export function isA2aV1Method(method: unknown): boolean {
  return typeof method === 'string' && [
    'SendMessage',
    'SendStreamingMessage',
    'SubscribeToTask',
    'GetTask',
    'ListTasks',
    'CancelTask',
    'GetExtendedAgentCard',
  ].includes(method);
}

export function normalizeA2aV1State(raw: unknown): { state: string; pigStatus?: string; lossy?: boolean } {
  if (typeof raw !== 'string' || !raw) return { state: 'TASK_STATE_SUBMITTED' };
  if (raw.startsWith('TASK_STATE_')) {
    const pig = V1_STATE_TO_PIG[raw];
    return pig ? { state: raw } : { state: 'TASK_STATE_UNSPECIFIED' };
  }
  const key = raw.trim().toLowerCase();
  const state = PIG_TO_V1_STATE[key];
  if (state) {
    return key === 'paused_checkpoint'
      ? { state, pigStatus: 'paused_checkpoint', lossy: true }
      : { state, ...(V1_STATE_TO_PIG[state] === key || key === 'cancelled' || key === 'canceled' ? {} : { pigStatus: key }) };
  }
  return { state: 'TASK_STATE_UNSPECIFIED' };
}

const PIG_STATE_SET = new Set<string>(TASK_STATES);

export function a2aV1StateToPig(state: unknown, metadata?: Record<string, unknown>): string {
  let basePig = 'queued';
  let wireState: string | undefined;
  if (typeof state === 'string') {
    if (V1_STATE_TO_PIG[state]) {
      wireState = state;
      basePig = V1_STATE_TO_PIG[state];
    } else {
      const mappedWire = PIG_TO_V1_STATE[state.trim().toLowerCase()];
      if (mappedWire) {
        wireState = mappedWire;
        basePig = V1_STATE_TO_PIG[mappedWire] ?? 'queued';
      }
    }
  }
  // pigStatus hint is honored only when canonical (TASK_STATES) AND consistent with the wire A2A state,
  // preventing garbage status injection or forging terminal states on top of TASK_STATE_WORKING.
  if (metadata && Object.prototype.hasOwnProperty.call(metadata, 'pigStatus')) {
    const cand = metadata.pigStatus;
    if (typeof cand === 'string' && PIG_STATE_SET.has(cand) && wireState !== undefined && PIG_TO_V1_STATE[cand] === wireState) {
      return cand;
    }
  }
  return basePig;
}

export function a2aV1PartFromAny(p: unknown): Record<string, unknown> {
  if (typeof p === 'string') return { text: p };
  const obj = p && typeof p === 'object' ? (p as Record<string, unknown>) : {};
  if (typeof obj.text === 'string') {
    return {
      text: obj.text,
      ...(typeof obj.mediaType === 'string' && obj.mediaType ? { mediaType: obj.mediaType } : {}),
      ...(typeof obj.filename === 'string' && obj.filename ? { filename: obj.filename } : {}),
      ...(obj.metadata && typeof obj.metadata === 'object' ? { metadata: obj.metadata } : {}),
    };
  }
  if (obj.kind === 'text' && obj.text !== undefined) return { text: String(obj.text) };
  if (typeof obj.url === 'string') return { url: obj.url, ...(obj.mediaType ? { mediaType: obj.mediaType } : {}) };
  if (obj.raw !== undefined || obj.bytes !== undefined) {
    const rawVal = obj.raw ?? obj.bytes;
    const b64 = typeof rawVal === 'string' ? rawVal : Buffer.from(rawVal as Uint8Array).toString('base64');
    return { raw: b64, ...(obj.mediaType ? { mediaType: obj.mediaType } : {}), ...(obj.filename ? { filename: obj.filename } : {}) };
  }
  if (obj.data !== undefined) return { data: obj.data };
  return { data: obj };
}

export function pigPartsToA2aV1Parts(parts: unknown, fallbackText?: string): Array<Record<string, unknown>> {
  if (Array.isArray(parts) && parts.length > 0) return parts.map(a2aV1PartFromAny);
  if (typeof fallbackText === 'string' && fallbackText) return [{ text: fallbackText }];
  return [];
}

export function extractTextFromA2aV1Parts(parts: unknown): string {
  if (!Array.isArray(parts)) return '';
  const texts: string[] = [];
  for (const p of parts) {
    if (typeof p === 'string') texts.push(p);
    else if (p && typeof p === 'object') {
      const t = (p as Record<string, unknown>).text;
      if (typeof t === 'string' && t) texts.push(t);
    }
  }
  return texts.join('\n');
}

export function messageToA2aV1Text(msg: unknown): string {
  if (typeof msg === 'string') return msg;
  if (!msg || typeof msg !== 'object') return '';
  return extractTextFromA2aV1Parts((msg as Record<string, unknown>).parts);
}

export function buildA2aV1Message(opts: {
  role: A2aV1Role;
  text?: string;
  parts?: unknown;
  messageId?: string;
  contextId?: string;
  taskId?: string;
  metadata?: Record<string, unknown>;
}): Record<string, unknown> {
  const parts = pigPartsToA2aV1Parts(opts.parts, opts.text);
  return {
    messageId: opts.messageId || `msg_${randomUUID()}`,
    ...(opts.contextId ? { contextId: opts.contextId } : {}),
    ...(opts.taskId ? { taskId: opts.taskId } : {}),
    role: opts.role,
    parts,
    ...(opts.metadata ? { metadata: opts.metadata } : {}),
  };
}

/** Convert PIG task (or v0.3 A2A task) to official A2A 1.0 proto3 JSON Task (`Task.toJSON` shape). */
export function taskToA2aV1(task: Record<string, any>): Record<string, unknown> {
  const id = String(task?.taskId ?? task?.id ?? '');
  const contextId = task?.sessionId ?? task?.contextId;
  const rawStatus = task?.status;
  const rawState = typeof rawStatus === 'string' ? rawStatus : rawStatus?.state;
  const statusMeta = rawStatus && typeof rawStatus === 'object' ? rawStatus.metadata : undefined;
  const mapped = normalizeA2aV1State(rawState ?? task?.state ?? 'queued');
  const statusMetaPig = statusMeta && typeof (statusMeta as Record<string, unknown>).pigStatus === 'string'
    ? (statusMeta as Record<string, unknown>).pigStatus as string
    : undefined;
  const mappedPig = mapped.pigStatus && PIG_STATE_SET.has(mapped.pigStatus) ? mapped.pigStatus : undefined;
  const pigStatus = (statusMetaPig && PIG_STATE_SET.has(statusMetaPig) ? statusMetaPig : undefined) ?? mappedPig;
  const statusTimestamp = (rawStatus && typeof rawStatus === 'object' && rawStatus.timestamp)
    || task?.updatedAt
    || task?.createdAt
    || new Date().toISOString();

  const statusMessageText = typeof task?.statusMessage === 'string'
    ? task.statusMessage
    : messageToA2aV1Text(rawStatus?.message) || undefined;

  const status: Record<string, unknown> = { state: mapped.state, timestamp: String(statusTimestamp) };
  if (statusMessageText) {
    status.message = buildA2aV1Message({
      role: 'ROLE_AGENT',
      text: statusMessageText,
      messageId: rawStatus?.message?.messageId || `msg_${id}_status`,
      taskId: id,
      ...(contextId ? { contextId: String(contextId) } : {}),
    });
  }

  const metadata: Record<string, unknown> = {
    ...(task?.metadata && typeof task.metadata === 'object' ? task.metadata : {}),
    ...(statusMeta && typeof statusMeta === 'object' ? statusMeta : {}),
    ...(pigStatus ? { pigStatus } : {}),
    ...(mapped.lossy || pigStatus === 'paused_checkpoint' ? { downgradeWarnings: ['paused_checkpoint mapped to TASK_STATE_WORKING with pigStatus metadata'] } : {}),
  };

  const out: Record<string, unknown> = { id };
  if (contextId !== undefined && contextId !== null && String(contextId) !== '') out.contextId = String(contextId);
  out.status = status;

  if (Array.isArray(task?.artifacts) && task.artifacts.length > 0) {
    out.artifacts = task.artifacts.map((a: Record<string, any>, idx: number) => ({
      artifactId: String(a?.artifactId || a?.id || `art_${id}_${idx}`),
      ...(a?.name ? { name: String(a.name) } : {}),
      ...(a?.description ? { description: String(a.description) } : {}),
      parts: pigPartsToA2aV1Parts(a?.parts),
      ...(a?.metadata ? { metadata: a.metadata } : {}),
    }));
  }
  if (Array.isArray(task?.history) && task.history.length > 0) {
    out.history = task.history.map((m: Record<string, any>) => buildA2aV1Message({
      role: m?.role === 'ROLE_USER' || m?.role === 'user' ? 'ROLE_USER' : 'ROLE_AGENT',
      parts: m?.parts,
      text: typeof m?.text === 'string' ? m.text : undefined,
      messageId: m?.messageId || m?.id,
      contextId: m?.contextId ? String(m.contextId) : contextId ? String(contextId) : undefined,
      taskId: m?.taskId ? String(m.taskId) : id,
    }));
  }
  if (Object.keys(metadata).length > 0) out.metadata = metadata;
  return out;
}

export function a2aV1TaskToPig(task: Record<string, any>): Record<string, unknown> {
  const status = task?.status ?? {};
  const state = typeof status === 'string' ? status : status.state;
  const taskMeta = task?.metadata && typeof task.metadata === 'object' ? task.metadata : {};
  const statusMeta = status && typeof status === 'object' && status.metadata && typeof status.metadata === 'object' ? status.metadata : {};
  return {
    taskId: String(task?.id ?? task?.taskId ?? ''),
    ...(task?.contextId ? { sessionId: String(task.contextId), contextId: String(task.contextId) } : {}),
    status: a2aV1StateToPig(state, { ...taskMeta, ...statusMeta }),
    ...(messageToA2aV1Text(status.message) ? { statusMessage: messageToA2aV1Text(status.message) } : {}),
    inputRefs: [],
    metadata: { ...(task?.metadata && typeof task.metadata === 'object' ? task.metadata : {}), a2aV1State: state },
  };
}

export function buildA2aV1AgentCard(opts?: {
  name?: string;
  description?: string;
  url?: string;
  version?: string;
  skills?: Array<Record<string, unknown>>;
  streaming?: boolean;
  defaultInputModes?: string[];
  defaultOutputModes?: string[];
}): Record<string, unknown> {
  return {
    name: opts?.name || 'PIG Agent',
    description: opts?.description || 'Personal Intelligence Grid external agent boundary (A2A 1.0 JSONRPC)',
    supportedInterfaces: [
      {
        ...(opts?.url ? { url: opts.url } : {}),
        protocolBinding: 'JSONRPC',
        protocolVersion: A2A_PROTOCOL_VERSION,
      },
    ],
    version: opts?.version || '1.0.0',
    capabilities: { streaming: opts?.streaming !== false, pushNotifications: false },
    defaultInputModes: opts?.defaultInputModes ?? ['text/plain', 'application/json'],
    defaultOutputModes: opts?.defaultOutputModes ?? ['text/plain', 'application/json'],
    skills: opts?.skills && opts.skills.length > 0
      ? opts.skills
      : [{ id: 'pig.task', name: 'PIG Task Execution', description: 'Execute delegated tasks through PIG Workflow/Gateway', tags: ['task', 'agent'] }],
  };
}

export function a2aV1ErrorInfo(reason: string, metadata?: Record<string, unknown>): Record<string, unknown> {
  return {
    '@type': 'type.googleapis.com/google.rpc.ErrorInfo',
    reason,
    domain: 'a2a-protocol.org',
    ...(metadata && Object.keys(metadata).length > 0 ? { metadata } : {}),
  };
}

export function a2aV1ErrorResponse(
  id: string | number | null,
  code: number,
  message: string,
  reason?: string,
  extraMeta?: Record<string, unknown>,
): { jsonrpc: '2.0'; id: string | number | null; error: { code: number; message: string; data?: unknown[] } } {
  const defaultReasons: Record<number, string> = {
    [A2A_V1_ERROR_CODE.TASK_NOT_FOUND]: 'TASK_NOT_FOUND',
    [A2A_V1_ERROR_CODE.TASK_NOT_CANCELABLE]: 'TASK_NOT_CANCELABLE',
    [A2A_V1_ERROR_CODE.UNSUPPORTED_OPERATION]: 'UNSUPPORTED_OPERATION',
    [A2A_V1_ERROR_CODE.METHOD_NOT_FOUND]: 'UNSUPPORTED_OPERATION',
    [A2A_V1_ERROR_CODE.VERSION_NOT_SUPPORTED]: 'VERSION_NOT_SUPPORTED',
    [A2A_V1_ERROR_CODE.INVALID_PARAMS]: 'INVALID_ARGUMENT',
  };
  const r = reason ?? defaultReasons[code];
  return {
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message,
      ...(r ? { data: [a2aV1ErrorInfo(r, extraMeta)] } : {}),
    },
  };
}

export function assertA2aV1VersionHeader(header: string | string[] | undefined): void {
  const v = Array.isArray(header) ? header[0] : header;
  if (v === undefined || v === '') return;
  if (v !== '1.0' && v !== '1.0.0') {
    throw new PigException('PIG_VERSION_INCOMPATIBLE', `Unsupported A2A-Version: ${v} (expected 1.0)`, { retryable: false });
  }
}
