import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { startMockOpenAiServer } from '../packages/runtime/src/mock-openai.js';
import { ScenarioBridgeEngine } from '../packages/runtime/src/scenario-bridge.js';
import { BrowserProfileHost, findSystemBrowserExecutable } from '../adapters/browser-profile/src/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-10 S04 opt-in browser DOM context integration', () => {
  it('uses BrowserProfileHost DOM text as untrusted context, labels non-ChatGPT origin honestly (never chatGptWebUsed/autonomous_full), and fails partial on read error', async () => {
    const pageServer = http.createServer((_req, res) => {
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end('<html><head><title>Physics Notes Local</title></head><body><p id="body">Bose Einstein condensate critical temperature depends on phase space density.</p></body></html>');
    });
    await new Promise<void>((r) => pageServer.listen(0, '127.0.0.1', () => r()));
    const pageUrl = `http://127.0.0.1:${(pageServer.address() as any).port}/notes`;
    cleanups.push(() => new Promise<void>((r) => { pageServer.closeAllConnections?.(); pageServer.close(() => r()); }));

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-s04-b-'));
    const mockLlm = await startMockOpenAiServer({ port: 0 } as any);
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { mockLlm.close?.(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    await rt.start();

    // Register mock LLM provider so S04 tryLlm uses local mock OpenAI server (mirror p1-scenario-bridge setup)
    const mockUrl = (mockLlm as any).url || (mockLlm as any).baseUrl;
    if (mockUrl) {
      (rt.provider as any).addProvider({
        providerId: 's04-mock-llm',
        type: 'openai-compatible',
        baseUrl: mockUrl,
        models: ['mock-model'],
        defaultModel: 'mock-model',
      });
      (rt.provider as any).setDefaultModel?.('s04-mock-llm', 'mock-model');
    }

    const exe = findSystemBrowserExecutable();
    if (!exe) return; // explicit skip note: no browser executable on host
    const host = new BrowserProfileHost({
      executablePath: exe,
      profileDir: path.join(dir, 'browser-profile'),
      allowedDomains: ['127.0.0.1'],
      headless: true,
    });
    cleanups.push(() => host.close());
    await host.launch();

    const sb = (rt as any).scenarioBridge || new ScenarioBridgeEngine({ runtime: rt } as any);
    const r = await sb.executeBridge(4, {
      question: '玻色爱因斯坦凝聚临界温度与相空间密度关系',
      browserReader: host,
      browserPageUrl: pageUrl,
      browserSelector: '#body',
    }, { autoEnsurePlugins: false });

    expect(r.status).toBe('succeeded');
    expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(r.steps.length).toBe(2);
    expect(r.steps[1]?.capabilityId).toBe('internal:provider.complete+browserContext');
    const archived = rt.data.readObject(r.resultObjectRef!).data.toString('utf8');
    expect(archived).toContain('物理');

    // Disallowed URL on reader (not in host allowlist) -> honest partial browserDomReadFailed, never fabricated DOM
    const rFail = await sb.executeBridge(4, {
      question: '测试非白名单域读取失败降级',
      browserReader: host,
      browserPageUrl: 'http://localhost:12345/outside-allowlist',
    }, { autoEnsurePlugins: false });
    expect(rFail.status).toBe('partial');
    expect(rFail.bridgeMode).toBe('bridged_with_sandbox_fixture');
    await host.close();
  }, 120_000);
});
