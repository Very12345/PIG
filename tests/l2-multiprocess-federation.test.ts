import { describe, it, expect, afterEach } from 'vitest';
import { fork, type ChildProcess } from 'node:child_process';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const children: ChildProcess[] = [];
const dirs: string[] = [];
afterEach(async () => {
  for (const c of children.splice(0)) {
    if (c.exitCode === null) {
      c.kill('SIGTERM');
      await new Promise<void>(r => {
        const t = setTimeout(() => { try { c.kill('SIGKILL'); } catch { /* ignore */ } r(); }, 5000);
        c.on('exit', () => { clearTimeout(t); r(); });
      });
    }
  }
  while (dirs.length) { try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ } }
});

function spawnNodeWorker(opts: { role: 'B' | 'A'; dataDir: string; port: number; targetPort?: number }) {
  const script = path.join(opts.dataDir, `worker-${opts.role}.mjs`);
  const runtimeDist = path.resolve('packages/runtime/dist/node-runtime.js').replace(/\\/g, '/');
  const code = opts.role === 'B'
    ? `
      import { NodeRuntime } from 'file:///${runtimeDist}';
      const rt = new NodeRuntime({ dataDir: ${JSON.stringify(opts.dataDir)}, nodeId: 'OS_NODE_B' });
      await rt.start();
      rt.capabilities.register({
        capabilityId: 'os.cross.add', nodeId: 'OS_NODE_B', riskClass: 'read_only',
        handler: async (input) => ({ sum: Number(input.a) + Number(input.b), executedPid: process.pid, nodeId: 'OS_NODE_B' }),
      });
      const l2 = await rt.startL2RpcServer(${opts.port}, '127.0.0.1');
      console.log('B_READY ' + l2.port);
      process.on('SIGTERM', async () => { await rt.stop(); process.exit(0); });
    `
    : `
      import { NodeRuntime } from 'file:///${runtimeDist}';
      const rt = new NodeRuntime({ dataDir: ${JSON.stringify(opts.dataDir)}, nodeId: 'OS_NODE_A' });
      await rt.start();
      rt.capabilities.register({
        capabilityId: 'os.cross.add', nodeId: 'OS_NODE_B',
        endpointUrl: 'h2://127.0.0.1:' + ${opts.targetPort},
        riskClass: 'read_only',
      });
      const out = await rt.gateway.invoke('os.cross.add', { a: 40, b: 2 }, { targetNodeId: 'OS_NODE_B' });
      console.log('A_RESULT ' + JSON.stringify({ ...out, callerPid: process.pid }));
      await rt.stop();
      process.exit(0);
    `;
  fs.writeFileSync(script, code, 'utf8');
  const c = fork(script, [], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
  children.push(c);
  return c;
}

describe('Multi-OS-process L2 federation (two separate Node OS processes talking via h2:// HTTP/2)', () => {
  it('process A invokes process B capability over TCP HTTP/2 and verifies distinct OS PIDs', async () => {
    const dA = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-osp-a-'));
    const dB = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-osp-b-'));
    dirs.push(dA, dB);
    const bPort = await new Promise<number>((resolve, reject) => {
      const srv = net.createServer();
      srv.once('error', reject);
      srv.listen(0, '127.0.0.1', () => {
        const a = srv.address();
        const p = typeof a === 'object' && a ? a.port : 0;
        srv.close(() => resolve(p));
      });
    });

    const cb = spawnNodeWorker({ role: 'B', dataDir: dB, port: bPort });
    const bPortResolved = await new Promise<number>((resolve, reject) => {
      let buf = '';
      cb.stdout!.on('data', d => {
        buf += d.toString();
        const m = buf.match(/B_READY (\d+)/);
        if (m) resolve(Number(m[1]));
      });
      cb.on('exit', c => reject(new Error('B exited early: ' + c)));
      setTimeout(() => reject(new Error('B ready timeout')), 20000);
    });

    const ca = spawnNodeWorker({ role: 'A', dataDir: dA, port: 0, targetPort: bPortResolved });
    const aOut = await new Promise<string>((resolve, reject) => {
      let out = '', err = '';
      ca.stdout!.on('data', d => { out += d.toString(); });
      ca.stderr!.on('data', d => { err += d.toString(); });
      ca.on('exit', code => {
        if (code === 0 && out.includes('A_RESULT')) resolve(out);
        else reject(new Error(`A failed code=${code}: ${err}`));
      });
      setTimeout(() => reject(new Error('A result timeout: ' + err)), 20000);
    });

    const jsonLine = aOut.split('\n').find(l => l.startsWith('A_RESULT '))!;
    const res = JSON.parse(jsonLine.slice('A_RESULT '.length));
    expect(res.sum).toBe(42);
    expect(res.nodeId).toBe('OS_NODE_B');
    expect(typeof res.executedPid).toBe('number');
    expect(res.executedPid).not.toBe(res.callerPid);
  }, 45000);
});
