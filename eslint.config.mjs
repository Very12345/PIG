import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import tseslintParser from '@typescript-eslint/parser';

const rootDir = path.dirname(fileURLToPath(import.meta.url));

const DEEP_PATTERNS = [
  {
    group: ['@pig/*/src/*', '@pig/*/dist/*'],
    message: 'ADR-0044: 禁止深路径导入 @pig/* 内部 src/dist 文件，请通过包根导出或 @pig/contract 导入。',
  },
];

const CORE_TO_CORE_PATTERNS = [
  ...DEEP_PATTERNS,
  {
    group: ['@pig/*-core'],
    message: 'ADR-0044: packages/*-core 核心包之间禁止直接 import 另一个 Core 包，须通过 @pig/contract 端口由 runtime 注入。',
  },
];

const SRC_GLOBS = [
  'packages/*/src/**/*.ts',
  'packages/*/src/**/*.mts',
  'packages/*/src/**/*.cts',
  'adapters/*/src/**/*.ts',
  'units/*/src/**/*.ts',
  'apps/*/src/**/*.ts',
];

const CORE_BASE_OPTIONS = { patterns: DEEP_PATTERNS };
const perCoreOverrides = fs
  .readdirSync(path.join(rootDir, 'packages'), { withFileTypes: true })
  .filter((d) => d.isDirectory() && d.name.endsWith('-core'))
  .map((d) => {
    const pj = JSON.parse(fs.readFileSync(path.join(rootDir, 'packages', d.name, 'package.json'), 'utf8'));
    const selfName = String(pj.name || '');
    return {
      files: [`packages/${d.name}/src/**/*.ts`, `packages/${d.name}/src/**/*.mts`, `packages/${d.name}/src/**/*.cts`],
      rules: {
        'no-restricted-imports': ['error', { patterns: [...DEEP_PATTERNS, { group: ['@pig/*-core', `!${selfName}`], message: CORE_TO_CORE_PATTERNS[1].message }] }],
      },
    };
  });

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/ui-bundle.ts',
      '**/mobile-bundle.ts',
      'plugins/**',
    ],
  },
  {
    linterOptions: {
      noInlineConfig: true,
      reportUnusedDisableDirectives: 'off',
    },
    files: SRC_GLOBS,
    languageOptions: {
      parser: tseslintParser,
      ecmaVersion: 2024,
      sourceType: 'module',
    },
    rules: {
      'no-restricted-imports': ['error', CORE_BASE_OPTIONS],
    },
  },
  ...perCoreOverrides,
];
