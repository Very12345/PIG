import { describe, it, expect } from 'vitest';
import { normalizeParams, canonicalParamsHash, buildCedarContext } from '../packages/policy/src/params.js';
import { stripPlaintextSecrets } from '../packages/runtime/src/setup-core.js';
import { redactConfig } from '../packages/runtime/src/core-inspector.js';
import { reviveJsonBuffers } from '../packages/runtime/src/plugin-ecosystem.js';

describe('F-71 Prototype pollution hardening in permit hash normalizer, Cedar context, secret stripper, config redactor and buffer reviver', () => {
  it('Once Permit canonicalParamsHash NEVER collides distinct __proto__ payloads (old code hashed both to {}!) and keeps normal key canonical invariance', () => {
    const p1 = JSON.parse('{"__proto__":{"a":1}}');
    const p2 = JSON.parse('{"__proto__":{"b":2}}');
    const pEmpty = {};

    // Critical ADR-0024 parameter-binding invariant: distinct parameters must never hash identically via __proto__ disappearance
    expect(canonicalParamsHash(p1)).not.toBe(canonicalParamsHash(p2));
    expect(canonicalParamsHash(p1)).not.toBe(canonicalParamsHash(pEmpty));
    expect(canonicalParamsHash(p2)).not.toBe(canonicalParamsHash(pEmpty));

    const n = normalizeParams(p1, { resolvePaths: false }) as Record<string, unknown>;
    expect(Object.getPrototypeOf(n)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(n, '__proto__')).toBe(true);
    expect((n as any)['__proto__']).toEqual({ a: 1 });

    // Normal canonical invariance (key order independence, NFC, path/url normalization) unchanged
    expect(canonicalParamsHash({ b: 2, a: 'x' })).toBe(canonicalParamsHash({ a: 'x', b: 2 }));
  });

  it('buildCedarContext never sets Array prototype from __proto__ array and still rounds numbers / keeps values', () => {
    const ctx = buildCedarContext(JSON.parse('{"__proto__":[1,2],"riskScore":12.7,"ok":"yes"}'));
    expect(Object.getPrototypeOf(ctx)).toBe(Object.prototype);
    expect(Array.isArray(Object.getPrototypeOf(ctx))).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(ctx, '__proto__')).toBe(true);
    expect((ctx as any)['__proto__']).toEqual([1, 2]);
    expect(ctx.riskScore).toBe(13);
    expect(ctx.ok).toBe('yes');
  });

  it('stripPlaintextSecrets keeps Object.prototype prototype, strips real secret keys and preserves __proto__ as clean own data key', () => {
    const input = JSON.parse('{"password":"plaintext-should-drop","token":"drop-me-too","__proto__":{"password":"nested-pass-drop"},"safe":"ok"}');
    const stripped: any = stripPlaintextSecrets(input);

    expect(Object.getPrototypeOf(stripped)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(stripped, 'password')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stripped, 'token')).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(stripped, '__proto__')).toBe(true);
    // Inner secret inside __proto__ value is also stripped recursively, own key kept with clean inner object
    expect(stripped['__proto__']).toEqual({});
    expect(stripped.password).toBeUndefined();
    expect(stripped.safe).toBe('ok');
    expect(({} as any).password).toBeUndefined();
  });

  it('redactConfig (Core Inspector config redactor) never mutates prototype and serialized output leaks zero secret values', () => {
    const input = JSON.parse('{"token":"plain-secret-tok-111","__proto__":{"apiKey":"proto-secret-key-222"},"normal":1}');
    const out: any = redactConfig(input);

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out.token).toBe('[redacted]');
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(out['__proto__']).toEqual({ apiKey: '[redacted]' });
    expect(out.normal).toBe(1);
    const ser = JSON.stringify(out);
    expect(ser).not.toContain('plain-secret-tok-111');
    expect(ser).not.toContain('proto-secret-key-222');
    expect(ser).toContain('__proto__');
  });

  it('reviveJsonBuffers revives Buffer fields while keeping __proto__ as own plain data property without touching prototype', () => {
    const raw = JSON.parse('{"safe":{"type":"Buffer","data":[104,105]},"__proto__":{"note":"parent"}}');
    const out: any = reviveJsonBuffers(raw);
    expect(Buffer.isBuffer(out.safe)).toBe(true);
    expect(out.safe.toString('utf8')).toBe('hi');
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(out['__proto__']).toEqual({ note: 'parent' });
  });
});
