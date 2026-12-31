import { H2RpcServer, H2RpcClient } from '@pig/protocol';
/**
 * NodeRuntime — PIG 节点核心总装配。
 * 将 Policy / Vault / Events / Memory / Data / Context / Provider / Energy / Calc /
 * Workflow / Agent / Routine / Display / Connector / Evolution / 平台模块与内置子进程 Unit Host
 * 统一接入 CapabilityRegistry + CapabilityGateway，并提供 HTTP/SSE API 与优雅停机。
 */
import fs from 'node:fs';
import nodeTls from 'node:tls';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PigException } from '@pig/contract';
import { SqliteDb, HlcClock } from '@pig/storage';
import { PolicyEngine } from '@pig/policy';
import { CredentialVault } from '@pig/vault';
import { EventBus, OtlpTraceExporter } from '@pig/events';
import { relayDisplayDocumentToPeer } from './display-peer-relay.js';
import { DisplayPeerRelayOutbox } from './display-relay-outbox.js';
import type { DisplayPeerRelayOptions, DisplayDocumentRelayAction } from './display-peer-relay.js';
import type { OtlpTraceExporterOptions } from '@pig/events';
import { DataCore } from '@pig/data-core';
import { MemoryCore, CORE_PREDICATES } from '@pig/memory-core';
import { ContextManager } from '@pig/context';
import { ProviderCore } from '@pig/provider-core';
import { EnergyCore } from '@pig/energy-core';
import { CalcCore, createProviderLlmRanker } from '@pig/calc-core';
import { WorkflowEngine } from '@pig/workflow-core';
import { RoutineCore } from '@pig/routine-core';
import { AgentCore } from '@pig/agent-core';
import { DisplayCore } from '@pig/display-core';
import { ConnectorManager, createBuiltinConnectors, AccountBindingRegistry } from '@pig/connector-core';
import * as EvolutionModule from '@pig/evolution-core';

import { LifecycleManager } from './lifecycle.js';
import { resolveUnitEntryUrl, SubprocessUnitHost } from './unit-host.js';
import { ModelStore } from './model-store.js';
import { PackageManager } from './package-manager.js';
import { ExternalAgentBridge } from './external-agent/bridge.js';
import { TtsRegistry, createWindowsSapiTtsProvider, synthesizeViaProvider } from './tts.js';
import type { TtsProvider, TtsSynthesisResult } from './tts.js';
import { revokeTokenAndGossipOnRuntime, isTrustedRevocationIssuer, relayNewRevocationRecords, flushRevocationOutbox } from './revocation-gossip-sync.js';
import { McpExternalServerManager } from './mcp-external-manager.js';
import type { ExternalMcpServerConnectConfig, ExternalMcpConnectionInfo } from './mcp-external-manager.js';
import { BrowserTabBridgeManager, resolveBrowserTabBridgeAutoStartConfig } from './browser-tab-bridge-manager.js';
import { EnergyAutonomyController } from './energy-autonomy.js';
import { getDefaultDeploymentPolicy, resolveDeploymentPolicy, planDeploymentActions, mapDeploymentModelIdToCatalogKeys, planNamespaceReplicaPolicies } from './deployment-policy.js';
import type { DeploymentPolicy } from './deployment-policy.js';
import type { EnergyAutonomyOptions } from './energy-autonomy.js';
import type { BrowserTabBridgeStartConfig, BrowserTabBridgeStatus } from './browser-tab-bridge-manager.js';
import { DEFAULT_EXTERNAL_WRITE_TOOL_KINDS } from './external-agent/acp-stdio.js';
import { deriveNodeTlsCertificate, verifyNodeCertMatchesIdentity } from './node-tls-identity.js';
import type { NodeTlsCertificate } from './node-tls-identity.js';
import { ConnectivityMonitor, OfflinePreflight } from './offline.js';
import { SetupCore } from './setup-core.js';
import { RemoteCore } from './remote-core.js';
import { SearchCore } from './search-core.js';
import { ChatCore } from './chat-core.js';
import { AnalysisCore } from './analysis-core.js';
import { PetOrchestrator, CameraManager } from './pet-camera-core.js';
import { CapabilityRegistry, CapabilityGateway } from './capability.js';
import { MemoryExtractor } from './memory-extractor.js';
import { createPowerPcSampler } from './power-sampler.js';
import { loadOrCreateVaultIdentity } from './setup-core.js';
import { LanDiscovery } from './lan-discovery.js';
import { signRequestHeaders, verifySignedHeaders } from './node-transport-auth.js';
import { spawn } from 'node:child_process';
import { PluginEcosystemManager } from './plugin-ecosystem.js';
import { ScenarioBridgeEngine } from './scenario-bridge.js';
import { CoreConfigService } from './core-config.js';
import { CoreInspector } from './core-inspector.js';
import { MobileAuthService } from './mobile-auth.js';
import { RuntimeHttpServer } from './http-server.js';
import {
  createContextPolicyGate,
  createDataGetAuthHeaders,
  createEvolutionShadowRunner,
  createMemoryRecordResolver,
  createProviderTrustedPeerChecker,
  createSyncMemoryAuthorizeOp,
  extractCallerPrincipal,
  installMemoryDataCoreBridge,
  isVerifiedLocalUserCaller,
  syncRemoteNodesToCalc,
  syncTrustedPeersToPolicy,
  wirePolicyEventsAndRemoteRevocation,
} from './runtime-wiring.js';

export interface NodeRuntimeOptions {
  dataDir?: string;
  nodeId?: string;
  config?: Record<string, any>;
  providerConfigs?: any[];
  startHttp?: boolean;
  port?: number;
  policies?: string[];
  logger?: any;
  [key: string]: unknown;
}

const DEFAULT_HASH_MODEL_ID = 'pig-deterministic-hash-1024';

function localEmbeddingPath(value: unknown, field: 'modelDir' | 'modulePath'): string | undefined {
  if (value == null || value === '') return undefined;
  const invalid = () => new PigException('PIG_INVALID_ARGUMENT', 'embedding.' + field + ' 必须是本机路径或本机 file: URL');
  if (typeof value !== 'string' || !value.trim()) throw invalid();
  let local = value;
  // Windows 盘符是绝对路径。先解码 file: URL，子进程 import 时再统一编码一次。
  if (!path.isAbsolute(value) && /^[a-z][a-z\d+.-]*:/i.test(value.trimStart())) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'file:' || url.host || url.search || url.hash) throw invalid();
      local = fileURLToPath(url);
    } catch {
      throw invalid();
    }
  }
  if (local.includes('\0') || /^[\\/]{2}/.test(local)) throw invalid();
  return path.resolve(local);
}

function makeLocalId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
}

const CODE_EXEC_RUNNER_MJS = `// Self-contained code execution Unit wrapper (pure ESM, spawned per request).
import { spawn, spawnSync } from 'node:child_process';

function buildSpawn(input, ctx) {
  const opts = typeof input === 'string' ? { code: input } : (input || {});
  const lang = String(opts.language || opts.runtime || opts.lang || 'node').toLowerCase();
  const timeoutMs = Math.min(Math.max(50, Number(opts.timeoutMs ?? 15000)), 120000);
  const maxOutputBytes = Math.max(1024, Number(opts.maxOutputBytes ?? 256 * 1024));
  if (opts.command && opts.code === undefined) {
    return {
      command: String(opts.command),
      args: Array.isArray(opts.args) ? opts.args.map(String) : [],
      timeoutMs, maxOutputBytes,
      cwd: opts.cwd || undefined,
      opts,
    };
  }
  const code = String(opts.code ?? opts.script ?? '');
  if (lang.includes('python') || lang === 'py') {
    const exe = opts.pythonBin || (process.platform === 'win32' ? 'python' : 'python3');
    return { command: exe, args: ['-c', code], timeoutMs, maxOutputBytes, cwd: opts.cwd || undefined, opts };
  }
  if (lang === 'bash' || lang === 'sh') {
    return { command: 'bash', args: ['-c', code], timeoutMs, maxOutputBytes, cwd: opts.cwd || undefined, opts };
  }
  return { command: process.execPath, args: ['-e', code], timeoutMs, maxOutputBytes, cwd: opts.cwd || undefined, opts };
}

async function run(input, ctx = {}) {
  const spec = buildSpawn(input, ctx);
  const startedAt = Date.now();
  if (ctx.signal?.aborted) throw new Error('execution aborted before start');
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(spec.command, spec.args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
        cwd: spec.cwd || undefined,
        env: {
          PATH: process.env.PATH || '',
          SystemRoot: process.env.SystemRoot || '',
          TEMP: process.env.TEMP || osTmp(),
          TMP: process.env.TMP || osTmp(),
          HOME: process.env.HOME || process.env.USERPROFILE || '',
          USERPROFILE: process.env.USERPROFILE || '',
          PIG_UNIT_CHILD: '1',
          ...(spec.opts.cleanEnv === false && spec.opts.allowUnsafeFullEnv === true ? process.env : {}),
          ...(spec.opts.env && typeof spec.opts.env === 'object' ? spec.opts.env : {}),
        },
      });
    } catch (err) {
      resolve({ ok: false, exitCode: -1, stdout: '', stderr: String(err?.message || err), error: String(err?.message || err), durationMs: Date.now() - startedAt });
      return;
    }
    let stdout = '';
    let stderr = '';
    let outBytes = 0;
    let errBytes = 0;
    let timedOut = false;
    let settled = false;

    const finish = (exitCode, signal, extra = {}) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      ctx.signal?.removeEventListener('abort', onAbort);
      resolve({
        ok: exitCode === 0 && !timedOut,
        exitCode,
        code: exitCode,
        signal: signal || null,
        timedOut: timedOut && !cancelled,
        cancelled,
        stdout,
        stderr,
        durationMs: Date.now() - startedAt,
        pid: child.pid,
        ...extra,
      });
    };

    const killTree = () => {
      try {
        if (process.platform === 'win32' && child.pid) {
          spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
        }
      } catch { /* ignore */ }
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
    };
    let cancelled = false;
    const timer = setTimeout(() => {
      timedOut = true;
      killTree();
    }, spec.timeoutMs);

    const onAbort = () => {
      cancelled = true;
      killTree();
    };
    ctx.signal?.addEventListener('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      if (outBytes >= spec.maxOutputBytes) return;
      const s = chunk.toString('utf8');
      const remain = spec.maxOutputBytes - outBytes;
      stdout += s.length > remain ? s.slice(0, remain) : s;
      outBytes += Buffer.byteLength(s);
    });
    child.stderr.on('data', (chunk) => {
      if (errBytes >= spec.maxOutputBytes) return;
      const s = chunk.toString('utf8');
      const remain = spec.maxOutputBytes - errBytes;
      stderr += s.length > remain ? s.slice(0, remain) : s;
      errBytes += Buffer.byteLength(s);
    });
    child.on('error', (err) => {
      finish(-1, null, { error: String(err?.message || err), stderr: stderr + String(err?.message || err) });
    });
    child.on('close', (code, signal) => finish(code, signal));
  });
}

function osTmp() {
  try { return process.env.TEMP || '/tmp'; } catch { return '/tmp'; }
}

export const operations = { run, exec: run };
`;

const EMBEDDING_RUNNER_MJS = `// Deterministic offline hash-fallback embedding Unit (dim=1024), pure JS ESM.
import crypto from 'node:crypto';

const DIM = 1024;
const MODEL_ID = 'pig-deterministic-hash-1024';

function tokenize(text) {
  const s = String(text || '').toLowerCase();
  const tokens = [];
  const latin = s.match(/[a-z0-9_]+/g) || [];
  tokens.push(...latin);
  const cjk = s.match(/[\\u3400-\\u9fff]/g) || [];
  tokens.push(...cjk);
  for (let i = 0; i < cjk.length - 1; i++) {
    // Bigrams over adjacent characters in original order for CJK context.
    tokens.push(cjk[i] + cjk[i + 1]);
  }
  if (tokens.length === 0 && s.trim()) tokens.push(s.trim());
  return tokens;
}

function embedOne(text) {
  const vec = new Float64Array(DIM);
  for (const tok of tokenize(text)) {
    const h = crypto.createHash('sha256').update(tok).digest();
    for (let k = 0; k < 4; k += 2) {
      const idx = h.readUInt16BE(k * 3) % DIM;
      const sign = (h[k * 3 + 2] & 1) === 0 ? 1 : -1;
      vec[idx] += sign * 1.0;
    }
  }
  let norm = 0;
  for (let i = 0; i < DIM; i++) norm += vec[i] * vec[i];
  norm = Math.sqrt(norm) || 1;
  const out = new Array(DIM);
  for (let i = 0; i < DIM; i++) out[i] = vec[i] / norm;
  return out;
}

async function embed(input) {
  const texts = Array.isArray(input)
    ? input
    : Array.isArray(input?.texts)
      ? input.texts
      : [typeof input === 'string' ? input : (input?.text ?? '')];
  const vectors = texts.map((t) => embedOne(String(t ?? '')));
  return { vectors, dim: DIM, modelId: MODEL_ID, backend: 'hash-fallback' };
}

export const operations = { embed, run: embed };
`;

const ECHO_RUNNER_MJS = `// Minimal echo/test Unit for subprocess recovery & IPC verification.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(input) {
  if (input && input.crash === true) {
    const err = new Error('intentional echo crash');
    err.code = 'PIG_UPSTREAM_ERROR';
    throw err;
  }
  if (input && typeof input.sleepMs === 'number') {
    await sleep(Math.min(Math.max(0, input.sleepMs), 60000));
  }
  return { ok: true, echo: input ?? null, pid: process.pid, timestamp: Date.now() };
}

async function sleepOp(input) {
  const ms = Math.min(Math.max(0, Number(input?.ms ?? 100)), 60000);
  await sleep(ms);
  return { ok: true, sleptMs: ms, pid: process.pid };
}

export const operations = { run, echo: run, sleep: sleepOp };
`;

const EvolutionFallback = class EvolutionCoreFallback {
  opts: Record<string, unknown>;
  constructor(opts: Record<string, unknown> = {}) {
    this.opts = opts;
  }
};

function toMemoryCandidate(m: any): Record<string, unknown> {
  return {
    fullText: m.body ?? m.text ?? m.fullText ?? '',
    body: m.body ?? m.fullText ?? '',
    text: m.body ?? m.fullText ?? '',
    summary: m.summary ?? m.body ?? '',
    summaryText: m.summary ?? m.body ?? '',
    kind: m.kind,
    maturity: m.maturity,
    sourceKind: m.sourceKind,
    dataFlow: m.dataFlow ?? m.attrs?.dataFlow ?? 'owned_nodes_only',
    sensitivity: m.sensitivity ?? m.attrs?.sensitivity ?? 'normal',
    allowedPurposes: m.allowedPurposes ?? m.attrs?.allowedPurposes,
    provenance: m.provenance,
    resolvedVersion: m.resolvedVersion ?? (m.rev !== undefined ? `v${m.rev}` : undefined),
    confidence: m.confidence,
    ref: m.memoryId ? `memory:${m.memoryId}` : m.ref,
    memoryId: m.memoryId,
    rev: m.rev,
    score: m.score,
    priorityScore: typeof m.score === 'number' ? Math.round(m.score * 100) : 50,
  };
}

function resolveBundledPluginsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'plugins', 'official'),
  ];
  try {
    let dir = path.dirname(fileURLToPath(import.meta.url));
    for (let i = 0; i < 6; i++) {
      candidates.push(path.join(dir, 'plugins', 'official'));
      dir = path.dirname(dir);
    }
  } catch { /* ignore */ }
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return candidates[0];
}

export class NodeRuntime {
  readonly dataDir: string;
  readonly nodeId: string;
  readonly config: Record<string, any>;
  readonly embeddingModelId: string;
  private transformersEmbeddingHost?: SubprocessUnitHost;
  private readonly selectedEmbeddingHost?: SubprocessUnitHost;
  private asrUnitHost?: SubprocessUnitHost;
  readonly logger: any;

  readonly db: SqliteDb;
  readonly memoryDb: SqliteDb;
  readonly hlc: HlcClock;
  readonly policy: PolicyEngine;
  readonly vault: CredentialVault;
  readonly events: EventBus;
  readonly lifecycle: LifecycleManager;

  readonly capabilities: CapabilityRegistry;
  readonly registry: CapabilityRegistry;
  readonly gateway: CapabilityGateway;

  readonly memory: MemoryCore;
  readonly data: DataCore;
  readonly context: ContextManager;
  readonly provider: ProviderCore;
  readonly energy: EnergyCore;
  readonly calc: CalcCore;
  readonly workflow: WorkflowEngine;
  readonly agent: AgentCore;
  readonly externalAgents: ExternalAgentBridge;
  readonly ttsRegistry = new TtsRegistry(500);
  readonly routine: RoutineCore;
  readonly display: DisplayCore;
  readonly connector: ConnectorManager;
  readonly evolution: any;

  readonly modelStore: ModelStore;
  readonly packageManager: PackageManager;
  readonly connectivity: ConnectivityMonitor;
  readonly preflight: OfflinePreflight;

  readonly setup: SetupCore;
  readonly remote: RemoteCore;
  readonly search: SearchCore;
  readonly chat: ChatCore;
  readonly analysis: AnalysisCore;
  readonly memoryExtractor: MemoryExtractor;
  readonly pet: PetOrchestrator;
  readonly camera: CameraManager;
  readonly discoveredLanPeers: Map<string, Record<string, unknown>> = new Map();
  pluginEcosystem!: PluginEcosystemManager;
  scenarioBridge!: ScenarioBridgeEngine;
  coreConfig!: CoreConfigService;
  coreInspector!: CoreInspector;
  mobileAuth!: MobileAuthService;
  lanDiscovery?: LanDiscovery;
  private calcProbeTimer?: NodeJS.Timeout;
  private lanPeersCleanupTimer?: NodeJS.Timeout;
  private powerWatchTimer?: NodeJS.Timeout;
  private tailscaleSyncTimer?: NodeJS.Timeout;
  private connectivityUnsub?: () => void;
  private policyEventsUnsub?: () => void;
  private contextSituationUnsub?: () => void;
  private ingestingRemoteSituation = false;
  private lastSituationPublishAt = 0;
  private lastUserInputAt = Date.now();
  private lastPowerAc: boolean | null = null;
  private lastConnectivityMode = 'online';
  private lastConnectivityReachableKey = '';
  private bootRunningTaskIds: string[] = [];

  readonly unitWrappersDir: string;
  codeExecHost: SubprocessUnitHost;
  embeddingHost: SubprocessUnitHost;
  echoHost: SubprocessUnitHost;
  readonly unitHosts: SubprocessUnitHost[] = [];
  readonly unitHostMap: Record<string, SubprocessUnitHost> = {};

  httpServer?: RuntimeHttpServer;
  private l2RpcServer?: H2RpcServer;
  private l2RpcTlsActive = false;
  readonly peerL2Endpoints = new Map<string, { endpoint: string; updatedAt: number }>();
  private readonly peerL2SyncedCaps = new Map<string, Set<string>>();
  private readonly identityPublicKeyPem: string;
  private readonly identityPrivateKeyPem: string;
  private nodeTlsCert?: NodeTlsCertificate;
  private readonly peerTlsCertCache = new Map<string, { certPem: string; at: number }>();
  l2RpcUrl?: string;
  httpUrl?: string;
  httpPort?: number;

  private readonly providerConfigsOpt?: any[];
  private readonly startHttpOpt: boolean;
  private readonly portOpt?: number;
  private readonly policiesOpt?: string[];
  private started = false;
  private startPromise?: Promise<this>;
  private builtinsRegistered = false;
  private lifecycleRegistered = false;
  private stopPromise?: Promise<void>;

  constructor(opts: NodeRuntimeOptions = {}) {
    const embCfg = opts.config?.embedding ?? {};
    const configuredBgeDir = localEmbeddingPath(embCfg.modelDir, 'modelDir');
    const configuredTfModule = localEmbeddingPath(embCfg.modulePath, 'modulePath');
    this.dataDir = path.resolve(opts.dataDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pig-runtime-')));
    fs.mkdirSync(this.dataDir, { recursive: true });
    this.nodeId = opts.nodeId ?? (typeof opts.config?.nodeId === 'string' ? opts.config.nodeId : makeLocalId('node'));
    this.config = {
      quietHours: { start: '23:00', end: '08:00' },
      providers: [],
      ...(opts.config ?? {}),
    };
    if (!opts.config?.quietHours && opts.config?.life?.quietHours) {
      this.config.quietHours = opts.config.life.quietHours;
    }
    this.logger = opts.logger ?? { info() {}, warn() {}, error() {}, debug() {} };
    this.externalAgents = new ExternalAgentBridge({
      workspaceDir: typeof this.config.workspaceDir === 'string' ? this.config.workspaceDir : process.cwd(),
      config: (this.config.externalAgents && typeof this.config.externalAgents === 'object') ? this.config.externalAgents : undefined,
      logger: this.logger,
    });
    this.providerConfigsOpt = opts.providerConfigs;
    this.startHttpOpt = opts.startHttp ?? Boolean(this.config.startHttp);
    this.portOpt = opts.port ?? (typeof this.config.port === 'number' ? this.config.port : undefined);
    this.policiesOpt = opts.policies ?? (Array.isArray(this.config.policies) ? this.config.policies : undefined);

    this.db = new SqliteDb(path.join(this.dataDir, 'runtime.db'));
    this.memoryDb = new SqliteDb(path.join(this.dataDir, 'memory.db'));
    this.hlc = new HlcClock(this.nodeId);

    // CredentialVault：不传硬编码 protection，Windows 默认真实 DPAPI、失败如实回退并可通过 vault.vaultProtection() 查询。
    this.vault = new CredentialVault({ dir: path.join(this.dataDir, 'vault') });
    // 节点身份唯一权威：Vault 优先（Vault 缺失时回落 node-identity.json 并同步写入 Vault），Policy/Remote/Setup 共用同一对密钥。
    const identity = loadOrCreateVaultIdentity(this.vault, this.dataDir);
    const publicKeyPem = identity.publicKeyPem;
    const privateKeyPem = identity.privateKeyPem;
    this.identityPublicKeyPem = publicKeyPem;
    this.identityPrivateKeyPem = privateKeyPem;

    // RemoteCore 提前构造：Policy trustStore 初始加载已 SAS 互信对端公钥，并随后续配对/移除实时同步。
    this.remote = new RemoteCore({
      nodeId: this.nodeId,
      publicKeyPem,
      privateKeyPem,
      dataDir: path.join(this.dataDir, 'remote'),
      db: this.db,
      onPeersChanged: (peers: any[]) => {
        try {
          const p = (this as { policy?: PolicyEngine }).policy;
          if (!p) return;
          const store = (p as any).trustStore as Record<string, string> | undefined;
          if (store) {
            for (const k of Object.keys(store)) delete store[k];
            for (const peer of peers) {
              if (peer.sasVerified && peer.publicKeyPem) store[peer.nodeId] = peer.publicKeyPem;
            }
          }
          syncTrustedPeersToPolicy(this as any, peers as any);
        } catch { /* policy trust sync best-effort */ }
      },
    });
    const initialTrustStore: Record<string, string> = {};
    for (const peer of this.remote.getPeers()) {
      if (peer.sasVerified && peer.publicKeyPem) initialTrustStore[peer.nodeId] = peer.publicKeyPem;
    }
    this.policy = new PolicyEngine({
      db: this.db,
      nodeId: this.nodeId,
      keyPair: { publicKeyPem, privateKeyPem },
      trustStore: initialTrustStore,
      ...(this.policiesOpt !== undefined ? { policies: this.policiesOpt } : {}),
    });
    this.events = new EventBus({ db: this.db, nodeId: this.nodeId });
    this.lifecycle = new LifecycleManager();

    this.capabilities = new CapabilityRegistry(this.nodeId);
    this.registry = this.capabilities;
    this.gateway = new CapabilityGateway({
      registry: this.capabilities,
      policy: this.policy,
      localNodeId: this.nodeId,
      events: this.events,
    });
    (this.gateway as any).resolveL2TlsOptions = (endpointUrl: string, targetNodeId?: string) =>
      this.resolvePinnedL2TlsOptions(endpointUrl, targetNodeId);
    (this.gateway as any).resolveL2EndpointForNode = (nodeId: string) => this.peerL2Endpoints.get(nodeId)?.endpoint;

    // 本地已下载模型自动发现：优先 data/models/<key>，其次工作区缓存 .poc-cache/models/<key>，并建立 junction 让 ModelStore 可识别
    const repoRoot = path.resolve(this.dataDir, '..');
    const cacheModels = path.join(repoRoot, '.poc-cache', 'models');
    const modelsDir = path.join(this.dataDir, 'models');
    fs.mkdirSync(modelsDir, { recursive: true });
    const linkCachedModel = (key: string, marker: string): string => {
      const localDir = path.join(modelsDir, key);
      if (fs.existsSync(path.join(localDir, marker))) return localDir;
      const cachedDir = path.join(cacheModels, key);
      if (fs.existsSync(path.join(cachedDir, marker))) {
        try {
          if (!fs.existsSync(localDir)) fs.symlinkSync(cachedDir, localDir, 'junction');
          return localDir;
        } catch { return cachedDir; }
      }
      return localDir;
    };
    const bgeResolvedDir = configuredBgeDir ?? linkCachedModel('embedding-bge-m3-q8', 'config.json');
    const asrResolvedDir = linkCachedModel('asr-paraformer-zh-int8', 'model.int8.onnx');
    const asrCfg = (this.config as Record<string, any>).asr ?? {};

    // transformers.js 运行库路径（隔离目录安装，核心包零原生依赖）
    let tfMjsPath = configuredTfModule;
    if (!tfMjsPath) {
      const cand = path.join(repoRoot, '.poc-cache', 'embedding-runtime', 'node_modules', '@huggingface', 'transformers', 'dist', 'transformers.node.mjs');
      if (fs.existsSync(cand)) tfMjsPath = cand;
    }
    const bgeModelReady = fs.existsSync(path.join(bgeResolvedDir, 'config.json')) || fs.existsSync(path.join(bgeResolvedDir, 'onnx'));
    const useTransformersEmbed = embCfg.backend !== 'hash-fallback'
      && (embCfg.backend === 'transformers' || (bgeModelReady && Boolean(tfMjsPath)));
    const embeddingEntryUrl = useTransformersEmbed ? resolveUnitEntryUrl('embedding') : undefined;
    if (useTransformersEmbed && !embeddingEntryUrl) {
      this.logger.warn?.('Transformers Unit unavailable, falling back to BM25');
    }
    this.embeddingModelId = useTransformersEmbed ? String(embCfg.modelId || 'Xenova/bge-m3') : DEFAULT_HASH_MODEL_ID;
    if (embeddingEntryUrl) {
      const bgeModelDir = bgeResolvedDir;
      const tfWrapperPath = path.join(this.dataDir, 'unit-wrappers', 'embedding-transformers-runner.mjs');
      fs.mkdirSync(path.dirname(tfWrapperPath), { recursive: true });
      fs.writeFileSync(tfWrapperPath, [
        `import { EmbeddingBgeUnit } from ${JSON.stringify(embeddingEntryUrl)};`,
        'let unit = null;',
        'export async function run(input) {',
        '  if (!unit) unit = new EmbeddingBgeUnit({ backend: "transformers", modelDir: ' + JSON.stringify(bgeModelDir) + ' });',
        '  const vecs = await unit.embed(input.texts);',
        '  return { vectors: vecs.map(v => Array.from(v)), dim: vecs[0]?.length ?? 0, modelId: unit.getModelId(), backend: "transformers" };',
        '}',
      ].join('\n'), 'utf8');
      this.transformersEmbeddingHost = new SubprocessUnitHost({
        unitId: 'embedding-bge-transformers',
        entryPath: tfWrapperPath,
        modelDir: bgeModelDir,
        requestTimeoutMs: 120_000,
        env: tfMjsPath ? { PIG_TRANSFORMERS_MODULE_PATH: pathToFileURL(tfMjsPath).href } : {},
      });
      this.unitHosts.push(this.transformersEmbeddingHost);
    }

    // MemoryCore on its dedicated memory.db; embedder calls Gateway -> subprocess embedding unit,
    // and degrades cleanly to BM25 ([] returned) if embedding is unavailable.
    this.memory = new MemoryCore({
      db: this.memoryDb,
      nodeId: this.nodeId,
      hlc: this.hlc,
      embeddingModelId: this.embeddingModelId,
      requireVerifiedUserSource: true,
      enforcePermission: true,
      authorizeMemoryOp: createSyncMemoryAuthorizeOp(this),
      aclCheck: (caller: any, item: any): boolean => {
        try {
          const principal = extractCallerPrincipal(caller, 'local-user');
          const ns = String(item?.scopeNamespace || item?.namespace || 'personal');
          return Boolean(this.policy.checkAccess(principal, ns, item?.memoryId ?? null, 'read'));
        } catch { return false; }
      },
      embedder: async (texts: string[]): Promise<Float32Array[]> => {
        if (this.transformersEmbeddingHost) {
          try {
            const r: any = await this.transformersEmbeddingHost.execute({ texts }, { timeoutMs: 30000, idempotent: true });
            const vectors = r?.vectors;
            if (!Array.isArray(vectors) || vectors.length === 0) return [];
            return vectors.map((v: any) => new Float32Array(v));
          } catch (err) {
            try { this.logger?.warn?.({ err: String((err as Error)?.message ?? err) }, 'transformers embedding backend unavailable; falling back to BM25 channel'); } catch { /* ignore */ }
            return []; // BM25 fallback remains available when neural model missing/unavailable
          }
        }
        try {
          const res: any = await this.gateway.invoke(
            'ai.pig.embedding.embed',
            { texts },
            { timeoutMs: 8000, silent: true },
          );
          const vectors = Array.isArray(res) ? res : res?.vectors;
          if (!Array.isArray(vectors) || vectors.length === 0) return [];
          return vectors.map((v: any) =>
            v instanceof Float32Array ? v : new Float32Array(Array.isArray(v) ? v : Array.from((v ?? []) as ArrayLike<number>)),
          );
        } catch {
          return [];
        }
      },
    });

    this.data = new DataCore({
      dir: path.join(this.dataDir, 'data-core'), nodeId: this.nodeId, hlc: this.hlc,
      policy: this.policy,
      getAuthHeaders: createDataGetAuthHeaders(this.remote),
      recordResolver: createMemoryRecordResolver(this),
      embeddingModelId: this.embeddingModelId,
      embed: async (texts: string[]) => {
        try {
          const r: any = await this.gateway.invoke('ai.pig.embedding.embed', { texts }, { timeoutMs: 30000, silent: true });
          const vecs = r?.vectors ?? r;
          return Array.isArray(vecs) ? vecs.map((v: any) => Array.from(v as ArrayLike<number>)) : [];
        } catch { return []; }
      },
    } as any);
    installMemoryDataCoreBridge(this);

    this.context = new ContextManager({
      nodeId: this.nodeId,
      sourceTimeoutMs: Number(this.config.sourceTimeoutMs ?? 2500),
      snapshotsDir: path.join(this.dataDir, 'context-snapshots'),
      policyGate: createContextPolicyGate(this),
      onSituationChange: (items: any[]) => this.handleLocalSituationChange(items),
      memoryCoreSource: async () => {
        const items = this.memory.queryCoreSlot({ limit: 50 });
        return items.map(toMemoryCandidate);
      },
      memoryRecallSource: async (input: any) => {
        const queryText = String(input?.query ?? input?.text ?? '');
        const results = await this.memory.query({ text: queryText, limit: input?.limit ?? 12 });
        return results.map(toMemoryCandidate);
      },
      knowledgeSource: async (input: any) => {
        // 异常直接抛出交由 SourceAdapters 记录 unavailableSources，不吞错伪装空知识库
        const hits: any = this.data.search({ query: String(input?.query ?? ''), limit: input?.limit ?? 12 });
        const arr: any[] = Array.isArray(hits) ? hits : (hits?.results ?? hits?.items ?? []);
        return arr
          .map((h) => {
            const fullText = String(h.text || h.snippet || h.body || '');
            const metaAttrs = h.meta?.attrs ?? h.attrs ?? {};
            const dataFlow = h.dataFlow ?? metaAttrs.dataFlow ?? 'owned_nodes_only';
            const sensitivity = h.sensitivity ?? metaAttrs.sensitivity ?? 'normal';
            const conflictStatus = h.conflictStatus ?? h.meta?.conflictStatus ?? 'clean';
            return {
              fullText,
              body: fullText,
              text: fullText,
              summary: h.title || h.logicalPath || h.snippet || '',
              ref: h.namespace && h.objectId ? `pig://${h.namespace}/${h.objectId}` : String(h.objectId || ''),
              kind: 'document',
              score: h.score,
              priorityScore: Math.round((Number(h.score) || 0) * 20),
              dataFlow,
              sensitivity,
              conflictStatus,
              ...(h.conflictWarning ? { conflictWarning: h.conflictWarning } : {}),
              resolvedVersion: h.resolvedVersion || h.versionId,
              attrs: { dataFlow, sensitivity, conflictStatus },
            };
          })
          .filter((c) => c.fullText);
      },
      skillSource: async (input: any) => {
        const cards: any = this.memory.skillListCandidates({
          contextSummary: String(input?.query ?? ''),
          limit: 8,
        });
        const arr: any[] = Array.isArray(cards) ? cards : (cards?.items ?? cards?.results ?? []);
        return arr.map((c) => ({
          ...c,
          fullText: String(c.fullText || c.description || c.name || ''),
          summary: c.description || c.summary || '',
          dataFlow: (c as any).dataFlow ?? 'owned_nodes_only',
          sensitivity: (c as any).sensitivity ?? 'normal',
        }));
      },
      taskSource: async (input: any) => {
        const all = this.workflow.listTasks();
        const requestedTaskId = input?.taskId ? String(input.taskId) : '';
        const list = requestedTaskId
          ? all.filter((t: any) => String(t.taskId) === requestedTaskId)
          : all.slice(-5).reverse();
        return list.map((t: any) => ({
          fullText: `任务 ${t.taskId}（${t.status}）：${t.goal}`,
          summary: `任务状态 ${t.status}：${t.goal}`,
          ref: `task:${t.taskId}`,
          kind: 'task',
          maturity: 'confirmed',
          dataFlow: 'owned_nodes_only',
          sensitivity: 'normal',
          attrs: { taskId: String(t.taskId), taskStatus: String(t.status), dataFlow: 'owned_nodes_only' },
        }));
      },
    });

    this.connectivity = new ConnectivityMonitor({
      nodeId: this.nodeId,
      probePeers: async () => {
        // 仅在配置了期望对端时探测其健康端点；否则保留当前已知可达对端，避免把未探测对端误报为分区。
        const expected: string[] = ((this.connectivity as any)?.expectedPeers as string[] | undefined) ?? [];
        if (expected.length === 0) return this.connectivity.getState().reachableNodeIds;
        const out: string[] = [];
        await Promise.all(expected.map(async (pid) => {
          try {
            const ep = this.remote.resolveEndpoint(pid) || (this.discoveredLanPeers.get(pid) as any)?.endpointUrl;
            if (!ep) return;
            const r = await fetch(`${String(ep).replace(/\/+$/, '')}/health`, { signal: AbortSignal.timeout(2000) });
            if (r.ok) out.push(pid);
          } catch { /* unreachable */ }
        }));
        return out;
      },
    });

    this.provider = new ProviderCore({
      configs: this.providerConfigsOpt ?? this.config.providers ?? [],
      vault: this.vault,
      policy: this.policy,
      events: this.events,
      db: this.db,
      connectivity: this.connectivity,
      isTrustedPeer: createProviderTrustedPeerChecker(this),
    });
    const configuredReserve = Number(this.config.deployment?.reservePercent ?? this.config.reservePercent ?? 0.2);
    this.energy = new EnergyCore({
      nodeId: this.nodeId,
      db: this.db,
      ...(Number.isFinite(configuredReserve) && configuredReserve > 0 && configuredReserve < 0.95 ? { reservePercent: configuredReserve } : {}),
    });
    const configuredEnergyMode = String(this.config.energyMode ?? this.config.deployment?.energyMode ?? '');
    if (configuredEnergyMode && configuredEnergyMode !== 'Balanced') {
      try { this.energy.setMode(configuredEnergyMode as any); } catch { /* invalid config mode ignored */ }
    }
    try {
      (this.energy as any).setPowerSampler(createPowerPcSampler({ nodeId: this.nodeId }) as any);
    } catch { /* keep snapshot/report fallback */ }
    this.calc = new CalcCore({
      nodeId: this.nodeId,
      energy: this.energy,
      gateway: this.gateway,
      db: this.db,
      policy: this.policy,
      llmRanker: this.provider ? createProviderLlmRanker(this.provider as any) : undefined,
      onContactUser: (reason: string, payload: Record<string, unknown>) => {
        try {
          const r = (this.display as any)?.sendNotification?.({
            title: 'PIG 算力调度需要用户关注',
            body: String(reason || '算力调度请求需要用户确认'),
            category: 'system',
            priority: 'normal',
            metadata: payload,
          });
          if (r && typeof r.catch === 'function') r.catch(() => {});
        } catch { /* display not ready */ }
      },
      allowUserDeviceDuringActive: () => Boolean(
        (this.config as any).allowSpecialUseActiveDevice
        ?? (this.config as any).calc?.allowUserDeviceDuringActive
        ?? false,
      ),
      userActivityProvider: () => this.lastUserInputAt,
    });
    try { (this.calc as any).setNodeMeta?.(this.nodeId, { lastUserInputAt: this.lastUserInputAt }); } catch { /* ignore */ }
    (this.gateway as any).calc = this.calc;
    (this.gateway as any).energy = this.energy;
    try { void (this.calc as any).probeLocalResources?.()?.catch?.(() => {}); } catch { /* non-fatal */ }

    // Policy enforcement is centralized in CapabilityGateway (single place that checks descriptor
    // riskClass/permissions and atomically consumes Once permits). Not passing policy here avoids
    // double policy evaluation and prevents Workflow's pre-check (read_only under implicit-deny Cedar)
    // from suspending ordinary non-risky capability DAG steps.
    this.workflow = new WorkflowEngine({
      db: this.db,
      gateway: this.gateway,
      policy: undefined,
      events: this.events,
      eventBus: this.events,
      provider: this.provider,
      nodeId: this.nodeId,
      dataCore: this.data,
      defaultStepTimeoutMs: Number(this.config.workflow?.defaultStepTimeoutMs ?? 60_000),
      preflightRunner: (spec: any, runOpts?: any) => this.runWorkflowPreflight(spec, runOpts),
    } as any);
    this.workflow.setConnectivityStateProvider(() => {
      try { return this.connectivity.getState(); } catch { return undefined; }
    });
    try {
      this.bootRunningTaskIds = (this.db.raw.prepare("SELECT task_id FROM wf_tasks WHERE status = 'running'").all() as Array<{ task_id: string }>).map((r) => String(r.task_id));
    } catch { this.bootRunningTaskIds = []; }
    this.agent = new AgentCore({
      nodeId: this.nodeId,
      gateway: this.gateway,
      provider: this.provider,
      policy: this.policy,
      memory: this.memory,
      context: this.context,
      workflow: this.workflow,
      events: this.events,
      db: this.db,
      dataDir: path.join(this.dataDir, 'agent'),
    });
    this.routine = new RoutineCore({
      db: this.db,
      dataCore: this.data,
      events: this.events,
      workflow: this.workflow,
      gateway: this.gateway,
      quietHours: this.config.quietHours,
      proactiveEnabled: Boolean(this.config.proactiveEnabled ?? this.config.life?.proactiveEnabled ?? true),
      environmentProvider: () => ({
        userActiveNow: Date.now() - this.lastUserInputAt < 120_000,
        energyMode: (() => { try { return this.energy.getMode(); } catch { return undefined; } })(),
        connectivityMode: this.connectivity.getState().mode,
      }),
      onProactiveTrigger: (trigger: any) => {
        try {
          this.events.publish({ type: 'ai.pig.routine.proactive', source: 'pig/routine-core', data: trigger ?? {} });
        } catch { /* EventBus closed or payload invalid */ }
      },
      onReminder: async (info: any) => {
        // 纯提醒规则到点经 DisplayCore（内部再走 Life 免打扰/冷却抑制链）真实投递
        await this.display.sendNotification({
          title: info.title || 'PIG 日程提醒', body: info.body, category: 'schedule', urgency: info.urgency || 'normal',
        });
      },
    } as any);
    this.display = new DisplayCore({
      db: this.db,
      events: this.events,
      routine: this.routine,
      policy: this.policy,
    });
    this.connector = new ConnectorManager({
      nodeId: this.nodeId,
      policy: this.policy,
      vault: this.vault,
      gateway: this.gateway,
      events: this.events,
      db: this.db,
      connectorsDir: path.join(this.dataDir, 'connectors'),
      registerCapability: (capId: string, handler: any) => {
        this.registerConnectorGatewayCapability(capId, handler);
      },
    } as any);
    try {
      if (typeof createBuiltinConnectors === 'function') {
        const builtins = createBuiltinConnectors({ fileAllowedRoots: [this.dataDir, process.cwd()] }) || [];
        for (const mod of builtins) {
          try {
            this.connector.registerBuiltinConnector(mod);
          } catch (err) {
            this.logger.warn?.({ err }, 'builtin connector registration skipped');
          }
        }
      }
    } catch (err) {
      this.logger.warn?.({ err }, 'createBuiltinConnectors unavailable');
    }

    // 兜底确保所有已注册 connector 的 op（含 search）都进了能力网关（official_plugin）
    try {
      for (const d of (this.connector.listCapabilityDescriptors?.() || []) as any[]) {
        if (!this.capabilities.resolve(d.capabilityId, this.nodeId)) {
          const capId = d.capabilityId;
          this.registerConnectorGatewayCapability(capId, (input: any, ctx: any) => this.connector.executeOp(d.connectorId, d.opId, input, { ...ctx, policyEnforcedByGateway: true }));
        }
      }
    } catch { /* non-fatal */ }

    const EvolutionCtor: any = (EvolutionModule as any).EvolutionCore ?? EvolutionFallback;
    this.evolution = new EvolutionCtor({
      db: this.db,
      provider: this.provider,
      connectorManager: this.connector,
      policy: this.policy,
      memory: this.memory,
      shadowRun: createEvolutionShadowRunner(this),
      dataDir: path.join(this.dataDir, 'evolution'),
    });
    try {
      (this.connector as any).setOutcomeListener?.((info: any) => {
        if (info?.errorCode === 'CONNECTOR_NOT_FOUND') return;
        void Promise.resolve((this.evolution as any)?.recordConnectorOutcome?.(info)).catch(() => {});
      });
    } catch { /* non-fatal */ }

    this.modelStore = new ModelStore({ modelsDir: path.join(this.dataDir, 'models') });
    this.packageManager = new PackageManager({ unitsDir: path.join(this.dataDir, 'units') });
    this.preflight = new OfflinePreflight({
      energy: this.energy,
      modelStore: this.modelStore,
      dataCore: this.data,
      calc: this.calc,
      providerResolver: this.provider,
      capabilityRegistry: this.capabilities,
      packageManager: this.packageManager,
      gateway: this.gateway,
      pluginChecker: (name: string, version?: string) => {
        const pe = this.pluginEcosystem as any;
        const list = typeof pe?.listPlugins === 'function' ? pe.listPlugins() : (typeof pe?.listInstalled === 'function' ? pe.listInstalled() : []);
        const arr = Array.isArray(list) ? list : [];
        const hit = arr.find((p: any) => String(p?.id ?? p?.pluginId ?? p?.name) === name);
        return { found: Boolean(hit), installed: Boolean(hit), ...(version && hit?.version ? { version: String(hit.version), matches: String(hit.version) === version } : {}) };
      },
      // 预检平台自检仅检查 Node/平台运行时基线（不跑 adb/termux spawnSync 探测，避免离线预检被外部命令拖慢数十秒）；
      // 完整环境自检由 SetupCore.checkEnvironment（含 cedar/libc/vaultProtection）在 setup 路由独立提供。
      platformCheck: () => {
        const major = Number(String(process.versions.node || '0').split('.')[0]);
        return {
          ok: Number.isFinite(major) && major >= 24 && Boolean(process.platform && process.arch),
          detail: `node=${process.version} platform=${process.platform} arch=${process.arch}`,
        };
      },
      onPreflightPassed: (report: any, spec: any) => this.issuePreflightTaskPermit(report, spec),
      nodeId: this.nodeId,
    });

    this.setup = new SetupCore({ nodeId: this.nodeId, vault: this.vault });
    this.search = new SearchCore({ dataCore: this.data, memory: this.memory, connectorManager: this.connector });
    this.chat = new ChatCore({
      db: this.db,
      dataDir: path.join(this.dataDir, 'chat'),
      dataCore: this.data,
      events: this.events,
      provider: this.provider,
      memory: this.memory,
      // Wave 2 R2 ChatCore：接入 Context 与普通对话默认 dataFlow（普通外部云 LLM 对话不被 U-06 owned_nodes_only 误拒）
      context: this.context,
      dataFlow: this.config.dataFlow || undefined,
    } as any);
    try {
      (this.chat as any).setContext?.(this.context);
      if (!(this.chat as any).context) (this.chat as any).context = this.context;
      if (typeof (this.chat as any).setDataFlowDefault === 'function') {
        (this.chat as any).setDataFlowDefault(this.config.dataFlow || undefined);
      }
    } catch { /* 当前分支未实现 setter 时忽略 */ }
    this.analysis = new AnalysisCore({ provider: this.provider });
    this.memoryExtractor = new MemoryExtractor({ provider: this.provider, memory: this.memory, dataCore: this.data } as any);
    this.pet = new PetOrchestrator({ policy: this.policy });
    try {
      (this.pet as any).setVoiceHandlers?.({
        asr: async (audioBase64: string) => ({ text: await this.transcribeWav({ audioBase64 }) }),
        chat: async (text: string, opts?: any) => (await this.chat.chat({ text, ...(opts?.sessionId ? { threadId: opts.sessionId } : {}) } as any)).reply,
      });
    } catch { /* non-fatal */ }
    this.camera = new CameraManager({
      idleTimeoutMs: 120_000,
      dataCore: this.data,
      policy: this.policy,
      // Wave 2 R2 CameraManager 支持 events/display 事件汇（当前分支构造器忽略多余字段亦安全）
      events: this.events,
      display: this.display,
    } as any);
    try {
      (this.gateway as any).signRemoteRequest = (method: string, url: string, bodyObj: unknown) => {
        const u = new URL(url);
        // 仅对已 SAS 互信的对端附带签名头（未互信对端保持兼容，非 loopback 服务端仍强制要求签名）
        const bodyTarget = String((bodyObj as any)?.targetNodeId || '');
        const peers = (this.remote as any).getPeers?.() || [];
        const trusted = peers.find((p: any) => p.sasVerified && (
          (bodyTarget && p.nodeId === bodyTarget) ||
          (Array.isArray(p.endpoints) && p.endpoints.some((ep: any) => String(ep?.url || ep).includes(u.host)))
        ));
        if (!trusted && !(this.config as any).requireSignedRemote) return {};
        const pathname = u.pathname;
        return signRequestHeaders(this.remote, pathname, bodyObj, { method }) as unknown as Record<string, string>;
      };
    } catch { /* non-fatal */ }

    // Subprocess Unit Hosts (lazy fork on first execute; pre-started in start()).
    this.unitWrappersDir = path.join(this.dataDir, 'unit-wrappers');
    this.codeExecHost = new SubprocessUnitHost({
      unitId: 'code-exec',
      entryPath: path.join(this.unitWrappersDir, 'code-exec-runner.mjs'),
      capabilities: ['compute.code.exec'],
      requestTimeoutMs: 30_000,
      maxRestartsPerWindow: 5,
    });
    this.embeddingHost = new SubprocessUnitHost({
      unitId: 'embedding-bge',
      entryPath: path.join(this.unitWrappersDir, 'embedding-runner.mjs'),
      capabilities: ['ai.pig.embedding.embed'],
      requestTimeoutMs: 15_000,
      maxRestartsPerWindow: 5,
    });
    // 缺少指定模型的 Unit 时，让调用方回退到关键词检索，避免把哈希向量写入该模型的索引。
    this.selectedEmbeddingHost = useTransformersEmbed ? this.transformersEmbeddingHost : this.embeddingHost;
    this.echoHost = new SubprocessUnitHost({
      unitId: 'echo-unit',
      entryPath: path.join(this.unitWrappersDir, 'echo-runner.mjs'),
      capabilities: ['unit.echo'],
      requestTimeoutMs: 15_000,
      maxRestartsPerWindow: 5,
    });
    this.unitHosts.push(this.codeExecHost, this.embeddingHost, this.echoHost);
    this.unitHostMap['code-exec'] = this.codeExecHost;
    this.unitHostMap['embedding-bge'] = this.embeddingHost;
    this.unitHostMap['echo-unit'] = this.echoHost;

    // 真实本地 Paraformer ASR（sherpa-onnx 原生 ONNX，隔离子进程；仅当模型与原生库都在本机时才挂载）
    const asrModelDir = asrResolvedDir;
    const sherpaPkgDir = String(asrCfg.sherpaDir || path.join(repoRoot, '.poc-cache', 'sherpa-runtime', 'node_modules', 'sherpa-onnx-node'));
    let sherpaMain = '';
    try {
      if (fs.existsSync(path.join(sherpaPkgDir, 'package.json'))) {
        sherpaMain = createRequire(path.join(sherpaPkgDir, 'package.json')).resolve('sherpa-onnx-node');
      }
    } catch { sherpaMain = ''; }
    const asrEntryUrl = sherpaMain && fs.existsSync(path.join(asrModelDir, 'model.int8.onnx'))
      ? resolveUnitEntryUrl('asr') : undefined;
    if (asrEntryUrl) {
      const wrapperPath = path.join(this.unitWrappersDir, 'asr-sherpa-runner.mjs');
      fs.mkdirSync(this.unitWrappersDir, { recursive: true });
      fs.writeFileSync(wrapperPath, [
        `import { AsrParaformerUnit } from ${JSON.stringify(asrEntryUrl)};`,
        'let unit = null;',
        'export async function run(input, ctx) {',
        '  if (!unit) unit = new AsrParaformerUnit({ backend: "sherpa", numThreads: 2 });',
        '  return unit.run({ ...input, backend: "sherpa" }, { modelDir: ctx?.modelDir || input?.modelDir, signal: ctx?.signal });',
        '}',
      ].join('\n'), 'utf8');
      this.asrUnitHost = new SubprocessUnitHost({
        unitId: 'asr-paraformer-real-onnx',
        entryPath: wrapperPath,
        modelDir: asrModelDir,
        capabilities: ['ai.pig.asr.transcribe'],
        requestTimeoutMs: 120_000,
        env: { PIG_SHERPA_MODULE_PATH: pathToFileURL(sherpaMain).href },
      });
      this.unitHosts.push(this.asrUnitHost);
    }
    // Policy 撤销/急停 -> EventBus 与 Workflow 取消；远端吊销经 EventBus 回流本地吊销表（防重播死循环）。
    this.policyEventsUnsub = wirePolicyEventsAndRemoteRevocation(this);
    this.connectivityUnsub = this.connectivity.onChange((s) => this.handleConnectivityChange(s));
    try { (this.provider as any).setConnectivityProvider?.(this.connectivity); } catch { /* ignore */ }
    this.contextSituationUnsub = this.events.subscribe('ai.pig.context.live_situation', (ev: any) => {
      try {
        const origin = String(ev?.data?.originNodeId || ev?.source || '');
        if (!origin || origin === this.nodeId || String(ev?.source || '') === this.nodeId) return;
        const items = Array.isArray(ev?.data?.items) ? ev.data.items : (Array.isArray(ev?.data) ? ev.data : []);
        if (items.length === 0) return;
        this.ingestingRemoteSituation = true;
        try { this.context.reportEnvironment(items as any, { nodeId: origin }); } finally { this.ingestingRemoteSituation = false; }
      } catch { /* ignore malformed remote situation */ }
    }) || undefined;

    this.initializeEcosystemServices();
  }

  private writeUnitWrappers(): void {
    fs.mkdirSync(this.unitWrappersDir, { recursive: true });
    fs.writeFileSync(path.join(this.unitWrappersDir, 'code-exec-runner.mjs'), CODE_EXEC_RUNNER_MJS, 'utf8');
    fs.writeFileSync(path.join(this.unitWrappersDir, 'embedding-runner.mjs'), EMBEDDING_RUNNER_MJS, 'utf8');
    fs.writeFileSync(path.join(this.unitWrappersDir, 'echo-runner.mjs'), ECHO_RUNNER_MJS, 'utf8');
  }

  private initializeEcosystemServices(): void {
    // ---- 生态、Core 可视化/配置与移动鉴权服务（Lead 集成） ----
    this.mobileAuth = new MobileAuthService({ db: this.db, nodeId: this.nodeId, dataDir: this.dataDir });
    this.coreConfig = new CoreConfigService({ dataDir: this.dataDir, runtime: this });
    this.coreInspector = new CoreInspector({ runtime: this });
    const transcribeBridge = async (wavOrObj: any): Promise<string> => {
      let inp: any = {};
      if (typeof wavOrObj === 'string') {
        if (wavOrObj.startsWith('data:audio')) inp.audioBase64 = wavOrObj.replace(/^data:audio\/[^;]+;base64,/, '');
        else if (!wavOrObj.includes('\\') && !wavOrObj.includes('/') && !fs.existsSync(wavOrObj) && wavOrObj.length > 64) inp.audioBase64 = wavOrObj;
        else inp.wavPath = wavOrObj;
      } else if (Buffer.isBuffer(wavOrObj)) inp.audioBase64 = wavOrObj.toString('base64');
      else inp = wavOrObj || {};
      return this.transcribeWav(inp);
    };
    this.pluginEcosystem = new PluginEcosystemManager({
      dataDir: this.dataDir,
      nodeId: this.nodeId,
      vault: this.vault,
      capabilities: this.capabilities,
      gateway: this.gateway,
      bundledDir: resolveBundledPluginsDir(),
      runtimeServices: {
        dataCore: this.data,
        memory: this.memory,
        provider: this.provider,
        chat: this.chat,
        gateway: this.gateway,
        workflow: this.workflow,
        routine: this.routine,
        vault: this.vault,
        policy: this.policy,
        transcribeWav: transcribeBridge,
        asrTranscribe: transcribeBridge,
        ttsSynthesize: (text: string) => this.synthesizeTtsWav(text),
      },
    });
    this.scenarioBridge = new ScenarioBridgeEngine({ runtime: this, pluginEcosystem: this.pluginEcosystem, bundledPluginsDir: resolveBundledPluginsDir() });
  }



  /** Register a cross-platform TTS provider (or modelRef shared model backend). Registered providers take priority over built-in SAPI. */
  registerTtsProvider(provider: TtsProvider, opts?: { makeDefault?: boolean }): void {
    this.ttsRegistry.register(provider, opts);
  }

  unregisterTtsProvider(id: string): void {
    this.ttsRegistry.unregister(id);
  }

  listTtsProviders(): Array<{ id: string; isDefault: boolean }> {
    return this.ttsRegistry.list();
  }

  /** Bind a TTS provider backed by a shared model reference resolved via loader (e.g. models.get). */
  registerModelTtsProvider(opts: {
    modelRef: string;
    providerId?: string;
    makeDefault?: boolean;
    loader?: (modelRef: string) => Promise<any>;
  }): void {
    const loadModel = opts.loader ?? (async (ref: string) => (this.pluginEcosystem as any)?.models?.get?.(ref));
    const id = opts.providerId || `model-tts:${opts.modelRef}`;
    this.ttsRegistry.register({
      id,
      synthesize: async (text, synthOpts) => {
        if (!loadModel) return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'model_loader_unavailable' };
        const model = await loadModel(opts.modelRef);
        if (!model || typeof model.synthesize !== 'function') {
          return { audioBase64: null, format: 'wav', ttsUnavailable: true, reason: `model_${opts.modelRef}_has_no_synthesize` };
        }
        const out = await model.synthesize(text, synthOpts);
        return { audioBase64: out?.audioBase64 ?? null, format: 'wav', engine: out?.engine || id, ...(out?.ttsUnavailable ? { ttsUnavailable: true, reason: out.reason } : {}) };
      },
    }, { makeDefault: opts.makeDefault });
  }

  /** TTS synthesis: explicit registered TtsProviders first (chunked, no silent truncation); fallback to Windows SAPI (also chunked) or honest ttsUnavailable. */
  synthesizeTtsWav(text: string, voiceRegex = 'Chinese|Huihui|Yaoyao|zh-CN'): Promise<TtsSynthesisResult> {
    const clean = String(text || '').replace(/[*#`~>\[\]]/g, '').trim();
    if (!clean) return Promise.resolve({ audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'non_windows_or_empty' });
    if (this.ttsRegistry.hasProvider()) {
      return this.ttsRegistry.synthesize(clean, { voiceRegex });
    }
    if (process.platform === 'win32') {
      return synthesizeViaProvider(createWindowsSapiTtsProvider(this.dataDir), clean, voiceRegex, 500);
    }
    return Promise.resolve({ audioBase64: null, format: 'wav', ttsUnavailable: true, reason: 'non_windows_or_empty' });
  }

  /** T-14: locally revoke a token with issuer Ed25519 signature and gossip to SAS-trusted peers (bidirectional anti-entropy). */
  async revokeTokenAndGossip(input: {
    token?: import('@pig/policy').CapabilityToken;
    tokenFingerprint?: string;
    tokenIssuerPubKey?: string;
    subjectFingerprints?: string[];
    reason?: string;
    targetNodeIds?: string[];
    broadcast?: boolean;
  }): Promise<{
    records: import('@pig/policy').SignedRevocationRecord[];
    broadcastAllowed: boolean;
    reason?: string;
    localRevoke: Record<string, unknown>;
    delivered: Array<{ nodeId: string; endpoint: string; ok: boolean; status?: number; peerAccepted?: number; error?: string }>;
  }> {
    return revokeTokenAndGossipOnRuntime(this, input);
  }

  /** Retry pending revocation gossip outbox entries (persisted across restarts). */
  async flushRevocationOutbox(opts?: { timeoutMs?: number; force?: boolean }): Promise<{ duePeers: number; deliveredPeers: number; remaining: number }> {
    return flushRevocationOutbox(this, opts);
  }

  private mcpExternalManager?: McpExternalServerManager;

  /** F-07: connect/disconnect external MCP servers into CapabilityRegistry so all calls pass CapabilityGateway/Policy. */
  getMcpExternalManager(): McpExternalServerManager {
    if (!this.mcpExternalManager) this.mcpExternalManager = new McpExternalServerManager(this);
    return this.mcpExternalManager;
  }

  async connectExternalMcpServer(cfg: ExternalMcpServerConnectConfig): Promise<ExternalMcpConnectionInfo> {
    return this.getMcpExternalManager().connectServer(cfg);
  }

  async disconnectExternalMcpServer(serverId: string): Promise<boolean> {
    return this.getMcpExternalManager().disconnectServer(serverId);
  }

  private browserTabBridgeManager?: BrowserTabBridgeManager;
  private accountBindingRegistry?: AccountBindingRegistry;
  private otlpExporter?: OtlpTraceExporter;
  private otlpExporterDetach?: () => void;
  private lastOtlpStats?: ReturnType<OtlpTraceExporter['stats']>;
  private displayPeerRelayOutbox?: DisplayPeerRelayOutbox;

  getBrowserTabBridgeManager(): BrowserTabBridgeManager {
    if (!this.browserTabBridgeManager) this.browserTabBridgeManager = new BrowserTabBridgeManager(this);
    return this.browserTabBridgeManager;
  }

  getBrowserTabBridge(): import('@pig/adapter-browser-tab-bridge').BrowserTabBridgeHost | undefined {
    return this.browserTabBridgeManager?.getHost();
  }

  async startBrowserTabBridge(cfg: BrowserTabBridgeStartConfig): Promise<BrowserTabBridgeStatus> {
    return this.getBrowserTabBridgeManager().start(cfg);
  }

  /**
   * Explicit re-extraction of pending_edges memories using real provider.complete (or caller-injected extractFn).
   * Requires non-empty approvedBy; skips sensitivity='restricted' items; never fabricates triples (normalizeEdge validates).
   */
  async reextractPendingMemoryEdges(opts?: {
    namespace?: string;
    limit?: number;
    approvedBy?: string;
    caller?: unknown;
    extractFn?: (item: Record<string, unknown>) => Promise<Record<string, unknown> | null> | Record<string, unknown> | null;
  }): Promise<Record<string, unknown>> {
    const approvedBy = typeof opts?.approvedBy === 'string' ? opts.approvedBy.trim() : '';
    if (!approvedBy) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'reextractPendingMemoryEdges requires non-empty approvedBy', { retryable: false });
    }
    let extractFn: (item: any) => Promise<any>;
    if (typeof opts?.extractFn === 'function') {
      extractFn = opts.extractFn as (item: any) => Promise<any>;
    } else {
      const systemPrompt =
        '你是严格的关系三元组抽取器。只从给定原文中抽取明确陈述、可确信的单个关系三元组。' +
        '若原文没有明确可靠的关系或不确定，只输出 {"none": true}。' +
        '允许的 predicate 仅限以下枚举（大写）：' + CORE_PREDICATES.join(', ') + '。' +
        '输出且仅输出 JSON 对象：{"predicate":"...","objectLiteral":"..."} 或 {"predicate":"...","objectEntityId":"..."}，无可靠关系时输出 {"none":true}。禁止编造。';
      extractFn = async (item: any) => {
        if (!this.provider || typeof (this.provider as any).complete !== 'function') {
          throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'no model provider available for pending_edges re-extraction', { retryable: false });
        }
        const res: any = await (this.provider as any).complete({
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: String(item?.body ?? '').slice(0, 2000) },
          ],
          maxTokens: 300,
          temperature: 0,
        });
        const raw = typeof res === 'string' ? res : String(res?.content ?? res?.text ?? '');
        let cleaned = raw.trim();
        const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
        if (fence) cleaned = fence[1]!.trim();
        const first = cleaned.indexOf('{');
        const last = cleaned.lastIndexOf('}');
        if (first < 0 || last <= first) return null;
        let parsed: any;
        try { parsed = JSON.parse(cleaned.slice(first, last + 1)); } catch { return null; }
        if (!parsed || typeof parsed !== 'object' || parsed.none === true) return null;
        if (typeof parsed.predicate !== 'string' || !parsed.predicate.trim()) return null;
        return {
          predicate: parsed.predicate.trim(),
          ...(parsed.objectEntityId !== undefined && parsed.objectEntityId !== null && String(parsed.objectEntityId).trim() ? { objectEntityId: String(parsed.objectEntityId).trim() } : {}),
          ...(parsed.objectLiteral !== undefined && parsed.objectLiteral !== null && String(parsed.objectLiteral).trim() ? { objectLiteral: String(parsed.objectLiteral).trim() } : {}),
          ...(parsed.objectEntityType ? { objectEntityType: String(parsed.objectEntityType) } : {}),
        };
      };
    }

    const summary = await this.memory.reextractPendingEdges(extractFn as any, {
      ...(opts?.namespace ? { namespace: opts.namespace } : {}),
      ...(opts?.limit !== undefined ? { limit: opts.limit } : {}),
      // Never send restricted memory bodies to external LLM providers; also skip caller namespaces lacking write ACL
      skip: (item: any) => {
        if (item?.sensitivity === 'restricted') return true;
        if (opts?.caller !== undefined) {
          try {
            const principal = extractCallerPrincipal(opts.caller, 'local-user');
            const ns = String(item?.scopeNamespace || item?.namespace || 'personal');
            if (!this.policy.checkAccess(principal, ns, item?.memoryId ?? null, 'write')) return true;
          } catch { return true; }
        }
        return false;
      },
    });
    return {
      ok: true,
      approvedBy,
      sourceMode: typeof opts?.extractFn === 'function' ? 'caller_extract_fn' : 'provider_llm_strict_json',
      ...summary,
    };
  }

  /** Shared AccountBinding metadata registry backed by runtime SQLite and CredentialVault (never stores plaintext secrets). */
  /** Outbound signed relay of a Display document op to a peer Node (peer must trust this node Ed25519 key). */
  async relayDisplayDocumentToPeer(
    peerBaseUrl: string,
    action: DisplayDocumentRelayAction | string,
    body: Record<string, unknown>,
    opts?: DisplayPeerRelayOptions,
  ) {
    return relayDisplayDocumentToPeer({ remote: this.remote, fetchFn: opts?.fetchFn }, peerBaseUrl, action, body, opts);
  }
  /** Persistent SQLite outbox for explicit Display peer relay tasks (manual flush only, no background auto timer). */
  getDisplayPeerRelayOutbox(): DisplayPeerRelayOutbox {
    if (!this.displayPeerRelayOutbox) {
      this.displayPeerRelayOutbox = new DisplayPeerRelayOutbox({
        db: this.db,
        send: (peerBaseUrl, action, body, opts) =>
          this.relayDisplayDocumentToPeer(peerBaseUrl, action, body, { allowInsecureHttp: opts.allowInsecureHttp }),
      });
    }
    return this.displayPeerRelayOutbox;
  }

  getOtlpTraceExporterStatus(): { active: boolean; stats: ReturnType<OtlpTraceExporter['stats']> | null } {
    return {
      active: Boolean(this.otlpExporter && !this.otlpExporter.stats().closed),
      stats: this.otlpExporter ? this.otlpExporter.stats() : (this.lastOtlpStats ?? null),
    };
  }

  /** Explicit opt-in start of OTLP export: requires enabled:true and non-empty approvedBy. Validates config BEFORE replacing any active exporter. */
  async startOtlpTraceExporter(
    opts: OtlpTraceExporterOptions & { pattern?: string; approvedBy?: string },
  ): Promise<{ active: boolean; stats: ReturnType<OtlpTraceExporter['stats']> | null }> {
    const approvedBy = typeof opts?.approvedBy === 'string' ? opts.approvedBy.trim() : '';
    if (!approvedBy) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'startOtlpTraceExporter requires non-empty approvedBy for outbound trace export', { retryable: false });
    }
    if (opts.enabled !== true) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'startOtlpTraceExporter requires explicit enabled: true (default stays OFF)', { retryable: false });
    }
    const next = new OtlpTraceExporter({ ...opts, enabled: true });
    const pattern = typeof opts.pattern === 'string' && opts.pattern ? opts.pattern : 'ai.pig.*';
    if (this.otlpExporter) {
      await this.stopOtlpTraceExporter();
    }
    this.otlpExporter = next;
    this.otlpExporterDetach = next.attachEventBus(this.events, pattern);
    next.start();
    this.lastOtlpStats = undefined;
    try {
      this.events?.publish?.({ type: 'ai.pig.observability.otlp.started', source: this.nodeId, data: { endpoint: next.endpoint, approvedBy } });
    } catch { /* ignore audit event publish failure */ }
    return this.getOtlpTraceExporterStatus();
  }

  async stopOtlpTraceExporter(): Promise<{ active: boolean; stats: ReturnType<OtlpTraceExporter['stats']> | null }> {
    const exp = this.otlpExporter;
    if (exp) {
      try { this.otlpExporterDetach?.(); } catch { /* ignore */ }
      this.otlpExporterDetach = undefined;
      try { await exp.close(); } catch { /* ignore */ }
      this.lastOtlpStats = exp.stats();
      this.otlpExporter = undefined;
      try {
        this.events?.publish?.({ type: 'ai.pig.observability.otlp.stopped', source: this.nodeId, data: { exportedSpans: this.lastOtlpStats.exportedSpans } });
      } catch { /* ignore */ }
    }
    return this.getOtlpTraceExporterStatus();
  }

  getAccountBindingRegistry(): AccountBindingRegistry {
    if (!this.accountBindingRegistry) {
      this.accountBindingRegistry = new AccountBindingRegistry({ db: this.db, vault: this.vault });
    }
    return this.accountBindingRegistry;
  }

  /** Resolve opt-in autoStart seed: explicit config.browserTabBridge > <dataDir>/pig.config.json browserTabBridge. Default null (never auto-start). */
  private resolveBrowserTabBridgeAutoStart(): BrowserTabBridgeStartConfig | null {
    if (this.config && this.config.browserTabBridge !== undefined) {
      return resolveBrowserTabBridgeAutoStartConfig(this.config.browserTabBridge);
    }
    try {
      const cfgPath = path.join(this.dataDir, 'pig.config.json');
      if (!fs.existsSync(cfgPath)) return null;
      const parsed = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown> | null;
      return resolveBrowserTabBridgeAutoStartConfig(parsed?.browserTabBridge);
    } catch (err) {
      if (err instanceof PigException) throw err;
      throw new PigException('PIG_INVALID_ARGUMENT', `Invalid browserTabBridge section in pig.config.json: ${(err as Error)?.message || String(err)}`, { retryable: false });
    }
  }

  private deploymentPolicyCache?: DeploymentPolicy;

  getDeploymentPolicy(): DeploymentPolicy {
    if (this.deploymentPolicyCache) return this.deploymentPolicyCache;
    this.db.raw.exec('CREATE TABLE IF NOT EXISTS deployment_policy_meta (id INTEGER PRIMARY KEY CHECK (id = 1), policy_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
    const row = this.db.raw.prepare('SELECT policy_json FROM deployment_policy_meta WHERE id = 1').get() as { policy_json?: string } | undefined;
    if (row?.policy_json) {
      // Explicit runtime setDeploymentPolicy persisted in SQLite takes precedence over initial config-file seed.
      this.deploymentPolicyCache = resolveDeploymentPolicy(JSON.parse(row.policy_json));
      return this.deploymentPolicyCache;
    }
    // Seed from <dataDir>/pig.config.json deployment section (written by SetupCore): explicit deployment.policy wins,
    // otherwise plain deployment { mode?, reservePercent?, allowNetworkAutoInstall?, dataReplicaCount? } fields map onto template.
    try {
      const cfgPath = path.join(this.dataDir, 'pig.config.json');
      if (fs.existsSync(cfgPath)) {
        const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8')) as Record<string, unknown>;
        const dep = cfg.deployment && typeof cfg.deployment === 'object' && !Array.isArray(cfg.deployment)
          ? cfg.deployment as Record<string, unknown>
          : undefined;
        if (dep) {
          let policy: DeploymentPolicy;
          if (dep.policy !== undefined) {
            policy = resolveDeploymentPolicy(dep.policy); // invalid config policy throws PIG_INVALID_ARGUMENT (fail-loud, never silently ignored)
          } else {
            const seed: Record<string, unknown> = { mode: typeof dep.mode === 'string' ? dep.mode : 'standalone' };
            if (typeof dep.allowNetworkAutoInstall === 'boolean') seed.allowNetworkAutoInstall = dep.allowNetworkAutoInstall;
            if (dep.dataReplicaCount !== undefined) seed.dataReplicaCount = dep.dataReplicaCount;
            const reserveVal = dep.reservePercent !== undefined ? dep.reservePercent : dep.reserve;
            if (reserveVal !== undefined) seed.energyPolicy = { reservePercent: reserveVal };
            policy = resolveDeploymentPolicy(seed);
          }
          this.energy.reservePercent = policy.energyPolicy.reservePercent;
          this.deploymentPolicyCache = policy;
          return policy;
        }
      }
    } catch (err: unknown) {
      if ((err as { code?: string })?.code === 'PIG_INVALID_ARGUMENT') throw err;
      // Malformed JSON file -> fall back to conservative default rather than crash unrelated routes
    }
    this.deploymentPolicyCache = getDefaultDeploymentPolicy('standalone');
    return this.deploymentPolicyCache;
  }

  /**
   * Preview (dryRun default true) or apply policy.dataReplicaCount into DataCore namespace storage policies.
   * Non-dry apply requires approvedBy AND explicit non-empty namespaces array (never mass-rewrites all namespaces).
   * Note: replicaCount sets DataCore desiredReplicaCount target, NOT a background cross-node blob puller by itself.
   */
  applyDataReplicaPolicy(opts?: { namespaces?: string[]; dryRun?: boolean; approvedBy?: string }): Record<string, any> {
    const policy = this.getDeploymentPolicy();
    const dryRun = opts?.dryRun !== false;
    const approvedBy = typeof opts?.approvedBy === 'string' ? opts.approvedBy.trim() : '';

    let targetNamespaces: string[];
    if (opts?.namespaces !== undefined) {
      if (!Array.isArray(opts.namespaces) || opts.namespaces.length === 0 || opts.namespaces.length > 50 || opts.namespaces.some((n) => typeof n !== 'string' || !n.trim())) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'namespaces must be a non-empty string array of length 1..50 when provided', { retryable: false });
      }
      targetNamespaces = [...new Set(opts.namespaces.map((n) => n.trim()))];
    } else {
      if (!dryRun) {
        throw new PigException('PIG_INVALID_ARGUMENT', 'non-dry applyDataReplicaPolicy requires explicit non-empty namespaces array (refuses to rewrite all namespaces implicitly)', { retryable: false });
      }
      targetNamespaces = (this.data.listNamespaces() as string[]).slice(0, 100);
    }

    if (!dryRun && !approvedBy) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'applyDataReplicaPolicy with dryRun=false requires explicit non-empty approvedBy', { retryable: false });
    }

    const existingSet = new Set(this.data.listNamespaces() as string[]);
    const readCurCount = (ns: string): number | null => {
      if (!existingSet.has(ns)) return null;
      const cur = this.data.getNamespaceStoragePolicy(ns) as { replicaCount?: unknown };
      return typeof cur?.replicaCount === 'number' ? cur.replicaCount : null;
    };
    const plan = planNamespaceReplicaPolicies(
      policy.dataReplicaCount,
      targetNamespaces.map((ns) => ({ namespace: ns, exists: existingSet.has(ns), currentNsReplicaCount: readCurCount(ns) })),
    );

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        targetReplicaCount: policy.dataReplicaCount,
        plan,
        applied: [],
        summary: {
          plannedCount: plan.length,
          alreadyMatches: plan.filter((p) => p.plannedAction === 'already_matches').length,
        },
      };
    }

    const applied = targetNamespaces.map((ns) => {
      const beforeReplicaCount = readCurCount(ns);
      this.data.setNamespaceStoragePolicy(ns, { replicaCount: policy.dataReplicaCount });
      const after = this.data.getNamespaceStoragePolicy(ns) as { replicaCount?: number };
      const afterReplicaCount = typeof after.replicaCount === 'number' ? after.replicaCount : null;
      return {
        namespace: ns,
        beforeReplicaCount,
        afterReplicaCount,
        matchesTarget: afterReplicaCount === policy.dataReplicaCount,
        applied: true,
      };
    });
    return {
      ok: true,
      dryRun: false,
      approvedBy,
      targetReplicaCount: policy.dataReplicaCount,
      plan,
      applied,
      summary: {
        appliedCount: applied.filter((a) => a.matchesTarget).length,
        failedCount: applied.filter((a) => !a.matchesTarget).length,
      },
    };
  }

  /** Probe local ModelStore completeness (isInstalled checks lock + required files) for policy defaultModelIds. */
  probeDeploymentModelPresence(modelIds?: string[]): {
    presentModelIds: string[];
    details: Array<{ modelId: string; catalogKeys: string[]; installedCatalogKeys: string[]; present: boolean }>;
  } {
    const catalogKeys = this.modelStore.listCatalog().map((c) => String(c.modelKey));
    const list = modelIds ?? this.getDeploymentPolicy().defaultModelIds;
    const details: Array<{ modelId: string; catalogKeys: string[]; installedCatalogKeys: string[]; present: boolean }> = [];
    for (const modelId of list.map(String)) {
      const mapped = mapDeploymentModelIdToCatalogKeys(modelId, catalogKeys);
      const installedCatalogKeys = mapped.filter((k) => { try { return this.modelStore.isInstalled(k); } catch { return false; } });
      details.push({ modelId, catalogKeys: mapped, installedCatalogKeys, present: installedCatalogKeys.length > 0 });
    }
    return {
      presentModelIds: details.filter((d) => d.present).map((d) => d.modelId),
      details,
    };
  }

  /** Probe Unit hosts actually configured in this runtime (host presence, distinct from model weights). */
  probeRuntimeUnitPresence(): string[] {
    const hostIds = new Set<string>([
      ...Object.keys(this.unitHostMap || {}),
      ...this.unitHosts.map((h) => String(h.unitId)),
    ]);
    const out = new Set<string>(hostIds);
    if (hostIds.has('code-exec')) out.add('@pig/unit-code-exec');
    if (hostIds.has('embedding-bge') || hostIds.has('embedding-bge-transformers')) out.add('@pig/unit-embedding-bge');
    if (hostIds.has('asr-paraformer') || hostIds.has('asr-paraformer-real-onnx') || this.unitHostMap['asr-paraformer']) out.add('@pig/unit-asr-paraformer');
    if (hostIds.has('power-pc') || this.unitHostMap['power-pc']) out.add('@pig/unit-power-pc');
    if (hostIds.has('ocr-contract') || this.unitHostMap['ocr-contract']) out.add('@pig/unit-ocr-contract');
    return [...out];
  }

  async applyDeploymentPolicy(opts?: {
    dryRun?: boolean;
    approvedBy?: string;
    candidatePluginIds?: string[];
    presentModelIds?: string[];
    presentUnitIds?: string[];
  }): Promise<Record<string, unknown>> {
    const dryRun = opts?.dryRun !== false; // default TRUE: preview only, zero side effects
    const approvedBy = typeof opts?.approvedBy === 'string' ? opts.approvedBy.trim() : '';
    if (!dryRun && !approvedBy) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'applyDeploymentPolicy with dryRun=false requires explicit non-empty approvedBy identity for audit', { retryable: false });
    }
    const policy = this.getDeploymentPolicy();
    const modelProbe = Array.isArray(opts?.presentModelIds)
      ? { presentModelIds: opts!.presentModelIds!, details: null }
      : this.probeDeploymentModelPresence(policy.defaultModelIds);
    const modelProbeSource = Array.isArray(opts?.presentModelIds) ? 'caller_supplied' : 'model_store_isInstalled';
    const unitPresent = Array.isArray(opts?.presentUnitIds) ? opts!.presentUnitIds! : this.probeRuntimeUnitPresence();
    const unitProbeSource = Array.isArray(opts?.presentUnitIds) ? 'caller_supplied' : 'runtime_unit_hosts';
    const plan = planDeploymentActions(policy, {
      ...(Array.isArray(opts?.candidatePluginIds) ? { candidatePluginIds: opts.candidatePluginIds } : {}),
      presentModelIds: modelProbe.presentModelIds,
      presentUnitIds: unitPresent,
    });
    const results: Array<Record<string, unknown>> = [];

    for (const item of plan.plugins) {
      if (!item.permittedByPolicy) {
        results.push({ pluginId: item.pluginId, status: 'skipped_denied_by_policy', ok: true, applied: false, enabled: false, reason: item.reason });
        continue;
      }
      if (dryRun) {
        results.push({ pluginId: item.pluginId, status: 'planned_bundled_ensure_enabled', ok: true, applied: false, enabled: false });
        continue;
      }
      try {
        const r = await (this.pluginEcosystem as any).ensureEnabled(item.pluginId, { approvedBy });
        const enabledOk = r?.ok === true && r?.enabled === true;
        results.push({
          pluginId: item.pluginId,
          status: enabledOk ? 'enabled' : 'ensure_failed',
          ok: r?.ok === true,
          applied: enabledOk,
          enabled: r?.enabled === true,
          ...(r?.error !== undefined ? { error: String(r.error) } : {}),
        });
      } catch (err: unknown) {
        results.push({
          pluginId: item.pluginId, status: 'ensure_error', ok: false, applied: false, enabled: false,
          error: String((err as Error)?.message || err).slice(0, 200),
        });
      }
    }

    const summary = {
      plannedEnable: results.filter((r) => r.status === 'planned_bundled_ensure_enabled').length,
      skippedDenied: results.filter((r) => r.status === 'skipped_denied_by_policy').length,
      appliedOk: results.filter((r) => r.applied === true).length,
      appliedFailed: results.filter((r) => r.status === 'ensure_failed' || r.status === 'ensure_error').length,
    };
    // Unit plan is reported explicitly and NEVER executed (no unit package auto-download, no fake applied=true).
    const unitResults = plan.units.map((u) => ({
      unitId: u.unitId,
      plannedAction: u.plannedAction,
      present: u.present,
      permittedByPolicy: u.permittedByPolicy,
      status: u.plannedAction === 'already_present_noop' ? 'already_present_not_applied' : u.plannedAction,
      applied: false,
      enabled: false,
      reason: u.reason,
    }));
    const unitSummary = {
      total: unitResults.length,
      alreadyPresent: plan.units.filter((u) => u.plannedAction === 'already_present_noop').length,
      bundledConfigPlanned: plan.units.filter((u) => u.plannedAction === 'plan_local_bundled_unit_config').length,
      externalInstallPlannedNotExecuted: plan.units.filter((u) => u.plannedAction === 'plan_external_unit_install').length,
      skippedDeniedExternal: plan.units.filter((u) => u.plannedAction === 'skip_denied_by_policy').length,
      applied: 0,
    };
    return {
      ok: true,
      dryRun,
      mode: policy.mode,
      plan,
      results,
      summary,
      unitResults,
      unitSummary,
      dataReplicaPlan: this.applyDataReplicaPolicy({ dryRun: true }).plan,
      localPresenceProbe: { modelSource: modelProbeSource, unitSource: unitProbeSource, modelDetails: modelProbe.details },
      unitApplyNote: 'defaultUnitIds are reported in plan/unitResults only; applyDeploymentPolicy never downloads external unit packages or auto-starts unconfigured Unit hosts.',
    };
  }

  /** Score compute placement candidates using DeploymentPolicy.energyPolicy (preferLocalCompute / minBatteryPercentForCompute). Read-only. */
  async scoreDeploymentPlacement(req: Record<string, unknown> & { capabilityId: string }): Promise<Record<string, unknown>> {
    const ep = this.getDeploymentPolicy().energyPolicy;
    const body = { ...(req || {}) } as Record<string, unknown>;
    const placement = await this.calc.scorePlacement({
      ...body,
      preferLocalCompute: typeof body.preferLocalCompute === 'boolean' ? body.preferLocalCompute : ep.preferLocalCompute,
      minBatteryPercentForCompute: typeof body.minBatteryPercentForCompute === 'number' ? body.minBatteryPercentForCompute : ep.minBatteryPercentForCompute,
    } as any);
    return {
      ok: placement.ok,
      placement,
      appliedEnergyPolicy: {
        preferLocalCompute: ep.preferLocalCompute,
        minBatteryPercentForCompute: ep.minBatteryPercentForCompute,
      },
    };
  }

  setDeploymentPolicy(input: unknown): DeploymentPolicy {
    // Validate all invariants BEFORE any DB write or EnergyCore mutation (no partial apply on failure).
    const policy = resolveDeploymentPolicy(input);
    this.db.raw.exec('CREATE TABLE IF NOT EXISTS deployment_policy_meta (id INTEGER PRIMARY KEY CHECK (id = 1), policy_json TEXT NOT NULL, updated_at TEXT NOT NULL)');
    this.db.raw.prepare(
      'INSERT INTO deployment_policy_meta (id, policy_json, updated_at) VALUES (1, ?, ?) ON CONFLICT(id) DO UPDATE SET policy_json = excluded.policy_json, updated_at = excluded.updated_at',
    ).run(JSON.stringify(policy), new Date().toISOString());
    this.energy.reservePercent = policy.energyPolicy.reservePercent;
    this.deploymentPolicyCache = policy;
    return policy;
  }

  private energyAutonomyController?: EnergyAutonomyController;

  startEnergyAutonomy(opts?: EnergyAutonomyOptions): EnergyAutonomyController {
    if (this.energyAutonomyController) this.energyAutonomyController.stop();
    this.energyAutonomyController = new EnergyAutonomyController(this, opts || {});
    this.energyAutonomyController.start();
    return this.energyAutonomyController;
  }

  getEnergyAutonomyController(): EnergyAutonomyController {
    if (!this.energyAutonomyController) {
      this.energyAutonomyController = new EnergyAutonomyController(this, { subscribeSnapshots: false });
      this.energyAutonomyController.start();
    }
    return this.energyAutonomyController;
  }

  stopEnergyAutonomy(): boolean {
    const had = Boolean(this.energyAutonomyController);
    try { this.energyAutonomyController?.stop(); } catch { /* ignore */ }
    this.energyAutonomyController = undefined;
    return had;
  }

  getEnergyAutonomyStatus(): Record<string, unknown> {
    if (!this.energyAutonomyController) {
      return {
        enabled: false, running: false, level: 0, kind: 'disabled', inDeficit: false,
        stepEnteredAtMs: 0, nextStepAtMs: null, plugInDeadlineMs: null,
        extraReservePercent: this.energy.getAutonomyExtraReservePercent(),
        maxConcurrentStepsCap: this.energy.getAutonomyMaxConcurrentSteps(),
        hardPauseActive: this.energy.getAutonomyHardPause(),
        deferReport: null, lastEval: null, history: [],
      };
    }
    return this.energyAutonomyController.getStatus();
  }

  async stopBrowserTabBridge(): Promise<boolean> {
    if (!this.browserTabBridgeManager) return false;
    return this.browserTabBridgeManager.stop();
  }

  getBrowserTabBridgeStatus(): BrowserTabBridgeStatus {
    return this.getBrowserTabBridgeManager().status();
  }

  registerCapability(
    descriptor: Record<string, any> & { capabilityId: string },
    calcOpts?: { networkDependency?: string; modelReady?: boolean },
  ): void {
    this.capabilities.register(descriptor);
    try {
      this.calc.registerCapability(this.nodeId, {
        capabilityId: descriptor.capabilityId,
        networkDependency: (calcOpts?.networkDependency ?? descriptor.networkDependency ?? 'offline_capable') as string,
        modelReady: calcOpts?.modelReady ?? true,
      } as any);
    } catch (err) {
      this.logger.warn?.({ err, capabilityId: descriptor.capabilityId }, 'calc.registerCapability skipped');
    }
  }

  private registerConnectorGatewayCapability(capId: string, handler: (input: any, ctx?: any) => any): void {
    let desc: any;
    try { desc = (this.connector?.listCapabilityDescriptors?.() || []).find((x: any) => x.capabilityId === capId); } catch { /* ignore */ }
    const rcRaw = String(desc?.riskClass || 'local_write');
    const riskClass = rcRaw === 'read_only' ? 'read_only' : (rcRaw === 'irreversible' ? 'irreversible' : 'local_write');
    const networkDependency = String(desc?.networkDependency || (capId.startsWith('connector.file.') ? 'offline_capable' : 'online_optional'));
    this.registerCapability({
      capabilityId: capId,
      riskClass,
      deliveryClass: 'official_plugin',
      networkDependency,
      ...(desc?.inputSchema ? { inputSchema: desc.inputSchema } : {}),
      timeoutMs: 30_000,
      handler: async (input: any, ctx: any) => {
        const r: any = await handler(input, { ...ctx, policyEnforcedByGateway: true });
        if (r && typeof r === 'object' && r.ok === false) {
          throw new PigException(String(r.error?.code || r.code || 'PIG_UPSTREAM_ERROR'), String(r.error?.message || r.message || `Connector ${capId} 执行失败`), { details: r.error ?? r });
        }
        return r && typeof r === 'object' && 'output' in r ? r.output : r;
      },
    }, { networkDependency });
  }

  /** 语音转写公共入口：支持 wavPath 或 audioBase64（自动落盘 wav 交给真实 sherpa 子进程）。 */
  async transcribeWav(input: { wavPath?: string; audioBase64?: string }): Promise<string> {
    let wavPath = input.wavPath;
    if (!wavPath && input.audioBase64) {
      const cleanB64 = input.audioBase64.replace(/^data:audio\/[^;]+;base64,/, '');
      const dir = path.join(this.dataDir, 'voice');
      fs.mkdirSync(dir, { recursive: true });
      wavPath = path.join(dir, `asr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}.wav`);
      fs.writeFileSync(wavPath, Buffer.from(cleanB64, 'base64'));
    }
    if (!wavPath) throw new PigException('PIG_INVALID_ARGUMENT', '语音转写需要 wavPath 或 audioBase64');
    const out: any = await this.gateway.invoke('ai.pig.asr.transcribe', { wavPath }, { timeoutMs: 120_000 });
    return String(out?.text ?? out?.transcript ?? '').trim();
  }

  private registerBuiltinCapabilities(): void {
    if (this.builtinsRegistered) return;
    this.builtinsRegistered = true;

    // Memory / Data / Context local core capabilities (smooth default local calls).
    const objSchema = { type: 'object' as const };
    this.registerCapability({
      capabilityId: 'memory.propose',
      riskClass: 'read_only',
      inputSchema: objSchema,
      handler: (input: any, ctx: any) => {
        // 只取 Gateway 认证后的 ctx.caller；绝不透传 body 伪造的 verifiedUserStated
        const { verifiedUserStated: _untrustedVerified, permissionToken: _pt, ...cleanInput } = input || {};
        const verifiedUserStated = isVerifiedLocalUserCaller(ctx?.caller);
        const caller = ctx?.caller;
        const proposeCtx = {
          ...(caller !== undefined ? { caller } : {}),
          verifiedUserStated,
          ...(input?.sessionId ? { sessionId: String(input.sessionId) } : {}),
          ...(input?.batchId ? { batchId: String(input.batchId) } : {}),
          ...(input?.episodeId ? { episodeId: String(input.episodeId) } : {}),
        };
        const token = ctx?.permissionToken ?? ctx?.permitTicket;
        return this.memory.propose({
          subject: { type: 'user', id: 'user_local' },
          ...cleanInput,
          sourceKind: cleanInput?.sourceKind || 'tool_derived',
        } as any, proposeCtx as any, token as any);
      },
    });
    this.registerCapability({ capabilityId: 'memory.query', riskClass: 'read_only', inputSchema: objSchema, handler: (input: any, ctx: any) => this.memory.query({ ...(input || {}), ...(ctx?.caller ? { caller: ctx.caller } : {}) } as any) });
    this.registerCapability({ capabilityId: 'memory.graph', riskClass: 'read_only', handler: (input: any) => Promise.resolve(this.memory.graphQuery(input || {})) });
    this.registerCapability({
      capabilityId: 'memory.feedback',
      riskClass: 'read_only',
      inputSchema: objSchema,
      handler: (input: any, ctx: any) => {
        const { permissionToken: _pt, ...cleanInput } = input || {};
        return this.memory.feedback(cleanInput as any, { caller: ctx?.caller, verifiedUserStated: isVerifiedLocalUserCaller(ctx?.caller) }, ctx?.permissionToken ?? ctx?.permitTicket ?? _pt);
      },
    });
    this.registerCapability({
      capabilityId: 'data.put_object',
      riskClass: 'read_only',
      inputSchema: objSchema,
      handler: (input: any, ctx: any) => {
        const { actor, dataBase64, ...rest } = input || {};
        const data = dataBase64 !== undefined ? Buffer.from(String(dataBase64), 'base64') : rest.data;
        const authActor = ctx?.caller !== undefined ? extractCallerPrincipal(ctx.caller, 'local-user') : actor;
        return this.data.createObject({ kind: 'document', ...rest, ...(data !== undefined ? { data } : {}) } as any, authActor);
      },
    });
    this.registerCapability({
      capabilityId: 'data.read_object',
      riskClass: 'read_only',
      inputSchema: { anyOf: [{ type: 'object' }, { type: 'string' }] },
      handler: (input: any, ctx: any) => {
        const ref = typeof input === 'string' ? input : (input?.ref ?? input?.objectRef);
        const rawOpts: Record<string, any> = (typeof input === 'object' && input?.opts && typeof input.opts === 'object') ? { ...input.opts } : {};
        // 禁止 input.opts 伪造 caller / recordResolver；只信 ctx.caller（已认证调用主体）
        delete rawOpts.caller;
        delete rawOpts.recordResolver;
        const caller = ctx?.caller !== undefined ? extractCallerPrincipal(ctx.caller, 'local-user') : undefined;
        const res = this.data.readObject(ref, {
          ...rawOpts,
          ...(caller !== undefined ? { caller, verifyAcl: true } : {}),
        });
        const { data, ...rest } = res;
        return { ...rest, ...(data ? { dataBase64: data.toString('base64'), text: data.toString('utf8') } : {}) };
      },
    });
    this.registerCapability({ capabilityId: 'data.search', riskClass: 'read_only', inputSchema: objSchema, handler: (input: any, ctx: any) => this.data.search({ ...(input || {}), ...(ctx?.caller && input?.caller === undefined ? { caller: extractCallerPrincipal(ctx.caller) } : {}) } as any) });
    this.registerCapability({ capabilityId: 'context.assemble', riskClass: 'read_only', timeoutMs: 15_000, inputSchema: objSchema, handler: (input: any, ctx: any) => this.context.assembleSnapshot(input as any, ctx?.caller ? { principalType: ctx.caller.principalType ?? ctx.caller.type, principalId: ctx.caller.principalId ?? ctx.caller.id } : undefined) });

    // LLM capabilities routed through ProviderCore — unavailable provider surfaces PIG_CAPABILITY_UNAVAILABLE.
    // 显式 deliveryClass:'official_core'，避免 ai.pig. 前缀被 defaultDeliveryClass 误标为 unit。
    for (const capId of ['ai.pig.llm.complete', 'model.complete']) {
      this.registerCapability(
        {
          capabilityId: capId,
          riskClass: 'read_only',
          deliveryClass: 'official_core',
          networkDependency: 'online_optional',
          inputSchema: objSchema,
          timeoutMs: 120_000,
          handler: (input: any) => this.provider.complete(input || {}),
        },
        { networkDependency: 'online_optional', modelReady: true },
      );
    }

    // Federated search / task decomposition / agent delegation capabilities (official_core)
    this.registerCapability({ capabilityId: 'search.query', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 15_000, handler: (input: any) => this.search.search(input || {}) });
    this.registerCapability({ capabilityId: 'analysis.decompose', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 30_000, handler: (input: any) => this.analysis.decomposeTask(input || { text: '' }) });
    this.registerCapability({ capabilityId: 'agent.delegate', riskClass: 'local_write', deliveryClass: 'official_core', timeoutMs: 120_000, handler: (input: any) => (this.agent as any).delegate(input || {}) });
    this.registerCapability({
      capabilityId: 'agent.delegate_batch', riskClass: 'local_write', deliveryClass: 'official_core', timeoutMs: 180_000,
      handler: (input: any) => (this.agent as any).delegateBatch(input || {}),
    });
    this.registerCapability({
      capabilityId: 'agent.external.list', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 15_000,
      handler: async () => this.externalAgents.listAgents(),
    });
    this.registerCapability({
      capabilityId: 'agent.external.invoke', riskClass: 'read_only', deliveryClass: 'official_core', timeoutMs: 920_000,
      resolveRisk: (input: unknown) => ((input as any)?.allowWrite === true ? 'local_write' : 'read_only'),
      inputSchema: {
        type: 'object', required: ['prompt'],
        properties: {
          prompt: { type: 'string' }, agentId: { type: 'string' }, cwd: { type: 'string' },
          sessionId: { type: 'string' }, allowWrite: { type: 'boolean' }, timeoutMs: { type: 'number' },
        },
      },
      handler: async (input: any, ctx: any) => {
        const allowWrite = input?.allowWrite === true;
        // Gateway 已完成单次 Policy 授权与 Once Permit 核销（参数哈希绑定完整 input）；不再内层重复直调 policy.authorize。
        // 外部自报的 permissionGrant 一律剥离；子工具白名单只取自已核销 Permit 的 scopeConstraints 或默认文件写白名单。
        const { permissionGrant: _untrustedGrant, ...restInput } = input || {};
        let permissionGrant: { cwdRoot: string; allowedToolKinds: string[]; permitId?: string } | undefined;
        if (allowWrite) {
          const scope = ctx?.permit?.scopeConstraints && typeof ctx.permit.scopeConstraints === 'object'
            ? ctx.permit.scopeConstraints as Record<string, any>
            : undefined;
          const allowedToolKinds = Array.isArray(scope?.allowedToolKinds)
            ? scope.allowedToolKinds.map(String)
            : [...DEFAULT_EXTERNAL_WRITE_TOOL_KINDS];
          permissionGrant = {
            cwdRoot: path.resolve(String(input?.cwd || this.config.workspaceDir || process.cwd())),
            allowedToolKinds,
            ...(ctx?.permit?.permitId ? { permitId: String(ctx.permit.permitId) } : {}),
          };
        }
        return this.externalAgents.invoke({
          ...restInput,
          allowWrite,
          signal: ctx?.signal,
          ...(permissionGrant ? { permissionGrant } : {}),
        });
      },
    });
    // Calc 跨机迁移前确认停止旧节点执行（内部控制接口，避免触发二次交互审批导致迁移死锁）
    this.registerCapability({
      capabilityId: 'task.stop', riskClass: 'read_only', deliveryClass: 'official_core',
      handler: async (input: any) => {
        const tid = String(input?.taskId || '');
        if (!tid) return { stopped: false, reason: 'taskId_required' };
        try { await Promise.resolve((this.workflow as any).cancel(tid, { reason: 'calc_migrate_stop' })); } catch { /* already terminal */ }
        return { stopped: true, taskId: tid, attemptId: input?.attemptId, fencingToken: input?.fencingToken };
      },
    });

    // Subprocess Unit capabilities.
    this.registerCapability(
      { capabilityId: 'compute.code.exec', riskClass: 'read_only', timeoutMs: 35_000, unitHost: this.codeExecHost, networkDependency: 'offline_capable' },
      { networkDependency: 'offline_capable', modelReady: true },
    );
    this.registerCapability(
      {
        capabilityId: 'ai.pig.embedding.embed', riskClass: 'read_only', hostOpId: 'embed',
        timeoutMs: 120_000, networkDependency: 'offline_capable',
        ...(this.selectedEmbeddingHost ? { unitHost: this.selectedEmbeddingHost } : {
          handler: () => { throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'Embedding Unit @pig/unit-embedding-bge is unavailable'); },
        }),
      },
      { networkDependency: 'offline_capable', modelReady: Boolean(this.selectedEmbeddingHost) },
    );
    this.registerCapability(
      { capabilityId: 'unit.echo', riskClass: 'read_only', timeoutMs: 20_000, unitHost: this.echoHost },
      { networkDependency: 'offline_capable', modelReady: true },
    );

    // Honest ASR capabilities (ADR-0042): explicit mock for demos, sherpa reports unavailable if model missing.
    this.registerCapability({
      capabilityId: 'ai.pig.asr.transcribe.local-mock',
      riskClass: 'read_only',
      handler: (input: any) => ({
        ok: true,
        mock: true,
        backend: 'mock',
        text: input?.mockText ?? input?.text ?? '',
        transcript: input?.mockText ?? input?.text ?? '',
        note: 'explicit local-mock ASR stub for pipeline demonstration (not real speech recognition)',
      }),
    });
    this.registerCapability({
      capabilityId: 'ai.pig.asr.transcribe',
      riskClass: 'read_only',
      timeoutMs: 120_000,
      handler: async (input: any) => {
        if (input?.backend === 'mock') {
          return {
            ok: true,
            mock: true,
            backend: 'mock',
            text: input?.mockText ?? '',
            transcript: input?.mockText ?? '',
          };
        }
        if (this.asrUnitHost) {
          const out: any = await this.asrUnitHost.execute({ ...input, backend: 'sherpa' }, { timeoutMs: 120_000 });
          return { ...out, ok: true, backend: 'sherpa', isMock: false };
        }
        throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'ASR sherpa 模型/后端未安装或模型文件缺失（演示请显式使用 ai.pig.asr.transcribe.local-mock）', {
          details: { reason: 'asr_model_unavailable', backend: input?.backend ?? 'sherpa' },
        });
      },
    }, { networkDependency: 'offline_capable', modelReady: Boolean(this.asrUnitHost) });
  }

  private registerLifecycleModules(): void {
    if (this.lifecycleRegistered) return;
    this.lifecycleRegistered = true;

    this.lifecycle.register({
      id: 'browser-tab-bridge-autostart',
      dependsOn: [],
      start: async () => {
        const autoCfg = this.resolveBrowserTabBridgeAutoStart();
        if (autoCfg) await this.startBrowserTabBridge(autoCfg);
      },
      stop: async () => {
        try { await this.stopBrowserTabBridge(); } catch { /* ignore */ }
      },
    });

    // 依赖拓扑保证停机逆序：routine/events 触发源 -> workflow/connector -> subprocess-units。
    this.lifecycle.register({
      id: 'subprocess-units',
      dependsOn: [],
      start: async () => {
        await Promise.allSettled([
          this.codeExecHost.start(),
          this.embeddingHost.start(),
          ...(this.transformersEmbeddingHost ? [this.transformersEmbeddingHost.start()] : []),
          ...(this.asrUnitHost ? [this.asrUnitHost.start()] : []),
          // echoHost 为测试桩：不预启动，首次调用 unit.echo 时由 SubprocessUnitHost.execute 惰性启动
        ]);
      },
      stop: async () => {
        await Promise.allSettled(this.unitHosts.map((h) => h.stop()));
      },
    });
    this.lifecycle.register({
      id: 'connector-core-services',
      dependsOn: ['subprocess-units'],
      init: async () => {
        try { await (this.connector as any).loadPersisted?.(); } catch (err) { this.logger?.warn?.({ err }, 'connector.loadPersisted failed'); }
      },
      stop: async () => {
        try { await (this.connector as any).stopEvents?.(); } catch { /* ignore */ }
        try { await (this.connector as any).close?.(); } catch { /* ignore */ }
      },
    });
    this.lifecycle.register({
      id: 'workflow-engine-runtime',
      dependsOn: ['subprocess-units'],
      // 不自动启动 workflow cron triggerTimer（避免测试/场景中计划任务被后台并发触发）；停机仍兜底 stopTriggerTimer。
      stop: async () => {
        try { (this.workflow as any).stopTriggerTimer?.(); } catch { /* ignore */ }
      },
    });
    this.lifecycle.register({
      id: 'routine-and-events-core',
      dependsOn: ['workflow-engine-runtime', 'connector-core-services', 'subprocess-units'],
      start: async () => {
        // 启动日程定时触发器与 EventBus 后台投递定时器与连通性轮询
        try { (this.routine as any).startTimer(5_000); } catch { /* ignore */ }
        try { (this.events as any).startAutoFlush?.({ intervalMs: 3000 }); } catch { /* ignore */ }
        try { (this.connectivity as any).start?.(15_000); } catch { /* ignore */ }
        try { void Promise.resolve((this.energy as any).getPowerSnapshot?.()).catch(() => {}); } catch { /* ignore */ }
      },
      stop: async () => {
        // 停机先停触发源（Routine 定时器、EventBus 自动 flush、Connectivity 轮询），再停子进程
        try { (this.routine as any).stopTimer(); } catch { /* ignore */ }
        try { (this.events as any).stopAutoFlush?.(); } catch { /* ignore */ }
        try { (this.connectivity as any).stop?.(); } catch { /* ignore */ }
      },
    });
  }

  private handleLocalSituationChange(items: any[]): void {
    if (!Array.isArray(items) || items.length === 0) return;
    const nonVault = items.filter((it) => it && it.surface?.appId !== 'pig-vault-window');
    if (nonVault.length > 0) {
      this.lastUserInputAt = Date.now();
      try { this.calc?.setNodeMeta?.(this.nodeId, { lastUserInputAt: this.lastUserInputAt } as any); } catch { /* ignore */ }
    }
    if (this.ingestingRemoteSituation) return;
    const now = Date.now();
    // 节流广播 LiveSituationItem 到 EventBus（远端订阅后汇入其 ContextBroker；本机订阅端按 source 过滤防回声）
    if (now - this.lastSituationPublishAt < 2000) return;
    this.lastSituationPublishAt = now;
    try {
      this.events?.publish?.({
        type: 'ai.pig.context.live_situation',
        source: this.nodeId,
        data: { originNodeId: this.nodeId, items: items.slice(0, 20) },
      });
    } catch { /* EventBus closed */ }
  }

  private handleConnectivityChange(s: { mode: string; wanReachable: boolean; reachableNodeIds?: string[] }): void {
    const prevReachKey = this.lastConnectivityReachableKey;
    const curReach = Array.isArray(s.reachableNodeIds) ? s.reachableNodeIds : this.connectivity.getState().reachableNodeIds;
    const reachKey = [...curReach].sort().join(',');
    this.lastConnectivityReachableKey = reachKey;
    try { (this.provider as any)?.noteInternetOffline?.(this.connectivity.isInternetOffline()); } catch { /* ignore */ }
    try {
      const snap = this.connectivity.getState();
      (this.calc as any)?.setNodeMeta?.(this.nodeId, { wanReachable: snap.wanReachable, connectivityMode: s.mode } as any);
    } catch { /* ignore */ }

    // 网络恢复：触发 deferred 任务恢复与远端同步补提交；首次启动 prev='online' 不重复触发
    const prevMode = this.lastConnectivityMode;
    this.lastConnectivityMode = s.mode;
    if (prevMode === 'grid_partition' && s.mode === 'grid_partition' && reachKey !== prevReachKey) {
      try { void Promise.resolve(this.workflow.resumeDeferredTasks({ deferredReason: 'waiting_partition' })).catch(() => {}); } catch { /* ignore */ }
    }
    if ((s.mode === 'online' && prevMode !== 'online') || (s.wanReachable && prevMode === 'internet_offline')) {
      try {
        void Promise.resolve((this.workflow as any)?.resumeDeferredTasks?.()).catch(() => {});
      } catch { /* ignore */ }
      try { void Promise.resolve((this.data as any)?.replayPendingChanges?.()).catch(() => {}); } catch { /* ignore */ }
      try {
        this.events?.publish?.({ type: 'ai.pig.connectivity.reconciled', source: this.nodeId, data: { mode: s.mode, wanReachable: s.wanReachable } });
      } catch { /* ignore */ }
    }
  }

  private async runWorkflowPreflight(spec: any, runOpts?: any): Promise<Record<string, unknown>> {
    const cs = this.connectivity.getState();
    const offlineMode = cs.mode === 'reconciling' ? 'online' : cs.mode;
    const runOptions = {
      offlineMode: offlineMode as 'online' | 'internet_offline' | 'grid_partition' | 'standalone',
      wanReachable: cs.wanReachable,
      reserve: true,
      providerResolver: this.provider,
      taskId: runOpts?.taskId ?? spec?.taskId,
      offlineRequirement: runOpts?.offlineRequirement ?? spec?.offlineRequirement,
    };
    const specWithCompute = {
      computeClass: 'light',
      ...(spec || {}),
      taskId: spec?.taskId ?? runOpts?.taskId,
    };
    const report = await this.preflight.run(specWithCompute, runOptions);
    const ticket = report.ticket as any;
    return {
      report,
      ...(ticket !== undefined ? { ticket, permitTicket: ticket?.permitId ?? ticket?.permitTicket ?? undefined } : {}),
    };
  }

  private issuePreflightTaskPermit(report: any, spec: any): unknown {
    const taskId = report?.ticketInput?.taskId ?? spec?.taskId;
    if (!taskId || report?.overall === 'fail') return undefined;
    const tConsSec = Number(report?.ticketInput?.tConservativeSec ?? report?.estimate?.runtimeSec?.conservative ?? 60);
    const expectedDurationMs = Math.max(5_000, Math.round((Number.isFinite(tConsSec) && tConsSec > 0 ? tConsSec : 60) * 1000));
    const validUntilMs = report?.validUntil ? Date.parse(String(report.validUntil)) : NaN;
    const ttlMs = Number.isFinite(validUntilMs)
      ? Math.max(expectedDurationMs, validUntilMs - Date.now())
      : expectedDurationMs * 2 + 3_600_000;
    const capabilityIds: string[] = Array.isArray(report?.ticketInput?.capabilityIds)
      ? report.ticketInput.capabilityIds.map(String).filter(Boolean)
      : (Array.isArray(spec?.steps) ? spec.steps.map((s: any) => String(s?.capabilityId || '')).filter(Boolean) : []);
    const resourceRefs: string[] = Array.isArray(report?.ticketInput?.inputRefs)
      ? report.ticketInput.inputRefs.map(String).filter(Boolean)
      : [];
    const permit = this.policy.issueTaskPermit({
      principal: { type: 'user', id: 'local-user' },
      taskId: String(taskId),
      expectedDurationMs,
      ttlMs,
      ...(capabilityIds.length > 0 ? { actions: capabilityIds } : { action: '*' }),
      ...(resourceRefs.length > 0 ? { resourceScope: resourceRefs } : {}),
      maxUses: Math.max(20, capabilityIds.length * 4),
    } as any);
    try { report.permitTicket = permit.permitId; } catch { /* report frozen? */ }
    return permit;
  }

  private checkPowerAndResumeDeferred(): void {
    void Promise.resolve(this.energy.getPowerSnapshot())
      .then((snap: any) => {
        if (!snap) return;
        const isAc = Boolean(snap.acPower ?? snap.isAc ?? (snap.powerSource === 'ac' || snap.powerSource === 'adapter'));
        const charging = Boolean(snap.isCharging ?? (Number(snap.chargeRateWatts ?? 0) > 0));
        const prev = this.lastPowerAc;
        this.lastPowerAc = isAc;
        if (prev !== null && ((isAc && !prev) || (charging && !prev))) {
          void this.workflow.resumeDeferredTasks().catch(() => {});
        }
      })
      .catch(() => {});
  }

  private computeLanAdvertiseUrl(): string {
    const explicit = (this.config as any).advertiseUrl;
    if (typeof explicit === 'string' && explicit.trim()) return explicit.trim().replace(/\/+$/, '');
    if (!this.httpUrl) return '';
    try {
      const u = new URL(this.httpUrl);
      const port = u.port || String(this.httpPort || (u.protocol === 'https:' ? 443 : 80));
      const candidates: string[] = [];
      for (const list of Object.values(os.networkInterfaces())) {
        for (const ni of list ?? []) {
          if (ni.family !== 'IPv4' || ni.internal) continue;
          if (!ni.address || ni.address.startsWith('169.254.')) continue;
          candidates.push(ni.address);
        }
      }
      candidates.sort((a, b) => {
        const rank = (ip: string) => (ip.startsWith('192.168.') ? 0 : ip.startsWith('10.') ? 1 : ip.startsWith('172.') ? 2 : 3);
        return rank(a) - rank(b);
      });
      if (candidates[0]) return `http://${candidates[0]}:${port}`;
    } catch { /* fallback to httpUrl */ }
    return this.httpUrl;
  }

  private async ensureLanDiscovery(): Promise<void> {
    const endpointUrl = this.computeLanAdvertiseUrl();
    if (!endpointUrl) return;
    try {
      if (this.lanDiscovery) {
        if ((this.lanDiscovery as any).endpointUrl !== endpointUrl) {
          try { (this.lanDiscovery as any).endpointUrl = endpointUrl; } catch { /* readonly */ }
        }
        if (!this.lanDiscovery.isStarted()) await this.lanDiscovery.start();
        else this.lanDiscovery.sendBeacon();
        return;
      }
      this.lanDiscovery = new LanDiscovery({
        nodeId: this.nodeId,
        endpointUrl,
        pubKeyPem: this.remote.publicKeyPem,
        intervalMs: 5000,
        peerTtlMs: 30_000,
        emitIntervalMs: 4000,
        onPeer: (peer: any) => {
          this.discoveredLanPeers.set(String(peer.nodeId), { ...peer, discoveredAt: new Date().toISOString() });
        },
      } as any);
      await this.lanDiscovery.start();
    } catch {
      // UDP 端口占用或无组播权限时不影响主 Runtime 启动
      if (this.lanDiscovery && !this.lanDiscovery.isStarted()) this.lanDiscovery = undefined;
    }
  }

  private pruneDiscoveredLanPeers(): void {
    const now = Date.now();
    const ttlMs = 30_000;
    const liveIds = new Set((this.lanDiscovery?.getPeers?.() || []).map((p) => String(p.nodeId)));
    for (const [id, info] of this.discoveredLanPeers.entries()) {
      const ts = Number(info?.lastSeen ?? (Date.parse(String(info?.discoveredAt ?? 0)) || 0));
      if (now - ts > ttlMs || (this.lanDiscovery?.isStarted() && !liveIds.has(id))) {
        this.discoveredLanPeers.delete(id);
      }
    }
  }

  getUnitHost(unitId: string): SubprocessUnitHost | undefined {
    return this.unitHostMap[unitId];
  }

  async addProvider(cfg: Record<string, any>, secret?: unknown): Promise<unknown> {
    if (secret !== undefined) return this.provider.addProviderWithSecret(cfg, secret);
    if (cfg.apiKey !== undefined || cfg.secret !== undefined) {
      const { apiKey, secret: s, ...rest } = cfg;
      return this.provider.addProviderWithSecret(rest, apiKey ?? s);
    }
    return this.provider.addProvider(cfg);
  }

  /** Clear Provider circuit-breaker state via official health API (e.g. after a local mock endpoint recovers). */
  resetProviderCircuits(providerId?: string): void {
    try {
      if (providerId) {
        this.provider.updateHealth(providerId, true, 'manual_circuit_reset');
      } else {
        for (const p of this.provider.listProviders()) {
          this.provider.updateHealth(p.providerId, true, 'manual_circuit_reset');
        }
      }
    } catch (err) {
      this.logger.warn?.({ err }, 'resetProviderCircuits failed');
    }
  }

  start(opts?: { port?: number }): Promise<this> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = this.doStart(opts).catch((err) => {
      this.startPromise = undefined;
      throw err;
    });
    return this.startPromise;
  }

  private async doStart(opts?: { port?: number }): Promise<this> {
    if (this.stoppedFlag) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'NodeRuntime has been stopped and cannot be restarted');
    }
    this.writeUnitWrappers();
    this.registerBuiltinCapabilities();
    this.registerLifecycleModules();
    // 先注册生命周期模块再 lifecycle.init，保证模块 init（如 connector.loadPersisted）真实执行
    await this.lifecycle.init({ config: this.config, logger: this.logger });
    await this.lifecycle.start();
    this.started = true;

    // 只恢复本进程启动前 DB 中已存在的遗留 running 任务（避免测试 start 前新建任务被意外并发重跑）
    try { await (this.events as any).recoverPendingDeliveries?.(); } catch { /* non-fatal */ }
    if (this.bootRunningTaskIds.length > 0) {
      try { await (this.workflow as any).recoverIncompleteTasks?.({ resume: true }); } catch (err) {
        try { this.logger.warn?.({ err: String((err as Error)?.message ?? err) }, 'workflow recoverIncompleteTasks failed'); } catch { /* ignore */ }
      }
    }

    try {
      await (this.pluginEcosystem as any).startEnabledOnBoot();
    } catch (err) {
      try { this.logger.warn?.({ err: String((err as Error)?.message ?? err) }, 'official plugin auto-enable skipped on boot'); } catch { /* ignore */ }
    }

    const httpPort = opts?.port ?? (this.startHttpOpt || this.portOpt !== undefined ? (this.portOpt ?? 0) : undefined);
    if (httpPort !== undefined) {
      await this.startHttpServer(httpPort, '127.0.0.1');
    }
    // Optional opt-in L2 auto-start (config.l2Rpc.enabled): default stays unchanged (no extra port unless requested).
    const l2Cfg = this.config.l2Rpc && typeof this.config.l2Rpc === 'object' ? this.config.l2Rpc as Record<string, any> : undefined;
    if (l2Cfg?.enabled && !this.l2RpcServer) {
      const l2Port = Number.isInteger(l2Cfg.port) && Number(l2Cfg.port) >= 0 ? Number(l2Cfg.port) : 0;
      const l2Host = typeof l2Cfg.host === 'string' && l2Cfg.host.trim() ? l2Cfg.host.trim() : '0.0.0.0';
      try { await this.startL2RpcServer(l2Port, l2Host); } catch (err) { this.logger.warn?.({ err: String((err as Error)?.message ?? err) }, 'l2Rpc auto-start skipped'); }
    }
    await this.ensureLanDiscovery();

    // Tailscale 地址簿非阻塞合并一次（仅在已安装 Tailscale 时 spawn）
    this.tailscaleSyncTimer = setTimeout(() => {
      this.tailscaleSyncTimer = undefined;
      try {
        const ts = this.remote.detectTailscale();
        if (ts.installed && ts.running) this.remote.mergeTailscalePeers(ts);
      } catch { /* tailscale optional */ }
      try { void syncRemoteNodesToCalc(this).catch(() => {}); } catch { /* ignore */ }
    }, 1500);
    this.tailscaleSyncTimer.unref?.();

    this.calcProbeTimer = setInterval(() => {
      try { void (this.calc as any).probeLocalResources?.()?.catch?.(() => {}); } catch { /* ignore */ }
      try { (this.calc as any)?.setNodeMeta?.(this.nodeId, { lastUserInputAt: this.lastUserInputAt }); } catch { /* ignore */ }
      try { void syncRemoteNodesToCalc(this).catch(() => {}); } catch { /* ignore */ }
    }, 60_000);
    this.calcProbeTimer.unref?.();

    this.lanPeersCleanupTimer = setInterval(() => this.pruneDiscoveredLanPeers(), 10_000);
    this.lanPeersCleanupTimer.unref?.();
    this.powerWatchTimer = setInterval(() => this.checkPowerAndResumeDeferred(), 20_000);
    this.powerWatchTimer.unref?.();
    return this;
  }

  private stoppedFlag = false;

  async startHttpServer(port = 0, host = '127.0.0.1'): Promise<{ host: string; port: number; url: string }> {
    if (!this.httpServer) this.httpServer = new RuntimeHttpServer(this);
    const info = await this.httpServer.start(port, host);
    this.httpUrl = info.url;
    this.httpPort = info.port;
    // HTTP 监听拿到真实端口后再启动 LAN 发现，并优先广播非回环可达地址
    await this.ensureLanDiscovery();
    return info;
  }

  getNodeTlsCertificate(): NodeTlsCertificate {
    if (!this.nodeTlsCert) {
      this.nodeTlsCert = deriveNodeTlsCertificate(this.identityPublicKeyPem, this.identityPrivateKeyPem);
    }
    return this.nodeTlsCert;
  }

  private async resolvePinnedL2TlsOptions(endpointUrl: string, targetNodeId?: string): Promise<Record<string, any>> {
    const origin = new URL(endpointUrl).origin;
    const cacheKey = `${origin}|${targetNodeId || ''}`;
    const cached = this.peerTlsCertCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 24 * 3600_000) {
      return { ca: [cached.certPem], servername: 'pig-node', rejectUnauthorized: true };
    }
    const expectedPub = targetNodeId ? this.remote.getTrustedPublicKey(targetNodeId) : null;
    if (!expectedPub) {
      if (this.config.l2TlsAllowUnpinned === true) {
        return { rejectUnauthorized: false, servername: 'pig-node' };
      }
      throw new PigException('PIG_FORBIDDEN', `拒绝未互信节点的 L2 TLS 连接（targetNodeId=${targetNodeId || 'unknown'}），需先完成 SAS 配对互信`, { retryable: false });
    }
    const u = new URL(origin);
    const certPem = await new Promise<string>((resolve, reject) => {
      const sock = nodeTls.connect({
        host: u.hostname,
        port: u.port ? Number(u.port) : 443,
        rejectUnauthorized: false,
        servername: 'pig-node',
      });
      const timer = setTimeout(() => { sock.destroy(); reject(new Error('tls handshake certificate probe timeout')); }, 5000);
      sock.once('secureConnect', () => {
        clearTimeout(timer);
        try {
          const cert = sock.getPeerCertificate();
          const der = (cert as any)?.raw as Buffer | undefined;
          sock.end();
          if (!der || !der.length) { reject(new Error('peer presented no certificate')); return; }
          resolve(new crypto.X509Certificate(der).toString());
        } catch (e) { reject(e as Error); }
      });
      sock.once('error', (err) => { clearTimeout(timer); reject(err); });
    });
    const check = verifyNodeCertMatchesIdentity(certPem, expectedPub);
    if (!check.ok) {
      throw new PigException('PIG_FORBIDDEN', `L2 TLS 证书公钥与 SAS 互信身份公钥不一致（${check.reason}），疑似中间人攻击，已拒绝连接`, { retryable: false });
    }
    this.peerTlsCertCache.set(cacheKey, { certPem, at: Date.now() });
    return { ca: [certPem], servername: 'pig-node', rejectUnauthorized: true };
  }

  async startL2RpcServer(port = 0, host = '127.0.0.1', opts?: { tls?: boolean; allowPlaintextH2C?: boolean }): Promise<{ host: string; port: number; url: string; l2Url: string; tls: boolean }> {
    const hostLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1';
    const useTls = opts?.tls ?? (!hostLoopback && this.config.l2AllowPlaintext !== true && opts?.allowPlaintextH2C !== true);
    if (!this.l2RpcServer) {
      const tlsCert = useTls ? this.getNodeTlsCertificate() : undefined;
      this.l2RpcServer = new H2RpcServer({
        nodeId: this.nodeId,
        host,
        port,
        ...(tlsCert ? { tls: { cert: tlsCert.certPem, key: this.identityPrivateKeyPem } } : {}),
        allowPlaintextH2C: useTls ? false : (opts?.allowPlaintextH2C ?? true),
        verifyRequest: (req: any) => verifySignedHeaders(this.remote, req.headers, req.method, req.pathname, req.rawBody ?? '', { required: !req.isLoopback }),
        handshakeInfo: { pigVersion: '0.1.0', l2Transport: useTls ? 'http2-tls' : 'http2-h2c', ...(useTls && tlsCert ? { tlsFingerprintSha256: tlsCert.fingerprintSha256 } : {}) },
        handler: async (method: string, payload: any, ctx?: any) => {
          const caller = ctx?.authenticatedNodeId
            ? { type: 'node', id: ctx.authenticatedNodeId, principalType: 'node', principalId: ctx.authenticatedNodeId }
            : payload?.caller;
          if (method === 'health') return { ok: true, nodeId: this.nodeId, l2: useTls ? 'http2-tls' : 'http2-h2c' };
          if (method === 'capabilities.list') return this.capabilities.list({ nodeId: this.nodeId });
          if (method === 'revocations.gossip') {
            if (!ctx?.authenticatedNodeId) {
              throw new PigException('PIG_UNAUTHENTICATED', 'L2 revocation gossip requires SAS node signature', { retryable: false });
            }
            const out = this.policy.applyRevocationGossip(payload?.records ?? [], {
              senderNodeId: ctx.authenticatedNodeId,
              isIssuerTrusted: (pub: string) => isTrustedRevocationIssuer(this, pub),
            });
            if (out.accepted > 0 && Array.isArray(payload?.records)) {
              const acceptedSet = new Set(out.acceptedRecordIds || []);
              const newRecs = (payload.records as Array<{ recordId?: string }>).filter((r): r is { recordId: string } => Boolean(r && typeof r.recordId === 'string' && acceptedSet.has(r.recordId)));
              void relayNewRevocationRecords(this, newRecs as any, { excludePeerNodeIds: [ctx.authenticatedNodeId] }).catch(() => undefined);
            }
            return { ok: out.rejected.length === 0 || out.accepted > 0, ...out, records: this.policy.exportRevocationGossip().slice(-2000) };
          }
          if (method === 'capability.invoke') {
            const capId = String(payload?.capabilityId || '');
            return this.gateway.invoke(capId, payload?.input ?? {}, {
              targetNodeId: payload?.targetNodeId,
              permitTicket: payload?.permitTicket,
              caller,
              signal: ctx?.signal,
              idempotencyKey: payload?.idempotencyKey,
              fencingToken: payload?.fencingToken,
              riskClass: payload?.riskClass,
              taskId: payload?.taskId,
              attemptId: payload?.attemptId,
            } as any);
          }
          // Direct capability method shorthand: rpc('<capabilityId>', input)
          return this.gateway.invoke(method, payload ?? {}, { caller, signal: ctx?.signal } as any);
        },
        streamSource: {
          subscribe: (streamId: string, lastSeq: number, emit: (chunk: unknown) => void) => {
            const taskId = String(streamId).split(':')[0]!;
            return (this.workflow as any).subscribeStream(taskId, Number(lastSeq) || 0, emit);
          },
        },
        onCancel: (taskId: string, info?: any) => {
          try { Promise.resolve((this.workflow as any).cancel(taskId, { reason: info?.reason || 'l2_remote_cancel' })).catch(() => {}); } catch {}
        },
        onIngestEvents: (events: unknown[], opts?: any) => {
          const cid = opts?.authenticatedNodeId ? `node:${opts.authenticatedNodeId}` : `l2:${this.nodeId}`;
          const fn = (this.events as any).ingestRemoteAsync ?? (this.events as any).ingestRemote;
          return Promise.resolve(fn.call(this.events, events, cid));
        },
      } as any);
    }
    const info = await this.l2RpcServer.start();
    const l2Url = useTls ? info.url.replace(/^https:/i, 'h2s:') : info.url.replace(/^http:/i, 'h2:');
    this.l2RpcUrl = l2Url;
    this.l2RpcTlsActive = useTls;
    return { host: info.host, port: info.port, url: info.url, l2Url, tls: useTls };
  }

  /** Compute the L2 endpoint URL that a peer connecting to localAddress can reach (never advertises 0.0.0.0). */
  getL2AdvertiseEndpoint(localAddress?: string): string | undefined {
    if (!this.l2RpcUrl) return undefined;
    try {
      const httpUrl = new URL(this.l2RpcUrl.replace(/^h2s:/i, 'https:').replace(/^h2:/i, 'http:'));
      const port = httpUrl.port || (this.l2RpcTlsActive ? '443' : '80');
      const scheme = this.l2RpcTlsActive ? 'h2s://' : 'h2://';
      let host = String(localAddress || '').replace(/^::ffff:/i, '').trim();
      if (!host || host === '0.0.0.0' || host === '::') {
        const fallback = httpUrl.hostname;
        if (fallback && fallback !== '0.0.0.0' && fallback !== '::') host = fallback;
      }
      if (!host || host === '0.0.0.0' || host === '::') {
        const nets = os.networkInterfaces();
        outer: for (const list of Object.values(nets)) {
          for (const n of list || []) {
            if (n.family === 'IPv4' && !n.internal) { host = n.address; break outer; }
          }
        }
      }
      if (!host || host === '0.0.0.0') return undefined;
      const hostFormatted = host.includes(':') ? `[${host}]` : host;
      return `${scheme}${hostFormatted}:${port}`;
    } catch {
      return undefined;
    }
  }

  /** Fetch a peer's capabilities over signed L2 RPC (supports h2s:// TLS with SAS identity pinning). */
  async fetchPeerCapabilitiesOverL2(l2Endpoint: string, peerNodeId: string): Promise<Array<Record<string, any>> | null> {
    const origin = String(l2Endpoint).trim().replace(/\/+$/, '').replace(/^h2s:/i, 'https:').replace(/^h2:/i, 'http:');
    const tlsOpts = origin.startsWith('https:') ? await this.resolvePinnedL2TlsOptions(origin, peerNodeId) : undefined;
    const client = new H2RpcClient(origin, {
      nodeId: this.nodeId,
      timeoutMs: 10_000,
      ...(tlsOpts ? { tls: tlsOpts } : {}),
      getAuthHeaders: (method: string, path: string, bodyObj?: unknown) =>
        signRequestHeaders(this.remote, new URL(`${origin}${path}`).pathname, bodyObj, { method }) as unknown as Record<string, string>,
    });
    try {
      const res = await client.rpc<Array<Record<string, any>>>('capabilities.list', {}, { timeoutMs: 10_000 } as any);
      return Array.isArray(res) ? res : null;
    } finally {
      try { client.close(); } catch { /* ignore */ }
    }
  }

  /** Push signed revocation gossip records over L2 RPC (h2s:// TLS-pinned or h2://) and merge peer piggyback records back. */
  async pushRevocationGossipOverL2(
    l2Endpoint: string,
    peerNodeId: string,
    records: import('@pig/policy').SignedRevocationRecord[],
  ): Promise<{ ok: boolean; accepted: number; peerMergedAccepted: number }> {
    const origin = String(l2Endpoint).trim().replace(/\/+$/, '').replace(/^h2s:/i, 'https:').replace(/^h2:/i, 'http:');
    const tlsOpts = origin.startsWith('https:') ? await this.resolvePinnedL2TlsOptions(origin, peerNodeId) : undefined;
    const client = new H2RpcClient(origin, {
      nodeId: this.nodeId,
      timeoutMs: 10_000,
      ...(tlsOpts ? { tls: tlsOpts } : {}),
      getAuthHeaders: (method: string, path: string, bodyObj?: unknown) =>
        signRequestHeaders(this.remote, new URL(`${origin}${path}`).pathname, bodyObj, { method }) as unknown as Record<string, string>,
    });
    try {
      const res = await client.rpc<Record<string, any>>('revocations.gossip', { records }, { timeoutMs: 10_000 } as any);
      let peerMergedAccepted = 0;
      if (res && Array.isArray(res.records) && res.records.length > 0) {
        const merged = this.policy.applyRevocationGossip(res.records, {
          senderNodeId: peerNodeId,
          isIssuerTrusted: (pub: string) => isTrustedRevocationIssuer(this, pub),
        });
        peerMergedAccepted = merged.accepted;
      }
      return { ok: res?.ok === true, accepted: Number(res?.accepted ?? 0), peerMergedAccepted };
    } finally {
      try { client.close(); } catch { /* ignore */ }
    }
  }

  /** Record an authenticated peer's L2 endpoint and mirror its advertised capabilities under that peer's nodeId. */
  registerPeerL2Endpoint(peerNodeId: string, l2Endpoint: string, remoteCaps?: Array<Record<string, any>>): void {
    if (!peerNodeId || peerNodeId === this.nodeId || !/^h2s?:\/\//i.test(String(l2Endpoint || ''))) return;
    this.peerL2Endpoints.set(peerNodeId, { endpoint: String(l2Endpoint).replace(/\/+$/, ''), updatedAt: Date.now() });
    if (!Array.isArray(remoteCaps)) return;

    const nextIds = new Set<string>();
    for (const d of remoteCaps) {
      if (!d || typeof d.capabilityId !== 'string' || !d.capabilityId) continue;
      nextIds.add(d.capabilityId);
      // Register by (capabilityId, peerNodeId) so local records under localNodeId are never overwritten.
      const { handler: _h, unitHost: _u, ...rest } = d;
      (this.capabilities as any).register({
        ...rest,
        capabilityId: d.capabilityId,
        nodeId: peerNodeId,
        endpointUrl: String(l2Endpoint).replace(/\/+$/, ''),
        endpointType: 'l2',
      });
    }
    const prevIds = this.peerL2SyncedCaps.get(peerNodeId) || new Set<string>();
    for (const oldId of prevIds) {
      if (!nextIds.has(oldId)) {
        try { (this.capabilities as any).unregister(oldId, peerNodeId); } catch { /* already absent */ }
      }
    }
    this.peerL2SyncedCaps.set(peerNodeId, nextIds);
  }

  stop(): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopPromise = this.performStop().catch((err) => {
      this.logger.error?.(err, 'NodeRuntime.stop encountered an error');
    });
    return this.stopPromise;
  }

  private async performStop(): Promise<void> {
    this.stoppedFlag = true;
    this.started = false;
    if (this.mcpExternalManager) {
      try { await this.mcpExternalManager.closeAll(); } catch { /* ignore */ }
    }
    if (this.otlpExporter) {
      try { await this.stopOtlpTraceExporter(); } catch { /* ignore */ }
    }
    if (this.browserTabBridgeManager) {
      try { await this.browserTabBridgeManager.stop(); } catch { /* ignore */ }
    }
    try { this.routine.stopTimer(); } catch { /* ignore */ }
    try { this.workflow.stopTriggerTimer?.(); } catch { /* ignore */ }
    try { (this.connectivity as any)?.stop?.(); } catch { /* ignore */ }
    try { await Promise.resolve(this.lanDiscovery?.stop()); } catch { /* ignore */ }
    if (this.calcProbeTimer) { clearInterval(this.calcProbeTimer); this.calcProbeTimer = undefined; }
    if (this.lanPeersCleanupTimer) { clearInterval(this.lanPeersCleanupTimer); this.lanPeersCleanupTimer = undefined; }
    if (this.powerWatchTimer) { clearInterval(this.powerWatchTimer); this.powerWatchTimer = undefined; }
    if (this.tailscaleSyncTimer) { clearTimeout(this.tailscaleSyncTimer); this.tailscaleSyncTimer = undefined; }

    // 摄像头会话关闭（清理所有 session idleTimer 与采集后端）
    try { (this.camera as any)?.close?.(); } catch { /* ignore */ }
    // 卸载 ContextBroker 内部 sweep interval
    try { (this.context as any)?.dispose?.(); } catch { /* ignore */ }
    try { this.policyEventsUnsub?.(); } catch { /* ignore */ }
    try { this.connectivityUnsub?.(); } catch { /* ignore */ }
    try { this.contextSituationUnsub?.(); } catch { /* ignore */ }
    this.policyEventsUnsub = undefined;
    this.connectivityUnsub = undefined;
    this.contextSituationUnsub = undefined;

    if (this.l2RpcServer) {
      try { await this.l2RpcServer.stop(); } catch { /* ignore */ }
      this.l2RpcServer = undefined;
      this.l2RpcUrl = undefined;
    }
    if (this.httpServer) {
      try { await this.httpServer.stop(); } catch { /* ignore */ }
      this.httpServer = undefined;
      this.httpUrl = undefined;
      this.httpPort = undefined;
    }

    // 插件模型真实释放（disposeModels 可能返回 Promise，显式 await 一次）
    try { await Promise.resolve((this.pluginEcosystem as any)?.disposeModels?.()); } catch { /* ignore */ }

    // Stop all subprocess Unit Hosts (children reaped).
    await Promise.allSettled(this.unitHosts.map((h) => h.stop()));
    try { await this.lifecycle.stop(3000); } catch { /* ignore */ }

    // Close component handles that own timers or auxiliary DBs.
    const callOn = (obj: any, method: string): void => {
      try { if (obj && typeof obj[method] === 'function') obj[method](); } catch { /* ignore */ }
    };

    callOn(this.gateway, 'closeRemoteClients');
    callOn(this.workflow, 'close');
    callOn(this.remote, 'close');
    callOn(this.chat, 'close');
    callOn(this.evolution, 'close');
    callOn(this.events, 'stopAutoFlush');
    callOn(this.events, 'close');
    callOn(this.policy, 'close');
    // DataCore owns manifest.db and search index DB handles — must close before directory removal.
    callOn(this.scenarioBridge, 'close');
    callOn(this.data, 'close');
    try { this.energyAutonomyController?.stop(); } catch { /* ignore */ }
    this.energyAutonomyController = undefined;
    callOn(this.energy, 'stopModeScheduleLoop');

    // Finally close shared SQLite handles (Windows file lock release).
    try { this.memoryDb.close(); } catch { /* ignore */ }
    try { this.db.close(); } catch { /* ignore */ }
  }
}
