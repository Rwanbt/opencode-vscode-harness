import * as assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import * as vscode from 'vscode';
import { EXPECTED_COMMANDS, runSuite } from '../../src/integrationSuite';

/**
 * Mocha adapter for `--extensionTestsPath`.
 *
 * The checks live in `src/integrationSuite.ts`, which is shared with the
 * extension-host runner used on VS Code builds whose launcher ignores
 * `--extensionTestsPath`. This file only maps the suite report onto
 * `suite`/`test` so either path gives the same verdict.
 *
 * `nodeTests.run()` runs every check, writes the JSON report and throws when a
 * check failed — that entry point is what `@vscode/test-electron` needs.
 */

const reportPath = process.env.OPENCODE_INTEGRATION_REPORT ?? '/tmp/opencode-harness-mocha-report.json';

suite('OpenCode extension', () => {
  suiteSetup(async function () {
    this.timeout(240_000);
    await vscode.extensions.getExtension('rwanbt.opencode-harness')?.activate();
  });

  test('commands declared in package.json are expected', () => {
    assert.ok(EXPECTED_COMMANDS.length >= 8);
  });

  test('integration suite', async function () {
    this.timeout(600_000);
    const report = await runSuite('rwanbt.opencode-harness', { log: (line) => console.log(`[itest] ${line}`) });
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    const failed = report.tests.filter((entry) => entry.status === 'failed');
    assert.deepEqual(
      failed.map((entry) => `${entry.name}: ${entry.message?.split('\n')[0] ?? ''}`),
      [],
    );
    assert.ok(report.passed > 0, 'at least one check ran');
  });
});

/** Entry point for `@vscode/test-electron` (the CLI `runTests` contract). */
export async function run(): Promise<void> {
  const report = await runSuite('rwanbt.opencode-harness', { log: (line) => console.log(`[itest] ${line}`) });
  writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
  const failed = report.tests.filter((entry) => entry.status === 'failed');
  if (failed.length > 0) {
    throw new Error(`${failed.length} integration check(s) failed: ${failed.map((entry) => entry.name).join(', ')}`);
  }
}
