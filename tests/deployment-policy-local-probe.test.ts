import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { mapDeploymentModelIdToCatalogKeys } from '../packages/runtime/src/deployment-policy.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-59 Real local model completeness & Unit host probes in DeploymentPolicy apply/plan', () => {
  it('mapDeploymentModelIdToCatalogKeys maps exact bge-m3/paraformer keys and never aliases other model variants to bge-m3', () => {
    const keys = ['asr-paraformer-zh-int8', 'embedding-bge-m3-q8'];
    expect(mapDeploymentModelIdToCatalogKeys('bge-m3', keys)).toEqual(['embedding-bge-m3-q8']);
    expect(mapDeploymentModelIdToCatalogKeys('Xenova/bge-m3', keys)).toEqual(['embedding-bge-m3-q8']);
    expect(mapDeploymentModelIdToCatalogKeys('embedding-bge-m3-q8', keys)).toEqual(['embedding-bge-m3-q8']);
    expect(mapDeploymentModelIdToCatalogKeys('bge-small-en', keys)).toEqual([]); // different model must NOT inherit bge-m3 presence
    expect(mapDeploymentModelIdToCatalogKeys('paraformer-zh-int8', keys)).toEqual(['asr-paraformer-zh-int8']);
    expect(mapDeploymentModelIdToCatalogKeys('asr-paraformer-zh-int8', keys)).toEqual(['asr-paraformer-zh-int8']);
    expect(mapDeploymentModelIdToCatalogKeys('paraformer-other', keys)).toEqual([]);
  });

  it('applyDeploymentPolicy probes real ModelStore completeness (partial import != installed) and runtime Unit hosts, with explicit overrides supported', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dlp-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();

    rt.setDeploymentPolicy({
      defaultModelIds: ['bge-m3', 'bge-small-en'],
      defaultUnitIds: ['@pig/unit-code-exec', '@pig/unit-ocr-contract'],
    });

    // Fresh store: probed boolean false (not null), code-exec host present, ocr-contract not configured
    const r0: any = await rt.applyDeploymentPolicy();
    expect(r0.dryRun).toBe(true);
    expect(r0.localPresenceProbe).toMatchObject({ modelSource: 'model_store_isInstalled', unitSource: 'runtime_unit_hosts' });
    const mp0 = Object.fromEntries(r0.plan.modelPresence.map((m: any) => [m.modelId, m.present]));
    expect(mp0).toEqual({ 'bge-m3': false, 'bge-small-en': false });
    const u0 = Object.fromEntries(r0.plan.units.map((u: any) => [u.unitId, u]));
    expect(u0['@pig/unit-code-exec']).toMatchObject({ present: true, plannedAction: 'already_present_noop' });
    expect(u0['@pig/unit-ocr-contract']).toMatchObject({ present: false });
    expect(r0.unitResults.find((u: any) => u.unitId === '@pig/unit-code-exec')).toMatchObject({ present: true, applied: false });
    expect(r0.unitSummary.applied).toBe(0);

    // Partial import of bge-m3 (only first file of N) -> isInstalled must remain false (completeness gate)
    const entry: any = rt.modelStore.listCatalog().find((e) => e.modelKey === 'embedding-bge-m3-q8');
    expect(entry.files.length).toBeGreaterThan(1);
    const srcDir = path.join(dir, 'fixture-src');
    fs.mkdirSync(srcDir, { recursive: true });
    const writeSrc = (name: string) => {
      const p = path.join(srcDir, name);
      fs.mkdirSync(path.dirname(p), { recursive: true });
      fs.writeFileSync(p, `fixture-bytes-for-${name}`);
      return p;
    };
    rt.modelStore.importFromFile('embedding-bge-m3-q8', writeSrc(entry.files[0].name), { fileName: entry.files[0].name });
    expect(rt.modelStore.isInstalled('embedding-bge-m3-q8')).toBe(false);
    const rPartial: any = await rt.applyDeploymentPolicy();
    expect(rPartial.plan.modelPresence.find((m: any) => m.modelId === 'bge-m3').present).toBe(false);

    // Import remaining required files via real importFromFile -> complete -> bge-m3 present:true, bge-small-en still false
    for (const f of entry.files.slice(1)) {
      rt.modelStore.importFromFile('embedding-bge-m3-q8', writeSrc(f.name), { fileName: f.name });
    }
    expect(rt.modelStore.isInstalled('embedding-bge-m3-q8')).toBe(true);
    const rFull: any = await rt.applyDeploymentPolicy();
    const mpFull = Object.fromEntries(rFull.plan.modelPresence.map((m: any) => [m.modelId, m.present]));
    expect(mpFull).toEqual({ 'bge-m3': true, 'bge-small-en': false });
    expect(rFull.localPresenceProbe.modelDetails.find((d: any) => d.modelId === 'bge-m3').installedCatalogKeys).toEqual(['embedding-bge-m3-q8']);

    // Explicit caller presentModelIds override respected and labeled caller_supplied
    const rOver: any = await rt.applyDeploymentPolicy({ presentModelIds: ['bge-small-en'] });
    expect(rOver.localPresenceProbe.modelSource).toBe('caller_supplied');
    const mpOver = Object.fromEntries(rOver.plan.modelPresence.map((m: any) => [m.modelId, m.present]));
    expect(mpOver).toEqual({ 'bge-m3': false, 'bge-small-en': true });
  }, 60_000);

  it('HTTP GET /v1/deployment-policy/plan surfaces probed boolean presence (never null for runtime-probed policy items)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-dlp-http-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { try { await rt.stop(); } catch { /* ignore */ } });
    await rt.start();
    const srv = await rt.startHttpServer(0, '127.0.0.1');

    const sr = await fetch(`${srv.url}/v1/deployment-policy`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ defaultModelIds: ['bge-m3'], defaultUnitIds: ['@pig/unit-code-exec', '@pig/unit-power-pc'] }),
    });
    expect(sr.status).toBe(200);
    const body: any = await (await fetch(`${srv.url}/v1/deployment-policy/plan`)).json();
    expect(body.plan.modelPresence).toEqual([{ modelId: 'bge-m3', present: false }]);
    expect(typeof body.plan.units.find((u: any) => u.unitId === '@pig/unit-code-exec').present).toBe('boolean');
    expect(body.plan.units.find((u: any) => u.unitId === '@pig/unit-code-exec').present).toBe(true);
    expect(typeof body.plan.units.find((u: any) => u.unitId === '@pig/unit-power-pc').present).toBe('boolean');
    expect(body.localPresenceProbe).toBeTruthy();
  }, 60_000);
});
