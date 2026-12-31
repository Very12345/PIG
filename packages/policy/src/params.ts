import fs from 'node:fs';
import { canonicalJsonStringify, sha256Hex } from '@pig/storage';

export interface NormalizeParamsOptions {
  /** 默认 true：存在的路径解析 realpath 防软链 TOCTOU；不存在路径保留原始形态。 */
  resolvePaths?: boolean;
  /** 展示/落库脱敏用：剔除 URL userinfo（默认 false：哈希绑定完整规范化 userinfo）。 */
  redactUserInfo?: boolean;
}

const PATH_KEY_RE = /(path|filepath|dir|directory|folder|filename|file)$/i;
const URL_KEY_RE = /(url|uri|origin|endpoint)$/i;

function normalizeUrlString(value: string, redactUserInfo = false): string {
  try {
    const u = new URL(value);
    u.protocol = u.protocol.toLowerCase();
    u.hostname = u.hostname.toLowerCase();
    if ((u.protocol === 'https:' && u.port === '443') || (u.protocol === 'http:' && u.port === '80')) {
      u.port = '';
    }
    if (redactUserInfo) {
      u.username = '';
      u.password = '';
    }
    return u.toString();
  } catch {
    return value.normalize('NFC');
  }
}

function normalizePathString(value: string, resolvePaths: boolean): string {
  if (!value) return value;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(value)) {
    return normalizeUrlString(value);
  }
  let out = value;
  let resolvedReal = false;
  if (resolvePaths) {
    try {
      out = fs.realpathSync(value);
      resolvedReal = true;
    } catch {
      // 不存在的路径保持原值（仅做分隔符与 NFC 归一），避免把相对路径意外转成 cwd 绝对路径。
      out = value;
    }
  }
  out = out.normalize('NFC').replace(/\\/g, '/');
  if (process.platform === 'win32' && resolvedReal) {
    out = out.toLowerCase();
  }
  return out;
}

export function normalizeParamsInternal(params: unknown, opts?: NormalizeParamsOptions, keyHint?: string): unknown {
  const resolvePaths = opts?.resolvePaths ?? true;
  if (params === null || params === undefined) return params ?? null;
  if (typeof params === 'string') {
    const nfc = params.normalize('NFC');
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(nfc) && URL_KEY_RE.test(keyHint ?? '')) {
      return normalizeUrlString(nfc, opts?.redactUserInfo);
    }
    if (/^https?:\/\//i.test(nfc)) return normalizeUrlString(nfc, opts?.redactUserInfo);
    if (keyHint && PATH_KEY_RE.test(keyHint)) return normalizePathString(nfc, resolvePaths);
    return nfc;
  }
  if (typeof params === 'number') {
    if (!Number.isFinite(params)) return String(params);
    return Object.is(params, -0) ? 0 : params;
  }
  if (typeof params === 'boolean') return params;
  if (params instanceof Date) return params.toISOString();
  if (ArrayBuffer.isView(params)) {
    return Buffer.from(params.buffer, params.byteOffset, params.byteLength).toString('base64');
  }
  if (Array.isArray(params)) {
    return params.map((item) => normalizeParamsInternal(item, opts, keyHint));
  }
  if (typeof params === 'object') {
    const src = params as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(src).sort()) {
      const v = src[k];
      if (v === undefined || typeof v === 'function' || typeof v === 'symbol') continue;
      const nk = k.normalize('NFC');
      // Safe own data property definition: never let "__proto__" mutate prototype and disappear from canonical JSON hash
      Object.defineProperty(out, nk, { value: normalizeParamsInternal(v, opts, k), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }
  return String(params);
}

export function normalizeParams(params: unknown, opts?: NormalizeParamsOptions): unknown {
  return normalizeParamsInternal(params, opts);
}

export function canonicalParamsHash(params: unknown, opts?: NormalizeParamsOptions): string {
  return sha256Hex(canonicalJsonStringify(normalizeParams(params, { ...opts, redactUserInfo: false })));
}

const KNOWN_NUMERIC_KEYS = new Set([
  'riskScore',
  'confidenceMilli',
  'blastRadiusCount',
  'sensitivityLevel',
  'nowEpochMs',
  'maxRows',
  'rows',
]);

export function buildCedarContext(input?: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!input) return out;
  for (const [k, v] of Object.entries(input)) {
    if (v === undefined || v === null) continue;
    const define = (val: unknown) => Object.defineProperty(out, k, { value: val, enumerable: true, writable: true, configurable: true });
    if (typeof v === 'number') {
      if (Number.isFinite(v)) define(Math.round(v));
      continue;
    }
    if (typeof v === 'boolean' || typeof v === 'string') {
      define(v);
      continue;
    }
    if (Array.isArray(v)) {
      if (v.every((x) => typeof x === 'string' || typeof x === 'boolean' || typeof x === 'number')) {
        define(v.map((x) => (typeof x === 'number' ? Math.round(x) : x)));
      }
      continue;
    }
    if (KNOWN_NUMERIC_KEYS.has(k)) {
      // Non-numeric supplied for a numeric field: preserve it so Cedar fails closed on type mismatch.
      define(String(v));
    }
  }
  return out;
}
