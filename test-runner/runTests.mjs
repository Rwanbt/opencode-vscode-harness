#!/usr/bin/env node
/**
 * Integration test in the **real installed VS Code**.
 *
 * The checks live in `src/integrationSuite.ts`. Three launches, each through
 * `@vscode/test-electron`'s binary resolution (the Electron executable behind
 * the `code` shell script, i.e. `readlink -f $(which code)`) and each bounded by
 * a hard timeout with a process-group kill, so a wedged GUI can never hang:
 *
 *   A. extension host self-test (`lib/integration-runner.<pid>.js`) against the
 *      repository itself — VS Code 1.150 accepts `--extensionTestsPath` but
 *      never runs it, so the suite is started by `activate()` instead;
 *   B. same, with `--enable-proposed-api rwanbt.opencode-harness` and
 *      `opencode.experimental.agentSessions=true` — exercises the experimental
 *      chat-sessions layer (C) the way `~/.vscode/argv.json` enables it;
 *   C. `--extensionTestsPath` with the mocha adapter, for builds that honour it
 *      (`OPENCODE_FORCE_MOCHA=1` forces it).
 *
 * Headless: an existing `DISPLAY` is reused, otherwise `Xvfb` is started on a
 * free display (or `xvfb-run` wraps each launch).
 *
 * Environment: OPENCODE_VSCODE_PATH, OPENCODE_TEST_TIMEOUT (ms),
 * OPENCODE_SKIP_SECTIONS ("model" skips the live prompt round-trip),
 * OPENCODE_FORCE_MOCHA=1.
 */
import { execFileSync, spawn } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as esbuild from 'esbuild';

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = process.env.OPENCODE_TEST_EXTENSION_PATH ?? resolve(here, '..');
const EXTENSION_ID = 'rwanbt.opencode-harness';
const RUN_TIMEOUT_MS = Number(process.env.OPENCODE_TEST_TIMEOUT ?? 8 * 60 * 1000);

const log = (message) => console.log(`[runTests] ${message}`);

function which(binary) {
  try {
    return execFileSync('sh', ['-c', `command -v ${binary}`], { encoding: 'utf8' }).trim() || undefined;
  } catch {
    return undefined;
  }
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
  let target;
  try {
    target = execFileSync('readlink', ['-f', script], { encoding: 'utf8' }).trim();
  } catch {
    target = script;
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
    const socket = `/tmp/.X11-unix/X${number}`;
    const child = spawn(xvfb, [display, '-screen', '0', '1600x1200x24', '-nolisten', 'tcp'], { detached: true, stdio: 'ignore' });
    child.unref();
    const deadline = Date.now() + 10_000;
    while (!existsSync(socket) && Date.now() < deadline) {
      execFileSync('sleep', ['0.2']);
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
 * Copies the extension to `destination` as an extension-development folder.
 * `stripProposals` also drops `enabledApiProposals` + the chatSessions
 * contribution: VS Code refuses to activate an extension that requests a
 * proposal it was not granted, which is exactly what a plain (non-argv.json)
 * launch does — that variant is covered separately with --enable-proposed-api.
 */
function buildExtensionCopy(source, destination, { stripProposals }) {
  const manifest = JSON.parse(readFileSync(join(source, 'package.json'), 'utf8'));
  if (stripProposals) {
    delete manifest.enabledApiProposals;
    if (manifest.contributes) {
      delete manifest.contributes.chatSessions;
    }
  }
  rmSync(destination, { recursive: true, force: true });
  mkdirSync(destination, { recursive: true });
  for (const entry of ['dist', 'media', 'lib']) {
    if (existsSync(join(source, entry))) {
      execFileSync('cp', ['-r', join(source, entry), join(destination, entry)]);
    }
  }
  writeFileSync(join(destination, 'package.json'), JSON.stringify(manifest, null, 2));
  return destination;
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
  const appRoot = resolve(dirname(executable), '..', '..');
  const cli = join(appRoot, 'out', 'cli.js');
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
    ...extraArgs,
    workspace,
  ];
  const usingCli = existsSync(cli);
  const command = executable;
  const args = usingCli ? [cli, ...baseArgs] : baseArgs;
  const childEnv = { ...process.env, ...(usingCli ? { ELECTRON_RUN_AS_NODE: '1' } : {}), ...env };
  log(`launch: ${command} ${args.join(' ')}`);
  rmSync(reportPath, { force: true });
  const child = spawn(command, args, { env: childEnv, stdio: ['ignore', 'pipe', 'pipe'], detached: true });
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
    const deadline = Date.now() + RUN_TIMEOUT_MS;
    const timer = setInterval(() => {
      if (existsSync(reportPath)) {
        try {
          const report = JSON.parse(readFileSync(reportPath, 'utf8'));
          clearInterval(timer);
          setTimeout(() => {
            killGroup();
            resolvePromise({ report, output });
          }, 300);
          return;
        } catch {
          // the report is still being written
        }
      }
      if (Date.now() > deadline) {
        clearInterval(timer);
        log('timed out waiting for the report; killing the process group');
        killGroup();
        resolvePromise({ report: undefined, output });
      }
    }, 400);
    child.once('exit', (code, signal) => {
      // The report is written just before the quit command; give it a moment.
      setTimeout(() => {
        clearInterval(timer);
        killGroup();
        let report;
        try {
          report = JSON.parse(readFileSync(reportPath, 'utf8'));
        } catch {
          report = undefined;
        }
        resolvePromise({ report, output: `${output}\n[exit ${code} signal ${signal}]` });
      }, 500);
    });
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

async function main() {
  const executable = resolveCodeBinary(process.env.OPENCODE_VSCODE_PATH);
  if (!executable) {
    throw new Error('Could not resolve the VS Code Electron binary behind `code`; set OPENCODE_VSCODE_PATH.');
  }
  log(`VS Code executable: ${executable}`);
  log(`extension under test: ${repoRoot}`);
  const display = prepareDisplay();
  log(`display: ${display.label}`);

  const outdir = mkdtempSync(join(tmpdir(), 'opencode-harness-test-'));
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
  try {
    // A. default launch, proposals stripped (a plain install without argv.json).
    const stripped = buildExtensionCopy(repoRoot, join(outdir, 'extension-plain'), { stripProposals: true });
    results.push(
      renderReport(
        'A. extension host, plain launch',
        (
          await launchAndWait({
            executable,
            extensionPath: stripped,
            workspace,
            userDataDir: mkdtempSync(join(tmpdir(), 'oc-ud-a-')),
            extraArgs: [],
            env: { OPENCODE_INTEGRATION_RUNNER: runnerPath, OPENCODE_INTEGRATION_REPORT: join(outdir, 'report-a.json') },
            reportPath: join(outdir, 'report-a.json'),
          })
        ).report,
      ),
    );

    // B. proposed API + experimental layer enabled, as argv.json does it.
    results.push(
      renderReport(
        'B. extension host, --enable-proposed-api',
        (
          await launchAndWait({
            executable,
            extensionPath: repoRoot,
            workspace,
            userDataDir: mkdtempSync(join(tmpdir(), 'oc-ud-b-')),
            extraArgs: [`--enable-proposed-api=${EXTENSION_ID}`, '--opencode.experimental.agentSessions=true'],
            env: { OPENCODE_INTEGRATION_RUNNER: runnerPath, OPENCODE_INTEGRATION_REPORT: join(outdir, 'report-b.json') },
            reportPath: join(outdir, 'report-b.json'),
          })
        ).report,
      ),
    );

    // C. mocha adapter through --extensionTestsPath (only where the launcher runs it).
    if (process.env.OPENCODE_FORCE_MOCHA === '1') {
      const mochaFile = join(outdir, 'extension.mocha.js');
      await esbuild.build({
        entryPoints: [join(repoRoot, 'test', 'suite', 'extension.test.ts')],
        bundle: true,
        format: 'cjs',
        platform: 'node',
        target: 'node20',
        external: ['vscode'],
        outfile: mochaFile,
        logLevel: 'warning',
      });
      const { runTests } = await import('@vscode/test-electron');
      const reportPath = join(outdir, 'report-c.json');
      let failed = 1;
      try {
        const exitCode = await runTests({
          vscodeExecutablePath: executable,
          extensionDevelopmentPath: buildExtensionCopy(repoRoot, join(outdir, 'extension-mocha'), { stripProposals: true }),
          extensionTestsPath: mochaFile,
          launchArgs: [`--user-data-dir=${mkdtempSync(join(tmpdir(), 'oc-ud-c-'))}`, '--disable-workspace-trust', '--disable-extensions', '--no-sandbox', '--disable-gpu', workspace],
          extensionTestsEnv: { ...process.env, OPENCODE_INTEGRATION_REPORT: reportPath },
        });
        failed = exitCode;
      } catch (error) {
        log(`C. mocha runner failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      results.push(renderReport('C. --extensionTestsPath (mocha)', existsSync(reportPath) ? JSON.parse(readFileSync(reportPath, 'utf8')) : failed === 0 ? { passed: 1, failed: 0, skipped: 0, tests: [] } : undefined));
    }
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
