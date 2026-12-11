#!/usr/bin/env node
/**
 * Verifies the contents of a packaged `.vsix`.
 *
 * Asserts the payload is exactly the allowed set:
 *
 *   extension/package.json
 *   extension/readme.md            (or README.md)
 *   extension/LICENSE              (+ optional LICENSE.txt)
 *   extension/changelog.md         (or CHANGELOG.md — `vsce` lowercases it)
 *   extension/dist/**              (built extension + webview assets)
 *   extension/media/**             (icon, css)
 *   extension/docs/<ALLOWED_DOCS>  (user-facing reference only)
 *
 * Anything else — tests, fixtures, logs, artifacts, sourcemaps, `node_modules`,
 * `.env`, `src/`, `.opencode/`, SECURITY.md, the maintainer audit docs — fails.
 * It also runs the secret scanner over the extracted payload, so a credential
 * that reaches the bundle fails the build even if the file list is "allowed".
 *
 * Usage:
 *   node scripts/verify-package.mjs [--proposed] [path/to/extension.vsix]
 * Stable mode (default) refuses manifests that require proposed APIs.
 * Exit: 0 ok, 1 violation, 2 usage/IO error.
 */
import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, '..');

/** Documentation that is genuinely useful to an installed extension. */
const ALLOWED_DOCS = new Set([
  'docs/host-protocol.md',
  'docs/opencode-features.md',
  'docs/spec-quota-accounts.md',
  'docs/tunnel.md',
]);

const ALLOWED_ROOT = new Set([
  'package.json',
  'readme.md',
  'license',
  'license.txt',
  'changelog.md',
]);

/**
 * Returns the violation message for one path inside `extension/`, or
 * `undefined` when the path is allowed.
 */
function violation(path) {
  const normalised = path.split(sep).join('/');
  // `vsce` lowercases the root documents (README.md → readme.md,
  // CHANGELOG.md → changelog.md), so the allow-list is case-insensitive there.
  if (ALLOWED_ROOT.has(normalised.toLowerCase())) return undefined;
  if (normalised.startsWith('dist/')) {
    if (/\.(?:map|ts|tsx)$/.test(normalised)) return 'source or sourcemap in dist/';
    return undefined;
  }
  if (normalised.startsWith('media/')) return undefined;
  if (normalised.startsWith('docs/')) {
    return ALLOWED_DOCS.has(normalised) ? undefined : 'documentation not on the allow-list';
  }
  // Explicit, high-signal reasons first so the CI log is actionable.
  if (/(?:^|\/)\.env/.test(normalised)) return 'environment file';
  if (/(?:^|\/)test-artifacts\//.test(normalised)) return 'test artifact';
  if (/(?:^|\/)test(?:-runner)?\//.test(normalised)) return 'test code';
  if (/(?:^|\/)src\//.test(normalised)) return 'TypeScript source';
  if (/(?:^|\/)node_modules\//.test(normalised)) return 'bundled dependencies';
  if (/(?:^|\/)\.opencode\//.test(normalised)) return 'local agent state';
  if (/\.log$/.test(normalised)) return 'log file';
  if (/\.(?:pem|key|p12|pfx|crt)$/.test(normalised)) return 'credential/key material';
  if (/(?:^|\/)SECURITY(?:-AUDIT)?\.md$/.test(normalised)) return 'maintainer security document';
  if (/(?:^|\/)CROSS-PLATFORM\.md$/.test(normalised)) return 'maintainer document';
  return 'not on the allow-list';
}

function main() {
  const args = process.argv.slice(2);
  const proposed = args.includes('--proposed');
  const { name, version } = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8'));
  const target = args.find((arg) => arg !== '--proposed') ?? join(repoRoot, proposed ? `${name}-proposed.vsix` : `${name}-${version}.vsix`);
  if (!existsSync(target)) {
    console.error(`verify-package: no .vsix at ${target} (run \`pnpm run package\` first)`);
    process.exit(2);
  }

  // Windows ships bsdtar (which reads ZIP), but its GitHub runner does not ship unzip.
  const windows = process.platform === 'win32';
  const archiveTool = windows ? 'tar.exe' : 'unzip';
  let listing;
  try {
    listing = execFileSync(archiveTool, [windows ? '-tf' : '-Z1', resolve(target)], { encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
      .split('\n')
      .map((line) => line.trim())
      .filter(Boolean);
  } catch (error) {
    console.error(`verify-package: cannot read ${target} (is ${archiveTool} installed?) — ${error.message}`);
    process.exit(2);
  }

  const problems = [];
  const extensionEntries = listing
    .filter((entry) => entry.startsWith('extension/'))
    .map((entry) => entry.slice('extension/'.length))
    // Directory entries (`extension/dist/`) and the bare `extension/` root are
    // not files; only files are subject to the allow-list.
    .filter((entry) => entry !== '' && !entry.endsWith('/'));
  for (const entry of extensionEntries) {
    const reason = violation(entry);
    if (reason) problems.push(`${entry}  (${reason})`);
  }

  // The extension must actually carry its code, manifest and webview assets.
  for (const required of ['package.json', 'dist/extension.js', 'dist/media/webview.js', 'dist/media/webview.css']) {
    if (!extensionEntries.includes(required)) problems.push(`${required}  (MISSING — the package is not runnable)`);
  }
  const size = statSync(target).size;

  // Scan the extracted payload for secrets. The scanner runs inside the
  // extracted directory, so a token baked into `dist/` or quoted in a shipped
  // doc is caught here even though the file itself is on the allow-list.
  let extracted;
  try {
    extracted = mkdtempSync(join(tmpdir(), 'vsix-verify-'));
    const args = windows ? ['-xf', resolve(target), '-C', extracted] : ['-q', resolve(target), '-d', extracted];
    execFileSync(archiveTool, args, { stdio: 'ignore' });
    const payload = join(extracted, 'extension');
    if (existsSync(payload)) {
      const manifest = JSON.parse(readFileSync(join(payload, 'package.json'), 'utf8'));
      if (!proposed && (manifest.enabledApiProposals?.length || Object.hasOwn(manifest.contributes ?? {}, 'chatSessions'))) {
        problems.push('stable manifest declares proposed APIs or chat sessions');
      }
      const viewIDs = Object.values(manifest.contributes?.views ?? {}).flat().map((view) => view.id);
      if (new Set(viewIDs).size !== viewIDs.length) problems.push('manifest declares duplicate view IDs');
      // The scanner resolves its repository from its own location, so run a
      // copy that lives *inside* the extracted tree: otherwise it scans this
      // checkout instead of the payload.
      const scannerDir = join(payload, 'scripts');
      mkdirSync(scannerDir, { recursive: true });
      const scannerCopy = join(scannerDir, 'check-no-secrets.mjs');
      copyFileSync(join(repoRoot, 'scripts', 'check-no-secrets.mjs'), scannerCopy);
      try {
        execFileSync(process.execPath, [scannerCopy, '--all-dirs'], {
          cwd: payload,
          encoding: 'utf8',
          // No repository here, so the scanner walks the tree.
          env: { ...process.env, GIT_CEILING_DIRECTORIES: extracted, GIT_OPTIONAL_LOCKS: '0' },
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (scanError) {
        if (scanError?.status === 1) {
          const detail = String(scanError.stdout ?? '')
            .split('\n')
            .filter((line) => /^\s+(?:CRITICAL|HIGH|MEDIUM|LOW)\s/.test(line))
            .slice(0, 10)
            .map((line) => line.trim())
            .join(' ; ');
          problems.push(`payload secret scan failed — ${detail || 'findings reported'}`);
        } else {
          problems.push(`payload secret scan could not run (status ${scanError?.status ?? '?'})`);
        }
      }
    }
  } catch (error) {
    problems.push(`could not extract ${target} for scanning — ${error.message}`);
  } finally {
    if (extracted) rmSync(extracted, { recursive: true, force: true });
  }

  console.log(`verify-package: ${target} (${(size / 1024).toFixed(0)} KB, ${extensionEntries.length} packaged file(s))`);
  for (const entry of extensionEntries) console.log(`  ok  extension/${entry}`);
  if (problems.length === 0) {
    console.log('verify-package: OK — payload is exactly the allowed set.');
    process.exit(0);
  }
  console.error(`verify-package: ${problems.length} problem(s):`);
  for (const problem of problems) console.error(`  FAIL ${problem}`);
  process.exit(1);
}

main();
