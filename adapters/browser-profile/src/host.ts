import fs from 'node:fs';
import path from 'node:path';
import { PigException } from '@pig/contract';
import type { CapabilityDescriptor } from '@pig/contract';
import type { BrowserContext, Page } from 'playwright-core';

export const DEFAULT_BROWSER_PROFILE_DIR_MODE = 0o700;

export interface BrowserProfileHostOptions {
  /** User-configured Chromium/Edge/Chrome executable path (required for launch; never attaches to default browser). */
  executablePath: string;
  /** Dedicated PIG-only userDataDir (isolated from user's daily browser profile; permissions set to 0700). */
  profileDir: string;
  /** Non-empty domain allowlist; '*' wildcards are forbidden. Subdomains of an allowed domain are permitted. */
  allowedDomains: string[];
  headless?: boolean;
  navigationTimeoutMs?: number;
}

export interface BrowserDomTextResult {
  text: string;
  url: string;
  title: string;
  selector?: string;
  untrusted: true;
  untrustedContent: true;
  paramsContainUntrusted: true;
  taint: 'untrusted';
  trustLevel: 'untrusted';
  taintSource: string;
  taintContext: Record<string, unknown>;
  capturedAt: string;
}

export interface BrowserFillResult {
  ok: true;
  url: string;
  title: string;
  filledCount: number;
  submitted: boolean;
  untrusted: true;
  untrustedContent: true;
  paramsContainUntrusted: true;
  taintContext: Record<string, unknown>;
}

/** Locate an installed system browser only as a fallback for callers/tests when executablePath is not pre-specified. */
export function findSystemBrowserExecutable(): string | undefined {
  const candidates: string[] = [];
  const pf = process.env.ProgramFiles;
  const pfx86 = process.env['ProgramFiles(x86)'];
  const local = process.env.LOCALAPPDATA;
  if (process.platform === 'win32') {
    for (const base of [pfx86, pf].filter(Boolean) as string[]) {
      candidates.push(path.join(base, 'Microsoft/Edge/Application/msedge.exe'));
      candidates.push(path.join(base, 'Google/Chrome/Application/chrome.exe'));
    }
    if (local) {
      candidates.push(path.join(local, 'Google/Chrome/Application/chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Google Chrome.app/Contents/MacOS/Google Chrome');
    candidates.push('/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge');
    candidates.push('/Applications/Chromium.app/Contents/MacOS/Chromium');
  } else {
    candidates.push('/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/microsoft-edge');
  }
  for (const c of candidates) {
    try { if (fs.existsSync(c) && fs.statSync(c).isFile()) return c; } catch { /* continue */ }
  }
  return undefined;
}

function normalizeDomain(d: string): string {
  return String(d || '').trim().toLowerCase().replace(/^[a-z]+:\/\//, '').split('/')[0]!.replace(/\.$/, '');
}

export function isUrlAllowedByDomains(rawUrl: string, allowedDomains: string[]): boolean {
  let u: URL;
  try { u = new URL(rawUrl); } catch { return false; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const domains = allowedDomains.map(normalizeDomain).filter(Boolean);
  if (domains.length === 0 || domains.includes('*')) return false;
  return domains.some((d) => host === d || host.endsWith(`.${d}`));
}

function buildTaintContext(url: string): Record<string, unknown> {
  return {
    paramsContainUntrusted: true,
    tainted: true,
    taint: 'untrusted',
    trustLevel: 'untrusted',
    untrustedSource: url,
    taintSources: [`browser-profile:${url}`],
  };
}

function looksLikeDefaultBrowserProfile(profileDir: string): boolean {
  const norm = profileDir.replace(/\\/g, '/').toLowerCase();
  return norm.endsWith('/google/chrome/user data') || norm.endsWith('/microsoft/edge/user data') || norm.endsWith('/chromium/user data');
}

/**
 * ADR-0013 Tier-2 dedicated browser Profile host using lazy-loaded `playwright-core` (`launchPersistentContext`).
 * - Only pure-JS `playwright-core` (declared in adapter package, never in core 18 packages).
 * - Domain allowlist enforced on explicit navigation AND all http(s) subresource requests; redirect outside allowlist is blocked/closed.
 * - Cookies/storage never exported to DataCore/logs/LLM; Profile stored only in isolated `userDataDir` with 0700 permissions.
 * - Extracted DOM text carries explicit PIG untrusted taint markers (`paramsContainUntrusted`, `untrusted`, `taintContext`).
 */
export class BrowserProfileHost {
  readonly executablePath: string;
  readonly profileDir: string;
  readonly allowedDomains: string[];
  readonly headless: boolean;
  readonly navigationTimeoutMs: number;
  readonly profileDirMode = DEFAULT_BROWSER_PROFILE_DIR_MODE;

  private context: BrowserContext | null = null;
  private activePage: Page | null = null;
  private blockedUrls: string[] = [];
  private closedCount = 0;

  constructor(opts: BrowserProfileHostOptions) {
    if (!opts || typeof opts.executablePath !== 'string' || !opts.executablePath.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'BrowserProfileHost requires explicit executablePath', { retryable: false });
    }
    if (typeof opts.profileDir !== 'string' || !opts.profileDir.trim()) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'BrowserProfileHost requires explicit profileDir', { retryable: false });
    }
    if (!Array.isArray(opts.allowedDomains) || opts.allowedDomains.length === 0) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'BrowserProfileHost requires non-empty allowedDomains allowlist', { retryable: false });
    }
    const normalized = opts.allowedDomains.map(normalizeDomain);
    if (normalized.some((d) => !d || d === '*')) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'allowedDomains must not be empty or contain wildcard "*"', { retryable: false });
    }
    for (const d of normalized) {
      if (!/^[a-z0-9.:-]+$/.test(d)) {
        throw new PigException('PIG_INVALID_ARGUMENT', `Invalid allowlist domain: ${d}`, { retryable: false });
      }
    }
    const absProfile = path.resolve(opts.profileDir);
    if (looksLikeDefaultBrowserProfile(absProfile)) {
      throw new PigException('PIG_FORBIDDEN', 'Refusing to open user default browser profile directory; ADR-0013 requires a dedicated isolated profileDir', { retryable: false });
    }

    this.executablePath = path.resolve(opts.executablePath);
    this.profileDir = absProfile;
    this.allowedDomains = Array.from(new Set(normalized));
    this.headless = opts.headless !== false;
    this.navigationTimeoutMs = opts.navigationTimeoutMs && opts.navigationTimeoutMs > 0 ? opts.navigationTimeoutMs : 20_000;
  }

  get isOpen(): boolean {
    return this.context !== null;
  }

  get closeCount(): number {
    return this.closedCount;
  }

  getBlockedUrls(): string[] {
    return [...this.blockedUrls];
  }

  /** Current filesystem mode of profileDir (POSIX 0700; on Windows Node reports DACL-derived bits). */
  profileDirStatMode(): number | null {
    try { return fs.statSync(this.profileDir).mode & 0o777; } catch { return null; }
  }

  assertDomainAllowed(rawUrl: string): URL {
    let u: URL;
    try { u = new URL(rawUrl); } catch {
      throw new PigException('PIG_INVALID_ARGUMENT', `Invalid URL: ${rawUrl}`, { retryable: false });
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new PigException('PIG_FORBIDDEN', `Browser profile host forbids non-http(s) scheme: ${u.protocol}`, { retryable: false });
    }
    if (!isUrlAllowedByDomains(u.toString(), this.allowedDomains)) {
      throw new PigException('PIG_FORBIDDEN', `Domain not in browser profile allowlist: ${u.hostname}`, {
        retryable: false,
        details: { host: u.hostname, allowedDomains: this.allowedDomains },
      });
    }
    return u;
  }

  async launch(): Promise<{ profileDir: string; mode: number; isWindows: boolean }> {
    if (this.context) return { profileDir: this.profileDir, mode: this.profileDirStatMode() ?? this.profileDirMode, isWindows: process.platform === 'win32' };
    if (!fs.existsSync(this.executablePath)) {
      throw new PigException('PIG_INVALID_ARGUMENT', `Configured browser executable not found: ${this.executablePath}`, { retryable: false });
    }
    fs.mkdirSync(this.profileDir, { recursive: true, mode: this.profileDirMode });
    try { fs.chmodSync(this.profileDir, this.profileDirMode); } catch { /* Windows ACL fallback */ }

    let playwrightMod: typeof import('playwright-core');
    try {
      playwrightMod = await import('playwright-core');
    } catch (err) {
      throw new PigException('PIG_CAPABILITY_UNAVAILABLE', `playwright-core is not available: ${String((err as Error)?.message || err)}`, { retryable: false });
    }

    this.blockedUrls = [];
    const context = await playwrightMod.chromium.launchPersistentContext(this.profileDir, {
      executablePath: this.executablePath,
      headless: this.headless,
      viewport: { width: 1280, height: 900 },
      args: ['--no-first-run', '--no-default-browser-check'],
    });

    // Intercept all http(s) subresource and navigation requests through the domain allowlist.
    // Use manual redirect hops (`maxRedirects: 0`) so redirect targets never hit network before allowlist check.
    await context.route('**/*', async (route) => {
      const reqUrl = route.request().url();
      if (reqUrl === 'about:blank' || reqUrl.startsWith('blob:') || reqUrl.startsWith('data:')) {
        await route.continue();
        return;
      }
      let currentUrl = reqUrl;
      let method = route.request().method();
      let postData: string | undefined = route.request().postData() || undefined;
      try {
        for (let hop = 0; hop < 8; hop++) {
          this.assertDomainAllowed(currentUrl);
          const response = await route.fetch({
            url: currentUrl,
            method,
            ...(postData !== undefined ? { postData } : {}),
            maxRedirects: 0,
          });
          const status = response.status();
          const location = response.headers()['location'];
          if (status >= 300 && status < 400 && location && hop < 7) {
            currentUrl = new URL(location, currentUrl).toString();
            if (status === 303 || ((status === 301 || status === 302) && method !== 'GET' && method !== 'HEAD')) {
              method = 'GET';
              postData = undefined;
            }
            continue;
          }
          await route.fulfill({ response });
          return;
        }
        throw new Error('too_many_redirects');
      } catch {
        if (currentUrl !== reqUrl || !isUrlAllowedByDomains(reqUrl, this.allowedDomains)) {
          this.blockedUrls.push(currentUrl);
          if (this.blockedUrls.length > 32) this.blockedUrls.shift();
        }
        await route.abort('blockedbyclient').catch(() => undefined);
      }
    });

    this.context = context;
    return { profileDir: this.profileDir, mode: this.profileDirStatMode() ?? this.profileDirMode, isWindows: process.platform === 'win32' };
  }

  private ensureOpen(): BrowserContext {
    if (!this.context) {
      throw new PigException('PIG_PRECONDITION_FAILED', 'BrowserProfileHost is not launched; call launch() first', { retryable: true });
    }
    return this.context;
  }

  private async ensurePageAt(url?: string): Promise<Page> {
    const context = this.ensureOpen();

    if (url !== undefined) {
      this.assertDomainAllowed(url);
      // Fresh tab per explicit navigation so an aborted/error navigation on a previous tab cannot race the new goto.
      const previous = this.activePage;
      if (previous && !previous.isClosed()) {
        this.activePage = null;
        await previous.close().catch(() => undefined);
      }
      const page = await context.newPage();
      this.activePage = page;
      const blockedCountBefore = this.blockedUrls.length;
      try {
        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: this.navigationTimeoutMs });
      } catch (err) {
        if (this.blockedUrls.length > blockedCountBefore || String((err as Error)?.message || err).includes('ERR_BLOCKED_BY_CLIENT')) {
          throw new PigException('PIG_FORBIDDEN', 'Navigation or redirect blocked by browser domain allowlist', {
            retryable: false,
            details: { requestedUrl: url, blockedUrls: this.getBlockedUrls() },
          });
        }
        throw err;
      }
      try {
        this.assertDomainAllowed(page.url());
      } catch (err) {
        await page.close().catch(() => undefined);
        if (this.activePage === page) this.activePage = null;
        throw err;
      }
      return page;
    }

    let page = this.activePage && !this.activePage.isClosed() ? this.activePage : null;
    if (!page) {
      page = await context.newPage();
      this.activePage = page;
    }

    try {
      this.assertDomainAllowed(page.url());
    } catch (err) {
      await page.close().catch(() => undefined);
      if (this.activePage === page) this.activePage = null;
      throw err;
    }
    return page;
  }

  async openPage(url: string): Promise<{ url: string; title: string }> {
    if (!this.context) await this.launch();
    const page = await this.ensurePageAt(url);
    return { url: page.url(), title: await page.title() };
  }

  async readDomText(opts?: { url?: string; selector?: string; maxChars?: number }): Promise<BrowserDomTextResult> {
    if (!this.context) {
      if (!opts?.url) {
        throw new PigException('PIG_PRECONDITION_FAILED', 'BrowserProfileHost is not open and no url was provided', { retryable: false });
      }
      await this.launch();
    }
    const page = await this.ensurePageAt(opts?.url);
    const maxChars = Math.min(200_000, Math.max(1, opts?.maxChars ?? 20_000));
    let rawText: string;
    if (opts?.selector) {
      const texts = await page.locator(opts.selector).allInnerTexts();
      rawText = texts.join('\n');
    } else {
      rawText = await page.evaluate(() => {
        const b = (globalThis as any).document?.body;
        return b ? (b.innerText || b.textContent || '') : '';
      });
    }
    const url = page.url();
    const title = await page.title();
    return {
      text: String(rawText || '').slice(0, maxChars),
      url,
      title,
      ...(opts?.selector ? { selector: opts.selector } : {}),
      untrusted: true,
      untrustedContent: true,
      paramsContainUntrusted: true,
      taint: 'untrusted',
      trustLevel: 'untrusted',
      taintSource: `browser-profile:${url}`,
      taintContext: buildTaintContext(url),
      capturedAt: new Date().toISOString(),
    };
  }

  async fillForm(opts: {
    url?: string;
    fields: Array<{ selector: string; value: string }>;
    submitSelector?: string;
    pressEnter?: boolean;
  }): Promise<BrowserFillResult> {
    if (!Array.isArray(opts?.fields) || opts.fields.length === 0 || opts.fields.some((f) => !f || typeof f.selector !== 'string' || !f.selector || typeof f.value !== 'string')) {
      throw new PigException('PIG_INVALID_ARGUMENT', 'fillForm requires non-empty fields[{selector, value}] with string values', { retryable: false });
    }
    if (!this.context) {
      if (!opts.url) throw new PigException('PIG_PRECONDITION_FAILED', 'fillForm requires launched host or url', { retryable: false });
      await this.launch();
    }
    const page = await this.ensurePageAt(opts.url);
    try {
      for (const f of opts.fields) {
        await page.fill(f.selector, f.value, { timeout: this.navigationTimeoutMs });
      }
      if (opts.submitSelector) {
        await page.click(opts.submitSelector, { timeout: this.navigationTimeoutMs });
      } else if (opts.pressEnter) {
        await page.keyboard.press('Enter');
      }
      if (opts.submitSelector || opts.pressEnter) {
        await page.waitForLoadState('domcontentloaded', { timeout: 5_000 }).catch(() => undefined);
      }
      // Final URL must still be inside allowlist (form action to external domain is blocked/closed).
      this.assertDomainAllowed(page.url());
    } catch (err) {
      if (err instanceof PigException) throw err;
      if (this.blockedUrls.length > 0 || String((err as Error)?.message || err).includes('ERR_BLOCKED_BY_CLIENT')) {
        throw new PigException('PIG_FORBIDDEN', 'Form navigation blocked by browser domain allowlist', {
          retryable: false,
          details: { blockedUrls: this.getBlockedUrls() },
        });
      }
      throw err;
    }

    const url = page.url();
    // Never return typed field values (may include passwords) or cookies/storage to callers/logs.
    return {
      ok: true,
      url,
      title: await page.title(),
      filledCount: opts.fields.length,
      submitted: Boolean(opts.submitSelector || opts.pressEnter),
      untrusted: true,
      untrustedContent: true,
      paramsContainUntrusted: true,
      taintContext: buildTaintContext(url),
    };
  }

  /** Capability entries for PIG CapabilityRegistry registration; invocations go through CapabilityGateway/Policy. */
  toComputeHandlers(): Array<{
    descriptor: CapabilityDescriptor;
    capabilityId: string;
    handler: (input?: Record<string, unknown>) => Promise<unknown>;
  }> {
    const readDesc: CapabilityDescriptor = {
      capabilityId: 'browser.profile.read_dom_text',
      version: '1.0.0',
      description: 'Read DOM text from an authorized persistent browser profile within domain allowlist (output untrusted)',
      inputSchema: {
        type: 'object',
        properties: { url: { type: 'string' }, selector: { type: 'string' }, maxChars: { type: 'number' } },
      },
      networkDependency: 'online_optional',
      supportsOffline: false,
      riskClass: 'read_only',
      untrustedContent: true,
      tags: ['browser', 'profile', 'untrusted'],
      owner: { kind: 'adapter', id: 'browser-profile-host' },
      resourceHints: { untrustedContent: true, taintSource: 'browser-profile' },
    } as unknown as CapabilityDescriptor;

    const fillDesc: CapabilityDescriptor = {
      capabilityId: 'browser.profile.fill_form',
      version: '1.0.0',
      description: 'Fill and optionally submit a form in an authorized persistent browser profile within domain allowlist',
      inputSchema: {
        type: 'object',
        required: ['fields'],
        properties: {
          url: { type: 'string' },
          fields: { type: 'array' },
          submitSelector: { type: 'string' },
          pressEnter: { type: 'boolean' },
        },
      },
      networkDependency: 'online_optional',
      supportsOffline: false,
      riskClass: 'external_side_effect',
      untrustedContent: true,
      tags: ['browser', 'profile', 'side-effect'],
      owner: { kind: 'adapter', id: 'browser-profile-host' },
      resourceHints: { untrustedContent: true, taintSource: 'browser-profile' },
    } as unknown as CapabilityDescriptor;

    return [
      {
        descriptor: readDesc,
        capabilityId: readDesc.capabilityId,
        handler: async (input) => this.readDomText((input ?? {}) as { url?: string; selector?: string; maxChars?: number }),
      },
      {
        descriptor: fillDesc,
        capabilityId: fillDesc.capabilityId,
        handler: async (input) => this.fillForm(input as Parameters<BrowserProfileHost['fillForm']>[0]),
      },
    ];
  }

  /** Close context and release browser process immediately; safe to call repeatedly. */
  async close(): Promise<void> {
    const ctx = this.context;
    this.context = null;
    this.activePage = null;
    if (!ctx) return;
    try {
      await Promise.race([
        ctx.close(),
        new Promise<void>((_, reject) => setTimeout(() => reject(new Error('browser_close_timeout')), 10_000)),
      ]);
    } catch {
      try { await ctx.browser()?.close(); } catch { /* ignore */ }
    }
    this.closedCount++;
  }

  async unbind(): Promise<void> {
    await this.close();
  }
}
