import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { ProviderCore } from '@pig/provider-core';
import { WorkflowEngine } from '@pig/workflow-core';
import type { FaultInjectionEvidence } from './matrix-acceptance.js';

export interface FaultProbeRunOptions {
  scenarioId: number;
  baseDir?: string;
}

/**
 * Real local fault-injection probes for offline degradation and workflow recovery.
 * - Injects WAN offline (`noteInternetOffline(true)`) on real ProviderCore and verifies zero WAN route dials + local fallback.
 * - Injects upstream HTTP 503 outage on a loopback HTTP server against real ProviderCore + WorkflowEngine `llm` steps:
 *   verifies paused_checkpoint without fabricating output, step-0 side effects NOT repeated while offline or on resume,
 *   and automatic successful resume after upstream recovery with succeeded non-idempotent steps skipped.
 * Never fabricates results; probes only report passed=true when all measured assertions hold.
 */
export async function runOfflineAndRecoveryFaultProbes(opts: FaultProbeRunOptions): Promise<{
  offlineDegradation: FaultInjectionEvidence;
  recovery: FaultInjectionEvidence;
}> {
  const scenarioId = Number(opts?.scenarioId);
  const tmp = fs.mkdtempSync(path.join(opts?.baseDir || os.tmpdir(), 'pig-fault-probe-'));
  let localHits = 0;
  let flakyHits = 0;
  let upstreamHealthy = true;
  const servers: http.Server[] = [];

  const handler = (req: http.IncomingMessage, res: http.ServerResponse): void => {
    const p = String(req.url || '');
    let body = '';
    req.on('data', (d) => { body += String(d); });
    req.on('end', () => {
      if (p.startsWith('/local/v1')) {
        localHits++;
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          model: 'm-local',
          choices: [{ message: { role: 'assistant', content: 'local-offline-reply' } }],
          usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 },
        }));
        return;
      }
      if (p.startsWith('/flaky/v1')) {
        flakyHits++;
        if (!upstreamHealthy) {
          res.statusCode = 503;
          res.setHeader('content-type', 'application/json');
          res.end(JSON.stringify({ error: { message: 'injected upstream outage 503' } }));
          return;
        }
        res.statusCode = 200;
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({
          model: 'm-flaky',
          choices: [{ message: { role: 'assistant', content: 'recovered-llm-answer' } }],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        }));
        return;
      }
      res.statusCode = 404;
      res.end('{}');
      void body;
    });
  };

  const srv = http.createServer(handler);
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', () => resolve()));
  const port = (srv.address() as AddressInfo).port;
  const loopbackBase = `http://127.0.0.1:${port}`;

  const closedCleanups: Array<() => void> = [];
  try {
    // ---------------- Probe A: Offline WAN isolation + local fallback ----------------
    let nonLoopbackFetchAttempts = 0;
    const countingFetch: typeof fetch = async (input: any, init?: any) => {
      const urlStr = typeof input === 'string' ? input : input instanceof URL ? input.toString() : String(input?.url || input);
      if (!urlStr.startsWith('http://127.0.0.1:')) nonLoopbackFetchAttempts++;
      return fetch(urlStr, init);
    };

    const offlinePc = new ProviderCore({
      usageDbPath: path.join(tmp, 'offline-usage.db'),
      circuitCooldownMs: 50,
      fetchFn: countingFetch,
      configs: [
        { providerId: 'probe_wan', type: 'openai-compatible', baseUrl: `${loopbackBase}/wan/v1`, models: ['m-wan'], defaultModel: 'm-wan', isOwned: false },
        { providerId: 'probe_local', type: 'openai-compatible', baseUrl: `${loopbackBase}/local/v1`, models: ['m-local'], defaultModel: 'm-local', isOwned: true },
      ],
    });
    closedCleanups.push(() => offlinePc.close());
    // Force WAN hostname to external non-loopback string so fetch counting sees real WAN routing decisions:
    // (loopbackBase above is loopback; use a separate WAN provider with non-loopback baseUrl for strict non-loopback dial counter)
    offlinePc.addProvider({ providerId: 'probe_wan_realhost', type: 'openai-compatible', baseUrl: 'https://wan-unreachable-probe.invalid/v1', models: ['m-wan-ext'], defaultModel: 'm-wan-ext', isOwned: false });

    offlinePc.noteInternetOffline(true);
    const offLocal = await offlinePc.complete({ modelId: 'm-local', preferOwned: false, messages: [{ role: 'user', content: 'offline test' }] });
    const offlineCheck1 = offLocal.content === 'local-offline-reply' && localHits === 1;

    // Requesting a WAN-only model while offline must fail cleanly with PIG_CAPABILITY_UNAVAILABLE and ZERO external fetch attempts.
    let offlineWanRejected = false;
    try {
      await offlinePc.complete({ modelId: 'm-wan-ext', providerId: 'probe_wan_realhost', messages: [{ role: 'user', content: 'wan only' }] });
    } catch (err) {
      offlineWanRejected = (err as { code?: string })?.code === 'PIG_CAPABILITY_UNAVAILABLE';
    }
    const offlineCheck2 = offlineWanRejected && nonLoopbackFetchAttempts === 0;

    offlinePc.clearInternetOfflineOverride();
    const afterClear = offlinePc.collectCandidates({ modelId: 'm-wan-ext', providerId: 'probe_wan_realhost', preferOwned: false });
    const offlineCheck3 = afterClear.length === 1 && afterClear[0].target.available === true;

    const offlineDegradation: FaultInjectionEvidence = {
      scenarioId,
      method: 'fault_injection',
      passed: offlineCheck1 && offlineCheck2 && offlineCheck3,
      verifiedAtMs: Date.now(),
      summary: `ProviderCore Internet-Offline 故障注入：本地回退内容=${offLocal.content}，离线期间外部域名 fetch 尝试=${nonLoopbackFetchAttempts}，清除离线后 WAN 候选可用=${offlineCheck3}（仅验证 Provider 层断外网降级，非整台物理机器拔网线）。`,
      checks: [
        { name: 'offline_local_fallback_serves_without_wan', ok: offlineCheck1, detail: `content=${offLocal.content}, localHits=${localHits}` },
        { name: 'offline_wan_only_request_refused_and_zero_wan_dials', ok: offlineCheck2, detail: `rejected=${offlineWanRejected}, nonLoopbackFetchAttempts=${nonLoopbackFetchAttempts}` },
        { name: 'offline_override_cleared_restores_wan_availability', ok: offlineCheck3, detail: `candidateAvailable=${afterClear[0]?.target.available}` },
      ],
    };

    // ---------------- Probe B: Upstream HTTP 503 outage + workflow checkpoint resume ----------------
    const wfPc = new ProviderCore({
      usageDbPath: path.join(tmp, 'wf-usage.db'),
      circuitCooldownMs: 50,
      fetchFn: fetch,
      configs: [
        { providerId: 'probe_flaky', type: 'openai-compatible', baseUrl: `${loopbackBase}/flaky/v1`, models: ['m-flaky'], defaultModel: 'm-flaky', isOwned: true },
      ],
    });
    closedCleanups.push(() => wfPc.close());

    let step0SideEffects = 0;
    const gateway = {
      async invoke(capabilityId: string): Promise<Record<string, unknown>> {
        if (capabilityId === 'probe.step0') {
          step0SideEffects++;
          return { text: 'step0-side-effect-done' };
        }
        return {};
      },
    };
    const wf = new WorkflowEngine({
      dbPath: path.join(tmp, 'probe-workflow.db'),
      nodeId: 'fault-probe-node',
      gateway: gateway as any,
      provider: wfPc as any,
    });
    closedCleanups.push(() => {
      try { wf.close(); } catch { /* ignore */ }
    });

    const taskId = String(wf.createTask({
      goal: 'fault injection recovery probe',
      dag: [
        { stepId: 'step0_local', kind: 'capability', capabilityId: 'probe.step0' },
        { stepId: 'step1_llm', kind: 'llm', input: 'summarize step0' },
      ] as any,
    }));

    upstreamHealthy = false; // inject real HTTP 503 outage
    const r1 = await wf.executeTask(taskId);
    const flakyAfterFirst = flakyHits;
    const recCheck1 = r1.status === 'paused_checkpoint' && step0SideEffects === 1;

    // Resume while upstream still broken: step0 must NOT re-run, still honest pause (no fabricated result)
    const r2 = await wf.resumeTask(taskId);
    // While upstream broken (or circuit breaker cooling down from the 503), workflow must stay paused and never repeat step0 side effects.
    const recCheck2 = r2.status === 'paused_checkpoint' && step0SideEffects === 1 && flakyHits >= flakyAfterFirst;

    // Recover upstream HTTP 200 and wait out short circuit cooldown, then resume
    upstreamHealthy = true;
    await new Promise((r) => setTimeout(r, 120));
    const r3 = await wf.resumeTask(taskId);
    const persisted = wf.getTask(taskId);
    const recCheck3 = r3.status === 'succeeded' && persisted.status === 'succeeded' && step0SideEffects === 1;

    const recovery: FaultInjectionEvidence = {
      scenarioId,
      method: 'fault_injection',
      passed: recCheck1 && recCheck2 && recCheck3,
      verifiedAtMs: Date.now(),
      summary: `WorkflowEngine + ProviderCore 上游 HTTP 503 故障注入与恢复：step0 外部副作用执行次数全程=${step0SideEffects}（未重复执行），503 期间状态=${r1.status}/${r2.status}，恢复 200 后=${r3.status}，flakyHits=${flakyHits}。`,
      checks: [
        { name: 'upstream_503_pauses_checkpoint_without_faking_output', ok: recCheck1, detail: `r1.status=${r1.status}, step0SideEffects=${step0SideEffects}` },
        { name: 'resume_while_broken_keeps_step0_side_effects_once', ok: recCheck2, detail: `r2.status=${r2.status}, step0SideEffects=${step0SideEffects}, flakyHits=${flakyHits}` },
        { name: 'recovery_resume_succeeds_and_skips_succeeded_step0', ok: recCheck3, detail: `r3.status=${r3.status}, persisted=${persisted.status}, step0SideEffects=${step0SideEffects}` },
      ],
    };

    return { offlineDegradation, recovery };
  } finally {
    for (const c of closedCleanups.reverse()) { try { c(); } catch { /* ignore */ } }
    for (const s of servers) {
      try { s.closeAllConnections?.(); s.close(); } catch { /* ignore */ }
    }
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}
