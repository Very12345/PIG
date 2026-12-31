/**
 * W3C Trace Context `traceparent` helpers (pure Web Crypto randomness, zero native/node imports so usable in contract).
 * Format: version(2 hex, !=ff)-traceId(32 hex, non-zero)-parentId/spanId(16 hex, non-zero)-flags(2 hex).
 */
const TRACEPARENT_RE = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;

function randomHex(byteLen: number): string {
  const arr = new Uint8Array(byteLen);
  globalThis.crypto.getRandomValues(arr);
  let out = '';
  for (const b of arr) out += b.toString(16).padStart(2, '0');
  return out;
}

export function parseTraceparent(value: unknown): { version: string; traceId: string; parentId: string; flags: string } | null {
  if (typeof value !== 'string' || !TRACEPARENT_RE.test(value)) return null;
  const parts = value.split('-');
  const [version, traceId, parentId, flags] = parts as [string, string, string, string];
  if (version === 'ff') return null;
  if (/^0+$/.test(traceId) || /^0+$/.test(parentId)) return null;
  return { version, traceId, parentId, flags };
}

export function isValidTraceparent(value: unknown): value is string {
  return parseTraceparent(value) !== null;
}

export function createTraceparent(traceId?: string, flags = '01'): string {
  const tid = traceId && /^[0-9a-f]{32}$/.test(traceId) && !/^0+$/.test(traceId) ? traceId : randomHex(16);
  const fl = /^[0-9a-f]{2}$/.test(flags) ? flags : '01';
  return `00-${tid}-${randomHex(8)}-${fl}`;
}

/** Derive a child span traceparent: keep traceId and flags of valid parent, mint fresh spanId; otherwise fresh root trace. */
export function childTraceparent(parent?: string | null): string {
  const p = parseTraceparent(parent);
  if (!p) return createTraceparent();
  return `${p.version}-${p.traceId}-${randomHex(8)}-${p.flags}`;
}
