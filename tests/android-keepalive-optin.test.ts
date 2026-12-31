import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = process.cwd();
const KOTLIN_DIR = path.join(ROOT, 'platforms/android/app/src/main/java/ai/pig/mobile');

function readKt(name: string): string {
  return fs.readFileSync(path.join(KOTLIN_DIR, name), 'utf8');
}

function sliceBlock(src: string, signature: string): string {
  const start = src.indexOf(signature);
  expect(start, `missing Kotlin function: ${signature}`).toBeGreaterThanOrEqual(0);
  const rest = src.slice(start + signature.length);
  const next = rest.search(/\n    (private fun |override fun |inner class |companion object )/);
  return next >= 0 ? src.slice(start, start + signature.length + next) : src.slice(start);
}

describe('F-19 Android PigKeepAliveService opt-in wiring (MainActivity + BootCompletedReceiver)', () => {
  it('MainActivity exposes an explicit keepalive toggle in connection menu, default OFF, persisting enable only after service start succeeds', () => {
    const main = readKt('MainActivity.kt');
    expect(main).toContain('const val SHELL_PREF_NAME = "pig_shell"');
    expect(main).toContain('const val KEY_KEEPALIVE_ENABLED = "keepalive_enabled"');

    const isEnabledFn = sliceBlock(main, 'private fun isKeepAliveEnabled()');
    expect(isEnabledFn).toContain('getBoolean(KEY_KEEPALIVE_ENABLED, false)');
    expect(isEnabledFn).not.toContain('getBoolean(KEY_KEEPALIVE_ENABLED, true)');

    const menuFn = sliceBlock(main, 'private fun showConnectionMenu()');
    expect(menuFn).toContain('开启本地保活与 Termux 自动拉起');
    expect(menuFn).toContain('关闭本地保活与 Termux 自动拉起');
    expect(menuFn).toContain('3 -> toggleKeepAliveService()');

    const toggleFn = sliceBlock(main, 'private fun toggleKeepAliveService()');
    expect(toggleFn).toContain('putBoolean(KEY_KEEPALIVE_ENABLED, false)');
    expect(toggleFn).toContain('stopService(Intent(this, PigKeepAliveService::class.java))');
    const startGateIdx = toggleFn.indexOf('if (startKeepAliveServiceNow())');
    const persistTrueIdx = toggleFn.indexOf('putBoolean(KEY_KEEPALIVE_ENABLED, true)');
    expect(startGateIdx).toBeGreaterThan(0);
    expect(persistTrueIdx).toBeGreaterThan(startGateIdx);

    // Do not silently enable keepalive from JS bridge without user tapping the native menu toggle
    const bridgeBlock = sliceBlock(main, 'inner class NativeBridge');
    expect(bridgeBlock).not.toContain('toggleKeepAliveService');
    expect(bridgeBlock).not.toContain('KEY_KEEPALIVE_ENABLED');
  });

  it('MainActivity auto-starts keepalive only when opted in and preserves custom termux dirs from pig_shell prefs', () => {
    const main = readKt('MainActivity.kt');
    const startNow = sliceBlock(main, 'private fun startKeepAliveServiceNow()');
    expect(startNow).toContain('sp.getString("termux_data_dir", TermuxCommandBridge.DEFAULT_DATA_DIR)');
    expect(startNow).toContain('sp.getString("termux_project_dir", TermuxCommandBridge.DEFAULT_PROJECT_DIR)');
    expect(startNow).toContain('PigKeepAliveService.start(this, dataDir = dataDir, autoStartTermux = true, projectDir = projectDir)');
    expect(startNow).toContain('try {');
    expect(startNow).toContain('catch (e: Exception)');

    const autoStartFn = sliceBlock(main, 'private fun ensureKeepAliveServiceAutoStart()');
    const guardIdx = autoStartFn.indexOf('if (!isKeepAliveEnabled()) return');
    const callIdx = autoStartFn.indexOf('startKeepAliveServiceNow()');
    expect(guardIdx).toBeGreaterThanOrEqual(0);
    expect(callIdx).toBeGreaterThan(guardIdx);

    const occurrences = main.split('ensureKeepAliveServiceAutoStart()').length - 1;
    expect(occurrences).toBe(3); // 1 definition + onCreate + onResume
  });

  it('BootCompletedReceiver checks keepalive_enabled opt-in before goAsync or starting the foreground service', () => {
    const boot = readKt('BootCompletedReceiver.kt');
    const guardIdx = boot.indexOf('if (!prefs.getBoolean("keepalive_enabled", false)) return');
    const goAsyncIdx = boot.indexOf('goAsync()');
    const startIdx = boot.indexOf('PigKeepAliveService.start(');
    expect(guardIdx).toBeGreaterThan(0);
    expect(goAsyncIdx).toBeGreaterThan(guardIdx);
    expect(startIdx).toBeGreaterThan(goAsyncIdx);

    expect(boot).toContain('MAX_BOOT_START_ATTEMPTS');
    expect(boot).toContain('TermuxCommandBridge.DEFAULT_DATA_DIR');
    expect(boot).toContain('TermuxCommandBridge.DEFAULT_PROJECT_DIR');
  });

  it('README and platform Android README reflect real opt-in keepalive and current audit/feature status (no stale claims)', () => {
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
    const androidReadme = fs.readFileSync(path.join(ROOT, 'platforms/android/README.md'), 'utf8');

    expect(readme).not.toContain('`PigKeepAliveService` 仍未在 `MainActivity` 中拉起');
    expect(readme).not.toContain('0 FAIL / 6 PASS / 2 WARN');
    expect(readme).not.toContain('十万级对象下 256 桶增量清单优化仍属可选未做项');
    expect(readme).not.toContain('DataCore blob 通过 JSON base64 传输，大文件');
    expect(readme).not.toContain('因 ADR-0013 完整浏览器宿主未建');
    expect(readme).toContain('keepalive_enabled');
    expect(readme).toContain('0 FAIL / 7 PASS / 1 WARN');

    expect(androidReadme).not.toContain('启动 App 时**不会**自动调用 `PigKeepAliveService.start(...)`');
    expect(androidReadme).toContain('keepalive_enabled');
    expect(androidReadme).toContain('历史合并清单执行状态与当前剩余事项');
  });
});
