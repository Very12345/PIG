import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const root = path.resolve(__dirname, '..');
const script = path.join(root, 'scripts', 'check-privacy-leaks.mjs');

function runGateOnContent(content: string, asJson = false) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pig-privacy-gate-'));
  const fp = path.join(dir, 'sample.txt');
  fs.writeFileSync(fp, content, 'utf8');
  try {
    const r = spawnSync(process.execPath, [script, `--files=${fp}`, ...(asJson ? ['--json'] : [])], { encoding: 'utf8' });
    return { code: r.status, out: (r.stdout || '') + (r.stderr || ''), json: asJson ? JSON.parse(r.stdout) : null };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('T-13 privacy leak gate script', () => {
  it('passes clean content including documentation placeholder IPs and allowlisted dummy test keys', () => {
    const r = runGateOnContent([
      'const url = "http://100.64.0.10:17890";',
      'const dns = "100.100.100.200";',
      'const doc = "192.0.2.10";',
      'const fake = "sk-live-super-secret-123456";',
      'const pub = "C:\\\\Users\\\\Public\\\\Documents\\\\readme.txt";',
    ].join('\n'), true);
    expect(r.code).toBe(0);
    expect(r.json.ok).toBe(true);
    expect(r.json.violationCount).toBe(0);
  });

  it('detects non-allowlisted Tailscale IPs, high-entropy keys, tokens, private keys and personal home paths', () => {
    // Compose negative samples at runtime so this test file itself never contains literal secrets.
    const fakeKey = 'sk-' + 'LiveRealKey9x8c7v6b5n4m3q2w1e';
    const content = [
      'line 1 clean',
      `const ts = "http://100.77.88.${99}:17890";`,
      `const key = "${fakeKey}";`,
      'const gh = "gh' + 'p_aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY2zA";',
      'const pk = "-----BEGIN ' + 'OPENSSH PRIVATE KEY-----";',
      'const home = "C:' + '\\\\Users\\\\' + 'some_person\\\\project";',
    ].join('\n');
    const r = runGateOnContent(content, true);
    expect(r.code).toBe(1);
    expect(r.json.ok).toBe(false);
    const rules = r.json.violations.map((v: any) => v.rule);
    for (const expected of ['tailscale-private-ip', 'openai-style-key', 'github-token', 'private-key-block', 'windows-user-home-path']) {
      expect(rules).toContain(expected);
    }
    expect(r.json.violations.find((v: any) => v.rule === 'tailscale-private-ip').line).toBe(2);
    // Console output must never contain the full candidate secret
    const rHuman = runGateOnContent(content, false);
    expect(rHuman.code).toBe(1);
    expect(rHuman.out).not.toContain(fakeKey);
    expect(rHuman.out).toContain('***');
  });

  it('passes cleanly on the current repository candidate files', () => {
    const r = spawnSync(process.execPath, [script], { cwd: root, encoding: 'utf8' });
    expect(r.status, (r.stdout || '') + (r.stderr || '')).toBe(0);
  }, 30_000);
});
