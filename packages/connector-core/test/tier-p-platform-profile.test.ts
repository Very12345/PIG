import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TierPConnectorHost } from '../src/tier-p-host.js';
import {
  buildConnectorLocalPlatformProfile,
  evaluateConnectorPlatformMatch,
  validateConnectorPlatformRequirements,
  resolveConnectorPlatformRequirements,
} from '../src/connector-platform-profile.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function waitFor(cond: () => boolean, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error('waitFor timeout');
    await new Promise((r) => setTimeout(r, 20));
  }
}

function makeChild(root: string, tag: string): { script: string; marker: string } {
  const dir = path.join(root, `c-${tag}-${Math.random().toString(36).slice(2, 6)}`);
  fs.mkdirSync(dir, { recursive: true });
  const marker = path.join(dir, 'spawned-pid.txt');
  const script = path.join(dir, 'child.mjs');
  fs.writeFileSync(script, [
    `import fs from 'node:fs';`,
    `fs.writeFileSync(${JSON.stringify(marker)}, String(process.pid));`,
    `setInterval(() => {}, 10000);`,
    ``,
  ].join('\n'), 'utf8');
  return { script, marker };
}

function mkHost(script: string, extra: Record<string, unknown> = {}): TierPConnectorHost {
  const h = new TierPConnectorHost({
    command: process.execPath,
    args: [script],
    cwd: path.dirname(script),
    timeoutMs: 15_000,
    ...extra,
  } as any);
  cleanups.push(async () => { try { await h.close(); } catch { /* ignore */ } });
  return h;
}

describe('F-65 TierPConnectorHost pre-spawn Platform Profile gate (platformRequirements)', () => {
  it('validateConnectorPlatformRequirements, evaluateConnectorPlatformMatch and resolveConnectorPlatformRequirements rules', () => {
    for (const bad of [{ libc: [] }, { backgroundExecution: 'yes' }, { vaultProtection: [123] }, 'x']) {
      let code: string | undefined;
      try { validateConnectorPlatformRequirements(bad); } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_INVALID_ARGUMENT');
    }
    const p = buildConnectorLocalPlatformProfile({ vaultProtection: 'unknown', testedAccelerators: [] });
    expect(evaluateConnectorPlatformMatch(p, undefined).ok).toBe(true);
    expect(evaluateConnectorPlatformMatch(p, { libc: ['not-our-libc'] }).reasons[0]).toContain('libc_mismatch');
    expect(evaluateConnectorPlatformMatch(p, { vaultProtection: ['dpapi'] }).reasons[0]).toContain('vault_protection_mismatch');
    expect(evaluateConnectorPlatformMatch(p, { requiredAccelerators: ['npu'] }).ok).toBe(false);
    const bgFalse = buildConnectorLocalPlatformProfile({ backgroundExecution: false });
    expect(evaluateConnectorPlatformMatch(bgFalse, { backgroundExecution: true }).ok).toBe(false);

    expect(resolveConnectorPlatformRequirements({ platformRequirements: { libc: ['a'] }, sandbox: { platformRequirements: { libc: ['b'] } } })).toEqual({ libc: ['a'] });
    expect(resolveConnectorPlatformRequirements({ sandbox: { platformRequirements: { libc: ['b'] } } })).toEqual({ libc: ['b'] });
    expect(resolveConnectorPlatformRequirements({ platformRequirements: { libc: ['a'] } }, { libc: ['c'] })).toEqual({ libc: ['c'] });

    const cmSrc = fs.readFileSync('packages/connector-core/src/connector-manager.ts', 'utf8');
    expect(cmSrc).toContain('platformRequirements: resolveConnectorPlatformRequirements(mergedHint as Record<string, unknown>)');
  });

  it('rejects pre-spawn on accelerator and vaultProtection mismatches (child marker never written, resource launch plan not applied)', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tp-pp-deny-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

    const c1 = makeChild(root, 'acc');
    const h1 = mkHost(c1.script, {
      platformRequirements: { requiredAccelerators: ['npu_never_tested'] },
      platformProfile: buildConnectorLocalPlatformProfile({ testedAccelerators: [] }),
    });
    let e1: any;
    try { h1.ensureStarted(); } catch (e) { e1 = e; }
    expect(e1?.code).toBe('PIG_PLATFORM_UNSUPPORTED');
    expect(e1?.details?.reason).toBe('platform_profile_mismatch');
    expect(e1?.details?.reasons?.[0]).toContain('accelerator_untested_or_unsupported');
    expect(fs.existsSync(c1.marker)).toBe(false);
    expect(h1.getResourceLimitsStatus().applied).toBeNull();

    const c2 = makeChild(root, 'vault');
    const h2 = mkHost(c2.script, {
      platformRequirements: { vaultProtection: ['dpapi'] },
      platformProfile: buildConnectorLocalPlatformProfile({ vaultProtection: 'unknown' }),
    });
    let e2: any;
    try { h2.ensureStarted(); } catch (e) { e2 = e; }
    expect(e2?.code).toBe('PIG_PLATFORM_UNSUPPORTED');
    expect(e2?.details?.reasons?.[0]).toContain('vault_protection_mismatch');
    expect(fs.existsSync(c2.marker)).toBe(false);

    // Constructor rejects invalid requirements/profile schemas before any spawn
    expect(() => mkHost(c1.script, { platformRequirements: { libc: [] } })).toThrowError(/platformRequirements/);
    expect(() => mkHost(c1.script, { platformProfile: { platform: 'x' } })).toThrow();
    expect(fs.existsSync(c1.marker)).toBe(false);
  });

  it('matching synthetic profile allows real child spawn with matching PID; omitted requirements unchanged', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tp-pp-ok-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
    const profile = buildConnectorLocalPlatformProfile({ vaultProtection: 'dpapi', testedAccelerators: ['cpu_tested'] });

    const c1 = makeChild(root, 'ok');
    const h1 = mkHost(c1.script, {
      platformRequirements: { libc: [profile.libc], vaultProtection: ['dpapi'], requiredAccelerators: ['cpu_tested'] },
      platformProfile: profile,
    });
    const p1 = h1.ensureStarted();
    await waitFor(() => fs.existsSync(c1.marker));
    expect(Number(fs.readFileSync(c1.marker, 'utf8'))).toBe(p1.pid);
    await h1.close();

    const c2 = makeChild(root, 'def');
    const h2 = mkHost(c2.script);
    const p2 = h2.ensureStarted();
    await waitFor(() => fs.existsSync(c2.marker));
    expect(Number(fs.readFileSync(c2.marker, 'utf8'))).toBe(p2.pid);
    await h2.close();
  }, 30_000);
});
