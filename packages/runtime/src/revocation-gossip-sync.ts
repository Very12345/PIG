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
 * Push issuer-signed revocation records to SAS-trusted peers over signed HTTP (or L2 h2:// / h2s:// RPC), and merge peer's
 * piggybacked revocation records back locally (bidirectional anti-entropy on each push).
 */
export async function pushRevocationGossipToPeers(
  rt: any,
  records: SignedRevocationRecord[],
  opts?: { targetNodeIds?: string[]; timeoutMs?: number; fetchImpl?: typeof fetch; fromOutbox?: boolean },
): Promise<{ attempted: number; delivered: RevocationPeerDelivery[] }> {
  const fetchFn = opts?.fetchImpl ?? fetch;
  const timeoutMs = opts?.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 8000;
  const peers = ((rt.remote?.getPeers?.() ?? []) as Array<{ nodeId: string; sasVerified?: boolean; endpoints?: string[] }>)
    .filter((p) => p && p.sasVerified && (!opts?.targetNodeIds || opts.targetNodeIds.includes(p.nodeId)));

  const bodyStr = JSON.stringify({ records, senderNodeId: rt?.nodeId });
  const delivered: RevocationPeerDelivery[] = [];

  for (const p of peers) {
    const resolved = rt.remote.resolveEndpoint?.(p.nodeId);
    const l2Known = rt.peerL2Endpoints?.get?.(p.nodeId)?.endpoint;
    const rawCandidates = [resolved, ...(p.endpoints ?? []), ...(l2Known ? [l2Known] : [])];
    const candidates = rawCandidates
      .map((x) => String(x || '').replace(/\/+$/, ''))
      .filter((x, idx, arr) => (/^https?:\/\//i.test(x) || /^h2s?:\/\//i.test(x)) && arr.indexOf(x) === idx);
    if (candidates.length === 0) {
      delivered.push({ nodeId: p.nodeId, endpoint: '', ok: false, error: 'no_http_endpoint' });
      continue;
    }

    let deliveredOk = false;
    let lastOutcome: RevocationPeerDelivery | null = null;
    for (const endpoint of candidates) {
      // L2 transport (h2:// or h2s://) routed via H2RpcClient with SAS signed headers and TLS pinning for h2s://
      if (/^h2s?:\/\//i.test(endpoint)) {
        try {
          if (typeof rt.pushRevocationGossipOverL2 !== 'function') throw new Error('pushRevocationGossipOverL2 unavailable');
          const l2Res = await rt.pushRevocationGossipOverL2(endpoint, p.nodeId, records);
          lastOutcome = {
            nodeId: p.nodeId,
            endpoint,
            ok: l2Res.ok === true,
            peerAccepted: Number(l2Res.accepted ?? 0),
            ...(l2Res.ok ? {} : { error: 'l2_gossip_not_ok' }),
          };
          if (lastOutcome.ok) {
            deliveredOk = true;
            break;
          }
        } catch (err) {
          lastOutcome = { nodeId: p.nodeId, endpoint, ok: false, error: String((err as Error)?.message || err).slice(0, 200) };
        }
        continue;
      }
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

  // Persist outbox for failed peers / clear acked records (skipped when flush itself drives retry accounting).
  if (!opts?.fromOutbox && rt.policy?.enqueueRevocationOutbox) {
    const recordIds = records.map((r) => r.recordId).filter(Boolean);
    const deliveredMap = new Map(delivered.map((d) => [d.nodeId, d]));
    for (const p of peers) {
      const d = deliveredMap.get(p.nodeId);
      if (d && d.ok) {
        try { rt.policy.ackRevocationOutbox(p.nodeId, recordIds); } catch { /* ignore */ }
      } else {
        try { rt.policy.enqueueRevocationOutbox(p.nodeId, recordIds, Date.now() + 3000); } catch { /* ignore */ }
      }
    }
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

/**
 * Relay newly inserted records (callers pass ONLY records freshly inserted by applyRevocationGossip,
 * so each recordId is relayed at most once per node by construction of PRIMARY KEY idempotency -> loops terminate).
 */
export async function relayNewRevocationRecords(
  rt: any,
  candidateRecords: SignedRevocationRecord[],
  opts?: { excludePeerNodeIds?: string[] },
): Promise<{ forwarded: number; targets: string[] }> {
  if (!Array.isArray(candidateRecords) || candidateRecords.length === 0) return { forwarded: 0, targets: [] };
  const unique = new Map<string, SignedRevocationRecord>();
  for (const r of candidateRecords) {
    if (r?.recordId) unique.set(r.recordId, r);
  }
  const records = [...unique.values()];
  if (records.length === 0) return { forwarded: 0, targets: [] };

  const exclude = new Set<string>([String(rt?.nodeId || ''), ...(opts?.excludePeerNodeIds ?? [])]);
  const allPeerIds = ((rt.remote?.getPeers?.() ?? []) as Array<{ nodeId: string; sasVerified?: boolean }>)
    .filter((p) => p?.sasVerified && !exclude.has(p.nodeId))
    .map((p) => p.nodeId);
  if (allPeerIds.length === 0) return { forwarded: 0, targets: [] };

  await pushRevocationGossipToPeers(rt, records, { targetNodeIds: allPeerIds });
  return { forwarded: records.length, targets: allPeerIds };
}

/** Retry due outbox entries with exponential backoff; ack (delete) only when peer confirms HTTP ok. */
export async function flushRevocationOutbox(
  rt: any,
  opts?: { timeoutMs?: number; fetchImpl?: typeof fetch; force?: boolean },
): Promise<{ duePeers: number; deliveredPeers: number; remaining: number }> {
  if (!rt.policy?.listDueRevocationOutbox) return { duePeers: 0, deliveredPeers: 0, remaining: 0 };
  const due: Array<{ peerNodeId: string; recordIds: string[] }> = rt.policy.listDueRevocationOutbox(opts?.force === true ? Date.now() + 24 * 3600_000 : Date.now());
  let deliveredPeers = 0;

  // Map recordIds -> full signed records from local revocation_gossip store
  const allLocal = new Map<string, SignedRevocationRecord>();
  try {
    for (const r of rt.policy.exportRevocationGossip() as SignedRevocationRecord[]) allLocal.set(r.recordId, r);
  } catch { /* ignore */ }

  for (const group of due) {
    const recs = group.recordIds.map((id: string) => allLocal.get(id)).filter((x: SignedRevocationRecord | undefined): x is SignedRevocationRecord => Boolean(x));
    if (recs.length === 0) {
      try { rt.policy.ackRevocationOutbox(group.peerNodeId, group.recordIds); } catch { /* ignore */ }
      continue;
    }
    const res = await pushRevocationGossipToPeers(rt, recs, {
      targetNodeIds: [group.peerNodeId],
      ...(opts?.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
      ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
      fromOutbox: true,
    });
    const d = res.delivered.find((x) => x.nodeId === group.peerNodeId);
    if (d && d.ok) {
      try { rt.policy.ackRevocationOutbox(group.peerNodeId, recs.map((r) => r.recordId)); } catch { /* ignore */ }
      deliveredPeers++;
    } else {
      try { rt.policy.markRevocationOutboxRetry(group.peerNodeId, d?.error || 'delivery_failed', 2000); } catch { /* ignore */ }
    }
  }

  return { duePeers: due.length, deliveredPeers, remaining: Number(rt.policy.countRevocationOutbox?.() ?? 0) };
}
