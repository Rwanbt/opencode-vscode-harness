/**
 * The single integration hook `chatView` calls.
 *
 * ```ts
 * const quota = registerQuotaFeature(context, (msg) => this.post(msg), () => this.currentModel);
 * // in the webview message handler, before the protocol switch:
 * if (quota.handle(message)) return;
 * // in dispose():
 * quota.dispose();
 * ```
 *
 * The feature owns everything else: the 20 s quota poll, the account flows, and
 * the `quota` / `accounts` / `account-status` messages it posts.
 *
 * Wiring notes for the caller:
 * - `post` must forward the object unchanged to `webview.postMessage`; every
 *   message carries its own `type` (`quota`, `accounts`, `account-status`),
 *   so the webview switch only needs one `default:` branch per family, or
 *   `isQuotaHostMessage` from `protocolQuota.ts`.
 * - `getActiveModel` is called on every poll; returning `undefined` simply
 *   leaves `activeProviderID`/`meterPct` unset.
 * - `handle` returns `true` for the messages this feature consumes
 *   (`account-connect`, `account-disconnect`, `accounts-refresh`,
 *   `account-submit-code`, `account-cancel`) so `chatView` never sees them.
 */

import { homedir } from 'node:os';
import { execFile } from 'node:child_process';
import type * as vscode from 'vscode';

import { POLL_INTERVAL_MS, QuotaCollector, type OpenCodeAccount, type QuotaContext } from './collector';
import { nodeFileSystem, type FileSystemLike } from './files';
import { claudeCredentialsPaths, codexAuthPath, dshCredentialsPath, opencodeAuthPaths } from './credentials';
import { AccountManager, type AccountManagerOptions } from '../accounts/manager';
import { fileAuthWriter, serverCredentialWriter, type CredentialWriter } from '../accounts/opencodeAuth';
import { isQuotaWebviewMessage, quotaKindOfModel, type QuotaKind } from '../../webview/protocolQuota';
import type { UsageLimitsInfo } from '../types';

export interface QuotaFeature {
  /** Handles one webview message; `true` when this feature consumed it. */
  handle(message: unknown): boolean;
  /** Poll now (also called by the timer). */
  refresh(): void;
  /**
   * ADDED (multi-account): force the next poll to re-read the credential store
   * (after `credential-activate`, rename or removal), so the active flags and
   * the per-account cards are current before the snapshot is pushed.
   */
  invalidateAccounts(): void;
  dispose(): void;
}

export interface QuotaFeatureOptions {
  /** Override every filesystem read/write (tests). */
  fs?: FileSystemLike;
  /** Override the clock (tests). */
  now?: () => number;
  /** Override `fetch` (tests). */
  fetchImpl?: typeof fetch;
  /** Skip the 20 s timer (tests). */
  autoPoll?: boolean;
  /** OpenCode credential API, when a server is connected. */
  credentialApi?: () => { request: (...args: any[]) => Promise<any> } | undefined;
  /**
   * ADDED (parity §9.1): `GET /api/experimental/usage/limits` of the location
   * (the OpenCode Go windows, `limited`/`resetsAt`, and the Console budgets).
   * Preferred over the key-based gateway reading whenever it has `go` data.
   */
  usageLimitsApi?: () => Promise<UsageLimitsInfo | null | undefined>;
  /**
   * ADDED (parity §9.2): the OpenCode Go key from the server credential store
   * (`GET /api/credential` → active `opencode` key). Never logged.
   */
  goKeyApi?: () => Promise<string | undefined>;
  /**
   * ADDED (multi-account): every OpenCode account of the server credential
   * store, with its own key, so the `quota` message carries one card per
   * account (`opencode-go:<credentialID>`, §10).
   */
  accountsApi?: () => Promise<OpenCodeAccount[]>;
  /** ADDED (multi-account): integrations read by `accountsApi` (default `opencode`, `opencode-go`). */
  accountIntegrations?: string[];
  /** Environment override (`process.env` by default). */
  environment?: NodeJS.ProcessEnv;
  /** Override where the credential stores live (tests use an in-memory tree). */
  paths?: {
    opencodeAuthPaths?: string[];
    codexAuthPath?: string;
    claudeCredentialsPaths?: string[];
    dshCredentialsPath?: string;
  };
  openExternal?: (url: string) => Promise<void>;
}

/** Open a URL in the user's browser (`explorer.exe`, `open`, `xdg-open`). */
export async function openExternalUrl(url: string): Promise<void> {
  const opener = process.platform === 'win32' ? 'explorer.exe' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  await new Promise<void>((resolve) => {
    execFile(opener, [url], { timeout: 5_000 }, () => resolve());
  });
}

/** A stable OpenCode Go session id (`x-opencode-session`, see docs §4.3). */
function stableSessionId(): string {
  return `vscode-${process.pid}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * Build the feature without starting timers: the seam every test drives.
 */
export function createQuotaFeature(
  context: Pick<vscode.ExtensionContext, 'secrets' | 'globalState'> | undefined,
  post: (message: unknown) => void,
  getActiveModel: () => { providerID: string; modelID: string } | undefined,
  options: QuotaFeatureOptions = {},
): QuotaFeature {
  const env = options.environment ?? process.env;
  const fs = options.fs ?? nodeFileSystem;
  const now = options.now ?? Date.now;

  const credentialWriter = (): CredentialWriter | undefined => {
    const api = options.credentialApi?.();
    return api ? serverCredentialWriter(api as any) : undefined;
  };

  const paths = {
    opencodeAuthPaths: options.paths?.opencodeAuthPaths ?? opencodeAuthPaths(env),
    codexAuthPath: options.paths?.codexAuthPath ?? codexAuthPath(env),
    claudeCredentialsPaths: options.paths?.claudeCredentialsPaths ?? claudeCredentialsPaths(env),
    dshCredentialsPath: options.paths?.dshCredentialsPath ?? dshCredentialsPath(env),
  };

  const quotaContext: QuotaContext = {
    usageLimits: options.usageLimitsApi,
    opencodeGoKey: options.goKeyApi,
    opencodeAccounts: options.accountsApi,
    accountIntegrations: options.accountIntegrations,
    now,
    fs,
    fetchImpl: options.fetchImpl,
    opencodeAuthPaths: paths.opencodeAuthPaths,
    codexAuthPath: paths.codexAuthPath,
    claudeCredentialsPaths: paths.claudeCredentialsPaths,
    dshCredentialsPath: paths.dshCredentialsPath,
    secrets: context?.secrets
      ? { get: async (key: string) => Promise.resolve(context.secrets!.get(key)).then((value) => value ?? undefined) }
      : undefined,
    env,
    sessionId: stableSessionId(),
    onGrantRotated: async (_kind, oauth) => {
      // The collector only refreshes when this hook exists: persist the
      // rotation (Claude Code store + the shared mirror) or burn nothing.
      const path = paths.claudeCredentialsPaths[0];
      if (path === undefined) throw new Error('no Claude credential path');
      const text = await fs.read(path);
      if (text === undefined) throw new Error('the Claude credential file disappeared');
      const document = JSON.parse(text) as Record<string, unknown>;
      const next = { ...document, claudeAiOauth: { ...((document.claudeAiOauth as Record<string, unknown> | undefined) ?? {}), ...oauth } };
      await fs.writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
    },
  };

  const collector = new QuotaCollector(quotaContext);
  const managerOptions: AccountManagerOptions = {
    fs,
    codexAuthPath: paths.codexAuthPath,
    claudeCredentialsPaths: paths.claudeCredentialsPaths,
    opencodeAuthPath: paths.opencodeAuthPaths[0] ?? `${homedir()}/.local/share/opencode/auth.json`,
    server: credentialWriter,
    post,
    openExternal: options.openExternal ?? openExternalUrl,
    fetchImpl: options.fetchImpl,
    now,
    onConnected: () => {
      void refreshNow();
    },
  };
  const manager = new AccountManager(managerOptions);

  let polling = false;
  let disposed = false;

  async function refreshNow(): Promise<void> {
    if (polling) return;
    polling = true;
    try {
      let active: { providerID?: string; modelID?: string } | undefined;
      try {
        active = getActiveModel() ?? undefined;
      } catch {
        active = undefined;
      }
      const message = await collector.collect(active);
      if (!disposed) post(message);
    } catch (error) {
      if (!disposed) {
        post({ type: 'quota', providers: [], error: error instanceof Error ? error.message : String(error) });
      }
    } finally {
      polling = false;
    }
  }

  const timer = options.autoPoll === false ? undefined : setInterval(() => void refreshNow(), POLL_INTERVAL_MS);
  timer?.unref?.();
  manager.start();
  void refreshNow();
  void manager.refresh();

  /** Ask for an early account snapshot (the webview sends `accounts-refresh` on show). */
  const isKnownKind = (value: unknown): value is QuotaKind | 'claude' | 'codex' =>
    value === 'claude' || value === 'codex' || quotaKindOfModel(String(value)) !== undefined;

  return {
    handle(message) {
      if (!isQuotaWebviewMessage(message)) return false;
      switch (message.type) {
        case 'account-connect':
          if (message.kind !== 'claude' && message.kind !== 'codex') return true;
          void manager.connect(message.kind, message.method === 'import-cli' ? 'import-cli' : 'oauth');
          return true;
        case 'account-disconnect':
          if (message.kind !== 'claude' && message.kind !== 'codex') return true;
          void manager.disconnect(message.kind);
          return true;
        case 'accounts-refresh':
          void manager.refresh();
          return true;
        case 'account-submit-code':
          if (message.kind !== 'claude' && message.kind !== 'codex') return true;
          void manager.submitCode(message.kind, String(message.code ?? '')).then((result) => {
            if (!result.ok && result.reason !== undefined) {
              post({ type: 'account-status', kind: message.kind, phase: 'error', message: result.reason });
            }
          });
          return true;
        case 'account-cancel':
          if (message.kind === 'claude' || message.kind === 'codex') manager.cancel(message.kind);
          return true;
        default:
          return isKnownKind((message as { kind?: unknown }).kind) && false;
      }
    },
    refresh() {
      void refreshNow();
    },
    invalidateAccounts() {
      // A new credential list (switch/rename/remove) makes the cached keys and
      // the per-account card cache stale: drop both, then publish a fresh
      // snapshot immediately instead of waiting for the 20 s poll.
      collector.invalidateAccounts();
      void refreshNow();
    },
    dispose() {
      disposed = true;
      if (timer !== undefined) clearInterval(timer);
      manager.dispose();
    },
  };
}

/**
 * The hook `chatView` calls (see the module comment for the wiring).
 */
export function registerQuotaFeature(
  context: Pick<vscode.ExtensionContext, 'secrets' | 'globalState'> | undefined,
  post: (message: unknown) => void,
  getActiveModel: () => { providerID: string; modelID: string } | undefined,
  options: QuotaFeatureOptions = {},
): QuotaFeature {
  return createQuotaFeature(context, post, getActiveModel, options);
}

/** Re-exported so the caller can render from the same helpers (and tests stay honest). */
export { fileAuthWriter };
