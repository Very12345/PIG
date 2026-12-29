import { samePublicKey } from '@pig/policy';
import type { CapabilityToken, SignedRevocationRecord } from '@pig/policy';
import { signRequestHeaders } from './node-transport-auth.js';

export const REVOCATION_GOSSIP_PATH = '/v1/policy/revocations/gossip';

export interface RevocationPeerDelivery {
  nodeId: string;
  endpoint: string;
  ok: boolean;
  status?: number;
  peerAccepted?: number;
  error?: string;
}

/** Trusted issuer check for signed revocation records: local policy issuer or SAS-verified peer keys. */
export function isTrustedRevocationIssuer(rt: any, canonicalPub: string): boolean {
  try {
    if (rt.policy?.publicKeyPem && samePublicKey(rt.policy.publicKeyPem, canonicalPub)) return true;
  } catch { /* ignore */ }
  const trustStore = rt.policy?.trustStore as Record<string, string> | undefined;
  if (trustStore) {
    for (const k of Object.values(trustStore)) {
      if (samePublicKey(k, canonicalPub)) return true;
    }
  }
  const peers = (rt.remote?.getPeers?.() ?? []) as Array<{ sasVerified?: boolean; publicKeyPem?: string }>;
  for (const p of peers) {
    if (p?.sasVerified && p.publicKeyPem && samePublicKey(p.publicKeyPem, canonicalPub)) return true;
  }
  return false;
}

/**
 * Push issuer-signed revocation records to SAS-trusted peers over signed HTTP, and merge peer's
 * piggybacked revocation records back locally (bidirectional anti-entropy on each push).
 */
export async function pushRevocationGossipToPeers(
  rt: any,
  records: SignedRevocationRecord[],
  opts?: { targetNodeIds?: string[]; timeoutMs?: number; fetchImpl?: typeof fetch },
): Promise<{ attempted: number; delivered: RevocationPeerDelivery[] }> {
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
  const peers = ((rt.remote?.getPeers?.() ?? []) as Array<{ nodeId: string; sasVerified?: boolean; endpoints?: string[] }>)
    .filter((p) => p && p.sasVerified && (!opts?.targetNodeIds || opts.targetNodeIds.includes(p.nodeId)));

  const bodyStr = JSON.stringify({ records });
  const delivered: RevocationPeerDelivery[] = [];

  for (const p of peers) {
    const resolved = rt.remote.resolveEndpoint?.(p.nodeId);
    const candidates = [resolved, ...(p.endpoints ?? [])]
      .map((x) => String(x || '').replace(/\/+$/, ''))
      .filter((x, idx, arr) => /^https?:\/\//i.test(x) && arr.indexOf(x) === idx);
    if (candidates.length === 0) {
      delivered.push({ nodeId: p.nodeId, endpoint: '', ok: false, error: 'no_http_endpoint' });
      continue;
    }

    let deliveredOk = false;
    let lastOutcome: RevocationPeerDelivery | null = null;
    for (const endpoint of candidates) {
      try {
        const headers = {
          'content-type': 'application/json',
          ...signRequestHeaders(rt.remote, REVOCATION_GOSSIP_PATH, bodyStr, { method: 'POST' }),
        };
        const res = await fetchFn(`${endpoint}${REVOCATION_GOSSIP_PATH}`, {
          method: 'POST',
          headers,
          body: bodyStr,
          signal: AbortSignal.timeout(timeoutMs),
        });
        const json: any = await res.json().catch(() => ({}));
        let peerMergedAccepted = 0;
        if (Array.isArray(json?.records) && json.records.length > 0 && rt.policy?.applyRevocationGossip) {
          const merged = rt.policy.applyRevocationGossip(json.records, {
            senderNodeId: p.nodeId,
            isIssuerTrusted: (pub: string) => isTrustedRevocationIssuer(rt, pub),
          });
          peerMergedAccepted = merged.accepted;
        }
        lastOutcome = {
          nodeId: p.nodeId,
          endpoint,
          ok: res.ok && json?.ok !== false,
          status: res.status,
          peerAccepted: (typeof json?.accepted === 'number' ? json.accepted : 0) + peerMergedAccepted,
          ...(res.ok ? {} : { error: `http_${res.status}` }),
        };
        if (lastOutcome.ok) {
          deliveredOk = true;
          break;
        }
      } catch (err) {
        lastOutcome = { nodeId: p.nodeId, endpoint, ok: false, error: String((err as Error)?.message || err).slice(0, 200) };
      }
    }
    if (lastOutcome) delivered.push({ ...lastOutcome, ok: deliveredOk });
  }

  return { attempted: peers.length, delivered };
}

/** Revoke locally with issuer signature and broadcast to SAS-verified peers (HTTP boundary reuses same logic). */
export async function revokeTokenAndGossipOnRuntime(
  rt: any,
  input: {
    token?: CapabilityToken;
    tokenFingerprint?: string;
    tokenIssuerPubKey?: string;
    subjectFingerprints?: string[];
    reason?: string;
    targetNodeIds?: string[];
    broadcast?: boolean;
  },
): Promise<{
  records: SignedRevocationRecord[];
  broadcastAllowed: boolean;
  reason?: string;
  localRevoke: Record<string, unknown>;
  delivered: RevocationPeerDelivery[];
}> {
  const signed = rt.policy.revokeAndSignTokenRevocation({
    ...(input.token ? { token: input.token } : {}),
    ...(input.tokenFingerprint ? { tokenFingerprint: input.tokenFingerprint } : {}),
    ...(input.tokenIssuerPubKey ? { tokenIssuerPubKey: input.tokenIssuerPubKey } : {}),
    ...(input.subjectFingerprints ? { subjectFingerprints: input.subjectFingerprints } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
  });
  const shouldPush = signed.broadcastAllowed && signed.records.length > 0 && input.broadcast !== false;
  const pushRes = shouldPush
    ? await pushRevocationGossipToPeers(rt, signed.records, { ...(input.targetNodeIds ? { targetNodeIds: input.targetNodeIds } : {}) })
    : { attempted: 0, delivered: [] as RevocationPeerDelivery[] };
  return {
    records: signed.records,
    broadcastAllowed: signed.broadcastAllowed,
    ...(signed.reason ? { reason: signed.reason } : {}),
    localRevoke: signed.localRevoke,
    delivered: pushRes.delivered,
  };
}
