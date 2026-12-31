import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { requiredScopeForRequest } from '../packages/runtime/src/ecosystem-api.js';
import { startMockOpenAiServer } from '../packages/runtime/src/mock-openai.js';

const EXT_ORIGIN = 'chrome-extension://abcdefghijklmnopqrstuvwxyzabcdef';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

function startFakeExtension(
  bridgeUrl: string,
  binding: { bindingId: string; localToken: string; tabId: number; origin: string },
  makeResult: (op: { opId: string; expectedOrigin: string }) => { ok?: boolean; result?: Record<string, unknown>; error?: string },
) {
  let stopped = false;
  let busy = false;
  let delivered = 0;
  const timer = setInterval(async () => {
    if (stopped || busy) return;
    busy = true;
    try {
      const pr = await fetch(`${bridgeUrl}/tab-bridge/poll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: EXT_ORIGIN },
        body: JSON.stringify({ ...binding, limit: 5 }),
      });
      const pj: any = await pr.json();
      if (pj?.ok && Array.isArray(pj.ops)) {
        for (const op of pj.ops) {
          const out = makeResult(op);
          const rr = await fetch(`${bridgeUrl}/tab-bridge/result`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', origin: EXT_ORIGIN },
            body: JSON.stringify({
              bindingId: binding.bindingId,
              localToken: binding.localToken,
              tabId: binding.tabId,
              origin: binding.origin,
              opId: op.opId,
              ok: out.ok !== false,
              ...(out.result !== undefined ? { result: out.result } : {}),
              ...(out.error !== undefined ? { error: out.error } : {}),
            }),
          });
          if (rr.status === 200) delivered++;
        }
      }
    } catch { /* bridge stopped or revoked */ } finally {
      busy = false;
    }
  }, 25);
  cleanups.push(async () => { stopped = true; clearInterval(timer); });
  return { stop: () => { stopped = true; clearInterval(timer); }, delivered: () => delivered };
}

async function postJson(base: string, pathName: string, body: Record<string, unknown>) {
  const res = await fetch(`${base}${pathName}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  let json: any;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  return { status: res.status, json, text };
}

describe('F-21 runtime-managed BrowserTabBridgeHost + F-22 S04 HTTP JSON tab bridge via Policy gateway', () => {
  it('manages bridge lifecycle/grants/status/revoke via main HTTP with admin scope and enforces Policy gateway + CSRF/cookie guards', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tb-mgr-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const origAuthorize = (rt.policy as any).authorize.bind(rt.policy);
    const authorizedActions: string[] = [];
    (rt.policy as any).authorize = (...args: any[]) => {
      const reqObj = args[0] || {};
      authorizedActions.push(String(reqObj.action || reqObj.capabilityId || ''));
      return origAuthorize(...args);
    };
    cleanups.push(async () => { try { (rt.policy as any).authorize = origAuthorize; } catch {} });

    // All management endpoints (including GET status revealing shared tab origins) require admin scope
    expect(requiredScopeForRequest('GET', '/v1/browser/tab-bridge')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/browser/tab-bridge/start')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/browser/tab-bridge/grants')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/browser/tab-bridge/revoke')).toBe('admin');
    expect(requiredScopeForRequest('POST', '/v1/browser/tab-bridge/stop')).toBe('admin');

    const st0 = await (await fetch(`${srv.url}/v1/browser/tab-bridge`)).json() as any;
    expect(st0.ok).toBe(true);
    expect(st0.active).toBe(false);

    // Grant before start -> 409 precondition failed, never auto-starts or fakes a grant
    const earlyGrant = await postJson(srv.url, '/v1/browser/tab-bridge/grants', { tabId: 1, origin: 'http://127.0.0.1:3000' });
    expect(earlyGrant.status).toBe(409);

    const startRes = await postJson(srv.url, '/v1/browser/tab-bridge/start', {
      allowedDomains: ['127.0.0.1'],
      port: 0,
      allowedExtensionOrigins: [EXT_ORIGIN],
    });
    expect(startRes.status).toBe(200);
    expect(startRes.json.active).toBe(true);
    expect(startRes.json.capabilityRegistered).toBe(true);
    expect(startRes.json.port).toBeGreaterThan(0);
    expect(startRes.json.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(startRes.text).not.toContain('adminToken');
    const bridgeUrl = startRes.json.url as string;

    // Non-allowlisted domain grant -> 403
    const badOrigin = await postJson(srv.url, '/v1/browser/tab-bridge/grants', { tabId: 1, origin: 'https://evil.example.com' });
    expect(badOrigin.status).toBe(403);

    // Wildcard or empty allowlist on start rejected
    const badStart = await postJson(srv.url, '/v1/browser/tab-bridge/start', { allowedDomains: ['*'] });
    expect(badStart.status).toBeGreaterThanOrEqual(400);
    // Previous active bridge must remain healthy after a rejected replacement start
    expect(rt.getBrowserTabBridgeStatus().active).toBe(true);

    const pageOrigin = 'http://127.0.0.1:43127';
    const grantRes = await postJson(srv.url, '/v1/browser/tab-bridge/grants', { tabId: 7, origin: pageOrigin, ttlMs: 120_000 });
    expect(grantRes.status).toBe(200);
    expect(grantRes.json.bindingId).toMatch(/^tb_/);
    expect(typeof grantRes.json.localToken).toBe('string');
    expect(grantRes.json.bridgeUrl).toBe(bridgeUrl);
    const { bindingId, localToken } = grantRes.json;

    const statusRes = await (await fetch(`${srv.url}/v1/browser/tab-bridge`)).text();
    expect(statusRes).not.toContain(localToken);
    expect(statusRes).not.toContain('"localToken"');
    const st1 = JSON.parse(statusRes);
    expect(st1.bindings.length).toBe(1);
    expect(st1.bindings[0]).toMatchObject({ bindingId, tabId: 7, origin: pageOrigin });

    // Descriptor preserves read_only + untrusted markers
    const desc = rt.capabilities.list().find((c: any) => c.capabilityId === 'browser.tab.read_shared_text') as any;
    expect(desc).toBeTruthy();
    expect(desc.riskClass).toBe('read_only');
    expect(desc.untrustedContent).toBe(true);

    // Normal read through gateway -> Policy consulted + simulated extension answers over bridge loopback HTTP
    const ext = startFakeExtension(bridgeUrl, { bindingId, localToken, tabId: 7, origin: pageOrigin }, () => ({
      result: { url: `${pageOrigin}/notes`, title: 'Physics Notes', text: 'GATEWAY_TAB_DOM_MARKER_4421 phase space density' },
    }));
    const readOut: any = await rt.gateway.invoke('browser.tab.read_shared_text', { bindingId, localToken });
    expect(String(readOut.text)).toContain('GATEWAY_TAB_DOM_MARKER_4421');
    expect(readOut.paramsContainUntrusted).toBe(true);
    expect(authorizedActions.filter((a) => a === 'browser.tab.read_shared_text').length).toBeGreaterThanOrEqual(1);
    for (let i = 0; i < 100 && ext.delivered() < 1; i++) await new Promise((r) => setTimeout(r, 20));
    expect(ext.delivered()).toBe(1);

    // Cross-web-Origin CSRF guard on bridge loopback server: non chrome-extension Origin rejected with 403
    const csrfRes = await fetch(`${bridgeUrl}/tab-bridge/poll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: 'https://malicious-web.example.com' },
      body: JSON.stringify({ bindingId, localToken, tabId: 7, origin: pageOrigin }),
    });
    expect(csrfRes.status).toBe(403);

    // Cookie field in extension result is explicitly rejected and pending gateway read rejects with PIG_FORBIDDEN
    ext.stop();
    const cookieExt = startFakeExtension(bridgeUrl, { bindingId, localToken, tabId: 7, origin: pageOrigin }, () => ({
      result: { url: `${pageOrigin}/notes`, text: 'x', cookies: ['session=secret'] },
    }));
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', { bindingId, localToken })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    cookieExt.stop();

    // Revoke via main HTTP -> binding gone and further gateway reads rejected
    const rev = await postJson(srv.url, '/v1/browser/tab-bridge/revoke', { bindingId });
    expect(rev.json).toMatchObject({ ok: true, revoked: true });
    await expect(rt.gateway.invoke('browser.tab.read_shared_text', { bindingId, localToken })).rejects.toBeTruthy();

    // Stop via main HTTP -> loopback bridge server closed, capability unregistered
    const stopRes = await postJson(srv.url, '/v1/browser/tab-bridge/stop', {});
    expect(stopRes.json).toMatchObject({ ok: true, stopped: true, active: false });
    expect(rt.getBrowserTabBridgeStatus().active).toBe(false);
    expect(rt.capabilities.list().filter((c: any) => c.capabilityId === 'browser.tab.read_shared_text').length).toBe(0);
    await expect(fetch(`${bridgeUrl}/tab-bridge/poll`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}',
    })).rejects.toBeTruthy();
  }, 90_000);

  it('S04 runs over main HTTP /v1/scenarios/bridge with pure JSON useRuntimeTabBridge through Policy gateway, never persists localToken, and fails honest partial when bridge stopped', async () => {
    const marker = 'BEC_TAB_RUNTIME_MARKER_5529';
    const mockLlm = await startMockOpenAiServer({
      port: 0,
      replyFn: (body: any) => {
        const text = JSON.stringify(body?.messages || []);
        return text.includes(marker) ? 'MOCK_LLM_CONFIRMED_RUNTIME_TAB_CONTEXT' : 'MOCK_LLM_NO_TAB_CONTEXT_SEEN';
      },
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tb-s04-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => {
      await rt.stop();
      try { await mockLlm.close(); } catch {}
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    });
    await rt.start();
    const mockUrl = (mockLlm as any).url || (mockLlm as any).baseUrl;
    (rt.provider as any).addProvider({
      providerId: 's04-tab-mock-llm',
      type: 'openai-compatible',
      baseUrl: mockUrl,
      models: ['mock-model'],
      defaultModel: 'mock-model',
    });
    (rt.provider as any).setDefaultModel?.('s04-tab-mock-llm', 'mock-model');

    const srv = await rt.startHttpServer(0, '127.0.0.1');
    const origAuthorize = (rt.policy as any).authorize.bind(rt.policy);
    const authorizedActions: string[] = [];
    (rt.policy as any).authorize = (...args: any[]) => {
      const reqObj = args[0] || {};
      authorizedActions.push(String(reqObj.action || reqObj.capabilityId || ''));
      return origAuthorize(...args);
    };
    cleanups.push(async () => { try { (rt.policy as any).authorize = origAuthorize; } catch {} });

    const startRes = await postJson(srv.url, '/v1/browser/tab-bridge/start', { allowedDomains: ['127.0.0.1'] });
    expect(startRes.status).toBe(200);
    const pageOrigin = 'http://127.0.0.1:43888';
    const grantRes = await postJson(srv.url, '/v1/browser/tab-bridge/grants', { tabId: 99, origin: pageOrigin });
    const { bindingId, localToken, bridgeUrl } = grantRes.json;
    const ext = startFakeExtension(bridgeUrl, { bindingId, localToken, tabId: 99, origin: pageOrigin }, () => ({
      result: { url: `${pageOrigin}/condensate`, title: 'Condensate Tab', text: `${marker} n lambda_th^3 = 2.612` },
    }));

    // Pure JSON input via real HTTP route (no JS object/function can cross HTTP boundary)
    const run1 = await postJson(srv.url, '/v1/scenarios/bridge', {
      scenarioId: 4,
      input: { question: '玻色爱因斯坦凝聚临界温度与相空间密度判据', useRuntimeTabBridge: true, bindingId, localToken },
      autoEnsurePlugins: false,
    });
    expect(run1.status).toBe(200);
    expect(run1.json.status).toBe('succeeded');
    expect(authorizedActions).toContain('browser.tab.read_shared_text');
    expect(mockLlm.receivedRequests.some((r: any) => JSON.stringify(r.body || r).includes(marker))).toBe(true);

    const traceLine = (run1.json.steps as any[]).find((s) => String(s.capabilityId || '').includes('browserContext'));
    expect(traceLine?.status).toBe('succeeded');
    expect(String(traceLine?.outputSummary || '')).toContain('MOCK_LLM_CONFIRMED_RUNTIME_TAB_CONTEXT');
    expect(run1.text).not.toContain('"chatGptWebUsed":true');

    // localToken never leaks into HTTP response, step traces, SQLite summary/trace_json, or DataCore archive markdown
    expect(run1.text).not.toContain(localToken);
    const archived1 = rt.data.readObject(run1.json.resultObjectRef!).data.toString('utf8');
    expect(archived1).not.toContain(localToken);
    const rows = (rt as any).scenarioBridge.getDb().raw
      .prepare('SELECT summary, trace_json FROM scenario_bridge_runs WHERE run_id = ?')
      .get(run1.json.runId) as { summary: string; trace_json: string };
    expect(rows.summary + rows.trace_json).not.toContain(localToken);

    // Stop runtime bridge via main HTTP -> S04 with useRuntimeTabBridge honestly returns partial, never fake DOM text
    await postJson(srv.url, '/v1/browser/tab-bridge/stop', {});
    const run2 = await postJson(srv.url, '/v1/scenarios/bridge', {
      scenarioId: 4,
      input: { question: '桥停止后的降级行为核对', useRuntimeTabBridge: true, bindingId, localToken },
      autoEnsurePlugins: false,
    });
    expect(run2.status).toBe(200);
    expect(run2.json.status).toBe('partial');
    expect(run2.json.matrixAcceptance?.matrixReady).toBe(false);
    const failStep = (run2.json.steps as any[]).find((s) => s.capabilityId === 'internal:browser.context_read_failed');
    expect(failStep?.status).toBe('partial');
    expect(String(failStep?.outputSummary || '')).toContain('runtime_browser_tab_bridge_not_started');
    expect(String(failStep?.error || '')).toContain('PIG_PRECONDITION_FAILED');
    expect(run2.text).not.toContain(localToken);
  }, 120_000);
});
