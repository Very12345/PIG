import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { PigException } from '@pig/contract';

export function killProcessTree(proc: ChildProcessWithoutNullStreams | null | undefined): void {
  if (!proc || proc.pid === undefined || proc.killed) return;
  try {
    if (process.platform === 'win32') {
      const killer = spawn('taskkill', ['/pid', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.unref();
    } else {
      try { process.kill(-proc.pid, 'SIGKILL'); } catch { try { proc.kill('SIGKILL'); } catch { /* already exited */ } }
    }
  } catch {
    try { proc.kill('SIGKILL'); } catch { /* ignore */ }
  }
}

export function buildSafeChildEnv(extra?: Record<string, string>): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const keepExact = new Set([
    'PATH', 'Path', 'PATHEXT', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH',
    'APPDATA', 'LOCALAPPDATA', 'SystemRoot', 'WINDIR', 'ComSpec', 'COMSPEC', 'TEMP', 'TMP', 'TMPDIR',
    'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'USER', 'LOGNAME', 'SHELL', 'HOSTNAME',
    'OPENAI_API_KEY', 'OPENAI_BASE_URL', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL', 'MOONSHOT_API_KEY',
    'DEEPSEEK_API_KEY', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  ]);
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && keepExact.has(k)) out[k] = v;
  }
  out.NO_COLOR = '1';
  if (extra) for (const [k, v] of Object.entries(extra)) out[k] = v;
  return out;
}

export interface ExternalPermissionGrant {
  cwdRoot: string;
  allowedToolKinds: string[];
  permitId?: string;
}

/** 外部写默认只放行本地文件读改与检索类工具，不自动放行 shell 执行、删除或联网抓取。 */
export const DEFAULT_EXTERNAL_WRITE_TOOL_KINDS: readonly string[] = ['read', 'edit', 'search', 'think'];

function normalizeExternalToolKindName(raw: unknown): string {
  const k = String(raw ?? '').toLowerCase().trim();
  if (k === 'write' || k === 'fs_write' || k === 'apply_patch' || k === 'notebookedit') return 'edit';
  if (k === 'bash' || k === 'shell' || k === 'terminal' || k === 'command') return 'execute';
  if (k === 'read_file' || k === 'fs_read') return 'read';
  if (k === 'grep' || k === 'glob' || k === 'find' || k === 'list') return 'search';
  if (k === 'webfetch' || k === 'web_fetch' || k === 'websearch') return 'fetch';
  return k;
}

function normalizeExternalToolKind(toolCall: any): string {
  return normalizeExternalToolKindName(toolCall?.kind || toolCall?.toolKind || toolCall?.name || toolCall?.toolName);
}

function extractExternalToolPaths(toolCall: any): string[] {
  const out = new Set<string>();
  if (Array.isArray(toolCall?.locations)) {
    for (const loc of toolCall.locations) {
      if (loc && typeof loc.path === 'string' && loc.path.trim()) out.add(loc.path);
    }
  }
  const raw = toolCall?.rawInput;
  if (raw && typeof raw === 'object') {
    for (const key of ['path', 'file_path', 'filePath', 'target_file']) {
      const v = (raw as Record<string, unknown>)[key];
      if (typeof v === 'string' && v.trim()) out.add(v);
    }
  }
  return [...out];
}

export function isPathInsideRoot(candidatePath: string, cwdRoot: string): boolean {
  const root = path.resolve(cwdRoot);
  const target = path.isAbsolute(candidatePath) ? path.resolve(candidatePath) : path.resolve(root, candidatePath);
  const rel = path.relative(root, target);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** 判断外部子工具调用是否落在权限白名单与 cwdRoot 目录边界内；路径无法核实的文件改删操作一律拒绝。 */
export function isExternalToolAllowed(toolCall: any, grant: ExternalPermissionGrant): boolean {
  const kind = normalizeExternalToolKind(toolCall);
  if (!kind) return false;
  const allowed = new Set((grant.allowedToolKinds || []).map((k) => normalizeExternalToolKindName(k)));
  if (!allowed.has(kind)) return false;
  const paths = extractExternalToolPaths(toolCall);
  if ((kind === 'edit' || kind === 'delete' || kind === 'move') && paths.length === 0) return false;
  const root = grant.cwdRoot || '.';
  return paths.every((p) => isPathInsideRoot(p, root));
}

function optionTag(o: { optionId?: string; id?: string; kind?: string }): string {
  return String(o.kind || o.optionId || o.id || '');
}

/** 纯函数：为 ACP session/request_permission 选择选项；只自动放行 allow_once，永不自动选 allow_always。 */
export function chooseAcpPermissionOption<T extends { optionId?: string; id?: string; kind?: string }>(
  options: T[],
  toolCall: any,
  grantContext: { allowWrite: boolean; cwdRoot: string; allowedToolKinds?: string[] },
): T | undefined {
  const list = Array.isArray(options) ? options : [];
  const rejectOption = () => list.find((o) => optionTag(o).includes('reject'));
  if (!grantContext.allowWrite) return rejectOption();
  const grant: ExternalPermissionGrant = {
    cwdRoot: grantContext.cwdRoot || '.',
    allowedToolKinds: Array.isArray(grantContext.allowedToolKinds) ? grantContext.allowedToolKinds : [...DEFAULT_EXTERNAL_WRITE_TOOL_KINDS],
  };
  if (isExternalToolAllowed(toolCall, grant)) {
    const once = list.find((o) => optionTag(o).includes('allow_once'));
    if (once) return once;
  }
  return rejectOption();
}

export interface AcpTurnOptions {
  file: string;
  args: string[];
  cwd: string;
  prompt: string;
  sessionId?: string;
  allowWrite?: boolean;
  permissionGrant?: ExternalPermissionGrant;
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: Record<string, string>;
  onEvent?: (e: { type: string; text?: string; title?: string }) => void;
}

export interface AcpTurnResult {
  text: string;
  sessionId: string;
  stopReason?: string;
}

export function runAcpTurn(opts: AcpTurnOptions): Promise<AcpTurnResult> {
  const timeoutMs = opts.timeoutMs ?? 180_000;
  return new Promise((resolve, reject) => {
    let settled = false;
    let sessionId = opts.sessionId || '';
    let child: ChildProcessWithoutNullStreams;
    try {
      child = spawn(opts.file, opts.args, {
        cwd: opts.cwd,
        env: buildSafeChildEnv(opts.env),
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        shell: false,
      });
    } catch (e) {
      reject(new PigException('PIG_CAPABILITY_UNAVAILABLE', `ACP agent 启动失败: ${(e as Error).message}`));
      return;
    }

    let lineBuf = '';
    let stderrTail = '';
    const chunks: string[] = [];
    let nextId = 1;
    const pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; method: string }>();

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
      try { child.stdin.destroy(); } catch { /* ignore */ }
      if (child.exitCode === null && child.signalCode === null) {
        try {
          if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
          else killProcessTree(child);
        } catch { /* already gone */ }
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const done = (text: string, stopReason?: string) => {
      if (settled) return;
      settled = true;
      const result: AcpTurnResult = { text: text.trim(), sessionId, ...(stopReason ? { stopReason } : {}) };
      cleanup();
      resolve(result);
    };
    const timer = setTimeout(() => {
      try { sendNotification('session/cancel', { sessionId }); } catch { /* ignore */ }
      fail(new PigException('PIG_TIMEOUT', `ACP 智能体执行超时 (${timeoutMs}ms)`));
    }, timeoutMs);
    const onAbort = () => {
      try { if (sessionId) sendNotification('session/cancel', { sessionId }); } catch { /* ignore */ }
      fail(new PigException('PIG_CANCELLED', 'ACP 智能体调用已取消'));
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    function sendRaw(msg: Record<string, any>): void {
      if (!child.stdin.writable) throw new Error('ACP stdin not writable');
      child.stdin.write(JSON.stringify(msg) + '\n');
    }
    function sendRequest(method: string, params: Record<string, any>): Promise<any> {
      const id = nextId++;
      return new Promise((res, rej) => {
        pending.set(id, { resolve: res, reject: rej, method });
        try { sendRaw({ jsonrpc: '2.0', id, method, params }); } catch (e) { pending.delete(id); rej(e as Error); }
      });
    }
    function sendNotification(method: string, params: Record<string, any>): void {
      sendRaw({ jsonrpc: '2.0', method, params });
    }

    child.stderr.on('data', (c: Buffer) => {
      stderrTail = (stderrTail + c.toString('utf8')).slice(-2000);
    });
    child.on('error', (err) => {
      fail(new PigException('PIG_CAPABILITY_UNAVAILABLE', `ACP 子进程错误: ${err.message}`));
    });
    child.on('exit', (code) => {
      if (settled) return;
      const collected = chunks.join('');
      if (code === 0 && collected.trim()) done(collected);
      else fail(new PigException('PIG_UPSTREAM_ERROR', `ACP 智能体进程提前退出 (code=${code})${stderrTail ? ': ' + stderrTail.slice(-400) : ''}`));
    });

    child.stdout.on('data', (c: Buffer) => {
      lineBuf += c.toString('utf8');
      for (;;) {
        const nl = lineBuf.indexOf('\n');
        if (nl < 0) break;
        const line = lineBuf.slice(0, nl).trim();
        lineBuf = lineBuf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try { msg = JSON.parse(line); } catch { continue; }
        void handleMessage(msg);
      }
    });

    async function handleMessage(msg: any): Promise<void> {
      if (msg.id !== undefined && msg.method) {
        // Agent-to-client request (permissions / fs / terminal)
        if (msg.method === 'session/request_permission') {
          const p = msg.params || {};
          const options: Array<{ optionId?: string; id?: string; kind?: string }> = Array.isArray(p.options) ? p.options : [];
          const chosen = chooseAcpPermissionOption(options, p.toolCall, {
            allowWrite: Boolean(opts.allowWrite),
            cwdRoot: opts.permissionGrant?.cwdRoot || opts.cwd,
            ...(opts.permissionGrant && Array.isArray(opts.permissionGrant.allowedToolKinds) ? { allowedToolKinds: opts.permissionGrant.allowedToolKinds } : {}),
          });
          opts.onEvent?.({ type: 'permission', title: p.toolCall?.title || p.toolCall?.name || 'permission' });
          try {
            sendRaw({
              jsonrpc: '2.0',
              id: msg.id,
              result: chosen
                ? { outcome: { outcome: 'selected', optionId: chosen.optionId || chosen.id } }
                : { outcome: { outcome: 'cancelled' } },
            });
          } catch { /* ignore */ }
          return;
        }
        try {
          sendRaw({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `Client method ${String(msg.method)} disabled by PIG bridge` } });
        } catch { /* ignore */ }
        return;
      }
      if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
        const entry = pending.get(Number(msg.id));
        if (!entry) return;
        pending.delete(Number(msg.id));
        if (msg.error) entry.reject(new Error(String(msg.error.message || JSON.stringify(msg.error))));
        else entry.resolve(msg.result);
        return;
      }
      if (msg.method === 'session/update') {
        const u = msg.params?.update || {};
        const kind = String(u.sessionUpdate || u.type || '');
        if (kind === 'agent_message_chunk' || kind === 'agent_message') {
          const text = typeof u.content === 'string' ? u.content : Array.isArray(u.content) ? u.content.map((c: any) => c?.text || '').join('') : (u.content?.text || '');
          if (text) {
            chunks.push(text);
            opts.onEvent?.({ type: 'text', text });
          }
        } else if (kind === 'tool_call' || kind === 'tool_call_update') {
          opts.onEvent?.({ type: 'tool', title: u.title || u.name || kind });
        }
      }
    }

    (async () => {
      try {
        await sendRequest('initialize', {
          protocolVersion: 1,
          clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
          clientInfo: { name: 'pig-grid', version: '0.1.0' },
        });
        if (sessionId) {
          try {
            await sendRequest('session/load', { sessionId, cwd: opts.cwd, mcpServers: [] });
          } catch {
            const created = await sendRequest('session/new', { cwd: opts.cwd, mcpServers: [] });
            sessionId = String(created?.sessionId || '');
          }
        } else {
          const created = await sendRequest('session/new', { cwd: opts.cwd, mcpServers: [] });
          sessionId = String(created?.sessionId || '');
        }
        if (!sessionId) throw new Error('ACP session/new did not return sessionId');
        const res = await sendRequest('session/prompt', {
          sessionId,
          prompt: [{ type: 'text', text: opts.prompt }],
        });
        done(chunks.join(''), res?.stopReason);
      } catch (e) {
        const msg = (e as Error).message || String(e);
        fail(new PigException('PIG_UPSTREAM_ERROR', `ACP 调用失败: ${msg}${stderrTail ? ` (${stderrTail.slice(-200)})` : ''}`));
      }
    })();
  });
}
