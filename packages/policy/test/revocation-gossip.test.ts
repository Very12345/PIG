import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { PolicyEngine, capabilityTokenFingerprint, signRevocationRecord } from '../src/index.js';
import type { CapabilityToken, SignedRevocationRecord } from '../src/index.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

function makeEngine(opts: ConstructorParameters<typeof PolicyEngine>[0] = {}): PolicyEngine {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-rev-unit-'));
  const dbPath = path.join(dir, 'policy.db');
  const e = new PolicyEngine({ dbPath, ...opts });
  cleanups.push(() => { try { e.close(); } catch { /* ignore */ } try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });
  return e;
}

function issuePair(A: PolicyEngine) {
  const kp1 = crypto.generateKeyPairSync('ed25519');
  const kp2 = crypto.generateKeyPairSync('ed25519');
  const user1Pub = kp1.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const user1Priv = kp1.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
  const user2Pub = kp2.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  const rootToken = A.issueCapabilityToken({
    subjectPubKey: user1Pub,
    capabilities: ['cap.read', 'cap.write'],
    resourcePrefixes: ['/data'],
    constraints: { expiresAt: Date.now() + 120_000, aud: 'cross-node-b' },
    budgets: { calls: 50 },
  });
  const child = A.issueCapabilityToken({
    parentToken: rootToken,
    parentSigningPrivateKey: user1Priv,
    subjectPubKey: user2Pub,
    capabilities: ['cap.read'],
    constraints: { expiresAt: rootToken.constraints.expiresAt - 1000, aud: 'cross-node-b' },
    budgets: { calls: 10 },
  });
  return { rootToken, child };
}

describe('T-14 PolicyEngine revocation gossip: signature, issuer binding, anti-DoS, persistence', () => {
  it('A-signed revocation revokes cross-node token chain on B; non-issuer forged messages rejected; restart keeps revocation', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-rev-persist-'));
    const aDir = path.join(dir, 'A');
    const bPath = path.join(dir, 'B', 'policy.db');
    fs.mkdirSync(aDir, { recursive: true });
    fs.mkdirSync(path.dirname(bPath), { recursive: true });

    const A = new PolicyEngine({ dbPath: path.join(aDir, 'policy.db'), nodeId: 'nodeA' });
    let B = new PolicyEngine({
      dbPath: bPath,
      nodeId: 'nodeB',
      trustStore: { nodeA: A.publicKeyPem }, // SAS-trusted peer A
    });

    try {
      const { rootToken, child } = issuePair(A);
      const rootFp = capabilityTokenFingerprint(rootToken);
      const verifyOpts = { expectedAud: 'cross-node-b', rootPublicKeys: [A.publicKeyPem], requiredCapabilities: ['cap.read'] };

      // Sanity: B initially verifies cross-node chain issued by A
      expect(B.verifyCapabilityToken(child, verifyOpts).valid).toBe(true);

      // 1. Attacker (node C, trusted peer too) forges record claiming issuerPubKey = A's pubkey signed with C's key
      const C = new PolicyEngine({ nodeId: 'nodeC' });
      cleanups.push(() => C.close());
      B.applyRevocationGossip; // method presence
      const forgedBadSig = signRevocationRecord({
        subjectFingerprint: rootFp,
        issuerPubKey: A.publicKeyPem,
        revokedAtMs: Date.now(),
        originNodeId: 'nodeA',
      }, C.privateKeyPem, C.publicKeyPem);
      // Tamper issuerPubKey after signing -> signature invalid AND recordId mismatch
      const tampered: SignedRevocationRecord = { ...forgedBadSig, issuerPubKey: A.publicKeyPem };
      const r1 = B.applyRevocationGossip([tampered], { senderNodeId: 'nodeC' });
      expect(r1.accepted).toBe(0);
      expect(r1.rejected[0].reason).toBe('invalid_signature');
      expect(B.verifyCapabilityToken(child, verifyOpts).valid).toBe(true);

      // 2. Attacker C (even added to B.trustStore as SAS peer!) signs with C's OWN key but forges originNodeId='nodeA'
      B.trustStore['nodeC'] = C.publicKeyPem;
      const cSignedSpoofOrigin = signRevocationRecord({
        subjectFingerprint: rootFp,
        issuerPubKey: C.publicKeyPem,
        revokedAtMs: Date.now(),
        originNodeId: 'nodeA', // spoofed origin!
      }, C.privateKeyPem, C.publicKeyPem);
      const r2 = B.applyRevocationGossip([cSignedSpoofOrigin], { senderNodeId: 'nodeC' });
      expect(r2.accepted).toBe(0);
      expect(r2.rejected[0].reason).toBe('origin_issuer_pubkey_mismatch');
      expect(B.verifyCapabilityToken(child, verifyOpts).valid).toBe(true);

      // 3. Trusted peer C legitimately signs its own key as issuerPubKey for A's token fingerprint:
      // signature/origin checks pass, yet issuer_pubkey binding prevents revoking A's token!
      const cOwnIssuerRec = signRevocationRecord({
        subjectFingerprint: rootFp,
        issuerPubKey: C.publicKeyPem,
        revokedAtMs: Date.now(),
        originNodeId: 'nodeC',
      }, C.privateKeyPem, C.publicKeyPem);
      const r3 = B.applyRevocationGossip([cOwnIssuerRec], { senderNodeId: 'nodeC' });
      expect(r3.accepted).toBe(1); // stored in gossip log...
      expect(B.verifyCapabilityToken(child, verifyOpts).valid).toBe(true); // ...but cannot revoke A-issued token!

      // 4. Real issuer A signs revocation
      const signedOut = A.revokeAndSignTokenRevocation({ token: rootToken, reason: 'compromised holder' });
      expect(signedOut.broadcastAllowed).toBe(true);
      expect(signedOut.records.length).toBe(1);

      const applied = B.applyRevocationGossip(signedOut.records, { senderNodeId: 'nodeA' });
      expect(applied.accepted).toBe(1);
      expect(applied.rejected).toEqual([]);

      const after = B.verifyCapabilityToken(child, verifyOpts);
      expect(after.valid).toBe(false);
      expect(after.reason).toContain('token_revoked_at_');

      // 5. Idempotency & out-of-order: replay exact records, plus older revokedAtMs signed record
      const replay1 = B.applyRevocationGossip(signedOut.records, { senderNodeId: 'nodeA' });
      expect(replay1.accepted).toBe(0);
      expect(replay1.duplicates).toBe(1);

      const olderRec = signRevocationRecord({
        subjectFingerprint: rootFp,
        issuerPubKey: A.publicKeyPem,
        revokedAtMs: signedOut.records[0].revokedAtMs - 50_000,
        originNodeId: 'nodeA',
      }, A.privateKeyPem, A.publicKeyPem);
      const outOfOrder = B.applyRevocationGossip([olderRec, ...signedOut.records], { senderNodeId: 'nodeA' });
      expect(outOfOrder.duplicates).toBe(1);
      expect(B.verifyCapabilityToken(child, verifyOpts).valid).toBe(false);
      const totalRowsBeforeRestart = B.exportRevocationGossip().length;

      // 6. Close and reopen B DB from disk -> revocation survives restart
      B.close();
      B = new PolicyEngine({
        dbPath: bPath,
        nodeId: 'nodeB',
        trustStore: { nodeA: A.publicKeyPem },
      });
      expect(B.exportRevocationGossip().length).toBe(totalRowsBeforeRestart);
      const afterRestart = B.verifyCapabilityToken(child, verifyOpts);
      expect(afterRestart.valid).toBe(false);
      expect(afterRestart.reason).toContain('token_revoked_at_');
      A.close();
    } finally {
      try { B.close(); } catch { /* ignore */ }
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
