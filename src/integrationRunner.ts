import { writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import { EXPECTED_COMMANDS, runSuite, SuiteReport } from './integrationSuite';

export { EXPECTED_COMMANDS };

/**
 * `activate()` when this file is loaded as the extension's entry point instead
 * of `dist/extension.js`.
 *
 * VS Code loads `--extensionTestsPath` *before* any extension activates and
 * waits for the module's `run()`; VS Code then simply exits, so the checks
 * would find an inactive extension. The test-runner therefore builds a copy
 * whose `main` is this bundle (with `extension.ts`'s activation wired to it),
 * which activates everything first.
 */
export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const upstream = (context as unknown as { upstream?: (context: vscode.ExtensionContext) => Promise<void> }).upstream;
  if (upstream) {
    await upstream(context);
  }
}

/**
 * Integration self-test executed inside a running VS Code extension host.
 *
 * `test-runner/runTests.mjs` bundles this file into
 * `lib/integration-runner.<pid>.js` and launches VS Code as an extension
 * development host with `OPENCODE_INTEGRATION_RUNNER` pointing at it and
 * `OPENCODE_INTEGRATION_REPORT` naming the JSON output. `activate()` calls
 * `maybeStartIntegrationRunner()`, the suite (`./integrationSuite`) runs in
 * this host, the report is written and VS Code quits.
 *
 * This path exists because VS Code 1.150 accepts `--extensionTestsPath` but
 * never executes it (the extension test runner was removed from the CLI
 * launcher); the mocha adapter in `test/suite` remains for hosts that do run it.
 */

/**
 * Console lines observed while the suite runs. VS Code renders participant
 * registration on the renderer side and reports failures via `console.error`,
 * which reaches the extension host's console; capturing them lets checks assert
 * on what the host actually did instead of only on what the API returned.
 */
const consoleLines: string[] = [];
let consolePatched = false;

function captureConsole(): void {
  if (consolePatched) {
    return;
  }
  consolePatched = true;
  const original = console.error.bind(console);
  console.error = (...args: unknown[]) => {
    const line = args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' ');
    consoleLines.push(line);
    if (consoleLines.length > 500) {
      consoleLines.shift();
    }
    original(...args);
  };
}

/** Runs the suite once; shared by the env-var runner and the watch-style `run()`. */
export async function executeSuite(extensionId = process.env.OPENCODE_INTEGRATION_EXTENSION_ID ?? 'rwanbt.opencode-harness'): Promise<SuiteReport> {
  captureConsole();
  try {
    return await runSuite(extensionId, { log: (line) => console.log(`[itest] ${line}`), output: () => consoleLines });
  } catch (error) {
    return {
      extension: extensionId,
      startedAt: Date.now(),
      finishedAt: Date.now(),
      passed: 0,
      failed: 1,
      skipped: 0,
      tests: [{ name: 'suite', status: 'failed', message: error instanceof Error ? (error.stack ?? error.message) : String(error) }],
    };
  }
}

/** Writes the report where the runner script reads it. */
export function writeReport(report: SuiteReport): void {
  const reportPath = process.env.OPENCODE_INTEGRATION_REPORT;
  if (!reportPath) {
    return;
  }
  try {
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  } catch (error) {
    console.error(`[itest] could not write the report: ${String(error)}`);
  }
}

let started = false;

/** Called from `activate()` when the runner environment variables are set. */
export function maybeStartIntegrationRunner(): void {
  // The watch-style path sets only the report: --extensionTestsPath is the
  // trigger and the report is what it produces.
  const reportPath = process.env.OPENCODE_INTEGRATION_REPORT;
  const watch = process.env.OPENCODE_INTEGRATION_MODE === 'watch';
  if (!reportPath || started || (!watch && !process.env.OPENCODE_INTEGRATION_RUNNER)) {
    return;
  }
  started = true;
  const extensionId = process.env.OPENCODE_INTEGRATION_EXTENSION_ID ?? 'rwanbt.opencode-harness';
  // Give activation (webview views, commands, server connection) a moment.
  setTimeout(() => {
    void (async () => {
      let report: SuiteReport;
      try {
        report = await runSuite(extensionId, { log: (line) => console.log(`[itest] ${line}`) });
      } catch (error) {
        report = {
          extension: extensionId,
          startedAt: Date.now(),
          finishedAt: Date.now(),
          passed: 0,
          failed: 1,
          skipped: 0,
          tests: [{ name: 'suite', status: 'failed', message: error instanceof Error ? (error.stack ?? error.message) : String(error) }],
        };
      }
      writeReport(report);
      console.error(`[itest] REPORT ${JSON.stringify(report.tests.map((test) => `${test.status} ${test.name}${test.message ? `: ${test.message.split('\n')[0]}` : ''}`))}`);
      setTimeout(() => void vscode.commands.executeCommand('workbench.action.quit'), 250);
    })();
  }, 5000);
}
