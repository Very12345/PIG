import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { renameSyncWithRetry } from '../packages/runtime/src/package-manager.js';

function makeDir(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe('renameSyncWithRetry（Windows 瞬时目录占用有界重试）', () => {
  it('非瞬时错误（源不存在 ENOENT）立即原样抛出，不做退避等待', () => {
    const dir = makeDir('pm-rename-enoent-');
    try {
      const missing = path.join(dir, 'does-not-exist');
      const dest = path.join(dir, 'dest');
      const t0 = Date.now();
      let code = '';
      try { renameSyncWithRetry(missing, dest); } catch (e: any) { code = String(e?.code || ''); }
      expect(code).toBe('ENOENT');
      expect(Date.now() - t0).toBeLessThan(200);
      expect(fs.existsSync(dest)).toBe(false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('Windows 下真实子进程 CWD 锁导致的瞬时 EBUSY 在锁释放后由重试完成改名且内容完整', async () => {
    if (process.platform !== 'win32') return;
    const dir = makeDir('pm-rename-ebusy-');
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const src = path.join(dir, '.staging-2.0.0');
      const dst = path.join(dir, '2.0.0');
      fs.mkdirSync(src, { recursive: true });
      fs.writeFileSync(path.join(src, 'payload.txt'), 'unit payload v2', 'utf8');

      // 子进程把工作目录设为 src 并持有约 700ms，构成真实 OS 目录改名锁（锁存在期间直接 renameSync 必抛 EBUSY）
      child = spawn(process.execPath, ['-e', 'process.stdout.write("READY\\n"); setTimeout(() => process.exit(0), 700);'], {
        cwd: src,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      await new Promise<void>((resolve, reject) => {
        let out = '';
        const timer = setTimeout(() => reject(new Error('child did not signal READY')), 5_000);
        child!.stdout!.on('data', (c: Buffer) => {
          out += c.toString('utf8');
          if (out.includes('READY')) { clearTimeout(timer); resolve(); }
        });
        child!.on('error', (e) => { clearTimeout(timer); reject(e); });
        child!.on('exit', (code) => {
          if (!out.includes('READY')) { clearTimeout(timer); reject(new Error(`child exited early: ${code}`)); }
        });
      });

      // 确认锁真实存在：未重试的 renameSync 此刻必须抛 EBUSY（若在微秒间隙释放则测试无效，故锁至少还剩 ~550ms）
      expect(() => fs.renameSync(src, dst)).toThrowError(/EBUSY/);

      // 有界重试在子进程退出释放锁后成功完成原子改名
      renameSyncWithRetry(src, dst);
      expect(fs.existsSync(src)).toBe(false);
      expect(fs.readFileSync(path.join(dst, 'payload.txt'), 'utf8')).toBe('unit payload v2');

      await new Promise<void>((resolve) => { child!.on('exit', () => resolve()); if (child!.exitCode !== null) resolve(); });
      child = undefined;
    } finally {
      try { child?.kill(); } catch { /* ignore */ }
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }, 15_000);
});
