/**
 * Subscription accounts: Claude Pro/Max and ChatGPT/Codex.
 *
 * Port of `dsh-anthropic-account` 1.2.2, with the one difference the extension
 * needs: DSH provisions a pi-ai *route* and mirrors a token into a credential
 * reference, while OpenCode already owns `anthropic`/`openai` providers — so
 * here the destination is OpenCode's own credential plane (`./opencodeAuth`).
 *
 * Three jobs, exactly as the DSH plugin splits them:
 *
 * 1. **Import** credentials that already exist on this machine
 *    (`mirrorClaudeToken`, `repairCodexGrant`): the Claude Code store
 *    (refreshed at the ten-minute margin and written back), and `~/.codex/auth.json`.
 *    A healthy OpenCode grant is never replaced by an older file, and a rotating
 *    refresh token is never burned by a refresh that will not be persisted.
 * 2. **Sign in** with the vendor's OAuth flow (`./oauth`), then push the grant
 *    to OpenCode.
 * 3. **Keep it fresh**: a 60 s tick re-reads the Claude store (the vendor CLIs
 *    rotate grants too) and pushes anything newer to OpenCode.
 */

import type { FileSystemLike } from '../quota/files';
import {
  claudeExpiryMs,
  codexAccountIdFromTokens,
  codexEmail,
  codexPlan,
  isSubscriptionToken,
  jwtExpiry,
  needsRefresh,
  openCodeAccessToken,
  parseClaudeDocument,
  parseCodexCliDocument,
  type ClaudeDocument,
} from '../quota/credentials';
import { CLAUDE_REFRESH_MARGIN_MS, GrantRevokedError, refreshClaudeToken } from '../quota/tokens';
import {
  FLOW_TIMEOUT_MS,
  startClaudeLogin,
  startCodexLogin,
  loginCodexDevice,
  type CodexOutcome,
  type ClaudeOutcome,
  type FlowEnvironment,
  type StartedFlow,
} from './oauth';
import { startCallbackServer } from './pkce';
import {
  clearGrant,
  fileAuthWriter,
  pushGrant,
  OPENCODE_TARGETS,
  type AuthFileWriter,
  type CredentialWriter,
  type SubscriptionGrant,
} from './opencodeAuth';
import type { AccountItem, AccountKind, AccountStatusMessage } from '../../webview/protocolQuota';

/** How often the Claude store and the Codex file are re-read (§3.3 `TICK_MS`). */
export const TICK_MS = 60_000;

export interface AccountManagerOptions {
  fs: FileSystemLike;
  /** `~/.codex/auth.json`. */
  codexAuthPath: string;
  /** `<configDir>/.credentials.json` candidates, most specific first. */
  claudeCredentialsPaths: string[];
  /** The legacy OpenCode store (`~/.local/share/opencode/auth.json`). */
  opencodeAuthPath: string;
  /**
   * Credential source reported to the `claude-auth-v2` plugin: `file` for
   * `~/.claude/.credentials.json`, `keychain:<service>` when this manager read
   * the macOS Keychain (not implemented here, so `file` by default).
   */
  claudeSource?: string;
  /** The server credential plane, when a server is connected. */
  server?: () => CredentialWriter | undefined;
  /** Sends `accounts` / `account-status` to the webview. */
  post: (message: unknown) => void;
  /** Opens the vendor page in the user's browser. */
  openExternal?: (url: string) => Promise<void>;
  fetchImpl?: typeof fetch;
  now?: () => number;
  /** Device-flow poller (tests skip the waits; `undefined` = browser flow only). */
  sleep?: (ms: number) => Promise<void>;
  /** `FLOW_TIMEOUT_MS` override (tests). */
  flowTimeoutMs?: number;
  /** Called after a successful connect, so the quota panel refreshes immediately. */
  onConnected?: () => void;
}

export class AccountManager {
  private readonly options: AccountManagerOptions;
  private readonly flows = new Map<AccountKind, StartedFlow<ClaudeOutcome | CodexOutcome>>();
  private timer: NodeJS.Timeout | undefined;
  private readonly postedStatus = new Map<AccountKind, AccountStatusMessage>();
  /** The last Claude access token mirrored by the sync loop (`lastMirrored`). */
  private lastMirroredClaude: string | undefined;

  constructor(options: AccountManagerOptions) {
    this.options = options;
  }

  private get now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  /**
   * A Claude grant plus the metadata `claude-auth-v2` needs: the credential
   * source it refreshes from and the account label/tier OpenCode displays.
   */
  private claudeGrant(oauth: ClaudeDocument['oauth']): SubscriptionGrant {
    const path = this.options.claudeCredentialsPaths[0];
    const configDir = path === undefined ? undefined : path.replace(/[\\/]\.credentials\.json$/, '');
    return {
      access: oauth.accessToken,
      expires: claudeExpiryMs(oauth) || this.now + 60_000,
      ...(typeof oauth.refreshToken === 'string' ? { refresh: oauth.refreshToken } : {}),
      source: this.options.claudeSource ?? 'file',
      ...(configDir === undefined ? {} : { configDir }),
      ...(oauth.subscriptionType === undefined ? {} : { subscriptionType: oauth.subscriptionType, label: `Claude ${oauth.subscriptionType}` }),
    };
  }

  private get fileWriter(): AuthFileWriter {
    return fileAuthWriter(this.options.fs, this.options.opencodeAuthPath);
  }

  private flowEnvironment(): FlowEnvironment {
    return {
      fetchImpl: this.fetchImpl,
      startCallback: (options) => startCallbackServer(options).catch(() => undefined),
      now: () => this.now,
      notify: (status) => this.postStatus(status),
      openExternal: (url) => (this.options.openExternal ? this.options.openExternal(url) : Promise.resolve()),
      timeoutMs: this.options.flowTimeoutMs ?? FLOW_TIMEOUT_MS,
    };
  }

  private postStatus(status: Omit<AccountStatusMessage, 'type'>): void {
    const message: AccountStatusMessage = { type: 'account-status', ...status };
    this.postedStatus.set(status.kind, message);
    this.options.post(message);
  }

  // -------------------------------------------------------------------------
  // Accounts list
  // -------------------------------------------------------------------------

  /** Reads every store and reports what OpenCode can use right now. */
  async accounts(): Promise<{ items: AccountItem[]; available: { importClaudeCli: boolean; importCodexCli: boolean }; opencode: { reachable: boolean; anthropic?: boolean; openai?: boolean } }> {
    const [store, claudeText, codexText, server] = await Promise.all([
      this.fileWriter.read(),
      this.firstExisting(this.options.claudeCredentialsPaths),
      this.options.fs.read(this.options.codexAuthPath),
      Promise.resolve(this.options.server?.()),
    ]);
    const claudeCli = parseClaudeDocument(claudeText);
    const codexCli = parseCodexCliDocument(codexText);

    const claudeEntry = store.anthropic;
    const claudeAccess = openCodeAccessToken(claudeEntry);
    const claudeToken = isSubscriptionToken(claudeAccess) ? claudeAccess : undefined;

    const codexEntry = store.openai;
    const codexAccess = openCodeAccessToken(codexEntry);

    const items: AccountItem[] = [
      {
        kind: 'claude',
        connected: claudeToken !== undefined,
        plan: claudeToken === undefined ? claudeCli?.oauth.subscriptionType ?? null : null,
        email: null,
        expiresAt: claudeToken !== undefined ? new Date(Number((claudeEntry as any)?.expires) || jwtExpiry(claudeToken) || 0).toISOString() : claudeCli?.oauth.expiresAt ? new Date(claudeCli.oauth.expiresAt).toISOString() : null,
        source: claudeToken !== undefined ? 'opencode' : claudeCli !== undefined ? 'claude-cli' : null,
        label: claudeToken !== undefined ? 'OpenCode anthropic (claude-code subscription)' : claudeCli ? 'Claude Code CLI' : null,
      },
      {
        kind: 'codex',
        connected: codexAccess !== undefined,
        // The plan is read from whichever token is available: the OpenCode
        // grant carries the same claims as the CLI's id token.
        plan: codexPlan(codexCli?.tokens.id_token) ?? codexPlan(codexAccess),
        email: codexEmail(codexCli?.tokens.id_token) ?? codexEmail(codexAccess ?? ''),
        expiresAt: codexAccess !== undefined ? new Date(Number((codexEntry as any)?.expires) || jwtExpiry(codexAccess) || 0).toISOString() : codexCli ? new Date(jwtExpiry(codexCli.tokens.access_token) || 0).toISOString() : null,
        source: codexAccess !== undefined ? 'opencode' : codexCli !== undefined ? 'codex-cli' : null,
        label: codexAccess !== undefined ? 'OpenCode openai (ChatGPT subscription)' : codexCli ? 'Codex CLI' : null,
      },
    ];

    const connected = { reachable: false as boolean, anthropic: undefined as boolean | undefined, openai: undefined as boolean | undefined };
    if (server) {
      const [anthropic, openai] = await Promise.all([server.connected(OPENCODE_TARGETS.claude), server.connected(OPENCODE_TARGETS.codex)]);
      connected.reachable = anthropic !== undefined || openai !== undefined;
      connected.anthropic = anthropic;
      connected.openai = openai;
    }

    return {
      items,
      available: {
        importClaudeCli: claudeCli !== undefined && isSubscriptionToken(claudeCli.oauth.accessToken),
        importCodexCli: codexCli !== undefined,
      },
      opencode: connected.reachable ? connected : { reachable: false },
    };
  }

  /** Posts the `accounts` message. */
  async refresh(): Promise<void> {
    try {
      const value = await this.accounts();
      this.options.post({ type: 'accounts', ...value });
    } catch (error) {
      this.options.post({ type: 'accounts', items: [], error: messageOf(error) });
    }
  }

  // -------------------------------------------------------------------------
  // Import from the local CLIs
  // -------------------------------------------------------------------------

  /** `mirrorClaudeToken`: refresh the Claude Code store when needed, then push it. */
  async importClaudeCli(): Promise<{ ok: boolean; reason?: string }> {
    const text = await this.firstExisting(this.options.claudeCredentialsPaths);
    const doc = parseClaudeDocument(text);
    if (!doc) return { ok: false, reason: 'No Claude Code credentials on this machine (run `claude auth login` first).' };
    if (!isSubscriptionToken(doc.oauth.accessToken)) {
      return { ok: false, reason: 'The stored Claude credential is not a subscription token (sk-ant-oat).' };
    }
    let oauth = doc.oauth;
    if (needsRefresh(claudeExpiryMs(oauth), this.now, CLAUDE_REFRESH_MARGIN_MS) && typeof oauth.refreshToken === 'string') {
      try {
        const next = await refreshClaudeToken(oauth.refreshToken, { fetchImpl: this.fetchImpl, now: this.now });
        oauth = { ...oauth, ...next };
        await this.writeClaudeStore(doc, next);
      } catch (error) {
        // A refresh failure is not fatal while the access token is still valid.
        if (needsRefresh(claudeExpiryMs(oauth), this.now, 0)) {
          return { ok: false, reason: `Claude token refresh failed: ${messageOf(error)}` };
        }
      }
    }
    const grant = this.claudeGrant(oauth);
    const outcome = await pushGrant(grant, { target: OPENCODE_TARGETS.claude, server: this.options.server?.(), file: this.fileWriter });
    if (outcome.server && !outcome.server.ok && !outcome.file) {
      return { ok: false, reason: outcome.server.reason ?? 'OpenCode refused the credential' };
    }
    return { ok: true };
  }

  /** `repairCodexGrant`: push `~/.codex/auth.json`, unless OpenCode already holds a newer grant. */
  async importCodexCli(options: { force?: boolean } = {}): Promise<{ ok: boolean; imported?: boolean; reason?: string }> {
    const doc = parseCodexCliDocument(await this.options.fs.read(this.options.codexAuthPath));
    if (!doc) return { ok: false, reason: 'No ~/.codex/auth.json (run `codex login` first).' };
    const grant: SubscriptionGrant = {
      access: doc.tokens.access_token,
      expires: jwtExpiry(doc.tokens.access_token) || this.now + 60 * 60 * 1000,
    };
    if (doc.tokens.refresh_token !== undefined) grant.refresh = doc.tokens.refresh_token;
    const accountId = doc.tokens.account_id ?? codexAccountIdFromTokens(doc.tokens);
    if (accountId !== null) grant.accountId = accountId;

    const store = await this.fileWriter.read();
    const current = store.openai;
    const currentAccess = openCodeAccessToken(current);
    if (currentAccess === grant.access) return { ok: true, imported: false };
    if (options.force !== true && currentAccess !== undefined) {
      const currentExpiry = Number((current as any)?.expires) || jwtExpiry(currentAccess);
      if (currentExpiry > this.now + 5 * 60 * 1000) {
        return { ok: true, imported: false, reason: 'OpenCode already holds a newer Codex grant' };
      }
    }
    const outcome = await pushGrant(grant, { target: OPENCODE_TARGETS.codex, server: this.options.server?.(), file: this.fileWriter });
    if (outcome.server && !outcome.server.ok && !outcome.file) {
      return { ok: false, reason: outcome.server.reason ?? 'OpenCode refused the credential' };
    }
    return { ok: true, imported: true };
  }

  // -------------------------------------------------------------------------
  // Sign in
  // -------------------------------------------------------------------------

  /** `account-connect`. One flow per kind; starting again cancels the previous one. */
  async connect(kind: AccountKind, method: 'oauth' | 'import-cli'): Promise<void> {
    this.cancel(kind, false);
    if (method === 'import-cli') {
      const result = kind === 'claude' ? await this.importClaudeCli() : await this.importCodexCli({ force: true });
      if (!result.ok) {
        this.postStatus({ kind, phase: 'error', message: result.reason ?? 'Import failed' });
        return;
      }
      this.postStatus({ kind, phase: 'done', message: 'Imported the local CLI credentials into OpenCode.' });
      await this.afterConnected(kind);
      return;
    }

    const env = this.flowEnvironment();
    let flow: StartedFlow<ClaudeOutcome | CodexOutcome>;
    try {
      if (kind === 'claude') {
        // Browser flow when the paste redirect is not the only option.
        flow = (await startClaudeLogin(env)) as StartedFlow<ClaudeOutcome | CodexOutcome>;
      } else if (this.options.sleep !== undefined) {
        // A poller that can run headless: device code, as the Codex CLI does.
        flow = deviceFlow(this.flowEnvironment(), this.options.sleep);
      } else {
        flow = (await startCodexLogin(env)) as StartedFlow<ClaudeOutcome | CodexOutcome>;
      }
    } catch (error) {
      this.postStatus({ kind, phase: 'error', message: messageOf(error) });
      return;
    }
    this.flows.set(kind, flow);
    void flow.result.then(async (outcome: ClaudeOutcome | CodexOutcome) => {
      this.flows.delete(kind);
      await this.finishFlow(kind, outcome);
    });
  }

  private async finishFlow(kind: AccountKind, outcome: ClaudeOutcome | CodexOutcome): Promise<void> {
    if (!outcome.ok) {
      this.postStatus({ kind, phase: 'error', message: outcome.reason });
      return;
    }
    const target = OPENCODE_TARGETS[kind];
    const grant: SubscriptionGrant =
      'oauth' in outcome
        ? this.claudeGrant(outcome.oauth)
        : {
            access: outcome.grant.access,
            expires: outcome.grant.expires,
            ...(outcome.grant.refresh === undefined ? {} : { refresh: outcome.grant.refresh }),
            ...(outcome.grant.accountId === undefined ? {} : { accountId: outcome.grant.accountId }),
          };
    const pushed = await pushGrant(grant, { target, server: this.options.server?.(), file: this.fileWriter });
    if (pushed.server && !pushed.server.ok) {
      this.postStatus({ kind, phase: 'error', message: `Signed in, but OpenCode refused the credential: ${pushed.server.reason ?? 'unknown error'}` });
      await this.refresh();
      return;
    }
    this.postStatus({ kind, phase: 'done', message: 'Connected. OpenCode now uses this subscription.' });
    await this.afterConnected(kind);
  }

  /** Feed a pasted code/redirect URL to the waiting flow. */
  async submitCode(kind: AccountKind, code: string): Promise<{ ok: boolean; reason?: string }> {
    const flow = this.flows.get(kind);
    if (!flow) return { ok: false, reason: 'No sign-in is waiting for a code.' };
    const outcome = await flow.submit(code);
    if (outcome.ok) return { ok: true };
    return { ok: false, reason: outcome.reason };
  }

  /** Abandon the running flow (`account-cancel`). */
  cancel(kind: AccountKind, notify = true): void {
    const flow = this.flows.get(kind);
    this.flows.delete(kind);
    if (flow) {
      try {
        flow.cancel();
      } catch {
        // already settled
      }
    }
    if (notify) this.postStatus({ kind, phase: 'done', message: 'Sign-in cancelled.' });
  }

  // -------------------------------------------------------------------------
  // Disconnect
  // -------------------------------------------------------------------------

  /** Remove the grant from OpenCode (server plane and store), keeping the CLI's own copy. */
  async disconnect(kind: AccountKind): Promise<void> {
    this.cancel(kind, false);
    const outcome = await clearGrant({ target: OPENCODE_TARGETS[kind], server: this.options.server?.(), file: this.fileWriter });
    const failed = outcome.server && !outcome.server.ok ? outcome.server.reason : undefined;
    this.postStatus({
      kind,
      phase: failed ? 'error' : 'done',
      message: failed ? `Removed from the OpenCode store, but the server refused: ${failed}` : 'Disconnected from OpenCode.',
    });
    await this.refresh();
  }

  // -------------------------------------------------------------------------
  // Keep-alive
  // -------------------------------------------------------------------------

  /**
   * One keep-alive pass (§3.3): re-read the Claude store, refresh it near
   * expiry, and push anything OpenCode does not hold. The Codex file is pushed
   * only when it is newer than what OpenCode has. Mutations are serialised: a
   * refresh token rotates, so two concurrent refreshes would burn it.
   */
  async sync(options: { force?: boolean } = {}): Promise<void> {
    await this.syncClaude(options);
    await this.syncCodex();
  }

  private async syncClaude(options: { force?: boolean }): Promise<void> {
    const paths = this.options.claudeCredentialsPaths;
    const path = paths[0];
    if (path === undefined) return;
    const doc = parseClaudeDocument(await this.options.fs.read(path));
    if (!doc || !isSubscriptionToken(doc.oauth.accessToken)) return;
    let oauth = doc.oauth;
    if (needsRefresh(claudeExpiryMs(oauth), this.now, CLAUDE_REFRESH_MARGIN_MS) || options.force === true) {
      if (typeof oauth.refreshToken !== 'string') return;
      try {
        const next = await refreshClaudeToken(oauth.refreshToken, { fetchImpl: this.fetchImpl, now: this.now });
        oauth = { ...oauth, ...next };
        await this.writeClaudeStore(doc, next);
      } catch (error) {
        if (error instanceof GrantRevokedError || needsRefresh(claudeExpiryMs(oauth), this.now, 0)) {
          this.postStatus({ kind: 'claude', phase: 'error', message: `The Claude subscription must be renewed: ${messageOf(error)}` });
          return;
        }
        // Otherwise keep using the still-valid token.
      }
    }
    if (oauth.accessToken === this.lastMirroredClaude) return;
    const store = await this.fileWriter.read();
    const current = openCodeAccessToken(store.anthropic);
    if (current === oauth.accessToken) {
      this.lastMirroredClaude = oauth.accessToken;
      return;
    }
    await pushGrant(this.claudeGrant(oauth), { target: OPENCODE_TARGETS.claude, server: this.options.server?.(), file: this.fileWriter });
    this.lastMirroredClaude = oauth.accessToken;
  }

  private async syncCodex(): Promise<void> {
    const doc = parseCodexCliDocument(await this.options.fs.read(this.options.codexAuthPath));
    if (!doc) return;
    const store = await this.fileWriter.read();
    const current = store.openai;
    const currentAccess = openCodeAccessToken(current);
    if (currentAccess === doc.tokens.access_token) return;
    const currentExpiry = Number((current as any)?.expires) || (currentAccess === undefined ? 0 : jwtExpiry(currentAccess));
    const fileExpiry = jwtExpiry(doc.tokens.access_token);
    if (currentAccess !== undefined && currentExpiry >= fileExpiry) return;
    await this.importCodexCli();
  }

  /** Write a rotated Claude grant back to the store it came from, preserving siblings. */
  private async writeClaudeStore(doc: ClaudeDocument, oauth: ClaudeDocument['oauth']): Promise<void> {
    const path = this.options.claudeCredentialsPaths[0];
    if (path === undefined) throw new Error('no Claude credential path');
    const next = { ...doc.document, claudeAiOauth: { ...(doc.document.claudeAiOauth as Record<string, unknown> | undefined), ...oauth } };
    await this.options.fs.writeAtomic(path, `${JSON.stringify(next, null, 2)}\n`);
  }

  private async afterConnected(kind: AccountKind): Promise<void> {
    this.postedStatus.delete(kind);
    await this.refresh();
    try {
      this.options.onConnected?.();
    } catch {
      // the quota refresh is best effort
    }
  }

  /** Start the 60 s keep-alive (`start()` of the DSH bootstrap). */
  start(): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => {
      void this.sync().catch(() => undefined);
    }, TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer !== undefined) clearInterval(this.timer);
    this.timer = undefined;
    for (const kind of [...this.flows.keys()]) this.cancel(kind, false);
  }

  private async firstExisting(paths: string[]): Promise<string | undefined> {
    for (const path of paths) {
      const text = await this.options.fs.read(path);
      if (text !== undefined) return text;
    }
    return undefined;
  }

}

/** A device-code flow wrapped as a `StartedFlow` (used when a poller is available). */
function deviceFlow(env: FlowEnvironment, sleep: (ms: number) => Promise<void>): StartedFlow<CodexOutcome> {
  const result = loginCodexDevice(env, { sleep });
  return {
    url: 'https://auth.openai.com/codex/device',
    result,
    submit: async () => ({ ok: false, reason: 'The device flow completes on its own once the code is entered.' }),
    cancel: () => undefined,
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
