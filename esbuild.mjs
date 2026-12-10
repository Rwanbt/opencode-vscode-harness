import * as esbuild from 'esbuild';
import { cp, mkdir, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';

const production = process.argv.includes('--production');
const watch = process.argv.includes('--watch');
const testsOnly = process.argv.includes('--tests');

/**
 * Copies media assets served by the webview through `webview.asWebviewUri`.
 * They must live in `dist/media` because the extension entry point is `dist/extension.js`.
 */
async function copyMedia() {
  await mkdir('dist', { recursive: true });
  if (existsSync('media')) {
    await cp('media', 'dist/media', { recursive: true });
  }
}

/** Entry point of the extension bundle. */
const extensionEntry = 'src/extension.ts';

/** @type {import('esbuild').BuildOptions} */
const extensionConfig = {
  entryPoints: [extensionEntry],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const webviewConfig = {
  entryPoints: ['src/webview/main.ts'],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: 'es2022',
  outfile: 'dist/media/webview.js',
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
};

/** @type {import('esbuild').BuildOptions} */
const testConfig = {
  entryPoints: [
    'src/core/opencodeClient.test.ts',
    'src/core/eventReducer.test.ts',
    'src/core/markdown.test.ts',
    'src/core/redact.test.ts',
    'src/core/desktopDiscovery.test.ts',
    'src/core/serverManager.test.ts',
    'src/core/catalog.test.ts',
    'src/core/mentions.test.ts',
    'src/core/providers.test.ts',
    'src/core/opencodeClient.parity.test.ts',
    // Host parity (§9): model prefs/visibility/variants, custom providers, usage limits, diffs.
    'src/core/modelPrefs.test.ts',
    'src/core/customProviders.test.ts',
    'src/core/parity.test.ts',
    'src/core/prefs.test.ts',
    'src/core/permissions.test.ts',
    // Quota + subscription accounts (docs/spec-quota-accounts.md).
    'src/core/quota/format.test.ts',
    'src/core/quota/credentials.test.ts',
    'src/core/quota/collector.test.ts',
    // Multi-account: one quota card per OpenCode credential (docs/host-protocol.md §10).
    'src/core/quota/accounts.test.ts',
    'src/core/quota/index.test.ts',
    'src/core/accounts/opencodeAuth.test.ts',
    'src/core/accounts/oauth.test.ts',
    'src/core/accounts/manager.test.ts',
    // Connect your phone: OpenTunnel remote access + pairing QR code (docs/tunnel.md).
    'src/core/tunnel.test.ts',
    // Context inspector (`inspect-context`) and the chat code blocks' LSP bridge (docs/host-protocol.md §12, §13).
    'src/core/contextInspector.test.ts',
    'src/webview/contextMeter.test.ts',
    'src/core/lspBridge.test.ts',
  ],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node20',
  outdir: 'dist-test',
  outExtension: { '.js': '.cjs' },
  external: ['vscode'],
  sourcemap: 'inline',
  // The host parity modules pull in the quota collector (`modelCatalog` ←
  // `collector`); node:test owns `describe`/`it` through this alias.
  banner: { js: "(() => { const t = require('node:test'); globalThis.describe ??= t.describe; globalThis.it ??= t.it; })();" },
  logLevel: 'info',
};

async function main() {
  if (testsOnly) {
    await rm('dist-test', { recursive: true, force: true });
    await esbuild.build(testConfig);
    return;
  }

  await rm('dist', { recursive: true, force: true });
  await copyMedia();

  if (watch) {
    const contexts = await Promise.all([esbuild.context(extensionConfig), esbuild.context(webviewConfig)]);
    await Promise.all(contexts.map((ctx) => ctx.watch()));
    console.log('[esbuild] watching…');
    return;
  }

  await Promise.all([esbuild.build(extensionConfig), esbuild.build(webviewConfig)]);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
