import { describe, it, expect } from 'vitest';
import { interpolateString, interpolateInput } from '../packages/workflow-core/src/template.js';
import { cleanForIpc } from '../packages/runtime/src/plugin-sandbox-host.js';

function scopeWith(input: unknown) {
  return { outputs: {} as Record<string, unknown>, input, stepResults: {} as Record<number, unknown> };
}

describe('F-70 Prototype-chain traversal & __proto__ assignment pollution hardening in template and IPC clean', () => {
  it('normal template paths (own props, nested keys, array indices, inline interpolation) keep working unchanged', () => {
    const sc = scopeWith({ name: 'alice', nested: { ok: 1 }, arr: ['x', 'y'] });
    expect(interpolateString('{{input.name}}', sc)).toBe('alice');
    expect(interpolateString('${input.nested.ok}', sc)).toBe(1);
    expect(interpolateString('{{input.arr.1}}', sc)).toBe('y');
    expect(interpolateString('Hello {{input.name}} / {{input.arr.0}}!', sc)).toBe('Hello alice / x!');
  });

  it('walkPath and root lookups never traverse prototype chain (constructor/Function leak blocked, __proto__ blocked, own key preserved as string unresolved)', () => {
    const sc = scopeWith({ name: 'alice' });

    // Exact match previously returned the inherited Object function (and {{input.constructor.constructor}} -> Function constructor!)
    const exactCtor: any = interpolateString('{{input.constructor}}', sc);
    expect(typeof exactCtor).toBe('string');
    expect(exactCtor).toBe('{{input.constructor}}');
    expect(exactCtor).not.toBe(Object);

    // Inline expressions must not leak constructor names, Function source strings or prototype methods
    for (const expr of [
      '{{input.constructor.name}}',
      '{{input.constructor.constructor}}',
      '{{input.__proto__.toString}}',
      '{{__proto__.toString}}',
      '{{constructor.name}}',
      '{{input.prototype}}',
    ]) {
      const out = String(interpolateString('val=' + expr, sc));
      expect(out, expr).toBe('val=');
      expect(out).not.toContain('function');
    }

    // Even an explicit own data key named "constructor"/"prototype" is conservatively refused in template path syntax
    const scOwn = scopeWith(JSON.parse('{"constructor":"own-value","prototype":{"x":1}}'));
    expect(String(interpolateString('v={{input.constructor}}', scOwn))).toBe('v=');
    expect(String(interpolateString('v={{input.prototype.x}}', scOwn))).toBe('v=');
  });

  it('interpolateInput creates own "__proto__" data property via defineProperty without mutating output prototype', () => {
    const input = JSON.parse('{"__proto__":{"polluted":"yes"},"normal":"{{input.name}}","nested":{"__proto__":{"p2":1}}}');
    const out: any = interpolateInput(input, scopeWith({ name: 'bob' }));

    // Critical: prototype must remain Object.prototype (old code via out[k]=... mutated [[Prototype]] to {polluted:'yes'})
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(true);
    expect(out['__proto__']).toEqual({ polluted: 'yes' });
    expect(out.normal).toBe('bob');
    expect(Object.getPrototypeOf(out.nested)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(out.nested, '__proto__')).toBe(true);

    // JSON round-trip keeps "__proto__" key as data and global Object.prototype remains clean
    const roundTrip = JSON.parse(JSON.stringify(out));
    expect(roundTrip['__proto__']).toEqual({ polluted: 'yes' });
    expect(({} as any).polluted).toBeUndefined();
  });

  it('cleanForIpc sanitizes untrusted IPC payloads without __proto__ prototype mutation or prototype key loss', () => {
    const fnRef = () => 'fn';
    const ipcVal: any = JSON.parse('{"__proto__":{"ipcPolluted":true},"safe":42}');
    ipcVal.fnField = fnRef; // functions must be dropped by cleanForIpc as before
    const cleaned: any = cleanForIpc(ipcVal);

    expect(Object.getPrototypeOf(cleaned)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(cleaned, '__proto__')).toBe(true);
    expect(cleaned['__proto__']).toEqual({ ipcPolluted: true });
    expect(cleaned.safe).toBe(42);
    expect(Object.prototype.hasOwnProperty.call(cleaned, 'fnField')).toBe(false);
    expect(JSON.stringify(cleaned)).toContain('__proto__');
    expect(({} as any).ipcPolluted).toBeUndefined();
  });
});
