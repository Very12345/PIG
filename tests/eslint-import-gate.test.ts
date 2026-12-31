import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repoRoot = process.cwd();
const eslintBin = path.join(repoRoot, 'node_modules', 'eslint', 'bin', 'eslint.js');

function runEslintOnStdin(code: string, filename: string): { code: number; messages: any[] } {
  const r = spawnSync(process.execPath, [
    eslintBin, '--config', 'eslint.config.mjs', '--stdin', '--stdin-filename', filename, '--format', 'json',
  ], { cwd: repoRoot, encoding: 'utf8', input: code });
  const parsed = JSON.parse(String(r.stdout || '[]'));
  return { code: r.status ?? 0, messages: parsed[0]?.messages ?? [] };
}

describe('F-15 ADR-0044 official ESLint no-restricted-imports configuration', () => {
  it('eslint.config.mjs is loaded by ESLint 10 with TS parser: passes clean imports, blocks deep @pig imports and core-to-core imports', () => {
    expect(fs.existsSync(eslintBin)).toBe(true);

    const clean = runEslintOnStdin("import type { DataCore } from '@pig/data-core';\nexport const v: string = 'ok';\n", 'packages/data-core/src/probe-clean.ts');
    expect(clean.code).toBe(0);
    expect(clean.messages).toEqual([]);

    const deep = runEslintOnStdin("import { X } from '@pig/data-core/src/core.js';\nexport { X };\n", 'packages/data-core/src/probe-deep.ts');
    expect(deep.code).toBe(1);
    expect(deep.messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);

    const coreCore = runEslintOnStdin("import { Y } from '@pig/memory-core';\nexport { Y };\n", 'packages/data-core/src/probe-core-to-core.ts');
    expect(coreCore.code).toBe(1);
    expect(coreCore.messages.some((m) => m.ruleId === 'no-restricted-imports')).toBe(true);
  }, 60_000);

  it('passes over entire repository source glob with 0 errors (lint:eslint script)', () => {
    const r = spawnSync(process.execPath, [
      eslintBin, '--config', 'eslint.config.mjs',
      'packages/*/src/**/*.ts', 'adapters/*/src/**/*.ts', 'units/*/src/**/*.ts', 'apps/*/src/**/*.ts',
    ], { cwd: repoRoot, encoding: 'utf8' });
    expect(r.status, `${String(r.stdout).slice(0, 1500)}\n${String(r.stderr).slice(0, 500)}`).toBe(0);
  }, 120_000);
});
