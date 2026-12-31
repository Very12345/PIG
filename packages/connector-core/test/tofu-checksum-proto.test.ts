import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { canonicalJsonStringify, sha256Hex } from '@pig/storage';
import { PackageVerifier, publicKeyFingerprint, checksumsRootHash } from '../src/package-verifier.js';

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) { try { cleanups.pop()!(); } catch { /* ignore */ } }
});

function genKeyPair(): { pubPem: string } {
  const { publicKey } = crypto.generateKeyPairSync('ed25519');
  return { pubPem: publicKey.export({ type: 'spki', format: 'pem' }).toString() };
}

describe('F-84 PackageVerifier TOFU persistence and checksum normalization proto-key safety', () => {
  it('persists and reloads TOFU pin for keyId "__proto__" so a different key cannot bypass TOFU after restart', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-f84-tofu-'));
    const storePath = path.join(dir, 'tofu-keys.json');
    cleanups.push(() => { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } });

    const kA = genKeyPair();
    const kB = genKeyPair();
    const v1 = new PackageVerifier({ tofuStorePath: storePath });
    expect(v1.verifyTofuKey('__proto__', kA.pubPem).ok).toBe(true);

    // Pin must actually exist on disk as an own JSON key
    const onDisk = JSON.parse(fs.readFileSync(storePath, 'utf8'));
    expect(Object.prototype.hasOwnProperty.call(onDisk, '__proto__')).toBe(true);
    expect(onDisk['__proto__']).toBe(publicKeyFingerprint(kA.pubPem));

    // Simulated restart with a fresh instance: changed key under same keyId MUST be rejected
    const v2 = new PackageVerifier({ tofuStorePath: storePath });
    expect(v2.tofuStore.get('__proto__')).toBe(publicKeyFingerprint(kA.pubPem));
    expect(v2.verifyTofuKey('__proto__', kB.pubPem).ok).toBe(false);
    // Same key after restart is accepted
    expect(v2.verifyTofuKey('__proto__', kA.pubPem).ok).toBe(true);

    // Explicit approved rotation persists too
    expect(v2.approveTofuRotation('__proto__', kB.pubPem, { approvedBy: 'admin' }).ok).toBe(true);
    const v3 = new PackageVerifier({ tofuStorePath: storePath });
    expect(v3.verifyTofuKey('__proto__', kB.pubPem).ok).toBe(true);
    expect(v3.verifyTofuKey('__proto__', kA.pubPem).ok).toBe(false);
  });

  it('normalizeChecksums preserves "__proto__" filename entries across object, array and Map inputs without prototype pollution', async () => {
    const mod = await import('../src/package-verifier.js');
    expect(typeof (mod as any).normalizeChecksums).toBe('function');
    const norm = (mod as any).normalizeChecksums as (input: any) => Record<string, string>;

    const expectedJson = '{"__proto__":"abc123","index.mjs":"def456"}';
    const expectedObj = JSON.parse(expectedJson);

    for (const input of [
      { checksums: JSON.parse(expectedJson) },
      { checksums: new Map(Object.entries(expectedObj)) },
      { checksums: [{ path: '__proto__', sha256: 'abc123' }, { path: 'index.mjs', sha256: 'def456' }] },
    ]) {
      const out = norm(input);
      expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
      expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
      expect(out['__proto__']).toBe('abc123');
      expect(Object.keys(out).sort()).toEqual(['__proto__', 'index.mjs']);
      expect(checksumsRootHash(out)).toBe(sha256Hex(canonicalJsonStringify(expectedObj)));
    }
  });
});
