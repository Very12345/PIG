import { PigException } from '@pig/contract';
import type { RemoteCore } from './remote-core.js';
import { signRequestHeaders } from './node-transport-auth.js';

export type DisplayDocumentRelayAction = 'open' | 'patch' | 'replace' | 'close';

const ACTION_PATHS: Record<DisplayDocumentRelayAction, string> = {
  open: '/v1/display/documents/open',
  patch: '/v1/display/documents/patch',
  replace: '/v1/display/documents/replace',
  close: '/v1/display/documents/close',
};

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.startsWith('127.');
}

export function validateDisplayRelayBaseUrl(rawUrl: string, allowInsecureHttp = false): URL {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'peerBaseUrl must be a non-empty http(s) URL string', { retryable: false });
  }
  let u: URL;
  try { u = new URL(rawUrl.trim()); } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', 'peerBaseUrl must be a valid URL', { retryable: false });
  }
  if (u.username || u.password) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'peerBaseUrl must not embed userinfo credentials', { retryable: false });
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') {
    throw new PigException('PIG_INVALID_ARGUMENT', 'peerBaseUrl protocol must be https: or loopback http: (non-loopback http requires allowInsecureHttp)', { retryable: false });
  }
  if (u.protocol === 'http:' && !isLoopbackHostname(u.hostname) && allowInsecureHttp !== true) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'plaintext http peerBaseUrl on non-loopback host requires explicit allowInsecureHttp=true (body is signed, not encrypted)', { retryable: false });
  }
  return u;
}

export interface DisplayPeerRelayOptions {
  timeoutMs?: number;
  allowInsecureHttp?: boolean;
  fetchFn?: typeof fetch;
}

/**
 * Sign and send one Display document op to a remote Node's existing /v1/display/documents/<action> endpoint.
 * Uses Ed25519 node signature headers over exact serialized body bytes; peer authenticates via Track A trust store.
 * Never returns ok:true on non-2xx (maps remote PIG_CONFLICT etc. back to typed PigException).
 */
export async function relayDisplayDocumentToPeer(
  deps: { remote: RemoteCore; fetchFn?: typeof fetch },
  peerBaseUrl: string,
  action: string,
  body: Record<string, unknown>,
  opts?: DisplayPeerRelayOptions,
): Promise<{ ok: true; action: DisplayDocumentRelayAction; targetOrigin: string; document: Record<string, unknown> | null; result: Record<string, unknown> }> {
  if (typeof action !== 'string' || !(action in ACTION_PATHS)) {
    throw new PigException('PIG_INVALID_ARGUMENT', `Unsupported Display relay action '${String(action)}' (allowed: open, patch, replace, close)`, { retryable: false });
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Display relay body must be an object', { retryable: false });
  }
  const allowInsecure = opts?.allowInsecureHttp === true;
  validateDisplayRelayBaseUrl(peerBaseUrl, allowInsecure);

  const timeoutMs = opts?.timeoutMs !== undefined ? opts.timeoutMs : 15_000;
  if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 120_000) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Display relay timeoutMs must be an integer in 100..120000', { retryable: false });
  }

  const actionKey = action as DisplayDocumentRelayAction;
  const base = peerBaseUrl.trim().replace(/\/+$/, '');
  const target = new URL(`${base}${ACTION_PATHS[actionKey]}`);
  const pathnameForSig = target.pathname.replace(/\/+$/, '') || '/';
  const rawBody = JSON.stringify(body);
  const sigHeaders = signRequestHeaders(deps.remote, pathnameForSig, rawBody, { method: 'POST' });
  const doFetch = opts?.fetchFn ?? deps.fetchFn ?? globalThis.fetch.bind(globalThis);

  let res: Response;
  try {
    res = await doFetch(target.toString(), {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...sigHeaders },
      body: rawBody,
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new PigException('PIG_UPSTREAM_ERROR', `Display peer relay request to ${target.origin} failed: ${String((err as Error)?.message || err).slice(0, 200)}`, {
      retryable: true,
      cause: err,
    });
  }

  const text = await res.text();
  let parsed: Record<string, unknown> = {};
  try { parsed = text.trim() ? (JSON.parse(text) as Record<string, unknown>) : {}; } catch { parsed = {}; }

  if (!res.ok) {
    const errObj = parsed?.error && typeof parsed.error === 'object' ? (parsed.error as Record<string, unknown>) : undefined;
    const remoteCode = typeof errObj?.code === 'string' ? errObj.code : (typeof parsed?.code === 'string' ? parsed.code : undefined);
    const fallbackCode = res.status === 401 ? 'PIG_UNAUTHENTICATED' : res.status === 403 ? 'PIG_FORBIDDEN' : 'PIG_UPSTREAM_ERROR';
    const code = remoteCode && remoteCode.startsWith('PIG_') ? remoteCode : fallbackCode;
    const msg = String(errObj?.message ?? parsed?.message ?? `Display peer relay HTTP ${res.status}`).slice(0, 240);
    throw new PigException(code as any, `Remote Display ${actionKey} failed (HTTP ${res.status}): ${msg}`, {
      retryable: code === 'PIG_UPSTREAM_ERROR',
      details: { httpStatus: res.status, peerOrigin: target.origin, remoteCode },
    });
  }

  const doc = parsed?.document && typeof parsed.document === 'object' ? (parsed.document as Record<string, unknown>) : null;
  return {
    ok: true,
    action: actionKey,
    targetOrigin: target.origin,
    document: doc,
    result: parsed,
  };
}
