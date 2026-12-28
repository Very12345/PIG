#!/usr/bin/env node
/**
 * ADR-0044 import boundary gate (zero external dependencies):
 * 1) No deep-path imports into @pig/* packages (e.g. @pig/x/src/... or @pig/x/dist/...).
 * 2) No cross-package relative imports (e.g. ../../other-core/src/...).
 * 3) Relative imports inside a package must carry an explicit extension (.js/.mjs/.cjs/.json/...).
 * 4) Core packages (packages/*-core) must not directly import another *-core package
 *    (must communicate via @pig/contract port interfaces injected by runtime).
 * 5) Each package must declare its own direct imports and literal import.meta.resolve targets.
 *
 * Usage:
 *   node scripts/lint-imports.mjs
 *   node scripts/lint-imports.mjs --json
 */
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const onlyJson = process.argv.includes('--json');
const groups = ['packages', 'adapters', 'units', 'apps'];

const ALLOWED_REL_EXT = /\.(?:js|mjs|cjs|json|css|html|png|svg|wasm)$/;
// Match bare package roots (including scoped subpaths), excluding paths, URLs and #imports.
const PACKAGE_ROOT_RE = /^((?:@[\w.-]+\/)?[a-zA-Z0-9-][\w.-]*)(?:\/|$)/;
// Bounded patterns (avoid catastrophic backtracking on multi-MB generated UI bundles).
const FROM_RE = /\b(?:import|export)\s+(?:type\s+)?[^;]{0,600}?\bfrom\s+['"]([^'"]+)['"]/g;
const SIDE_EFFECT_IMPORT_RE = /(?:^|[\n;])[ \t]*import\s+['"]([^'"]+)['"]/g;
const DYNAMIC_IMPORT_RE = /\bimport(?:\.meta\.resolve)?\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name === 'node_modules' || ent.name === 'dist' || ent.name.startsWith('.') || ent.name === 'test' || ent.name === 'tests') {
      continue;
    }
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) walk(p, out);
    else if (/\.(?:ts|mts|cts|tsx)$/.test(ent.name) && !ent.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

function extractSpecifiers(raw) {
  const lines = raw.split('\n');
  let inBlockComment = false;
  const cleanedLines = [];

  for (let i = 0; i < lines.length; i++) {
    let ln = lines[i];
    // Generated embedded asset lines (base64 images / minified bundle literals) never carry ES imports.
    if (ln.length > 4000) {
      cleanedLines.push('');
      continue;
    }
    if (inBlockComment) {
      const endIdx = ln.indexOf('*/');
      if (endIdx === -1) {
        cleanedLines.push('');
        continue;
      }
      ln = ' '.repeat(endIdx + 2) + ln.slice(endIdx + 2);
      inBlockComment = false;
    }
    let out = '';
    let inStr = null;
    for (let j = 0; j < ln.length; j++) {
      const ch = ln[j];
      const next = ln[j + 1];
      if (inStr) {
        out += ch;
        if (ch === '\\' && j + 1 < ln.length) {
          out += ln[++j];
        } else if (ch === inStr) {
          inStr = null;
        }
        continue;
      }
      if (ch === '/' && next === '/') break;
      if (ch === '/' && next === '*') {
        const endIdx = ln.indexOf('*/', j + 2);
        if (endIdx === -1) {
          inBlockComment = true;
          break;
        }
        out += ' '.repeat(endIdx + 2 - j);
        j = endIdx + 1;
        continue;
      }
      if (ch === "'" || ch === '"' || ch === '`') inStr = ch;
      out += ch;
    }
    cleanedLines.push(out);
  }

  const cleaned = cleanedLines.join('\n');
  const lineAt = (idx) => {
    let ln = 1;
    for (let i = 0; i < idx && i < cleaned.length; i++) if (cleaned[i] === '\n') ln++;
    return ln;
  };

  const specs = [];
  for (const re of [FROM_RE, SIDE_EFFECT_IMPORT_RE, DYNAMIC_IMPORT_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const spec = m[1];
      if (spec) specs.push({ spec, line: lineAt(m.index) });
    }
  }
  return specs;
}

const files = [];
for (const g of groups) {
  const gdir = path.join(root, g);
  if (!fs.existsSync(gdir)) continue;
  for (const pkg of fs.readdirSync(gdir)) {
    const pkgDir = path.join(gdir, pkg);
    if (fs.statSync(pkgDir).isDirectory()) {
      const manifestPath = path.join(pkgDir, 'package.json');
      const manifest = fs.existsSync(manifestPath) ? JSON.parse(fs.readFileSync(manifestPath, 'utf8')) : null;
      const selfPkgName = manifest?.name ?? `@pig/${pkg}`;
      const declared = manifest && new Set(Object.keys({
        ...manifest.dependencies, ...manifest.optionalDependencies, ...manifest.peerDependencies,
      }));
      for (const file of walk(path.join(pkgDir, 'src'))) {
        files.push({ file, pkgDir, group: g, pkg, selfPkgName, declared });
      }
    }
  }
}
files.sort((a, b) => a.file.localeCompare(b.file));

const violations = [];

for (const { file, pkgDir, group, pkg, selfPkgName, declared } of files) {
  const relFile = path.relative(root, file).split(path.sep).join('/');
  const isCorePkg = group === 'packages' && pkg.endsWith('-core');
  const raw = fs.readFileSync(file, 'utf8');

  for (const { spec, line } of extractSpecifiers(raw)) {
    if (spec.startsWith('@pig/')) {
      const segments = spec.split('/');
      if (segments.length > 2) {
        violations.push({ file: relFile, line, rule: 'deep-package-import', spec });
        continue;
      }
      if (isCorePkg && segments.length === 2 && segments[1].endsWith('-core') && spec !== selfPkgName) {
        violations.push({ file: relFile, line, rule: 'no-core-to-core-import', spec });
        continue;
      }
    }
    if (spec.startsWith('.')) {
      const resolved = path.resolve(path.dirname(file), spec);
      const relToPkg = path.relative(pkgDir, resolved);
      if (relToPkg.startsWith('..') || path.isAbsolute(relToPkg)) {
        violations.push({ file: relFile, line, rule: 'cross-package-relative-import', spec });
      } else if (!ALLOWED_REL_EXT.test(spec)) {
        violations.push({ file: relFile, line, rule: 'missing-relative-extension', spec });
      }
      continue;
    }
    const dependency = PACKAGE_ROOT_RE.exec(spec)?.[1];
    if (declared && dependency && dependency !== selfPkgName && !isBuiltin(spec) && !declared.has(dependency)) {
      violations.push({ file: relFile, line, rule: 'undeclared-dependency', spec });
    }
  }
}

const report = {
  ok: violations.length === 0,
  scannedFiles: files.length,
  violationCount: violations.length,
  violations,
};

if (onlyJson) {
  console.log(JSON.stringify(report, null, 2));
} else if (violations.length > 0) {
  console.error(`[lint-imports] ADR-0044 boundary violations: ${violations.length}`);
  for (const v of violations.slice(0, 40)) console.error(`  ${v.file}:${v.line}: ${v.rule} -> ${v.spec}`);
} else {
  console.log(`[lint-imports] OK (${files.length} source files checked, 0 ADR-0044 boundary violations)`);
}

process.exit(report.ok ? 0 : 1);
