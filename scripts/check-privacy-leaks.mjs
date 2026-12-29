#!/usr/bin/env node
/**
 * PIG public-push privacy gate (zero external dependencies).
 * Scans files that would be committed (git tracked + untracked non-ignored, or explicit --files list)
 * for real Tailscale private IPs, API key / token literals, private keys, and personal home paths.
 *
 * Allowlist: scripts/privacy-allowlist.json (optional) — explicit known-good test/example literals.
 * Secret values are masked in console output so findings never leak into CI logs.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const onlyJson = args.includes('--json');
const filesIdx = args.indexOf('--files');
const filesEq = args.find(a => a.startsWith('--files='));
const filesRaw = filesEq ? filesEq.slice('--files='.length) : (filesIdx >= 0 ? args[filesIdx + 1] : null);
const explicitFiles = filesRaw ? filesRaw.split(',').map(s => s.trim()).filter(Boolean) : null;

const allowlistPath = path.join(root, 'scripts/privacy-allowlist.json');
const allowCfg = fs.existsSync(allowlistPath)
  ? JSON.parse(fs.readFileSync(allowlistPath, 'utf8'))
  : {};
const allowIps = new Set(allowCfg.allowIps || []);
const allowValues = new Set(allowCfg.allowValues || []);
const allowValuePrefixes = allowCfg.allowValuePrefixes || [];

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.ico', '.bmp', '.pdf', '.zip', '.gz', '.xz',
  '.exe', '.dll', '.node', '.so', '.dylib', '.asar', '.woff', '.woff2', '.ttf', '.otf',
  '.pak', '.dat', '.bin', '.keystore', '.p12', '.pem', '.crt', '.mp4', '.wav', '.mp3',
]);
const SKIP_BASENAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);

const TAILSCALE_IPV4_RE = /\b100\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})(?![\d/])/g;
const SECRET_RES = [
  { id: 'openai-style-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'github-token', re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/g },
];
const PRIVATE_KEY_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/g;
const WIN_USER_RE = /\bC:[\\/]+Users[\\/]+([^\\/\s'"`<>):;,]+)/gi;
const MAC_USER_RE = /(?<![\w])\/Users\/([^/\s'"`<>):;,]+)/g;

const WIN_USER_PLACEHOLDERS = new Set(['public', 'default', 'default user', 'all users', 'username', 'user', 'user_name', '<username>', '<user>']);
const MAC_USER_PLACEHOLDERS = new Set(['shared', 'guest', 'username', 'user', '<username>', '<user>']);

function isAllowedValue(val) {
  if (allowValues.has(val)) return true;
  return allowValuePrefixes.some(p => val.startsWith(p));
}

function maskSecret(s) {
  return s.length <= 10 ? s.slice(0, 4) + '***' : s.slice(0, 6) + '***(' + s.length + ' chars)';
}

function collectRepoFiles() {
  if (explicitFiles) return explicitFiles.map(f => path.resolve(root, f));
  const r = spawnSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '-z'], {
    cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error('git ls-files failed: ' + String(r.stderr || r.error || ''));
  return String(r.stdout || '').split('\0').filter(Boolean).map(rel => path.resolve(root, rel));
}

const files = collectRepoFiles();
const violations = [];

for (const file of files) {
  if (!fs.existsSync(file)) continue;
  const st = fs.statSync(file);
  if (!st.isFile() || st.size > 25 * 1024 * 1024) continue;
  const ext = path.extname(file).toLowerCase();
  const base = path.basename(file);
  if (BINARY_EXTS.has(ext) || SKIP_BASENAMES.has(base)) continue;

  // Skip this gate's own script and allowlist to avoid self-matching the rule literals.
  if (path.resolve(file) === fileURLToPath(import.meta.url) || path.resolve(file) === path.resolve(allowlistPath)) continue;

  const relFile = path.relative(root, file).split(path.sep).join('/');
  const text = fs.readFileSync(file, 'utf8');
  if (text.includes('\0')) continue; // binary content safety skip

  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const lineNo = i + 1;
    if (!line) continue;

    // 1) Tailscale CGNAT IPs outside allowlist
    for (const m of line.matchAll(TAILSCALE_IPV4_RE)) {
      const second = Number(m[1]);
      if (second < 64 || second > 127) continue;
      const ip = m[0];
      if (!allowIps.has(ip)) {
        violations.push({ file: relFile, line: lineNo, rule: 'tailscale-private-ip', match: ip });
      }
    }

    // 2) API key / token literals
    for (const { id, re } of SECRET_RES) {
      for (const m of line.matchAll(re)) {
        if (!isAllowedValue(m[0])) {
          violations.push({ file: relFile, line: lineNo, rule: id, match: maskSecret(m[0]) });
        }
      }
    }

    // 3) Private keys
    for (const m of line.matchAll(PRIVATE_KEY_RE)) {
      violations.push({ file: relFile, line: lineNo, rule: 'private-key-block', match: m[0] });
    }

    // 4) Personal user-home absolute paths
    for (const m of line.matchAll(WIN_USER_RE)) {
      const user = m[1].toLowerCase();
      if (WIN_USER_PLACEHOLDERS.has(user) || isAllowedValue(m[0])) continue;
      violations.push({ file: relFile, line: lineNo, rule: 'windows-user-home-path', match: m[0] });
    }
    for (const m of line.matchAll(MAC_USER_RE)) {
      const user = m[1].toLowerCase();
      if (MAC_USER_PLACEHOLDERS.has(user) || isAllowedValue(m[0])) continue;
      violations.push({ file: relFile, line: lineNo, rule: 'macos-user-home-path', match: m[0] });
    }
  }
}

const report = { ok: violations.length === 0, scannedFiles: files.length, violationCount: violations.length, violations };
if (onlyJson) {
  console.log(JSON.stringify(report, null, 2));
} else if (!report.ok) {
  console.error(`[lint-privacy] Privacy leaks detected: ${violations.length}`);
  for (const v of violations.slice(0, 40)) console.error(`  ${v.file}:${v.line}: ${v.rule} -> ${v.match}`);
} else {
  console.log(`[lint-privacy] OK (${files.length} candidate files checked, 0 privacy leaks)`);
}
process.exit(report.ok ? 0 : 1);
