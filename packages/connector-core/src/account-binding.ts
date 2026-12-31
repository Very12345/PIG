import { z } from 'zod';
import { PigException } from '@pig/contract';
import type { SqliteDb } from '@pig/storage';

/** Structural interface satisfied by CredentialVault (no package dependency on @pig/vault needed). */
export interface AccountSecretVaultProxy {
  withCredentialProxy<R>(
    credentialRef: string,
    opts: { allowedRefs?: string[]; owner?: string },
    fn: (secret: unknown) => R | Promise<R>,
  ): Promise<R>;
}

const SafeAccountId = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/);
const SafeCredentialRef = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const SafeHost = z.string().regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?))*$/i);

export const AccountBindingSchema = z.object({
  accountId: SafeAccountId,
  connectorId: z.string().regex(/^[A-Za-z0-9_.:-]{1,80}$/),
  accountLabel: z.string().min(1).max(120),
  credentialRef: SafeCredentialRef,
  allowedHosts: z.array(SafeHost).min(1).max(32),
  authHeaderName: z.string().regex(/^[A-Za-z0-9!#$%&'*+.^_`|~-]+$/).default('Authorization'),
  authScheme: z.enum(['bearer', 'raw']).default('bearer'),
  allowLoopbackHttp: z.boolean().default(false),
  secretValueField: z.string().min(1).max(64).optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
}).strict();

export type AccountBinding = z.infer<typeof AccountBindingSchema>;

const SECRET_KEY_NAMES = new Set([
  'password', 'passwd', 'secret', 'token', 'accesstoken', 'access_token', 'refreshtoken', 'refresh_token',
  'apikey', 'api_key', 'cookie', 'authorization', 'privatekey', 'private_key', 'clientsecret', 'client_secret',
]);

function rejectPlaintextSecretKeys(input: Record<string, unknown>): void {
  for (const k of Object.keys(input)) {
    if (SECRET_KEY_NAMES.has(k.toLowerCase())) {
      throw new PigException('PIG_INVALID_ARGUMENT', `AccountBinding metadata must not contain secret field '${k}'; store secret in CredentialVault and pass credentialRef only`, { retryable: false });
    }
  }
}

function normalizeHostInput(host: string): string {
  const h = host.trim().toLowerCase();
  return h;
}

export function isTargetUrlAllowedForBinding(
  binding: AccountBinding,
  targetUrl: string,
): { ok: boolean; reason?: string; host?: string } {
  let u: URL;
  try { u = new URL(String(targetUrl)); } catch { return { ok: false, reason: 'invalid_target_url' }; }
  if (u.username || u.password) return { ok: false, reason: 'embedded_url_credentials_forbidden' };
  const host = u.hostname.toLowerCase();
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
  if (u.protocol !== 'https:') {
    if (!(u.protocol === 'http:' && isLoopback && binding.allowLoopbackHttp)) {
      return { ok: false, reason: 'https_required_for_account_secret' };
    }
  }
  if (!binding.allowedHosts.map((h) => h.toLowerCase()).includes(host)) {
    return { ok: false, reason: 'target_host_not_in_account_allowed_hosts', host };
  }
  return { ok: true, host };
}

export class AccountBindingRegistry {
  private readonly db: SqliteDb;
  private readonly ownsDb: boolean;
  private readonly vault: AccountSecretVaultProxy;

  constructor(opts: { db: SqliteDb; vault: AccountSecretVaultProxy }) {
    if (!opts?.db || !opts?.vault || typeof opts.vault.withCredentialProxy !== 'function') {
      throw new PigException('PIG_INVALID_ARGUMENT', 'AccountBindingRegistry requires SqliteDb and Vault withCredentialProxy', { retryable: false });
    }
    this.db = opts.db;
    this.ownsDb = false;
    this.vault = opts.vault;
    this.db.raw.exec(`
      CREATE TABLE IF NOT EXISTS account_bindings (
        account_id TEXT PRIMARY KEY,
        connector_id TEXT NOT NULL,
        binding_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      )
    `);
  }

  private mapRow(row: { binding_json: string } | undefined): AccountBinding | null {
    if (!row) return null;
    return AccountBindingSchema.parse(JSON.parse(row.binding_json));
  }

  create(input: Record<string, unknown>): AccountBinding {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'AccountBinding input must be an object', { retryable: false });
    }
    rejectPlaintextSecretKeys(input);
    const now = new Date().toISOString();
    const candidate = {
      authHeaderName: 'Authorization',
      authScheme: 'bearer',
      allowLoopbackHttp: false,
      ...input,
      createdAt: now,
      updatedAt: now,
    };
    const parsed = AccountBindingSchema.safeParse(candidate);
    if (!parsed.success) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Invalid AccountBinding metadata: ${parsed.error.issues.map((i) => i.path.join('.')).join(',')}`, { retryable: false });
    }
    const b = parsed.data;
    const normalized: AccountBinding = {
      ...b,
      allowedHosts: [...new Set(b.allowedHosts.map(normalizeHostInput))],
    };
    const existing = this.db.raw.prepare('SELECT account_id FROM account_bindings WHERE account_id = ?').get(normalized.accountId);
    if (existing) {
      throw new PigException('PIG_CONFLICT', `AccountBinding '${normalized.accountId}' already exists`, { retryable: false });
    }
    this.db.raw.prepare(
      'INSERT INTO account_bindings (account_id, connector_id, binding_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?)',
    ).run(normalized.accountId, normalized.connectorId, JSON.stringify(normalized), normalized.createdAt, normalized.updatedAt);
    return normalized;
  }

  get(accountId: string): AccountBinding | null {
    const row = this.db.raw.prepare('SELECT binding_json FROM account_bindings WHERE account_id = ?').get(String(accountId)) as { binding_json: string } | undefined;
    return this.mapRow(row);
  }

  list(filter?: { connectorId?: string }): AccountBinding[] {
    const rows = (filter?.connectorId
      ? this.db.raw.prepare('SELECT binding_json FROM account_bindings WHERE connector_id = ? ORDER BY account_id ASC').all(filter.connectorId)
      : this.db.raw.prepare('SELECT binding_json FROM account_bindings ORDER BY account_id ASC').all()) as Array<{ binding_json: string }>;
    return rows.map((r) => this.mapRow(r)!).filter(Boolean);
  }

  update(accountId: string, patch: Record<string, unknown>): AccountBinding {
    rejectPlaintextSecretKeys(patch);
    const cur = this.get(accountId);
    if (!cur) throw new PigException('PIG_NOT_FOUND', `AccountBinding '${accountId}' not found`, { retryable: false });
    if (patch.accountId !== undefined || patch.credentialRef !== undefined || patch.connectorId !== undefined) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'AccountBinding accountId/credentialRef/connectorId are immutable after creation', { retryable: false });
    }
    const next = AccountBindingSchema.parse({
      ...cur,
      ...patch,
      accountId: cur.accountId,
      credentialRef: cur.credentialRef,
      connectorId: cur.connectorId,
      updatedAt: new Date().toISOString(),
    });
    const out = { ...next, allowedHosts: [...new Set(next.allowedHosts.map(normalizeHostInput))] };
    this.db.raw.prepare('UPDATE account_bindings SET binding_json = ?, updated_at = ? WHERE account_id = ?')
      .run(JSON.stringify(out), out.updatedAt, out.accountId);
    return out;
  }

  delete(accountId: string): boolean {
    const r = this.db.raw.prepare('DELETE FROM account_bindings WHERE account_id = ?').run(String(accountId));
    return Number(r.changes ?? 0) > 0;
  }

  /**
   * Host-side authenticated execution for a bound target URL. Secrets are decrypted ONLY inside Vault's
   * withCredentialProxy AFTER host/scheme/allowlist checks; returned values and errors are redacted by Vault.
   */
  async executeWithAuthForTarget<R>(
    accountId: string,
    targetUrl: string,
    action: (req: { url: string; headers: Record<string, string> }) => Promise<R> | R,
    opts?: { extraHeaders?: Record<string, string> },
  ): Promise<R> {
    const b = this.get(accountId);
    if (!b) throw new PigException('PIG_NOT_FOUND', `AccountBinding '${accountId}' not found`, { retryable: false });
    if (typeof action !== 'function') throw new PigException('PIG_INVALID_ARGUMENT', 'action callback is required', { retryable: false });

    const check = isTargetUrlAllowedForBinding(b, targetUrl);
    if (!check.ok) {
      throw new PigException('PIG_FORBIDDEN', `AccountBinding target URL not permitted for this account (${check.reason})`, {
        retryable: false,
        details: { reason: check.reason, host: check.host },
      });
    }

    const extraHeaders = opts?.extraHeaders ?? {};
    const headersOut: Record<string, string> = {};
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (/^(authorization|cookie|set-cookie|host)$/i.test(k)) {
        throw new PigException('PIG_FORBIDDEN', `extraHeaders cannot override protected header '${k}'`, { retryable: false });
      }
      if (typeof v !== 'string') throw new PigException('PIG_INVALID_ARGUMENT', `extraHeaders value for '${k}' must be a string`, { retryable: false });
      headersOut[k] = v;
    }

    return await this.vault.withCredentialProxy<R>(
      b.credentialRef,
      { allowedRefs: [b.credentialRef] },
      async (secret) => {
        let secretStr: string | undefined;
        if (typeof secret === 'string') secretStr = secret;
        else if (secret && typeof secret === 'object' && b.secretValueField) {
          const v = (secret as Record<string, unknown>)[b.secretValueField];
          if (typeof v === 'string') secretStr = v;
        }
        if (!secretStr) {
          throw new PigException('PIG_PRECONDITION_FAILED', 'Credential payload for AccountBinding is not a non-empty string token', { retryable: false });
        }
        const authValue = b.authScheme === 'bearer' ? `Bearer ${secretStr}` : secretStr;
        const headers = { ...headersOut, [b.authHeaderName]: authValue };
        return await action({ url: targetUrl, headers });
      },
    );
  }
}
