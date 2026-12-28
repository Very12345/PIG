import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '@pig/runtime';
import { chooseAcpPermissionOption } from '../packages/runtime/src/external-agent/acp-stdio.js';
import { buildExternalCliArgs } from '../packages/runtime/src/external-agent/bridge.js';

let rootDir = '';
let wsDir = '';
let outsideDir = '';
let scriptPath = '';
let rt: NodeRuntime;

const caller = {
  type: 'device',
  id: 'dev_wp0_permit_test',
  principalType: 'device',
  principalId: 'dev_wp0_permit_test',
  scopes: ['admin'],
};

beforeAll(async () => {
  rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wp0-ext-'));
  wsDir = path.join(rootDir, 'workspace');
  outsideDir = path.join(rootDir, 'outside');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  scriptPath = path.join(rootDir, 'acp-permission-probe.mjs');

  const insideFile = path.join(wsDir, 'note.txt');
  const outsideFile = path.join(outsideDir, 'escape.txt');
  const stepsLiteral = JSON.stringify([
    {
      toolCall: { title: 'edit inside workspace', kind: 'edit', locations: [{ path: insideFile }] },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'allow_always', kind: 'allow_always' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    },
    {
      toolCall: { title: 'run shell command', kind: 'execute', rawInput: { command: 'echo hello' } },
      options: [
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'allow_always', kind: 'allow_always' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    },
    {
      toolCall: { title: 'edit outside workspace', kind: 'edit', locations: [{ path: outsideFile }] },
      options: [
        { optionId: 'allow_always', kind: 'allow_always' },
        { optionId: 'allow_once', kind: 'allow_once' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    },
    {
      toolCall: { title: 'always-allow only edit', kind: 'edit', locations: [{ path: insideFile }] },
      options: [
        { optionId: 'allow_always', kind: 'allow_always' },
        { optionId: 'reject_once', kind: 'reject_once' },
      ],
    },
  ]);
  fs.writeFileSync(scriptPath, [
    'const steps = ' + stepsLiteral + ';',
    'const chosen = [];',
    'let sessionId = "sess-wp0-ext-1";',
    'let promptId = null;',
    'let idx = 0;',
    'function send(o) { process.stdout.write(JSON.stringify(o) + "\\n"); }',
    'function askNext() {',
    '  if (idx >= steps.length) {',
    '    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: JSON.stringify(chosen) } } } });',
    '    send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });',
    '    return;',
    '  }',
    '  const myId = 1000 + idx;',
    '  const step = steps[idx];',
    '  idx++;',
    '  send({ jsonrpc: "2.0", id: myId, method: "session/request_permission", params: { sessionId, toolCall: step.toolCall, options: step.options } });',
    '}',
    'let buf = "";',
    'process.stdin.on("data", (c) => {',
    '  buf += c.toString("utf8");',
    '  for (;;) {',
    '    const i = buf.indexOf("\\n");',
    '    if (i < 0) break;',
    '    const line = buf.slice(0, i).trim();',
    '    buf = buf.slice(i + 1);',
    '    if (!line) continue;',
    '    const m = JSON.parse(line);',
    '    if (m.method === "initialize") { send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } }); }',
    '    else if (m.method === "session/new") { sessionId = "sess-wp0-ext-1"; send({ jsonrpc: "2.0", id: m.id, result: { sessionId } }); }',
    '    else if (m.method === "session/load") { sessionId = m.params.sessionId || sessionId; send({ jsonrpc: "2.0", id: m.id, result: { sessionId } }); }',
    '    else if (m.method === "session/prompt") { promptId = m.id; askNext(); }',
    '    else if (m.id !== undefined && m.id >= 1000 && m.result) {',
    '      const out = m.result.outcome;',
    '      chosen.push(out && out.outcome === "selected" ? out.optionId : "cancelled");',
    '      askNext();',
    '    }',
    '  }',
    '});',
    'process.stdin.resume();',
  ].join('\n'), 'utf8');

  rt = new NodeRuntime({
    dataDir: path.join(rootDir, 'data'),
    nodeId: 'node_wp0_ext_srv',
    config: {
      workspaceDir: wsDir,
      externalAgents: {
        preferDshGoHost: false,
        customAcpAgents: [{ id: 'wp0-acp-probe', label: 'WP0 ACP Probe', command: process.execPath, args: [scriptPath] }],
      },
    },
  });
  await rt.start();
}, 60_000);

afterAll(async () => {
  try { await rt?.stop(); } catch { /* ignore */ }
  try { fs.rmSync(rootDir, { recursive: true, force: true }); } catch { /* ignore */ }
});

describe('WP0-3 agent.external.invoke Gateway 风险与单次 Permit', () => {
  it('按 allowWrite 计算有效风险并删除内层 allowLocalBaseline 直调', async () => {
    const ro = await (rt as any).gateway.invoke('agent.external.invoke', {
      prompt: 'read only probe', agentId: 'wp0-acp-probe', cwd: wsDir, allowWrite: false, timeoutMs: 15_000,
    }, { caller });
    expect(ro.allowWrite).toBe(false);
    expect(JSON.parse(ro.answer)).toEqual(['reject_once', 'reject_once', 'reject_once', 'reject_once']);

    const rowsBefore = (rt.db as any).raw.prepare("SELECT detail_json FROM audit_log WHERE action = 'agent.external.invoke' ORDER BY seq ASC").all() as any[];
    const scores = rowsBefore.map((r) => Number(JSON.parse(String(r.detail_json || '{}')).riskScore));
    expect(scores.length).toBeGreaterThanOrEqual(1);
    expect(scores[scores.length - 1]).toBe(120);

    // 无污点但本地基线调用一次写：外层 Gateway 风险必须按 local_write 记审计
    await (rt as any).gateway.invoke('agent.external.invoke', {
      prompt: 'baseline write probe', agentId: 'wp0-acp-probe', cwd: wsDir, allowWrite: true, timeoutMs: 15_000,
    }, { caller });
    const allRows = (rt.db as any).raw.prepare("SELECT detail_json FROM audit_log WHERE action = 'agent.external.invoke' ORDER BY seq ASC").all() as any[];
    const lastScore = Number(JSON.parse(String(allRows[allRows.length - 1].detail_json || '{}')).riskScore);
    expect(lastScore).toBeGreaterThanOrEqual(350);

    const innerCalls = (rt.db as any).raw.prepare("SELECT COUNT(*) AS c FROM audit_log WHERE action = 'agent.external.invoke.write'").get() as any;
    expect(Number(innerCalls.c)).toBe(0);
  }, 60_000);

  it('污点写无 Permit 时拒绝审批；持 Once Permit 时按 Permit 工具白名单与 cwd 约束子工具并禁止重放', async () => {
    const baseInput = {
      prompt: '修改允许范围内的测试笔记',
      agentId: 'wp0-acp-probe',
      cwd: wsDir,
      allowWrite: true,
      timeoutMs: 20_000,
    };

    await expect((rt as any).gateway.invoke('agent.external.invoke', baseInput, {
      caller,
      paramsContainUntrusted: true,
    })).rejects.toMatchObject({
      code: 'PIG_FORBIDDEN',
      details: expect.objectContaining({ decision: 'require_approval' }),
    });

    // Permit 仅授予文件读写：edit 允许、execute 拒绝、目录外 edit 拒绝、只有 allow_always 时也拒绝
    const filePermit = (rt as any).policy.issuePermit({
      principal: { type: 'device', id: caller.id },
      action: 'agent.external.invoke',
      params: baseInput,
      maxUses: 1,
      ttlMs: 60_000,
      scopeConstraints: { allowedToolKinds: ['read', 'edit'] },
    });
    const fileRun = await (rt as any).gateway.invoke('agent.external.invoke', baseInput, {
      caller,
      paramsContainUntrusted: true,
      permitTicket: filePermit.permitId,
    });
    expect(fileRun.allowWrite).toBe(true);
    expect(fileRun.channel).toBe('acp');
    expect(JSON.parse(fileRun.answer)).toEqual(['allow_once', 'reject_once', 'reject_once', 'reject_once']);

    // Once 票重放必须失败
    await expect((rt as any).gateway.invoke('agent.external.invoke', baseInput, {
      caller,
      paramsContainUntrusted: true,
      permitTicket: filePermit.permitId,
    })).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    // Permit 显式包含 execute 时允许命令权限，但仍拒绝目录外写入与 allow_always
    const shellPermit = (rt as any).policy.issuePermit({
      principal: { type: 'device', id: caller.id },
      action: 'agent.external.invoke',
      params: baseInput,
      maxUses: 1,
      ttlMs: 60_000,
      scopeConstraints: { allowedToolKinds: ['read', 'edit', 'execute'] },
    });
    const shellRun = await (rt as any).gateway.invoke('agent.external.invoke', baseInput, {
      caller,
      paramsContainUntrusted: true,
      permitTicket: shellPermit.permitId,
    });
    expect(JSON.parse(shellRun.answer)).toEqual(['allow_once', 'allow_once', 'reject_once', 'reject_once']);

    // 外部 input 自报 permissionGrant 必须被忽略：以 Permit 的 allowedToolKinds 为准
    const narrowInput = {
      ...baseInput,
      permissionGrant: { cwdRoot: outsideDir, allowedToolKinds: ['read', 'edit', 'execute'] },
    };
    const narrowPermit = (rt as any).policy.issuePermit({
      principal: { type: 'device', id: caller.id },
      action: 'agent.external.invoke',
      params: narrowInput,
      maxUses: 1,
      ttlMs: 60_000,
      scopeConstraints: { allowedToolKinds: [] },
    });
    const narrowRun = await (rt as any).gateway.invoke('agent.external.invoke', narrowInput, {
      caller,
      paramsContainUntrusted: true,
      permitTicket: narrowPermit.permitId,
    });
    expect(JSON.parse(narrowRun.answer)).toEqual(['reject_once', 'reject_once', 'reject_once', 'reject_once']);
  }, 120_000);
});

describe('WP0-3 ACP 权限选择纯函数与 CLI 参数构造', () => {
  const opts = [
    { optionId: 'allow_always', kind: 'allow_always' },
    { optionId: 'allow_once', kind: 'allow_once' },
    { optionId: 'reject_once', kind: 'reject_once' },
  ];

  it('chooseAcpPermissionOption 只放行白名单内且路径在 cwdRoot 内的 allow_once，其余选 reject', () => {
    const inside = path.join(wsDir, 'a.txt');
    const outside = path.join(wsDir, '..', 'outside', 'evil.txt');

    const readOnlyPick = chooseAcpPermissionOption(opts, { kind: 'edit', locations: [{ path: inside }] }, { allowWrite: false, cwdRoot: wsDir });
    expect(readOnlyPick?.optionId).toBe('reject_once');

    const editOk = chooseAcpPermissionOption(opts, { kind: 'edit', locations: [{ path: inside }] }, { allowWrite: true, cwdRoot: wsDir });
    expect(editOk?.optionId).toBe('allow_once');

    const traverse = chooseAcpPermissionOption(opts, { kind: 'edit', locations: [{ path: outside }] }, { allowWrite: true, cwdRoot: wsDir });
    expect(traverse?.optionId).toBe('reject_once');

    const noPath = chooseAcpPermissionOption(opts, { kind: 'edit', title: 'write file' }, { allowWrite: true, cwdRoot: wsDir });
    expect(noPath?.optionId).toBe('reject_once');

    const unknownKind = chooseAcpPermissionOption(opts, { title: 'write file' }, { allowWrite: true, cwdRoot: wsDir });
    expect(unknownKind?.optionId).toBe('reject_once');

    const shellDenied = chooseAcpPermissionOption(opts, { kind: 'execute', rawInput: { command: 'dir' } }, {
      allowWrite: true, cwdRoot: wsDir, allowedToolKinds: ['read', 'edit'],
    });
    expect(shellDenied?.optionId).toBe('reject_once');

    const explicitEmpty = chooseAcpPermissionOption(opts, { kind: 'edit', locations: [{ path: inside }] }, {
      allowWrite: true, cwdRoot: wsDir, allowedToolKinds: [],
    });
    expect(explicitEmpty?.optionId).toBe('reject_once');

    const onlyAlways = [
      { optionId: 'allow_always', kind: 'allow_always' },
      { optionId: 'reject_once', kind: 'reject_once' },
    ];
    const neverAlways = chooseAcpPermissionOption(onlyAlways, { kind: 'edit', locations: [{ path: inside }] }, { allowWrite: true, cwdRoot: wsDir });
    expect(neverAlways?.optionId).toBe('reject_once');
  });

  it('buildExternalCliArgs 按权限范围构造 codex 与 claude 参数', () => {
    const codexRo = buildExternalCliArgs('codex', { prompt: 'p', cwd: wsDir, allowWrite: false });
    expect(codexRo).toContain('read-only');
    expect(codexRo).toContain('approval_policy="never"');

    const codexWrite = buildExternalCliArgs('codex', { prompt: 'p', cwd: wsDir, allowWrite: true });
    expect(codexWrite).toContain('workspace-write');
    expect(codexWrite).toContain('disabled');

    const codexFetch = buildExternalCliArgs('codex', {
      prompt: 'p', cwd: wsDir, allowWrite: true, permissionGrant: { cwdRoot: wsDir, allowedToolKinds: ['read', 'edit', 'fetch'] },
    });
    expect(codexFetch).not.toContain('disabled');

    const claudeRo = buildExternalCliArgs('claude', { prompt: 'p', cwd: wsDir, allowWrite: false });
    expect(claudeRo[claudeRo.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(claudeRo).not.toContain('--tools');

    const claudeEdit = buildExternalCliArgs('claude', { prompt: 'p', cwd: wsDir, allowWrite: true });
    expect(claudeEdit[claudeEdit.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
    const editTools = claudeEdit[claudeEdit.indexOf('--tools') + 1].split(',');
    expect(editTools).toContain('Edit');
    expect(editTools).toContain('Read');
    expect(editTools).not.toContain('Bash');
    expect(claudeEdit[claudeEdit.indexOf('--permission-prompts') + 1]).toBe('none');

    const claudeShell = buildExternalCliArgs('claude', {
      prompt: 'p', cwd: wsDir, allowWrite: true, permissionGrant: { cwdRoot: wsDir, allowedToolKinds: ['read', 'execute'] },
    });
    const shellTools = claudeShell[claudeShell.indexOf('--tools') + 1].split(',');
    expect(shellTools).toContain('Bash');
    expect(shellTools).toContain('Read');
    expect(shellTools).not.toContain('Edit');
  });
});
