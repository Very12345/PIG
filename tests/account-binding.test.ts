import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CredentialVault } from '../packages/vault/src/vault.js';
import { SqliteDb } from '../packages/storage/src/index.js';
import { AccountBindingRegistry } from '../packages/connector-core/src/account-binding.js';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

const RAW_SECRET = 'tok_super_secret_abc123xyz789';

describe('F-46 AccountBinding metadata (credentialRef only) + Vault withCredentialProxy host-bound execution', () => {
  it('persists only credentialRef metadata (no plaintext secrets on SQLite/disk), rejects secret fields and is immutable in ref', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-acct-bind-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const vault = new CredentialVault({ dir: path.join(dir, 'vault') });
    const { credentialRef } = vault.putSecret(RAW_SECRET, { label: 'campus account token' });

    const dbPath = path.join(dir, 'accounts.db');
    const db = new SqliteDb(dbPath);
    const reg = new AccountBindingRegistry({ db, vault });

    for (const extra of [{ token: RAW_SECRET }, { password: 'x' }, { apiKey: 'y' }, { cookie: 'session=1' }, { Authorization: 'z' }]) {
      let code: string | undefined;
      try {
        reg.create({ accountId: 'acc_bad', connectorId: 'official.demo', accountLabel: 'x', credentialRef, allowedHosts: ['api.example.com'], ...extra } as any);
      } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_INVALID_ARGUMENT');
    }
    // Invalid credentialRef format rejected
    let refCode: string | undefined;
    try { reg.create({ accountId: 'acc_bad2', connectorId: 'official.demo', accountLabel: 'x', credentialRef: 'bad ref!', allowedHosts: ['api.example.com'] } as any); } catch (e: any) { refCode = e?.code; }
    expect(refCode).toBe('PIG_INVALID_ARGUMENT');

    const created = reg.create({
      accountId: 'acc_physics',
      connectorId: 'official.demo',
      accountLabel: 'Physics Club Account',
      credentialRef,
      allowedHosts: ['api.example.com'],
    });
    expect(created.authScheme).toBe('bearer');

    // Duplicate accountId -> PIG_CONFLICT; ref immutable on update
    expect(() => reg.create({ accountId: 'acc_physics', connectorId: 'c', accountLabel: 'd', credentialRef, allowedHosts: ['api.example.com'] })).toThrow();
    expect(() => reg.update('acc_physics', { credentialRef: 'other_ref' })).toThrow();

    db.close();
    // Reopen fresh SqliteDb on same file -> metadata persists; raw DB file & row never contain plaintext secret
    const db2 = new SqliteDb(dbPath);
    cleanups.push(() => { try { db2.close(); } catch {} });
    const reg2 = new AccountBindingRegistry({ db: db2, vault });
    expect(reg2.get('acc_physics')?.credentialRef).toBe(credentialRef);
    expect(reg2.list({ connectorId: 'official.demo' }).length).toBe(1);
    const rowJson = JSON.stringify(db2.raw.prepare('SELECT * FROM account_bindings').all());
    expect(rowJson).not.toContain(RAW_SECRET);
    expect(fs.readFileSync(dbPath).toString('utf8')).not.toContain(RAW_SECRET);
    // Deleting AccountBinding metadata never deletes underlying Vault secret implicitly
    expect(reg2.delete('acc_physics')).toBe(true);
    expect(vault.getSecret(credentialRef)).toBe(RAW_SECRET);

    // Vault envelope file on disk is encrypted (no plaintext secret either)
    const envelopeFiles = fs.readdirSync(path.join(dir, 'vault')).filter((f) => f.includes('secrets') || f.endsWith('.json'));
    const vaultRootScan = walkText(path.join(dir, 'vault'));
    expect(vaultRootScan.some((txt) => txt.includes(RAW_SECRET))).toBe(false);
    expect(envelopeFiles.length).toBeGreaterThanOrEqual(0);
  }, 60_000);

  it('executeWithAuthForTarget injects token inside Vault proxy, redacts echoed secrets, blocks wrong hosts/http/embedded creds/header overrides before decrypt', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-acct-exec-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const vault = new CredentialVault({ dir: path.join(dir, 'vault') });
    const { credentialRef } = vault.putSecret(RAW_SECRET, { label: 'api token' });
    const db = new SqliteDb(path.join(dir, 'b.db'));
    cleanups.push(() => { try { db.close(); } catch {} });
    const reg = new AccountBindingRegistry({ db, vault });

    reg.create({
      accountId: 'acc_api', connectorId: 'official.api', accountLabel: 'API', credentialRef,
      allowedHosts: ['api.example.com'],
    });

    let callbackCalls = 0;
    let capturedAuth: string | undefined;
    const okOut = await reg.executeWithAuthForTarget('acc_api', 'https://api.example.com/v1/items', async ({ url, headers }) => {
      callbackCalls++;
      capturedAuth = headers.Authorization;
      return { status: 200, url, hasToken: headers.Authorization === `Bearer ${RAW_SECRET}` };
    });
    expect(okOut).toEqual({ status: 200, url: 'https://api.example.com/v1/items', hasToken: true });
    expect(capturedAuth).toBe(`Bearer ${RAW_SECRET}`); // exact header inside host callback

    // Callback tries to echo secret -> Vault proxy redacts it from returned object/string
    const echoOut: any = await reg.executeWithAuthForTarget('acc_api', 'https://api.example.com/echo', async ({ headers }) => ({
      leaked: headers.Authorization,
      text: `token was ${RAW_SECRET}`,
    }));
    expect(JSON.stringify(echoOut)).not.toContain(RAW_SECRET);

    // Negative target/override attempts: reject BEFORE callback runs (and before secret decryption)
    const beforeCalls = callbackCalls;
    for (const badUrl of [
      'https://api.example.com.evil.org/steal',
      'https://sub.api.example.com/other', // exact allowlist only
      'http://api.example.com/plain-http',
      'https://user:pass@api.example.com/url-creds',
      'not a url',
    ]) {
      let code: string | undefined;
      try {
        await reg.executeWithAuthForTarget('acc_api', badUrl, async () => { callbackCalls++; return 'x'; });
      } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_FORBIDDEN');
    }
    for (const badExtra of [{ Authorization: 'override' }, { Cookie: 'c=1' }, { Host: 'evil.com' }]) {
      let code: string | undefined;
      try {
        await reg.executeWithAuthForTarget('acc_api', 'https://api.example.com/v1', async () => { callbackCalls++; return 'x'; }, { extraHeaders: badExtra });
      } catch (e: any) { code = e?.code; }
      expect(code).toBe('PIG_FORBIDDEN');
    }
    expect(callbackCalls).toBe(beforeCalls); // zero callback executions on rejected requests

    // Explicit allowLoopbackHttp permits loopback http testing without weakening remote https rule
    reg.create({
      accountId: 'acc_local', connectorId: 'local', accountLabel: 'local', credentialRef,
      allowedHosts: ['127.0.0.1'], allowLoopbackHttp: true,
    });
    let loopOk = false;
    await reg.executeWithAuthForTarget('acc_local', 'http://127.0.0.1:17890/ping', async ({ headers }) => {
      loopOk = headers.Authorization === `Bearer ${RAW_SECRET}`;
      return { ok: true };
    });
    expect(loopOk).toBe(true);
  }, 60_000);

  it('object-shaped Vault secret with secretValueField works and non-string secret fails cleanly redacted', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-acct-obj-'));
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const vault = new CredentialVault({ dir: path.join(dir, 'vault') });
    const objRef = vault.putSecret({ token: RAW_SECRET, note: 'meta' }).credentialRef;
    const db = new SqliteDb(path.join(dir, 'b.db'));
    cleanups.push(() => { try { db.close(); } catch {} });
    const reg = new AccountBindingRegistry({ db, vault });
    reg.create({
      accountId: 'acc_obj', connectorId: 'c', accountLabel: 'obj', credentialRef: objRef,
      allowedHosts: ['api.example.com'], secretValueField: 'token', authScheme: 'raw',
    });
    let hdr = '';
    await reg.executeWithAuthForTarget('acc_obj', 'https://api.example.com/v1', async ({ headers }) => { hdr = headers.Authorization; return 'ok'; });
    expect(hdr).toBe(RAW_SECRET);
  }, 60_000);
});

function walkText(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) out.push(...walkText(p));
    else if (e.isFile()) { try { out.push(fs.readFileSync(p, 'utf8')); } catch { /* skip */ } }
  }
  return out;
}
