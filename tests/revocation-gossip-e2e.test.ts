import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { capabilityTokenFingerprint, signRevocationRecord } from '../packages/policy/src/index.js';
import type { CapabilityToken } from '../packages/policy/src/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('T-14 cross-machine revocation gossip between two real SAS-paired NodeRuntimes', () => {
  it('A revokes cross-node token -> B syncs via signed HTTP gossip and rejects token; forged push fails; restart persists', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-rev-rtA-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-rev-rtB-'));

    let rtA = new NodeRuntime({ dataDir: dirA });
    let rtB = new NodeRuntime({ dataDir: dirB });
    const nodeIdB = rtB.nodeId;

    cleanups.push(async () => { try { await rtA.stop(); } catch {} fs.rmSync(dirA, { recursive: true, force: true }); });
    cleanups.push(async () => { try { await rtB.stop(); } catch {} fs.rmSync(dirB, { recursive: true, force: true }); });

    await rtA.start();
    await rtB.start();
    const srvA = await rtA.startHttpServer(0, '127.0.0.1');
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');

    // Real SAS pairing handshake + explicit SAS confirmation on both sides
    const begun = rtA.remote.beginPairing();
    const hello = rtA.remote.createPairingHello({ sessionId: begun.sessionId, endpoints: [srvA.url] });
    const ack = rtB.remote.acceptPairingHello(hello, { endpoints: [srvB.url] });
    const done = rtA.remote.completePairing(ack);
    expect(done.ok).toBe(true);
    expect(rtA.remote.confirmSasPairing(done.sessionId, true).ok).toBe(true);
    expect(rtB.remote.confirmSasPairing(ack.responderSessionId || ack.sessionId, true).ok).toBe(true);

    expect(rtB.policy.trustStore[rtA.nodeId]).toBeTruthy(); // policy trustStore synced with SAS peer

    // A issues cross-node token chain for B (standard delegation: child signed by parent subject key)
    const kpUser = (await import('node:crypto')).default.generateKeyPairSync('ed25519');
    const userPub = kpUser.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const userPriv = kpUser.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const rootToken: CapabilityToken = rtA.policy.issueCapabilityToken({
      subjectPubKey: userPub,
      capabilities: ['fs.read'],
      resourcePrefixes: ['/notes'],
      constraints: { expiresAt: Date.now() + 120_000, aud: 'node-b-aud' },
    });
    const child = rtA.policy.issueCapabilityToken({
      parentToken: rootToken,
      parentSigningPrivateKey: userPriv,
      subjectPubKey: rtB.identityPublicKeyPem,
      capabilities: ['fs.read'],
      constraints: { expiresAt: rootToken.constraints.expiresAt - 500, aud: 'node-b-aud' },
    });

    const verifyOpts = { expectedAud: 'node-b-aud', rootPublicKeys: [rtA.policy.publicKeyPem], requiredCapabilities: ['fs.read'] };
    expect(rtB.policy.verifyCapabilityToken(child, verifyOpts)).toEqual({ valid: true });

    // Negative control over HTTP: attacker-like caller on loopback pushes a forged revocation record (signed with random key claiming A's issuerPubKey)
    const forged = signRevocationRecord({
      subjectFingerprint: capabilityTokenFingerprint(rootToken),
      issuerPubKey: rtA.policy.publicKeyPem,
      revokedAtMs: Date.now(),
      originNodeId: rtA.nodeId,
    }, rtB.policy.privateKeyPem, rtB.policy.publicKeyPem); // wrong signing key
    const forgedHttp = await fetch(`${srvB.url}/v1/policy/revocations/gossip`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ records: [{ ...forged, issuerPubKey: rtA.policy.publicKeyPem }] }),
    });
    expect(forgedHttp.status).toBe(200);
    const forgedBody: any = await forgedHttp.json();
    expect(forgedBody.accepted).toBe(0);
    expect(forgedBody.rejected[0].reason).toBe('invalid_signature');
    expect(rtB.policy.verifyCapabilityToken(child, verifyOpts).valid).toBe(true);

    // Real revoke + gossip push from A
    const result = await rtA.revokeTokenAndGossip({ token: rootToken, reason: 'e2e cross-node revoke test' });
    expect(result.broadcastAllowed).toBe(true);
    expect(result.records.length).toBe(1);
    expect(result.delivered.some((d) => d.ok)).toBe(true);

    // B now rejects token chain
    const onB = rtB.policy.verifyCapabilityToken(child, verifyOpts);
    expect(onB.valid).toBe(false);
    expect(onB.reason).toContain('token_revoked_at_');

    // Unauthenticated non-SAS HTTP call cannot push (loopback signed-record verification still rejects arbitrary junk)
    const junk = await (await fetch(`${srvB.url}/v1/policy/revocations/gossip`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ records: 'not-an-array' }),
    })).json().catch(() => null) as any;
    expect(junk?.error || junk).toBeTruthy();
    expect(rtB.policy.verifyCapabilityToken(child, verifyOpts).valid).toBe(false);

    // Restart B runtime completely (same dataDir, same nodeId) -> revocation still active after reopen
    await rtB.stop();
    rtB = new NodeRuntime({ dataDir: dirB, nodeId: nodeIdB });
    await rtB.start();
    const srvB2 = await rtB.startHttpServer(0, '127.0.0.1');
    void srvB2;
    const afterRestart = rtB.policy.verifyCapabilityToken(child, { ...verifyOpts, rootPublicKeys: [rtA.policy.publicKeyPem] });
    expect(afterRestart.valid).toBe(false);
    expect(afterRestart.reason).toContain('token_revoked_at_');
    expect(rtB.policy.exportRevocationGossip().length).toBeGreaterThanOrEqual(1);

    // Clean runtime A stop happens via cleanups array (captures old rtA variable ref; rtA unchanged)
    void srvB2;
  }, 90_000);
});
