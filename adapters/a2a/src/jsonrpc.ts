import { randomUUID } from 'node:crypto';
import { PigException } from '@pig/contract';
import { a2aToPigTask, taskToA2A } from './task.js';
import type { A2ATask } from './task.js';
import {
  a2aV1ErrorResponse,
  buildA2aV1AgentCard,
  taskToA2aV1,
  a2aV1TaskToPig,
  a2aV1StateToPig,
  A2A_V1_ERROR_CODE,
} from './v1.js';

export interface A2AJsonRpcAdapterOptions {
  workflow?: any;
  gateway?: any;
  agent?: any;
  caller?: unknown;
  agentCard?: Record<string, unknown>;
  agentCardUrl?: string;
}

export interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: any;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

function pigCodeToJsonRpcCode(code: string): number {
  switch (code) {
    case 'PIG_INVALID_ARGUMENT':
      return -32602;
    case 'PIG_NOT_FOUND':
      return -32001;
    case 'PIG_UNAUTHENTICATED':
      return -32002;
    case 'PIG_FORBIDDEN':
      return -32003;
    case 'PIG_TIMEOUT':
      return -32004;
    default:
      return -32000;
  }
}

function extractTextFromMessage(message: unknown): string {
  if (!message) return '';
  if (typeof message === 'string') return message;
  if (typeof message !== 'object') return String(message);
  const obj = message as Record<string, any>;
  if (typeof obj.text === 'string' && obj.text) return obj.text;
  if (Array.isArray(obj.parts)) {
    return obj.parts
      .map((p: any) => {
        if (typeof p === 'string') return p;
        if (p && typeof p.text === 'string') return p.text;
        if (p && typeof p.value === 'string') return p.value;
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  if (typeof obj.content === 'string') return obj.content;
  return '';
}

function safeErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return 'Internal error';
}

function pigStatusOverrideMetadata(status: unknown, metadata: unknown): Record<string, unknown> | undefined {
  if (!metadata || typeof metadata !== 'object') return undefined;
  const meta = metadata as Record<string, unknown>;
  if (typeof meta.pigStatus !== 'string') return undefined;
  const state = status && typeof status === 'object' ? (status as Record<string, unknown>).state : status;
  const resolved = a2aV1StateToPig(state, meta);
  return resolved !== a2aV1StateToPig(state) ? { pigStatus: resolved } : undefined;
}

export class A2AJsonRpcAdapter {
  readonly workflow?: any;
  readonly gateway?: any;
  readonly agent?: any;
  readonly defaultCaller?: unknown;
  private readonly taskCache = new Map<string, A2ATask>();
  private readonly agentCardOpts: Record<string, unknown>;
  private readonly agentCardUrl?: string;

  constructor(opts: A2AJsonRpcAdapterOptions) {
    this.workflow = opts?.workflow;
    this.gateway = opts?.gateway;
    this.agent = opts?.agent;
    this.defaultCaller = opts?.caller;
    this.agentCardOpts = { ...(opts?.agentCard ?? {}) };
    this.agentCardUrl = opts?.agentCardUrl;
  }

  /** Official A2A 1.0 AgentCard (`AgentCard.toJSON` shape, protocolVersion `1.0` in supportedInterfaces). */
  getAgentCardV1(url?: string): Record<string, unknown> {
    const card = buildA2aV1AgentCard({
      name: typeof this.agentCardOpts.name === 'string' ? this.agentCardOpts.name : undefined,
      description: typeof this.agentCardOpts.description === 'string' ? this.agentCardOpts.description : undefined,
      url: url ?? (typeof this.agentCardOpts.url === 'string' ? this.agentCardOpts.url : this.agentCardUrl),
      version: typeof this.agentCardOpts.version === 'string' ? this.agentCardOpts.version : undefined,
      skills: Array.isArray(this.agentCardOpts.skills) ? this.agentCardOpts.skills as Array<Record<string, unknown>> : undefined,
    });
    return { ...card, ...this.agentCardOpts };
  }

  /**
   * Official A2A 1.0 JSON-RPC handler (`SendMessage`, `GetTask`, `ListTasks`, `CancelTask`, `GetExtendedAgentCard`).
   * Wire format verified against @a2a-js/sdk@1.3.0 codecs (proto3 JSON, PascalCase method names).
   */
  async handleV1Request(request: JsonRpcRequest, opts?: { caller?: unknown }): Promise<JsonRpcResponse> {
    const id = request && request.id !== undefined ? request.id : null;
    const caller = opts && 'caller' in opts ? opts.caller : this.defaultCaller;

    if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' } };
    }
    const params = request.params;
    if (params !== undefined && (params === null || typeof params !== 'object' || Array.isArray(params))) {
      return a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.INVALID_PARAMS, 'params must be an object');
    }
    const p = (params ?? {}) as Record<string, any>;

    try {
      switch (request.method) {
        case 'SendMessage': {
          const msg = p.message;
          if (!msg || typeof msg !== 'object' || !Array.isArray(msg.parts) || msg.parts.length === 0) {
            return a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.INVALID_PARAMS, 'SendMessage requires params.message.parts (non-empty array)');
          }
          const sendParams: Record<string, any> = {
            ...p,
            message: {
              ...msg,
              role: 'user',
              parts: msg.parts.map((part: unknown) => {
                if (part && typeof part === 'object' && typeof (part as any).text === 'string') return { kind: 'text', text: (part as any).text };
                return { kind: 'text', text: typeof part === 'string' ? part : '' };
              }),
            },
            contextId: p.contextId ?? msg.contextId,
            taskId: p.taskId ?? msg.taskId,
          };
          if (p.configuration && typeof p.configuration === 'object' && p.configuration.returnImmediately === true) {
            sendParams.run = false;
          }
          const legacy = await this.handleMessageSend(sendParams, caller);
          const wfTask = await this.fetchWorkflowTask(legacy.id);
          const v1Task = taskToA2aV1(wfTask && typeof wfTask === 'object' ? { ...wfTask, taskId: wfTask.taskId || legacy.id } : legacy);
          // Cache v1->v0.3 projection for legacy tasks/get compatibility too.
          this.taskCache.set(legacy.id, legacy);
          return { jsonrpc: '2.0', id, result: { task: v1Task } };
        }

        case 'GetTask': {
          const taskId = p.id ?? p.taskId;
          if (typeof taskId !== 'string' || !taskId) {
            return a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.INVALID_PARAMS, 'GetTask requires params.id');
          }
          const v1 = await this.resolveV1Task(taskId, p.historyLength);
          if (!v1) return a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.TASK_NOT_FOUND, `Task not found: ${taskId}`, 'TASK_NOT_FOUND', { taskId });
          return { jsonrpc: '2.0', id, result: v1 };
        }

        case 'ListTasks': {
          const all: Array<Record<string, any>> = [];
          const seen = new Set<string>();
          const addTask = (t: Record<string, any>) => {
            const tid = String(t.taskId ?? t.id ?? '');
            if (!tid || seen.has(tid)) return;
            seen.add(tid);
            all.push(t);
          };
          if (this.workflow && typeof this.workflow.listTasks === 'function') {
            try {
              const list = await this.workflow.listTasks({});
              if (Array.isArray(list)) for (const t of list) addTask(t);
            } catch { /* fall back to cache */ }
          }
          for (const t of this.taskCache.values()) addTask(t);
          all.sort((a, b) => String(a.taskId ?? a.id).localeCompare(String(b.taskId ?? b.id)));

          let mapped = all.map((t) => taskToA2aV1(t));
          if (typeof p.contextId === 'string' && p.contextId) {
            mapped = mapped.filter((t) => t.contextId === p.contextId);
          }
          if (typeof p.status === 'string' && p.status && p.status !== 'TASK_STATE_UNSPECIFIED') {
            mapped = mapped.filter((t) => (t.status as Record<string, unknown>).state === p.status);
          }
          if (p.includeArtifacts === false) {
            mapped = mapped.map((t) => {
              const copy = { ...t };
              delete copy.artifacts;
              return copy;
            });
          }
          const total = mapped.length;
          const pageSize = Math.min(100, Math.max(1, Number(p.pageSize) || 50));
          const start = Math.max(0, Number(p.pageToken) || 0);
          const page = mapped.slice(start, start + pageSize);
          const nextOffset = start + page.length;
          const result: Record<string, unknown> = {
            tasks: page,
            pageSize: page.length,
            totalSize: total,
          };
          if (nextOffset < total) result.nextPageToken = String(nextOffset);
          return { jsonrpc: '2.0', id, result };
        }

        case 'CancelTask': {
          const taskId = p.id ?? p.taskId;
          if (typeof taskId !== 'string' || !taskId) {
            return a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.INVALID_PARAMS, 'CancelTask requires params.id');
          }
          const resp = await this.handleRequest({ jsonrpc: '2.0', id: id ?? undefined, method: 'tasks/cancel', params: { id: taskId } }, { caller });
          if (resp.error) {
            const code = resp.error.code === -32001
              ? A2A_V1_ERROR_CODE.TASK_NOT_FOUND
              : resp.error.code === -32002
                ? A2A_V1_ERROR_CODE.TASK_NOT_CANCELABLE
                : A2A_V1_ERROR_CODE.INTERNAL_ERROR;
            return a2aV1ErrorResponse(id, code, resp.error.message, code === A2A_V1_ERROR_CODE.TASK_NOT_FOUND ? 'TASK_NOT_FOUND' : code === A2A_V1_ERROR_CODE.TASK_NOT_CANCELABLE ? 'TASK_NOT_CANCELABLE' : 'INTERNAL', { taskId });
          }
          const refreshed = await this.fetchWorkflowTask(taskId);
          const base = refreshed && typeof refreshed === 'object' ? { ...refreshed, taskId: refreshed.taskId || taskId } : resp.result;
          const v1 = taskToA2aV1(base as Record<string, any>) as Record<string, any>;
          const terminal = ['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED'];
          if (!terminal.includes(String(v1.status?.state)) && (resp.result as any)?.status?.state === 'canceled') {
            v1.status = { ...v1.status, state: 'TASK_STATE_CANCELED', timestamp: new Date().toISOString() };
          }
          return { jsonrpc: '2.0', id, result: v1 };
        }

        case 'GetExtendedAgentCard':
          return { jsonrpc: '2.0', id, result: this.getAgentCardV1(typeof p.url === 'string' ? p.url : undefined) };

        case 'SendStreamingMessage':
        case 'SubscribeToTask':
          return a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.UNSUPPORTED_OPERATION, `${request.method} is a streaming method; use SSE transport (Accept: text/event-stream) with handleV1Stream`, 'UNSUPPORTED_OPERATION');

        default:
          return { jsonrpc: '2.0', id, error: { code: A2A_V1_ERROR_CODE.METHOD_NOT_FOUND, message: `Method not found: ${request.method}` } };
      }
    } catch (err) {
      if (err instanceof PigException) {
        const code = err.code === 'PIG_NOT_FOUND'
          ? A2A_V1_ERROR_CODE.TASK_NOT_FOUND
          : err.code === 'PIG_INVALID_ARGUMENT'
            ? A2A_V1_ERROR_CODE.INVALID_PARAMS
            : err.code === 'PIG_TIMEOUT'
              ? -32004
              : A2A_V1_ERROR_CODE.INTERNAL_ERROR;
        return a2aV1ErrorResponse(id, code, err.message);
      }
      return { jsonrpc: '2.0', id, error: { code: A2A_V1_ERROR_CODE.INTERNAL_ERROR, message: safeErrorMessage(err) } };
    }
  }

  private async resolveV1Task(taskId: string, historyLength?: number): Promise<Record<string, unknown> | undefined> {
    const fromWorkflow = await this.fetchWorkflowTask(taskId);
    let v1: Record<string, any>;
    if (fromWorkflow && typeof fromWorkflow === 'object') {
      v1 = taskToA2aV1(fromWorkflow) as Record<string, any>;
      this.taskCache.set(taskId, taskToA2A(fromWorkflow));
    } else {
      const cached = this.taskCache.get(taskId);
      if (!cached) return undefined;
      v1 = taskToA2aV1(cached) as Record<string, any>;
    }
    if (typeof historyLength === 'number' && Array.isArray(v1.history)) {
      v1.history = historyLength <= 0 ? [] : v1.history.slice(-Math.floor(historyLength));
    }
    return v1;
  }

  /**
   * Official A2A 1.0 streaming JSON-RPC envelopes: result = StreamResponse.toJSON(...)
   * (`{ task }` | `{ message }` | `{ statusUpdate }` | `{ artifactUpdate }`).
   */
  async *handleV1Stream(request: JsonRpcRequest, opts?: { caller?: unknown; streamTimeoutMs?: number }): AsyncGenerator<JsonRpcResponse> {
    const id = request && request.id !== undefined ? request.id : null;
    if (request.method === 'SendStreamingMessage') {
      const resp = await this.handleV1Request({ ...request, method: 'SendMessage' }, opts);
      if (resp.error || !resp.result) {
        yield { jsonrpc: '2.0', id, error: resp.error ?? { code: -32603, message: 'Stream failed' } };
        return;
      }
      const r = resp.result as Record<string, any>;
      if (r.message) {
        yield { jsonrpc: '2.0', id, result: { message: r.message } };
        return;
      }
      const t = r.task as Record<string, any>;
      const taskId = String(t.id);
      const contextId = t.contextId ? String(t.contextId) : undefined;
      yield { jsonrpc: '2.0', id, result: { task: t } };
      for (const art of Array.isArray(t.artifacts) ? t.artifacts : []) {
        yield {
          jsonrpc: '2.0',
          id,
          result: {
            artifactUpdate: {
              taskId,
              ...(contextId ? { contextId } : {}),
              artifact: art,
              lastChunk: true,
            },
          },
        };
      }
      yield {
        jsonrpc: '2.0',
        id,
        result: {
          statusUpdate: {
            taskId,
            ...(contextId ? { contextId } : {}),
            status: t.status,
            ...(pigStatusOverrideMetadata(t.status, t.metadata) ? { metadata: pigStatusOverrideMetadata(t.status, t.metadata) } : {}),
          },
        },
      };
      return;
    }

    if (request.method === 'SubscribeToTask') {
      const taskId = (request.params as Record<string, any> | undefined)?.id;
      if (typeof taskId !== 'string' || !taskId) {
        yield a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.INVALID_PARAMS, 'SubscribeToTask requires params.id');
        return;
      }
      const first = await this.resolveV1Task(taskId);
      if (!first) {
        yield a2aV1ErrorResponse(id, A2A_V1_ERROR_CODE.TASK_NOT_FOUND, `Task not found: ${taskId}`, 'TASK_NOT_FOUND', { taskId });
        return;
      }
      yield { jsonrpc: '2.0', id, result: { task: first } };
      const terminal = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);
      let state = String((first.status as Record<string, any>).state);
      let pigStatus = String(a2aV1TaskToPig(first).status ?? state);
      if (terminal.has(state)) return;

      const timeoutMs = opts?.streamTimeoutMs && opts.streamTimeoutMs > 0 ? opts.streamTimeoutMs : 15_000;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline && !terminal.has(state)) {
        await new Promise((r) => setTimeout(r, 150));
        const cur = await this.resolveV1Task(taskId);
        if (!cur) break;
        const nextState = String((cur.status as Record<string, any>).state);
        const nextPigStatus = String(a2aV1TaskToPig(cur).status ?? nextState);
        if (nextState !== state || nextPigStatus !== pigStatus || terminal.has(nextState)) {
          state = nextState;
          pigStatus = nextPigStatus;
          yield {
            jsonrpc: '2.0',
            id,
            result: {
              statusUpdate: {
                taskId,
                ...(cur.contextId ? { contextId: cur.contextId } : {}),
                status: cur.status,
                ...(pigStatusOverrideMetadata(cur.status, cur.metadata) ? { metadata: pigStatusOverrideMetadata(cur.status, cur.metadata) } : {}),
              },
            },
          };
        }
      }
    }
  }

  private async fetchWorkflowTask(taskId: string): Promise<any | undefined> {
    if (!this.workflow || typeof this.workflow.getTask !== 'function') return undefined;
    try {
      return (await this.workflow.getTask(taskId)) ?? undefined;
    } catch {
      return undefined;
    }
  }

  async handleRequest(request: JsonRpcRequest, opts?: { caller?: unknown }): Promise<JsonRpcResponse> {
    const id = request && request.id !== undefined ? request.id : null;
    const caller = opts && 'caller' in opts ? opts.caller : this.defaultCaller;

    if (!request || typeof request !== 'object' || request.jsonrpc !== '2.0' || typeof request.method !== 'string') {
      return { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid JSON-RPC 2.0 Request' } };
    }

    try {
      switch (request.method) {
        case 'message/send': {
          const result = await this.handleMessageSend(request.params ?? {}, caller);
          return { jsonrpc: '2.0', id, result };
        }
        case 'tasks/get': {
          const params = request.params ?? {};
          const taskId = params.id ?? params.taskId;
          if (typeof taskId !== 'string' || !taskId) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tasks/get requires params.id (taskId)' } };
          }
          const fromWorkflow = await this.fetchWorkflowTask(taskId);
          if (fromWorkflow && typeof fromWorkflow === 'object') {
            const a2a = taskToA2A(fromWorkflow);
            this.taskCache.set(a2a.id, a2a);
            return { jsonrpc: '2.0', id, result: a2a };
          }
          const cached = this.taskCache.get(taskId);
          if (cached) return { jsonrpc: '2.0', id, result: cached };
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: `Task not found: ${taskId}`, data: { code: 'PIG_NOT_FOUND', taskId } },
          };
        }
        case 'tasks/cancel': {
          const params = request.params ?? {};
          const taskId = params.id ?? params.taskId;
          if (typeof taskId !== 'string' || !taskId) {
            return { jsonrpc: '2.0', id, error: { code: -32602, message: 'tasks/cancel requires params.id (taskId)' } };
          }

          let cancelledPig: any;
          // Real WorkflowEngine exposes cancel(taskId, opts); keep cancelTask fallback for legacy adapters.
          const cancelFn = typeof this.workflow?.cancel === 'function'
            ? this.workflow.cancel.bind(this.workflow)
            : typeof this.workflow?.cancelTask === 'function'
              ? this.workflow.cancelTask.bind(this.workflow)
              : null;
          if (cancelFn) {
            try {
              cancelledPig = await cancelFn(taskId);
            } catch (err) {
              const cached = this.taskCache.get(taskId);
              if (!cached) throw err;
            }
          }
          if (cancelledPig && typeof cancelledPig === 'object') {
            const a2a = taskToA2A(cancelledPig);
            // A2A cancellation result should reflect canceled state when workflow only signals acceptance
            if (!['canceled', 'completed', 'failed', 'rejected'].includes(a2a.status.state)) {
              a2a.status = { ...a2a.status, state: 'canceled' };
            }
            this.taskCache.set(a2a.id, a2a);
            return { jsonrpc: '2.0', id, result: a2a };
          }

          const refreshed = await this.fetchWorkflowTask(taskId);
          if (refreshed && typeof refreshed === 'object') {
            const a2a = taskToA2A(refreshed);
            if (cancelledPig === true && a2a.status.state !== 'canceled') a2a.status = { ...a2a.status, state: 'canceled' };
            this.taskCache.set(a2a.id, a2a);
            return { jsonrpc: '2.0', id, result: a2a };
          }

          const cached = this.taskCache.get(taskId);
          if (cached) {
            if (['completed', 'failed', 'canceled', 'rejected'].includes(cached.status.state)) {
              return {
                jsonrpc: '2.0',
                id,
                error: { code: -32002, message: `Task is already in terminal state: ${cached.status.state}` },
              };
            }
            const updated: A2ATask = { ...cached, status: { ...cached.status, state: 'canceled' } };
            this.taskCache.set(taskId, updated);
            return { jsonrpc: '2.0', id, result: updated };
          }

          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32001, message: `Task not found: ${taskId}`, data: { code: 'PIG_NOT_FOUND', taskId } },
          };
        }
        default:
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Method not found: ${request.method}` },
          };
      }
    } catch (err) {
      if (err instanceof PigException) {
        return {
          jsonrpc: '2.0',
          id,
          error: { code: pigCodeToJsonRpcCode(err.code), message: err.message, data: err.toPigError() },
        };
      }
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: safeErrorMessage(err) },
      };
    }
  }

  private async handleMessageSend(params: Record<string, any>, caller?: unknown): Promise<A2ATask> {
    const message = params.message ?? params;
    const text = extractTextFromMessage(message) || (typeof params.goal === 'string' ? params.goal : '');
    const contextId: string | undefined =
      params.contextId ?? message?.contextId ?? params.sessionId ?? message?.sessionId;
    const requestedTaskId: string | undefined =
      params.taskId ?? message?.taskId ?? (typeof message?.id === 'string' ? message.id : undefined);
    const metadata: Record<string, unknown> = {
      ...(message?.metadata && typeof message.metadata === 'object' ? message.metadata : {}),
      ...(params.metadata && typeof params.metadata === 'object' ? params.metadata : {}),
    };
    const capabilityId: string | undefined =
      typeof params.capabilityId === 'string'
        ? params.capabilityId
        : typeof metadata.capabilityId === 'string'
          ? metadata.capabilityId
          : undefined;

    // Follow-up message on an existing task: never re-INSERT (PK conflict); resume paused tasks or return live state.
    if (requestedTaskId) {
      const existing = await this.fetchWorkflowTask(requestedTaskId);
      if (existing && typeof existing === 'object') {
        const boundSession = existing.sessionId ?? existing.contextId ?? existing.context?.sessionId;
        if (contextId && boundSession && String(boundSession) !== String(contextId)) {
          throw new PigException(
            'PIG_INVALID_ARGUMENT',
            `contextId (${contextId}) does not match session bound to task ${requestedTaskId} (${String(boundSession)})`,
            { retryable: false },
          );
        }
        const status = String(existing.status ?? '');
        const isPaused = status.startsWith('paused') || status === 'input-required' || status === 'auth-required';
        if (isPaused && this.workflow && typeof this.workflow.resumeTask === 'function') {
          const interruptId = params.interruptId ?? message?.interruptId ?? existing.context?.interruptId ?? existing.interruptId;
          const resumeOpts: Record<string, any> = {};
          if (interruptId !== undefined) resumeOpts.interruptId = interruptId;
          if (params.userDecision !== undefined) resumeOpts.userDecision = String(params.userDecision);
          if (params.permitTicket !== undefined) resumeOpts.permitTicket = params.permitTicket;
          const extraInput = params.input && typeof params.input === 'object' ? params.input : {};
          if (Object.keys(extraInput).length > 0 || text) resumeOpts.params = { ...extraInput, ...(text ? { text, message: text } : {}) };
          if (caller !== undefined) resumeOpts.caller = caller;
          await this.workflow.resumeTask(requestedTaskId, resumeOpts);
        }
        const refreshed = (await this.fetchWorkflowTask(requestedTaskId)) ?? existing;
        const pigTask: Record<string, any> = { ...refreshed };
        if (!pigTask.taskId && !pigTask.id) pigTask.taskId = requestedTaskId;
        if (!pigTask.sessionId && !pigTask.contextId && contextId) pigTask.sessionId = contextId;
        const a2a = taskToA2A(pigTask);
        this.taskCache.set(a2a.id, a2a);
        return a2a;
      }
    }

    let pigTask: Record<string, any>;

    if (capabilityId && this.gateway && typeof this.gateway.invoke === 'function') {
      const input =
        params.input && typeof params.input === 'object' && !Array.isArray(params.input)
          ? { ...params.input, text: (params.input as Record<string, unknown>).text ?? text }
          : { text, parts: Array.isArray(message?.parts) ? message.parts : [{ kind: 'text', text }], input: params.input };
      const out = await this.gateway.invoke(capabilityId, input, {
        contextId,
        taskId: requestedTaskId,
        ...(caller !== undefined ? { caller } : {}),
      });
      const taskId = (out && typeof out === 'object' && out.taskId) || requestedTaskId || `task_${randomUUID()}`;
      const status =
        out && typeof out === 'object' && typeof out.status === 'string'
          ? out.status
          : out && typeof out === 'object' && out.ok === false
            ? 'failed'
            : 'succeeded';
      const resultText =
        typeof out === 'string'
          ? out
          : out && typeof out.text === 'string'
            ? out.text
            : out && typeof out.output === 'string'
              ? out.output
              : undefined;

      pigTask = {
        taskId: String(taskId),
        sessionId: contextId,
        status,
        goal: text,
        metadata: { ...metadata, capabilityId },
      };
      if (resultText !== undefined || out !== undefined) {
        pigTask.artifacts = [
          {
            artifactId: `art_${taskId}_result`,
            name: 'result',
            parts: [{ kind: 'text', text: resultText ?? JSON.stringify(out ?? null) }],
          },
        ];
      }
    } else if (Array.isArray(params.dag) && params.dag.length > 0 && this.workflow && typeof this.workflow.createTask === 'function') {
      // Explicit DAG supplied by the caller: create and run real workflow steps (never an empty DAG).
      const created = await this.workflow.createTask({
        goal: text || 'A2A DAG task',
        dag: params.dag,
        ...(requestedTaskId ? { taskId: requestedTaskId } : {}),
        input: params.input !== undefined ? params.input : { text },
      });
      const taskId = typeof created === 'string' ? created : String(created?.taskId ?? requestedTaskId ?? `task_${randomUUID()}`);
      if (params.run !== false && typeof this.workflow.executeTask === 'function') {
        await this.workflow.executeTask(taskId, caller !== undefined ? { caller } : {});
      }
      const latest = (await this.fetchWorkflowTask(taskId)) ?? { taskId, status: 'queued' };
      pigTask = { ...latest, taskId: latest.taskId || taskId };
      if (!pigTask.sessionId && !pigTask.contextId && contextId) pigTask.sessionId = contextId;
      if (!pigTask.status) pigTask.status = 'queued';
    } else if (this.agent && typeof this.agent.runTask === 'function' && text) {
      // Goal-oriented message without capabilityId: execute through the real Agent loop (no fake empty DAG).
      const out = await this.agent.runTask({
        goal: text,
        ...(contextId ? { sessionId: contextId } : {}),
        ...(caller !== undefined ? { caller } : {}),
      });
      const sessionId = (out && typeof out.sessionId === 'string' ? out.sessionId : undefined) ?? contextId;
      const taskId = requestedTaskId || (out && typeof out.taskId === 'string' ? out.taskId : undefined) || sessionId || `task_${randomUUID()}`;
      const answer = out && typeof out.answer === 'string' ? out.answer : JSON.stringify(out ?? null);
      pigTask = {
        taskId: String(taskId),
        ...(sessionId ? { sessionId } : {}),
        status: (out && typeof out.status === 'string' ? out.status : undefined) || 'succeeded',
        goal: text,
        metadata: { ...metadata, execution: 'agent' },
        artifacts: [
          {
            artifactId: `art_${String(taskId)}_result`,
            name: 'result',
            parts: [{ kind: 'text', text: answer }],
          },
        ],
      };
    } else if (this.workflow && typeof this.workflow.submitTask === 'function') {
      // Explicit external workflow adapter implementing submitTask (must handle real goal -> DAG/planning itself).
      const def = {
        goal: text,
        ...(requestedTaskId ? { taskId: requestedTaskId } : {}),
        ...(contextId ? { sessionId: contextId } : {}),
        input: params.input !== undefined ? params.input : { text, message: params.message },
        metadata,
      };
      const created = await this.workflow.submitTask(def);
      const taskId = typeof created === 'string' ? created : String(created?.taskId ?? created?.id ?? requestedTaskId ?? `task_${randomUUID()}`);
      const latest = (await this.fetchWorkflowTask(taskId)) ?? created;
      if (latest && typeof latest === 'object') {
        pigTask = { ...latest, taskId: latest.taskId || taskId };
        if (!pigTask.sessionId && !pigTask.contextId && contextId) pigTask.sessionId = contextId;
        if (!pigTask.status) pigTask.status = 'queued';
      } else {
        pigTask = { taskId, ...(contextId ? { sessionId: contextId } : {}), status: 'queued', goal: text, metadata };
      }
    } else if (this.workflow) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        'message/send without capabilityId requires a non-empty params.dag, an agent runtime, or workflow.submitTask; refusing to create a 0-step empty DAG task',
        { retryable: false },
      );
    } else if (this.gateway && typeof this.gateway.invoke === 'function' && text) {
      throw new PigException(
        'PIG_INVALID_ARGUMENT',
        'message/send with gateway-only adapter requires params.capabilityId',
        { retryable: false },
      );
    } else {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'A2A adapter has neither workflow nor gateway configured', {
        retryable: false,
      });
    }

    // Validate consistency through the canonical converter before caching.
    const a2a = taskToA2A(pigTask);
    this.taskCache.set(a2a.id, a2a);
    return a2a;
  }

  /** Expose cached A2A task or convert a stored PIG task for inspection. */
  getCachedTask(taskId: string): A2ATask | undefined {
    return this.taskCache.get(taskId);
  }

  static convertToPigTask(a2a: A2ATask) {
    return a2aToPigTask(a2a);
  }
}
