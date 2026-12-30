import crypto from 'node:crypto';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import type { OAuthProviderStorageHooks } from './official-client.js';

/** Minimal structural contract satisfied by PIG CredentialVault (no package dependency cycle). */
export interface OAuthSecretVault {
  putSecret(secret: unknown, opts?: { credentialRef?: string; label?: string }): unknown;
  getSecret<T = unknown>(credentialRef: string): T;
  deleteSecret?(credentialRef: string): boolean;
}

function isPigNotFound(err: unknown): boolean {
  return Boolean(err && typeof err === 'object' && (err as { code?: unknown }).code === 'PIG_NOT_FOUND');
}

/**
 * CredentialVault-backed storage hooks for McpOAuthClientProvider.
 * Tokens, client registrations and PKCE verifiers are stored inside Vault encrypted envelopes
 * (envelope files on disk hold ciphertext only, never plaintext token JSON).
 */
export class VaultOAuthStorage implements OAuthProviderStorageHooks {
  readonly refs: { tokens: string; client: string; verifier: string };
  private readonly vault: OAuthSecretVault;

  constructor(vault: OAuthSecretVault, serverScope: string) {
    if (!vault || typeof vault.putSecret !== 'function' || typeof vault.getSecret !== 'function') {
      throw new Error('VaultOAuthStorage requires a CredentialVault-compatible instance');
    }
    const scopeHash = crypto.createHash('sha256').update(String(serverScope || 'default'), 'utf8').digest('hex').slice(0, 24);
    this.vault = vault;
    this.refs = {
      tokens: `mcpo_${scopeHash}_tok`,
      client: `mcpo_${scopeHash}_cli`,
      verifier: `mcpo_${scopeHash}_ver`,
    };
  }

  private readKind<T>(ref: string, kind: string): T | undefined {
    try {
      const raw = this.vault.getSecret<unknown>(ref);
      if (raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === kind) {
        return (raw as { value?: T }).value;
      }
      return undefined;
    } catch (err) {
      if (isPigNotFound(err)) return undefined;
      throw err; // Never mask envelope corruption or wrong KEK by silently re-authorizing
    }
  }

  async saveClientInformation(info: OAuthClientInformationMixed): Promise<void> {
    this.vault.putSecret({ v: 1, kind: 'client', value: info }, { credentialRef: this.refs.client, label: 'mcp-oauth-client-info' });
  }

  async loadClientInformation(): Promise<OAuthClientInformationMixed | undefined> {
    return this.readKind<OAuthClientInformationMixed>(this.refs.client, 'client');
  }

  async saveTokens(tokens: OAuthTokens): Promise<void> {
    this.vault.putSecret({ v: 1, kind: 'tokens', value: tokens }, { credentialRef: this.refs.tokens, label: 'mcp-oauth-tokens' });
  }

  async loadTokens(): Promise<OAuthTokens | undefined> {
    return this.readKind<OAuthTokens>(this.refs.tokens, 'tokens');
  }

  async saveCodeVerifier(codeVerifier: string): Promise<void> {
    this.vault.putSecret({ v: 1, kind: 'verifier', value: String(codeVerifier) }, { credentialRef: this.refs.verifier, label: 'mcp-oauth-verifier' });
  }

  async loadCodeVerifier(): Promise<string | undefined> {
    return this.readKind<string>(this.refs.verifier, 'verifier');
  }

  clearAll(): void {
    for (const ref of Object.values(this.refs)) {
      this.vault.deleteSecret?.(ref);
    }
  }
}
