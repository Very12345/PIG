import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from '../../../packages/vault/src/vault.js';
import { VaultOAuthStorage } from '../src/oauth-vault-storage.js';
import { McpOAuthClientProvider } from '../src/official-client.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('VaultOAuthStorage with real CredentialVault (encrypted envelopes)', () => {
  it('stores tokens/client/verifier inside Vault ciphertext envelopes, never plaintext on disk, and survives provider restart', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-oauth-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    const vault = new CredentialVault({ dir: path.join(dir, 'vault') });
    const storage = new VaultOAuthStorage(vault, 'https://mcp.example.com/mcp');

    const provider1 = new McpOAuthClientProvider({
      redirectUrl: 'http://127.0.0.1:19876/cb',
      storage,
    });
    const tokenObj = { access_token: 'at_VAULT_ONLY_SECRET_987654321', token_type: 'Bearer', refresh_token: 'rt_REFRESH_SECRET_112233', expires_in: 3600 };
    const clientInfo = { client_id: 'client-abc', redirect_uris: ['http://127.0.0.1:19876/cb'] };

    await provider1.saveTokens(tokenObj as any);
    await provider1.saveClientInformation(clientInfo as any);
    await provider1.saveCodeVerifier('pkce_verifier_SECRET_abcdef0123456789');

    // Envelope files on disk must not contain plaintext tokens or code verifier
    let scannedEnvelopeCount = 0;
    const walk = (d: string) => {
      for (const name of fs.readdirSync(d)) {
        const full = path.join(d, name);
        if (fs.statSync(full).isDirectory()) walk(full);
        else if (full.endsWith('.json')) {
          const content = fs.readFileSync(full, 'utf8');
          expect(content).not.toContain('at_VAULT_ONLY_SECRET_987654321');
          expect(content).not.toContain('rt_REFRESH_SECRET_112233');
          expect(content).not.toContain('pkce_verifier_SECRET_abcdef0123456789');
          scannedEnvelopeCount++;
        }
      }
    };
    walk(dir);
    expect(scannedEnvelopeCount).toBeGreaterThanOrEqual(3);

    // Simulate process restart: fresh Vault instance + fresh provider instance sharing same storage dir & scope
    const vault2 = new CredentialVault({ dir: path.join(dir, 'vault') });
    const storage2 = new VaultOAuthStorage(vault2, 'https://mcp.example.com/mcp');
    const provider2 = new McpOAuthClientProvider({ redirectUrl: 'http://127.0.0.1:19876/cb', storage: storage2 });

    expect(await provider2.tokens()).toMatchObject({ access_token: 'at_VAULT_ONLY_SECRET_987654321', refresh_token: 'rt_REFRESH_SECRET_112233' });
    expect(await provider2.clientInformation()).toMatchObject({ client_id: 'client-abc' });
    expect(await provider2.codeVerifier()).toBe('pkce_verifier_SECRET_abcdef0123456789');

    // Missing entry returns undefined cleanly (not throw), distinct scope isolated
    const storageOther = new VaultOAuthStorage(vault2, 'https://other-server.example.com/mcp');
    expect(await storageOther.loadTokens()).toBeUndefined();

    // clearAll removes persisted entries
    storage2.clearAll();
    expect(await storage2.loadTokens()).toBeUndefined();
    expect(await storage2.loadCodeVerifier()).toBeUndefined();
  });

  it('does not silently swallow envelope decryption/corruption errors (PIG_FORBIDDEN propagates)', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-oauth-err-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));
    const vault = new CredentialVault({ dir: path.join(dir, 'vault') });
    const storage = new VaultOAuthStorage(vault, 'srv-a');
    await storage.saveTokens({ access_token: 'x', token_type: 'Bearer' });

    // Tamper envelope ciphertext on disk -> decrypt fails -> must throw, never treat as missing token
    const findEnvelope = (d: string): string => {
      for (const name of fs.readdirSync(d)) {
        const full = path.join(d, name);
        if (fs.statSync(full).isDirectory()) {
          const hit = (() => { try { return findEnvelope(full); } catch { return ''; } })();
          if (hit) return hit;
        } else if (name === `${storage.refs.tokens}.json`) {
          return full;
        }
      }
      throw new Error('envelope not found');
    };
    const envPath = findEnvelope(dir);
    const tampered = JSON.parse(fs.readFileSync(envPath, 'utf8'));
    tampered.ciphertext = 'AAAA';
    fs.writeFileSync(envPath, JSON.stringify(tampered), 'utf8');

    await expect(storage.loadTokens()).rejects.toThrow();
  });
});
