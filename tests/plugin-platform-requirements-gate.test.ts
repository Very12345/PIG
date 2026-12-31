import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginSandboxHost } from '../packages/runtime/src/plugin-sandbox-host.js';
import { buildLocalPlatformProfile, resolvePluginPlatformRequirements } from '../packages/runtime/src/platform-profile.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

function makePluginWithEntry(root: string, tag: string): { pdir: string; marker: string; entryPath: string } {
  const pdir = path.join(root, `pp-${tag}`);
  fs.mkdirSync(pdir, { recursive: true });
  const marker = path.join(pdir, 'entry-module-side-effect.marker');
  const entryPath = path.join(pdir, 'entry.mjs');
  fs.writeFileSync(entryPath, [
    `import fs from 'node:fs';`,
    `fs.writeFileSync(${JSON.stringify(marker)}, 'entry module top-level executed');`,
    `export async function activate() {}`,
    ``,
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(pdir, 'cap.mjs'), 'export async function run(input) { return { doubled: input.n * 2 }; }\n', 'utf8');
  return { pdir, marker, entryPath };
}

function mkHost(pdir: string, entryPath: string, pluginId: string, extra: Record<string, unknown> = {}): PluginSandboxHost {
  const host = new PluginSandboxHost({
    pluginId, pluginDir: pdir, manifest: { id: pluginId }, nodeId: 'node-pp-plugin',
    hasEntry: true, entryPath,
    serviceSurface: { namespaces: {}, functions: [] },
    defaultTimeoutMs: 20_000,
    onServiceCall: async () => null, onFetch: async () => ({}),
    onGetConfig: () => ({}), onSetConfig: async (p) => p,
    onPutSecret: async () => 'ref', onGetSecret: async () => null,
    ...extra,
  } as any);
  cleanups.push(async () => { try { await host.stop(1000); } catch { /* ignore */ } });
  return host;
}

describe('F-63 PluginSandboxHost Platform Profile pre-spawn gate (PLAN §12.3 parity with Unit hosts)', () => {
  it('resolvePluginPlatformRequirements precedence and strict validation; invalid constructor inputs rejected before spawn; ecosystem passes manifest field through', () => {
    expect(resolvePluginPlatformRequirements(undefined)).toBeUndefined();
    expect(resolvePluginPlatformRequirements({ platformRequirements: { libc: ['glibc'] }, sandbox: { platformRequirements: { libc: ['musl'] } } })).toEqual({ libc: ['glibc'] });
    expect(resolvePluginPlatformRequirements({ sandbox: { platformRequirements: { libc: ['bionic'] } } })).toEqual({ libc: ['bionic'] });
    expect(resolvePluginPlatformRequirements({ platformRequirements: { libc: ['glibc'] } }, { libc: ['musl'] })).toEqual({ libc: ['musl'] });

    for (const bad of [{ libc: [] }, { backgroundExecution: 'yes' }, { vaultProtection: [123] }]) {
      let code: string | undefined;
      try { resolvePluginPlatformRequirements({ platformRequirements: bad }); } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_INVALID_ARGUMENT');
    }

    const ecoSrc = fs.readFileSync('packages/runtime/src/plugin-ecosystem.ts', 'utf8');
    expect(ecoSrc).toContain('platformRequirements: resolvePluginPlatformRequirements(manifest as unknown as Record<string, unknown>)');

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pplat-val-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
    const fx = makePluginWithEntry(root, 'val');
    expect(() => mkHost(fx.pdir, fx.entryPath, 'bad-ctor', { platformRequirements: { libc: [] } })).toThrowError(/platformRequirements/);
    expect(() => mkHost(fx.pdir, fx.entryPath, 'bad-profile', { platformProfile: { platform: 'linux' } })).toThrow();
    expect(fs.existsSync(fx.marker)).toBe(false);
  });

  it('mismatched requirements reject BEFORE fork (entry module top-level side effect marker NEVER written, pid undefined, resource launch not applied)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pplat-deny-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

    // A) Untested accelerator requirement vs measured testedAccelerators=[]
    const fxA = makePluginWithEntry(root, 'acc');
    const hA = mkHost(fxA.pdir, fxA.entryPath, 'plug-pp-acc', {
      platformRequirements: { requiredAccelerators: ['npu_never_tested'] },
      platformProfile: buildLocalPlatformProfile({ testedAccelerators: [] }),
    });
    await expect(hA.initialize({})).rejects.toMatchObject({
      code: 'PIG_PLATFORM_UNSUPPORTED',
      details: { reason: 'platform_profile_mismatch', pluginId: 'plug-pp-acc' },
    });
    expect(hA.pid).toBeUndefined();
    expect(hA.isRunning()).toBe(false);
    expect(fs.existsSync(fxA.marker)).toBe(false);
    expect(hA.getResourceLimitsStatus().applied).toBeNull();

    // B) libc mismatch AND vaultProtection 'unknown' never satisfies 'dpapi' requirement
    const fxB = makePluginWithEntry(root, 'libc');
    const otherLibc = process.platform === 'win32' ? 'glibc' : (buildLocalPlatformProfile().libc === 'glibc' ? 'musl' : 'glibc');
    const hB = mkHost(fxB.pdir, fxB.entryPath, 'plug-pp-libc', {
      platformRequirements: { libc: [otherLibc], vaultProtection: ['dpapi'] },
      platformProfile: buildLocalPlatformProfile({ vaultProtection: 'unknown' }),
    });
    await expect(hB.initialize({})).rejects.toMatchObject({
      code: 'PIG_PLATFORM_UNSUPPORTED',
      details: { reason: 'platform_profile_mismatch' },
    });
    expect(fs.existsSync(fxB.marker)).toBe(false);
    expect(hB.pid).toBeUndefined();
  }, 60_000);

  it('matching requirements allow real child spawn, module side effect and capability IPC; omitted platformRequirements stays backward compatible', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pplat-ok-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
    const profile = buildLocalPlatformProfile({ vaultProtection: 'dpapi', testedAccelerators: ['cpu_tested'] });

    const fx1 = makePluginWithEntry(root, 'ok');
    const h1 = mkHost(fx1.pdir, fx1.entryPath, 'plug-pp-ok', {
      platformRequirements: {
        libc: [profile.libc], vaultProtection: ['dpapi'],
        backgroundExecution: profile.backgroundExecution, requiredAccelerators: ['cpu_tested'],
      },
      platformProfile: profile,
    });
    const init1 = await h1.initialize({});
    expect(init1.entryError).toBeUndefined();
    expect(fs.existsSync(fx1.marker)).toBe(true);
    expect(h1.isRunning()).toBe(true);
    const out: any = await h1.runCapability({ capabilityId: 'c.add', scriptPath: 'cap.mjs', input: { n: 21 }, config: {}, timeoutMs: 15_000 });
    expect(out.doubled).toBe(42);
    await h1.stop(1000);

    // Omitted requirements -> default behavior unchanged
    const fx2 = makePluginWithEntry(root, 'compat');
    const h2 = mkHost(fx2.pdir, fx2.entryPath, 'plug-pp-compat');
    await h2.initialize({});
    expect(fs.existsSync(fx2.marker)).toBe(true);
    expect(h2.isRunning()).toBe(true);
    await h2.stop(1000);
  }, 60_000);
});
