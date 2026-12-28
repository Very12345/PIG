import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { NodeRuntime } from '@pig/runtime';
import { expect, it, onTestFinished } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const runtime = path.join(root, 'packages/runtime');

it('rejects remote or invalid embedding paths before creating the runtime data directory', () => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-local-paths-'));
  onTestFinished(() => fs.rmSync(parent, { recursive: true, force: true, maxRetries: 5 }));
  const dataDir = path.join(parent, 'data');
  for (const embedding of [
    { modulePath: 'https://example.invalid/engine.mjs' },
    { modelDir: 'file://example.invalid/models' },
    { modulePath: String.raw`\\example.invalid\share\engine.mjs` },
    { modelDir: 42 },
  ]) {
    expect(() => new NodeRuntime({ dataDir, config: { embedding } }))
      .toThrowError(expect.objectContaining({ code: 'PIG_INVALID_ARGUMENT' }));
    expect(fs.existsSync(dataDir)).toBe(false);
  }
});

it('reports the configured local model directory when its weights are missing', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bge-'));
  const modelDir = path.join(dataDir, 'BGE #1 100%');
  fs.mkdirSync(modelDir);
  const embedding = { backend: 'transformers', modelDir: pathToFileURL(modelDir).href };
  const rt = new NodeRuntime({ dataDir, config: { embedding } });
  try {
    await rt.start();
    await expect(rt.gateway.invoke('ai.pig.embedding.embed', { texts: ['probe'] })).rejects.toMatchObject({
      code: 'PIG_CAPABILITY_UNAVAILABLE', details: { modelDir },
    });
  } finally {
    await rt.stop();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);

it('keeps local embedding paths read-only in HTTP settings without losing them on a backend change', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-settings-'));
  const file = path.join(dataDir, 'pig.config.json');
  const embedding = {
    backend: 'hash-fallback',
    modelDir: path.join(dataDir, 'models #1'),
    modulePath: pathToFileURL(path.join(dataDir, 'local engine.mjs')).href,
  };
  const live = {
    ...embedding,
    modelDir: path.join(dataDir, 'session models'),
    modulePath: pathToFileURL(path.join(dataDir, 'session engine.mjs')).href,
  };
  const initial = JSON.stringify({ proactiveEnabled: true, embedding });
  fs.writeFileSync(file, initial);
  const saved = () => JSON.parse(fs.readFileSync(file, 'utf8')).embedding;
  const rt = new NodeRuntime({ dataDir, config: { proactiveEnabled: true, embedding: { ...live } } });
  try {
    await rt.start();
    const { url } = await rt.startHttpServer(0, '127.0.0.1');
    const post = async (body: object) => {
      const res = await fetch(url + '/v1/settings', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
      });
      await res.text();
      return res.status;
    };
    for (const field of ['modelDir', 'modulePath'] as const) {
      expect(await post({ proactiveEnabled: false, embedding: { [field]: embedding[field] + '.changed' } })).toBe(403);
      expect(fs.readFileSync(file, 'utf8')).toBe(initial);
      expect(rt.config).toMatchObject({ proactiveEnabled: true, embedding: live });
    }
    expect(await post({ embedding })).toBe(200);
    expect(saved()).toEqual(embedding);
    expect(rt.config.embedding).toEqual(live);
    expect(await post({ embedding: { backend: 'transformers' } })).toBe(200);
    expect(saved()).toEqual({ ...embedding, backend: 'transformers' });
    expect(rt.config.embedding).toEqual({ ...live, backend: 'transformers' });
  } finally {
    await rt.stop();
    fs.rmSync(dataDir, { recursive: true, force: true, maxRetries: 5 });
  }
}, 60_000);

it('rejects missing direct dependencies even when the workspace root declares them', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-imports-'));
  try {
    const script = 'scripts/lint-imports.mjs';
    const remove = {
      'packages/evolution-core/package.json': ['zod'],
      'packages/runtime/package.json': ['@pig/unit-power-pc', '@pig/unit-embedding-bge', '@pig/unit-asr-paraformer'],
    };
    for (const file of [
      script, 'package.json', ...Object.keys(remove),
      'packages/evolution-core/src/evolution-core.ts',
      'packages/runtime/src/power-sampler.ts',
      'packages/runtime/src/unit-host.ts',
    ]) {
      fs.cpSync(path.join(root, file), path.join(cwd, file));
    }
    const lint = () => spawnSync(process.execPath, [script, '--json'], { cwd, encoding: 'utf8' });
    const clean = lint();
    expect(clean.status, clean.stderr || clean.stdout).toBe(0);

    for (const [file, specs] of Object.entries(remove)) {
      const dest = path.join(cwd, file);
      const manifest = JSON.parse(fs.readFileSync(dest, 'utf8'));
      for (const spec of specs) delete manifest.dependencies[spec];
      fs.writeFileSync(dest, JSON.stringify(manifest));
    }
    const result = lint();
    const missing = Object.values(remove).flat();
    expect(result.status, result.stderr || result.stdout).toBe(1);
    expect(JSON.parse(result.stdout)).toMatchObject({
      ok: false,
      violationCount: missing.length,
      violations: expect.arrayContaining(missing.map(spec => expect.objectContaining({ rule: 'undeclared-dependency', spec }))),
    });
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 });
  }
});

function installRuntime() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'pig workspace '));
  onTestFinished(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 5 }));
  // Use Node's ordinary dependency lookup, without creating junctions on Windows.
  const app = fs.mkdtempSync(path.join(runtime, 'node_modules/.pig-install-'));
  onTestFinished(() => fs.rmSync(app, { recursive: true, force: true, maxRetries: 5 }));
  const installed = path.join(app, 'node_modules/@pig/runtime');
  fs.cpSync(path.join(runtime, 'package.json'), path.join(installed, 'package.json'));
  fs.cpSync(path.join(runtime, 'dist'), path.join(installed, 'dist'), { recursive: true });
  const run = (...args: string[]) => execFileSync(process.execPath, args, { cwd, encoding: 'utf8', timeout: 30_000 });
  return { app, cwd, installed, run };
}

it('loads the compiled CLI scenario and embedding worker with an unrelated working directory', () => {
  const { app, cwd, run } = installRuntime();
  const cli = path.join(app, 'cli.mjs');
  fs.copyFileSync(path.join(root, 'apps/cli/dist/cli.js'), cli);
  const dir = path.join(cwd, 'data');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'pig.config.json'), JSON.stringify({ embedding: { backend: 'transformers' } }));
  const report = JSON.parse(run(cli, 'techcheck', '5', '--dir', dir));
  expect(report).toMatchObject({ suite: 'technical_verification', scenarioId: 5, status: 'passed' });
  // Startup tolerates a failed worker. Import its real generated entry without running model inference.
  run(path.join(dir, 'unit-wrappers/embedding-transformers-runner.mjs'));
}, 60_000);

it('keeps keyword recall without substituting hash vectors when the BGE unit is unbuilt', () => {
  const { installed, run } = installRuntime();
  fs.cpSync(path.join(root, 'units/embedding-bge/package.json'),
    path.join(installed, 'node_modules/@pig/unit-embedding-bge/package.json'));
  const entry = pathToFileURL(path.join(installed, 'dist/index.js')).href;
  run('--input-type=module', '--eval', `
    import assert from 'node:assert/strict';
    import { NodeRuntime } from ${JSON.stringify(entry)};
    const embedding = { backend: 'transformers', modelId: 'local-bge' };
    const rt = new NodeRuntime({ dataDir: './data', config: { embedding } });
    try {
      await rt.start();
      assert.equal(rt.embeddingModelId, embedding.modelId);
      const text = '黎曼几何';
      await assert.rejects(rt.gateway.invoke('ai.pig.embedding.embed', { texts: [text] }),
        { code: 'PIG_CAPABILITY_UNAVAILABLE' });
      await rt.memory.propose({ body: text, kind: 'fact', sourceKind: 'user_stated', subject: { type: 'user', id: 'user_local' } });
      assert.equal((await rt.memory.query({ text }))[0]?.body, text);
      assert.deepEqual(await rt.memory.query({ text, channels: 'vector' }), []);
    } finally {
      await rt.stop();
    }
  `);
}, 60_000);
