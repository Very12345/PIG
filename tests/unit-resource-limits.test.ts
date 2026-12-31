import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubprocessUnitHost } from '../packages/runtime/src/unit-host.js';
import {
  validateUnitResourceLimits,
  planUnitProcessResourceLaunch,
} from '../packages/runtime/src/process-resource-limits.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

function writeFixtureUnit(dir: string, tag: string): { entry: string; dir: string } {
  const unitDir = path.join(dir, `unit-${tag}`);
  fs.mkdirSync(unitDir, { recursive: true });
  const entry = path.join(unitDir, 'entry.mjs');
  fs.writeFileSync(entry, [
    `import fs from 'node:fs';`,
    `export async function run(input) {`,
    `  if (input?.mode === 'execArgv') return { execArgv: process.execArgv };`,
    `  if (input?.mode === 'echo') return { doubled: input.n * 2 };`,
    `  if (input?.mode === 'oom') {`,
    `    const held = [];`,
    `    for (let i = 0; i < 800; i++) held.push(new Array(131072).fill(i));`,
    `    fs.writeFileSync(input.marker, 'oom loop finished');`,
    `    return { finished: true, heldLen: held.length };`,
    `  }`,
    `  if (input?.mode === 'limitsOnly') {`,
    `    return { limitsText: fs.readFileSync('/proc/self/limits', 'utf8') };`,
    `  }`,
    `  if (input?.mode === 'fsizeBomb') {`,
    `    const fd = fs.openSync(input.filePath, 'w');`,
    `    const chunk = Buffer.alloc(262144, 65);`,
    `    let written = 0;`,
    `    let writeErr = null;`,
    `    try {`,
    `      for (let i = 0; i < 32; i++) { written += fs.writeSync(fd, chunk, 0, chunk.length); }`,
    `    } catch (e) { writeErr = (e && (e.code || e.message)) || 'ERR'; }`,
    `    try { fs.closeSync(fd); } catch {}`,
    `    return { written, writeErr };`,
    `  }`,
    `  return { ok: true };`,
    `}`,
    ``,
  ].join('\n'), 'utf8');
  return { entry, dir: unitDir };
}

function parseProcLimitSoft(limitsText: string, label: string): number {
  const line = limitsText.split('\n').find((l) => l.startsWith(label));
  if (!line) throw new Error(`limit line '${label}' not found in:\n${limitsText}`);
  const rest = line.slice(label.length);
  const numeric = rest.trim().split(/\s+/).filter((t) => /^\d+$/.test(t)).map(Number);
  if (numeric.length === 0) throw new Error(`No numeric soft limit for '${label}': ${line}`);
  return numeric[0]!;
}

describe('F-51 SubprocessUnitHost V8 heap & POSIX rlimit hard resource limits (README §6 P0 OS boundary)', () => {
  it('validateUnitResourceLimits rejects unknown keys (silent-typo guard), non-integers, out-of-range and non-objects with PIG_INVALID_ARGUMENT', () => {
    for (const bad of [
      null, // null explicitly allowed? validate(null) returns undefined by design -> filter below
      'x',
      [],
      { maxMemoryBytes: 1024 }, // typo/unsupported key must NEVER silently no-op
      { maxHeapMb: 0 },
      { maxHeapMb: 16 },
      { maxHeapMb: 12.5 },
      { maxHeapMb: '512' },
      { maxHeapMb: NaN },
      { maxHeapMb: Infinity },
      { maxCpuSeconds: 0 },
      { maxCpuSeconds: -3 },
      { maxFileSizeBytes: 10 }, // below 1024 min
      { maxOpenFiles: 4 }, // below 64 min
    ]) {
      if (bad === null) continue;
      let code: string | undefined;
      try { validateUnitResourceLimits(bad); } catch (e: any) { code = e?.code; }
      expect(code, JSON.stringify(bad)).toBe('PIG_INVALID_ARGUMENT');
    }

    expect(validateUnitResourceLimits(undefined)).toBeUndefined();
    expect(validateUnitResourceLimits({})).toBeUndefined();
    const ok = validateUnitResourceLimits({ maxHeapMb: 256, maxCpuSeconds: 5, maxFileSizeBytes: 2048, maxOpenFiles: 128 });
    expect(ok).toEqual({ maxHeapMb: 256, maxCpuSeconds: 5, maxFileSizeBytes: 2048, maxOpenFiles: 128 });
  });

  it('planUnitProcessResourceLaunch wraps fork with prlimit only for POSIX limits on Linux with prlimit, and fails closed elsewhere', () => {
    const heapOnly = planUnitProcessResourceLaunch({ limits: { maxHeapMb: 128 }, platform: 'win32', prlimitExists: false });
    expect(heapOnly.usePrlimit).toBe(false);
    expect(heapOnly.forkExecArgv).toEqual(['--max-old-space-size=128']);
    expect(heapOnly.applied).toMatchObject({ heapMb: 128, mechanism: 'v8_heap_only' });

    const defHeap = planUnitProcessResourceLaunch({ limits: undefined, platform: 'linux', prlimitExists: true });
    expect(defHeap.forkExecArgv).toEqual(['--max-old-space-size=1024']);

    const posix = planUnitProcessResourceLaunch({
      limits: { maxHeapMb: 256, maxCpuSeconds: 5, maxFileSizeBytes: 1048576, maxOpenFiles: 128 },
      platform: 'linux', prlimitExists: true, prlimitPath: '/usr/bin/prlimit', nodeExecPath: '/usr/bin/node',
    });
    expect(posix.usePrlimit).toBe(true);
    expect(posix.execPathOverride).toBe('/usr/bin/prlimit');
    expect(posix.forkExecArgv).toEqual([
      '--cpu=5', '--fsize=1048576', '--nofile=128', '--', '/usr/bin/node', '--max-old-space-size=256',
    ]);

    for (const plat of ['win32', 'darwin']) {
      let code: string | undefined;
      try { planUnitProcessResourceLaunch({ limits: { maxCpuSeconds: 5 }, platform: plat, prlimitExists: false }); } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_PLATFORM_UNSUPPORTED');
    }
    let codeMiss: string | undefined;
    try { planUnitProcessResourceLaunch({ limits: { maxOpenFiles: 128 }, platform: 'linux', prlimitExists: false }); } catch (e: any) { codeMiss = e?.code; }
    expect(codeMiss).toBe('PIG_PLATFORM_UNSUPPORTED');
  });

  it('real fork enforces custom maxHeapMb via V8 OOM before huge allocation completes, rejects invalid limits pre-spawn, and keeps 1024 default when omitted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-rlim-heap-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

    // 1) Default unchanged when resourceLimits omitted
    const uDef = writeFixtureUnit(dir, 'default');
    const hostDef = new SubprocessUnitHost({ unitId: 'rlim-def', entryPath: uDef.entry, requestTimeoutMs: 20_000 });
    cleanups.push(() => hostDef.stop().catch(() => undefined));
    await hostDef.start();
    const defOut: any = await hostDef.execute({ mode: 'execArgv' }, { timeoutMs: 15_000 });
    expect(defOut.execArgv).toContain('--max-old-space-size=1024');
    expect(hostDef.getResourceLimitsStatus()).toMatchObject({ configured: {}, applied: { heapMb: 1024, mechanism: 'v8_heap_only' } });
    await hostDef.stop();

    // 2) Custom maxHeapMb=128 applied and child boots + runs normal requests
    const uOk = writeFixtureUnit(dir, 'heap-ok');
    const hostOk = new SubprocessUnitHost({ unitId: 'rlim-ok', entryPath: uOk.entry, requestTimeoutMs: 20_000, resourceLimits: { maxHeapMb: 128 } });
    cleanups.push(() => hostOk.stop().catch(() => undefined));
    await hostOk.start();
    const okOut: any = await hostOk.execute({ mode: 'execArgv' }, { timeoutMs: 15_000 });
    expect(okOut.execArgv).toContain('--max-old-space-size=128');
    expect(okOut.execArgv).not.toContain('--max-old-space-size=1024');
    const echoOut: any = await hostOk.execute({ mode: 'echo', n: 6 }, { timeoutMs: 15_000 });
    expect(JSON.stringify(echoOut)).toContain('12');
    expect(hostOk.getResourceLimitsStatus().applied).toMatchObject({ heapMb: 128, mechanism: 'v8_heap_only' });
    await hostOk.stop();

    // 3) maxHeapMb=96 stops ~800MB allocation attempt via V8 OOM (marker file after loop never written)
    const uOom = writeFixtureUnit(dir, 'heap-oom');
    const marker = path.join(uOom.dir, 'oom-completed.marker');
    const hostOom = new SubprocessUnitHost({
      unitId: 'rlim-oom', entryPath: uOom.entry, requestTimeoutMs: 25_000,
      resourceLimits: { maxHeapMb: 96 }, maxRestartsPerWindow: 1,
    });
    cleanups.push(() => hostOom.stop().catch(() => undefined));
    await hostOom.start();
    let rejected = false;
    try { await hostOom.execute({ mode: 'oom', marker }, { timeoutMs: 25_000 }); } catch { rejected = true; }
    expect(rejected).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    await hostOom.stop();

    // 4) Constructor rejects invalid resourceLimits synchronously (never even constructs an unlimited child)
    expect(() => new SubprocessUnitHost({ unitId: 'bad-rl', entryPath: uOk.entry, resourceLimits: { maxHeapMb: 4 } })).toThrowError(/resourceLimits/);
  }, 90_000);

  it('POSIX rlimits fail closed pre-spawn on non-Linux, and on Linux apply exact kernel limits verified via /proc/self/limits and physical file size cap', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-rlim-posix-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const u = writeFixtureUnit(dir, 'posix');

    if (process.platform !== 'linux') {
      const host = new SubprocessUnitHost({
        unitId: 'posix-deny', entryPath: u.entry, requestTimeoutMs: 15_000,
        resourceLimits: { maxCpuSeconds: 5 },
      });
      cleanups.push(() => host.stop().catch(() => undefined));
      await expect(host.start()).rejects.toMatchObject({
        code: 'PIG_PLATFORM_UNSUPPORTED',
        details: { reason: 'posix_rlimit_requires_linux_prlimit' },
      });
      expect(host.pid).toBeUndefined();
      expect(host.isRunning()).toBe(false);
      // maxHeapMb alone is NOT POSIX rlimit and must still work on non-Linux
      const hostHeapOnly = new SubprocessUnitHost({
        unitId: 'posix-heap-only', entryPath: u.entry, requestTimeoutMs: 15_000,
        resourceLimits: { maxHeapMb: 256 },
      });
      cleanups.push(() => hostHeapOnly.stop().catch(() => undefined));
      await hostHeapOnly.start();
      const st: any = await hostHeapOnly.getResourceLimitsStatus();
      expect(st.applied.mechanism).toBe('v8_heap_only');
      await hostHeapOnly.stop();
      return;
    }

    // Linux: real prlimit wrapper with live IPC roundtrip + exact kernel limits + file size hard cap
    expect(fs.existsSync('/usr/bin/prlimit')).toBe(true);
    const host = new SubprocessUnitHost({
      unitId: 'posix-linux', entryPath: u.entry, requestTimeoutMs: 25_000,
      resourceLimits: { maxHeapMb: 256, maxCpuSeconds: 17, maxFileSizeBytes: 1_048_576, maxOpenFiles: 256 },
    });
    cleanups.push(() => host.stop().catch(() => undefined));
    await host.start();
    expect(host.isRunning()).toBe(true);
    expect(host.getResourceLimitsStatus()).toMatchObject({
      applied: { heapMb: 256, mechanism: 'prlimit_exec_wrapper', posixRlimits: { cpu: 17, fsize: 1_048_576, nofile: 256 } },
    });

    const lim: any = await host.execute({ mode: 'limitsOnly' }, { timeoutMs: 15_000 });
    expect(parseProcLimitSoft(lim.limitsText, 'Max cpu time')).toBe(17);
    expect(parseProcLimitSoft(lim.limitsText, 'Max open files')).toBe(256);
    expect(parseProcLimitSoft(lim.limitsText, 'Max file size')).toBe(1_048_576);

    const filePath = path.join(dir, 'capped-write.bin');
    let fsizeRejected = false;
    let fsizeOut: any;
    try { fsizeOut = await host.execute({ mode: 'fsizeBomb', filePath }, { timeoutMs: 20_000 }); } catch { fsizeRejected = true; }
    expect(fs.existsSync(filePath)).toBe(true);
    const diskSize = fs.statSync(filePath).size;
    // Kernel RLIMIT_FSIZE guarantees file never exceeds 1 MiB despite unit attempting 8 MiB
    expect(diskSize).toBeLessThanOrEqual(1_048_576);
    expect(diskSize).toBeLessThan(8 * 1_048_576);
    if (!fsizeRejected) expect(fsizeOut.written).toBeLessThanOrEqual(1_048_576);
    await host.stop();
  }, 90_000);
});
