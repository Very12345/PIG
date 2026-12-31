import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubprocessUnitHost } from '../packages/runtime/src/unit-host.js';
import {
  PlatformProfileSchema,
  buildLocalPlatformProfile,
  evaluatePlatformProfileMatch,
  validateUnitPlatformRequirements,
} from '../packages/runtime/src/platform-profile.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-39/F-40 Platform Profile contract and Unit pre-spawn enforcement (PLAN §12.3)', () => {
  it('PlatformProfile schema has all required fields, default testedAccelerators=[] never claims untested hardware, and matcher is fail-closed on unknown', () => {
    const p = buildLocalPlatformProfile();
    expect(PlatformProfileSchema.safeParse(p).success).toBe(true);
    expect(Array.isArray(p.testedAccelerators)).toBe(true);
    expect(p.testedAccelerators).toEqual([]);
    expect(p.vaultProtection).toBe('unknown');
    expect(typeof p.backgroundExecution).toBe('boolean');
    expect(typeof p.termuxSignatureMatch === 'string' || p.termuxSignatureMatch === null).toBe(true);

    expect(evaluatePlatformProfileMatch(p, undefined).ok).toBe(true);
    expect(evaluatePlatformProfileMatch(p, {}).ok).toBe(true);

    // Accelerator requirement must be in measured testedAccelerators, never assumed
    expect(evaluatePlatformProfileMatch(p, { requiredAccelerators: ['npu'] }).ok).toBe(false);
    const withNpuMeasured = buildLocalPlatformProfile({ testedAccelerators: ['npu'] });
    expect(evaluatePlatformProfileMatch(withNpuMeasured, { requiredAccelerators: ['npu'] }).ok).toBe(true);

    // Unknown vaultProtection never satisfies a security protection requirement
    expect(evaluatePlatformProfileMatch(p, { vaultProtection: ['dpapi'] }).ok).toBe(false);
    const dpapiProfile = buildLocalPlatformProfile({ vaultProtection: 'dpapi' });
    expect(evaluatePlatformProfileMatch(dpapiProfile, { vaultProtection: ['dpapi'] }).ok).toBe(true);

    // libc and backgroundExecution checks
    expect(evaluatePlatformProfileMatch(p, { libc: [p.libc] }).ok).toBe(true);
    const otherLibc = p.libc === 'glibc' ? 'musl' : 'glibc';
    expect(evaluatePlatformProfileMatch(p, { libc: [otherLibc] }).reasons[0]).toContain('libc_mismatch');
    const bgFalse = buildLocalPlatformProfile({ backgroundExecution: false });
    expect(evaluatePlatformProfileMatch(bgFalse, { backgroundExecution: true }).ok).toBe(false);

    // Invalid requirement shapes rejected early
    for (const bad of [
      { libc: [] },
      { libc: [''] },
      { vaultProtection: [123] },
      { backgroundExecution: 'yes' },
      'not-an-object',
    ]) {
      expect(() => validateUnitPlatformRequirements(bad)).toThrowError(/platformRequirements/);
    }
  });

  it('SubprocessUnitHost rejects incompatible requirements BEFORE child_process.fork (entry module never executes) and allows matching hosts', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pp-gate-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

    const writeUnitWithMarker = (tag: string) => {
      const marker = path.join(dir, `loaded-${tag}.marker`);
      const entry = path.join(dir, `unit-${tag}.mjs`);
      fs.writeFileSync(entry, `import fs from 'node:fs';\nfs.writeFileSync(${JSON.stringify(marker)}, 'executed');\nexport async function run(input) { return { ok: true, input }; }\n`, 'utf8');
      return { entry, marker };
    };

    // A: untested accelerator requirement -> rejected pre-fork
    const uA = writeUnitWithMarker('acc');
    const hostA = new SubprocessUnitHost({
      unitId: 'gate-unit-acc', entryPath: uA.entry, requestTimeoutMs: 10_000,
      platformRequirements: { requiredAccelerators: ['npu_never_tested'] },
      platformProfile: buildLocalPlatformProfile({ testedAccelerators: [] }),
    });
    cleanups.push(() => hostA.stop().catch(() => undefined));
    await expect(hostA.start()).rejects.toMatchObject({ code: 'PIG_PLATFORM_UNSUPPORTED' });
    expect(hostA.isRunning()).toBe(false);
    expect(hostA.pid).toBeUndefined();
    expect(fs.existsSync(uA.marker)).toBe(false); // fork never happened -> module side effect never ran

    // B: libc mismatch (deterministic synthetic profile) -> rejected pre-fork
    const uB = writeUnitWithMarker('libc');
    const hostB = new SubprocessUnitHost({
      unitId: 'gate-unit-libc', entryPath: uB.entry, requestTimeoutMs: 10_000,
      platformRequirements: { libc: ['glibc'] },
      platformProfile: buildLocalPlatformProfile({ libc: 'win32-ucrt/msvc' }),
    });
    cleanups.push(() => hostB.stop().catch(() => undefined));
    await expect(hostB.start()).rejects.toMatchObject({
      code: 'PIG_PLATFORM_UNSUPPORTED',
      details: { reason: 'platform_profile_mismatch' },
    });
    expect(hostB.pid).toBeUndefined();
    expect(fs.existsSync(uB.marker)).toBe(false);

    // C: matching requirements -> real child forked, module loaded (marker written), then stopped cleanly
    const uC = writeUnitWithMarker('match');
    const profileC = buildLocalPlatformProfile({ vaultProtection: 'dpapi', testedAccelerators: ['cpu_tested'] });
    const hostC = new SubprocessUnitHost({
      unitId: 'gate-unit-match', entryPath: uC.entry, requestTimeoutMs: 15_000,
      platformRequirements: { libc: [profileC.libc], vaultProtection: ['dpapi'], backgroundExecution: profileC.backgroundExecution, requiredAccelerators: ['cpu_tested'] },
      platformProfile: profileC,
    });
    cleanups.push(() => hostC.stop().catch(() => undefined));
    await hostC.start();
    expect(hostC.isRunning()).toBe(true);
    expect(fs.existsSync(uC.marker)).toBe(true);
    await hostC.stop();
    expect(hostC.isRunning()).toBe(false);
  }, 60_000);

  it('SubprocessUnitHost without platformRequirements keeps backward-compatible default startup', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-pp-compat-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const entry = path.join(dir, 'plain-unit.mjs');
    fs.writeFileSync(entry, 'export async function run(input) { return { doubled: input.n * 2 }; }\n', 'utf8');
    const host = new SubprocessUnitHost({ unitId: 'plain-compat-unit', entryPath: entry, requestTimeoutMs: 15_000 });
    cleanups.push(() => host.stop().catch(() => undefined));
    await host.start();
    expect(host.isRunning()).toBe(true);
    const out: any = await host.execute({ n: 21 }, { timeoutMs: 10000 });
    expect(JSON.stringify(out)).toContain('42');
    await host.stop();
    expect(host.isRunning()).toBe(false);
  }, 60_000);

  it('PLAN text reflects implemented MCP OAuth/Streamable HTTP, token chain verify, Vault CLI bridges and Platform Profile pre-spawn gate', () => {
    const plan = fs.readFileSync(path.join(process.cwd(), 'PLAN.md'), 'utf8');
    expect(plan).not.toContain('Streamable HTTP/OAuth 客户端属后续规划项');
    expect(plan).not.toContain('跨跳令牌链验签仍是待深化项');
    expect(plan).not.toContain('macOS Keychain/Linux Secret Service D-Bus 原生桥属后续项');
    expect(plan).not.toContain('通知监听桥（规划）');
    expect(plan).not.toContain('完整 Unit 启动前强校验继续完善');
    expect(plan).toContain('F-39/F-40');
  });
});
