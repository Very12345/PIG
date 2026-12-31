import { afterEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialEnvelopeSchema, CredentialVault, redactSecrets } from '../src/index.js';

const tmpDirs: string[] = [];

function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-test-'));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const SAMPLE_SECRET = {
  apiKey: 'sk-live-SECRET-abcdef1234567890',
  password: 'p@ssw0rd-super-secret-9988',
  token: 'tok-secret-XYZ-776655',
  headers: { Authorization: 'Bearer sk-live-SECRET-abcdef1234567890' },
};

describe('@pig/vault CredentialVault', () => {
  it('file_key mode: roundtrip, envelope schema, no plaintext on disk, listRefs metadata only, rotate & delete', () => {
    const dir = tempDir();
    const vault = new CredentialVault({ dir, protection: 'file_key' });
    const { credentialRef } = vault.putSecret(SAMPLE_SECRET, { label: 'openai-prod' });
    expect(credentialRef).toBeTruthy();

    const got = vault.getSecret<typeof SAMPLE_SECRET>(credentialRef);
    expect(got).toEqual(SAMPLE_SECRET);

    // Envelope file validation & plaintext absence
    const envPath = path.join(dir, 'secrets', `${credentialRef}.json`);
    const rawEnvText = fs.readFileSync(envPath, 'utf8');
    const parsed = CredentialEnvelopeSchema.parse(JSON.parse(rawEnvText));
    expect(parsed.alg).toBe('A256GCM');
    for (const val of Object.values(SAMPLE_SECRET)) {
      if (typeof val === 'string') expect(rawEnvText).not.toContain(val);
    }
    expect(fs.readFileSync(path.join(dir, 'kek.bin'), 'utf8')).not.toContain(SAMPLE_SECRET.apiKey);

    // listRefs never leaks secret material
    const refs = vault.listRefs();
    expect(refs).toHaveLength(1);
    expect(refs[0]).toMatchObject({ credentialRef, label: 'openai-prod' });
    expect(JSON.stringify(refs)).not.toContain(SAMPLE_SECRET.apiKey);
    expect(JSON.stringify(refs)).not.toContain(SAMPLE_SECRET.password);

    // Rotate secret: new value only, keyVersion increases
    vault.rotateSecret(credentialRef, { apiKey: 'sk-rotated-NEW-999' });
    expect(vault.getSecret(credentialRef)).toEqual({ apiKey: 'sk-rotated-NEW-999' });
    const rotatedText = fs.readFileSync(envPath, 'utf8');
    expect(rotatedText).not.toContain(SAMPLE_SECRET.apiKey);
    expect(rotatedText).not.toContain('sk-rotated-NEW-999');
    expect(CredentialEnvelopeSchema.parse(JSON.parse(rotatedText)).keyVersion).toBe(parsed.keyVersion + 1);

    // No leftover temp files
    expect(fs.readdirSync(path.join(dir, 'secrets')).filter((f) => f.endsWith('.tmp'))).toHaveLength(0);

    // deleteSecret
    expect(vault.deleteSecret(credentialRef)).toBe(true);
    expect(vault.deleteSecret(credentialRef)).toBe(false);
    let notFound: unknown;
    try {
      vault.getSecret(credentialRef);
    } catch (e) {
      notFound = e;
    }
    expect((notFound as { code?: string }).code).toBe('PIG_NOT_FOUND');
  });

  it('dpapi mode uses real Windows DPAPI (or degrades gracefully with recorded reason) and roundtrips', () => {
    const dir = tempDir();
    const vault = new CredentialVault({ dir, protection: 'dpapi' });
    expect(['dpapi', 'file_key']).toContain(vault.effectiveProtection);
    if (vault.effectiveProtection === 'dpapi') {
      expect(fs.existsSync(path.join(dir, 'kek.dpapi'))).toBe(true);
      expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(false);
    } else if (vault.effectiveProtection === 'file_key') {
      // Graceful degradation (e.g. headless Windows runner without loaded DPAPI user profile): reason must be recorded.
      expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(true);
      expect(typeof vault.getProtectionMeta().reason).toBe('string');
      expect(String(vault.getProtectionMeta().reason || '').length).toBeGreaterThan(0);
    }
    const res = vault.putSecret({ token: 'dpapi-test-token-12345' });
    expect(res.credentialRef).toBeTruthy();
    expect(res.effectiveProtection).toBe(vault.effectiveProtection);
    expect(vault.getSecret(res.credentialRef)).toEqual({ token: 'dpapi-test-token-12345' });
  });

  it('passphrase mode requires unlock after restart, rejects wrong passphrase and never stores plaintext', () => {
    const dir = tempDir();
    const v1 = new CredentialVault({ dir, protection: 'passphrase', passphrase: 'correct-horse-battery' });
    const { credentialRef } = v1.putSecret({ apiKey: 'pass-encrypted-key-424242' });

    // Restart without passphrase -> locked
    const v2 = new CredentialVault({ dir, protection: 'passphrase' });
    expect(() => v2.getSecret(credentialRef)).toThrowError(expect.objectContaining({ code: 'PIG_UNAUTHENTICATED' }));
    expect(() => v2.unlock('wrong-passphrase')).toThrowError(expect.objectContaining({ code: 'PIG_UNAUTHENTICATED' }));
    expect(() => v2.getSecret(credentialRef)).toThrow();

    v2.unlock('correct-horse-battery');
    expect(v2.getSecret(credentialRef)).toEqual({ apiKey: 'pass-encrypted-key-424242' });

    // lock() re-locks in-memory instance
    v2.lock();
    expect(() => v2.getSecret(credentialRef)).toThrowError(expect.objectContaining({ code: 'PIG_UNAUTHENTICATED' }));

    // No plaintext in any file under vault dir
    for (const file of fs.readdirSync(path.join(dir, 'secrets'))) {
      const content = fs.readFileSync(path.join(dir, 'secrets', file), 'utf8');
      expect(content).not.toContain('pass-encrypted-key-424242');
    }
    const env = CredentialEnvelopeSchema.parse(
      JSON.parse(fs.readFileSync(path.join(dir, 'secrets', `${credentialRef}.json`), 'utf8')),
    );
    expect(env.dekWrap.kdf).toBe('argon2id');
    expect(env.dekWrap.salt).toBeTruthy();
  });

  it('supports arbitrary string secrets, same ref overwrite, and path traversal guard', () => {
    const vault = new CredentialVault({ dir: tempDir(), protection: 'file_key' });
    vault.putSecret('plain-string-secret-value', { credentialRef: 'cred_custom_1' });
    expect(vault.getSecret('cred_custom_1')).toBe('plain-string-secret-value');
    vault.putSecret('second-value', { credentialRef: 'cred_custom_1' });
    expect(vault.getSecret('cred_custom_1')).toBe('second-value');
    expect(() => vault.putSecret('x', { credentialRef: '../evil' })).toThrowError(
      expect.objectContaining({ code: 'PIG_INVALID_ARGUMENT' }),
    );
  });

  it('signWithCredential signs with embedded Ed25519 privateKeyPem without exposing key in listRefs', () => {
    const vault = new CredentialVault({ dir: tempDir(), protection: 'file_key' });
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    const { credentialRef } = vault.putSecret({ privateKeyPem });
    const digestHex = crypto.createHash('sha256').update('hello-pig').digest('hex');
    const sig = vault.signWithCredential(credentialRef, digestHex);
    expect(Buffer.isBuffer(sig)).toBe(true);
    const ok = crypto.verify(null, Buffer.from(digestHex, 'hex'), publicKey, sig);
    expect(ok).toBe(true);
    expect(JSON.stringify(vault.listRefs())).not.toContain('PRIVATE KEY');
  });

  it('redactSecrets replaces known secret strings and handles edge cases', () => {
    const secrets = ['short', 'longer-secret-value-1234567890', ''];
    const text = 'Authorization: Bearer longer-secret-value-1234567890 and short (end)';
    const out = redactSecrets(text, secrets);
    expect(out).not.toContain('short');
    expect(out).not.toContain('longer-secret-value-1234567890');
    expect(out).toContain('[REDACTED]');
    expect(redactSecrets('', ['abc'])).toBe('');
  });
});
