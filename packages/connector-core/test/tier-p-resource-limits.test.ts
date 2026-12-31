import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { TierPConnectorHost } from '../src/tier-p-host.js';
import {
  validatePosixRlimits,
  planPosixRlimitCommand,
  resolveManifestPosixRlimits,
} from '../src/posix-rlimits.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function waitJson(filePath: string, timeoutMs = 15_000): Promise<any> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if (fs.existsSync(filePath)) {
        const txt = fs.readFileSync(filePath, 'utf8');
        if (txt.trim()) return JSON.parse(txt);
      }
    } catch { /* partial read, retry */ }
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for child JSON output at ${filePath}`);
}

function makeChildScript(root: string): { script: string; dir: string } {
  const dir = path.join(root, `child-${Math.random().toString(36).slice(2, 8)}`);
  fs.mkdirSync(dir, { recursive: true });
  const script = path.join(dir, 'child.mjs');
  fs.writeFileSync(script, [
    `import fs from 'node:fs';`,
    `const [mode, outPath, targetFile, markerPath] = process.argv.slice(2);`,
    `if (mode === 'limits') {`,
    `  const limitsText = fs.existsSync('/proc/self/limits') ? fs.readFileSync('/proc/self/limits', 'utf8') : '';`,
    `  fs.writeFileSync(markerPath, 'spawned');`,
    `  fs.writeFileSync(outPath, JSON.stringify({ pid: process.pid, limitsText }));`,
    `} else if (mode === 'fsize') {`,
    `  const fd = fs.openSync(targetFile, 'w');`,
    `  const chunk = Buffer.alloc(262144, 67);`,
    `  let written = 0, writeErr = null;`,
    `  try { for (let i = 0; i < 32; i++) written += fs.writeSync(fd, chunk, 0, chunk.length); }`,
    `  catch (e) { writeErr = (e && (e.code || e.message)) || 'ERR'; }`,
    `  try { fs.closeSync(fd); } catch {}`,
    `  fs.writeFileSync(markerPath, 'spawned');`,
    `  fs.writeFileSync(outPath, JSON.stringify({ written, writeErr, pid: process.pid }));`,
    `} else {`,
    `  fs.writeFileSync(markerPath, 'spawned');`,
    `  fs.writeFileSync(outPath, JSON.stringify({ pid: process.pid, ok: true }));`,
    `}`,
    `setInterval(() => {}, 10000);`,
    ``,
  ].join('\n'), 'utf8');
  return { script, dir };
}

function parseSoft(limitsText: string, label: string): number {
  const line = limitsText.split('\n').find((l) => l.startsWith(label));
  if (!line) throw new Error(`missing ${label} in limits output`);
  const nums = line.slice(label.length).trim().split(/\s+/).filter((t) => /^\d+$/.test(t)).map(Number);
  return nums[0]!;
}

function mkHost(script: string, argsExtra: string[], limits?: Record<string, unknown>): TierPConnectorHost {
  const h = new TierPConnectorHost({
    command: process.execPath,
    args: [script, ...argsExtra],
    cwd: path.dirname(script),
    timeoutMs: 15_000,
    ...(limits !== undefined ? { resourceLimits: limits as any } : {}),
  });
  cleanups.push(async () => { try { await h.close(); } catch { /* ignore */ } });
  return h;
}

describe('F-64 TierPConnectorHost POSIX rlimit resourceLimits via prlimit command wrapper (ConnectorManager pass-through)', () => {
  it('validatePosixRlimits, planPosixRlimitCommand and resolveManifestPosixRlimits enforce key whitelist, fail-closed non-Linux and exact argv', () => {
    expect(validatePosixRlimits(undefined)).toBeUndefined();
    expect(validatePosixRlimits({})).toBeUndefined();
    for (const bad of [
      { maxMemoryBytes: 1024 }, // rejected explicitly for arbitrary command wrapper (no RLIMIT_AS on Node)
      { maxHeapMb: 128 },
      { foo: 1 },
      { maxCpuSeconds: 0 },
      { maxFileSizeBytes: 10 },
      { maxOpenFiles: 4 },
      'str',
    ]) {
      let code: string | undefined;
      try { validatePosixRlimits(bad); } catch (e: any) { code = e?.code; }
      expect(code, JSON.stringify(bad)).toBe('PIG_INVALID_ARGUMENT');
    }

    const direct = planPosixRlimitCommand({ command: '/bin/echo', args: ['hi'], limits: undefined, platform: 'linux', prlimitExists: true });
    expect(direct.command).toBe('/bin/echo');
    expect(direct.args).toEqual(['hi']);
    expect(direct.applied.mechanism).toBe('direct_spawn');

    const wrapped = planPosixRlimitCommand({
      command: 'python3', args: ['script.py'], limits: { maxCpuSeconds: 5, maxFileSizeBytes: 4096, maxOpenFiles: 128 },
      platform: 'linux', prlimitPath: '/usr/bin/prlimit', prlimitExists: true,
    });
    expect(wrapped.command).toBe('/usr/bin/prlimit');
    expect(wrapped.args).toEqual(['--cpu=5', '--fsize=4096', '--nofile=128', '--', 'python3', 'script.py']);
    expect(wrapped.applied).toEqual({ mechanism: 'prlimit_spawn_wrapper', posixRlimits: { cpu: 5, fsize: 4096, nofile: 128 } });

    for (const [platform, exists, expectedReason] of [
      ['win32', false, 'posix_rlimit_requires_linux_prlimit'],
      ['linux', false, 'prlimit_binary_missing'],
    ] as const) {
      let err: any;
      try { planPosixRlimitCommand({ command: 'x', args: [], limits: { maxCpuSeconds: 3 }, platform, prlimitExists: exists }); } catch (e) { err = e; }
      expect(err?.code).toBe('PIG_PLATFORM_UNSUPPORTED');
      expect(err?.details?.reason).toBe(expectedReason);
    }

    expect(resolveManifestPosixRlimits({ resourceLimits: { maxCpuSeconds: 3 }, sandbox: { resourceLimits: { maxCpuSeconds: 9 } } })).toEqual({ maxCpuSeconds: 3 });
    expect(resolveManifestPosixRlimits({ sandbox: { resourceLimits: { maxCpuSeconds: 9 } } })).toEqual({ maxCpuSeconds: 9 });
    expect(resolveManifestPosixRlimits({ resourceLimits: { maxCpuSeconds: 3 } }, { maxOpenFiles: 128 })).toEqual({ maxOpenFiles: 128 });

    const cmSrc = fs.readFileSync('packages/connector-core/src/connector-manager.ts', 'utf8');
    expect(cmSrc).toContain('resourceLimits: resolveManifestPosixRlimits(mergedHint as Record<string, unknown>)');
  });

  it('omitted resourceLimits spawns child directly with zero wrapper (PID equals child process.pid) on all platforms', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tierp-def-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
    const { script, dir } = makeChildScript(root);
    const marker = path.join(dir, 'm.txt');
    const out = path.join(dir, 'o.json');
    const host = mkHost(script, ['echo', out, '', marker]);
    const proc = host.ensureStarted();
    const data = await waitJson(out);
    expect(data.pid).toBe(proc.pid);
    expect(fs.existsSync(marker)).toBe(true);
    expect(host.getResourceLimitsStatus()).toMatchObject({ configured: {}, applied: { mechanism: 'direct_spawn' } });
    await host.close();
  }, 45_000);

  it('non-Linux fails closed synchronously in ensureStarted BEFORE spawn (child marker and out files never created)', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tierp-deny-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });
    const { script, dir } = makeChildScript(root);
    const marker = path.join(dir, 'never.marker');
    const out = path.join(dir, 'never.json');

    const host = mkHost(script, ['echo', out, '', marker], { maxCpuSeconds: 5 });
    if (process.platform !== 'linux') {
      let caught: any;
      try { host.ensureStarted(); } catch (e) { caught = e; }
      expect(caught?.code).toBe('PIG_PLATFORM_UNSUPPORTED');
      expect(caught?.details?.reason).toBe('posix_rlimit_requires_linux_prlimit');
      expect(fs.existsSync(marker)).toBe(false);
      expect(fs.existsSync(out)).toBe(false);
      expect(host.getResourceLimitsStatus().applied).toBeNull();
    }

    // Invalid limits rejected at constructor time on ALL platforms (never reaches ensureStarted)
    expect(() => mkHost(script, ['echo', out, '', marker], { maxMemoryBytes: 1024 })).toThrowError(/resourceLimits/);
  }, 30_000);

  it('Linux applies real kernel rlimits via prlimit exec wrapper preserving PID and pipes, capping physical file writes', async () => {
    if (process.platform !== 'linux') return; // executed on GitHub Actions ubuntu-latest
    expect(fs.existsSync('/usr/bin/prlimit')).toBe(true);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tierp-linux-'));
    cleanups.push(() => { try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* ignore */ } });

    const c1 = makeChildScript(root);
    const h1 = mkHost(c1.script, ['limits', path.join(c1.dir, 'o.json'), '', path.join(c1.dir, 'm.txt')], {
      maxCpuSeconds: 19, maxFileSizeBytes: 1_048_576, maxOpenFiles: 256,
    });
    const p1 = h1.ensureStarted();
    const d1 = await waitJson(path.join(c1.dir, 'o.json'));
    expect(d1.pid).toBe(p1.pid); // execvp replaced prlimit image in-place: exact same PID, stdio pipes intact
    expect(parseSoft(d1.limitsText, 'Max cpu time')).toBe(19);
    expect(parseSoft(d1.limitsText, 'Max open files')).toBe(256);
    expect(parseSoft(d1.limitsText, 'Max file size')).toBe(1_048_576);
    expect(h1.getResourceLimitsStatus().applied).toMatchObject({
      mechanism: 'prlimit_spawn_wrapper', posixRlimits: { cpu: 19, fsize: 1_048_576, nofile: 256 },
    });
    await h1.close();

    const c2 = makeChildScript(root);
    const target = path.join(c2.dir, 'capped.bin');
    const h2 = mkHost(c2.script, ['fsize', path.join(c2.dir, 'o.json'), target, path.join(c2.dir, 'm.txt')], { maxFileSizeBytes: 1_048_576 });
    h2.ensureStarted();
    const d2 = await waitJson(path.join(c2.dir, 'o.json'));
    expect(fs.statSync(target).size).toBeLessThanOrEqual(1_048_576);
    expect(fs.statSync(target).size).toBeLessThan(8 * 1_048_576);
    expect(d2.written).toBeLessThanOrEqual(1_048_576);
    await h2.close();
  }, 60_000);
});
