#!/usr/bin/env node
/**
 * Integration test in the **real installed VS Code**.
 *
 * The checks live in `src/integrationSuite.ts`. Two launches, each through
 * `@vscode/test-electron`'s binary resolution (the Electron executable behind
 * the `code` shell script, i.e. `readlink -f $(which code)`) and each bounded by
 * a hard timeout with a process-group kill, so a wedged GUI can never hang:
 *
 *   A. extension host self-test: the extension is activated by the host, the
 *      suite runs inside it (`src/integrationRunner.ts`) and the JSON report is
 *      read back. `--extensionTestsPath` is *not* usable on 1.150 for this: the
 *      module is loaded before the extension's priority chain, and activating
 *      the extension from there cancels the extension host.
 *   B. same, with `--enable-proposed-api rwanbt.opencode-harness` and
 *      `opencode.experimental.agentSessions=true`: exercises the experimental
 *      chat-sessions layer the way `~/.vscode/argv.json` enables it.
 *
 * Headless: an existing `DISPLAY` is reused, otherwise `Xvfb` is started on a
 * free display (or `xvfb-run` wraps each launch).
 *
 * Environment: OPENCODE_VSCODE_PATH, OPENCODE_TEST_TIMEOUT (ms),
 * OPENCODE_SKIP_SECTIONS ("model" skips the live prompt round-trip).
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.OPENCODE_TEST_EXTENSION_PATH ?? resolve(here, '..');
const EXTENSION_ID = 'rwanbt.opencode-harness';
const RUN_TIMEOUT_MS = Number(process.env.OPENCODE_TEST_TIMEOUT ?? 8 * 60 * 1000);

const log = (message) => console.log(`[runTests] ${message}`);

/**
 * Finds an executable on PATH without a shell (`sh -c` does not exist on
 * Windows). On Windows the PATHEXT extensions are tried, so `code` resolves to
 * `code.cmd`, which is what VS Code installs there.
 */
function which(binary) {
  const isWindows = process.platform === 'win32';
  const extensions = isWindows ? (process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean) : [''];
  const directories = (process.env.PATH ?? '').split(isWindows ? ';' : ':').filter(Boolean);
  const hasSeparator = binary.includes('/') || binary.includes('\\');
  for (const directory of hasSeparator ? [''] : directories) {
    for (const extension of extensions) {
      const candidate = hasSeparator ? binary : join(directory, binary + extension);
      try {
        if (statSync(candidate).isFile()) return candidate;
      } catch {
        continue;
      }
    }
  }
  return undefined;
}

function isNativeExecutable(path) {
  try {
    const header = readFileSync(path).subarray(0, 4);
    const isElf = header[0] === 0x7f && header.toString('latin1', 1, 4) === 'ELF';
    const isMachO = header.readUInt32BE(0) === 0xfeedfacf || header.readUInt32BE(0) === 0xfeedface;
    return isElf || isMachO;
  } catch {
    return false;
  }
}

/**
 * Resolves the Electron binary behind `code`. On Linux `code` is a POSIX shell
 * script at `<install>/bin/code`; the Electron executable is `<install>/code`.
 */
export function resolveCodeBinary(override) {
  if (override && override.trim() !== '') {
    return override.trim();
  }
  const script = which('code');
  if (!script) {
    return undefined;
  }
  let target = script;
  if (process.platform !== 'win32') {
    // `readlink -f` is a GNU/BSD utility; it does not exist on Windows.
    try {
      target = execFileSync('readlink', ['-f', script], { encoding: 'utf8' }).trim();
    } catch {
      target = script;
    }
  }
  const candidates = [target, resolve(dirname(target), '..', 'code'), resolve(dirname(target), '..', '..', 'code')];
  return candidates.find((candidate) => existsSync(candidate) && isNativeExecutable(candidate));
}

/** Ensures a display for the GUI launches. */
function prepareDisplay() {
  if (process.env.DISPLAY && process.env.DISPLAY.trim() !== '') {
    return { label: `${process.env.DISPLAY} (existing)`, dispose: () => undefined };
  }
  const xvfb = which('Xvfb');
  if (xvfb) {
    const number = 90 + Math.floor(Math.random() * 9);
    const display = `:${number}`;
    const socket = join('/tmp', '.X11-unix', `X${number}`);
    const child = spawn(xvfb, [display, '-screen', '0', '1600x1200x24', '-nolisten', 'tcp'], { detached: true, stdio: 'ignore' });
    child.unref();
    const deadline = Date.now() + 10_000;
    // Busy-wait in-process: `sleep` is not an executable on Windows.
    while (!existsSync(socket) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 200);
    }
    if (!existsSync(socket)) {
      child.kill('SIGKILL');
      throw new Error(`Xvfb did not create ${socket}`);
    }
    process.env.DISPLAY = display;
    return { label: `${display} (Xvfb)`, dispose: () => child.kill('SIGTERM') };
  }
  if (which('xvfb-run')) {
    return { label: 'xvfb-run', dispose: () => undefined };
  }
  throw new Error('No display: install xvfb (apt install xvfb) or export DISPLAY.');
}

function createWorkspace() {
  const directory = mkdtempSync(join(tmpdir(), 'opencode-harness-ws-'));
  writeFileSync(join(directory, 'README.md'), '# opencode harness integration workspace\n');
  writeFileSync(join(directory, 'sample.ts'), 'export const answer = 42;\n');
  const file = join(directory, 'integration.code-workspace');
  writeFileSync(file, JSON.stringify({ folders: [{ path: '.' }], settings: { 'security.workspace.trust.enabled': false } }, null, 2));
  return file;
}

/**
 * Builds the extension bundle for the test host.
 *
 * `entry` is the module bundled as `dist/extension.js` (`src/extension.ts`).
 * `stripProposals` drops `enabledApiProposals` + the chatSessions
 * contribution: VS Code refuses to activate an extension that requests a
 * proposal it was not granted, which is what a plain launch does; layer C is
 * covered by a separate run with `--enable-proposed-api`.
 */
async function buildExtensionCopy(source, destination, { stripProposals, withProposals, entry }) {
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  if (withProposals) {
    // The published manifest declares neither the proposal nor the chatSessions
    // contribution (VS Code refuses to activate a normal install that declares
    // either); the experimental build adds both, like scripts/package-proposed.mjs.
    const extra = JSON.parse(readFileSync(join(source, 'scripts', 'proposed-chat-sessions.json'), 'utf8'));
    manifest.enabledApiProposals = extra.enabledApiProposals;
    manifest.contributes = { ...manifest.contributes, chatSessions: extra.chatSessions };
  }
  if (stripProposals) {
    delete manifest.enabledApiProposals;
    if (manifest.contributes) {
      delete manifest.contributes.chatSessions;
    }
  }
  // The extension activates lazily in normal use; this harness runs its suite
  // inside `activate()`, so the test copy must activate eagerly, otherwise the
  // launch only works when VS Code happens to restore the chat view.
  manifest.activationEvents = [...new Set([...(manifest.activationEvents ?? []), 'onStartupFinished'])];
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  const outfile = join(destination, 'dist', 'extension.js');
  await esbuild.build({
    entryPoints: [join(source, entry)],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    external: ['vscode'],
    outfile,
    sourcemap: false,
    logLevel: 'warning',
  });
  execFileSync('cp', ['-r', join(source, 'dist', 'media'), join(destination, 'dist', 'media')]);
  // The manifest still points at `media/*` for the view/container icons, so the
  // staged copy needs them too: a missing icon makes VS Code refuse to render
  // the container in some builds.
  if (existsSync(join(source, 'media'))) {
    execFileSync('cp', ['-r', join(source, 'media'), join(destination, 'media')]);
  }
  writeFileSync(join(destination, 'package.json'), JSON.stringify(manifest, null, 2));
  return destination;
}

/** Settings for one launch, written as the workspace's user settings. */
function writeSettings(userDataDir, settings) {
  mkdirSync(join(userDataDir, 'User'), { recursive: true });
  writeFileSync(join(userDataDir, 'User', 'settings.json'), JSON.stringify(settings, null, 2));
}

/**
 * Launches VS Code in extension-development mode and waits for the JSON report.
 *
 * The installed `code` is an Electron binary whose launcher runs
 * `resources/app/out/cli.js` with `ELECTRON_RUN_AS_NODE=1`; flags handed to the
 * binary directly are rejected by Electron, so the same two-step launch is
 * reproduced here. The child runs in its own process group and the whole group
 * is killed at the end.
 */
function launchAndWait({ executable, extensionPath, workspace, userDataDir, extraArgs, env, reportPath }) {
  // `<install>/code` is the Electron binary and `<bin dir>/../resources/app/out/cli.js`
  // is the CLI entry the shell launcher runs with ELECTRON_RUN_AS_NODE=1.
  const installRoot = dirname(executable);
  const cli = join(installRoot, 'resources', 'app', 'out', 'cli.js');
  const baseArgs = [
    `--extensionDevelopmentPath=${extensionPath}`,
    '--disable-extensions',
    '--disable-updates',
    '--skip-welcome',
    '--skip-release-notes',
    '--disable-workspace-trust',
    `--user-data-dir=${userDataDir}`,
    `--extensions-dir=${join(userDataDir, 'extensions')}`,
    '--no-sandbox',
    '--disable-gpu',
    // A window (not a login-shell ping) is required for the extension host.
    '--new-window',
    ...extraArgs,
    workspace,
  ];
  // The launcher shape (`ELECTRON_RUN_AS_NODE=1 <electron> <cli.js>`) is used
  // explicitly and no longer relies on an inherited ELECTRON_RUN_AS_NODE, which
  // would otherwise leak into every child process (including the OpenCode CLI
  // we may spawn). Without the CLI entry, Electron is launched directly.
  const usingCli = existsSync(cli);
  const args = usingCli ? [cli, ...baseArgs] : baseArgs;
  const childEnv = { ...process.env, ...env };
  if (usingCli) {
    childEnv.ELECTRON_RUN_AS_NODE = '1';
  } else {
    delete childEnv.ELECTRON_RUN_AS_NODE;
  }
  log(`launch: ${executable} ${args.join(' ')}`);
  rmSync(reportPath, { force: true });
  // Only a file written *after* this launch counts (the path is unique per run
  // anyway, but a stale file from an interrupted rerun must not be trusted).
  const launchedAt = Date.now() - 2000;
  const child = spawn(executable, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
  let output = '';
  const forward = (stream, pattern) => {
    let buffer = '';
    stream.on('data', (chunk) => {
      buffer += chunk.toString();
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        output += `${line}\n`;
        if (pattern.test(line)) {
          console.log(line);
        }
      }
    });
  };
  forward(child.stdout, /\[itest\]|\[extension\]|\[webview\]|\[server\]/);
  forward(child.stderr, /\[itest\]/);

  const killGroup = () => {
    try {
      process.kill(-child.pid, 'SIGKILL');
    } catch {
      try {
        child.kill('SIGKILL');
      } catch {
        // already gone
      }
    }
  };
  return new Promise((resolvePromise) => {
    // The report file is the only signal: VS Code writes it right before it
    // quits, and the launcher process it started can outlive that by seconds
    // (or be re-used by a running instance), so nothing waits on exit events.
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    let settled = false;
    const finish = (report) => {
      if (settled) {
        return;
      }
      settled = true;
      clearInterval(timer);
      killGroup();
      resolvePromise({ report, output });
    };
    const readReport = () => {
      try {
        if (statSync(reportPath).mtimeMs < launchedAt) {
          return undefined; // written before this launch: stale
        }
        return JSON.parse(readFileSync(reportPath, 'utf8'));
      } catch {
        return undefined;
      }
    };
    const timer = setInterval(() => {
      const report = readReport();
      if (report) {
        finish(report);
        return;
      }
      if (Date.now() > deadline) {
        log(`timed out after ${RUN_TIMEOUT_MS}ms waiting for the report; killing the process group`);
        settled = true;
        clearInterval(timer);
        killGroup();
        resolvePromise({ report: undefined, output });
      }
    }, 400);
  });

}

function renderReport(label, report) {
  if (!report) {
    log(`${label}: no report produced`);
    return { failed: 1, passed: 0, skipped: 0 };
  }
  for (const test of report.tests ?? []) {
    const mark = test.status === 'passed' ? '✔' : test.status === 'skipped' ? '↓' : '✖';
    console.log(`${mark} ${test.name}${test.durationMs !== undefined ? ` (${test.durationMs}ms)` : ''}`);
    if (test.status !== 'passed' && test.message) {
      console.log(`    ${String(test.message).split('\n').join('\n    ')}`);
    }
    for (const line of test.logs ?? []) {
      console.log(`    · ${line}`);
    }
  }
  log(`${label}: ${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped`);
  return { failed: report.failed ?? 1, passed: report.passed ?? 0, skipped: report.skipped ?? 0 };
}

/**
 * CI skip contract.
 *
 * The integration suite launches a real VS Code Electron window, so it needs a
 * display (Xvfb on Linux) and an Electron build. On a machine that cannot
 * possibly satisfy either (a Windows runner, a headless container without
 * Xvfb, a checkout without VS Code), the run is *skipped* with exit code 0 and
 * a GitHub `::notice::` annotation, instead of failing CI on an environment
 * limitation. Set `OPENCODE_REQUIRE_INTEGRATION=1` to turn a skip into a
 * failure (use it on the one job that is supposed to run the suite).
 */
function skip(reason) {
  log(`SKIP: ${reason}`);
  if (process.env.GITHUB_ACTIONS) {
    console.log(`::notice title=Integration tests skipped::${reason}`);
  }
  if (process.env.OPENCODE_REQUIRE_INTEGRATION === '1') {
    console.error(`[runTests] OPENCODE_REQUIRE_INTEGRATION=1 and the environment cannot run the suite: ${reason}`);
    process.exit(1);
  }
  process.exit(0);
}

/** Returns a skip reason when this machine cannot host the GUI, else undefined. */
function cannotRun() {
  if (process.platform === 'win32') {
    return 'Windows: the suite needs an X display and the Electron build layout the runner drives';
  }
  const executable = resolveCodeBinary(process.env.OPENCODE_VSCODE_PATH);
  if (!executable) {
    return 'could not resolve the VS Code Electron binary behind `code` (set OPENCODE_VSCODE_PATH)';
  }
  if (process.platform === 'linux' && (!process.env.DISPLAY || process.env.DISPLAY.trim() === '')) {
    if (!which('Xvfb') && !which('xvfb-run')) {
      return 'no DISPLAY and no xvfb (apt install xvfb) — headless Linux without a virtual display';
    }
  }
  return undefined;
}

async function main() {
  if (process.env.OPENCODE_SKIP_INTEGRATION === '1') {
    skip('OPENCODE_SKIP_INTEGRATION=1');
  }
  const refused = cannotRun();
  if (refused) {
    skip(refused);
  }
  const executable = resolveCodeBinary(process.env.OPENCODE_VSCODE_PATH);
  if (!executable) {
    throw new Error('Could not resolve the VS Code Electron binary behind `code`; set OPENCODE_VSCODE_PATH.');
  }
  log(`VS Code executable: ${executable}`);
  log(`extension under test: ${repoRoot}`);
  let display;
  try {
    display = prepareDisplay();
  } catch (error) {
    skip(`${error instanceof Error ? error.message : String(error)}`);
    return;
  }
  log(`display: ${display.label}`);

  log(`per-launch timeout: ${RUN_TIMEOUT_MS}ms`);
  // Bundles, extension copies and reports live in the repository (gitignored):
  // VS Code must be able to write the report where this process can read it,
  // and a sandboxed TMPDIR can differ between the two.
  const outdir = join(repoRoot, 'test-artifacts', `run-${Date.now()}-${process.pid}`);
  mkdirSync(outdir, { recursive: true });
  log(`artifacts: ${outdir}`);
  const workspace = createWorkspace();
  process.env.OPENCODE_SERVER_CWD = process.env.OPENCODE_SERVER_CWD ?? join(tmpdir(), 'opencode-harness-server-cwd');
  mkdirSync(process.env.OPENCODE_SERVER_CWD, { recursive: true });

  // Extension-host runner, bundled into lib/ where the dev host loads it.
  const libDir = join(repoRoot, 'lib');
  mkdirSync(libDir, { recursive: true });
  const runnerPath = join(libDir, `integration-runner.${process.pid}.js`);
  await esbuild.build({
    entryPoints: [join(repoRoot, 'src', 'integrationRunner.ts')],
    bundle: true,
    format: 'cjs',
    platform: 'node',
    target: 'node20',
    external: ['vscode'],
    outfile: runnerPath,
    logLevel: 'warning',
  });

  const results = [];
  const run = async (label, options) => {
    const { report, output } = await launchAndWait(options);
    if (!report) {
      log(`${label}: no report produced; last output:`);
      for (const line of output.split('\n').slice(-25)) {
        console.log(`    ${line}`);
      }
    }
    results.push(renderReport(label, report));
    return { report, output };
  };

  // Launching VS Code windows is disruptive on a workstation: require an
  // explicit opt-in (CI sets OPENCODE_ALLOW_GUI_TESTS=1 in the workflow).
  if (!process.env.CI && process.env.OPENCODE_ALLOW_GUI_TESTS !== '1') {
    log('skipped: GUI integration tests are opt-in — set OPENCODE_ALLOW_GUI_TESTS=1 to run them');
    return { ok: true };
  }

  try {
    // A. extension host self-test: activation starts the suite (see
    // src/integrationRunner.ts) and VS Code quits when the report is written.
    // The copy strips `enabledApiProposals`: this build does not honour
    // --enable-proposed-api outside argv.json and refuses to activate an
    // extension that declared a proposal it was not granted.
    const extensionPath = await buildExtensionCopy(repoRoot, join(outdir, 'extension-host'), { stripProposals: true, entry: 'src/extension.ts' });
    const hostArgs = { executable, extensionPath, workspace, extraArgs: [] };
    const udA = mkdtempSync(join(outdir, 'userdata-a-'));
    writeSettings(udA, { 'security.workspace.trust.enabled': false });
    await run('A. extension host self-test', {
      ...hostArgs,
      userDataDir: udA,
      env: { OPENCODE_INTEGRATION_RUNNER: runnerPath, OPENCODE_INTEGRATION_REPORT: join(outdir, 'report-a.json') },
      reportPath: join(outdir, 'report-a.json'),
    });
    // B. same, with the proposed API granted and the experimental setting on:
    // the chat-sessions layer (C) registers, exactly as argv.json allows it.
    const extensionPathB = await buildExtensionCopy(repoRoot, join(outdir, 'extension-host-b'), { stripProposals: false, withProposals: true, entry: 'src/extension.ts' });
    await run('B. --enable-proposed-api + agentSessions', {
      ...hostArgs,
      extensionPath: extensionPathB,
      userDataDir: (() => {
        const dir = mkdtempSync(join(outdir, 'userdata-b-'));
        writeSettings(dir, { 'security.workspace.trust.enabled': false, 'opencode.experimental.agentSessions': true });
        return dir;
      })(),
      extraArgs: [`--enable-proposed-api=${EXTENSION_ID}`],
      env: { OPENCODE_INTEGRATION_RUNNER: runnerPath, OPENCODE_INTEGRATION_REPORT: join(outdir, 'report-b.json') },
      reportPath: join(outdir, 'report-b.json'),
    });
  } finally {
    display.dispose();
    rmSync(runnerPath, { force: true });
  }

  const failed = results.reduce((sum, entry) => sum + (entry.failed > 0 ? 1 : 0), 0);
  log(`done: ${results.map((entry) => `${entry.passed}p/${entry.failed}f/${entry.skipped}s`).join(', ')}`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
