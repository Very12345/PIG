#!/usr/bin/env node
/**
 * PIG 全量验证脚本：
 *   0) 同步内嵌桌面/移动 UI bundle（build-ui.mjs、build-mobile-ui.mjs）
 *   1) 按依赖顺序 build 与 typecheck 全部 workspace 包
 *   2) 运行 Vitest 全量测试（default + json reporter，结构化解析测试统计）
 *   3) 运行编译后 CLI 冒烟（init）
 * 只有 build、typecheck、tests、UI 同步与 CLI 冒烟全部通过时 report.ok 才为 true。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = process.cwd();
const startedAt = new Date().toISOString();
const t0 = Date.now();

function run(cmd, args, opts = {}) {
  const isPnpm = cmd === 'pnpm' || cmd === 'pnpm.cmd';
  const bin = isPnpm ? (process.platform === 'win32' ? 'pnpm.cmd' : 'pnpm') : cmd;
  const r = spawnSync(bin, args, { cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, shell: isPnpm && process.platform === 'win32' ? true : false, ...opts });
  return { code: r.status ?? -1, stdout: r.stdout ?? '', stderr: r.stderr ?? '', error: r.error?.message };
}

export function parseVitestJsonReport(jsonText) {
  const data = JSON.parse(jsonText);
  const results = Array.isArray(data.testResults) ? data.testResults : [];
  const failedFilePaths = results.filter((t) => t.status === 'failed' || Number(t.numFailingTests || 0) > 0).map((t) => String(t.name || t.testFilePath || '')).filter(Boolean);
  const failedFiles = failedFilePaths.length > 0 ? failedFilePaths.length : (Number.isFinite(Number(data.numFailedTestSuites)) ? Number(data.numFailedTestSuites) : 0);
  const passed = Number.isFinite(Number(data.numPassedTests)) ? Number(data.numPassedTests) : 0;
  const failed = Number.isFinite(Number(data.numFailedTests)) ? Number(data.numFailedTests) : 0;
  const skipped = Number.isFinite(Number(data.numPendingTests)) ? Number(data.numPendingTests) : 0;
  const total = Number.isFinite(Number(data.numTotalTests)) ? Number(data.numTotalTests) : passed + failed + skipped;
  const failedLines = [];
  for (const t of results) {
    const rel = String(t.name || '').replace(root + path.sep, '').split(path.sep).join('/');
    if (t.status === 'failed') failedLines.push(`FAIL ${rel}`);
    for (const a of (t.assertionResults || [])) {
      if (a.status === 'failed') failedLines.push(`× ${rel} > ${(a.ancestorTitles || []).join(' > ')} > ${a.title}`);
    }
    if (failedLines.length >= 80) break;
  }
  return { passed, failed, skipped, total, failedFiles, failedLines: failedLines.slice(0, 80), failedFilePaths };
}

export function computeVerifyAllOk(report) {
  return Boolean(report)
    && report.uiSync?.uiCode === 0
    && report.uiSync?.mobileUiCode === 0
    && report.build?.code === 0
    && report.typecheck?.code === 0
    && (!report.lintImports || report.lintImports.code === 0)
    && (!report.lintPrivacy || report.lintPrivacy.code === 0)
    && (!report.lintEslint || report.lintEslint.code === 0)
    && report.tests?.code === 0
    && (!report.cli || report.cli.initCode === 0);
}

if (process.env.PIG_VERIFY_ALL_IMPORT_ONLY !== '1') {
  const report = { startedAt, node: process.version };

  // 0. Sync embedded UI bundles into packages/runtime/src so build & bundle embed current UI
  console.log('=== [0/3] sync embedded UI bundles (build-ui, build-mobile-ui) ===');
  const ui = run(process.execPath, [path.join(root, 'scripts', 'build-ui.mjs')]);
  const mobileUi = run(process.execPath, [path.join(root, 'scripts', 'build-mobile-ui.mjs')]);
  report.uiSync = { uiCode: ui.code, mobileUiCode: mobileUi.code };
  if (ui.code !== 0) console.error(`build-ui.mjs failed (${ui.code}): ${(ui.stderr || ui.stdout).slice(-600)}`);
  if (mobileUi.code !== 0) console.error(`build-mobile-ui.mjs failed (${mobileUi.code}): ${(mobileUi.stderr || mobileUi.stdout).slice(-600)}`);

  const lintImports = run(process.execPath, [path.join(root, 'scripts', 'lint-imports.mjs')]);
  report.lintImports = { code: lintImports.code, tail: (lintImports.stdout + lintImports.stderr).trim().slice(-1200) };
  console.log('lint-imports exit:', lintImports.code, report.lintImports.tail.split('\n').slice(-1)[0] || '');

  const lintPrivacy = run(process.execPath, [path.join(root, 'scripts', 'check-privacy-leaks.mjs')]);
  report.lintPrivacy = { code: lintPrivacy.code, tail: (lintPrivacy.stdout + lintPrivacy.stderr).trim().slice(-1200) };
  console.log('lint-privacy exit:', lintPrivacy.code);

  const eslintBin = path.join(root, 'node_modules', 'eslint', 'bin', 'eslint.js');
  const lintEslint = run(process.execPath, [eslintBin, '--config', 'eslint.config.mjs', 'packages/*/src/**/*.ts', 'adapters/*/src/**/*.ts', 'units/*/src/**/*.ts', 'apps/*/src/**/*.ts']);
  report.lintEslint = { code: lintEslint.code, tail: (lintEslint.stdout + lintEslint.stderr).trim().slice(-1200) };
  console.log('lint:eslint exit:', lintEslint.code);

  // 1. Build all workspace packages in dependency order + typecheck
  console.log('=== [1/3] pnpm -r --sort build & typecheck ===');
  const build = run('pnpm', ['-r', '--sort', 'build']);
  const typecheck = run('pnpm', ['-r', '--sort', 'typecheck']);
  report.typecheck = { code: typecheck.code, tail: (typecheck.stdout + typecheck.stderr).split('\n').slice(-25).join('\n') };
  console.log('typecheck exit:', typecheck.code);
  report.build = { code: build.code, tail: (build.stdout + build.stderr).split('\n').slice(-40).join('\n') };
  console.log(report.build.code === 0 ? 'BUILD OK' : `BUILD FAILED (${build.code})\n${report.build.tail}`);

  // 2. Run vitest full suite with structured JSON output alongside console output
  console.log('=== [2/3] vitest run ===');
  const vitestBin = path.join(root, 'node_modules', 'vitest', 'vitest.mjs');
  const jsonOut = path.join(os.tmpdir(), `pig-vitest-report-${process.pid}-${Date.now()}.json`);
  const test = run(process.execPath, [vitestBin, 'run', '--reporter=default', '--reporter=json', `--outputFile.json=${jsonOut}`]);
  const testOut = test.stdout + test.stderr;
  fs.writeFileSync(path.join(root, 'docs/impl/last-vitest-output.txt'), testOut, 'utf8');
  let parsed = null;
  try { if (fs.existsSync(jsonOut)) parsed = parseVitestJsonReport(fs.readFileSync(jsonOut, 'utf8')); } catch (e) { report.testsJsonParseError = String(e?.message || e); }
  try { fs.rmSync(jsonOut, { force: true }); } catch {}
  if (parsed) {
    report.tests = { code: test.code, passed: parsed.passed, failed: parsed.failed, skipped: parsed.skipped, total: parsed.total, failedFiles: parsed.failedFiles, failedFilePaths: parsed.failedFilePaths, failedLines: parsed.failedLines };
  } else {
    const passMatch = testOut.match(/Tests\s+(?:(\d+)\s+failed\s*\|\s*)?(\d+)\s+passed/);
    const failMatch = testOut.match(/Tests\s+(\d+)\s+failed/);
    report.tests = {
      code: test.code,
      passed: passMatch ? Number(passMatch[2] || passMatch[1]) : null,
      failed: failMatch ? Number(failMatch[1]) : null,
      failedFiles: new Set(testOut.split('\n').filter((l) => l.includes('FAIL ')).map((l) => l.trim())).size,
      failedLines: testOut.split('\n').filter((l) => l.includes('FAIL ') || l.includes('✗') || l.includes('×')).slice(0, 80),
    };
  }
  console.log(`TESTS exit=${test.code}, passed=${report.tests.passed}, failed=${report.tests.failed ?? 'n/a'}, failedFiles=${report.tests.failedFiles}`);

  // 3. Built CLI smoke check (build must have produced apps/cli/dist/cli.js)
  const cliDist = path.join(root, 'apps', 'cli', 'dist', 'cli.js');
  console.log('=== [3/3] CLI smoke check ===');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-verify-cli-'));
  if (fs.existsSync(cliDist)) {
    const init = run(process.execPath, [cliDist, 'init', '--dir', tmpDir]);
    report.cli = { initCode: init.code, initTail: init.stdout.split('\n').slice(-8).join('\n') };
  } else {
    report.cli = { initCode: -1, initTail: `apps/cli/dist/cli.js not found after build: ${cliDist}` };
  }
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}

  report.finishedAt = new Date().toISOString();
  report.durationSec = Math.round((Date.now() - t0) / 1000);
  report.ok = computeVerifyAllOk(report);
  fs.writeFileSync(path.join(root, 'docs/impl/verification-report.json'), JSON.stringify(report, null, 2), 'utf8');
  console.log(`Verification finished in ${report.durationSec}s, ok=${report.ok}. Report: docs/impl/verification-report.json`);
  process.exit(report.ok ? 0 : 1);
}
