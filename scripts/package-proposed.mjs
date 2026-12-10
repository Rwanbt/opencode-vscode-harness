#!/usr/bin/env node
/**
 * Builds the *experimental* VSIX: the same extension plus the
 * `chatSessionsProvider` proposed API, which VS Code only grants when the
 * flag `--enable-proposed-api rwanbt.opencode-harness` is passed.
 *
 * The published package must NOT declare proposals: VS Code then refuses to
 * activate the extension on a normal install ("CANNOT USE these API proposals").
 * So the proposal is injected into a temporary copy only, and the normal VSIX
 * stays installable by everyone.
 */
import { execFileSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';

const repo = resolve(dirname(new URL(import.meta.url).pathname), '..');
const out = join(repo, 'opencode-harness-proposed.vsix');
const stage = mkdtempSync(join(tmpdir(), 'opencode-proposed-'));
try {
  for (const entry of ['dist', 'media', 'package.json', 'README.md', 'LICENSE', '.vscodeignore']) {
    cpSync(join(repo, entry), join(stage, entry), { recursive: true });
  }
  const manifest = JSON.parse(readFileSync(join(stage, 'package.json'), 'utf8'));
  const extra = JSON.parse(readFileSync(join(repo, 'scripts', 'proposed-chat-sessions.json'), 'utf8'));
  manifest.enabledApiProposals = extra.enabledApiProposals;
  manifest.contributes.chatSessions = extra.chatSessions;
  manifest.description = `${manifest.description} (experimental build: requires --enable-proposed-api)`;
  writeFileSync(join(stage, 'package.json'), JSON.stringify(manifest, null, 2));
  execFileSync('pnpm', ['exec', 'vsce', 'package', '--no-dependencies', '--out', out], { cwd: stage, stdio: 'inherit' });
  console.log(`package-proposed: ${out}`);
} finally {
  rmSync(stage, { recursive: true, force: true });
}
