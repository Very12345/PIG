import { PigException } from '@pig/contract';

const PACKAGE_REGEX = /^[a-zA-Z][a-zA-Z0-9_]*(\.[a-zA-Z0-9_]+)+$/;

export interface AndroidNotificationBridgePullOptions {
  /** Strict loopback URL only: http://127.0.0.1:<port> (never https, localhost, 0.0.0.0 or LAN addresses). */
  bridgeUrl: string;
  /** Bearer token shared with Android NotificationBridgeService pig_shell notif_bridge_token. Never echoed in results/errors. */
  bearerToken: string;
  /** Optional client-side package allowlist filter (when provided must be non-empty and contain no wildcard). */
  packageNames?: string[];
  /** Single package query parameter passed to bridge `package=` (must also be in packageNames when both given). */
  packageFilter?: string;
  limit?: number;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export interface S09BridgeNotification {
  key: string;
  app: string;
  conversationId: string;
  sender: string;
  text: string;
  timestamp: number;
}

export interface AndroidNotificationBridgePullResult {
  notifications: S09BridgeNotification[];
  stats: {
    rawItems: number;
    mappedCount: number;
    filteredOutApps: number;
    skippedMalformed: number;
    dedupedCount: number;
  };
  bridgeBaseUrl: string;
  fetchedAtMs: number;
  sourceMode: 'android_bridge_loopback_pull';
  /** HTTP loopback roundtrip and schema validation succeeded. */
  transportVerified: boolean;
  /** Loopback HTTP alone cannot prove physical phone WeChat origin; always false here. */
  physicalDeviceSourceVerified: boolean;
}

function assertLoopbackBridgeUrl(raw: string): { origin: string; baseUrl: string } {
  let u: URL;
  try { u = new URL(String(raw || '').trim()); } catch {
    throw new PigException('PIG_INVALID_ARGUMENT', 'bridgeUrl must be a valid http://127.0.0.1:<port> URL', { retryable: false });
  }
  if (u.protocol !== 'http:' || u.hostname !== '127.0.0.1' || !u.port || u.username || u.password) {
    throw new PigException('PIG_FORBIDDEN', 'Loopback bridge URL must be plain http://127.0.0.1:<port> (no embedded credentials, localhost or non-loopback hosts)', {
      retryable: false,
    });
  }
  const baseUrl = `${u.protocol}//${u.hostname}:${u.port}`;
  return { origin: baseUrl, baseUrl };
}

export async function fetchAndroidBridgeNotifications(opts: AndroidNotificationBridgePullOptions): Promise<AndroidNotificationBridgePullResult> {
  const { origin, baseUrl } = assertLoopbackBridgeUrl(opts?.bridgeUrl || '');
  const token = typeof opts?.bearerToken === 'string' ? opts.bearerToken.trim() : '';
  if (token.length < 16) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'bearerToken must be a non-empty secret of at least 16 characters', { retryable: false });
  }

  let packageNames: string[] | undefined;
  if (opts.packageNames !== undefined) {
    if (!Array.isArray(opts.packageNames) || opts.packageNames.length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'packageNames, when provided, must be a non-empty array (never empty-to-mean-all)', { retryable: false });
    }
    for (const p of opts.packageNames) {
      if (typeof p !== 'string' || !PACKAGE_REGEX.test(p)) {
        throw new PigException('PIG_INVALID_ARGUMENT', `Invalid package name in packageNames: ${String(p).slice(0, 40)}`, { retryable: false });
      }
    }
    packageNames = [...new Set(opts.packageNames)];
  }

  let packageFilter: string | undefined;
  if (opts.packageFilter !== undefined) {
    const pf = String(opts.packageFilter);
    if (!PACKAGE_REGEX.test(pf) || (packageNames && !packageNames.includes(pf))) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'packageFilter must be a valid package name inside packageNames when both provided', { retryable: false });
    }
    packageFilter = pf;
  }

  const limit = Math.min(200, Math.max(1, Math.floor(opts.limit ?? 50)));
  const timeoutMs = Math.min(60_000, Math.max(200, Math.floor(opts.timeoutMs ?? 5_000)));
  const url = new URL(`${baseUrl}/v1/notifications`);
  url.searchParams.set('limit', String(limit));
  if (packageFilter) url.searchParams.set('package', packageFilter);

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  timer.unref?.();
  const fetchFn = opts.fetchImpl ?? globalThis.fetch;
  let res: Response;
  try {
    res = await fetchFn(url.toString(), {
      method: 'GET',
      headers: { authorization: `Bearer ${token}`, accept: 'application/json' },
      signal: ac.signal,
    });
  } catch (err: unknown) {
    if (ac.signal.aborted) {
      throw new PigException('PIG_TIMEOUT', `Loopback bridge loopback pull timed out after ${timeoutMs}ms`, { retryable: true });
    }
    throw new PigException('PIG_UPSTREAM_ERROR', `Loopback bridge loopback unreachable: ${String((err as Error)?.message || 'network_error').slice(0, 120)}`, { retryable: true });
  } finally {
    clearTimeout(timer);
  }

  if (res.status === 401) {
    throw new PigException('PIG_UNAUTHENTICATED', 'Loopback bridge rejected bearer token (HTTP 401)', { retryable: false });
  }
  if (res.status === 403) {
    throw new PigException('PIG_FORBIDDEN', 'Loopback bridge rejected package filter or policy (HTTP 403)', { retryable: false });
  }
  if (!res.ok) {
    throw new PigException('PIG_UPSTREAM_ERROR', `Loopback bridge returned HTTP ${res.status}`, { retryable: true });
  }

  let body: unknown;
  try { body = await res.json(); } catch {
    throw new PigException('PIG_UPSTREAM_ERROR', 'Loopback bridge returned non-JSON response', { retryable: true });
  }
  if (!body || typeof body !== 'object' || (body as Record<string, unknown>).ok !== true || !Array.isArray((body as Record<string, unknown>).items)) {
    throw new PigException('PIG_UPSTREAM_ERROR', 'Loopback bridge JSON shape invalid (expected { ok: true, items: [...] })', { retryable: true });
  }

  const rawItems = ((body as Record<string, unknown>).items as unknown[]) || [];
  const byKey = new Map<string, S09BridgeNotification>();
  let filteredOutApps = 0;
  let skippedMalformed = 0;

  for (const raw of rawItems) {
    if (!raw || typeof raw !== 'object') { skippedMalformed++; continue; }
    const r = raw as Record<string, unknown>;
    const pkg = typeof r.package === 'string' ? r.package.trim() : '';
    if (!PACKAGE_REGEX.test(pkg)) { skippedMalformed++; continue; }
    if (packageNames && !packageNames.includes(pkg)) { filteredOutApps++; continue; }
    const title = typeof r.title === 'string' ? r.title.slice(0, 200) : '';
    const text = typeof r.text === 'string' ? r.text.slice(0, 1000) : '';
    if (!title && !text) { skippedMalformed++; continue; }
    const postTime = typeof r.postTimeMs === 'number' && Number.isFinite(r.postTimeMs) ? r.postTimeMs : 0;
    const key = typeof r.keyHash === 'string' && r.keyHash ? r.keyHash : `${pkg}:${postTime}:${title}`;
    byKey.set(key, {
      key,
      app: pkg,
      conversationId: title || pkg,
      sender: title || pkg,
      text: text || title,
      timestamp: postTime,
    });
  }

  const notifications = [...byKey.values()].sort((a, b) => (a.timestamp - b.timestamp) || a.key.localeCompare(b.key));
  return {
    notifications,
    stats: {
      rawItems: rawItems.length,
      mappedCount: notifications.length,
      filteredOutApps,
      skippedMalformed,
      dedupedCount: rawItems.length - filteredOutApps - skippedMalformed - notifications.length,
    },
    bridgeBaseUrl: origin,
    fetchedAtMs: Date.now(),
    sourceMode: 'android_bridge_loopback_pull',
    transportVerified: true,
    physicalDeviceSourceVerified: false,
  };
}
