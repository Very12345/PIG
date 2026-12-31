import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ConnectorManager } from '../packages/connector-core/src/index.js';
import { DataCore } from '../packages/data-core/src/index.js';

function sleb(n: number): number[] {
  const out: number[] = [];
  let value = n;
  let more = true;
  while (more) {
    let byte = value & 0x7f;
    value >>= 7;
    if ((value === 0 && (byte & 0x40) === 0) || (value === -1 && (byte & 0x40) !== 0)) more = false;
    else byte |= 0x80;
    out.push(byte & 0xff);
  }
  return out;
}
function uleb(n: number): number[] {
  const out: number[] = [];
  let v = n >>> 0;
  do { let b = v & 0x7f; v >>>= 7; if (v !== 0) b |= 0x80; out.push(b); } while (v !== 0);
  return out;
}
function sec(id: number, p: number[]): number[] { return [id, ...uleb(p.length), ...p]; }
function wstr(s: string): number[] { const b = [...Buffer.from(s, 'utf8')]; return [...uleb(b.length), ...b]; }
function vec(items: number[][]): number[] { return [...uleb(items.length), ...items.flat()]; }

/** Module importing env.kv_get & env.kv_put (both (i32,i32,i32,i32)->i32), memory 1 page, exports put_demo/read_demo. */
function buildKvBridgeWasm(readKey: string): Uint8Array {
  const keyBytes = [...Buffer.from(readKey, 'utf8')];
  const valBytes = [...Buffer.from('from-guest-wasm', 'utf8')];
  // Layout: write key at 0 (len 4), write value at 16, read key at 64 (readKey), out at 160
  const kOff = 0, vOff = 16, rOff = 64, outOff = 160;
  const typeSec = sec(1, vec([
    [0x60, 0x04, 0x7f, 0x7f, 0x7f, 0x7f, 0x01, 0x7f], // type0 host (4 i32)->i32
    [0x60, 0x00, 0x01, 0x7f], // type1 () -> i32
  ]));
  const impSec = sec(2, vec([
    [...wstr('env'), ...wstr('kv_get'), 0x00, 0x00],
    [...wstr('env'), ...wstr('kv_put'), 0x00, 0x00],
  ]));
  const funcSec = sec(3, vec([[0x01], [0x01]])); // 2 defined funcs of type1 -> indices 2 (put_demo) and 3 (read_demo)
  const memSec = sec(5, vec([[0x00, 0x01]]));
  const exportSec = sec(7, vec([
    [...wstr('put_demo'), 0x00, 0x02],
    [...wstr('read_demo'), 0x00, 0x03],
    [...wstr('memory'), 0x02, 0x00],
  ]));
  const op = (n: number) => [0x41, ...sleb(n)];
  const pb = [0x00, ...op(kOff), ...op(4), ...op(vOff), ...op(valBytes.length), 0x10, 0x01, 0x0b]; // call kv_put (import idx 1), end
  const rb = [0x00, ...op(rOff), ...op(keyBytes.length), ...op(outOff), ...op(64), 0x10, 0x00, 0x0b]; // call kv_get (import idx 0), end
  const codeSec = sec(10, vec([[...uleb(pb.length), ...pb], [...uleb(rb.length), ...rb]]));
  const seg = (off: number, bytes: number[]) => [0x00, ...op(off), 0x0b, ...uleb(bytes.length), ...bytes];
  const dataSec = sec(11, [...uleb(3),
    ...seg(kOff, [0x6b, 0x5f, 0x6f, 0x6b]), // 'k_ok'
    ...seg(vOff, valBytes),
    ...seg(rOff, keyBytes),
  ]);
  const out = Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...typeSec, ...impSec, ...funcSec, ...memSec, ...exportSec, ...codeSec, ...dataSec]);
  new WebAssembly.Module(out);
  return out;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-17 Tier-W KV bridge: DataCore ACL preload and Policy-governed kv_put persistence', () => {
  it('preloads ACL-permitted DataCore content into kv_get, persists allowed kv_put intents and rejects Policy-denied writes', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-wasm-kv-pol-'));
    const dataCore = new DataCore({ dir: path.join(root, 'data'), nodeId: 'wasm-kv-node' });
    cleanups.push(() => { try { dataCore.close(); } catch {} fs.rmSync(root, { recursive: true, force: true }); });

    // Preload source object in DataCore namespace 'wasm_seed_ns'
    const seedMeta = dataCore.createObject({ namespace: 'wasm_seed_ns', logicalPath: '/seed/greeting.txt', kind: 'note', data: Buffer.from('preloaded-from-datacore'), mimeType: 'text/plain' } as any);
    const seedRef = `pig://${seedMeta.namespace}/${seedMeta.objectId}`;

    let denyWrites = false;
    const policy = {
      async authorize(req: any) {
        if (req.action === 'data.put_object' && denyWrites) {
          return { decision: 'forbid', allowed: false, reasons: ['denied_by_test_policy'] };
        }
        return { decision: 'allow', allowed: true };
      },
      async consumePermit() { return { ok: true }; },
    };

    const mgr = new ConnectorManager({ connectorsDir: path.join(root, 'cm'), dataCore, policy });
    cleanups.push(async () => { await mgr.close(); });

    const pkgDir = path.join(root, 'pkg');
    fs.mkdirSync(pkgDir, { recursive: true });
    fs.writeFileSync(path.join(pkgDir, 'connector.wasm'), buildKvBridgeWasm('greeting'));
    const manifest = {
      connectorId: 'wasm-kv-pol-conn',
      version: '1.0.0',
      kind: 'api',
      sandboxTier: 'W',
      entry: 'connector.wasm',
      allowedHostImports: ['kv_get', 'kv_put'],
      wasmDataNamespace: 'wasm_kv_store',
      timeoutMsDefault: 10000,
      operations: [
        { opId: 'read_demo', riskClass: 'read_only', timeoutMsDefault: 8000 },
        { opId: 'put_demo', riskClass: 'read_only', timeoutMsDefault: 8000 },
      ],
    };
    fs.writeFileSync(path.join(pkgDir, 'manifest.json'), JSON.stringify(manifest, null, 2));

    mgr.stageConnector('wasm-kv-pol-conn', { manifest, codeDir: pkgDir });
    await mgr.installStagedConnector('wasm-kv-pol-conn', { approvedBy: 'tester' });

    // 1. Preload via kvRefs (DataCore ACL verified read) -> WASM kv_get sees exact content length
    const readRes: any = await mgr.executeOp('wasm-kv-pol-conn', 'read_demo', { args: [], kvRefs: { greeting: seedRef, missing: 'pig://wasm_seed_ns/nonexistent-id' } });
    expect(readRes.ok, JSON.stringify(readRes)).toBe(true);
    expect(readRes.output.value).toBe('preloaded-from-datacore'.length);
    expect(readRes.output.kvPreloadedKeys).toContain('greeting');
    expect(readRes.output.kvPreloadDenied).toContain('missing');
    expect(readRes.output.pidDistinctFromMain).toBe(true);

    // 2. Policy ALLOWS write -> kv_put intent persisted into DataCore namespace 'wasm_kv_store' with exact guest payload
    const putRes1: any = await mgr.executeOp('wasm-kv-pol-conn', 'put_demo', { args: [] });
    expect(putRes1.ok).toBe(true);
    expect(putRes1.output.writeResults).toEqual([{ key: 'k_ok', applied: true }]);

    const storedRows = dataCore.db.raw.prepare("SELECT logical_path FROM object_meta WHERE namespace = 'wasm_kv_store'").all() as Array<{ logical_path: string }>;
    expect(storedRows.length).toBe(1);
    expect(storedRows[0].logical_path).toContain('/wasm-kv/k_ok');

    // 3. Policy DENIES write -> writeResults marked applied:false and NO new object written to DataCore
    denyWrites = true;
    const putRes2: any = await mgr.executeOp('wasm-kv-pol-conn', 'put_demo', { args: [] });
    expect(putRes2.ok).toBe(true);
    expect(putRes2.output.writeResults[0]?.applied).toBe(false);
    expect(String(putRes2.output.writeResults[0]?.reason)).toContain('policy');
    const storedRowsAfterDeny = dataCore.db.raw.prepare("SELECT COUNT(*) AS c FROM object_meta WHERE namespace = 'wasm_kv_store'").get() as { c: number };
    expect(Number(storedRowsAfterDeny.c)).toBe(1); // still 1, denied write did NOT persist
  }, 90_000);
});
