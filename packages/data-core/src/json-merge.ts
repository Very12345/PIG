import { canonicalJsonStringify } from '@pig/storage';
import type { MergeConflict } from './types.js';

function escapeSeg(seg: string): string {
  return seg.replace(/~/g, '~0').replace(/\//g, '~1');
}
function unescapeSeg(seg: string): string {
  return seg.replace(/~1/g, '/').replace(/~0/g, '~');
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isConflictSlot(v: unknown): boolean {
  return isPlainObject(v) && Object.prototype.hasOwnProperty.call(v, '__conflict__');
}

function deepEq(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  try {
    return canonicalJsonStringify(a) === canonicalJsonStringify(b);
  } catch {
    return false;
  }
}

function flatten(value: unknown, ptr: string, out: Map<string, unknown>, kinds: Map<string, 'object' | 'array'>): void {
  if (isPlainObject(value)) {
    kinds.set(ptr, 'object');
    const keys = Object.keys(value);
    if (keys.length === 0) out.set(ptr, {});
    for (const k of keys) flatten(value[k], `${ptr}/${escapeSeg(k)}`, out, kinds);
    return;
  }
  if (Array.isArray(value)) {
    kinds.set(ptr, 'array');
    if (value.length === 0) out.set(ptr, []);
    for (let i = 0; i < value.length; i++) flatten(value[i], `${ptr}/${i}`, out, kinds);
    return;
  }
  out.set(ptr, value === undefined ? null : value);
}

function readAtPtr(root: unknown, ptr: string): unknown {
  if (ptr === '') return root === undefined ? null : root;
  let cur: unknown = root;
  for (const rawSeg of ptr.slice(1).split('/')) {
    if (cur === null || typeof cur !== 'object') return null;
    const seg = unescapeSeg(rawSeg);
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return null;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur === undefined ? null : cur;
}

export interface JsonMergeResult {
  value: unknown;
  mergeConflicts: MergeConflict[];
}

export function mergeJson3(base: unknown, ours: unknown, theirs: unknown): JsonMergeResult {
  const bm = new Map<string, unknown>();
  const om = new Map<string, unknown>();
  const tm = new Map<string, unknown>();
  const bmKind = new Map<string, 'object' | 'array'>();
  const omKind = new Map<string, 'object' | 'array'>();
  const tmKind = new Map<string, 'object' | 'array'>();
  flatten(base, '', bm, bmKind);
  flatten(ours, '', om, omKind);
  flatten(theirs, '', tm, tmKind);

  const allPaths = new Set<string>([...bm.keys(), ...om.keys(), ...tm.keys()]);
  const merged = new Map<string, unknown>();
  const mergedKind = new Map<string, 'object' | 'array'>();
  const conflicts: MergeConflict[] = [];

  for (const p of allPaths) {
    mergedKind.set(p, omKind.get(p) ?? tmKind.get(p) ?? bmKind.get(p)!);

    const hasB = bm.has(p);
    const hasO = om.has(p);
    const hasT = tm.has(p);
    const b = bm.get(p);
    const o = om.get(p);
    const t = tm.get(p);
    const sameOT = hasO === hasT && (!hasO || deepEq(o, t));
    const sameOB = hasO === hasB && (!hasO || deepEq(o, b));
    const sameTB = hasT === hasB && (!hasT || deepEq(t, b));

    if (sameOT) {
      if (hasO) merged.set(p, o);
    } else if (sameOB) {
      if (hasT) merged.set(p, t);
    } else if (sameTB) {
      if (hasO) merged.set(p, o);
    } else {
      conflicts.push({
        path: p || '/',
        base: hasB ? b : null,
        ours: hasO ? o : null,
        theirs: hasT ? t : null,
      });
      const slot = hasO ? o : hasT ? t : b;
      merged.set(p, isPlainObject(slot) || Array.isArray(slot) ? slot : { __conflict__: { base: hasB ? b : null, ours: hasO ? o : null, theirs: hasT ? t : null } });
    }
  }

  // Structural collision resolution: a primitive leaf at path p cannot coexist with child entries under p
  // (e.g. ours replaced an object with a string while theirs edited a nested key). Emit one explicit structural
  // conflict slot at p and prune colliding descendants instead of silently dropping the leaf value in build().
  const leafCandidates = [...merged.keys()]
    .filter((p) => {
      const v = merged.get(p);
      return !isPlainObject(v) && !Array.isArray(v);
    })
    .sort((a, b) => a.length - b.length);
  const chosenCollisions: string[] = [];
  for (const p of leafCandidates) {
    const prefix = p === '' ? '/' : `${p}/`;
    const hasDescendant = [...merged.keys()].some((k) => k.startsWith(prefix));
    if (!hasDescendant) continue;
    if (chosenCollisions.some((r) => (r === '' ? p.startsWith('/') && p !== '' : p.startsWith(`${r}/`)))) continue;
    chosenCollisions.push(p);
  }
  for (const p of chosenCollisions) {
    const prefix = p === '' ? '/' : `${p}/`;
    for (const k of [...merged.keys()]) {
      if (k.startsWith(prefix)) merged.delete(k);
    }
    for (let i = conflicts.length - 1; i >= 0; i--) {
      const cp = conflicts[i]!.path;
      if (p === '' ? cp.startsWith('/') && cp !== '/' : cp === p || cp.startsWith(prefix)) {
        conflicts.splice(i, 1);
      }
    }
    const rec: MergeConflict = {
      path: p || '/',
      base: readAtPtr(base, p),
      ours: readAtPtr(ours, p),
      theirs: readAtPtr(theirs, p),
    };
    conflicts.push(rec);
    merged.set(p, { __conflict__: { base: rec.base, ours: rec.ours, theirs: rec.theirs } });
  }

  // Build child pointer index for ALL ancestor levels (intermediate non-empty object containers are not leaf keys in
  // `merged`, but must be linked into the tree so nested objects are not dropped). Child segments are already escaped.
  const childrenMap = new Map<string, Set<string>>();
  for (const p of merged.keys()) {
    let cur = p;
    while (cur !== '') {
      const lastSlash = cur.lastIndexOf('/');
      const parent = lastSlash <= 0 ? '' : cur.slice(0, lastSlash);
      const seg = lastSlash <= 0 ? cur.slice(1) : cur.slice(lastSlash + 1);
      if (!childrenMap.has(parent)) childrenMap.set(parent, new Set());
      childrenMap.get(parent)!.add(seg);
      cur = parent;
    }
  }

  function build(ptr: string): unknown {
    if (merged.has(ptr)) {
      const v = merged.get(ptr)!;
      if (isConflictSlot(v)) return v;
      if (!childrenMap.has(ptr)) return v;
    }
    const kids = childrenMap.get(ptr);
    if (!kids || kids.size === 0) return merged.has(ptr) ? merged.get(ptr) : {};
    const segs = [...kids];
    const kind = omKind.get(ptr) ?? tmKind.get(ptr) ?? bmKind.get(ptr);
    const isArr = kind !== undefined ? kind === 'array' : segs.every((s) => /^\d+$/.test(s));
    if (isArr) {
      segs.sort((a, b) => Number(a) - Number(b));
      return segs.map((s) => build(`${ptr}/${s}`));
    }
    segs.sort();
    const obj: Record<string, unknown> = {};
    for (const s of segs) {
      Object.defineProperty(obj, unescapeSeg(s), {
        value: build(`${ptr}/${s}`),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    return obj;
  }

  let value = build('');
  if (conflicts.length > 0) {
    if (isPlainObject(value)) {
      value = { ...value, __conflict__: conflicts.map((c) => ({ ...c })) };
    } else {
      value = { __conflict__: conflicts.map((c) => ({ ...c })), value };
    }
  }
  return { value, mergeConflicts: conflicts };
}
