import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CodeExecUnit } from '../src/index.js';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe('F-54 code-exec Python resourceLimits (POSIX rlimits before user code, fail-closed on Windows/non-POSIX)', () => {
  it('CodeExecInputSchema strictly validates resourceLimits (empty object, unknown keys, bad bounds rejected) and rejects node+resourceLimits pre-run', async () => {
    const unit = new CodeExecUnit();
    for (const rl of [
      {},
      { maxRamBytes: 1024 },
      { maxMemoryBytes: 1024 },
      { maxCpuSeconds: 0 },
      { maxFileSizeBytes: 10 },
      { maxOpenFiles: 4 },
      { maxCpuSeconds: 1.5 },
      { maxCpuSeconds: '2' },
    ]) {
      expect(() => unit.validateInput({ language: 'python', code: 'print(1)', resourceLimits: rl }), JSON.stringify(rl)).toThrow();
    }

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-exrl-val-'));
    dirs.push(dir);
    const marker = path.join(dir, 'node-marker.txt');
    await expect(unit.run({
      language: 'node',
      code: `import('node:fs').then(fs => fs.writeFileSync(${JSON.stringify(marker)}, 'ran'))`,
      resourceLimits: { maxCpuSeconds: 5 },
    })).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });
    expect(fs.existsSync(marker)).toBe(false);
  }, 30_000);

  it('plain Python without resourceLimits still executes normally on all platforms; on Windows resourceLimits fails closed before spawning Python', async () => {
    const unit = new CodeExecUnit();
    const plain: any = await unit.run({ language: 'python', code: 'print("PLAIN_OK")' });
    expect(plain.ok, plain.stderr).toBe(true);
    expect(plain.stdout).toContain('PLAIN_OK');

    if (process.platform === 'win32') {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-exrl-win-'));
      dirs.push(dir);
      const marker = path.join(dir, 'python-ran.txt');
      await expect(unit.run({
        language: 'python',
        code: `open(${JSON.stringify(marker)}, 'w').write('ran')\nprint("SHOULD_NEVER_PRINT")`,
        resourceLimits: { maxCpuSeconds: 5 },
      })).rejects.toMatchObject({
        code: 'PIG_PLATFORM_UNSUPPORTED',
        details: { reason: 'posix_rlimit_requires_posix' },
      });
      expect(fs.existsSync(marker)).toBe(false);
    }
  }, 60_000);

  it('POSIX applies exact soft+hard rlimits via Python resource.getrlimit readback', async () => {
    if (process.platform === 'win32') return; // Windows fail-closed verified above
    const unit = new CodeExecUnit();
    const py = [
      'import json, resource',
      'out = {',
      '  "cpu": list(resource.getrlimit(resource.RLIMIT_CPU)),',
      '  "fsize": list(resource.getrlimit(resource.RLIMIT_FSIZE)),',
      '  "as": list(resource.getrlimit(resource.RLIMIT_AS)),',
      '  "nofile": list(resource.getrlimit(resource.RLIMIT_NOFILE)),',
      '}',
      'print("RJSON=" + json.dumps(out))',
    ].join('\n');
    const out: any = await unit.run({
      language: 'python', code: py,
      resourceLimits: { maxMemoryBytes: 256 * 1024 * 1024, maxCpuSeconds: 23, maxFileSizeBytes: 1_048_576, maxOpenFiles: 256 },
    });
    expect(out.ok, out.stderr).toBe(true);
    const line = out.stdout.split(/\r?\n/).find((l: string) => l.startsWith('RJSON='));
    expect(line).toBeDefined();
    const parsed = JSON.parse(line.slice(6));
    expect(parsed.cpu).toEqual([23, 23]);
    expect(parsed.fsize).toEqual([1_048_576, 1_048_576]);
    expect(parsed.as).toEqual([256 * 1024 * 1024, 256 * 1024 * 1024]);
    expect(parsed.nofile).toEqual([256, 256]);

    // Combined mode: networkPolicy guard runner + resourceLimits must BOTH apply
    const combined: any = await unit.run({
      language: 'python', code: 'import resource; print("CPU_RL=" + str(resource.getrlimit(resource.RLIMIT_CPU)[0]))',
      networkPolicy: 'deny',
      resourceLimits: { maxCpuSeconds: 31 },
    });
    expect(combined.ok, combined.stderr).toBe(true);
    expect(combined.stdout).toContain('CPU_RL=31');
  }, 60_000);

  it('POSIX rlimits physically enforce memory ceiling (MemoryError), CPU ceiling (kernel kill, not wall timeout) and file size cap', async () => {
    if (process.platform === 'win32') return; // Windows fail-closed verified above
    const unit = new CodeExecUnit();

    // Memory: small alloc ok, 600 MiB alloc blocked under 256 MiB RLIMIT_AS
    const memCode = [
      'small = bytearray(8 * 1024 * 1024)',
      'print("SMALL_OK")',
      'try:',
      '    big = bytearray(600 * 1024 * 1024)',
      '    print("ALLOC_BIG_OK")',
      'except MemoryError:',
      '    print("MEM_BLOCKED")',
    ].join('\n');
    const memOut: any = await unit.run({
      language: 'python', code: memCode, timeoutMs: 20_000,
      resourceLimits: { maxMemoryBytes: 256 * 1024 * 1024 },
    });
    expect(memOut.ok, memOut.stderr).toBe(true);
    expect(memOut.stdout).toContain('SMALL_OK');
    expect(memOut.stdout).toContain('MEM_BLOCKED');
    expect(memOut.stdout).not.toContain('ALLOC_BIG_OK');

    // CPU: busy spin under 2s RLIMIT_CPU must be killed by kernel signal, NOT 20s wall timeout
    const cpuOut: any = await unit.run({
      language: 'python', code: 'while True:\n    pass\n', timeoutMs: 20_000,
      resourceLimits: { maxCpuSeconds: 2 },
    });
    expect(cpuOut.ok).toBe(false);
    expect(cpuOut.timedOut).toBe(false);
    expect(cpuOut.durationMs).toBeLessThan(19_000);

    // FSIZE: physical file on disk never exceeds 1 MiB despite trying to write 8 MiB
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-exrl-fs-'));
    dirs.push(dir);
    const filePath = path.join(dir, 'capped-py.bin');
    const fsCode = [
      'import sys',
      `path = ${JSON.stringify(filePath)}`,
      'data = b"A" * 262144',
      'try:',
      '    with open(path, "wb") as f:',
      '        for _ in range(32):',
      '            f.write(data)',
      '        f.flush()',
      '    print("FSIZE_NOT_ENFORCED")',
      'except OSError:',
      '    print("FSIZE_BLOCKED")',
    ].join('\n');
    const fsOut: any = await unit.run({
      language: 'python', code: fsCode, timeoutMs: 20_000,
      resourceLimits: { maxFileSizeBytes: 1_048_576 },
    });
    expect(fs.existsSync(filePath)).toBe(true);
    const diskSize = fs.statSync(filePath).size;
    expect(diskSize).toBeLessThanOrEqual(1_048_576);
    expect(diskSize).toBeLessThan(8 * 1_048_576);
    if (fsOut.ok) expect(fsOut.stdout).toContain('FSIZE_BLOCKED');
    expect(fsOut.stdout).not.toContain('FSIZE_NOT_ENFORCED');
  }, 90_000);
});
