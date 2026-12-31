import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PigException } from '@pig/contract';
import { PolicyEngine, detectUntrustedTaint } from '../../../packages/policy/src/index.js';
import { CapabilityRegistry, CapabilityGateway } from '../../../packages/runtime/src/capability.js';
import { BrowserProfileHost, findSystemBrowserExecutable, isUrlAllowedByDomains } from '../src/index.js';

const browserExe = process.env.PIG_TEST_BROWSER_EXE || findSystemBrowserExecutable();

function escapeHtml(s: string): string {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function startFixtureServer(): Promise<{ base: string; close: () => Promise<void> }> {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/page') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.setHeader('set-cookie', 'session_token=SUPERCOOKIE123456; HttpOnly; Path=/');
      res.end(`<!doctype html><html><head><title>Physics Login Page</title></head><body>
        <h1>Physics Lab Notes</h1>
        <p id="content">Bose-Einstein condensate and laser cooling</p>
        <form method="POST" action="/submitted">
          <input id="topic" name="topic" value="" />
          <input id="passwd" name="passwd" type="password" value="" />
          <button id="submitBtn" type="submit">Submit</button>
        </form>
      </body></html>`);
      return;
    }
    if (url.pathname === '/submitted') {
      let body = '';
      for await (const c of req) body += String(c);
      const params = new URLSearchParams(body);
      const topic = escapeHtml(params.get('topic') || '');
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><title>Submitted OK</title></head><body><h2 id="echo">GOT:${topic}</h2></body></html>`);
      return;
    }
    if (url.pathname === '/redirect-out') {
      res.statusCode = 302;
      res.setHeader('location', `http://localhost:${(server.address() as any).port}/page`);
      res.end();
      return;
    }
    if (url.pathname === '/with-subresource') {
      res.statusCode = 200;
      res.setHeader('content-type', 'text/html; charset=utf-8');
      res.end(`<!doctype html><html><head><title>Subresource Probe</title></head><body><p id="ok">main-allowed</p><img src="http://localhost:${(server.address() as any).port}/tracker.png" /></body></html>`);
      return;
    }
    res.statusCode = 404;
    res.end('not found');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const addr = server.address() as { port: number };
  return {
    base: `http://127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }),
  };
}

function countProcessesForProfile(profileDir: string): number {
  if (process.platform === 'win32') {
    const psDir = profileDir.replace(/'/g, "''");
    const r = spawnSync('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      `$p = '${psDir}'; @((Get-CimInstance Win32_Process -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -and $_.CommandLine.Contains($p) -and ($_.Name -match 'chrome|msedge|chromium') })).Count`,
    ], { encoding: 'utf8', windowsHide: true });
    const n = Number(String(r.stdout || '').trim());
    return Number.isFinite(n) ? n : 0;
  }
  const r = spawnSync('ps', ['-eo', 'pid,args'], { encoding: 'utf8' });
  return String(r.stdout || '').split('\n').filter((l) => l.includes(profileDir) && /chrome|chromium/i.test(l)).length;
}

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) { try { await cleanups.pop()!(); } catch { /* ignore */ } }
});

describe('T-08 BrowserProfileHost config and domain allowlist (no browser needed)', () => {
  it('rejects empty/wildcard allowlist, default browser profile path, and non-http(s) schemes', () => {
    const exe = browserExe || 'C:/nonexistent/browser.exe';
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bp-cfg-'));
    cleanups.push(() => fs.rmSync(dir, { recursive: true, force: true }));

    expect(() => new BrowserProfileHost({ executablePath: exe, profileDir: path.join(dir, 'p1'), allowedDomains: [] })).toThrow();
    expect(() => new BrowserProfileHost({ executablePath: exe, profileDir: path.join(dir, 'p2'), allowedDomains: ['*'] })).toThrowError(expect.objectContaining({ code: 'PIG_INVALID_ARGUMENT' }));
    const homeLikeBase = process.platform === 'win32'
      ? path.join('C:/', 'Users', 'dummy-profile-owner', 'AppData', 'Local')
      : path.join('/', 'Users', 'dummy-profile-owner', '.config');
    const defaultProfileDir = process.platform === 'win32'
      ? path.join(homeLikeBase, 'Google/Chrome/User Data')
      : path.join(homeLikeBase, 'google-chrome/User Data');
    expect(() => new BrowserProfileHost({ executablePath: exe, profileDir: defaultProfileDir, allowedDomains: ['example.com'] })).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));

    const h = new BrowserProfileHost({ executablePath: exe, profileDir: path.join(dir, 'p-ok'), allowedDomains: ['example.com'] });
    expect(() => h.assertDomainAllowed('file:///etc/passwd')).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(() => h.assertDomainAllowed('javascript:alert(1)')).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(() => h.assertDomainAllowed('https://evil-example.com/x')).toThrowError(expect.objectContaining({ code: 'PIG_FORBIDDEN' }));
    expect(isUrlAllowedByDomains('https://sub.example.com/a', ['example.com'])).toBe(true);
    expect(isUrlAllowedByDomains('https://example.com.evil.org/a', ['example.com'])).toBe(false);

    const hClosed = new BrowserProfileHost({ executablePath: exe, profileDir: path.join(dir, 'p-closed'), allowedDomains: ['example.com'] });
    return expect(hClosed.readDomText()).rejects.toMatchObject({ code: 'PIG_PRECONDITION_FAILED' });
  });
});

const browserDescribe = browserExe ? describe : describe.skip;

browserDescribe(`T-08 BrowserProfileHost live headless browser (${browserExe || 'SKIPPED: no Chromium/Edge executable on CI'})`, () => {
  it('reads DOM and fills form on local page with 0700 profile dir, untrusted taint markers, Policy untrusted side-effect gate, and zero cookie/password leakage', async () => {
    const fixture = await startFixtureServer();
    cleanups.push(() => fixture.close());
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bp-live-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const profileDir = path.join(root, 'isolated-profile');

    const host = new BrowserProfileHost({
      executablePath: browserExe!,
      profileDir,
      allowedDomains: ['127.0.0.1'],
      headless: true,
    });
    cleanups.push(() => host.close());

    // Nonexistent executable fails honestly, never fakes browser
    const badHost = new BrowserProfileHost({ executablePath: path.join(root, 'missing-browser.exe'), profileDir: path.join(root, 'p-bad'), allowedDomains: ['127.0.0.1'] });
    await expect(badHost.launch()).rejects.toMatchObject({ code: 'PIG_INVALID_ARGUMENT' });

    await host.launch();
    expect(host.isOpen).toBe(true);
    expect(fs.existsSync(profileDir)).toBe(true);
    if (process.platform !== 'win32') {
      expect(host.profileDirStatMode()).toBe(0o700);
    }

    const dom = await host.readDomText({ url: `${fixture.base}/page`, selector: '#content' });
    expect(dom.text).toContain('Bose-Einstein condensate');
    expect(dom.untrusted).toBe(true);
    expect(dom.paramsContainUntrusted).toBe(true);
    expect(dom.taint).toBe('untrusted');
    expect(dom.taintContext.paramsContainUntrusted).toBe(true);
    expect(detectUntrustedTaint({ wrappedText: dom.text }, dom.taintContext)).toBe(true);
    // HttpOnly cookie set by server must never appear in extracted DOM result
    expect(JSON.stringify(dom)).not.toContain('SUPERCOOKIE123456');

    // Policy taint gate: untainted local_write action vs same action with browser output taint
    const policyDir = path.join(root, 'policy-db');
    const policy = new PolicyEngine({ dbDir: policyDir });
    cleanups.push(() => policy.close());
    const cleanAssess = policy.assessRisk({ riskClass: 'local_write', action: 'data.put_object', paramsContainUntrusted: false });
    const taintedAssess = policy.assessRisk({ riskClass: 'local_write', action: 'data.put_object', paramsContainUntrusted: dom.paramsContainUntrusted });
    expect(taintedAssess.decision).toBe('require_approval');
    expect(taintedAssess.decision).not.toBe(cleanAssess.decision);

    // Fill form and submit (typed password must never be echoed in fill result)
    const fill = await host.fillForm({
      fields: [{ selector: '#topic', value: 'cold atom physics' }, { selector: '#passwd', value: 'SUPERSECRET_PASSWORD_999' }],
      submitSelector: '#submitBtn',
    });
    expect(fill.ok).toBe(true);
    expect(fill.filledCount).toBe(2);
    expect(fill.submitted).toBe(true);
    expect(JSON.stringify(fill)).not.toContain('SUPERSECRET_PASSWORD_999');

    const echo = await host.readDomText({ selector: '#echo' });
    expect(echo.text).toContain('GOT:cold atom physics');

    // Invoke read capability through real PIG CapabilityRegistry + CapabilityGateway
    const registry = new CapabilityRegistry('local-test');
    const gateway = new CapabilityGateway({ registry, localNodeId: 'local-test' });
    const entries = host.toComputeHandlers();
    for (const e of entries) registry.register({ ...e.descriptor, handler: e.handler } as any);
    const viaGw = await gateway.invoke('browser.profile.read_dom_text', { url: `${fixture.base}/page`, selector: '#content' }, { paramsContainUntrusted: false });
    expect(viaGw.text).toContain('Bose-Einstein');
    expect(viaGw.paramsContainUntrusted).toBe(true);

    await host.close();
    expect(host.isOpen).toBe(false);
  }, 90_000);

  it('enforces domain allowlist on cross-domain navigation, 302 redirect escape and subresource requests', async () => {
    const fixture = await startFixtureServer();
    cleanups.push(() => fixture.close());
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bp-allow-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const host = new BrowserProfileHost({
      executablePath: browserExe!,
      profileDir: path.join(root, 'profile'),
      allowedDomains: ['127.0.0.1'],
      headless: true,
    });
    cleanups.push(() => host.close());
    await host.launch();

    // Direct non-allowlisted domain (localhost is NOT 127.0.0.1 string-match)
    await expect(host.openPage(`http://localhost:${new URL(fixture.base).port}/page`)).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });

    // 302 redirect escaping allowlist to localhost -> blocked and reported PIG_FORBIDDEN
    await expect(host.openPage(`${fixture.base}/redirect-out`)).rejects.toMatchObject({ code: 'PIG_FORBIDDEN' });
    expect(host.getBlockedUrls().some((u) => u.includes('localhost'))).toBe(true);

    // Subresource to non-allowlisted domain is aborted while main allowed page still loads cleanly
    host.getBlockedUrls().length;
    const subDom = await host.readDomText({ url: `${fixture.base}/with-subresource`, selector: '#ok' });
    expect(subDom.text).toContain('main-allowed');
    expect(host.getBlockedUrls().some((u) => u.includes('/tracker.png'))).toBe(true);

    await host.close();
  }, 90_000);

  it('close/unbind releases browser processes immediately and releases profile directory lock for relaunch', async () => {
    const fixture = await startFixtureServer();
    cleanups.push(() => fixture.close());
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-bp-proc-'));
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const profileDir = path.join(root, 'shared-profile');

    const h1 = new BrowserProfileHost({ executablePath: browserExe!, profileDir, allowedDomains: ['127.0.0.1'], headless: true });
    await h1.openPage(`${fixture.base}/page`);
    const procsWhileOpen = countProcessesForProfile(profileDir);
    expect(procsWhileOpen).toBeGreaterThanOrEqual(1);

    await h1.unbind();
    expect(h1.isOpen).toBe(false);

    // Browser child processes must exit shortly after close
    const deadline = Date.now() + 20_000;
    let remaining = countProcessesForProfile(profileDir);
    while (remaining > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 300));
      remaining = countProcessesForProfile(profileDir);
    }
    expect(remaining).toBe(0);

    // Profile directory SingletonLock released: immediate relaunch on the same profileDir succeeds
    const h2 = new BrowserProfileHost({ executablePath: browserExe!, profileDir, allowedDomains: ['127.0.0.1'], headless: true });
    cleanups.push(() => h2.close());
    const dom = await h2.readDomText({ url: `${fixture.base}/page`, selector: '#content' });
    expect(dom.text).toContain('Bose-Einstein');
    await h2.close();
  }, 90_000);
});
