import { PigException, toPigException } from '@pig/contract';
import { detectExplicitAgentMention, isAgentTaskPrompt } from './external-agent/bridge.js';

export interface PetRouteDecision {
  route: 'external' | 'chat';
  agentId?: string;
  prompt: string;
  targetMobile?: boolean;
  reason?: 'explicit_mode' | 'explicit_mention' | 'task_intent';
}

export function decidePetChatRoute(body: Record<string, any>, message: string): PetRouteDecision {
  const mode = typeof body.mode === 'string' ? body.mode : '';
  if (mode === 'chat') return { route: 'chat', prompt: message };
  if (mode === 'external_agent') {
    return { route: 'external', ...(body.agentId ? { agentId: String(body.agentId) } : {}), prompt: message, reason: 'explicit_mode' };
  }
  if (body.externalAgent === true || (body.agentId && mode !== 'agent' && mode !== 'plan' && mode !== 'decompose')) {
    return { route: 'external', agentId: String(body.agentId || 'auto'), prompt: message, reason: 'explicit_mode' };
  }
  const targetMobile = body.targetMobile === true || /(在手机上|用手机(?:本地)?|手机本地|手机\s*Termux|Termux\s*里|手机上\s*dsh)/i.test(message);
  const mention = detectExplicitAgentMention(message);
  if (mention) return { route: 'external', agentId: mention.agentId, prompt: mention.cleanedPrompt, ...(targetMobile ? { targetMobile: true } : {}), reason: 'explicit_mention' };
  if (targetMobile && (isAgentTaskPrompt(message) || message.length >= 6)) {
    return { route: 'external', ...(body.agentId ? { agentId: String(body.agentId) } : {}), prompt: message, targetMobile: true, reason: 'task_intent' };
  }
  if (isAgentTaskPrompt(message)) {
    return { route: 'external', ...(body.agentId ? { agentId: String(body.agentId) } : {}), prompt: message, ...(body.targetNodeId ? { targetMobile: false } : {}), reason: 'task_intent' };
  }
  return { route: 'chat', prompt: message };
}

const sessionStore = new WeakMap<object, Map<string, string>>();

function sessionMapFor(rt: object): Map<string, string> {
  let m = sessionStore.get(rt);
  if (!m) { m = new Map(); sessionStore.set(rt, m); }
  return m;
}

export async function runExternalPetTurn(
  runtime: Record<string, any>,
  body: Record<string, any>,
  decision: PetRouteDecision,
  caller: Record<string, any>,
): Promise<Record<string, any>> {
  const prompt = decision.prompt.trim() || body.message || body.text || '';
  const agentKey = decision.agentId || 'auto';
  const threadIdInput = body.threadId ? String(body.threadId) : undefined;
  const sMap = sessionMapFor(runtime);
  const sessionKey = `${threadIdInput || 'new'}:${agentKey}:${body.cwd ? String(body.cwd) : ''}`;
  const savedSessionId = sMap.get(sessionKey);
  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs || 180_000), 5_000), 900_000);
  const allowWrite = body.allowWrite === true;

  let threadId = threadIdInput || '';
  const chatSvc = runtime.chat;
  const recordMessages = (answerText: string) => {
    if (!chatSvc) return;
    try {
      if (!threadId) {
        const created = chatSvc.createThread({
          ...(body.personaId ? { personaId: body.personaId } : {}),
          title: prompt.slice(0, 24),
        });
        threadId = String(created || '');
      }
      chatSvc.appendMessage({ threadId, role: 'user', content: prompt });
      chatSvc.appendMessage({ threadId, role: 'assistant', content: answerText });
    } catch { /* thread history persistence best effort */ }
  };

  let targetNodeId: string | undefined = body.targetNodeId ? String(body.targetNodeId) : undefined;
  if (!targetNodeId && decision.targetMobile) {
    targetNodeId = findOnlineMobileNodeId(runtime);
    if (!targetNodeId || targetNodeId === runtime.nodeId) {
      const answer = '当前没有在线的远端手机执行节点（手机 PIG Node 未连接或未注册能力）。本次没有在电脑上代替执行；请先把手机节点连入网格后再试。';
      recordMessages(answer);
      return { ok: false, mode: 'external_agent', status: 'mobile_unavailable', executed: false, targetNodeId: null, ...(threadId ? { threadId } : {}), answer, offline: false };
    }
  }

  try {
    const invokePromise = runtime.gateway.invoke('agent.external.invoke', {
      prompt,
      ...(decision.agentId && decision.agentId !== 'auto' ? { agentId: decision.agentId } : {}),
      ...(body.cwd ? { cwd: String(body.cwd) } : {}),
      ...(savedSessionId ? { sessionId: savedSessionId } : {}),
      allowWrite,
      timeoutMs,
    }, {
      caller,
      timeoutMs: timeoutMs + 20_000,
      ...(targetNodeId ? { targetNodeId } : {}),
      ...(body.permitTicket ? { permitTicket: body.permitTicket } : {}),
    });
    const r: any = await invokePromise;
    if (r?.sessionId && threadId) sMap.set(sessionKey, String(r.sessionId));
    const label = String(r?.label || r?.agentId || agentKey);
    recordMessages(r.answer);
    runtime.display?.emitUiEvent?.('pet.bubble', { text: String(r.answer || '').slice(0, 120), durationMs: 7000 });
    return {
      ok: true,
      mode: 'external_agent',
      executed: true,
      agentId: r.agentId,
      agentLabel: label,
      channel: r.channel,
      ...(r.sessionId ? { sessionId: r.sessionId } : {}),
      ...(threadId ? { threadId } : {}),
      answer: r.answer,
      allowWrite: r.allowWrite,
      durationMs: r.durationMs,
      ...(targetNodeId ? { executedOnNodeId: targetNodeId } : {}),
      offline: false,
    };
  } catch (e) {
    const pe: PigException = e instanceof PigException ? e : toPigException(e);
    const details: any = pe.details || {};
    if (details.decision === 'require_approval') {
      const answer = `这个外部智能体写操作请求被当前策略要求先取得 Permit 授权（本次未执行）。请确认参数范围并签发对应 permitTicket 后重试，或在设置中调整授权策略。\n\n申请内容：${details.permissionRequest?.summary || '外部智能体写权限'}`;
      recordMessages(answer);
      return {
        ok: true, mode: 'external_agent', status: 'require_approval', executed: false, agentId: decision.agentId,
        ...(threadId ? { threadId } : {}), answer,
        ...(details.permissionRequest ? { permissionRequest: details.permissionRequest } : {}),
        offline: false,
      };
    }
    const answer = `外部智能体调用未完成（未确认执行）：${pe.message}`;
    recordMessages(answer);
    return {
      ok: false,
      mode: 'external_agent',
      status: 'failed',
      executed: false,
      agentId: decision.agentId,
      error: pe.code,
      ...(threadId ? { threadId } : {}),
      answer,
      offline: false,
    };
  }
}

function findOnlineMobileNodeId(runtime: Record<string, any>): string | undefined {
  const localId = String(runtime.nodeId || '');
  try {
    const capReg = runtime.capabilities;
    const map = capReg?.byNode as Map<string, Map<string, any>> | undefined;
    if (map && typeof map.forEach === 'function') {
      for (const [nid] of map) {
        if (nid && nid !== localId && capReg.resolveExact?.('agent.external.invoke', nid)) return nid;
      }
    }
  } catch { /* registry layout differs */ }
  return undefined;
}
