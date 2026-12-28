#!/usr/bin/env node
/**
 * 使用 esbuild 把 CLI 打包成单文件绿色 ESM 包（外部化可选原生与 WASM 依赖，保持动态 import 正常）。
 */
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// import.meta.resolve 不会把独立子进程的入口打进 CLI，保留其 ESM 包名和运行时解析方式。
export const bundledUnits = ['@pig/unit-asr-paraformer', '@pig/unit-embedding-bge'];
const entryPoints = { cli: 'apps/cli/src/cli.ts' };
for (const name of bundledUnits) {
  entryPoints[`node_modules/${name}/index`] = fileURLToPath(import.meta.resolve(name));
}
const { outputFiles } = await build({
  entryPoints,
  bundle: true,
  write: false,
  platform: 'node',
  target: 'node24',
  format: 'esm',
  outdir: 'dist-bundle',
  outExtension: { '.js': '.mjs' },
  banner: { js: "import { createRequire as __pigCreateRequire } from 'node:module'; const require = __pigCreateRequire(import.meta.url);" },
  external: [
    '@cedar-policy/cedar-wasm',
    '@cedar-policy/cedar-wasm/nodejs',
    'koffi',
    'sherpa-onnx-node',
    '@huggingface/transformers',
  ],
  logLevel: 'info',
});
for (const file of outputFiles) {
  fs.mkdirSync(path.dirname(file.path), { recursive: true });
  const executable = file.contents[0] === 0x23 && file.contents[1] === 0x21; // #!
  fs.writeFileSync(file.path, file.contents, { mode: executable ? 0o755 : 0o644 });
}
for (const name of bundledUnits) {
  const manifest = { name, private: true, exports: { '.': { import: './index.mjs' } } };
  fs.writeFileSync(path.join('dist-bundle/node_modules', name, 'package.json'), JSON.stringify(manifest) + '\n');
}
console.log('Bundled CLI -> dist-bundle/cli.mjs');
for (const src of ['packages/runtime/src/unit-host-child.mjs', 'packages/runtime/src/plugin-host-child.mjs']) {
  const name = path.basename(src);
  for (const destDir of ['dist-bundle', 'packages/runtime/dist']) {
    fs.mkdirSync(destDir, { recursive: true });
    fs.copyFileSync(src, path.join(destDir, name));
  }
}
console.log('Copied unit-host-child.mjs and plugin-host-child.mjs beside bundle (dist-bundle/) & dist');
