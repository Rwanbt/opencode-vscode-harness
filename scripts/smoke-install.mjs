#!/usr/bin/env node
/**
 * Fresh-install smoke test.
 *
 * Installs the packaged VSIX into a throw-away extensions directory and a
 * throw-away user-data directory, launches VS Code with only that extension
 * enabled, and asserts that it activates without reporting an error.
 *
 * This is the check that catches what unit tests cannot: a manifest that VS Code
 * rejects, a missing icon or media file, a bad activation event, or a runtime
 * import that only fails inside the extension host.
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

// This script launches VS Code windows, just like the opt-in integration suite.
if (process.env.OPENCODE_ALLOW_GUI_TESTS !== '1') {
  console.log('smoke-install: skipped; set OPENCODE_ALLOW_GUI_TESTS=1 to run this graphical test.');
  process.exit(0);
}

const repo = resolve(dirname(new URL(import.meta.url).pathname), '..');
// Never pick the experimental build by accident: it declares a proposed API and
// is *supposed* to be refused on a normal install.
const vsix = process.argv[2] ?? readdirSync(repo)
  .filter((f) => f.endsWith('.vsix') && !f.includes('proposed'))
  .map((f) => ({ f, at: statSync(join(repo, f)).mtimeMs }))
  .sort((a, b) => a.at - b.at)
  .pop()?.f;
if (!vsix) {
  console.error('smoke-install: no .vsix found — run `pnpm run package` first');
  process.exit(2);
}

const code = process.env.VSCODE_BIN ?? 'code';
const root = mkdtempSync(join(tmpdir(), 'opencode-smoke-'));
const extensionsDir = join(root, 'extensions');
const userDataDir = join(root, 'userdata');
const reportPath = join(root, 'activation.json');
process.env.OPENCODE_SMOKE_REPORT = reportPath;

/** Every log line of the newest window, concatenated. */
function readWindowLogs(userData) {
  const logDir = join(userData, 'logs');
  if (!existsSync(logDir)) return [];
  const lines = [];
  for (const run of readdirSync(logDir)) {
    const winRoot = join(logDir, run);
    for (const entry of existsSync(winRoot) ? readdirSync(winRoot) : []) {
      if (!entry.startsWith('window')) continue;
      const candidates = [join(winRoot, entry, 'renderer.log'), join(winRoot, entry, 'exthost', 'exthost.log')];
      for (const file of candidates) {
        if (!existsSync(file)) continue;
        const tag = process.env.SMOKE_DEBUG ? `${file}\t` : '';
        lines.push(...readFileSync(file, 'utf8').split('\n').map((l) => tag + l));
      }
    }
  }
  return lines;
}

/**
 * Launches VS Code and waits until `done(lines)` is true.
 * The `code` CLI returns as soon as the window is handed to the app, so the
 * logs are polled instead of read once.
 */
async function launchAndWait(userData, args, done, timeoutMs = 60_000) {
  const child = spawn(code, [...args, `--user-data-dir=${userData}`], { stdio: 'ignore' });
  const deadline = Date.now() + timeoutMs;
  try {
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 500));
      const lines = readWindowLogs(userData);
      if (lines.length && done(lines)) return { ok: true, lines };
    }
    return { ok: false, lines: readWindowLogs(userData) };
  } finally {
    child.kill('SIGTERM');
    spawnSync('pkill', ['-f', `user-data-dir=${userData}`], { stdio: 'ignore' });
  }
}

const run = (args, opts = {}) => spawnSync(code, args, { encoding: 'utf8', timeout: opts.timeout ?? 120_000, ...opts });

try {
  const install = run(['--extensions-dir', extensionsDir, '--user-data-dir', userDataDir, '--install-extension', resolve(repo, vsix), '--force']);
  if (!/successfully installed/i.test(`${install.stdout}${install.stderr}`)) {
    console.error('smoke-install: VSIX install failed\n' + install.stdout + install.stderr);
    process.exit(1);
  }
  const listed = run(['--extensions-dir', extensionsDir, '--user-data-dir', userDataDir, '--list-extensions', '--show-versions']);
  if (!/rwanbt\.opencode-harness@/i.test(listed.stdout)) {
    console.error('smoke-install: extension not listed after install\n' + listed.stdout);
    process.exit(1);
  }
  const version = /rwanbt\.opencode-harness@(\S+)/i.exec(listed.stdout)?.[1] ?? '?';
  console.log(`smoke-install: installed rwanbt.opencode-harness@${version}`);

  // Launch 1: the extension exactly as shipped. It activates lazily (on a view,
  // a command or the chat participant), so nothing must be activated here — but
  // VS Code must accept the manifest and report no error about the extension.
  const workspace = mkdtempSync(join(root, 'ws-'));
  const base = ['--extensions-dir', extensionsDir, '--disable-gpu', '--no-sandbox', '--new-window', '--skip-welcome', '--skip-release-notes', '--disable-workspace-trust', workspace];
  const first = await launchAndWait(userDataDir, base, (lines) => lines.some((l) => /Extension host with pid|_doActivateExtension/i.test(l)));
  const logs = first.lines;
  if (process.env.SMOKE_DEBUG) console.error(`probe: launch1 lines=${logs.length} ok=${first.ok}`);
  const rejected = logs.filter((line) => /\[error\]/i.test(line) && /opencode/i.test(line));
  if (!first.ok || rejected.length) {
    throw new Error(rejected.length
      ? 'smoke-install: VS Code rejected the extension\n' + rejected.slice(0, 10).join('\n')
      : 'smoke-install: timed out waiting for the extension host');
  }
  console.log('smoke-install: manifest accepted, no activation error');

  // Launch 2: same payload, but the installed copy gets `onStartupFinished` so
  // the activation path runs without a UI. This proves the bundle actually
  // loads inside the extension host (imports, top-level code, activation body).
  const installedDir = readdirSync(extensionsDir).find((d) => d.startsWith('rwanbt.opencode-harness'));
  const manifestPath = join(extensionsDir, installedDir, 'package.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, activationEvents: [...(manifest.activationEvents ?? []), 'onStartupFinished'] }, null, 2));
  if (process.env.SMOKE_DEBUG) {
    const after = JSON.parse(readFileSync(manifestPath, 'utf8'));
    console.error(`probe: manifest=${manifestPath} proposals=${JSON.stringify(after.enabledApiProposals)} chatSessions=${'chatSessions' in (after.contributes ?? {})}`);
  }
  const userData2 = join(root, 'userdata-probe');
  const second = await launchAndWait(userData2, base, (lines) => lines.some((l) => /_doActivateExtension rwanbt\.opencode-harness\b/i.test(l)));
  const probe = second.lines;
  if (process.env.SMOKE_DEBUG) console.error(`probe: launch2 lines=${probe.length} ok=${second.ok}`);
  const activated = probe.some((line) => /_doActivateExtension rwanbt\.opencode-harness\b/i.test(line));
  const errors = probe.filter((line) => /\[error\]/i.test(line) && /opencode/i.test(line));
  if (process.env.SMOKE_DEBUG) console.error(`probe: activated=${activated} errors=${errors.length}\n${errors.join('\n')}`);
  if (!activated || errors.length) {
    console.error('smoke-install: activation probe failed\n' + [...errors, ...probe.filter((l) => /opencode|activate|activation/i.test(l))].slice(0, 20).join('\n'));
    process.exit(1);
  }
  console.log('smoke-install: activation probe OK — the bundle loads in the extension host');
} finally {
  rmSync(root, { recursive: true, force: true });
}
