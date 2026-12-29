import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { syncRemoteNodesToCalc } from '../packages/runtime/src/runtime-wiring.js';

function nonLoopbackIp(): string {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const n of list || []) {
      if (n.family === 'IPv4' && !n.internal) return n.address;
    }
  }
  return '127.0.0.1';
}

const rts: NodeRuntime[] = [];
afterEach(async () => {
  while (rts.length) {
    const rt = rts.pop()!;
    try { await rt.stop(); } catch { /* ignore */ }
    try { fs.rmSync(rt.dataDir, { recursive: true, force: true, maxRetries: 3 }); } catch { /* ignore */ }
  }
});

function makeRt(config: Record<string, any> = {}): NodeRuntime {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-l2auto-'));
  const rt = new NodeRuntime({ dataDir: dir, config });
  rts.push(rt);
  return rt;
}

describe('T-05 L2 endpoint auto-publish and peer capability directory sync', () => {
  it('discovers h2s:// endpoint via /health, pulls capabilities over signed L2, routes targetNodeId over L2 TLS without touching local records, and cleans up stale remote entries', async () => {
    const ip = nonLoopbackIp();
    const rtA = makeRt();
    const rtB = makeRt();
    await rtA.start();
    await rtB.start();
    const httpA = await rtA.startHttpServer(0, '0.0.0.0');
    const httpB = await rtB.startHttpServer(0, '0.0.0.0');
    const l2B = await rtB.startL2RpcServer(0, '0.0.0.0');
    expect(l2B.tls).toBe(true);

    const httpBaseB = `http://${ip}:${httpB.port}`;
    const httpBaseA = `http://${ip}:${httpA.port}`;
    const l2ExpectedPrefix = `h2s://${ip}:`;

    // B health endpoint publishes reachable L2 endpoint (never 0.0.0.0)
    const healthB = await fetch(`${httpBaseB}/health`).then(r => r.json()) as any;
    expect(healthB.l2Endpoint).toBeDefined();
    expect(healthB.l2Endpoint.startsWith(l2ExpectedPrefix)).toBe(true);

    // Mutual SAS trust between A and B
    const pubA = rtA.getNodeTlsCertificate().publicKeyPem;
    const pubB = rtB.getNodeTlsCertificate().publicKeyPem;
    (rtA.remote as any).upsertPeer(rtB.nodeId, pubB, [httpBaseB, healthB.l2Endpoint], true);
    (rtB.remote as any).upsertPeer(rtA.nodeId, pubA, [httpBaseA], true);

    // B exposes remote capabilities
    rtB.registerCapability({
      capabilityId: 'test.auto.remote', riskClass: 'read_only',
      handler: async (input: any) => ({ ok: true, from: 'B', value: Number(input?.x ?? 0) + 1, servedBy: rtB.nodeId }),
    } as any);
    // Both A and B share a capabilityId with node-specific results
    rtA.registerCapability({
      capabilityId: 'test.auto.shared', riskClass: 'read_only',
      handler: async () => ({ ok: true, from: 'A-local' }),
    } as any);
    rtB.registerCapability({
      capabilityId: 'test.auto.shared', riskClass: 'read_only',
      handler: async () => ({ ok: true, from: 'B-remote' }),
    } as any);

    // Sync peer directory (HTTP /v1/capabilities non-loopback requires auth, so L2 capabilities.list is the authenticated path)
    await syncRemoteNodesToCalc(rtA as any);

    expect(rtA.peerL2Endpoints.get(rtB.nodeId)?.endpoint).toBe(healthB.l2Endpoint);
    const mirroredRemote = (rtA.capabilities as any).resolveExact('test.auto.remote', rtB.nodeId);
    expect(mirroredRemote).toBeTruthy();
    expect(String(mirroredRemote.endpointUrl).startsWith('h2s://')).toBe(true);

    // Explicit targetNodeId call dispatches over h2s:// L2 TLS to B without manual endpoint registration
    const remoteResult = await rtA.gateway.invoke('test.auto.remote', { x: 41 }, { targetNodeId: rtB.nodeId, riskClass: 'read_only' } as any);
    expect(remoteResult).toMatchObject({ ok: true, from: 'B', value: 42, servedBy: rtB.nodeId });

    // Local record for shared capability is never overwritten by peer mirror
    const localShared = await rtA.gateway.invoke('test.auto.shared', {}, { riskClass: 'read_only' } as any);
    expect(localShared).toMatchObject({ from: 'A-local' });
    // Remote shared capability via targetNodeId goes to B
    const sharedOnB = await rtA.gateway.invoke('test.auto.shared', {}, { targetNodeId: rtB.nodeId, riskClass: 'read_only' } as any);
    expect(sharedOnB).toMatchObject({ from: 'B-remote' });

    // Unregister remote capability on B -> next sync removes mirrored record from A's registry for B only
    rtB.capabilities.unregister('test.auto.remote', rtB.nodeId);
    await syncRemoteNodesToCalc(rtA as any);
    expect((rtA.capabilities as any).resolveExact('test.auto.remote', rtB.nodeId)).toBeUndefined();
    expect((rtA.capabilities as any).resolveExact('test.auto.shared', rtA.nodeId)).toBeTruthy();
  }, 60_000);

  it('supports opt-in l2Rpc.enabled auto-start without changing default behavior', async () => {
    const rtDefault = makeRt();
    await rtDefault.start();
    expect((rtDefault as any).l2RpcUrl).toBeUndefined();

    const rtAuto = makeRt({ l2Rpc: { enabled: true, port: 0, host: '127.0.0.1' } });
    await rtAuto.start();
    expect(rtAuto.l2RpcUrl).toBeTruthy();
  }, 40_000);
});
