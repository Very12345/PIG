import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { PigException } from '@pig/contract';
import { McpOAuthClientProvider, type OfficialMcpClient } from './official-client.js';

export interface OAuthLoopbackListenerOptions {
  /** Loopback URL with hostname 127.0.0.1 (port 0 for ephemeral port, default http://127.0.0.1:0/callback). */
  redirectUrl?: string;
  /** Return true ONLY when state matches the current authorization request's state (CSRF protection). */
  validateState?: (state: string | null) => boolean;
  onAuthorizationCode: (code: string, requestUrl: URL) => Promise<void> | void;
  timeoutMs?: number;
}

export interface OAuthLoopbackListenerHandle {
  redirectUrl: string;
  done: Promise<{ ok: boolean; error?: string }>;
  close: () => Promise<void>;
}

/**
 * One-shot OAuth 2.1 loopback redirect listener (RFC 8252 native app loopback redirect).
 * Binds strictly to 127.0.0.1; wrong-state requests return 400 WITHOUT consuming/closing the listener.
 * On valid code, invokes onAuthorizationCode (token exchange), responds 200/500 to browser and closes immediately.
 */
export async function startOAuthLoopbackCallback(opts: OAuthLoopbackListenerOptions): Promise<OAuthLoopbackListenerHandle> {
  const raw = opts.redirectUrl || 'http://127.0.0.1:0/callback';
  const parsed = new URL(raw);
  if (parsed.hostname !== '127.0.0.1') {
    throw new PigException('PIG_FORBIDDEN', 'OAuth loopback listener may only bind to 127.0.0.1', { retryable: false });
  }
  const cbPath = parsed.pathname || '/callback';
  const timeoutMs = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : 120_000;

  let settled = false;
  let server: http.Server | null = null;
  let timer: NodeJS.Timeout | null = null;
  let resolveDone!: (v: { ok: boolean; error?: string }) => void;
  const done = new Promise<{ ok: boolean; error?: string }>((r) => { resolveDone = r; });

  const closeServer = async (): Promise<void> => {
    if (timer) { clearTimeout(timer); timer = null; }
    const srv = server;
    server = null;
    if (srv) {
      await new Promise<void>((resolve) => {
        srv.closeAllConnections?.();
        srv.close(() => resolve());
      });
    }
  };

  const settleOnce = (outcome: { ok: boolean; error?: string }): void => {
    if (settled) return;
    settled = true;
    resolveDone(outcome);
    void closeServer();
  };

  const srv = http.createServer((req, res) => {
    void (async () => {
      try {
        const host = String(req.headers.host || '127.0.0.1');
        const reqUrl = new URL(req.url || '/', `http://${host}`);
        if (req.method !== 'GET' || reqUrl.pathname !== cbPath) {
          res.statusCode = 404;
          res.end('not found');
          return;
        }
        if (opts.validateState && !opts.validateState(reqUrl.searchParams.get('state'))) {
          res.statusCode = 400;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('Invalid or missing OAuth state parameter (possible CSRF attempt). Listener still active.');
          return;
        }
        const oauthError = reqUrl.searchParams.get('error');
        if (oauthError) {
          res.statusCode = 400;
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end('<html><body>Authorization denied or failed. You may close this window.</body></html>');
          settleOnce({ ok: false, error: `oauth_error:${oauthError}` });
          return;
        }
        const code = reqUrl.searchParams.get('code');
        if (!code) {
          res.statusCode = 400;
          res.end('Missing code parameter');
          return;
        }
        try {
          await opts.onAuthorizationCode(code, reqUrl);
          res.statusCode = 200;
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end('<html><body>PIG OAuth 2.1 授权已完成，可安全关闭此窗口。</body></html>');
          settleOnce({ ok: true });
        } catch (err) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/html; charset=utf-8');
          res.end('<html><body>Token exchange failed. Please retry authorization.</body></html>');
          settleOnce({ ok: false, error: String((err as Error)?.message || err).slice(0, 300) });
        }
      } catch (err) {
        if (!res.writableEnded) {
          res.statusCode = 500;
          res.end('internal error');
        }
      }
    })();
  });

  await new Promise<void>((resolve, reject) => {
    const onErr = (e: Error) => reject(e);
    srv.once('error', onErr);
    srv.listen(Number(parsed.port) || 0, '127.0.0.1', () => { srv.off('error', onErr); resolve(); });
  });
  server = srv;
  const port = (srv.address() as AddressInfo).port;
  const actualRedirectUrl = `http://127.0.0.1:${port}${cbPath}`;

  timer = setTimeout(() => {
    settleOnce({ ok: false, error: 'oauth_callback_timeout' });
  }, timeoutMs);
  timer.unref?.();

  return {
    redirectUrl: actualRedirectUrl,
    done,
    close: async () => {
      settleOnce({ ok: false, error: 'closed_before_callback' });
      await closeServer();
    },
  };
}

/**
 * End-to-end non-interactive-except-user-consent OAuth 2.1 flow:
 * binds ephemeral loopback listener -> sets provider.redirect_uri -> triggers client.start() to get auth URL with state+PKCE
 * -> calls openUrl(authUrl) (caller opens system browser or tests simulate browser redirect)
 * -> listener validates state -> client.completeOAuthAuthorization exchanges PKCE code and reconnects with Bearer token.
 */
export async function authorizeMcpClientOAuthViaLoopback(
  client: OfficialMcpClient,
  opts?: { openUrl?: (authUrl: string) => Promise<void> | void; timeoutMs?: number },
): Promise<{ ok: true; alreadyAuthorized: boolean }> {
  if (client.transportConfig.kind !== 'streamable-http') {
    throw new PigException('PIG_PRECONDITION_FAILED', 'authorizeMcpClientOAuthViaLoopback requires streamable-http transport', { retryable: false });
  }
  const provider = client.transportConfig.authProvider;
  if (!(provider instanceof McpOAuthClientProvider)) {
    throw new PigException('PIG_PRECONDITION_FAILED', 'authorizeMcpClientOAuthViaLoopback requires McpOAuthClientProvider authProvider', { retryable: false });
  }
  if (client.isConnected) return { ok: true, alreadyAuthorized: true };

  const handle = await startOAuthLoopbackCallback({
    redirectUrl: 'http://127.0.0.1:0/callback',
    timeoutMs: opts?.timeoutMs ?? 120_000,
    validateState: (state) => {
      const expected = provider.authorizationUrl?.searchParams.get('state') ?? null;
      return Boolean(expected && state && state === expected);
    },
    onAuthorizationCode: async (code) => {
      const res = await client.completeOAuthAuthorization(code);
      if (res !== 'AUTHORIZED') throw new Error(`Unexpected OAuth exchange result: ${res}`);
    },
  });
  provider.setRedirectUrl(handle.redirectUrl);

  try {
    await client.start();
    // Succeeded with existing tokens (e.g. from Vault storage): no browser redirect needed
    await handle.close();
    return { ok: true, alreadyAuthorized: true };
  } catch (startErr) {
    // Expected: redirect needed. Ensure authorizationUrl was produced (otherwise real connect failure).
    if (!provider.authorizationUrl) {
      await handle.close();
      throw new PigException('PIG_UPSTREAM_ERROR', `OAuth loopback flow failed before authorization URL was produced: ${String((startErr as Error)?.message || startErr).slice(0, 300)}`, { retryable: true });
    }
  }

  const authUrl = provider.authorizationUrl.toString();
  if (opts?.openUrl) {
    await opts.openUrl(authUrl);
  }

  const outcome = await handle.done;
  await handle.close();
  if (!outcome.ok) {
    throw new PigException('PIG_PRECONDITION_FAILED', `OAuth 2.1 loopback authorization failed: ${outcome.error || 'unknown'}`, { retryable: false });
  }
  if (!client.isConnected) {
    throw new PigException('PIG_UPSTREAM_ERROR', 'OAuth callback succeeded but MCP client did not reconnect', { retryable: true });
  }
  return { ok: true, alreadyAuthorized: false };
}
