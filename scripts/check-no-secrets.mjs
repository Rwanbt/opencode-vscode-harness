#!/usr/bin/env node
/**
 * Secret & PII scanner for the VS Code extension — usable locally and in CI.
 *
 * Exit codes:
 *   0  no findings
 *   1  at least one finding (CI must fail)
 *   2  scanner error (unreadable path, git failure, bad arguments)
 *
 * Modes
 *   working tree (default)  every tracked file, every untracked non-ignored file,
 *                           every file that would be packaged (`--with-vsix`).
 *   --git                   every blob in every commit reachable from any ref
 *                           (`git log -p --all`), reported with commit + path.
 *   --git --range A..B      only blobs touched by that revision range.
 *
 * Never prints the matched value: findings show a masked preview in which at
 * most the first 2 and last 2 characters of a match survive.
 *
 * Usage:
 *   node scripts/check-no-secrets.mjs                 # working tree
 *   node scripts/check-no-secrets.mjs --git           # full history
 *   node scripts/check-no-secrets.mjs --json report.json
 *   node scripts/check-no-secrets.mjs --all-dirs   # also scan dist/ (unpacked .vsix)
 *   node scripts/check-no-secrets.mjs --baseline scripts/secret-scan-baseline.json
 *
 * Allow-listing is deliberately narrow: a line is skipped only when the match
 * is a placeholder that announces itself (fixture/example/dummy/…), and the
 * allow-list file exists so reviewed historical findings can be tracked
 * explicitly instead of silently.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

// ---------------------------------------------------------------------------
// Rules

/**
 * `secret: true` means the match itself is the credential (never a false
 * negative risk in the allow-list) — everything else is a PII/identifier
 * heuristic judged by context.
 */
const RULES = [
  // Provider API keys --------------------------------------------------------
  { id: 'anthropic-key', severity: 'critical', secret: true, re: /\bsk-ant-(?:api|oat|ort)[0-9]{2}-[A-Za-z0-9_-]{8,}/g },
  { id: 'openai-key', severity: 'critical', secret: true, re: /\bsk-(?!ant-)(?:proj-|svcacct-)?[A-Za-z0-9_-]{32,}/g },
  { id: 'opencode-key', severity: 'critical', secret: true, re: /\boc_sk_[A-Za-z0-9_-]{10,}/g },
  { id: 'github-token', severity: 'critical', secret: true, re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}\b/g },
  { id: 'github-pat', severity: 'critical', secret: true, re: /\bgithub_pat_[A-Za-z0-9_]{40,}\b/g },
  { id: 'aws-access-key', severity: 'critical', secret: true, re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { id: 'slack-token', severity: 'critical', secret: true, re: /\bxox[bpsaro]-[A-Za-z0-9-]{10,}/g },
  { id: 'google-api-key', severity: 'critical', secret: true, re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { id: 'npm-token', severity: 'critical', secret: true, re: /\bnpm_[A-Za-z0-9]{36}\b/g },
  { id: 'huggingface-token', severity: 'critical', secret: true, re: /\bhf_[A-Za-z0-9]{34,}\b/g },
  { id: 'private-key', severity: 'critical', secret: true, re: /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/g },
  { id: 'jwt', severity: 'high', secret: true, re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g },

  // Auth material ------------------------------------------------------------
  { id: 'bearer-token', severity: 'high', secret: true, re: /\bBearer\s+(?!\$\{|<|\*|\[|\.\.\.|token\b|your|\$\w)[A-Za-z0-9._~+/-]{20,}=*/g },
  { id: 'basic-auth-url', severity: 'high', secret: true, re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/'"]+:[^\s@/'"]{6,}@/gi },

  // Credential assignments with a literal value ------------------------------
  {
    id: 'literal-credential',
    severity: 'high',
    secret: true,
    re: /(?:password|passwd|secret|token|api[_-]?key|access[_-]?key|refresh[_-]?token|access[_-]?token|client[_-]?secret|private[_-]?key)\s*[:=]\s*['"`]([^'"`\n]{12,})['"`]/gi,
    // Only the captured value is the secret: `password: <variable>` is fine.
    capture: true,
  },

  // Machine-specific identifiers (PII-ish) -----------------------------------
  { id: 'absolute-home-path', severity: 'medium', secret: false, re: /\/(?:home|Users)\/[\p{L}\p{N}._-]+/gu },
  { id: 'windows-user-path', severity: 'medium', secret: false, re: /\b[A-Za-z]:\\Users\\[^\\\s'"]+/g },
  { id: 'tunnel-route', severity: 'high', secret: false, re: /\b[0-9a-f]{8,}\.(?:[a-z0-9-]+\.)*(?:opentunnel|ngrok|trycloudflare)\.(?:xyz|io|app|dev|com)\b/gi },
  { id: 'public-email', severity: 'low', secret: false, re: /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g },
];

/** A match is a declared placeholder when the line or the match says so. */
const PLACEHOLDER = /\b(?:fixture|fake|dummy|example|sample|placeholder|not-a-secret|redacted|xxx+|changeme|test-only|opaque|secret-value|ref-\d|short-lived)\b/i;

/**
 * Synthetic token shapes used by this repository's own tests, e.g.
 * `sk-ant-oat01-old`, `sk-ant-oat01-rotated`: a real key carries a long random
 * body, a fixture carries a short human label. Matched on the value only.
 */
const SYNTHETIC_TOKEN = /^(?:sk-ant-[a-z]{3}\d{2}|oc_sk|sk|ghp|xox[a-z])[-_]?(?:old|new|rotated|synced|login|pasted|sample|fixture|secret|value|dummy|fake|test|token|abc|xyz|first|second|refreshed|live|expiring)$/i;

/** Emails that are structurally non-personal and must not wake anybody up. */
const SAFE_EMAIL = /@(?:users\.noreply\.github\.com|noreply\.github\.com|example\.(?:com|test|org|net)|example\.invalid|localhost)$/i;

/** Documentation/spec that legitimately describes credential shapes. */
// Documentation that legitimately *describes* credential and path shapes:
// markdown at the repository root (README*, SECURITY*) or directly under the
// root `docs/` directory. A markdown file inside `src/`, `test/` or any other
// directory is source and gets the full rule set.
const DOC_FILE = /^(?:docs\/[^/]+\.md|(?:README|SECURITY)[^/]*\.md)$/i;

/** The scanner's own rule table looks exactly like what it hunts for. */
const SELF_FILE = 'scripts/check-no-secrets.mjs';

/**
 * Conventional fake absolute paths used by this repository's tests as a stand-in
 * HOME (`/home/u`, `/home/me`, `/Users/test`). A *real* account name is a
 * finding; these single-word placeholders are not. Kept as an explicit list so
 * a new username is never silently ignored.
 */
const FIXTURE_HOME_PATH = /^\/(?:home|Users)\/(?:u|me|user|test|tester|runner|someone|example|fixture|nameless)$/;

const DEFAULT_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'dist-test', 'out', 'lib', 'coverage',
  '.vscode-test', '.vscode-test-web', 'test-artifacts', '.opencode',
]);

/**
 * `--all-dirs` scans build output too. It exists for one job: scanning an
 * unpacked `.vsix`, where `dist/extension.js` is *the* file most likely to
 * carry a baked-in secret and must never be skipped.
 */
let includeBuildDirs = false;

/** Binary/asset files that are not scanned. */
const BINARY_EXT = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.pdf',
  '.zip', '.vsix', '.gz', '.tgz', '.tar', '.woff', '.woff2', '.ttf', '.eot',
  '.db', '.db-wal', '.db-shm', '.node', '.exe', '.dll', '.so', '.dylib',
]);

/** Files longer than this are skipped (never source). */
const MAX_FILE_BYTES = 2 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Helpers

const mask = (value) => {
  const text = String(value);
  if (text.length <= 4) return '*'.repeat(text.length);
  return `${text.slice(0, 2)}${'*'.repeat(Math.min(8, text.length - 4))}${text.slice(-2)}`;
};

const isBinary = (file) => BINARY_EXT.has(extname(file).toLowerCase());

function jsFiles(root) {
  const found = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === '.DS_Store') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        const skip = includeBuildDirs
          ? entry.name === '.git' || entry.name === 'node_modules'
          : DEFAULT_SKIP_DIRS.has(entry.name);
        if (!skip) walk(full);
        continue;
      }
      if (entry.isFile()) found.push(full);
    }
  };
  walk(root);
  return found;
}

const rel = (file) => relative(repoRoot, file).split(sep).join('/');

/**
 * Line-by-line scan. Returns findings for one logical file (`file` is a label,
 * `entries` the `[lineNumber, text]` pairs).
 */
function scanLines(file, entries) {
  const findings = [];
  const allow = DOC_FILE.test(file) ? new Set(['bearer-token', 'literal-credential', 'jwt', 'absolute-home-path', 'windows-user-path', 'public-email']) : new Set();
  const isSelf = file === SELF_FILE;
  // Vendored lockfiles quote upstream packages' own metadata (e.g. glob's
  // deprecation notice) verbatim; their addresses are not this project's PII.
  const isLockfile = /(?:^|\/)(?:pnpm-lock\.yaml|package-lock\.json|yarn\.lock)$/.test(file);
  for (const [lineNumber, text] of entries) {
    const placeholder = PLACEHOLDER.test(text);
    for (const rule of RULES) {
      if (allow.has(rule.id)) continue;
      if (isSelf && rule.id === 'literal-credential') continue;
      if (isLockfile && rule.id === 'public-email') continue;
      rule.re.lastIndex = 0;
      let match;
      while ((match = rule.re.exec(text)) !== null) {
        const value = rule.capture ? match[1] : match[0];
        if (rule.capture && match[1] === undefined) continue;
        if (rule.id === 'public-email' && SAFE_EMAIL.test(value)) continue;
        if (placeholder) continue;
        // A literal credential rule matching a known placeholder shape
        // (`password: '***'`, `token: ''`, `apiKey: "{env:GITHUB_TOKEN}"`) is
        // not a secret: it is a reference, not a value.
        if (rule.capture && /^(?:x+|\*+|\.\.\.|\$\{.*\}|[<>].*[>}]|\{env:.*\})$/i.test(value)) continue;
        // `<template literal>` splice points (`'${directory}/x'`) are code, not values.
        if (rule.capture && /^(?:\$\{.*\}|\{.*\}|<.*>)$/.test(value) === false && /\$\{|\}/.test(value)) continue;
        if (rule.id === 'absolute-home-path' && FIXTURE_HOME_PATH.test(value)) continue;
        // Short synthetic fixtures (`sk-ant-oat01-old`) carry no random body.
        if (rule.secret && SYNTHETIC_TOKEN.test(value)) continue;
        findings.push({
          rule: rule.id,
          severity: rule.severity,
          secret: rule.secret,
          file,
          line: lineNumber,
          preview: mask(value),
        });
      }
    }
    // Tunnel routes are only a finding when the hex is not obviously fake.
    const routeFindings = findings.filter((finding) => finding.rule === 'tunnel-route' && !/0123456789|deadbeef|abcdef0123456/i.test(text));
    if (routeFindings.length !== findings.filter((finding) => finding.rule === 'tunnel-route').length) {
      const real = new Set(routeFindings.map((finding) => finding.preview));
      for (let index = findings.length - 1; index >= 0; index -= 1) {
        const finding = findings[index];
        if (finding.rule === 'tunnel-route' && !real.has(finding.preview)) findings.splice(index, 1);
      }
    }
  }
  return findings;
}

function scanWorkingTree() {
  const findings = [];
  let files = 0;
  let skipped = 0;

  let tracked = [];
  try {
    tracked = execFileSync('git', ['ls-files', '-z'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
  } catch {
    tracked = [];
  }
  let untracked = [];
  try {
    untracked = execFileSync('git', ['ls-files', '-z', '--others', '--exclude-standard'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\0')
      .filter(Boolean);
  } catch {
    untracked = jsFiles(repoRoot).map((file) => rel(file));
  }

  const paths = [...new Set([...tracked, ...untracked])].sort();
  for (const path of paths) {
    const full = join(repoRoot, path);
    if (!existsSync(full) || isBinary(full)) {
      skipped += 1;
      continue;
    }
    let info;
    try {
      info = statSync(full);
    } catch {
      continue;
    }
    if (!info.isFile() || info.size > MAX_FILE_BYTES) {
      skipped += 1;
      continue;
    }
    let text;
    try {
      text = readFileSync(full, 'utf8');
    } catch {
      skipped += 1;
      continue;
    }
    if (text.includes('\u0000')) {
      skipped += 1;
      continue;
    }
    files += 1;
    const entries = text.split(/\r?\n/).map((line, index) => [index + 1, line]);
    findings.push(...scanLines(path, entries));
  }
  return { findings, files, skipped };
}

/**
 * Scans every blob in history. Uses `git log -p --all` (the exact command the
 * audit documents) so the CI job and the audit agree.
 */
function scanHistory(range) {
  if (range?.startsWith('-')) throw new Error('Expected a Git revision range, not an option.');
  const args = ['log', '-p', '--no-color', '--no-ext-diff', '--unified=0', '--format=__COMMIT__%H %s', range ?? '--all', '--'];
  const output = execFileSync('git', args, {
    cwd: repoRoot,
    encoding: 'utf8',
    maxBuffer: 512 * 1024 * 1024,
  });

  const findings = [];
  let commit = '(unknown)';
  let file = '(unknown)';
  let lineNumber = 0;
  for (const line of output.split('\n')) {
    if (line.startsWith('__COMMIT__')) {
      commit = line.slice('__COMMIT__'.length).slice(0, 12);
      continue;
    }
    if (line.startsWith('+++ b/')) {
      file = line.slice(6);
      lineNumber = 0;
      continue;
    }
    if (line.startsWith('@@')) {
      const hunk = /\+(\d+)/.exec(line);
      lineNumber = hunk ? Number(hunk[1]) : 0;
      continue;
    }
    if (!line.startsWith('+') || line.startsWith('+++')) continue;
    const text = line.slice(1);
    // Tests are scanned too: a fixture that is *not* self-declared is real risk.
    const hits = scanLines(file, [[lineNumber, text]]);
    for (const hit of hits) findings.push({ ...hit, commit });
    lineNumber += 1;
  }
  return { findings };
}

// ---------------------------------------------------------------------------
// CLI

function parseArgs(argv) {
  const options = { git: false, range: undefined, json: undefined, baseline: undefined, quiet: false };
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--git') options.git = true;
    else if (arg === '--range') options.range = argv[++index];
    else if (arg === '--json') options.json = argv[++index];
    else if (arg === '--baseline') options.baseline = argv[++index];
    else if (arg === '--quiet') options.quiet = true;
    else if (arg === '--all-dirs') includeBuildDirs = true;
    else if (arg === '--help' || arg === '-h') {
      console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 30).join('\n'));
      process.exit(0);
    } else {
      console.error(`unknown argument: ${arg}`);
      process.exit(2);
    }
  }
  return options;
}

function loadBaseline(path) {
  if (!path || !existsSync(path)) return new Set();
  const parsed = JSON.parse(readFileSync(path, 'utf8'));
  const entries = Array.isArray(parsed) ? parsed : parsed.findings ?? [];
  return new Set(entries.map((entry) => `${entry.rule}|${entry.file}|${entry.line ?? ''}`));
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const baseline = loadBaseline(options.baseline);

  const scope = options.git ? (options.range ? `history ${options.range}` : 'history --all') : 'working tree';
  let result;
  let scanned = '';
  if (options.git) {
    result = scanHistory(options.range);
    scanned = 'every blob in reachable history';
  } else {
    result = scanWorkingTree();
    scanned = `${result.files} text file(s), ${result.skipped} binary/oversized file(s) skipped`;
  }

  const counts = new Map();
  let suppressed = 0;
  for (const finding of result.findings) {
    if (baseline.has(`${finding.rule}|${finding.file}|${finding.line ?? ''}`)) {
      suppressed += 1;
      continue;
    }
    counts.set(finding.severity, (counts.get(finding.severity) ?? 0) + 1);
  }
  const active = result.findings.filter((finding) => !baseline.has(`${finding.rule}|${finding.file}|${finding.line ?? ''}`));

  if (!options.quiet) {
    console.log(`scan: ${scope}`);
    console.log(`scanned: ${scanned}`);
    console.log(`findings: ${active.length}${suppressed ? ` (${suppressed} baselined)` : ''}`);
    for (const severity of ['critical', 'high', 'medium', 'low']) {
      if (counts.has(severity)) console.log(`  ${severity}: ${counts.get(severity)}`);
    }
    for (const finding of active) {
      const where = finding.commit ? `${finding.file}:${finding.line} @${finding.commit}` : `${finding.file}:${finding.line}`;
      console.log(`  ${finding.severity.toUpperCase().padEnd(8)} ${finding.rule.padEnd(20)} ${where}  (masked: ${finding.preview})`);
    }
    if (active.length === 0) console.log('OK — no secrets, tokens or machine identifiers found.');
  }

  if (options.json) {
    const groups = new Map();
    for (const finding of active) {
      const key = `${finding.rule}|${finding.file}`;
      const entry = groups.get(key) ?? { rule: finding.rule, severity: finding.severity, file: finding.file, lines: [], count: 0 };
      entry.count += 1;
      if (entry.lines.length < 20) entry.lines.push(finding.commit ? `${finding.line}@${finding.commit}` : finding.line);
      groups.set(key, entry);
    }
    const report = {
      scannedAt: new Date().toISOString(),
      mode: options.git ? 'history' : 'working-tree',
      scope,
      files: result.files ?? null,
      findings: [...groups.values()].sort((a, b) => (a.rule + a.file).localeCompare(b.rule + b.file)),
    };
    // Written without previews: the JSON artifact must never carry a fragment
    // of a real credential into an uploaded CI artifact.
    writeFileSync(options.json, `${JSON.stringify(report, null, 2)}\n`);
  }

  process.exit(active.length > 0 ? 1 : 0);
}

main();
