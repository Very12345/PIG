import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SubprocessTierWHost, ConnectorManager } from '../packages/connector-core/src/index.js';
import { DEFAULT_ADD_WASM_BYTES } from '../packages/connector-core/src/wasm-sandbox.js';

// Minimal WASM binary encoder (validates output via new WebAssembly.Module in tests).
function uleb(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}
function sec(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}
function wstr(s: string): number[] {
  const b = [...Buffer.from(s, 'utf8')];
  return [...uleb(b.length), ...b];
}
function vec(items: number[][]): number[] {
  return [...uleb(items.length), ...items.flat()];
}

function buildAddSpinWasm(): Uint8Array {
  // Two functions both ()/2-arg signatures: type0 (i32,i32)->i32 (add), type1 ()->() (spin)
  const typeSec = sec(1, vec([[0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f], [0x60, 0x00, 0x00]]));
  const funcSec = sec(3, vec([[0x00], [0x01]]));
  const exportSec = sec(7, vec([[...wstr('add'), 0x00, 0x00], [...wstr('spin'), 0x00, 0x01]]));
  const bodyAdd = [0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b]; // no locals, local.get 0, local.get 1, i32.add, end
  const bodySpin = [0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b]; // no locals, loop 0x40, br 0, end loop, end func
  const codeSec = sec(10, vec([[...uleb(bodyAdd.length), ...bodyAdd], [...uleb(bodySpin.length), ...bodySpin]]));
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...funcSec, ...exportSec, ...codeSec]);
}

function buildForbiddenImportWasm(): Uint8Array {
  // Imports (import "wasi_snapshot_preview1" "fd_read" (func (param i32)(result i32))) with no exports body call
  const typeSec = sec(1, vec([[0x60, 0x00, 0x01, 0x7f]]));
  const impSec = sec(2, vec([[...wstr('wasi_snapshot_preview1'), ...wstr('fd_read'), 0x00, 0x00]]));
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...impSec]);
}

function buildKvGetWasm(): Uint8Array {
  // Import env.kv_get (param i32 i32 i32 i32) (result i32); memory 1 page exported as "memory"; data "greeting" at offset 0
  // Export kv_len() calling kv_get(0, 8, 64, 64)
  const typeSec = sec(1, vec([
    [0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f], // type0 for kv_get
    [0x60, 0x00, 0x01, 0x7f], // type1 for kv_len () -> i32
  ]));
  const impSec = sec(2, vec([[...wstr('env'), ...wstr('kv_get'), 0x00, 0x00]])); // func import type index 0
  const funcSec = sec(3, vec([[0x01]])); // defined func type 1
  const memSec = sec(5, vec([[0x00, 0x01]])); // memory flags 0 min 1 page
  const exportSec = sec(7, vec([[...wstr('kv_len'), 0x00, 0x01], [...wstr('memory'), 0x02, 0x00]])); // func idx 1 (0 is import), mem idx 0
  const body = [0x00, 0x41, 0x00, 0x41, 0x08, 0x41, 0x20, 0x41, 0x20, 0x10, 0x00, 0x0b]; // const 0, 8, 32(outPtr), 32(maxLen), call 0, end (signed LEB128 single byte <64)
  const codeSec = sec(10, vec([[...uleb(body.length), ...body]]));
  const keyBytes = [...Buffer.from('greeting', 'utf8')];
  const dataPayload = [0x00, 0x41, 0x00, 0x0b, ...uleb(keyBytes.length), ...keyBytes]; // active seg, offset const 0, bytes
  const dataSec = sec(11, [...uleb(1), ...dataPayload]);
  const out = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...impSec, ...funcSec, ...memSec, ...exportSec, ...codeSec, ...dataSec]);
  // Validate well-formedness synchronously in test
  new WebAssembly.Module(out);
  return out;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-14 SubprocessTierWHost: real .wasm execution in isolated child process with whitelist host ABI and preemptive timeout', () => {
  it('executes add in child PID, kills infinite spin loop on timeout and recovers cleanly, blocks WASI imports and enforces host call budget', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wasm-t1-'));
    const addSpinBytes = buildAddSpinWasm();
    new WebAssembly.Module(addSpinBytes); // builder sanity check
    const wasmFile = path.join(dir, 'add-spin.wasm');
    fs.writeFileSync(wasmFile, addSpinBytes);

    const host = new SubprocessTierWHost({ wasmPath: wasmFile, runnerDir: path.join(dir, 'run'), defaultTimeoutMs: 5000 });
    cleanups.push(() => host.close());

    const init = await host.init();
    expect(init.pid).toBeGreaterThan(0);
    expect(init.pid).not.toBe(process.pid); // executed in separate OS process, never main process!

    const rAdd = await host.callExport('add', [20, 22]);
    expect(rAdd.value).toBe(42);
    expect(rAdd.childPid).toBe(init.pid);

    // Infinite loop -> preemptive child kill on timeout, then clean restart for subsequent calls
    const pidBeforeSpin = init.pid;
    await expect(host.callExport('spin', [], { timeoutMs: 600 })).rejects.toMatchObject({ code: 'PIG_TIMEOUT' });
    const rAfter = await host.callExport('add', [7, 5], { timeoutMs: 8000 });
    expect(rAfter.value).toBe(12);
    expect(rAfter.childPid).not.toBe(pidBeforeSpin); // new clean child PID after SIGKILL
    await host.close();

    // WASI / undeclared imports forbidden with PIG_FORBIDDEN
    const badFile = path.join(dir, 'wasi.wasm');
    fs.writeFileSync(badFile, buildForbiddenImportWasm());
    const badHost = new SubprocessTierWHost({ wasmPath: badFile, runnerDir: path.join(dir, 'run-bad'), allowedHostImports: ['kv_get'] });
    cleanups.push(() => badHost.close());
    await expect(badHost.init()).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    // kv_get host import bridge + preloaded snapshot + host call budget enforcement
    const kvFile = path.join(dir, 'kv.wasm');
    fs.writeFileSync(kvFile, buildKvGetWasm());
    const kvHost = new SubprocessTierWHost({ wasmPath: kvFile, runnerDir: path.join(dir, 'run-kv'), allowedHostImports: ['kv_get'], kvSnapshot: { greeting: 'hello-wasm-tier' } });
    cleanups.push(() => kvHost.close());
    const kvRes = await kvHost.callExport('kv_len', []);
    expect(kvRes.value).toBe('hello-wasm-tier'.length);
    expect(kvRes.hostCalls).toBe(1);

    // Same kv_get module but undeclared in allowedHostImports -> PIG_FORBIDDEN at init
    const kvNoAllow = new SubprocessTierWHost({ wasmPath: kvFile, runnerDir: path.join(dir, 'run-kv-noallow'), allowedHostImports: [] });
    cleanups.push(() => kvNoAllow.close());
    await expect(kvNoAllow.init()).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
  }, 60_000);
});

describe('F-14 ConnectorManager Tier-W integration: real .wasm stages/installs/executes via Policy path while JS-only Tier-W rejected', () => {
  it('stages and installs .wasm Tier-W connector, executes WASM in child via executeOp, handles op timeout without killing subsequent calls', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-cm-wasm-'));
    const mgr = new ConnectorManager({ connectorsDir: path.join(tmp, 'cm') });
    cleanups.push(async () => { await mgr.close(); fs.rmSync(tmp, { recursive: true, force: true }); });

    // 1. JS-only Tier-W still rejected (security guard preserved)
    const jsDir = path.join(tmp, 'js-pkg');
    fs.mkdirSync(jsDir, { recursive: true });
    fs.writeFileSync(path.join(jsDir, 'connector.mjs'), 'export async function executeOp(){return 1;}');
    const jsManifest = { connectorId: 'wasm-js-impostor', version: '1.0.0', kind: 'api', sandboxTier: 'W', operations: [{ opId: 'add', riskClass: 'read_only' }] };
    fs.writeFileSync(path.join(jsDir, 'manifest.json'), JSON.stringify(jsManifest));
    expect(() => mgr.stageConnector('wasm-js-impostor', { manifest: jsManifest, codeDir: jsDir })).toThrowError(expect.objectContaining({ code: 'PIG_CAPABILITY_UNAVAILABLE' }));

    // 2. Real .wasm Tier-W package with add + spin exports
    const wasmDir = path.join(tmp, 'wasm-pkg');
    fs.mkdirSync(wasmDir, { recursive: true });
    fs.writeFileSync(path.join(wasmDir, 'connector.wasm'), buildAddSpinWasm());
    const manifest = {
      connectorId: 'wasm-math-conn',
      version: '1.0.0',
      kind: 'api',
      sandboxTier: 'W',
      entry: 'connector.wasm',
      timeoutMsDefault: 5000,
      operations: [
        { opId: 'add', riskClass: 'read_only', timeoutMsDefault: 5000, inputSchema: { type: 'array', items: { type: 'number' } } },
        { opId: 'spin', riskClass: 'read_only', timeoutMsDefault: 700, wasmExport: 'spin', inputSchema: { type: 'array' } },
      ],
    };
    fs.writeFileSync(path.join(wasmDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    const staged = mgr.stageConnector('wasm-math-conn', { manifest, codeDir: wasmDir });
    expect(staged.connectorId).toBe('wasm-math-conn');

    const installed = await mgr.installStagedConnector('wasm-math-conn', { approvedBy: 'unit-test-admin' });
    expect(installed.ok).toBe(true);

    const res: any = await mgr.executeOp('wasm-math-conn', 'add', [19, 23]);
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(res.output?.value).toBe(42);
    expect(res.output?.pidDistinctFromMain).toBe(true);

    // Timeout op returns ok:false with PIG_TIMEOUT (or timeout error code) and does not break connector for next call
    const spinRes: any = await mgr.executeOp('wasm-math-conn', 'spin', []);
    expect(spinRes.ok).toBe(false);
    expect(String(spinRes.error?.code || '')).toMatch(/TIMEOUT/i);

    const afterRes: any = await mgr.executeOp('wasm-math-conn', 'add', [2, 3]);
    expect(afterRes.ok).toBe(true);
    expect(afterRes.output?.value).toBe(5);
  }, 90_000);
});
