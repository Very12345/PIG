import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { pushRevocationGossipToPeers } from '../packages/runtime/src/revocation-gossip-sync.js';
import { H2RpcClient } from '../packages/protocol/src/h2-client.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

async function makeRt(label: string): Promise<NodeRuntime> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `pig-l2g-${label}-`));
  const rt = new NodeRuntime({ dataDir: dir });
  cleanups.push(async () => { try { await rt.stop(); } catch {} try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
  await rt.start();
  return rt;
}

function pairTwo(a: NodeRuntime, b: NodeRuntime, aHttp: string, bHttp: string): void {
  const begun = a.remote.beginPairing();
  const hello = a.remote.createPairingHello({ sessionId: begun.sessionId, endpoints: [aHttp] });
  const ack = b.remote.acceptPairingHello(hello, { endpoints: [bHttp] });
  const done = a.remote.completePairing(ack);
  a.remote.confirmSasPairing(done.sessionId, true);
  b.remote.confirmSasPairing(ack.responderSessionId || ack.sessionId, true);
}

function issueChain(rt: NodeRuntime, aud: string) {
  const kp = crypto.generateKeyPairSync('ed25519');
  const userPub = kp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const userPriv = kp.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const root = rt.policy.issueCapabilityToken({
    subjectPubKey: userPub, capabilities: ['cap.l2'], constraints: { expiresAt: Date.now() + 120_000, aud },
  });
  const child = rt.policy.issueCapabilityToken({
    parentToken: root, parentSigningPrivateKey: userPriv, subjectPubKey: userPub,
    capabilities: ['cap.l2'], constraints: { expiresAt: root.constraints.expiresAt - 1000, aud },
  });
  return { root, child, verifyOpts: { expectedAud: aud, rootPublicKeys: [rt.policy.publicKeyPem], requiredCapabilities: ['cap.l2'] } };
}

describe('L2 h2s:// revocation gossip transport and multi-hop anti-loop relay', () => {
  it('delivers signed revocation records over h2s:// L2 RPC (TLS pinned), rejects unsigned L2 callers, and merges back', async () => {
    const rtA = await makeRt('l2a');
    const rtB = await makeRt('l2b');
    const srvA = await rtA.startHttpServer(0, '127.0.0.1');
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');
    pairTwo(rtA, rtB, srvA.url, srvB.url);

    // Start B L2 with explicit TLS enabled even on loopback -> h2s://
    const l2B = await rtB.startL2RpcServer(0, '127.0.0.1', { tls: true });
    expect(l2B.tls).toBe(true);
    expect(l2B.l2Url.startsWith('h2s://')).toBe(true);

    const { root, child, verifyOpts } = issueChain(rtA, 'l2-rev-aud');
    expect(rtB.policy.verifyCapabilityToken(child, verifyOpts)).toEqual({ valid: true });

    // 1. Unsigned L2 client call to revocations.gossip must be rejected (authenticatedNodeId missing)
    const originHttp = l2B.url;
    const rawUnsigned = new H2RpcClient(originHttp, { nodeId: rtA.nodeId, tls: { rejectUnauthorized: false }, autoHandshake: false } as any);
    try {
      await expect(rawUnsigned.rpc('revocations.gossip', { records: [] }, { timeoutMs: 5000 } as any)).rejects.toThrow();
    } finally {
      try { rawUnsigned.close(); } catch {}
    }
    expect(rtB.policy.verifyCapabilityToken(child, verifyOpts).valid).toBe(true);

    // 2. Signed L2 push via pushRevocationGossipOverL2 with TLS pin -> B revokes token
    const signed = rtA.policy.revokeAndSignTokenRevocation({ token: root, reason: 'l2 h2s revoke' });
    expect(signed.broadcastAllowed).toBe(true);
    const pushed = await rtA.pushRevocationGossipOverL2(l2B.l2Url, rtB.nodeId, signed.records);
    expect(pushed.ok).toBe(true);
    expect(pushed.accepted).toBe(1);
    const afterB = rtB.policy.verifyCapabilityToken(child, verifyOpts);
    expect(afterB.valid).toBe(false);
    expect(afterB.reason).toContain('token_revoked_at_');
  }, 90_000);

  it('relays newly learned revocation A -> B -> C across 3 SAS-trusted nodes without loops (origin preserved, hop sender recorded)', async () => {
    const rtA = await makeRt('ra');
    const rtB = await makeRt('rb');
    const rtC = await makeRt('rc');
    const srvA = await rtA.startHttpServer(0, '127.0.0.1');
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');
    const srvC = await rtC.startHttpServer(0, '127.0.0.1');

    pairTwo(rtA, rtB, srvA.url, srvB.url);
    pairTwo(rtA, rtC, srvA.url, srvC.url);
    pairTwo(rtB, rtC, srvB.url, srvC.url);

    expect(Object.keys(rtB.policy.trustStore).length).toBe(2);
    expect(Object.keys(rtC.policy.trustStore).length).toBe(2);

    const { root, child } = issueChain(rtA, 'mesh-rev-aud');
    const vOpts = { expectedAud: 'mesh-rev-aud', rootPublicKeys: [rtA.policy.publicKeyPem] };
    expect(rtB.policy.verifyCapabilityToken(child, vOpts).valid).toBe(true);
    expect(rtC.policy.verifyCapabilityToken(child, vOpts).valid).toBe(true);

    const signed = rtA.policy.revokeAndSignTokenRevocation({ token: root, reason: 'mesh multi-hop' });
    // Push ONLY to B directly (A never directly posts to C)
    const direct = await pushRevocationGossipToPeers(rtA, signed.records, { targetNodeIds: [rtB.nodeId] });
    expect(direct.delivered.some((d) => d.nodeId === rtB.nodeId && d.ok)).toBe(true);

    // Wait until C receives relayed revocation via B
    const deadline = Date.now() + 15_000;
    let cVerdict = rtC.policy.verifyCapabilityToken(child, vOpts);
    while (cVerdict.valid && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      cVerdict = rtC.policy.verifyCapabilityToken(child, vOpts);
    }
    expect(cVerdict.valid, 'C must learn revocation relayed from A via B').toBe(false);
    expect(cVerdict.reason).toContain('token_revoked_at_');

    // Verify hop provenance recorded in C's revocation_gossip table: origin = A, received_from = B
    const rowC = (rtC.policy as any).rawDb().prepare('SELECT origin_node_id, received_from_node FROM revocation_gossip WHERE record_id = ?').get(signed.records[0].recordId);
    expect(rowC).toMatchObject({ origin_node_id: rtA.nodeId, received_from_node: rtB.nodeId });

    // Allow relay echo cycles to run; record count on C must stay stable (no infinite loop / duplicate growth)
    const countBefore = (rtC.policy as any).rawDb().prepare('SELECT COUNT(*) AS c FROM revocation_gossip').get().c;
    await new Promise((r) => setTimeout(r, 1200));
    const countAfter = (rtC.policy as any).rawDb().prepare('SELECT COUNT(*) AS c FROM revocation_gossip').get().c;
    expect(countAfter).toBe(countBefore);
  }, 90_000);
});
