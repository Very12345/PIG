import { z } from 'zod';
import { evaluateDataFlow, PigException } from '@pig/contract';
import type { DataFlowClass, DataFlowTarget } from '@pig/contract';

export const DeploymentSchema = z.enum(['local', 'lan', 'cloud', 'external_web']);
export type Deployment = z.infer<typeof DeploymentSchema>;

export const ProviderModelSpecSchema = z.union([
  z.string(),
  z.object({
    id: z.string().min(1),
    contextWindowTokens: z.number().int().positive().optional(),
  }),
]);

export const ProviderConfigSchema = z.object({
  providerId: z.string().min(1),
  type: z.enum(['openai-compatible', 'anthropic']),
  baseUrl: z.string().min(1),
  models: z.array(ProviderModelSpecSchema),
  credentialRef: z.string().min(1).optional(),
  defaultModel: z.string().optional(),
  deployment: DeploymentSchema.optional(),
  isOwnedEndpoint: z.boolean().optional(),
  timeoutMs: z.number().positive().optional(),
  headers: z.record(z.string(), z.string()).optional(),
  enabled: z.boolean().optional(),
});

export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export interface NormalizedProviderModel {
  id: string;
  contextWindowTokens: number;
}

export interface NormalizedProviderConfig {
  providerId: string;
  type: 'openai-compatible' | 'anthropic';
  baseUrl: string;
  models: NormalizedProviderModel[];
  credentialRef?: string;
  defaultModel?: string;
  deployment?: Deployment;
  isOwnedEndpoint?: boolean;
  timeoutMs: number;
  headers?: Record<string, string>;
  enabled: boolean;
}

export interface ProviderTarget {
  providerId: string;
  modelId: string;
  deployment: Deployment;
  origin: string;
  baseUrl?: string;
  contextWindowTokens: number;
  available: boolean;
  reason?: string;
  isOwnedNode: boolean;
}

export interface ProviderProbeResult {
  ok: boolean;
  reason?: string;
  authWarning?: boolean;
}

export interface CompleteRequest {
  providerId?: string;
  modelId?: string;
  messages: Array<{
    role: string;
    content:
      | string
      | Array<{
          type: string;
          text?: string;
          image_url?: { url: string } | string;
          source?: Record<string, unknown>;
          [key: string]: unknown;
        }>;
  }>;
  temperature?: number;
  maxTokens?: number;
  responseFormat?: unknown;
  dataFlow?: DataFlowClass;
  timeoutMs?: number;
  signal?: AbortSignal;
  preferOwned?: boolean;
  /** When true, rank candidates with explicit known prices before unpriced ones (never fabricate prices). */
  optimizeCost?: boolean;
}

export interface CompleteResponse {
  content: string;
  modelId: string;
  providerId: string;
  usage?: Record<string, number>;
  deployment: string;
}

export interface StreamChunk {
  delta: string;
  done?: boolean;
  modelId?: string;
  usage?: Record<string, number>;
}

export const DEFAULT_CONTEXT_WINDOW_TOKENS = 32768;
export const DEFAULT_TIMEOUT_MS = 60000;

export function normalizeProviderConfig(cfg: unknown): NormalizedProviderConfig {
  const parsed = ProviderConfigSchema.parse(cfg);
  const models: NormalizedProviderModel[] = parsed.models.map((m) =>
    typeof m === 'string'
      ? { id: m, contextWindowTokens: DEFAULT_CONTEXT_WINDOW_TOKENS }
      : { id: m.id, contextWindowTokens: m.contextWindowTokens ?? DEFAULT_CONTEXT_WINDOW_TOKENS },
  );
  const normalized: NormalizedProviderConfig = {
    providerId: parsed.providerId,
    type: parsed.type,
    baseUrl: parsed.baseUrl.replace(/\/+$/, ''),
    models,
    timeoutMs: parsed.timeoutMs ?? DEFAULT_TIMEOUT_MS,
    enabled: parsed.enabled ?? true,
  };
  if (parsed.credentialRef !== undefined) normalized.credentialRef = parsed.credentialRef;
  if (parsed.defaultModel !== undefined) normalized.defaultModel = parsed.defaultModel;
  if (parsed.deployment !== undefined) normalized.deployment = parsed.deployment;
  if (parsed.isOwnedEndpoint !== undefined) normalized.isOwnedEndpoint = parsed.isOwnedEndpoint;
  if (parsed.headers !== undefined) normalized.headers = { ...parsed.headers };
  return normalized;
}

export interface DeploymentInfo {
  deployment: Deployment;
  isOwnedNode: boolean;
  origin: string;
}

function stripIpv6Brackets(host: string): string {
  return host.replace(/^\[/, '').replace(/\]$/, '').toLowerCase();
}

export interface OwnedEndpointTrustOptions {
  isTrustedPeer?: (baseUrl: string) => boolean;
  ownedEndpoints?: Iterable<string> | Set<string>;
}

function normalizeEndpointKey(u: string): { origin: string; base: string } {
  const base = u.trim().replace(/\/+$/, '');
  try {
    const url = new URL(base);
    return { origin: url.origin, base };
  } catch {
    return { origin: base, base };
  }
}

export function resolveDeploymentInfo(
  cfg: { baseUrl: string; deployment?: Deployment; isOwnedEndpoint?: boolean },
  trust?: OwnedEndpointTrustOptions,
): DeploymentInfo {
  let host = '';
  let origin = cfg.baseUrl;
  try {
    const url = new URL(cfg.baseUrl);
    host = stripIpv6Brackets(url.hostname);
    origin = url.origin;
  } catch {
    host = '';
  }

  const isLoopback =
    host === '127.0.0.1' ||
    host === 'localhost' ||
    host === '::1' ||
    host.startsWith('127.');
  const isPrivateIpv4 =
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host);
  const isLan = isPrivateIpv4 || host.endsWith('.local');

  const deployment: Deployment =
    cfg.deployment ?? (isLoopback ? 'local' : isLan ? 'lan' : 'cloud');

  const loopbackLocalOwned = deployment === 'local' && isLoopback;
  let isOwnedNode: boolean;
  if (typeof trust?.isTrustedPeer === 'function') {
    // Injected trust verifier is authoritative for non-loopback endpoints and self-reported flags.
    let peerTrusted = false;
    try {
      peerTrusted = Boolean(trust.isTrustedPeer(cfg.baseUrl));
    } catch {
      peerTrusted = false;
    }
    isOwnedNode = loopbackLocalOwned || peerTrusted;
  } else if (trust?.ownedEndpoints) {
    const { origin: normOrigin, base: normBase } = normalizeEndpointKey(cfg.baseUrl);
    const ownedOrigins = new Set<string>();
    for (const item of trust.ownedEndpoints) {
      const keys = normalizeEndpointKey(String(item));
      ownedOrigins.add(keys.origin);
      ownedOrigins.add(keys.base);
    }
    isOwnedNode = loopbackLocalOwned || ownedOrigins.has(normOrigin) || ownedOrigins.has(normBase);
  } else {
    // Without trust callback: loopback/local is owned; self-reported isOwnedEndpoint may mark LAN (never public cloud).
    isOwnedNode =
      loopbackLocalOwned ||
      (cfg.isOwnedEndpoint === true && deployment !== 'cloud' && deployment !== 'external_web');
  }

  return { deployment, isOwnedNode, origin };
}

export interface DataFlowTargetLike {
  deployment: string;
  isOwnedNode: boolean;
  origin?: string;
  baseUrl?: string;
  providerId?: string;
  trustedLan?: boolean;
}

export function isDataFlowAllowed(
  rule: DataFlowClass | string | undefined | null,
  target: DataFlowTargetLike,
): boolean {
  if (rule === undefined || rule === null || rule === '') return true;
  if (rule === 'owned_nodes_only') {
    return target.isOwnedNode === true;
  }
  if (rule === 'trusted_lan') {
    if (target.isOwnedNode) return true;
    return target.deployment === 'lan' || target.deployment === 'local';
  }
  if (typeof rule === 'object' && rule !== null) {
    if (rule.kind === 'approved_cloud_providers') {
      if (target.isOwnedNode) return true;
      if (target.deployment === 'local') return true;
      return target.deployment === 'cloud' && rule.providers.includes(target.providerId ?? '');
    }
    if (rule.kind === 'explicit_urls') {
      return rule.urls.some(
        (u) =>
          u === target.origin ||
          u === target.baseUrl ||
          (target.baseUrl ? target.baseUrl.startsWith(u) : false),
      );
    }
  }
  try {
    return evaluateDataFlow(rule as DataFlowClass, target as DataFlowTarget) === 'allow';
  } catch {
    return false;
  }
}

export function makeModelUnavailableError(cause?: unknown): PigException {
  return new PigException(
    'PIG_CAPABILITY_UNAVAILABLE',
    '当前无可用模型服务（外部 Provider 不可达或处于离线状态）',
    {
      retryable: true,
      details: { reason: 'no_available_model_provider' },
      ...(cause !== undefined ? { cause } : {}),
    },
  );
}

const SENSITIVE_HEADER_RE = /authorization|api[-_]?key|token|secret|password|cookie|credential/i;

export function isSensitiveHeader(name: string): boolean {
  return SENSITIVE_HEADER_RE.test(name);
}

export function redactText(text: string, secrets: Array<string | undefined | null>): string {
  let out = text;
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 3) {
      out = out.split(s).join('[REDACTED]');
    }
  }
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1[REDACTED]');
  out = out.replace(/\bsk-[A-Za-z0-9_-]{6,}\b/g, '[REDACTED]');
  return out;
}

export function collectHeaderSecrets(headers?: Record<string, string>): string[] {
  if (!headers) return [];
  const secrets: string[] = [];
  for (const [k, v] of Object.entries(headers)) {
    if (isSensitiveHeader(k) && typeof v === 'string') {
      secrets.push(v);
      const m = v.match(/^Bearer\s+(.+)$/i);
      if (m?.[1]) secrets.push(m[1]);
    }
  }
  return secrets;
}

export function collectSecretStrings(secret: unknown): string[] {
  if (typeof secret === 'string') return secret ? [secret] : [];
  if (secret && typeof secret === 'object') {
    const out: string[] = [];
    for (const v of Object.values(secret as Record<string, unknown>)) {
      if (typeof v === 'string' && v.length >= 3) out.push(v);
    }
    return out;
  }
  return [];
}
