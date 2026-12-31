import { PigException } from '@pig/contract';
import type { WorkflowStepSpec } from './types.js';

const FORBIDDEN_TEMPLATE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);

function walkPath(obj: any, segments: string[]): any {
  let cur = obj;
  for (const seg of segments) {
    if (FORBIDDEN_TEMPLATE_KEYS.has(seg)) return undefined;
    if (cur === null || cur === undefined) return undefined;
    if (typeof cur !== 'object') return undefined;
    if (!Object.prototype.hasOwnProperty.call(cur, seg)) return undefined;
    cur = (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

export interface InterpolationScope {
  outputs: Record<string, unknown>;
  input: any;
  inputs?: any;
  stepResults: Record<number, any>;
  params?: any;
  last?: any;
  prev?: any;
  goal?: string;
  extra?: Record<string, unknown>;
  stepOutputsByIndex?: Record<number, any>;
}

function resolveExpr(rawExpr: string, scope: InterpolationScope): any {
  const expr = rawExpr.trim();
  if (!expr) return undefined;
  const normalized = expr.replace(/\[(['"]?)(\w+)\1\]/g, '.$2');
  const segs = normalized.split('.').filter(Boolean);
  if (segs.length === 0) return undefined;

  // Support ${step0.text}, {{steps.0.text}}, {{steps.0.output}}, {{outputs.foo.bar}}
  const stepMatch = /^step(\d+)$/.exec(segs[0]);
  if (stepMatch) {
    const idx = Number(stepMatch[1]);
    const base = scope.stepOutputsByIndex?.[idx] ?? scope.stepResults[idx];
    return walkPath(base, segs.slice(1));
  }
  if (segs[0] === 'steps' && segs.length >= 2 && /^\d+$/.test(segs[1])) {
    const idx = Number(segs[1]);
    const rest = segs.slice(2);
    const base = scope.stepOutputsByIndex?.[idx] ?? scope.stepResults[idx];
    if (rest.length === 0) return base;
    const direct = walkPath(base, rest);
    if (direct !== undefined) return direct;
    return walkPath({ output: base }, rest);
  }

  const rootMap: Record<string, any> = {
    outputs: scope.outputs,
    input: scope.input,
    inputs: scope.inputs !== undefined ? scope.inputs : scope.input,
    stepResults: scope.stepResults,
    params: scope.params,
    last: scope.last !== undefined ? scope.last : scope.prev,
    prev: scope.prev !== undefined ? scope.prev : scope.last,
    goal: scope.goal,
    ...(scope.extra ?? {}),
  };
  const head = segs[0];
  if (!FORBIDDEN_TEMPLATE_KEYS.has(head) && Object.prototype.hasOwnProperty.call(rootMap, head)) {
    return walkPath(rootMap[head], segs.slice(1));
  }
  // Fallback: try resolving directly against outputs record (e.g. {{myStepId.text}})
  if (scope.outputs && !FORBIDDEN_TEMPLATE_KEYS.has(head) && Object.prototype.hasOwnProperty.call(scope.outputs, head)) {
    return walkPath(scope.outputs[head], segs.slice(1));
  }
  return undefined;
}

function toInlineString(val: any): string {
  if (val === undefined || val === null) return '';
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  try {
    return JSON.stringify(val);
  } catch {
    return String(val);
  }
}

export function interpolateString(str: string, scope: InterpolationScope): any {
  const exact = /^\{\{\s*([\s\S]+?)\s*\}\}$/.exec(str) ?? /^\$\{\s*([\s\S]+?)\s*\}$/.exec(str);
  if (exact) {
    const val = resolveExpr(exact[1], scope);
    return val === undefined ? str : val;
  }
  return str
    .replace(/\{\{\s*([\s\S]+?)\s*\}\}/g, (_m, expr: string) => toInlineString(resolveExpr(expr, scope)))
    .replace(/\$\{\s*([\s\S]+?)\s*\}/g, (_m, expr: string) => toInlineString(resolveExpr(expr, scope)));
}

export function interpolateTemplate(template: string, scope: InterpolationScope): string {
  return strReplaceAll(template, scope);
}

function strReplaceAll(template: string, scope: InterpolationScope): string {
  return template
    .replace(/\{\{\s*([\s\S]+?)\s*\}\}/g, (_m, expr: string) => toInlineString(resolveExpr(expr, scope)))
    .replace(/\$\{\s*([\s\S]+?)\s*\}/g, (_m, expr: string) => toInlineString(resolveExpr(expr, scope)));
}

export function interpolateInput(value: any, scope: InterpolationScope): any {
  if (typeof value === 'string') return interpolateString(value, scope);
  if (Array.isArray(value)) return value.map((v) => interpolateInput(v, scope));
  if (value && typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(value)) {
      // defineProperty creates an own data property even for "__proto__" (never triggers prototype setter)
      Object.defineProperty(out, k, { value: interpolateInput(v, scope), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return value;
}

export function topoSortSteps(steps: WorkflowStepSpec[]): number[] {
  const n = steps.length;
  const idToIdx = new Map<string, number>();
  steps.forEach((s, i) => {
    if (s.stepId) idToIdx.set(String(s.stepId), i);
  });
  const resolveIdx = (d: number | string): number => {
    if (typeof d === 'number') return d;
    if (idToIdx.has(String(d))) return idToIdx.get(String(d))!;
    const num = Number(d);
    return Number.isInteger(num) ? num : -1;
  };

  const deps: Array<Set<number>> = steps.map((s, i) => {
    const set = new Set<number>();
    if (Array.isArray(s.dependsOn)) {
      for (const d of s.dependsOn) {
        const idx = resolveIdx(d);
        if (idx >= 0 && idx < n && idx !== i) set.add(idx);
      }
    } else if (i > 0) {
      set.add(i - 1);
    }
    return set;
  });

  const indegree = deps.map((s) => s.size);
  const dependents: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    for (const d of deps[i]) dependents[d].push(i);
  }
  const ready: number[] = [];
  for (let i = 0; i < n; i++) if (indegree[i] === 0) ready.push(i);
  ready.sort((a, b) => a - b);

  const order: number[] = [];
  while (ready.length > 0) {
    ready.sort((a, b) => a - b);
    const cur = ready.shift()!;
    order.push(cur);
    for (const next of dependents[cur]) {
      indegree[next]--;
      if (indegree[next] === 0) ready.push(next);
    }
  }
  if (order.length !== n) {
    throw new PigException('PIG_INVALID_ARGUMENT', 'Workflow DAG contains a cycle or invalid dependency');
  }
  return order;
}
