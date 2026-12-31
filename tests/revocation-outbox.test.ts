import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { pushRevocationGossipToPeers } from '../packages/runtime/src/revocation-gossip-sync.js';
import type { CapabilityToken } from '../packages/policy/src/index.js';

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('F-16 Persistent revocation gossip outbox with backoff, retry and restart survival', () => {
  it('queues failed push in SQLite outbox, survives sender runtime restart, respects backoff, and delivers after peer recovers', async () => {
    const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-outbox-A-'));
    const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-outbox-B-'));
    let rtA = new NodeRuntime({ dataDir: dirA });
    let rtB = new NodeRuntime({ dataDir: dirB });
    cleanups.push(async () => { try { await rtA.stop(); } catch {} fs.rmSync(dirA, { recursive: true, force: true }); });
    cleanups.push(async () => { try { await rtB.stop(); } catch {} fs.rmSync(dirB, { recursive: true, force: true }); });

    await rtA.start();
    await rtB.start();
    const srvA = await rtA.startHttpServer(0, '127.0.0.1');
    const srvB = await rtB.startHttpServer(0, '127.0.0.1');

    const begun = rtA.remote.beginPairing();
    const hello = rtA.remote.createPairingHello({ sessionId: begun.sessionId, endpoints: [srvA.url] });
    const ack = rtB.remote.acceptPairingHello(hello, { endpoints: [srvB.url] });
    const done = rtA.remote.completePairing(ack);
    rtA.remote.confirmSasPairing(done.sessionId, true);
    rtB.remote.confirmSasPairing(ack.responderSessionId || ack.sessionId, true);

    const userKp = crypto.generateKeyPairSync('ed25519');
    const userPub = userKp.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const rootToken: CapabilityToken = rtA.policy.issueCapabilityToken({
      subjectPubKey: userPub, capabilities: ['outbox.cap'], constraints: { expiresAt: Date.now() + 120_000, aud: 'outbox-aud' },
    });
    const verifyOpts = { expectedAud: 'outbox-aud', rootPublicKeys: [rtA.policy.publicKeyPem] };
    expect(rtB.policy.verifyCapabilityToken(rootToken, verifyOpts).valid).toBe(true);

    const signed = rtA.policy.revokeAndSignTokenRevocation({ token: rootToken, reason: 'outbox test' });

    // Push while peer network is failing (inject failing fetchImpl) -> delivery fails and records queued in outbox
    const failingFetch = (async () => { throw new Error('simulated ECONNREFUSED peer offline'); }) as typeof fetch;
    const failRes = await pushRevocationGossipToPeers(rtA, signed.records, { targetNodeIds: [rtB.nodeId], fetchImpl: failingFetch });
    expect(failRes.delivered[0]?.ok).toBe(false);
    expect(rtA.policy.countRevocationOutbox(rtB.nodeId)).toBe(signed.records.length);
    expect(rtB.policy.verifyCapabilityToken(rootToken, verifyOpts).valid).toBe(true); // not yet delivered to B

    // Restart sender runtime A -> outbox survives SQLite restart
    const nodeIdA = rtA.nodeId;
    await rtA.stop();
    rtA = new NodeRuntime({ dataDir: dirA, nodeId: nodeIdA });
    await rtA.start();
    expect(rtA.policy.countRevocationOutbox(rtB.nodeId)).toBe(signed.records.length);

    // Backoff window gate: set an explicit future next_attempt_at AFTER restart so runtime restart
    // duration under parallel load cannot race the 3s window. Non-force flush must not send due-undue entries.
    rtA.policy.rawDb().prepare('UPDATE revocation_gossip_outbox SET next_attempt_at = ? WHERE peer_node_id = ?').run(Date.now() + 60_000, rtB.nodeId);
    const earlyFlush = await rtA.flushRevocationOutbox();
    expect(earlyFlush.duePeers).toBe(0);
    expect(earlyFlush.remaining).toBe(signed.records.length);

    // Failed forced retry while network still down -> outbox rows stay, attempt_count increments and next_attempt_at pushed into backoff future
    const failedRetry = await rtA.flushRevocationOutbox({ force: true, fetchImpl: failingFetch, timeoutMs: 3000 });
    expect(failedRetry.deliveredPeers).toBe(0);
    expect(failedRetry.remaining).toBe(signed.records.length);
    const backoffRows = rtA.policy.rawDb().prepare('SELECT attempt_count, next_attempt_at, last_error FROM revocation_gossip_outbox WHERE peer_node_id = ?').all(rtB.nodeId) as Array<{ attempt_count: number; next_attempt_at: number; last_error: string }>;
    expect(backoffRows.length).toBe(signed.records.length);
    for (const row of backoffRows) {
      expect(Number(row.attempt_count)).toBeGreaterThanOrEqual(1);
      expect(Number(row.next_attempt_at)).toBeGreaterThan(Date.now());
      expect(String(row.last_error || '').length).toBeGreaterThan(0);
    }

    // Force flush now that network/peer reachable -> delivers to B, B revokes token, outbox cleared (acked)
    const forcedFlush = await rtA.flushRevocationOutbox({ force: true, timeoutMs: 8000 });
    expect(forcedFlush.deliveredPeers).toBeGreaterThanOrEqual(1);
    expect(forcedFlush.remaining).toBe(0);
    expect(rtA.policy.countRevocationOutbox()).toBe(0);
    expect(rtB.policy.verifyCapabilityToken(rootToken, verifyOpts).valid).toBe(false);

    // Direct successful push also clears any pre-existing queued entries (idempotent ack)
    rtA.policy.enqueueRevocationOutbox(rtB.nodeId, signed.records.map((r) => r.recordId));
    expect(rtA.policy.countRevocationOutbox(rtB.nodeId)).toBeGreaterThan(0);
    const directOk = await pushRevocationGossipToPeers(rtA, signed.records, { targetNodeIds: [rtB.nodeId] });
    expect(directOk.delivered.some((d) => d.ok)).toBe(true);
    expect(rtA.policy.countRevocationOutbox(rtB.nodeId)).toBe(0);
  }, 120_000);
});
