import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PigException } from '@pig/contract';
import { MiniWsClient } from './ws-client.js';
import { buildSafeChildEnv, isExternalToolAllowed, killProcessTree, runAcpTurn, DEFAULT_EXTERNAL_WRITE_TOOL_KINDS } from './acp-stdio.js';
import type { ExternalPermissionGrant } from './acp-stdio.js';

export interface ExternalAgentInfo {
  id: string;
  label: string;
  channel: 'dsh-go-host' | 'cli' | 'acp';
  backendId?: string;
  kind?: string;
  status: 'ready' | 'not-installed' | 'broken';
  detail?: string;
}

export interface ExternalAgentBridgeConfig {
  preferDshGoHost?: boolean;
  defaultAgents?: string[];
  dshGoHostJsonPath?: string;
  dshAcpEntry?: string;
  dshDevRoot?: string;
  extraBinDirs?: string[];
  timeoutMs?: number;
  allowRemoteDshGoHost?: boolean;
  customAcpAgents?: Array<{ id: string; label?: string; command: string; args?: string[] }>;
}

export interface ExternalInvokeInput {
  agentId?: string;
  prompt: string;
  cwd?: string;
  sessionId?: string;
  allowWrite?: boolean;
  permissionGrant?: ExternalPermissionGrant;
  timeoutMs?: number;
  signal?: AbortSignal;
  onEvent?: (e: { type: string; text?: string; title?: string }) => void;
}

export interface ExternalInvokeResult {
  ok: true;
  agentId: string;
  label: string;
  channel: 'dsh-go-host' | 'cli' | 'acp';
  sessionId?: string;
  answer: string;
  allowWrite: boolean;
  durationMs: number;
  stopReason?: string;
  attempts?: Array<{ agent: string; ok: boolean; error?: string }>;
}

interface ResolvedBinary {
  file: string;
  argsPrefix: string[];
  viaShell: boolean;
}

const KNOWN_BINS: Record<string, { label: string; cliKind?: 'codex' | 'claude' | 'opencode'; acpArgs?: string[] }> = {
  codex: { label: 'Codex', cliKind: 'codex' },
  claude: { label: 'Claude Code', cliKind: 'claude' },
  opencode: { label: 'OpenCode', cliKind: 'opencode', acpArgs: ['acp'] },
  kimi: { label: 'Kimi', acpArgs: ['acp'] },
  dsh: { label: 'DeepSeek Harness（DSH 本体）' },
  gemini: { label: 'Gemini CLI', acpArgs: ['--acp'] },
  qwen: { label: 'Qwen Code', acpArgs: ['--acp'] },
};

function isLoopbackUrl(raw: string): boolean {
  try {
    const h = new URL(raw).hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h.startsWith('127.');
  } catch {
    return false;
  }
}

export function parseCmdEntry(cmdFile: string): { kind: 'node' | 'exe'; target: string } | null {
  try {
    const text = fs.readFileSync(cmdFile, 'utf8');
    const dir = path.dirname(cmdFile);
    for (const ext of ['mjs', 'cjs', 'js', 'exe']) {
      const re = new RegExp('["\'](%~?dp0[^"\']+\\.' + ext + ')["\']', 'gi');
      let m: RegExpExecArray | null;
      while ((m = re.exec(text)) !== null) {
        const rel = m[1].replace(/^%~?dp0%?/i, '').replace(/^[\\/]+/, '');
        const full = path.resolve(dir, rel);
        if (fs.existsSync(full)) return { kind: ext === 'exe' ? 'exe' : 'node', target: full };
      }
    }
  } catch { /* unreadable */ }
  return null;
}

function resolveAllowedToolKinds(grant?: ExternalPermissionGrant): string[] {
  return Array.isArray(grant?.allowedToolKinds) ? grant.allowedToolKinds.map(String) : [...DEFAULT_EXTERNAL_WRITE_TOOL_KINDS];
}

/** 构造外部 CLI 参数：只使用经 --help 或官方 CLI 文档核实的参数。 */
export function buildExternalCliArgs(
  binName: string,
  input: { prompt: string; sessionId?: string; allowWrite: boolean; cwd: string; permissionGrant?: ExternalPermissionGrant },
): string[] {
  if (binName === 'codex') {
    const kinds = resolveAllowedToolKinds(input.permissionGrant);
    const args = [
      'exec', '--json', '--skip-git-repo-check', '-c', 'approval_policy="never"',
      '-C', input.cwd, '--sandbox', input.allowWrite ? 'workspace-write' : 'read-only',
    ];
    // Codex workspace-write 沙箱将命令写入限制在工作区；未授予 fetch 权限时关闭内建联网搜索
    if (!kinds.includes('fetch')) args.push('--web-search', 'disabled');
    if (input.sessionId) args.push('resume', input.sessionId);
    args.push('-');
    return args;
  }
  if (binName === 'claude') {
    const args = ['-p', '--output-format', 'json', '--permission-mode', input.allowWrite ? 'acceptEdits' : 'plan'];
    if (input.allowWrite) {
      const kinds = new Set(resolveAllowedToolKinds(input.permissionGrant).map((k) => k.toLowerCase()));
      const tools = new Set<string>();
      if (kinds.has('read')) tools.add('Read');
      if (kinds.has('search')) { tools.add('Glob'); tools.add('Grep'); }
      if (kinds.has('edit')) { tools.add('Edit'); tools.add('Write'); tools.add('NotebookEdit'); }
      if (kinds.has('fetch')) tools.add('WebFetch');
      if (kinds.has('execute')) tools.add('Bash');
      args.push('--tools', [...tools].join(','), '--permission-prompts', 'none');
    }
    if (input.sessionId) args.push('--resume', input.sessionId);
    return args;
  }
  if (binName === 'opencode') {
    const args = ['run', '--format', 'json'];
    // Official `opencode run --help`: --agent selects built-in agent (plan = read-only planning agent); never add --auto.
    if (!input.allowWrite) args.push('--agent', 'plan');
    if (input.sessionId) args.push('--session', input.sessionId);
    args.push(input.prompt);
    return args;
  }
  if (binName === 'kimi') {
    // Verified `kimi --help`: --plan starts plan mode, --session resumes session, -p runs one prompt non-interactively.
    const args: string[] = [];
    if (!input.allowWrite) args.push('--plan');
    if (input.sessionId) args.push('--session', input.sessionId);
    args.push('-p', input.prompt);
    return args;
  }
  return ['-p', input.prompt];
}

/** Child environment overrides for CLI invocations: OpenCode read-only hard permission rules via OPENCODE_CONFIG_CONTENT. */
export function buildExternalCliEnv(
  binName: string,
  input: { allowWrite: boolean },
  baseEnv?: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...(baseEnv ?? buildSafeChildEnv()) };
  if (binName === 'opencode' && input.allowWrite !== true) {
    let existing: Record<string, unknown> = {};
    const raw = env.OPENCODE_CONFIG_CONTENT;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) existing = parsed as Record<string, unknown>;
      } catch { /* ignore malformed ambient inline config; write clean deny config */ }
    }
    const prevPerm = existing.permission && typeof existing.permission === 'object' && !Array.isArray(existing.permission)
      ? existing.permission as Record<string, unknown>
      : {};
    // Deny rules placed last so they override ambient/user config allow rules (verified via `opencode agent list`).
    env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      ...existing,
      permission: {
        ...prevPerm,
        edit: 'deny',
        bash: 'deny',
        webfetch: 'deny',
        task: 'deny',
      },
    });
  }
  return env;
}

export class ExternalAgentBridge {
  private binCache = new Map<string, { at: number; bin: ResolvedBinary | null }>();
  private hostBackendsCache?: { at: number; backends: any[] };

  constructor(
    private readonly opts: {
      workspaceDir?: string;
      config?: ExternalAgentBridgeConfig;
      logger?: { warn?: (...args: any[]) => void; info?: (...args: any[]) => void };
    } = {},
  ) {}

  private get config(): ExternalAgentBridgeConfig {
    return this.opts.config || {};
  }

  private get defaultCwd(): string {
    return this.opts.workspaceDir || process.cwd();
  }

  private defaultAgentOrder(): string[] {
    if (this.config.defaultAgents?.length) return this.config.defaultAgents;
    return isTermuxOrAndroid() ? ['dsh', 'opencode', 'codex', 'kimi'] : ['codex', 'dsh', 'opencode', 'kimi', 'claude'];
  }

  isTermuxOrAndroid(): boolean {
    return isTermuxOrAndroid();
  }

  private resolveDshAcpLaunch(): { file: string; args: string[]; label: string } | null {
    if (this.config.dshAcpEntry) {
      const entry = path.resolve(this.config.dshAcpEntry);
      if (fs.existsSync(entry)) return { file: process.execPath, args: [entry, '--profile', 'acp'], label: 'DeepSeek Harness（DSH 本体 ACP）' };
    }
    const home = os.homedir();
    const binCandidates: string[] = [];
    const pushDshLib = (dshPkgDir: string) => binCandidates.push(path.join(dshPkgDir, 'lib', 'bin.js'));
    pushDshLib(path.join(home, '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh'));
    const dshDevRoot = this.config.dshDevRoot || process.env.PIG_DSH_DEV_ROOT || '';
    if (dshDevRoot && fs.existsSync(dshDevRoot)) {
      try {
        for (const sub of fs.readdirSync(dshDevRoot)) {
          pushDshLib(path.join(dshDevRoot, sub, 'node_modules', '@deepseek-ai', 'dsh'));
        }
      } catch { /* unreadable */ }
    }
    if (process.env.PREFIX) binCandidates.push(path.join(process.env.PREFIX, 'lib', 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js'));

    const hasAcpBundle = (binJs: string) => {
      const nmRoot = path.resolve(path.dirname(binJs), '..', '..', '..');
      const localBundle = path.join(nmRoot, '@deepseek-ai', 'dsh-acp-app');
      const profileBundle = path.join(home, '.dsh', 'profiles', 'node_modules', '@deepseek-ai', 'dsh-acp-app');
      return fs.existsSync(localBundle) || fs.existsSync(profileBundle);
    };

    for (const binJs of binCandidates) {
      try {
        if (!fs.existsSync(binJs)) continue;
        const resolvedReal = fs.realpathSync(binJs);
        if (!hasAcpBundle(resolvedReal)) continue;
        return { file: process.execPath, args: [binJs, '--profile', 'acp'], label: 'DeepSeek Harness（DSH 本体 ACP）' };
      } catch { /* try next */ }
    }

    // Fallback: Termux / PATH `dsh` binary with an installed `acp` profile bundle
    const termuxDsh = process.env.PREFIX ? path.join(process.env.PREFIX, 'bin', 'dsh') : null;
    if (termuxDsh && fs.existsSync(termuxDsh)) {
      return { file: termuxDsh, args: ['--profile', 'acp'], label: 'DeepSeek Harness（Termux dsh ACP）' };
    }
    return null;
  }

  inspectMobileAgentEnvironment(): Record<string, any> {
    const prefix = process.env.PREFIX || '/data/data/com.termux/files/usr';
    const inTermux = isTermuxOrAndroid();
    const binOf = (name: string) => {
      const candidates = inTermux ? [path.join(prefix, 'bin', name)] : [];
      const r = this.resolveBinary(name);
      const paths = [...new Set([...candidates, ...(r ? [r.file] : [])])];
      for (const p of paths) {
        try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return { installed: true, path: p }; } catch { /* ignore */ }
      }
      return { installed: false, path: null };
    };
    const dshAcp = this.resolveDshAcpLaunch();
    return {
      isAndroid: process.platform === 'android',
      isTermuxOrAndroid: inTermux,
      prefix,
      localDsh: { available: Boolean(dshAcp), via: dshAcp ? 'dsh-acp-stdio' : null },
      termuxPackages: {
        dsh: binOf('dsh'),
        opencode: binOf('opencode'),
        codex: binOf('codex'),
      },
      installHints: [
        ...(!binOf('opencode').installed ? [{ package: 'opencode', command: 'pkg install opencode', note: 'Termux 官方源原生编程智能体包，内置 opencode acp' }] : []),
        ...(!binOf('codex').installed ? [{ package: 'codex', command: 'pkg install codex', note: 'Termux 官方源 Codex 编程智能体包，支持 codex exec 非交互执行' }] : []),
      ],
    };
  }

  resolveBinary(name: string): ResolvedBinary | null {
    const cached = this.binCache.get(name);
    if (cached && Date.now() - cached.at < 30_000) return cached.bin;
    let found: ResolvedBinary | null = null;
    const candidates: string[] = [];
    const dirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
    if (process.env.PREFIX) dirs.push(path.join(process.env.PREFIX, 'bin'));
    dirs.push(path.dirname(process.execPath));
    if (process.env.APPDATA) dirs.push(path.join(process.env.APPDATA, 'npm'));
    for (const d of this.config.extraBinDirs || []) if (d && !dirs.includes(d)) dirs.push(d);
    if (process.platform !== 'win32') dirs.push(path.join(os.homedir(), '.local', 'bin'), '/usr/local/bin');

    const tryFile = (p: string): ResolvedBinary | null => {
      if (!fs.existsSync(p)) return null;
      try { if (!fs.statSync(p).isFile()) return null; } catch { return null; }
      if (p.toLowerCase().endsWith('.exe')) return { file: p, argsPrefix: [], viaShell: false };
      if (p.toLowerCase().endsWith('.cmd') || p.toLowerCase().endsWith('.bat')) {
        const entry = parseCmdEntry(p);
        if (entry?.kind === 'node') return { file: process.execPath, argsPrefix: [entry.target], viaShell: false };
        if (entry?.kind === 'exe') return { file: entry.target, argsPrefix: [], viaShell: false };
        return null;
      }
      if (process.platform !== 'win32') return { file: p, argsPrefix: [], viaShell: false };
      return null;
    };

    if (path.isAbsolute(name) || name.includes('/') || name.includes('\\')) {
      candidates.push(name);
      if (process.platform === 'win32' && !/\.(exe|cmd|bat)$/i.test(name)) candidates.push(name + '.exe', name + '.cmd');
    } else {
      for (const d of dirs) {
        if (process.platform === 'win32') {
          candidates.push(path.join(d, name + '.exe'), path.join(d, name + '.cmd'));
        } else {
          candidates.push(path.join(d, name));
        }
      }
    }
    for (const c of candidates) {
      found = tryFile(c);
      if (found) break;
    }
    this.binCache.set(name, { at: Date.now(), bin: found });
    return found;
  }

  private dshGoHostConfig(): { url: string; token: string; configPath: string } | null {
    const cfgPath = this.config.dshGoHostJsonPath
      || process.env.PIG_DSH_GO_HOST_JSON
      || path.join(os.homedir(), '.dsh-go', 'agents', 'host.json');
    try {
      if (!fs.existsSync(cfgPath)) return null;
      const j = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
      const url = String(j?.url || '').trim().replace(/\/+$/, '');
      const token = String(j?.token || '');
      if (!url || !token) return null;
      if (!isLoopbackUrl(url) && this.config.allowRemoteDshGoHost !== true) {
        this.opts.logger?.warn?.(`DSH Go host URL ${url} is not loopback; refusing to send token`);
        return null;
      }
      return { url, token, configPath: cfgPath };
    } catch {
      return null;
    }
  }

  async getDshGoHostBackends(forceRefresh = false): Promise<{ available: boolean; url?: string; backends: any[]; error?: string }> {
    if (this.config.preferDshGoHost === false) return { available: false, backends: [], error: 'preferDshGoHost=false' };
    const hc = this.dshGoHostConfig();
    if (!hc) return { available: false, backends: [], error: 'host.json not found or missing credentials' };
    if (!forceRefresh && this.hostBackendsCache && Date.now() - this.hostBackendsCache.at < 3000) {
      return { available: true, url: hc.url, backends: this.hostBackendsCache.backends };
    }
    try {
      const res = await fetch(`${hc.url}/dsh-go/v1/agent-backends`, {
        headers: { Authorization: `Bearer ${hc.token}` },
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body: any = await res.json();
      const backends = Array.isArray(body?.backends) ? body.backends : [];
      this.hostBackendsCache = { at: Date.now(), backends };
      return { available: true, url: hc.url, backends };
    } catch (e) {
      return { available: false, url: hc.url, backends: [], error: (e as Error).message || String(e) };
    }
  }

  async listAgents(): Promise<{ host: { available: boolean; url?: string; error?: string }; platform: Record<string, any>; agents: ExternalAgentInfo[] }> {
    const hostRes = await this.getDshGoHostBackends();
    const out: ExternalAgentInfo[] = [];
    const seen = new Set<string>();

    if (hostRes.available) {
      for (const b of hostRes.backends) {
        const id = `dshgo:${String(b.id)}`;
        if (seen.has(id)) continue;
        seen.add(id);
        const ready = b.installed && b.status === 'ready';
        out.push({
          id,
          label: `${b.label || b.id}（DSH Go）`,
          channel: 'dsh-go-host',
          backendId: String(b.id),
          kind: b.kind,
          status: ready ? 'ready' : b.installed ? 'broken' : 'not-installed',
          detail: b.status === 'ready' ? undefined : (b.hint || b.diagnostic || b.status),
        });
      }
    }

    for (const [name, meta] of Object.entries(KNOWN_BINS)) {
      if (name === 'dsh') {
        const dshLaunch = this.resolveDshAcpLaunch();
        out.push({
          id: 'dsh',
          label: 'DeepSeek Harness（DSH 本体 ACP）',
          channel: 'acp',
          status: dshLaunch ? 'ready' : 'not-installed',
          detail: dshLaunch ? undefined : '未找到含 @deepseek-ai/dsh-acp-app 的 DSH 安装；可在配置 externalAgents.dshAcpEntry 指定入口',
        });
        continue;
      }
      const bin = this.resolveBinary(name);
      if (!bin) {
        out.push({ id: `cli:${name}`, label: `${meta.label}（CLI 直连）`, channel: 'cli', status: 'not-installed' });
        continue;
      }
      out.push({
        id: `cli:${name}`,
        label: `${meta.label}（CLI 直连）`,
        channel: 'cli',
        status: 'ready',
      });
      if (meta.acpArgs?.length && name !== 'dsh') {
        const aid = `acp:${name}`;
        if (!seen.has(aid)) {
          seen.add(aid);
          out.push({ id: aid, label: `${meta.label}（ACP stdio）`, channel: 'acp', status: 'ready' });
        }
      }
    }

    for (const custom of this.config.customAcpAgents || []) {
      const bin = this.resolveBinary(custom.command);
      out.push({
        id: `acp:${custom.id}`,
        label: `${custom.label || custom.id}（自定义 ACP）`,
        channel: 'acp',
        status: bin ? 'ready' : 'not-installed',
      });
    }

    return {
      host: { available: hostRes.available, url: hostRes.url, error: hostRes.error },
      platform: { isTermuxOrAndroid: this.isTermuxOrAndroid(), ...this.inspectMobileAgentEnvironment() },
      agents: out,
    };
  }

  private async resolveTarget(input: ExternalInvokeInput): Promise<{
    mode: 'host'; backendId: string; label: string;
  } | {
    mode: 'cli'; binName: string; label: string;
  } | {
    mode: 'acp'; file: string; args: string[]; label: string; agentId: string;
  }> {
    const raw = String(input.agentId || '').trim();
    const host = await this.getDshGoHostBackends();

    const findHostBackend = (name: string): any | undefined => {
      const ready = host.backends.filter(b => b.installed && b.status === 'ready');
      return ready.find(b => b.id === name)
        || ready.find(b => String(b.id).toLowerCase() === name.toLowerCase())
        || ready.find(b => b.label && String(b.label).toLowerCase() === name.toLowerCase())
        || ready.find(b => b.kind === 'acp' && String(b.label || '').toLowerCase() === name.toLowerCase());
    };

    const resolveLocalAcp = (name: string): { file: string; args: string[] } | null => {
      if (name === 'dsh') {
        const l = this.resolveDshAcpLaunch();
        return l ? { file: l.file, args: l.args } : null;
      }
      const custom = (this.config.customAcpAgents || []).find(c => c.id === name || c.command === name);
      if (custom) {
        const bin = this.resolveBinary(custom.command);
        return bin ? { file: bin.file, args: [...bin.argsPrefix, ...(custom.args || [])] } : null;
      }
      const meta = KNOWN_BINS[name];
      if (meta?.acpArgs) {
        const bin = this.resolveBinary(name);
        if (bin) return { file: bin.file, args: [...bin.argsPrefix, ...meta.acpArgs] };
      }
      return null;
    };

    if (!raw || raw === 'auto') {
      for (const candidate of this.defaultAgentOrder()) {
        try {
          if (host.available) {
            const hb = findHostBackend(candidate) || host.backends.find(b => b.installed && b.status === 'ready' && String(b.label || '').toLowerCase() === candidate.toLowerCase());
            if (hb) return { mode: 'host', backendId: String(hb.id), label: `${hb.label || hb.id}（DSH Go）` };
          }
          const lower = candidate.toLowerCase();
          if (KNOWN_BINS[lower]?.cliKind && this.resolveBinary(lower)) return { mode: 'cli', binName: lower, label: KNOWN_BINS[lower].label };
          const acp = resolveLocalAcp(lower);
          if (acp) return { mode: 'acp', ...acp, label: KNOWN_BINS[lower]?.label || lower, agentId: lower };
        } catch { /* try next */ }
      }
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', '当前没有可用的外部智能体（DSH Go Host 未在线，且未找到 Codex/Claude/OpenCode/Kimi CLI）');
    }

    if (raw.startsWith('dshgo:')) {
      const bid = raw.slice('dshgo:'.length);
      if (!host.available) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `DSH Go Host 未在线：${host.error || '不可用'}`);
      const hb = host.backends.find(b => b.id === bid);
      if (!hb || !hb.installed || hb.status !== 'ready') throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `DSH Go 后端 ${bid} 未就绪（${hb?.hint || hb?.status || '不存在'}）`);
      return { mode: 'host', backendId: bid, label: `${hb.label || bid}（DSH Go）` };
    }

    if (raw.startsWith('cli:')) {
      const bn = raw.slice('cli:'.length).toLowerCase();
      if (!KNOWN_BINS[bn]?.cliKind && bn !== 'kimi') throw new PigException('PIG_INVALID_ARGUMENT', `不支持的 CLI 直连智能体: ${bn}`);
      if (!this.resolveBinary(bn)) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `本机未找到命令 ${bn}`);
      return { mode: 'cli', binName: bn, label: KNOWN_BINS[bn]?.label || bn };
    }

    // Bare name or acp:... id
    const bare = raw.startsWith('acp:') && !host.available ? raw.slice('acp:'.length) : raw;
    if (host.available) {
      const hb = findHostBackend(raw) || (raw === 'kimi' ? host.backends.find(b => b.installed && b.status === 'ready' && b.kind === 'acp' && String(b.label || '').toLowerCase() === 'kimi') : undefined);
      if (hb) return { mode: 'host', backendId: String(hb.id), label: `${hb.label || hb.id}（DSH Go）` };
    }

    const lower = bare.toLowerCase();
    if (KNOWN_BINS[lower]?.cliKind && this.resolveBinary(lower)) {
      return { mode: 'cli', binName: lower, label: KNOWN_BINS[lower].label };
    }
    const acp = resolveLocalAcp(lower);
    if (acp) return { mode: 'acp', ...acp, label: KNOWN_BINS[lower]?.label || lower, agentId: lower };
    if (lower === 'kimi' && this.resolveBinary('kimi')) return { mode: 'cli', binName: 'kimi', label: 'Kimi' };

    throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `智能体 ${raw} 当前不可用（DSH Go ${host.available ? '在线但无该就绪后端' : '离线'}，本机 CLI/ACP 亦未找到）`);
  }

  async invoke(input: ExternalInvokeInput): Promise<ExternalInvokeResult> {
    const prompt = String(input.prompt || '').trim();
    if (!prompt) throw new PigException('PIG_INVALID_ARGUMENT', 'prompt 不能为空');
    const cwd = path.resolve(input.cwd || this.defaultCwd);
    if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
      throw new PigException('PIG_INVALID_ARGUMENT', `工作目录不存在: ${cwd}`);
    }
    const allowWrite = input.allowWrite === true;
    const timeoutMs = Math.min(Math.max(Number(input.timeoutMs || this.config.timeoutMs || 180_000), 5_000), 900_000);
    const permissionGrant: ExternalPermissionGrant | undefined = allowWrite
      ? {
          cwdRoot: cwd,
          allowedToolKinds: resolveAllowedToolKinds(input.permissionGrant),
          ...(input.permissionGrant?.permitId ? { permitId: String(input.permissionGrant.permitId) } : {}),
        }
      : undefined;
    const boundInput: ExternalInvokeInput = { ...input, cwd, allowWrite, ...(permissionGrant ? { permissionGrant } : {}) };

    const rawAgent = String(input.agentId || '').trim();
    const isAuto = !rawAgent || rawAgent === 'auto';
    const attempts: Array<{ agent: string; ok: boolean; error?: string }> = [];

    if (isAuto) {
      const candidates: Array<{ agentId: string; labelHint?: string }> = [];
      for (const name of this.defaultAgentOrder()) candidates.push({ agentId: name });
      let lastErr: PigException | undefined;
      for (const c of candidates) {
        const t0 = Date.now();
        try {
          const r = await this.invokeOne({ ...boundInput, agentId: c.agentId, prompt, cwd, allowWrite, timeoutMs });
          attempts.push({ agent: c.agentId, ok: true });
          return { ...r, allowWrite, durationMs: Date.now() - t0, ...(attempts.length > 1 ? { attempts } : {} as any) } as ExternalInvokeResult & { attempts?: typeof attempts };
        } catch (e) {
          const pe: PigException = e instanceof PigException ? e : new PigException('PIG_UPSTREAM_ERROR', (e as Error).message || String(e));
          attempts.push({ agent: c.agentId, ok: false, error: pe.message });
          lastErr = pe;
          if (input.signal?.aborted || pe.code === 'PIG_CANCELLED' || pe.code === 'PIG_TIMEOUT') throw pe;
          // Never retry a different agent after a write-mode failure that might have started side effects.
          if (allowWrite && pe.code !== 'PIG_CAPABILITY_UNAVAILABLE') throw pe;
        }
      }
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `所有可用外部智能体均未能完成：${attempts.map(a => `${a.agent}(${a.error || '失败'})`).join('；')}`, { details: { attempts } });
    }

    return this.invokeOne({ ...boundInput, prompt, cwd, allowWrite, timeoutMs });
  }

  private async invokeOne(input: ExternalInvokeInput & { cwd: string; allowWrite: boolean; timeoutMs: number }): Promise<ExternalInvokeResult> {
    const t0 = Date.now();
    const { prompt, cwd, allowWrite, timeoutMs } = input;
    const target = await this.resolveTarget({ ...input, prompt });
    if (target.mode === 'host') {
      const r = await this.invokeViaHost(target.backendId, { ...input, prompt, cwd, allowWrite, timeoutMs });
      return { ...r, label: target.label, allowWrite, durationMs: Date.now() - t0 };
    }
    if (target.mode === 'cli') {
      const r = await this.invokeViaCli(target.binName, { ...input, prompt, cwd, allowWrite, timeoutMs });
      return { ...r, label: target.label, allowWrite, durationMs: Date.now() - t0 };
    }
    const r = await runAcpTurn({
      file: target.file,
      args: target.args,
      cwd,
      prompt,
      ...(input.sessionId ? { sessionId: input.sessionId } : {}),
      allowWrite,
      ...(input.permissionGrant ? { permissionGrant: input.permissionGrant } : {}),
      timeoutMs,
      ...(input.signal ? { signal: input.signal } : {}),
      ...(input.onEvent ? { onEvent: input.onEvent } : {}),
    });
    return {
      ok: true,
      agentId: target.agentId,
      label: target.label,
      channel: 'acp',
      sessionId: r.sessionId,
      answer: r.text || '（外部智能体未返回文本内容）',
      allowWrite,
      durationMs: Date.now() - t0,
      ...(r.stopReason ? { stopReason: r.stopReason } : {}),
    };
  }

  private async invokeViaCli(binName: string, input: ExternalInvokeInput & { cwd: string; allowWrite: boolean; timeoutMs: number }): Promise<{ ok: true; agentId: string; channel: 'cli'; sessionId?: string; answer: string; stopReason?: string }> {
    const bin = this.resolveBinary(binName);
    if (!bin) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `CLI 未找到: ${binName}`);
    const args = buildExternalCliArgs(binName, input);

    const fullArgs = [...bin.argsPrefix, ...args];
    return new Promise((resolve, reject) => {
      let proc: ChildProcessWithoutNullStreams;
      try {
        proc = spawn(bin.file, fullArgs, {
          cwd: input.cwd,
          env: buildExternalCliEnv(binName, input, buildSafeChildEnv()),
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
          shell: false,
        });
      } catch (e) {
        reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `CLI 启动失败: ${(e as Error).message}`));
        return;
      }
      let stdout = '';
      let stderr = '';
      let settled = false;
      const timer = setTimeout(() => finish(new PigException('PIG_TIMEOUT', `${binName} 执行超时 (${input.timeoutMs}ms)`)), input.timeoutMs);
      const onAbort = () => finish(new PigException('PIG_CANCELLED', `${binName} 调用已取消`));
      input.signal?.addEventListener('abort', onAbort, { once: true });

      function finish(err: Error | null, out?: any) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        input.signal?.removeEventListener('abort', onAbort);
        try { proc.stdin.destroy(); } catch { /* ignore */ }
        if (err && proc.exitCode === null && proc.signalCode === null) {
          try {
            if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
            else killProcessTree(proc);
          } catch { /* ignore */ }
        }
        if (err) reject(err);
        else resolve(out);
      }

      proc.stdout.on('data', (c: Buffer) => {
        stdout += c.toString('utf8');
        if (stdout.length > 20 * 1024 * 1024) finish(new PigException('PIG_UPSTREAM_ERROR', `${binName} 输出超过 20MB 上限`));
      });
      proc.stderr.on('data', (c: Buffer) => {
        stderr = (stderr + c.toString('utf8')).slice(-8000);
      });
      proc.on('error', (err) => finish(new PigException('PIG_CAPABILITY_UNAVAILABLE', `${binName} 子进程错误: ${err.message}`)));
      proc.on('exit', (code) => {
        if (settled) return;
        if (code !== 0) {
          let specificErr = '';
          try {
            const whole = JSON.parse(stdout.trim());
            if (whole && typeof whole.result === 'string') specificErr = whole.result;
          } catch { /* JSONL stream */ }
          for (const line of stdout.split('\n')) {
            try {
              const ev = JSON.parse(line.trim());
              if (ev.type === 'turn.failed' && ev.error?.message) specificErr = String(ev.error.message);
              else if (ev.type === 'error' && ev.message && !specificErr) specificErr = String(ev.message);
            } catch { /* non-json line */ }
          }
          finish(new PigException('PIG_UPSTREAM_ERROR', `${binName} 调用失败: ${specificErr || (stderr || stdout).trim().slice(-500)}`));
          return;
        }
        try {
          if (binName === 'codex') {
            let sessionId: string | undefined;
            const messages: string[] = [];
            const otherLines: string[] = [];
            for (const line of stdout.split('\n')) {
              const s = line.trim();
              if (!s) continue;
              try {
                const ev = JSON.parse(s);
                if (ev.thread_id && !sessionId) sessionId = String(ev.thread_id);
                if (ev.threadId && !sessionId) sessionId = String(ev.threadId);
                const item = ev.item || ev.payload;
                if ((ev.type === 'item.completed' || ev.type === 'response_item' || ev.type === 'item.done') && item) {
                  if (item.type === 'agent_message' || (item.type === 'message' && item.role === 'assistant')) {
                    if (typeof item.text === 'string') messages.push(item.text);
                    else if (Array.isArray(item.content)) {
                      const t = item.content.map((c: any) => c?.text || '').join('');
                      if (t) messages.push(t);
                    }
                  }
                }
              } catch { otherLines.push(s); }
            }
            const text = messages.length ? messages[messages.length - 1] : otherLines.filter(l => l && !l.startsWith('{')).join('\n');
            if (!text.trim()) { finish(new PigException('PIG_UPSTREAM_ERROR', `codex 未返回可解析的回复: ${stdout.slice(0, 400)}`)); return; }
            finish(null, { ok: true, agentId: `cli:${binName}`, channel: 'cli', ...(sessionId ? { sessionId } : {}), answer: text.trim(), stopReason: 'end_turn' });
          } else if (binName === 'claude') {
            const j = JSON.parse(stdout.trim());
            if (j.is_error) { finish(new PigException('PIG_UPSTREAM_ERROR', `Claude 返回错误: ${String(j.result || '').slice(0, 400)}`)); return; }
            finish(null, { ok: true, agentId: `cli:${binName}`, channel: 'cli', ...(j.session_id ? { sessionId: String(j.session_id) } : {}), answer: String(j.result || '').trim(), stopReason: 'end_turn' });
          } else {
            let sessionId: string | undefined;
            let lastText = '';
            const plainLines: string[] = [];
            for (const line of stdout.split('\n')) {
              const s = line.trim();
              if (!s) continue;
              try {
                const ev = JSON.parse(s);
                if (ev.sessionID && !sessionId) sessionId = String(ev.sessionID);
                if (ev.sessionId && !sessionId) sessionId = String(ev.sessionId);
                const partText = ev.part?.text ?? (ev.type === 'text' ? ev.text : undefined);
                if (typeof partText === 'string' && partText) lastText += partText;
              } catch { plainLines.push(s); }
            }
            const text = (lastText || plainLines.join('\n')).trim();
            finish(null, { ok: true, agentId: `cli:${binName}`, channel: 'cli', ...(sessionId ? { sessionId } : {}), answer: text || '（CLI 返回空回复）', stopReason: 'end_turn' });
          }
        } catch (e) {
          finish(new PigException('PIG_UPSTREAM_ERROR', `${binName} 输出解析失败: ${(e as Error).message}`));
        }
      });

      if (binName === 'codex' || binName === 'claude') {
        proc.stdin.on('error', () => {});
        proc.stdin.write(input.prompt);
      }
      proc.stdin.end();
    });
  }

  private async invokeViaHost(backendId: string, input: ExternalInvokeInput & { cwd: string; allowWrite: boolean; timeoutMs: number }): Promise<{ ok: true; agentId: string; channel: 'dsh-go-host'; sessionId?: string; answer: string; stopReason?: string }> {
    const hc = this.dshGoHostConfig();
    if (!hc) throw new PigException('PIG_CAPABILITY_UNAVAILABLE', 'DSH Go Host 配置不可用');
    const wsUrl = hc.url.replace(/^http/, 'ws') + '/dsh-go/v1/agent-backends/channel';
    const ws = await MiniWsClient.connect(wsUrl, { Authorization: `Bearer ${hc.token}` }, 10_000);

    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
    const listeners = new Set<(m: any) => void>();
    ws.setHandlers({
      onMessage: (raw) => {
        let m: any;
        try { m = JSON.parse(raw); } catch { return; }
        if (m.id !== undefined && pending.has(Number(m.id))) {
          const p = pending.get(Number(m.id))!;
          pending.delete(Number(m.id));
          if (m.ok) p.resolve(m.result);
          else p.reject(new Error(String(m.error?.message || 'dsh-go rpc failed')));
          return;
        }
        for (const fn of listeners) fn(m);
      },
      onClose: () => {
        for (const [, p] of pending) p.reject(new Error('DSH Go WebSocket closed'));
        pending.clear();
      },
    });

    const call = (op: string, extra: Record<string, any> = {}): Promise<any> => new Promise((res, rej) => {
      const id = nextId++;
      pending.set(id, { resolve: res, reject: rej });
      try { ws.send(JSON.stringify({ id, op, ...extra })); } catch (e) { pending.delete(id); rej(e as Error); }
    });

    let key = '';
    let sessionIdOut: string | undefined;
    try {
      const opened = await call('open', {
        backend: backendId,
        target: input.sessionId ? { kind: 'resume', sessionId: input.sessionId, cwd: input.cwd } : { kind: 'create', cwd: input.cwd },
      });
      key = String(opened?.key || '');
      if (!key) throw new Error('DSH Go open returned no session key');

      return await new Promise((resolve, reject) => {
        let collecting = false;
        let sawTurnStart = false;
        let sawTurnEnd = false;
        const canonicalMessages: string[] = [];
        const deltaParts: string[] = [];
        let finishTimer: NodeJS.Timeout | undefined;
        let settled = false;
        const timer = setTimeout(() => {
          void call('cancel', { key }).catch(() => {});
          fail(new PigException('PIG_TIMEOUT', `DSH Go 智能体执行超时 (${input.timeoutMs}ms)`));
        }, input.timeoutMs);
        const onAbort = () => {
          void call('cancel', { key }).catch(() => {});
          fail(new PigException('PIG_CANCELLED', 'DSH Go 智能体调用已取消'));
        };
        input.signal?.addEventListener('abort', onAbort, { once: true });

        const cleanupAll = () => {
          settled = true;
          if (finishTimer) clearTimeout(finishTimer);
          clearTimeout(timer);
          input.signal?.removeEventListener('abort', onAbort);
          listeners.clear();
          try { ws.close(); } catch { /* ignore */ }
        };
        const done = (stopReason = 'end_turn') => {
          if (settled) return;
          const text = (canonicalMessages.length ? canonicalMessages.join('\n\n') : deltaParts.join('')).trim();
          const sid = sessionIdOut || sessionIdFromView(opened) || input.sessionId;
          cleanupAll();
          void call('close', { key }).catch(() => {});
          resolve({
            ok: true,
            agentId: `dshgo:${backendId}`,
            channel: 'dsh-go-host',
            ...(sid ? { sessionId: sid } : {}),
            answer: text || '（外部智能体已完成，未输出文本内容）',
            stopReason,
          });
        };
        const fail = (err: Error) => {
          if (settled) return;
          cleanupAll();
          reject(err instanceof PigException ? err : new PigException('PIG_UPSTREAM_ERROR', `DSH Go 调用失败: ${err.message}`));
        };

        const scheduleFinish = (ms = 350) => {
          if (settled || finishTimer) return;
          finishTimer = setTimeout(() => {
            finishTimer = undefined;
            if (!settled && (sawTurnEnd || (sawTurnStart && true))) done();
          }, ms);
        };

        const handler = (m: any) => {
          if (!collecting || m?.op !== 'events' || m.key !== key || !Array.isArray(m.events)) return;
          for (const ev of m.events) {
            const type = String(ev?.type || '');
            if (type === 'turn.start') { sawTurnStart = true; continue; }
            if (type === 'turn.end') {
              sawTurnEnd = true;
              if (finishTimer) { clearTimeout(finishTimer); finishTimer = undefined; }
              finishTimer = setTimeout(() => done(ev?.reason?.kind === 'cancelled' ? 'cancelled' : 'end_turn'), 120);
              continue;
            }
            if (/permission/i.test(type) && (ev?.requestId || ev?.id)) {
              const rid = String(ev.requestId || ev.id);
              let decision: Record<string, unknown> = { kind: 'reject', message: 'PIG read-only mode' };
              if (input.allowWrite) {
                const grant = input.permissionGrant ?? { cwdRoot: input.cwd, allowedToolKinds: [...DEFAULT_EXTERNAL_WRITE_TOOL_KINDS] };
                const tc = ev.toolCall && typeof ev.toolCall === 'object'
                  ? ev.toolCall
                  : { kind: ev.toolKind || ev.toolName, locations: ev.locations, rawInput: ev.rawInput };
                decision = isExternalToolAllowed(tc, grant)
                  ? { kind: 'allow-once' }
                  : { kind: 'reject', message: 'PIG permission grant does not cover this tool' };
              }
              void call('permission', { key, requestId: rid, decision }).catch(() => {});
              input.onEvent?.({ type: 'permission', title: ev?.toolCall?.title || type });
              continue;
            }
            // Canonical committed assistant message (authoritative full text for a step)
            if (type === 'assistant.message' && Array.isArray(ev.blocks)) {
              const t = ev.blocks.filter((b: any) => b?.type === 'text' && typeof b.text === 'string').map((b: any) => b.text).join('');
              if (t) canonicalMessages.push(t);
              continue;
            }
            // Streaming text delta (exclude reasoning / thinking blocks)
            if (type === 'assistant.delta') {
              const d = ev.delta;
              if (d && typeof d === 'object' && (d.kind === 'text' || d.type === 'text') && typeof d.text === 'string') {
                deltaParts.push(d.text);
              } else if (typeof d === 'string' && ev.kind !== 'reasoning') {
                deltaParts.push(d);
              } else if (typeof ev.text === 'string' && !/reasoning|thinking/i.test(String(ev.kind || ''))) {
                deltaParts.push(ev.text);
              }
              continue;
            }
            // Fallback for simplified/legacy event shapes without reasoning
            if (type && !/user|session|mode|model|context|usage|cost|command|tool|reasoning|thinking|step|attempt|input/i.test(type)) {
              const text = extractText(ev);
              if (text) deltaParts.push(text);
            }
          }
          // Fallback for backends that never emit turn.end but return activeTurn to null
          if (!sawTurnEnd && sawTurnStart && (m.activeTurn === null || m.activeTurn === undefined) && (canonicalMessages.length || deltaParts.length)) {
            scheduleFinish(900);
          }
        };

        listeners.add(handler);
        collecting = true;
        void call('submit', {
          key,
          input: { text: input.prompt, clientMessageId: `pig-${Date.now()}-${Math.random().toString(36).slice(2, 8)}` },
        }).then((sub) => {
          if (sub?.sessionId) sessionIdOut = String(sub.sessionId);
        }).catch((e) => fail(e as Error));
      });
    } catch (e) {
      ws.close();
      if (key) void call('close', { key }).catch(() => {});
      throw e instanceof PigException ? e : new PigException('PIG_UPSTREAM_ERROR', `DSH Go 打开会话失败 (${backendId}): ${(e as Error).message}`);
    }
  }
}

function sessionIdFromView(view: any): string | undefined {
  if (!view || typeof view !== 'object') return undefined;
  const s = view.session?.sessionId || view.sessionId || view.instanceId;
  return s ? String(s) : undefined;
}

function lastNonEmpty(arr: string[]): string {
  return arr.length ? arr[arr.length - 1] : '';
}

function extractText(ev: any): string {
  if (!ev || typeof ev !== 'object') return '';
  if (typeof ev.text === 'string') return ev.text;
  if (typeof ev.delta === 'string') return ev.delta;
  if (typeof ev.content === 'string') return ev.content;
  if (typeof ev.content?.text === 'string') return ev.content.text;
  if (Array.isArray(ev.content)) return ev.content.map((c: any) => (typeof c === 'string' ? c : c?.text || '')).join('');
  if (typeof ev.part?.text === 'string') return ev.part.text;
  if (typeof ev.item?.text === 'string') return ev.item.text;
  return '';
}

const EXPLICIT_AGENT_RE = /(@(?:codex|claude|opencode|kimi|dsh|gemini|qwen)\b|(?:^|[\s，。:：])(?:用|让|叫|交给|派给)\s*(?:codex|claude(?:\s*code)?|opencode|kimi|dsh|gemini(?:\s*cli)?|qwen(?:\s*code)?))/i;
const EXPLICIT_AGENT_NAME_RE = /(codex|claude(?:\s*code)?|opencode|kimi|dsh|gemini(?:\s*cli)?|qwen(?:\s*code)?)/i;

export function detectExplicitAgentMention(text: string): { agentId: string; cleanedPrompt: string } | null {
  const m = text.match(EXPLICIT_AGENT_RE);
  if (!m) return null;
  const nameMatch = m[0].match(EXPLICIT_AGENT_NAME_RE);
  if (!nameMatch) return null;
  const name = nameMatch[1].toLowerCase().replace(/\s+/g, ' ');
  const map: Record<string, string> = {
    codex: 'codex',
    claude: 'claude',
    'claude code': 'claude',
    opencode: 'opencode',
    kimi: 'kimi',
    dsh: 'dsh',
    gemini: 'gemini',
    'gemini cli': 'gemini',
    qwen: 'qwen',
    'qwen code': 'qwen',
  };
  const agentId = map[name] || name;
  const cleaned = text.replace(m[0], ' ').replace(/\s{2,}/g, ' ').trim();
  return { agentId, cleanedPrompt: cleaned || text };
}

const CODE_ACTION_RE = /(写|改|修|实现|开发|重构|补|加|生成).{0,16}(代码|脚本|程序|功能|接口|组件|页面|插件|bug)/i;
const EXEC_COMPUTER_RE = /(运行|执行|跑一下|编译|构建|部署|安装|启动|停止|重启|调试|排查|复现|压测|打包|拉取代码|git\s+(clone|pull|commit|checkout|push|status)|npm\s+|pnpm\s+|pip\s+|pytest|vitest|powershell|终端|命令行|bash)/i;
const FILE_OP_RE = /(整理|清理|批量|重命名|移动|复制|删除|查找|搜索|读取|打开|合并).{0,16}(文件|目录|文件夹|桌面|磁盘|代码|项目|文档|图片)/i;
const CODE_OR_PATH_HINT_RE = /(```|\b(?:src\/|apps\/|packages\/|package\.json|tsconfig|pytest|vitest|git|npm|pnpm)\b|\.(py|ts|tsx|js|mjs|kt|json|java|rs|go|cpp|css|html)\b)/i;

export function isAgentTaskPrompt(text: string): boolean {
  const s = text.trim();
  if (s.length < 4) return false;
  if (/^(你好|您好|嗨|hi|hello|在吗|早安|晚安|谢谢|辛苦|抱抱|你是谁|你喜欢|陪我聊聊|今天心情|讲个笑话|写首诗|写一首诗)[!！?？。\s]*$/i.test(s)) return false;
  if (CODE_ACTION_RE.test(s) || EXEC_COMPUTER_RE.test(s) || FILE_OP_RE.test(s)) return true;
  return CODE_OR_PATH_HINT_RE.test(s) && /(写|改|修|查|看|分析|解释|实现|运行|检查|执行)/i.test(s);
}

export function isTermuxOrAndroid(): boolean {
  return process.platform === 'android'
    || String(process.env.PREFIX || '').startsWith('/data/data/com.termux')
    || String(process.env.HOME || '').startsWith('/data/data/com.termux');
}
