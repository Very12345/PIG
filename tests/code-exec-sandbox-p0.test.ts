import { describe, it, expect } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import dns from 'node:dns/promises';
import { CodeExecUnit } from '../units/code-exec/src/index.js';

const unit = new CodeExecUnit();

describe('P0-2 code-exec sandbox network policy & memory cap', () => {
  it('allows pure computation with networkPolicy=deny (S05 workload passes)', async () => {
    const r = await unit.run({
      language: 'node',
      code: 'const n=1000; let s=0; for(let k=1;k<=n;k++) s+=k*k; console.log(JSON.stringify({ok: s===n*(n+1)*(2*n+1)/6}));',
      networkPolicy: 'deny',
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.networkPolicy).toBe('deny');
    expect(r.memoryLimitMb).toBe(512);
    expect(r.stdout).toContain('"ok":true');
  });

  it('blocks fetch and net.connect to external hosts under networkPolicy=deny', async () => {
    const r = await unit.run({
      language: 'node',
      code: [
        '(async () => {',
        '  const net = await import("node:net");',
        '  let netBlocked = false;',
        '  await new Promise((resolve) => {',
        '    const s = net.createConnection({ host: "127.0.0.1", port: 9 }, () => {});',
        '    s.on("error", (e) => { if (String(e.message).includes("PIG_NETWORK_FORBIDDEN")) netBlocked = true; resolve(); });',
        '    setTimeout(resolve, 1500);',
        '  });',
        '  let fetchBlocked = false;',
        '  try { await fetch("http://example.com/"); } catch (e) { fetchBlocked = String(e.message).includes("PIG_NETWORK_FORBIDDEN"); }',
        '  console.log(JSON.stringify({ netBlocked, fetchBlocked }));',
        '})();',
      ].join('\n'),
      networkPolicy: 'deny',
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('"netBlocked":true');
    expect(r.stdout).toContain('"fetchBlocked":true');
  });

  it('blocks child_process spawn in networkPolicy=deny so sandbox cannot shell out to curl', async () => {
    const r = await unit.run({
      language: 'node',
      code: 'const cp = await import("node:child_process"); try { cp.execSync("curl http://example.com"); console.log("NOT_BLOCKED"); } catch (e) { console.log("SPAWN_BLOCK:" + (e.code || "")); }',
      networkPolicy: 'deny',
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('SPAWN_BLOCK:PIG_SANDBOX_SPAWN_FORBIDDEN');
    expect(r.stdout).not.toContain('NOT_BLOCKED');
  });

  it('allowlist policy permits loopback to a local test server while blocking non-allowlisted hosts', async () => {
    const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('loopback-ok'); });
    await new Promise<void>(r => srv.listen(0, '127.0.0.1', () => r()));
    const port = (srv.address() as any).port;
    try {
      const r = await unit.run({
        language: 'node',
        code: `(async () => {
          const okText = await (await fetch('http://127.0.0.1:${port}/')).text();
          let extBlocked = false;
          try { await fetch('http://203.0.113.1/', { signal: AbortSignal.timeout(1000) }); } catch (e) { if (String(e.message).includes('PIG_NETWORK_FORBIDDEN')) extBlocked = true; }
          try {
            const net = await import('node:net');
            await new Promise((res, rej) => { const s = net.createConnection({ host: '10.255.255.1', port: 80 }, () => rej(new Error('unexpected_connect'))); s.on('error', e => rej(e)); setTimeout(() => rej(new Error('connect_timeout_not_guard')), 2000); });
          } catch (e) { if (String(e.message).includes('PIG_NETWORK_FORBIDDEN')) extBlocked = true; }
          console.log(JSON.stringify({ okText, extBlocked }));
        })();`,
        networkPolicy: 'allowlist',
        networkAllowlist: [],
        timeoutMs: 15_000,
      });
      expect(r.ok).toBe(true);
      expect(r.stdout).toContain('"okText":"loopback-ok"');
      expect(r.stdout).toContain('"extBlocked":true');
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>(r => srv.close(() => r()));
    }
  }, 25_000);

  // ---- Python guard (interpreter layer). Skipped, not faked, on hosts without a Python interpreter. ----
  async function withLoopbackServer<T>(host: string | undefined, fn: (port: number) => Promise<T>): Promise<T> {
    const srv = http.createServer((_req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end('REACHED'); });
    await new Promise<void>(r => (host ? srv.listen(0, host, () => r()) : srv.listen(0, () => r())));
    try {
      return await fn((srv.address() as any).port);
    } finally {
      srv.closeAllConnections?.();
      await new Promise<void>(r => srv.close(() => r()));
    }
  }
  const pythonMissing = (r: { errorCode?: string }) => r.errorCode === 'python_not_found';

  it('python: networkPolicy=deny is enforced for scriptPath runs, not only for inline code', async (ctx) => {
    const scriptPath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pig-exec-test-')), 'probe.py');
    try {
      await withLoopbackServer('127.0.0.1', async (port) => {
        fs.writeFileSync(scriptPath, [
          'import sys, urllib.request',
          'try:',
          `    print(urllib.request.urlopen("http://127.0.0.1:${port}/", timeout=5).read().decode())`,
          'except Exception as e:',
          '    print("BLOCKED:" + str(e))',
          'print("ARGV:" + ",".join(sys.argv[1:]))',
          'print("NAME:" + __name__)',
        ].join('\n'), 'utf8');
        const r = await unit.run({ language: 'python', scriptPath, args: ['a', 'b'], networkPolicy: 'deny', timeoutMs: 15_000 });
        if (pythonMissing(r)) return ctx.skip();
        expect(r.networkPolicy).toBe('deny');
        expect(r.stdout).not.toContain('REACHED');
        expect(r.stdout, JSON.stringify({ ok: r.ok, exitCode: r.exitCode, timedOut: r.timedOut, errorCode: r.errorCode, stderr: String(r.stderr || '').slice(0, 400) })).toContain('PIG_NETWORK_FORBIDDEN');
        // The launcher must be transparent to the program.
        expect(r.stdout).toContain('ARGV:a,b');
        expect(r.stdout).toContain('NAME:__main__');
        expect(r.ok).toBe(true);
      });
    } finally {
      fs.rmSync(path.dirname(scriptPath), { recursive: true, force: true });
    }
  }, 25_000);

  it('python: deny also covers connect_ex, UDP sendto and os.exec*/spawn* (not just socket.connect / Popen)', async (ctx) => {
    await withLoopbackServer('127.0.0.1', async (port) => {
      const r = await unit.run({
        language: 'python',
        code: [
          'import socket, os, sys',
          'def attempt(label, fn):',
          '    try:',
          '        fn(); print(label + ":NOT_BLOCKED")',
          '    except PermissionError as e:',
          '        print(label + ":" + str(e).split(":")[0])',
          `attempt("connect_ex", lambda: socket.socket().connect_ex(("127.0.0.1", ${port})))`,
          `attempt("sendto", lambda: socket.socket(socket.AF_INET, socket.SOCK_DGRAM).sendto(b"x", ("127.0.0.1", ${port})))`,
          'attempt("spawnv", lambda: os.spawnv(os.P_WAIT, sys.executable, [sys.executable, "-c", "pass"]))',
          'attempt("execv", lambda: os.execv(sys.executable, [sys.executable, "-c", "print(\'EXEC_RAN\')"]))',
        ].join('\n'),
        networkPolicy: 'deny',
        timeoutMs: 15_000,
      });
      if (pythonMissing(r)) return ctx.skip();
      expect(r.stdout).toContain('connect_ex:PIG_NETWORK_FORBIDDEN');
      expect(r.stdout).toContain('sendto:PIG_NETWORK_FORBIDDEN');
      expect(r.stdout).toContain('spawnv:PIG_SANDBOX_SPAWN_FORBIDDEN');
      expect(r.stdout).toContain('execv:PIG_SANDBOX_SPAWN_FORBIDDEN');
      expect(r.stdout).not.toContain('NOT_BLOCKED');
      expect(r.stdout).not.toContain('EXEC_RAN');
      expect(r.ok).toBe(true);
    });
  }, 25_000);

  it('python: guarded code keeps `from __future__` imports and its own traceback line numbers', async (ctx) => {
    const ok = await unit.run({
      language: 'python',
      code: 'from __future__ import annotations\nprint("FUTURE_OK")',
      networkPolicy: 'deny',
      timeoutMs: 15_000,
    });
    if (pythonMissing(ok)) return ctx.skip();
    expect(ok.stderr).toBe('');
    expect(ok.stdout).toContain('FUTURE_OK');
    expect(ok.ok).toBe(true);

    const boom = await unit.run({
      language: 'python',
      code: 'x = 1\ny = 2\nraise ValueError("boom")',
      networkPolicy: 'deny',
      timeoutMs: 15_000,
    });
    expect(boom.ok).toBe(false);
    expect(boom.exitCode).toBe(1);
    expect(boom.stderr).toMatch(/script\.py", line 3, in <module>/);
    expect(boom.stderr).toContain('ValueError: boom');
    expect(boom.stderr).not.toContain('pig-sandbox-runner');
  }, 25_000);

  it('python: allowlist by hostname admits the IP that name resolves to, and still blocks other hosts', async (ctx) => {
    // Sockets only see resolved IPs, so the guard has to remember what an allowlisted name resolved to.
    // Needs a name that resolves to something other than the built-in loopback entries; this host's own name does on
    // most systems (e.g. 127.0.1.1 on Debian/Ubuntu, a LAN address elsewhere). Otherwise the case proves nothing: skip.
    const hostName = os.hostname();
    const resolved = await dns.lookup(hostName, { all: true }).catch(() => []);
    if (!resolved.length || resolved.every(a => ['127.0.0.1', '::1'].includes(a.address))) return ctx.skip();
    await withLoopbackServer(undefined, async (port) => {
      const code = (target: string) => [
        'import urllib.request',
        'try:',
        `    print(urllib.request.urlopen("http://${target}:${port}/", timeout=5).read().decode())`,
        'except Exception as e:',
        '    print("BLOCKED:" + str(e))',
      ].join('\n');
      const allowed = await unit.run({ language: 'python', code: code(hostName), networkPolicy: 'allowlist', networkAllowlist: [hostName], timeoutMs: 15_000 });
      if (pythonMissing(allowed)) return ctx.skip();
      expect(allowed.stdout).toContain('REACHED');

      const notListed = await unit.run({ language: 'python', code: code(hostName), networkPolicy: 'allowlist', networkAllowlist: ['other.example'], timeoutMs: 15_000 });
      expect(notListed.stdout).not.toContain('REACHED');
      expect(notListed.stdout).toContain('PIG_NETWORK_FORBIDDEN');
    });
  }, 40_000);
});

describe('Restricted allowlist policy also blocks subprocess egress bypass', () => {
  it('Node allowlist blocks child_process execSync/spawn while pure computation still runs', async () => {
    const r = await unit.run({
      language: 'node',
      code: [
        'const cp = await import("node:child_process");',
        'let blocked = false;',
        'try { cp.execSync("echo SHOULD_NOT_RUN"); } catch (e) { blocked = e.code === "PIG_SANDBOX_SPAWN_FORBIDDEN"; }',
        'console.log(JSON.stringify({ blocked }));',
      ].join('\n'),
      networkPolicy: 'allowlist',
      networkAllowlist: ['example.com'],
      timeoutMs: 10_000,
    });
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('"blocked":true');
    expect(r.stdout).not.toContain('SHOULD_NOT_RUN');
  }, 15_000);

  it('Python allowlist blocks subprocess.run/os.system via sandbox runner while keeping scriptPath guarded', async () => {
    const r = await unit.run({
      language: 'python',
      code: [
        'import subprocess, os',
        'def t(fn):',
        '    try:',
        '        fn(); return "NOT_BLOCKED"',
        '    except PermissionError as e:',
        '        return str(e).split(":")[0]',
        'print("POPEN:" + t(lambda: subprocess.run(["echo", "SHOULD_NOT_RUN"])))',
        'print("SYSTEM:" + t(lambda: os.system("echo SHOULD_NOT_RUN")))',
      ].join('\n'),
      networkPolicy: 'allowlist',
      networkAllowlist: ['example.com'],
      timeoutMs: 15_000,
    });
    if (r.errorCode === 'python_not_found') return;
    expect(r.ok).toBe(true);
    expect(r.stdout).toContain('POPEN:PIG_SANDBOX_SPAWN_FORBIDDEN');
    expect(r.stdout).toContain('SYSTEM:PIG_SANDBOX_SPAWN_FORBIDDEN');
    expect(r.stdout).not.toContain('NOT_BLOCKED');
  }, 20_000);
});
