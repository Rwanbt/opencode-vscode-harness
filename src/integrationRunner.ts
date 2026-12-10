import { writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import { EXPECTED_COMMANDS, runSuite, SuiteReport } from './integrationSuite';

export { EXPECTED_COMMANDS };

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

let started = false;

/** Called from `activate()` when the runner environment variables are set. */
export function maybeStartIntegrationRunner(): void {
  const runnerPath = process.env.OPENCODE_INTEGRATION_RUNNER;
  const reportPath = process.env.OPENCODE_INTEGRATION_REPORT;
  if (!runnerPath || !reportPath || started) {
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
      try {
        writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
      } catch (error) {
        console.error(`[itest] could not write the report: ${String(error)}`);
      }
      setTimeout(() => void vscode.commands.executeCommand('workbench.action.quit'), 250);
    })();
  }, 5000);
}
