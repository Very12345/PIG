import { describe, it, expect } from 'vitest';
import { mergeJson3 } from '../src/json-merge.js';

describe('F-80 mergeJson3 JSON Pointer escaping, __proto__ data keys, numeric-key object kinds and structural conflicts', () => {
  it('preserves keys containing "/" or "~" (no double-escaping of already-escaped pointer segments)', () => {
    const base = JSON.parse('{"a/b": 1, "c~d": "orig", "plain": 1}');
    const ours = JSON.parse('{"a/b": 2, "c~d": "ours", "plain": 1}');
    const theirs = JSON.parse('{"a/b": 1, "c~d": "orig", "plain": 99}');

    const r = mergeJson3(base, ours, theirs);
    expect(r.mergeConflicts).toEqual([]);
    expect(r.value).toEqual({ 'a/b': 2, 'c~d': 'ours', plain: 99 });

    // Nested object with slash/tilde key also keeps its subtree
    const r2 = mergeJson3({ 'x/y': { 'm~n': 1 } }, { 'x/y': { 'm~n': 2 } }, { 'x/y': { 'm~n': 1 } });
    expect(r2.mergeConflicts).toEqual([]);
    expect(r2.value).toEqual({ 'x/y': { 'm~n': 2 } });
  });

  it('keeps "__proto__" as an own data key without mutating object prototype', () => {
    const ours = JSON.parse('{"__proto__": {"injected": 1}, "safe": "ok"}');
    const r = mergeJson3({}, ours, {});
    expect(r.mergeConflicts).toEqual([]);
    expect(Object.getPrototypeOf(r.value)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(r.value as object, '__proto__')).toBe(true);
    expect((r.value as Record<string, unknown>)['__proto__']).toEqual({ injected: 1 });
    expect(({} as any).injected).toBeUndefined();
    // Survives JSON round-trip with exact key set
    expect(JSON.parse(JSON.stringify(r.value))).toEqual(JSON.parse('{"__proto__":{"injected":1},"safe":"ok"}'));
  });

  it('does not turn numeric-key plain objects into arrays or renumber their keys', () => {
    const base = JSON.parse('{"1": "old", "2": "keep"}');
    const ours = JSON.parse('{"1": "changed", "2": "keep"}');
    const theirs = base;
    const r = mergeJson3(base, ours, theirs);
    expect(r.mergeConflicts).toEqual([]);
    expect(Array.isArray(r.value)).toBe(false);
    expect(r.value).toEqual({ '1': 'changed', '2': 'keep' });

    // Object with non-contiguous numeric keys { "0": "a", "2": "b" } must stay object with exact keys
    const r2 = mergeJson3({}, { '0': 'a', '2': 'b' }, {});
    expect(Array.isArray(r2.value)).toBe(false);
    expect(Object.keys(r2.value as object).sort()).toEqual(['0', '2']);

    // Real arrays remain arrays
    const r3 = mergeJson3(['a', 'b'], ['A', 'b'], ['a', 'B']);
    expect(r3.mergeConflicts).toEqual([]);
    expect(Array.isArray(r3.value)).toBe(true);
    expect(r3.value).toEqual(['A', 'B']);
  });

  it('merges non-overlapping edits inside nested plain objects cleanly without dropping subtrees (was returning {} for nested objects)', () => {
    const base = { a: { b: 1, c: 0, d: { e: 'x' } }, top: 't' };
    const ours = { a: { b: 2, c: 0, d: { e: 'x' } }, top: 't' };
    const theirs = { a: { b: 1, c: 3, d: { e: 'y' } }, top: 'T' };
    const r = mergeJson3(base, ours, theirs);
    expect(r.mergeConflicts).toEqual([]);
    expect(r.value).toEqual({ a: { b: 2, c: 3, d: { e: 'y' } }, top: 'T' });
  });

  it('records structural conflict when one side replaces object with scalar while other edits nested key (no silent drop)', () => {
    const base = { x: { a: 1, b: 2 } };
    const ours = { x: 'replaced-by-ours' as unknown };
    const theirs = { x: { a: 10, b: 2 } };

    const r = mergeJson3(base, ours, theirs);
    expect(r.mergeConflicts.length).toBeGreaterThanOrEqual(1);
    // Root summary also present and conflict at /x explicitly represented in value
    const top = r.value as Record<string, unknown>;
    expect(top.__conflict__).toBeTruthy();
    const xVal = top.x as Record<string, unknown>;
    expect(xVal && typeof xVal === 'object' && '__conflict__' in xVal).toBe(true);
    // Structured slot must be JSON-serializable without undefined holes
    expect(() => JSON.stringify(r.value)).not.toThrow();
  });
});
