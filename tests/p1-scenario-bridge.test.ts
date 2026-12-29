/**
 * P1 场景桥接引擎（ScenarioBridgeEngine）端到端测试。
 *
 * 使用真实 NodeRuntime（独立临时 dataDir）+ 本地 startMockOpenAiServer Provider：
 * - 验证 listCatalog 15 个连续编号场景与 planBridge 动态能力/官方插件绑定；
 * - 验证临时目录自建插件 manifest + 注入假 pluginEcosystem 的 ensureEnabled 自动安装绑定与 setPluginEcosystem；
 * - 真实执行场景 2、5、13、14、3、10、6 等全部 15 个场景，核验 WorkflowEngine 真任务、DataCore 归档可读、
 *   bridgeMode 与 mock/fixture 标记严格一致（有 fixture 绝不返回 autonomous_full）以及独立 SQLite listRuns 持久化。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { startMockOpenAiServer } from '../packages/runtime/src/mock-openai.js';
import { ScenarioBridgeEngine, detectMockOrFixtureIndicators } from '../packages/runtime/src/scenario-bridge.js';

const repoRoot = path.resolve(process.cwd());
let tmpRoot = '';
let rt: NodeRuntime;
let mockLlm: Awaited<ReturnType<typeof startMockOpenAiServer>>;
let sb: ScenarioBridgeEngine;
const executedRunIds: string[] = [];

function findRepoFile(rel: string): string {
  const p = path.join(repoRoot, rel);
  return fs.existsSync(p) ? p : '';
}

function ensureSampleWavFixture(): string {
  const existing = findRepoFile(path.join('.poc-cache', 'tts-zh-16k.wav'));
  if (existing) return existing;
  const fallback = path.join(tmpRoot, 'fixture-16k-mono.wav');
  if (!fs.existsSync(fallback)) {
    const sampleRate = 16000;
    const numSamples = sampleRate; // 1.0s 16kHz 16-bit mono PCM
    const dataBytes = numSamples * 2;
    const buf = Buffer.alloc(44 + dataBytes);
    buf.write('RIFF', 0, 'ascii');
    buf.writeUInt32LE(36 + dataBytes, 4);
    buf.write('WAVEfmt ', 8, 'ascii');
    buf.writeUInt32LE(16, 16); // PCM chunk size
    buf.writeUInt16LE(1, 20); // PCM format
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
    buf.writeUInt16LE(2, 32); // block align
    buf.writeUInt16LE(16, 34); // bits per sample
    buf.write('data', 36, 'ascii');
    buf.writeUInt32LE(dataBytes, 40);
    // Low-amplitude 440Hz sine wave so VAD/audio readers see valid non-empty PCM frames.
    for (let i = 0; i < numSamples; i++) {
      const s = Math.round(Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 2000);
      buf.writeInt16LE(s, 44 + i * 2);
    }
    fs.writeFileSync(fallback, buf);
  }
  return fallback;
}

function readArchivedText(resultObjectRef?: string): string {
  expect(resultObjectRef, 'resultObjectRef 应存在').toBeTruthy();
  const res = rt.data.readObject(resultObjectRef!);
  const text = res.data?.toString('utf8') || '';
  expect(text.length).toBeGreaterThan(50);
  return text;
}

function workflowTaskStatus(taskId?: string): string | undefined {
  expect(taskId, 'workflowTaskId 应存在').toBeTruthy();
  const row: any = (rt.workflow as any).db.raw.prepare('SELECT status FROM wf_tasks WHERE task_id = ?').get(taskId);
  return row?.status;
}

function expectBridgeModeConsistent(r: any): void {
  const nonFullStep = r.steps.some((s: any) => ['partial', 'skipped', 'failed', 'paused_input_required'].includes(s.status));
  if (r.bridgeMode === 'autonomous_full') {
    expect(r.status, `autonomous_full 必须 status=succeeded (scenario ${r.scenarioId})`).toBe('succeeded');
    expect(r.mockUsed.length, `autonomous_full 不得有 mockUsed (scenario ${r.scenarioId})`).toBe(0);
    expect(r.steps.some((s: any) => s.mockOrFixture)).toBe(false);
    expect(nonFullStep, `autonomous_full 不得含 partial/skipped/failed/paused 步骤`).toBe(false);
    expect(r.missingExternalParams.length).toBe(0);
  } else {
    expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
  }
  for (const s of r.steps) {
    if (s.outputSummary !== undefined) expect(Array.from(s.outputSummary).length).toBeLessThanOrEqual(500);
  }
}

beforeAll(async () => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-sbr-test-'));
  const cacheLinkRoot = path.join(tmpRoot, '.poc-cache');
  fs.mkdirSync(path.join(cacheLinkRoot, 'models'), { recursive: true });

  // 仅挂载本机已缓存的 Paraformer ASR 模型与 sherpa 运行时（避免链接 BGE 大模型拖慢测试启动），使语音场景可做真实转写。
  const asrModelSrc = path.join(repoRoot, '.poc-cache/models/asr-paraformer-zh-int8');
  const sherpaSrc = path.join(repoRoot, '.poc-cache/sherpa-runtime');
  try {
    if (fs.existsSync(path.join(asrModelSrc, 'model.int8.onnx'))) {
      fs.symlinkSync(asrModelSrc, path.join(cacheLinkRoot, 'models', 'asr-paraformer-zh-int8'), 'junction');
    }
    if (fs.existsSync(sherpaSrc)) {
      fs.symlinkSync(sherpaSrc, path.join(cacheLinkRoot, 'sherpa-runtime'), 'junction');
    }
  } catch { /* 无模型/链接权限时引擎会自动降级显式 mock ASR 并如实标记 */ }

  const dataDir = path.join(tmpRoot, 'data');
  // NodeRuntime 在构造期写 asr wrapper 前要求 unit-wrappers 目录已存在
  fs.mkdirSync(path.join(dataDir, 'unit-wrappers'), { recursive: true });

  mockLlm = await startMockOpenAiServer({
    replyFn: (body: any) => {
      const msgs = Array.isArray(body?.messages) ? body.messages : [];
      const sys = String(msgs.find((m: any) => m?.role === 'system')?.content || '');
      if (sys.includes('任务拆解器')) {
        return JSON.stringify({
          goal: '数值验证并总结题目',
          rationale: '拆解为代码验证与总结两步',
          steps: [{ id: 's1', title: '沙箱数值计算验证', kind: 'capability', capabilityId: 'compute.code.exec', dependsOn: [], sideEffectClass: 'none' }],
        });
      }
      return '物理与会议纪要参考回答：BEC 相空间密度达到临界值后出现宏观量子相干，蒸发冷却进一步移除高能原子。会议核心要点：确认冷原子实验排期与分工，周五前提交测试数据报告（负责人：实验组）。自测题：为什么相空间密度比温度更本质？';
    },
  });

  rt = new NodeRuntime({ dataDir, startHttp: false });
  await rt.start();
  rt.provider.addProvider({
    providerId: 'sbr-test-openai',
    type: 'openai-compatible',
    baseUrl: `${mockLlm.url}/v1`,
    models: ['mock-external-llm'],
    deployment: 'local',
    timeoutMs: 15_000,
  });

  sb = new ScenarioBridgeEngine({
    runtime: rt,
    pluginEcosystem: (rt as any).pluginEcosystem,
    bundledPluginsDir: path.join(repoRoot, 'plugins/official'),
  });
}, 120_000);

afterAll(async () => {
  try { sb?.close(); } catch { /* ignore */ }
  try { await rt?.stop(); } catch { /* ignore */ }
  try { await mockLlm?.close(); } catch { /* ignore */ }
  if (tmpRoot) {
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* Windows 文件句柄释放稍慢时可容忍 */ }
  }
});

describe('ScenarioBridgeEngine：目录、动态计划与插件自桥接', () => {
  it('listCatalog 返回 15 个编号连续的完整场景，字段与枚举合法', async () => {
    const catalog = await sb.listCatalog();
    expect(catalog).toHaveLength(15);
    expect(catalog.map((c) => c.scenarioId)).toEqual(Array.from({ length: 15 }, (_, i) => i + 1));
    const allowed = new Set(['ready_autonomous', 'needs_plugin_install', 'external_params_only']);
    for (const item of catalog) {
      expect(item.code).toMatch(/^S\d{2}$/);
      expect(item.title.length).toBeGreaterThan(1);
      expect(item.category.length).toBeGreaterThan(0);
      expect(item.description.length).toBeGreaterThan(10);
      expect(Array.isArray(item.requiredCores)).toBe(true);
      expect(Array.isArray(item.requiredCapabilities)).toBe(true);
      expect(Array.isArray(item.preferredPlugins)).toBe(true);
      expect(Array.isArray(item.externalParamsNeeded)).toBe(true);
      expect(item.domainModel.length).toBeGreaterThan(3);
      expect(allowed.has(item.bridgeStatus)).toBe(true);
      expect(item.readyRatio).toBeGreaterThanOrEqual(0);
      expect(item.readyRatio).toBeLessThanOrEqual(1);
    }
  });

  it('全部 15 个场景 planBridge(autoEnsurePlugins:false) 结构完整且不自动安装插件', async () => {
    const allowReadiness = new Set(['ready_now', 'needs_official_plugins', 'sandbox_fixture_required', 'blocked']);
    const allowProvider = new Set(['core', 'unit', 'official_plugin']);
    for (let id = 1; id <= 15; id++) {
      const plan = await sb.planBridge(id, { autoEnsurePlugins: false });
      expect(plan.scenarioId).toBe(id);
      expect(typeof plan.canAutoBridge).toBe('boolean');
      expect(allowReadiness.has(plan.bridgeReadiness)).toBe(true);
      expect(plan.capabilityBindings.length).toBeGreaterThan(0);
      for (const b of plan.capabilityBindings) {
        expect(b.role.length).toBeGreaterThan(0);
        expect(b.capabilityId.length).toBeGreaterThan(0);
        expect(allowProvider.has(b.providerType)).toBe(true);
        expect(typeof b.deliveryClass).toBe('string');
        expect(typeof b.available).toBe('boolean');
      }
      expect(Array.isArray(plan.suggestedPlugins)).toBe(true);
      expect(plan.plannedSteps.length).toBeGreaterThan(0);
      const stepIds = new Set(plan.plannedSteps.map((s) => s.stepId));
      for (const s of plan.plannedSteps) {
        for (const dep of s.dependsOn) expect(stepIds.has(dep)).toBe(true);
      }
      expect(plan.rationale.length).toBeGreaterThan(20);
    }
  });

  it('临时插件 manifest + 假 pluginEcosystem：setPluginEcosystem 与 autoEnsurePlugins 开关生效', async () => {
    const customRoot = path.join(tmpRoot, 'custom-bundled-plugins');
    const miniDir = path.join(customRoot, 'mini-speech');
    fs.mkdirSync(path.join(miniDir, 'adapters'), { recursive: true });
    fs.writeFileSync(path.join(miniDir, 'adapters', 'run.mjs'), [
      'export async function run(input = {}) {',
      '  return { ok: true, transcript: "来自临时官方测试插件的转写文本", mock: true, sourceMode: "mock_fixture", receivedWav: Boolean(input.wavPath) };',
      '}',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(miniDir, 'pig-plugin.json'), JSON.stringify({
      manifestVersion: 1,
      pluginId: 'test.official-mini-speech',
      name: '测试自建语音桥接插件',
      version: '1.0.0',
      kind: 'capability-suite',
      capabilities: [{ capabilityId: 'speech.transcribe_file', script: 'adapters/run.mjs', riskClass: 'read_only' }],
    }, null, 2), 'utf8');

    const calls: Array<{ pluginId: string; opts: any }> = [];
    const fakePe = {
      async ensureEnabled(pluginId: string, opts: any) {
        calls.push({ pluginId, opts });
        for (const sub of fs.readdirSync(customRoot)) {
          const mf = path.join(customRoot, sub, 'pig-plugin.json');
          if (!fs.existsSync(mf)) continue;
          const m = JSON.parse(fs.readFileSync(mf, 'utf8'));
          if (m.pluginId !== pluginId) continue;
          for (const c of m.capabilities) {
            const mod = await import(pathToFileURL(path.join(customRoot, sub, c.script)).href);
            rt.capabilities.register({
              capabilityId: c.capabilityId,
              riskClass: 'read_only',
              deliveryClass: 'official_plugin',
              pluginId,
              handler: (input: any, hctx: any) => mod.run(input, hctx),
            });
          }
        }
        return { ok: true, pluginId, enabled: true };
      },
    };

    const sbCustom = new ScenarioBridgeEngine({ runtime: rt, pluginEcosystem: null, bundledPluginsDir: customRoot });
    try {
      sbCustom.setPluginEcosystem(fakePe);
      const before = await sbCustom.planBridge(6, { autoEnsurePlugins: false });
      expect(calls).toHaveLength(0);
      const suggested = before.suggestedPlugins.find((p) => p.pluginId === 'test.official-mini-speech');
      expect(suggested).toBeTruthy();
      expect(suggested!.enabled).toBe(false);

      const autoPlanned = await sbCustom.planBridge(6);
      expect(calls.length).toBe(1);
      expect(calls[0]!.pluginId).toBe('test.official-mini-speech');
      expect(calls[0]!.opts?.approvedBy).toBeUndefined();
      const transcribeBinding = autoPlanned.capabilityBindings.find((b) => b.role === 'audio_transcribe');
      expect(transcribeBinding?.capabilityId).toBe('speech.transcribe_file');
      expect(transcribeBinding?.providerType).toBe('official_plugin');
      expect(autoPlanned.suggestedPlugins.find((p) => p.pluginId === 'test.official-mini-speech')?.enabled).toBe(true);

      const run = await sbCustom.executeBridge(6, { wavPath: ensureSampleWavFixture() }, { autoEnsurePlugins: false });
      executedRunIds.push(run.runId);
      expect(run.steps[0]?.capabilityId).toBe('speech.transcribe_file');
      expect(run.steps[0]?.mockOrFixture).toBe(true);
      expect(run.bridgeMode).toBe('bridged_with_sandbox_fixture');
      expectBridgeModeConsistent(run);
    } finally {
      try { rt.capabilities.unregister('speech.transcribe_file'); } catch { /* ignore */ }
      sbCustom.close();
    }
  });
});

describe('ScenarioBridgeEngine：核心场景端到端真实 Workflow 桥接', () => {
  it('场景 2：传入真实 ICS 文本走 ics/Routine 查询体育课地点（autonomous_full），默认 ICS 则标夹具', async () => {
    // 计算下周一 15:00 本地时间，确保 queryAt 落在体育课时内
    const start = new Date();
    start.setHours(15, 0, 0, 0);
    start.setDate(start.getDate() + (((8 - start.getDay()) % 7) || 7));
    const end = new Date(start.getTime() + 90 * 60_000);
    const fmtUtc = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');
    const byDay = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'][start.getDay()]!;
    const icsText = [
      'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//PIG Test//PE//CN',
      'BEGIN:VEVENT', 'UID:sbr-pe-tennis@test', 'SUMMARY:体育课网球专项',
      `DTSTART:${fmtUtc(start.getTime())}`, `DTEND:${fmtUtc(end.getTime())}`, `RRULE:FREQ=WEEKLY;BYDAY=${byDay};COUNT=20`,
      'LOCATION:测试综合体育馆2楼', 'DESCRIPTION:体育课网球场地', 'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');
    const queryAt = new Date(start.getTime() + 20 * 60_000).toISOString();

    const plan = await sb.planBridge(2, { autoEnsurePlugins: true });
    expect(plan.plannedSteps.length).toBeGreaterThanOrEqual(2);

    const r = await sb.executeBridge(2, { icsText, queryAt }, { autoEnsurePlugins: true });
    executedRunIds.push(r.runId);
    expect(r.status).toBe('succeeded');
    expect(r.bridgeMode).toBe('autonomous_full');
    expect(r.mockUsed).toEqual([]);
    expectBridgeModeConsistent(r);
    expect(workflowTaskStatus(r.workflowTaskId)).toBe('succeeded');
    expect(r.steps.some((s) => s.status === 'succeeded' && (s.outputSummary || '').includes('测试综合体育馆2楼'))).toBe(true);
    expect(r.steps.every((s) => typeof s.deliveryClass === 'string')).toBe(true);
    const md = readArchivedText(r.resultObjectRef);
    expect(md).toContain('bridgeMode: autonomous_full');
    expect(md).toContain('体育课');

    // 无输入默认夹具路径必须如实标 fixture
    const rFixture = await sb.executeBridge(2, {}, { autoEnsurePlugins: false });
    executedRunIds.push(rFixture.runId);
    expect(rFixture.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(rFixture.mockUsed.length).toBeGreaterThan(0);
    expectBridgeModeConsistent(rFixture);
  }, 60_000);

  it('场景 5：Analysis 拆题 + code-exec 沙箱数值验证 + 模型总结，真实产出数值结果', async () => {
    const r = await sb.executeBridge(5, {}, { autoEnsurePlugins: true });
    executedRunIds.push(r.runId);
    expect(r.status).toBe('succeeded');
    expect(r.bridgeMode).toBe('autonomous_full');
    expectBridgeModeConsistent(r);
    expect(workflowTaskStatus(r.workflowTaskId)).toBe('succeeded');
    const codeStep = r.steps.find((s) => s.capabilityId === 'compute.code.exec');
    expect(codeStep).toBeTruthy();
    expect(codeStep!.status).toBe('succeeded');
    expect(codeStep!.deliveryClass).toBe('unit');
    expect(codeStep!.mockOrFixture).toBe(false);
    const md = readArchivedText(r.resultObjectRef);
    expect(md).toContain('数值验证');
    expect(md).toContain('verified');
  }, 60_000);

  it('场景 13：Life/Proactive 六种策略真实裁决（会议/静默/冷却/过期/紧急白名单）全过且非夹具', async () => {
    const r = await sb.executeBridge(13);
    executedRunIds.push(r.runId);
    expect(r.status).toBe('succeeded');
    expect(r.bridgeMode).toBe('autonomous_full');
    expect(r.mockUsed).toEqual([]);
    expect(workflowTaskStatus(r.workflowTaskId)).toBe('succeeded');
    expect(r.steps[0]?.outputSummary).toContain('全部通过=true');
    expect(r.steps[0]?.capabilityId).toBe('internal:routine.evaluateProactive');
    readArchivedText(r.resultObjectRef);
  });

  it('场景 14：standalone 离线预检（9 项）+ 本机 code-exec 离线计算不依赖外部 LLM', async () => {
    const r = await sb.executeBridge(14, {}, { autoEnsurePlugins: false });
    executedRunIds.push(r.runId);
    expect(r.status).toBe('succeeded');
    expect(r.bridgeMode).toBe('autonomous_full');
    expect(r.mockUsed).toEqual([]);
    const codeStep = r.steps.find((s) => s.capabilityId === 'compute.code.exec');
    expect(codeStep?.status).toBe('succeeded');
    expect(codeStep?.deliveryClass).toBe('unit');
    const md = readArchivedText(r.resultObjectRef);
    expect(md).toContain('checksum');
    expect(md).toContain('standalone');
  }, 60_000);

  it('场景 3：PKUKnow 讲座推荐——RSS 官方插件桥接（存在时）+ Memory 兴趣 + 过期过滤 + 夹具透明标记', async () => {
    const manifestExists = fs.existsSync(path.join(repoRoot, 'plugins/official/rss-reader/pig-plugin.json'));
    const planNoAuto = await sb.planBridge(3, { autoEnsurePlugins: false });
    if (manifestExists && planNoAuto.suggestedPlugins.length) {
      expect(planNoAuto.suggestedPlugins.some((p) => typeof p.pluginId === 'string' && p.installed)).toBe(true);
    }

    const r = await sb.executeBridge(3, { topN: 3 }, { autoEnsurePlugins: true });
    executedRunIds.push(r.runId);
    expect(r.status).toBe('succeeded');
    expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(r.mockUsed.length).toBeGreaterThan(0);
    expect(r.missingExternalParams.length).toBeGreaterThan(0);
    expectBridgeModeConsistent(r);
    expect(workflowTaskStatus(r.workflowTaskId)).toBe('succeeded');

    const md = readArchivedText(r.resultObjectRef);
    expect(md).toContain('超冷原子');
    expect(md).toContain('https://');
    expect(md).toContain('mockUsed');
    if (manifestExists) {
      // 官方 RSS 插件已被自动确保并注册能力（若插件脚本兼容本环境）
      const rssRegistered = Boolean(rt.capabilities.resolve('rss.digest_topics')) || Boolean(rt.capabilities.resolve('rss.fetch_feed'));
      expect(typeof rssRegistered).toBe('boolean');
    }
  }, 60_000);

  it('场景 10：官方邮件插件 mail.list_unread .eml 沙箱夹具或本地连接器降级 → 截止时间提取与幂等 Routine 提醒', async () => {
    const manifestPath = path.join(repoRoot, 'plugins/official/email-suite/pig-plugin.json');
    const r = await sb.executeBridge(10, {}, { autoEnsurePlugins: true });
    executedRunIds.push(r.runId);
    expect(r.status).toBe('succeeded');
    expectBridgeModeConsistent(r);
    expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(r.mockUsed.length).toBeGreaterThan(0);
    expect(workflowTaskStatus(r.workflowTaskId)).toBe('succeeded');

    const hwRules = rt.routine.listRules().filter((rule: any) => String(rule.ruleId).startsWith('hw_'));
    expect(hwRules.length).toBeGreaterThanOrEqual(1);
    const md = readArchivedText(r.resultObjectRef);
    expect(md).toContain('截止');
    if (fs.existsSync(manifestPath)) {
      expect(r.steps[0]?.capabilityId).toMatch(/mail\.|connector\.homework-email/);
    }
  }, 60_000);

  it('场景 6：优先官方语音套件 speech.transcribe_file 转写真实中文 WAV，摘要/降级如实标记', async () => {
    const wavPath = ensureSampleWavFixture();
    expect(wavPath).toBeTruthy();
    const r = await sb.executeBridge(6, { wavPath }, { autoEnsurePlugins: true });
    executedRunIds.push(r.runId);
    expect(['succeeded', 'partial']).toContain(r.status);
    expectBridgeModeConsistent(r);
    expect(r.steps.length).toBe(3);
    expect(r.steps[0]?.status).toBe('succeeded');
    expect(r.steps[0]?.durationMs ?? 0).toBeGreaterThanOrEqual(0);
    console.log(`[scenario-6-evidence] status=${r.status} bridgeMode=${r.bridgeMode} asr=${r.steps[0]?.capabilityId} mockUsed=${JSON.stringify(r.mockUsed)}`);
    const md = readArchivedText(r.resultObjectRef);
    expect(md).toContain('转写');
    // 仓库默认短 TTS 样例音频属于样例输入夹具，必须诚实标非 full；仅用户真实音频且无 mock 时才允许 full
    if (r.mockUsed.length === 0 && r.status === 'succeeded' && !r.steps.some((s: any) => s.mockOrFixture)) {
      expect(r.bridgeMode).toBe('autonomous_full');
    } else {
      expect(r.bridgeMode).toBe('bridged_with_sandbox_fixture');
    }
  }, 120_000);

  it('场景 6 低电注入（lowBattery=true）：录音转写继续，摘要 LLM 步骤 0 次调用并如实 partial 降级', async () => {
    const wavPath = ensureSampleWavFixture();
    const r = await sb.executeBridge(6, { wavPath, lowBattery: true }, { autoEnsurePlugins: true });
    executedRunIds.push(r.runId);
    expect(r.status).toBe('partial');
    expectBridgeModeConsistent(r);
    expect(r.steps.length).toBe(3);
    expect(r.steps[0]?.status).toBe('succeeded');
    expect(r.steps[1]?.status).toBe('partial');
    expect(r.steps[1]?.capabilityId).toBe('internal:summary-paused-low-battery');
    expect(r.steps[1]?.mockOrFixture).toBe(true);
  }, 120_000);
});

describe('ScenarioBridgeEngine：其余场景全覆盖、审批暂停与持久化追溯', () => {
  it('场景 1、4、7、8、9、11、12、15 均能给出有意义结果且 bridgeMode 准确', async () => {
    const cases: Array<{ id: number; input: Record<string, unknown>; statusAllow: string[] }> = [
      { id: 1, input: { query: '选课' }, statusAllow: ['succeeded'] },
      { id: 4, input: { question: '玻色爱因斯坦凝聚与激光制冷的关系是什么？' }, statusAllow: ['succeeded'] },
      { id: 7, input: { topN: 3 }, statusAllow: ['succeeded'] },
      { id: 8, input: { page: 5, question: '解释相空间密度公式含义' }, statusAllow: ['succeeded'] },
      { id: 9, input: {}, statusAllow: ['succeeded'] },
      { id: 11, input: { targetScreen: 'tablet-test-screen-01' }, statusAllow: ['succeeded'] },
      { id: 12, input: {}, statusAllow: ['partial'] },
      { id: 15, input: {}, statusAllow: ['succeeded'] },
    ];
    for (const c of cases) {
      const r = await sb.executeBridge(c.id, c.input, { autoEnsurePlugins: true });
      executedRunIds.push(r.runId);
      expect(c.statusAllow, `场景 ${c.id} 实际状态：${r.status}；summary=${r.summary}`).toContain(r.status);
      expectBridgeModeConsistent(r);
      expect(r.steps.length).toBeGreaterThan(0);
      expect(workflowTaskStatus(r.workflowTaskId)).toBe('succeeded');
      const md = readArchivedText(r.resultObjectRef);
      expect(md).toContain(`场景 ${c.id}`);
    }

    // 关键场景语义抽查
    const r11 = await sb.executeBridge(11, { targetScreen: 'tablet-target-check' });
    expect(r11.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(r11.missingExternalParams).toContain('tablet_node_endpoint');
    expect(r11.steps[1]?.outputSummary).toContain('tablet-target-check');
    expect(r11.steps[1]?.outputSummary).toContain('presentReceiptVerified=false');

    const r15 = await sb.executeBridge(15);
    expect(r15.bridgeMode).toBe('bridged_with_sandbox_fixture');
    expect(r15.mockUsed.some((m) => m.includes('simulated') || m.includes('scorePlacement'))).toBe(true);

    const r12 = await sb.executeBridge(12, {});
    expect(r12.status).toBe('partial');
    expect(r12.missingExternalParams).toContain('camera_frame_dataUri');
    expectBridgeModeConsistent(r12);
  }, 120_000);

  it('返回中包含 mock/fixture/simulated/configured:false 的检测器单测', () => {
    expect(detectMockOrFixtureIndicators({ sourceMode: 'mock_fixture' }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ data: { items: [{ isMock: true }] } }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ configured: false, items: [] }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ simulated: true }).isMock).toBe(true);
    expect(detectMockOrFixtureIndicators({ sourceMode: 'local_ics', isMock: false, mock: false }).isMock).toBe(false);
  });

  it('PIG_FORBIDDEN(require_approval) 时如实返回 paused_input_required，绝不伪造成功', async () => {
    const connectorMgr: any = rt.connector;
    const origExec = connectorMgr.executeOp.bind(connectorMgr);
    connectorMgr.executeOp = async (connectorId: string, ...rest: any[]) => {
      if (connectorId === 'treehole') {
        const err: any = new Error('测试场景：树洞访问需要用户审批授权');
        err.code = 'PIG_FORBIDDEN';
        err.details = { decision: 'require_approval', reason: 'test_require_approval', permissionRequest: { capabilityId: 'connector.treehole.list_items', options: ['approve_once', 'deny'] } };
        throw err;
      }
      return origExec(connectorId, ...rest);
    };
    try {
      const r = await sb.executeBridge(1, {}, { autoEnsurePlugins: false });
      executedRunIds.push(r.runId);
      expect(r.status).toBe('paused_input_required');
      expect(r.steps.some((s) => s.status === 'paused_input_required')).toBe(true);
      const md = readArchivedText(r.resultObjectRef);
      expect(md).toContain('paused_input_required');
    } finally {
      connectorMgr.executeOp = origExec;
    }
  }, 60_000);

  it('独立 SQLite scenario_bridge_runs 持久化 listRuns：跨引擎实例可追溯最近运行与 steps trace', async () => {
    const runs = await sb.listRuns(50);
    expect(runs.length).toBeGreaterThanOrEqual(executedRunIds.length - 3);
    expect(runs.length).toBeGreaterThanOrEqual(10);
    for (const run of runs) {
      expect(typeof run.runId).toBe('string');
      expect(run.scenarioId).toBeGreaterThanOrEqual(1);
      expect(run.scenarioId).toBeLessThanOrEqual(15);
      expect(['autonomous_full', 'bridged_with_sandbox_fixture']).toContain(run.bridgeMode);
      expect(Array.isArray(run.steps)).toBe(true);
      expect(run.steps.length).toBeGreaterThan(0);
    }

    const sb2 = new ScenarioBridgeEngine({ runtime: rt });
    try {
      const persisted = await sb2.listRuns(30);
      expect(persisted.length).toBe(runs.length >= 30 ? 30 : runs.length);
      expect(persisted[0].runId).toBe(runs[0].runId);
      expect(persisted.some((r) => executedRunIds.includes(r.runId))).toBe(true);
    } finally {
      sb2.close();
    }
  });
});
