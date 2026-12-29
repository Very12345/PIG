import crypto from 'node:crypto';

/**
 * Cross-node capability token revocation gossip record (T-14).
 *
 * Security model:
 * - Each record is signed (Ed25519, base64) by the token's issuer private key (`issuerPubKey`).
 * - Receivers verify the signature over canonical fields AND that `issuerPubKey` is a trusted issuer
 *   (SAS-trusted peer pubkey / local issuer key). `recordId` is the deterministic SHA-256 of the signed payload.
 * - Revocation state is applied with issuerPubKey binding (revocation_gossip.issuer_pubkey must equal the
 *   token chain node's issuerPubKey), so a compromised/trusted peer cannot revoke another issuer's tokens.
 */

export interface RevocationRecordFields {
  subjectFingerprint: string;
  issuerPubKey: string;
  revokedAtMs: number;
  originNodeId: string;
  reason?: string;
}

export interface SignedRevocationRecord extends RevocationRecordFields {
  recordId: string;
  signature: string;
}

export function canonicalPublicKeyPem(pem: string): string {
  return crypto.createPublicKey(String(pem)).export({ type: 'spki', format: 'pem' }).toString();
}

export function samePublicKey(a: string, b: string): boolean {
  try {
    return canonicalPublicKeyPem(a).trim() === canonicalPublicKeyPem(b).trim();
  } catch {
    return String(a).trim() === String(b).trim();
  }
}

function canonicalRevocationPayloadText(f: RevocationRecordFields): string {
  return JSON.stringify({
    issuerPubKey: f.issuerPubKey,
    originNodeId: f.originNodeId,
    reason: f.reason ?? null,
    revokedAtMs: f.revokedAtMs,
    subjectFingerprint: f.subjectFingerprint,
  });
}

export function computeRevocationRecordId(f: RevocationRecordFields): string {
  return `revrec_${crypto.createHash('sha256').update(canonicalRevocationPayloadText(f), 'utf8').digest('hex')}`;
}

export function signRevocationRecord(
  fields: RevocationRecordFields,
  privateKeyPem: string,
  issuerPubKeyPem?: string,
): SignedRevocationRecord {
  const normalizedPub = canonicalPublicKeyPem(issuerPubKeyPem ?? fields.issuerPubKey);
  const normFields: RevocationRecordFields = {
    subjectFingerprint: String(fields.subjectFingerprint),
    issuerPubKey: normalizedPub,
    revokedAtMs: Math.floor(fields.revokedAtMs),
    originNodeId: String(fields.originNodeId),
    ...(fields.reason !== undefined && fields.reason !== '' ? { reason: String(fields.reason).slice(0, 512) } : {}),
  };
  const payload = Buffer.from(canonicalRevocationPayloadText(normFields), 'utf8');
  const signature = crypto.sign(null, payload, crypto.createPrivateKey(privateKeyPem)).toString('base64');
  return {
    ...normFields,
    recordId: computeRevocationRecordId(normFields),
    signature,
  };
}

export function verifyRevocationRecordSignature(record: SignedRevocationRecord): boolean {
  try {
    if (!record || typeof record.issuerPubKey !== 'string' || typeof record.signature !== 'string') return false;
    const expectedId = computeRevocationRecordId({
      subjectFingerprint: record.subjectFingerprint,
      issuerPubKey: record.issuerPubKey,
      revokedAtMs: record.revokedAtMs,
      originNodeId: record.originNodeId,
      ...(record.reason !== undefined && record.reason !== null ? { reason: record.reason } : {}),
    });
    if (expectedId !== record.recordId) return false;
    const payload = Buffer.from(canonicalRevocationPayloadText({
      subjectFingerprint: record.subjectFingerprint,
      issuerPubKey: record.issuerPubKey,
      revokedAtMs: record.revokedAtMs,
      originNodeId: record.originNodeId,
      ...(record.reason !== undefined && record.reason !== null ? { reason: record.reason } : {}),
    }), 'utf8');
    return crypto.verify(null, payload, crypto.createPublicKey(record.issuerPubKey), Buffer.from(record.signature, 'base64'));
  } catch {
    return false;
  }
}
