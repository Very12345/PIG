import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PluginSandboxHost } from '../packages/runtime/src/plugin-sandbox-host.js';
import { resolvePluginResourceLimits } from '../packages/runtime/src/process-resource-limits.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

function makePluginDir(root: string, tag: string): string {
  const pdir = path.join(root, `plug-${tag}`);
  fs.mkdirSync(pdir, { recursive: true });
  fs.writeFileSync(path.join(pdir, 'cap.mjs'), [
    `import fs from 'node:fs';`,
    `export async function run(input) {`,
    `  if (input?.mode === 'execArgv') return { execArgv: process.execArgv, pid: process.pid };`,
    `  if (input?.mode === 'echo') return { doubled: input.n * 2 };`,
    `  if (input?.mode === 'oom') {`,
    `    const held = [];`,
    `    for (let i = 0; i < 900; i++) held.push(new Array(131072).fill(i));`,
    `    fs.writeFileSync(input.marker, 'oom loop finished');`,
    `    return { finished: true, n: held.length };`,
    `  }`,
    `  if (input?.mode === 'limitsOnly') return { limitsText: fs.readFileSync('/proc/self/limits', 'utf8') };`,
    `  if (input?.mode === 'fsizeBomb') {`,
    `    const fd = fs.openSync(input.filePath, 'w');`,
    `    const chunk = Buffer.alloc(262144, 66);`,
    `    let written = 0, writeErr = null;`,
    `    try { for (let i = 0; i < 32; i++) written += fs.writeSync(fd, chunk, 0, chunk.length); }`,
    `    catch (e) { writeErr = (e && (e.code || e.message)) || 'ERR'; }`,
    `    try { fs.closeSync(fd); } catch {}`,
    `    return { written, writeErr };`,
    `  }`,
    `  return { ok: true };`,
    `}`,
    ``,
  ].join('\n'), 'utf8');
  return pdir;
}

function mkHost(pdir: string, pluginId: string, extra: Record<string, unknown> = {}): PluginSandboxHost {
  const host = new PluginSandboxHost({
    pluginId,
    pluginDir: pdir,
    manifest: { id: pluginId, version: '1.0.0' },
    nodeId: 'node-plugin-rlim',
    hasEntry: false,
    serviceSurface: { namespaces: {}, functions: [] },
    defaultTimeoutMs: 25_000,
    onServiceCall: async () => null,
    onFetch: async () => ({}),
    onGetConfig: () => ({}),
    onSetConfig: async (p) => p,
    onPutSecret: async () => 'ref_x',
    onGetSecret: async () => null,
    ...extra,
  } as any);
  cleanups.push(async () => { try { await host.stop(1000); } catch { /* ignore */ } });
  return host;
}

function parseSoft(limitsText: string, label: string): number {
  const line = limitsText.split('\n').find((l) => l.startsWith(label));
  if (!line) throw new Error(`missing limit line ${label}`);
  const nums = line.slice(label.length).trim().split(/\s+/).filter((t) => /^\d+$/.test(t)).map(Number);
  return nums[0]!;
}

describe('F-53 PluginSandboxHost & manifest resourceLimits (closing F-51 boundary item 2)', () => {
  it('omitted resourceLimits keeps default --max-old-space-size=512 (no prlimit) and real plugin IPC echo roundtrip works', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-plim-def-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const pdir = makePluginDir(dir, 'def');
    const host = mkHost(pdir, 'plug-rlim-def');
    await host.initialize({});
    expect(host.getResourceLimitsStatus()).toMatchObject({ configured: {}, applied: { heapMb: 512, mechanism: 'v8_heap_only' } });
    const argOut: any = await host.runCapability({ capabilityId: 'c.argv', scriptPath: 'cap.mjs', input: { mode: 'execArgv' }, config: {}, timeoutMs: 15_000 });
    expect(argOut.execArgv).toContain('--max-old-space-size=512');
    expect(argOut.execArgv).not.toContain('--max-old-space-size=1024');
    const echo: any = await host.runCapability({ capabilityId: 'c.echo', scriptPath: 'cap.mjs', input: { mode: 'echo', n: 7 }, config: {}, timeoutMs: 15_000 });
    expect(echo.doubled).toBe(14);
    await host.stop(1000);
  }, 60_000);

  it('custom maxHeapMb=160 applies to plugin child and maxHeapMb=96 aborts huge allocation via V8 OOM before marker written', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-plim-heap-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

    const okDir = makePluginDir(dir, 'ok');
    const hostOk = mkHost(okDir, 'plug-rlim-ok', { resourceLimits: { maxHeapMb: 160 } });
    await hostOk.initialize({});
    const argOut: any = await hostOk.runCapability({ capabilityId: 'c.argv', scriptPath: 'cap.mjs', input: { mode: 'execArgv' }, config: {}, timeoutMs: 15_000 });
    expect(argOut.execArgv).toContain('--max-old-space-size=160');
    expect(argOut.execArgv).not.toContain('--max-old-space-size=512');
    await hostOk.stop(1000);

    const oomDir = makePluginDir(dir, 'oom');
    const marker = path.join(oomDir, 'oom-finished.marker');
    const hostOom = mkHost(oomDir, 'plug-rlim-oom', { resourceLimits: { maxHeapMb: 96 } });
    await hostOom.initialize({});
    let rejected = false;
    try {
      await hostOom.runCapability({ capabilityId: 'c.oom', scriptPath: 'cap.mjs', input: { mode: 'oom', marker }, config: {}, timeoutMs: 20_000 });
    } catch { rejected = true; }
    expect(rejected).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    await hostOom.stop(1000);
  }, 90_000);

  it('resolvePluginResourceLimits precedence and manifest pass-through in plugin-ecosystem; invalid manifest limits fail closed; non-Linux POSIX rlimit fail closed pre-fork', async () => {
    expect(resolvePluginResourceLimits(undefined)).toBeUndefined();
    expect(resolvePluginResourceLimits({ resourceLimits: { maxHeapMb: 200 }, sandbox: { resourceLimits: { maxHeapMb: 300 } } })).toEqual({ maxHeapMb: 200 });
    expect(resolvePluginResourceLimits({ sandbox: { resourceLimits: { maxHeapMb: 220 } } })).toEqual({ maxHeapMb: 220 });
    expect(resolvePluginResourceLimits({ resourceLimits: { maxHeapMb: 200 } }, { maxHeapMb: 140 })).toEqual({ maxHeapMb: 140 });
    let vCode: string | undefined;
    try { resolvePluginResourceLimits({ resourceLimits: { maxMemoryBytes: 1024 } }); } catch (e: any) { vCode = e?.code; }
    expect(vCode).toBe('PIG_INVALID_ARGUMENT');

    const ecoSrc = fs.readFileSync('packages/runtime/src/plugin-ecosystem.ts', 'utf8');
    expect(ecoSrc).toContain('resourceLimits: resolvePluginResourceLimits(manifest as unknown as Record<string, unknown>)');

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-plim-gate-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const pdir = makePluginDir(dir, 'gate');

    // Constructor rejects invalid resourceLimits synchronously (before any spawn)
    expect(() => mkHost(pdir, 'plug-bad', { resourceLimits: { maxHeapMb: 2 } })).toThrowError(/resourceLimits/);

    if (process.platform !== 'linux') {
      const host = mkHost(pdir, 'plug-posix-deny', { resourceLimits: { maxCpuSeconds: 5 } });
      await expect(host.initialize({})).rejects.toMatchObject({
        code: 'PIG_PLATFORM_UNSUPPORTED',
        details: { reason: 'posix_rlimit_requires_linux_prlimit' },
      });
      expect(host.pid).toBeUndefined();
      expect(host.isRunning()).toBe(false);

      // maxHeapMb-only still works on Windows/macOS
      const h2 = mkHost(pdir, 'plug-heap-only', { resourceLimits: { maxHeapMb: 180 } });
      await h2.initialize({});
      expect(h2.getResourceLimitsStatus().applied?.mechanism).toBe('v8_heap_only');
      await h2.stop(1000);
    }
  }, 60_000);

  it('on Linux applies exact kernel rlimits via prlimit on PluginSandboxHost (verified via /proc/self/limits and physical file size cap)', async () => {
    if (process.platform !== 'linux') return; // exercised on GitHub Actions ubuntu-latest
    expect(fs.existsSync('/usr/bin/prlimit')).toBe(true);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-plim-linux-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const pdir = makePluginDir(dir, 'linux');
    const host = mkHost(pdir, 'plug-rlim-linux', {
      resourceLimits: { maxHeapMb: 256, maxCpuSeconds: 19, maxFileSizeBytes: 1_048_576, maxOpenFiles: 256 },
    });
    await host.initialize({});
    expect(host.isRunning()).toBe(true);
    expect(host.getResourceLimitsStatus()).toMatchObject({
      applied: { heapMb: 256, mechanism: 'prlimit_exec_wrapper', posixRlimits: { cpu: 19, fsize: 1_048_576, nofile: 256 } },
    });
    const lim: any = await host.runCapability({ capabilityId: 'c.lim', scriptPath: 'cap.mjs', input: { mode: 'limitsOnly' }, config: {}, timeoutMs: 15_000 });
    expect(parseSoft(lim.limitsText, 'Max cpu time')).toBe(19);
    expect(parseSoft(lim.limitsText, 'Max open files')).toBe(256);
    expect(parseSoft(lim.limitsText, 'Max file size')).toBe(1_048_576);

    const filePath = path.join(dir, 'plugin-capped.bin');
    let rejected = false;
    let out: any;
    try { out = await host.runCapability({ capabilityId: 'c.fs', scriptPath: 'cap.mjs', input: { mode: 'fsizeBomb', filePath }, config: {}, timeoutMs: 20_000 }); } catch { rejected = true; }
    expect(fs.existsSync(filePath)).toBe(true);
    const sz = fs.statSync(filePath).size;
    expect(sz).toBeLessThanOrEqual(1_048_576);
    expect(sz).toBeLessThan(8 * 1_048_576);
    if (!rejected) expect(out.written).toBeLessThanOrEqual(1_048_576);
    await host.stop(1000);
  }, 90_000);
});
