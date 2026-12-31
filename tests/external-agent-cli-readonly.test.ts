import { describe, it, expect } from 'vitest';
import { buildExternalCliArgs } from '../packages/runtime/src/external-agent/bridge.js';

describe('F-86 External CLI opencode/kimi allowWrite:false enforces real read-only args and OpenCode permission env overrides', () => {
  it('opencode allowWrite:false passes official --agent plan without --auto and injects OPENCODE_CONFIG_CONTENT hard permission denies', async () => {
    const mod = await import('../packages/runtime/src/external-agent/bridge.js');
    const roArgs = buildExternalCliArgs('opencode', { prompt: 'explain code', cwd: '/tmp', allowWrite: false });
    expect(roArgs).toContain('--agent');
    expect(roArgs[roArgs.indexOf('--agent') + 1]).toBe('plan');
    expect(roArgs).not.toContain('--auto');
    expect(roArgs).toContain('explain code');

    const rwArgs = buildExternalCliArgs('opencode', { prompt: 'edit code', cwd: '/tmp', allowWrite: true });
    expect(rwArgs).not.toContain('--auto'); // never auto-approve unapproved permissions implicitly
    expect(rwArgs).not.toContain('plan');

    expect(typeof (mod as any).buildExternalCliEnv).toBe('function');
    const envFn = (mod as any).buildExternalCliEnv as (bin: string, input: { allowWrite: boolean }, base?: Record<string, string>) => Record<string, string>;
    const merged = envFn('opencode', { allowWrite: false }, {
      PATH: '/usr/bin',
      OPENCODE_CONFIG_CONTENT: JSON.stringify({ model: 'p/x', permission: { edit: 'allow', custom_perm: 'allow' } }),
    });
    expect(merged.PATH).toBe('/usr/bin');
    const cfg = JSON.parse(merged.OPENCODE_CONFIG_CONTENT);
    expect(cfg.model).toBe('p/x'); // preserve unrelated ambient inline config fields
    expect(cfg.permission.custom_perm).toBe('allow');
    expect(cfg.permission.edit).toBe('deny');
    expect(cfg.permission.bash).toBe('deny');
    expect(cfg.permission.webfetch).toBe('deny');
    expect(cfg.permission.task).toBe('deny');

    // allowWrite:true must NOT inject read-only deny env overrides
    const rwEnv = envFn('opencode', { allowWrite: true }, { PATH: '/usr/bin' });
    expect(rwEnv.OPENCODE_CONFIG_CONTENT).toBeUndefined();

    // Other CLIs are unaffected by OpenCode-specific env injection
    const codexEnv = envFn('codex', { allowWrite: false }, { PATH: '/usr/bin' });
    expect(codexEnv.OPENCODE_CONFIG_CONTENT).toBeUndefined();
  });

  it('kimi CLI allowWrite:false passes official --plan flag (never --yolo/--auto) and supports --session; allowWrite:true unchanged from --plan', () => {
    const roArgs = buildExternalCliArgs('kimi', { prompt: 'summarize', cwd: '/tmp', allowWrite: false, sessionId: 'sess_1' });
    expect(roArgs).toContain('--plan');
    expect(roArgs).toContain('-p');
    expect(roArgs).toContain('summarize');
    expect(roArgs).toContain('--session');
    expect(roArgs).toContain('sess_1');
    expect(roArgs).not.toContain('--yolo');
    expect(roArgs).not.toContain('-y');
    expect(roArgs).not.toContain('--auto');

    const rwArgs = buildExternalCliArgs('kimi', { prompt: 'summarize', cwd: '/tmp', allowWrite: true });
    expect(rwArgs).not.toContain('--plan');
  });

  it('codex and claude read-only flags remain intact (regression pin)', () => {
    expect(buildExternalCliArgs('codex', { prompt: 'p', cwd: '/tmp', allowWrite: false })).toContain('read-only');
    expect(buildExternalCliArgs('claude', { prompt: 'p', cwd: '/tmp', allowWrite: false })).toContain('plan');
  });
});
