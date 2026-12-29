import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { spawnSync as SpawnSyncFn } from 'node:child_process';

const ssMock = vi.hoisted(() => ({
  store: new Map<string, string>(),
  calls: [] as Array<{ bin: string; args: string[]; input?: string }>,
  available: true,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawnSync: ((bin: string, args: string[], opts: any) => {
      if (String(bin).endsWith('secret-tool')) {
        ssMock.calls.push({ bin: String(bin), args: [...args], input: opts?.input });
        if (!ssMock.available) {
          return { status: 1, signal: null, stdout: '', stderr: 'secret-tool simulated failure', pid: 1, output: [] } as any;
        }
        const key = args.join(' ');
        if (args[0] === 'store') {
          const account = args[args.indexOf('account') + 1];
          const hex = String(opts?.input || '').trim();
          ssMock.store.set(`ai.pig.vault/${account}`, hex);
          return { status: 0, signal: null, stdout: '', stderr: '', pid: 1, output: [] } as any;
        }
        if (args[0] === 'lookup') {
          const account = args[args.indexOf('account') + 1];
          const val = ssMock.store.get(`ai.pig.vault/${account}`);
          return { status: val !== undefined ? 0 : 1, signal: null, stdout: val ?? '', stderr: val !== undefined ? '' : 'not found', pid: 1, output: [] } as any;
        }
        if (args[0] === 'clear') {
          const account = args[args.indexOf('account') + 1];
          ssMock.store.delete(`ai.pig.vault/${account}`);
          return { status: 0, signal: null, stdout: '', stderr: '', pid: 1, output: [] } as any;
        }
      }
      return (actual.spawnSync as SpawnSyncFn)(bin as any, args as any, opts);
    }) as typeof actual.spawnSync,
  };
});

import { CredentialVault } from '../packages/vault/src/vault.js';
import { NodeRuntime } from '../packages/runtime/src/node-runtime.js';
import { concatWavBuffers } from '../packages/runtime/src/tts.js';

function makeWavChunk(labelByte: number, dataLen = 32): Buffer {
  const buf = Buffer.alloc(44 + dataLen);
  buf.write('RIFF', 0);
  buf.writeUInt32LE(36 + dataLen, 4);
  buf.write('WAVE', 8);
  buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(16000, 24);
  buf.writeUInt32LE(32000, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36);
  buf.writeUInt32LE(dataLen, 40);
  buf.fill(labelByte, 44);
  return buf;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch {} }
  ssMock.store.clear();
  ssMock.calls.length = 0;
  ssMock.available = true;
});

describe('T-10 pluggable cross-platform TTS registry without silent truncation', () => {
  it('merges multi-part WAV output for long text (>600 chars) without truncation and supports modelRef shared loaders', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-tts-reg-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });

    const seenTexts: string[] = [];
    rt.registerTtsProvider({
      id: 'mock-tts',
      synthesize: async (text: string) => {
        seenTexts.push(text);
        return { audioBase64: makeWavChunk(seenTexts.length, 40).toString('base64'), format: 'wav' };
      },
    }, { makeDefault: true });

    const longText = '这是一段用于验证语音合成不再静默截断的文本。'.repeat(60); // ~1260 chars
    const res = await rt.synthesizeTtsWav(longText);
    expect(res.ttsUnavailable).toBeFalsy();
    expect(res.engine).toBe('mock-tts');
    expect(seenTexts.length).toBeGreaterThanOrEqual(3);
    expect(seenTexts.join('').length).toBe(longText.replace(/[*#`~>\[\]]/g, '').length);

    // Verify merged WAV header sizes match the concatenated data bytes
    const merged = Buffer.from(res.audioBase64!, 'base64');
    expect(merged.toString('ascii', 0, 4)).toBe('RIFF');
    const dataLen = merged.readUInt32LE(40);
    expect(dataLen).toBe(40 * seenTexts.length);
    expect(merged.readUInt32LE(4)).toBe(36 + dataLen);
    expect(concatWavBuffers([makeWavChunk(1, 10), makeWavChunk(2, 20)]).length).toBe(44 + 30);

    // modelRef binding via shared loader
    let loadCount = 0;
    rt.registerModelTtsProvider({
      modelRef: 'shared-tts-model',
      providerId: 'shared-model-tts',
      makeDefault: true,
      loader: async () => {
        loadCount++;
        return { synthesize: async () => ({ audioBase64: makeWavChunk(7, 16).toString('base64') }) };
      },
    });
    const mr = await rt.synthesizeTtsWav('短句测试');
    expect(mr.audioBase64).toBeTruthy();
    expect(loadCount).toBeGreaterThanOrEqual(1);
    expect(rt.listTtsProviders().length).toBe(2);

    rt.unregisterTtsProvider('mock-tts');
    expect(rt.listTtsProviders().length).toBe(1);

    // Failing provider degrades honestly rather than throwing/crashing
    rt.registerTtsProvider({ id: 'bad', synthesize: async () => { throw new Error('tts boom'); } }, { makeDefault: true });
    const bad = await rt.synthesizeTtsWav('测试');
    expect(bad.ttsUnavailable).toBe(true);
    expect(bad.reason).toContain('tts boom');
  }, 20_000);

  it('built-in Windows SAPI fallback also synthesizes beyond 600 chars via chunking on Windows', async () => {
    if (process.platform !== 'win32') return;
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-sapi-long-'));
    const rt = new NodeRuntime({ dataDir: dir });
    cleanups.push(async () => { await rt.stop(); try { fs.rmSync(dir, { recursive: true, force: true }); } catch {} });
    const text = '今天的天气晴朗适合出门散步和学习冷原子物理。'.repeat(30); // ~690 chars > old 600 limit
    const r = await rt.synthesizeTtsWav(text);
    expect(r.ttsUnavailable).toBeFalsy();
    expect(r.engine).toBe('sapi');
    expect(Buffer.from(r.audioBase64!, 'base64').length).toBeGreaterThan(44);
  }, 60_000);
});

describe('T-11 Linux Secret Service (secret-tool) Vault protection bridge (mocked CLI protocol)', () => {
  it('stores KEK via stdin only (never argv), roundtrips secrets, persists across reopen, and upgrades back to file_key', () => {
    const origDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-ss-'));
    try {
      const vault = new CredentialVault({ dir, protection: 'secret-service' });
      expect(vault.getEffectiveProtection()).toBe('secret-service');
      const put = vault.putSecret({ apiKey: 'linux-keychain-secret-value' }, { credentialRef: 'cred-ss-test' });
      expect(put.effectiveProtection).toBe('secret-service');
      expect(vault.getSecret('cred-ss-test')).toEqual({ apiKey: 'linux-keychain-secret-value' });

      // Disk must not contain raw KEK; locator file + meta only
      expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(false);
      expect(fs.existsSync(path.join(dir, 'kek.secret-service.json'))).toBe(true);
      expect(JSON.parse(fs.readFileSync(path.join(dir, 'vault-protection.json'), 'utf8')).protection).toBe('secret-service');

      // Locate master key hex in mock store and assert it never appeared in argv
      const storedHexValues = [...ssMock.store.values()];
      expect(storedHexValues.length).toBeGreaterThanOrEqual(1);
      for (const call of ssMock.calls) {
        for (const hex of storedHexValues) {
          expect(call.args.join(' ')).not.toContain(hex);
        }
        if (call.args[0] === 'store') {
          expect(String(call.input || '').trim()).toMatch(/^[0-9a-f]{64}$/i);
        }
      }

      // Reopen without explicit protection -> auto-detect persisted secret-service and decrypt
      const vault2 = new CredentialVault({ dir });
      expect(vault2.getEffectiveProtection()).toBe('secret-service');
      expect(vault2.getSecret('cred-ss-test')).toEqual({ apiKey: 'linux-keychain-secret-value' });

      // Upgrade back to file_key cleans secret-service entry
      const up = vault2.upgradeProtection('file_key');
      expect(up.ok).toBe(true);
      expect(up.effectiveProtection).toBe('file_key');
      expect(ssMock.store.size).toBe(0);
      expect(fs.existsSync(path.join(dir, 'kek.bin'))).toBe(true);
      expect(vault2.getSecret('cred-ss-test')).toEqual({ apiKey: 'linux-keychain-secret-value' });
    } finally {
      Object.defineProperty(process, 'platform', origDesc);
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('falls back to file_key with reason on non-Linux platforms or when secret-tool fails before locator exists, and never silently swaps key for protected vault', () => {
    const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-ss-win-'));
    try {
      // Non-linux (win32 host default in test env) -> falls back to file_key honestly
      const v = new CredentialVault({ dir: dir1, protection: 'secret-service' });
      expect(v.getEffectiveProtection()).toBe('file_key');
      expect(v.getProtectionMeta().reason).toContain('non_linux_platform');
    } finally {
      fs.rmSync(dir1, { recursive: true, force: true });
    }

    const origDesc = Object.getOwnPropertyDescriptor(process, 'platform')!;
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-vault-ss-fail-'));
    try {
      // Simulate secret-tool missing/failing on fresh vault -> fallback file_key
      ssMock.available = false;
      const vFail = new CredentialVault({ dir: dir2, protection: 'secret-service' });
      expect(vFail.getEffectiveProtection()).toBe('file_key');
      ssMock.available = true;

      // Now create a secret-service vault and then make secret-tool unavailable on reopen -> must throw PIG_PRECONDITION_FAILED, never re-key
      const dir3 = path.join(dir2, 'protected');
      const vProtected = new CredentialVault({ dir: dir3, protection: 'secret-service' });
      expect(vProtected.getEffectiveProtection()).toBe('secret-service');
      vProtected.putSecret('keep-me-safe', { credentialRef: 'keep' });
      ssMock.available = false;
      expect(() => new CredentialVault({ dir: dir3 })).toThrowError(/Secret Service unavailable/);
    } finally {
      ssMock.available = true;
      Object.defineProperty(process, 'platform', origDesc);
      fs.rmSync(dir2, { recursive: true, force: true });
    }
  });
});
