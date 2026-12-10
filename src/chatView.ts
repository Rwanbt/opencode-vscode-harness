import { randomBytes } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import * as vscode from 'vscode';
import { dedupeModels, providerLabel, providerRowsOf, selectableModels, subscriptionOf } from './core/catalog';
import { applyEvent, appendUserMessage, emptyState, historyToState, SessionState, UsageView } from './core/eventReducer';
import { buildAttachments, composeMentionResults, fileItems, matchAgents, mergeAttachments, parseSlashCommand, symbolItems } from './core/mentions';
import { OpenCodeClient } from './core/opencodeClient';
import { attachmentsFromText, describe, parsePermissionEvent, permissionToDTO, parentOf, readCatalog } from './core/viewHost';
import type { PickedPart } from './core/mentions';
import { ProviderEntry, ProvidersService } from './core/providers';
import { ModelOptionInput, buildModelOptions, beforeContentOf, afterContentOf, diffFilesOf, modelPrefsMessage, contextUsageOf, todosOf, usageLimitsDTO, visibleMessages } from './core/modelCatalog';
import type { TodoItem } from './core/modelCatalog';
import {
  emptyModelState,
  isFavorite,
  modelKey,
  pushRecent,
  setVariant as setStateVariant,
  setVisibility,
  toggleFavorite,
  variantOf,
  visibleModelKeys,
  type ModelState,
} from './core/modelPrefs';
import { commandRows, routeSlashCommand, shellCommandOf, type HostAction } from './core/commands';
import { attachmentOf, planAttachment, uploadPathOf, type IncomingAttachment } from './core/attachments';
import { UsageLimitsStore, type UsageLimitsSnapshot } from './core/usageLimits';
import type { ConfigEntry, FileDiffInfo, McpServerInfo, SessionMessage as AnySessionMessage, UsageLimitsInfo } from './core/types';
import { customProvidersOf, saveCustomProvider as saveCustomProviderConfig } from './core/customProviders';
// ADDED (multi-account): the per-integration account rows of `credentials`.
import { accountsByIntegration } from './webview/protocolQuota';
// ADDED (tunnel): "Connect your phone" — OpenTunnel remote access + pairing QR code (`docs/tunnel.md`).
import { readServiceConfigFile, TunnelService } from './core/tunnel';
import { openDiff, type DiffDocumentProvider } from './core/diffHost';
// ADDED (context inspector §12 + code blocks §13): the context panel's data and the chat's LSP bridge.
import { inspectContext as buildContextInspect } from './core/contextInspector';
import { createLspService, type LspService } from './core/lspBridge';

import { ProviderAuthEvent, providerAuthMessage } from './core/providers';
import {
  AgentInfo,
  CommandInfo,
  PermissionDecision,
  PermissionRequest,
  PromptFileAttachment,
  ServerEvent,
  SessionInfo,
  SessionMessage,
} from './core/types';
import type {
  ContextInspectDTO,
  CredentialDTO,
  FileDiffDTO,
  HostToWebview,
  ModelOption,
  ModelOptionDTO,
  SessionSummary,
  StateDTO,
  WebviewToHost,
  WebviewToHostParity,
} from './webview/protocol';

export interface SharedState {
  client(): Promise<OpenCodeClient>;
  directory(): string;
  serverSummary(): { origin?: string; baseUrl?: string; version?: string; password?: string };
  /**
   * Provider connections (connect/disconnect + the rows the UI lists). Created
   * by the extension so the connect commands and every surface share it.
   */
  providers: ProvidersService;
  sessionID(): string | undefined;
  setSessionID(id: string | undefined): void;
  onDidChangeSession: vscode.Event<string | undefined>;
  /** Called whenever a new session is created from this view. */
  onSessionCreated(id: string): void;
  /** ADDED (parity §9.6): persisted `ModelState` (favorites/recent/visibility/variants). */
  modelState: ModelState;
  saveModelState(state: ModelState): Promise<void>;
  /** ADDED (parity §9.16): the virtual-document provider behind `open-diff`. */
  diffs: Pick<DiffDocumentProvider, 'set'>;
  /** ADDED (parity §9.21): the flattened transcript of every session (chat participant + export). */
  transcripts: Map<string, SessionMessage[]>;
  /** ADDED (tunnel): the `opencode`/`opencode-cli` binary the extension may run (service commands), if any. */
  cliPath(): string | undefined;
  /** ADDED (tunnel): runs a CLI command to completion (nothing it prints is logged). */
  runCli(cli: string, args: string[], timeoutMs?: number): Promise<{ code: number | null; stdout: string; stderr: string }>;
  /**
   * ADDED (tunnel): makes the extension re-open its server, so a `remote` setting the CLI just wrote is
   * read by a freshly started `serve` (the desktop's own service restarts itself).
   */
  restartServer?(): Promise<void>;
}

/**
 * Layer A — the sidebar chat webview.
 *
 * The extension host owns the session state; the webview is a thin renderer
 * that receives snapshots plus incremental events. `retainContextWhenHidden`
 * keeps the DOM alive across tab switches, and the host always knows the
 * authoritative state so a reload is non-destructive.
 */
export class ChatViewProvider implements vscode.WebviewViewProvider {
  public static readonly viewType = 'opencode.chatView';
  /**
   * The activity-bar container is a fallback for VS Code builds without a
   * secondary sidebar. It needs its OWN view id: VS Code refuses two views
   * with the same id ("Cannot register multiple views with same id
   * opencode.chatView"), so the fallback is a separate provider instance.
   */
  public static readonly fallbackViewType = 'opencode.chatViewFallback';

  private view: vscode.WebviewView | undefined;
  private queue: HostToWebview[] = [];
  private sessionID: string | undefined;
  private state: SessionState = emptyState();
  private readonly history = new Map<string, SessionState>();
  private eventAbort: AbortController | undefined;
  private readonly pendingContext: PromptFileAttachment[] = [];
  private readonly subscriptions: vscode.Disposable[] = [];
  private serverEpoch = 0;
  /** Context limit of the model the session runs on, from the catalog. */
  private contextLimit: number | undefined;
  /** Session title shown in the header (from the server's session record). */
  private title: string | undefined;
  /** Session records seen so far (model, parent); refreshed on switch and new sessions. */
  private readonly sessionInfo = new Map<string, SessionInfo>();
  /** Slash commands of the location (last `GET /api/command`). */
  private commands: CommandInfo[] = [];
  /** Agent list including subagents, for `@` mentions. */
  private agents: AgentInfo[] = [];
  /** Provider rows, as last sent with the `providers` message. */
  public providerEntries: ProviderEntry[] = [];
  /** OAuth attempt being completed, per integration (for `provider-oauth-code`). */
  private readonly oauthAttempts = new Map<string, string>();
  /** In-flight catalog load, so a burst of events triggers a single fetch. */
  private catalogRefresh: Promise<void> | undefined;
  private catalogRetry: NodeJS.Timeout | undefined;
  /** Permission requests waiting for an answer, by id. */
  private readonly pendingPermissions = new Map<string, PermissionRequest>();
  /** ADDED (parity): per-model catalog data (variants, cost, modalities) from the last refresh. */
  private readonly modelCatalog = new Map<string, { variants: string[]; inputModalities: string[]; cost?: ModelOptionInput['cost'] }>();
  /** ADDED (parity §9.1): the last `usage-limits` payload. */
  private usageLimitsInfo: UsageLimitsSnapshot | undefined;
  /** ADDED (parity §9.1): refreshes `usage-limits` with the documented rules. */
  private readonly usageLimits: UsageLimitsStore;
  /** ADDED (parity §9.17): the last `GET /api/mcp` answer (MCP sign-in). */
  private mcpServers: McpServerInfo[] = [];
  /** ADDED (parity §9.17): servers whose OAuth sign-in is running. */
  private readonly mcpSignIns = new Set<string>();
  /** ADDED (parity §9.19): the last credential summaries (values never kept). */
  public credentials: CredentialDTO[] = [];
  /** ADDED (parity §9.25): the last `GET /api/config` answer. */
  private configEntries: ConfigEntry[] = [];
  /**
   * ADDED (parity §9.1): called after a new `usage-limits` reading so the
   * quota collector can rebuild the OpenCode Go card from it.
   */
  public onUsageLimitsChanged: (() => void) | undefined;
  /**
   * ADDED (multi-account): called after the credential list changed in a way
   * that moves accounts (activate / rename / remove, or a server event), so the
   * quota collector drops its cached keys and pushes a snapshot whose
   * `account.active` flags and per-account cards are current.
   */
  public onAccountsChanged: (() => void) | undefined;
  /** ADDED (parity §9.16): the changed files of the current session, by mode. */
  private readonly diffCache = new Map<string, FileDiffDTO[]>();
  private diffMode: 'turn' | 'working' = 'working';
  /** ADDED (parity): the last transcript read, for todos/revert/undo. */
  private readonly lastMessages = new Map<string, SessionMessage[]>();
  /** ADDED (tunnel): "Connect your phone" state (OpenTunnel remote access + pairing code). */
  private readonly tunnel: TunnelService;
  /** ADDED (code blocks §13): the language features behind `code-hover`/`code-diagnostics`/`open-location`. */
  public readonly lsp: LspService;
  /** ADDED (context inspector §12): the last `context-inspect` per session (for `opencode._test.context`). */
  private readonly lastContextInspect = new Map<string, ContextInspectDTO>();

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly shared: SharedState,
    private readonly log: vscode.OutputChannel,
    public readonly viewId: string = ChatViewProvider.viewType,
  ) {
    this.subscriptions.push(shared.onDidChangeSession((id) => void this.switchSession(id)));
    // ADDED (code blocks §13): every VS Code call the bridge makes lives here, so the module itself stays
    // testable without an extension host. Paths are resolved against the workspace root (the same directory
    // the server works in) and anything outside it is refused before a document is ever touched.
    this.lsp = createLspService(
      {
        root: () => this.shared.directory(),
        fileUri: (path) => vscode.Uri.file(path),
        executeHover: (uri, position) =>
          Promise.resolve(vscode.commands.executeCommand('vscode.executeHoverProvider', uri, new vscode.Position(position.line, position.character))),
        // `getDiagnostics(resource)` is synchronous and reads the host's cache: no polling, no server start.
        getDiagnostics: (uri) => [[uri, vscode.languages.getDiagnostics(uri as vscode.Uri)]],
        languageIdOf: (uri) => {
          const target = uri as vscode.Uri;
          try {
            return vscode.workspace.textDocuments.find((document) => document.uri.fsPath === target.fsPath)?.languageId ?? undefined;
          } catch {
            return undefined;
          }
        },
        exists: (path) => {
          try {
            return existsSync(path) && statSync(path).isFile();
          } catch {
            return false;
          }
        },
        diagnosticsEnabled: () => vscode.workspace.getConfiguration('opencode').get<boolean>('showDiagnostics', true),
      },
      {
        log: (line) => this.log.appendLine(line),
        open: (path, line, character) => this.showLocation(path, line, character),
      },
    );
    this.usageLimits = new UsageLimitsStore({
      load: async () => (await this.client()).usageLimits(),
      onSnapshot: (snapshot) => this.onUsageLimits(snapshot),
    });
    // ADDED (tunnel): remote access is a property of the *server*, which may be the desktop's background
    // service or one this extension spawned, so the view asks it (never the desktop's own state) and uses
    // the configured OpenCode CLI to flip the service setting, exactly like the desktop's switch does.
    this.tunnel = new TunnelService({
      request: async <T>(method: 'GET' | 'POST', path: string) => (await this.client()).request<T>(method, path, { directory: null }),
      serverOrigin: async () => (await this.client()).baseUrl,
      serverPassword: () => this.shared.serverSummary().password,
      cli: () => shared.cliPath(),
      restartServer: () => (shared.restartServer ? shared.restartServer() : Promise.resolve()),
      readServiceConfig: (file) => readServiceConfigFile(file),
      runCli: (cli, args, timeoutMs) => shared.runCli(cli, args, timeoutMs),
      log: (message) => this.log.appendLine(message),
      onState: (state) => this.post({ type: 'tunnel', ...state }),
      now: () => Date.now(),
      sleep: (ms, signal) => new Promise((resolve) => {
        const timer = setTimeout(resolve, ms);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve();
        }, { once: true });
      }),
      loadPairing: () => this.tunnelPairing,
      savePairing: (value) => {
        this.tunnelPairing = value;
      },
      clearPairing: () => {
        this.tunnelPairing = undefined;
      },
    });
  }

  /** ADDED (tunnel): `{ hadRemote }` of the remote-access change this view made, while it is on. */
  private tunnelPairing: string | undefined;

  /** ADDED (tunnel): the last `tunnel` state — what `opencode._test.tunnel` reports (no secret in it). */
  get lastTunnel(): { status: string; url?: string; qrPayload?: string; qrSvgLength?: number; expiresAt?: number; message?: string } {
    const state = this.tunnel.current;
    return {
      status: state.status,
      url: state.url,
      qrPayload: state.qrPayload,
      qrSvgLength: state.qrSvg?.length,
      expiresAt: state.expiresAt,
      message: state.message,
    };
  }

  /** Posts a screenshot-able context chip from the editor. */
  addContext(files: PromptFileAttachment[]): void {
    this.pendingContext.push(...files);
    this.post({ type: 'context-pending', files: [...this.pendingContext] });
    this.reveal();
  }

  /** Forwards a provider-auth step to the UI (see `HostToWebview: 'provider-auth'`). */
  showAuthEvent(event: ProviderAuthEvent): void {
    this.post(providerAuthMessage(event));
    if (event.phase === 'error' && event.message) {
      this.post({ type: 'error', message: event.message });
    }
    if (event.phase === 'done') {
      void this.refreshCatalog();
    }
  }

  reveal(): void {
    void vscode.commands.executeCommand(`${this.viewId}.focus`);
  }

  /** Server connection changed: drop the event stream so it reconnects. */
  notifyServerReplaced(): void {
    this.serverEpoch += 1;
    this.eventAbort?.abort();
    this.eventAbort = undefined;
    this.post({ type: 'connection', status: 'connecting', detail: 'Reconnecting to the OpenCode server…' });
    void this.refreshCatalog();
  }

  resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.view = webviewView;
    const mediaRoot = vscode.Uri.joinPath(this.extensionUri, 'dist', 'media');
    webviewView.webview.options = {
      enableScripts: true,
      localResourceRoots: [mediaRoot],
    };
    webviewView.webview.html = this.renderHtml(webviewView.webview, mediaRoot);
    webviewView.webview.onDidReceiveMessage((message: WebviewToHost) => void this.handleMessage(message), undefined, this.subscriptions);
    webviewView.onDidDispose(() => {
      this.view = undefined;
    });
  }

  private renderHtml(webview: vscode.Webview, mediaRoot: vscode.Uri): string {
    const nonce = randomBytes(16).toString('base64');
    const scriptUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.js'));
    const styleUri = webview.asWebviewUri(vscode.Uri.joinPath(mediaRoot, 'webview.css'));
    const csp = [
      "default-src 'none'",
      `style-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data: https:`,
      `font-src ${webview.cspSource}`,
      `script-src 'nonce-${nonce}'`,
    ].join('; ');
    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${csp}" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <link rel="stylesheet" href="${styleUri}" />
  <title>OpenCode</title>
</head>
<body>
  <div id="app">
    <header class="session-header">
      <button id="back-parent" class="icon-btn" title="Back to parent session" data-icon="back" hidden></button>
      <button id="session-trigger" class="title-button" title="Sessions">
        <span id="session-title" class="title-text">New session</span>
        <span class="chevron" data-icon="chevron"></span>
      </button>
      <div class="header-actions">
        <button id="phone-button" class="icon-btn phone-btn" title="Connect your phone" aria-haspopup="dialog" data-icon="phone"></button>
        <button id="context-ring" class="icon-btn context-ring" type="button" aria-label="Context usage" aria-haspopup="dialog" aria-controls="popover" aria-expanded="false"></button>
        <button id="quota-ring" class="quota-ring" aria-haspopup="dialog"></button>
        <button id="session-menu" class="icon-btn" title="Session actions" data-icon="more"></button>
        <button id="new-session" class="icon-btn" title="New session" data-icon="plus"></button>
      </div>
    </header>
    <main id="messages" class="messages"></main>
    <footer class="dock">
      <div id="banners" class="banners"></div>
      <div id="todos" class="todos"></div>
      <div class="composer" id="composer">
        <div id="context-chips" class="chips"></div>
        <div id="shell-tag" class="shell-tag" hidden><span data-icon="terminal"></span><span>Shell</span><span class="hint">Esc to exit</span></div>
        <textarea id="input" rows="1" placeholder="Ask anything…  / commands · @ files &amp; agents · ! shell"></textarea>
        <div class="composer-footer">
          <div class="composer-left">
            <button id="agent-trigger" class="pill" title="Agent"><span id="agent-label">Build</span><span class="chevron" data-icon="chevron"></span></button>
            <button id="model-trigger" class="pill ghost" title="Model"><span id="model-label">Default model</span><span class="chevron" data-icon="chevron"></span></button>
            <button id="effort-trigger" class="pill ghost" title="Reasoning effort" hidden><span data-icon="brain"></span><span id="effort-label">default</span></button>
          </div>
          <div class="composer-right">
            <button id="add-context" class="icon-btn" title="Add file or context" data-icon="plus"></button>
            <button id="send" class="submit" title="Send (Enter)" data-icon="arrow-up"></button>
          </div>
        </div>
      </div>
      <div id="status" class="status"></div>
    </footer>
    <div id="sheet" class="sheet" hidden></div>
    <div id="popover" class="popover" hidden></div>
  </div>
  <script nonce="${nonce}" src="${scriptUri}"></script>
</body>
</html>`;
  }

  /**
   * Adds the fields the webview needs but the reducer cannot know: the session
   * title and the context limit of the current model (so `usage.tokens` can be
   * rendered against it).
   */
  private decorate(state: SessionState, title?: string): StateDTO {
    const dto: StateDTO = { ...state, messages: state.messages };
    // A subagent transcript (opened through `select-session`) says who spawned it.
    const parent = this.sessionID ? this.sessionInfo.get(this.sessionID)?.parentID : undefined;
    if (parent) {
      dto.parentSessionID = parent;
    }
    const resolvedTitle = title ?? this.title;
    if (resolvedTitle) {
      dto.title = resolvedTitle;
    }
    const usage: UsageView | undefined = state.usage;
    if (usage && this.contextLimit !== undefined) {
      dto.usage = { ...usage, limit: this.contextLimit };
    } else if (usage) {
      dto.usage = { ...usage };
    }
    return dto;
  }

  /** Fetches the session record (title, model) after a switch or a rename. */
  private async refreshSessionInfo(sessionID: string | undefined): Promise<void> {
    if (!sessionID) {
      this.title = undefined;
      return;
    }
    try {
      const client = await this.client();
      const session = await client.getSession(sessionID);
      this.sessionInfo.set(sessionID, session);
      this.title = session.title ?? session.id;
      const model = session.model;
      if (model) {
        this.applyContextLimit(model.providerID, model.id);
      }
    } catch (error) {
      this.log.appendLine(`[view] could not read session ${sessionID}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Records the context limit of a model from the last catalog fetch. */
  private applyContextLimit(providerID: string, modelID: string): void {
    const known = this.modelLimits.get(`${providerID}/${modelID}`);
    if (known !== undefined) {
      this.contextLimit = known;
    }
  }

  private readonly modelLimits = new Map<string, number>();

  /** Model of the active conversation (for the quota ring). */
  public activeModel: { providerID: string; modelID: string } | undefined;
  /** Optional extra webview message handler (quota/accounts feature). */
  public extraHandler: ((message: unknown) => boolean) | undefined;

  /** The last `quota` snapshot the quota feature posted (for `_test.quota`). */
  public lastQuota: unknown;

  /** Posts a message defined outside protocol.ts (quota/accounts). */
  postRaw(message: unknown): void {
    if (message && typeof message === 'object' && (message as { type?: unknown }).type === 'quota') {
      this.lastQuota = message;
    }
    this.post(message as HostToWebview);
  }

  private post(message: HostToWebview): void {
    if (!this.view) {
      this.queue.push(message);
      return;
    }
    void this.view.webview.postMessage(message);
  }

  private async handleMessage(message: WebviewToHost): Promise<void> {
    try {
      if (this.extraHandler?.(message)) {
        return;
      }
      if (await this.handleParityMessage(message as unknown as WebviewToHostParity)) {
        return;
      }
      switch (message.type) {
        case 'ready': {
          for (const queued of this.queue.splice(0, this.queue.length)) {
            this.post(queued);
          }
          await this.refreshCatalog();
          await Promise.all([this.refreshCommands().catch(() => undefined), this.refreshProviders().catch(() => undefined)]);
          // ADDED (parity): every initial-state message goes out after `ready`.
          this.postModelPrefs();
          // ADDED (tunnel): the phone popover needs the state as soon as the view is ready.
          void this.tunnel.status().catch(() => undefined);
          await this.refreshMcp();
          await this.refreshUsageLimits();
          await this.refreshCredentials();
          await this.refreshCustomProviders();
          await this.ensureSession();
          await this.refreshSessions();
          await this.refreshTodos().catch(() => undefined);
          void this.openEventStream();
          void this.syncPermissions().then(() => undefined).catch(() => undefined);
          return;
        }
        case 'send':
          await this.send(message.text, message.parts, message.command, { mode: message.mode, attachments: message.attachments });
          return;
        case 'abort':
          await this.abort();
          return;
        case 'new-session':
          await this.newSession();
          return;
        case 'select-session':
          this.shared.setSessionID(message.sessionID);
          return;
        case 'select-model':
          this.activeModel = { providerID: message.providerID, modelID: message.modelID };
          await this.selectModel(message.providerID, message.modelID, message.variant);
          return;
        case 'select-agent':
          await this.selectAgent(message.agent);
          return;
        case 'add-context':
          await vscode.commands.executeCommand('opencode.addSelection');
          return;
        case 'clear-context':
          this.pendingContext.splice(0, this.pendingContext.length);
          this.post({ type: 'context-pending', files: [] });
          return;
        case 'list-commands':
          await this.refreshCommands();
          return;
        case 'list-providers':
          await this.refreshProviders();
          return;
        case 'search-mentions':
          await this.searchMentions(message.query, message.limit);
          return;
        case 'connect-provider': {
          const result = await this.shared.providers.connect(await this.client(), message);
          if (result.attemptID) {
            // Remember the attempt both under the provider id (what the UI
            // sends back) and the integration id (what the poller reports).
            this.oauthAttempts.set(message.providerID, result.attemptID);
            const resolved = await this.shared.providers.resolve(await this.client(), message.providerID).catch(() => undefined);
            if (resolved) {
              this.oauthAttempts.set(resolved.integration.id, result.attemptID);
            }
            this.post(providerAuthMessage({ phase: 'waiting', integrationID: message.providerID, methodID: message.method, url: result.url, attemptID: result.attemptID }));
          }
          await this.refreshProviders().catch(() => undefined);
          await this.refreshCatalog();
          return;
        }
        case 'set-api-key': {
          const client = await this.client();
          const { integration } = await this.shared.providers.resolve(client, message.providerID);
          await this.shared.providers.connectWithKey(client, integration, { apiKey: message.apiKey, answer: message.answer, label: message.label });
          await this.refreshProviders().catch(() => undefined);
          await this.refreshCatalog();
          return;
        }
        case 'provider-oauth-code':
          await this.submitOauthCode(message.providerID, message.code);
          return;
        case 'disconnect-provider': {
          const removed = await this.shared.providers.disconnect(await this.client(), message.providerID);
          await this.refreshProviders().catch(() => undefined);
          await this.refreshCatalog();
          this.post({ type: 'connection', status: 'ready', detail: removed > 0 ? `Disconnected (${removed} credential(s) removed)` : 'Disconnected' });
          return;
        }
        case 'permission-reply':
          await this.replyPermission(message);
          return;
        case 'open-external':
          if (/^https?:\/\//i.test(message.url)) {
            void vscode.env.openExternal(vscode.Uri.parse(message.url));
          }
          return;
        default:
          this.log.appendLine(`[webview] unknown message ${JSON.stringify(message)}`);
      }
    } catch (error) {
      const request = message as unknown as WebviewToHostParity;
      if (request?.type === 'inspect-context') {
        this.log.appendLine('[context] Could not read context details.');
        this.post({ type: 'context-inspect-error', sessionID: request.sessionID ?? this.sessionID });
        return;
      }
      const detail = error instanceof Error ? error.message : String(error);
      this.log.appendLine(`[webview] error: ${detail}`);
      this.post({ type: 'error', message: detail });
    }
  }


  // =========================================================================
  // ADDED (parity §9) — helpers shared by every new message handler.
  // =========================================================================

  /** Keeps the transcript of a session for todos / undo / export. */
  private rememberMessages(sessionID: string, messages: SessionMessage[]): void {
    this.lastMessages.set(sessionID, messages);
    this.shared.transcripts.set(sessionID, messages);
  }

  /** Re-reads a session's transcript (todos, undo target, revert boundary). */
  private async readMessages(sessionID: string): Promise<SessionMessage[]> {
    const client = await this.client();
    const messages = (await client.listMessages(sessionID)) as SessionMessage[];
    this.rememberMessages(sessionID, messages);
    return messages;
  }

  private modelState(): ModelState {
    return this.shared.modelState ?? emptyModelState();
  }

  private async saveModelState(next: ModelState): Promise<void> {
    if ('modelState' in this.shared) {
      (this.shared as { modelState: ModelState }).modelState = next;
    }
    await this.shared.saveModelState?.(next);
    this.postModelPrefs();
    await this.refreshCatalog();
  }

  /** Sends `model-prefs` (§9.4: favorites, recent, visibility, variants). */
  private postModelPrefs(): void {
    this.post(modelPrefsMessage(this.modelState()) as unknown as HostToWebview);
  }

  /** Sends `revert` (§9.16) from the session record. */
  private postRevert(sessionID: string | undefined): void {
    if (!sessionID) {
      return;
    }
    const revert = this.sessionInfo.get(sessionID)?.revert ?? null;
    if (revert && revert.messageID) {
      this.post({ type: 'revert', sessionID, messageID: revert.messageID, files: diffFilesOf(revert.files as FileDiffInfo[] | undefined) });
    } else {
      this.post({ type: 'revert', sessionID });
    }
  }

  /** Sends `todos` (§9.15) from the transcript of the open session. */
  private async refreshTodos(sessionID: string | undefined = this.sessionID): Promise<void> {
    if (!sessionID) {
      return;
    }
    const messages = this.lastMessages.get(sessionID) ?? (await this.readMessages(sessionID));
    const revert = this.sessionInfo.get(sessionID)?.revert ?? undefined;
    const items: TodoItem[] = todosOf(messages, revert ?? undefined);
    this.post({ type: 'todos', sessionID, items: items.map((item) => ({ content: item.content, status: item.status })) });
  }

  /** Sends `context-usage` (§9.23) for the open session. */
  private async refreshContextUsage(sessionID: string | undefined = this.sessionID): Promise<void> {
    if (!sessionID) {
      return;
    }
    const data = await (await this.client()).contextUsage(sessionID);
    if (!data) {
      return;
    }
    this.post(contextUsageOf(sessionID, data) as unknown as HostToWebview);
  }

  /**
   * Sends `diff` (§9.16): `mode: 'turn'` is `GET /api/session/:id/diff`,
   * `'working'` is `GET /api/vcs/diff {mode:'working', untracked:'folders'}`.
   * The patches are cached so `open-diff` can build the "before" document.
   */
  private async refreshDiff(mode: 'turn' | 'working' = this.diffMode, sessionID: string | undefined = this.sessionID): Promise<FileDiffDTO[]> {
    const client = await this.client();
    this.diffMode = mode;
    const files: FileDiffDTO[] =
      mode === 'turn' && sessionID
        ? diffFilesOf((await client.sessionDiff(sessionID).catch(() => [])) as FileDiffInfo[])
        : diffFilesOf((await client.vcsDiff({ mode: 'working', untracked: 'folders' }).catch(() => [])) as FileDiffInfo[]);
    this.diffCache.set(`${mode}:${sessionID ?? ''}`, files);
    this.post({ type: 'diff', sessionID: sessionID ?? '', files, mode });
    return files;
  }

  /** MCP servers (`GET /api/mcp`), §9.17. */
  private async refreshMcp(): Promise<void> {
    const servers = await (await this.client()).listMcp().catch(() => [] as McpServerInfo[]);
    this.mcpServers = servers;
    this.post({
      type: 'mcp',
      servers: servers.map((server) => ({
        name: server.name,
        status: server.status?.status ?? 'pending',
        ...(server.status?.error ? { error: server.status.error } : {}),
        ...(typeof server.tools === 'number' ? { tools: server.tools } : {}),
        ...(server.integrationID ? { integrationID: server.integrationID } : {}),
      })),
    });
  }

  /** `usage-limits` (§9.1): the last read, re-sent when asked. */
  private async refreshUsageLimits(): Promise<UsageLimitsSnapshot> {
    return this.usageLimits.refresh();
  }

  private onUsageLimits(snapshot: UsageLimitsSnapshot): void {
    this.usageLimitsInfo = snapshot;
    this.post(usageLimitsDTO(snapshot.info, snapshot.readAt) as unknown as HostToWebview);
    // The Go card of the quota snapshot comes from the same reading.
    this.onUsageLimitsChanged?.();
  }

  /** Credentials with activate/rename/remove (§9.19) — values never leave the host. */
  private async refreshCredentials(): Promise<CredentialDTO[]> {
    const items = await (await this.client()).listCredentials().catch(() => [] as CredentialDTO[]);
    this.credentials = items;
    // ADDED (multi-account): the same list grouped per integration, active
    // first, which is what the model picker's account chips render when an
    // integration holds more than one credential.
    this.post({ type: 'credentials', items, accounts: accountsByIntegration(items) });
    void this.refreshProviders().catch(() => undefined);
    return items;
  }

  /** Custom providers of the user config document (§9.25). */
  private async refreshCustomProviders(entries?: ConfigEntry[]): Promise<void> {
    const config = entries ?? (await (await this.client()).listConfig().catch(() => [] as ConfigEntry[]));
    this.configEntries = config;
    this.post({ type: 'custom-providers', providers: customProvidersOf(config) });
  }

  /** `open-diff` (§9.16): the VS Code diff editor for one changed file. */
  private async openDiffFor(path: string, mode: 'turn' | 'working' = this.diffMode): Promise<void> {
    const key = `${mode}:${this.sessionID ?? ''}`;
    let files = this.diffCache.get(key) ?? [];
    if (files.length === 0) {
      files = await this.refreshDiff(mode);
    }
    const entry = files.find((file) => file.file === path || file.file.endsWith(`/${path}`));
    const patch = entry?.patch;
    const before = beforeContentOf(patch);
    const after = afterContentOf(patch);
    const status = await openDiff(this.shared.diffs, this.shared.directory(), entry ?? { path }, before, after);
    this.log.appendLine(`[diff] ${status}`);
    if (!entry) {
      this.post({ type: 'connection', status: 'ready', detail: `${path}: no patch from the server, opened the file` });
    }
  }

  /**
   * Runs a host-side client command (§9.13) and returns a short status line.
   * Every branch talks to the server through the typed client; nothing here
   * echoes a prompt into the transcript.
   */
  private async runHostCommand(action: HostAction, args: string, sessionID: string | undefined): Promise<string> {
    const client = await this.client();
    const id = sessionID ?? this.sessionID;
    switch (action) {
      case 'session.compact': {
        if (!id) return 'no session';
        await client.compactSession(id, { delivery: 'steer' });
        return 'Compacting the session…';
      }
      case 'session.fork': {
        if (!id) return 'no session';
        // `/fork` with no argument forks the whole session; `/fork <index>` a prefix.
        const before = args.trim() === '' ? undefined : await this.messageIDAt(id, Number(args.trim()));
        const forked = await client.forkSession(id, before);
        this.sessionInfo.set(forked.id, forked);
        this.shared.setSessionID(forked.id);
        await this.switchSession(forked.id);
        await this.refreshSessions();
        return `Forked into ${forked.id}`;
      }
      case 'session.rename': {
        if (!id) return 'no session';
        const title = action === 'session.rename' ? args.trim() : '';
        const patched = await client.patchSession(id, { title });
        this.sessionInfo.set(id, patched);
        this.title = patched.title ?? this.title;
        this.post({ type: 'state', state: this.decorate(this.state), sessionID: id });
        await this.refreshSessions();
        return title === '' ? 'Regenerating the title…' : `Renamed to ${title}`;
      }
      case 'session.undo': {
        if (!id) return 'no session';
        const target = await this.undoTarget(id);
        if (!target) return 'Nothing to undo';
        await this.stageRevert(id, target, true);
        return 'Reverted the last message (redo restores it)';
      }
      case 'session.redo': {
        if (!id) return 'no session';
        await client.clearRevert(id);
        await this.afterRevert(id);
        return 'Restored every reverted message';
      }
      case 'session.export': {
        if (!id) return 'no session';
        return this.exportSession(id);
      }
      case 'session.archive':
      case 'session.unarchive': {
        if (!id) return 'no session';
        await client.patchSession(id, { archived: action === 'session.archive' });
        await this.refreshSessions();
        return action === 'session.archive' ? 'Session archived' : 'Session restored';
      }
      case 'session.background': {
        if (!id) return 'no session';
        await client.request('POST', `/api/session/${encodeURIComponent(id)}/background`).catch(() => undefined);
        return 'Moved blocking tools to the background';
      }
      case 'config.reload': {
        await this.reloadConfiguration();
        return 'Configuration reloaded';
      }
      case 'secret.set': {
        const match = /^([A-Za-z_][A-Za-z0-9_]*)(?:\s+([\s\S]*))?$/.exec(args.trim());
        if (!match) return 'Usage: /secret NAME [value]';
        await this.setSecret(match[1], match[2]);
        return `Secret ${match[1]} stored`;
      }
      case 'shell.run': {
        if (!id) return 'no session';
        await client.runShell(id, { command: args });
        return `Shell: ${args}`;
      }
      default:
        return `Unsupported command`;
    }
  }

  /** `messageID` of the n-th user message of a session (1-based, `/fork N`). */
  private async messageIDAt(sessionID: string, n: number): Promise<string | undefined> {
    if (!Number.isFinite(n) || n <= 0) return undefined;
    const messages = await this.readMessages(sessionID);
    const users = messages.filter((message) => message.type === 'user');
    return users[Math.min(n, users.length) - 1]?.id;
  }

  /**
   * The message `/undo` reverts to: the last user message *visible* before the
   * current boundary (undo twice = one more message back). `undefined` when
   * the transcript has no user message left.
   */
  private async undoTarget(sessionID: string): Promise<string | undefined> {
    const session = await (await this.client()).getSession(sessionID).catch(() => undefined);
    if (session) this.sessionInfo.set(sessionID, session);
    const messages = (await this.readMessages(sessionID)) as unknown as AnySessionMessage[];
    const boundary = session?.revert?.messageID ?? this.sessionInfo.get(sessionID)?.revert?.messageID;
    const visible = visibleMessages(messages, boundary ? { messageID: boundary } : null);
    for (let index = visible.length - 1; index >= 0; index -= 1) {
      const message = visible[index];
      if (message?.type === 'user') return message.id;
    }
    return undefined;
  }

  /**
   * Stages a revert (§6.5): interrupt, wait for the run to settle, stage the
   * boundary, then re-read the session so `revert`/`state` reflect it.
   */
  private async stageRevert(sessionID: string, messageID: string, files?: boolean): Promise<void> {
    const client = await this.client();
    if (this.state.status === 'running' || this.sessionInfo.get(sessionID)?.outcome === undefined) {
      await client.interrupt(sessionID).catch(() => false);
      await client.waitSession(sessionID).catch(() => undefined);
    }
    await client.stageRevert(sessionID, { messageID, files });
    await this.afterRevert(sessionID);
  }

  /** Re-reads a session after a revert change: record, transcript, todos, diff. */
  private async afterRevert(sessionID: string): Promise<void> {
    await this.refreshSessionInfo(sessionID);
    this.postRevert(sessionID);
    if (sessionID === this.sessionID) {
      this.history.delete(sessionID);
      const messages = await this.readMessages(sessionID);
      const revert = this.sessionInfo.get(sessionID)?.revert;
      const state = historyToState(visibleMessages(messages, revert ?? undefined));
      this.state = { ...state, status: this.state.status };
      this.history.set(sessionID, this.state);
      this.post({ type: 'state', state: this.decorate(this.state), sessionID });
    }
    await this.refreshTodos(sessionID).catch(() => undefined);
    await this.refreshDiff('working').catch(() => undefined);
  }

  /** `/export` (§6.10): server export, written through a save dialog. */
  private async exportSession(sessionID: string): Promise<string> {
    const client = await this.client();
    const data = await client.exportSession(sessionID, { sanitize: true });
    const target = await vscode.window.showSaveDialog({
      title: 'Export the OpenCode transcript',
      filters: { JSON: ['json'] },
      saveLabel: 'Export',
      defaultUri: vscode.Uri.joinPath(vscode.Uri.file(this.shared.directory()), `${sessionID}.json`),
    });
    if (!target) {
      return 'Export cancelled';
    }
    await vscode.workspace.fs.writeFile(target, Buffer.from(`${JSON.stringify(data, null, 2)}\n`, 'utf8'));
    this.post({ type: 'connection', status: 'ready', detail: `Exported to ${target.fsPath}` });
    return `Exported to ${target.fsPath}`;
  }

  /** `/secret NAME [value]` (§6.7): the server env-secret store. */
  private async setSecret(name: string, value: string | undefined): Promise<void> {
    const client = await this.client();
    if (value === undefined || value.trim() === '') {
      // No value typed: ask for it interactively so it never lands in the transcript.
      const entered = await vscode.window.showInputBox({ title: `Secret ${name}`, prompt: 'Value of the environment secret', password: true, ignoreFocusOut: true });
      if (entered === undefined || entered === '') {
        throw new Error('No value given for the secret.');
      }
      value = entered;
    }
    await client.request('PUT', '/api/experimental/secret', { directory: null, body: { name, value } });
  }

  /** `/reload` (§4): reload the location, then re-send every catalog. */
  private async reloadConfiguration(): Promise<void> {
    const client = await this.client();
    await client.reloadLocation().catch((error: unknown) => {
      this.log.appendLine(`[reload] location reload failed: ${describe(error)}`);
    });
    await this.refreshCatalog();
    await Promise.all([
      this.refreshCommands().catch(() => undefined),
      this.refreshProviders().catch(() => undefined),
      this.refreshMcp().catch(() => undefined),
      this.refreshCustomProviders().catch(() => undefined),
      this.refreshCredentials().catch(() => undefined),
      this.refreshUsageLimits().catch(() => undefined),
    ]);
    this.post({ type: 'connection', status: 'ready', detail: 'Configuration reloaded' });
  }

  /**
   * ADDED (parity §9.14): shell mode. `!command` (or `{ mode: 'shell' }`)
   * runs through `POST /api/session/:id/shell`; the transcript records it and
   * the event stream renders the output like any other step.
   */
  private async runShell(command: string, sessionID?: string): Promise<void> {
    const trimmed = command.trim();
    if (trimmed === '') {
      return;
    }
    const client = await this.client();
    const id = sessionID ?? (await this.ensureSession());
    this.log.appendLine(`[shell] ${trimmed}`);
    await client.runShell(id, { command: trimmed });
    void this.openEventStream();
    await this.refreshSessions();
  }


  /**
   * ADDED (parity §9.4–§9.25): every webview message whose contract is the
   * parity protocol. Returns `true` when it was consumed here; anything else
   * falls through to the original switch (which then reports it as unknown).
   */
  private async handleParityMessage(message: WebviewToHostParity): Promise<boolean> {
    if (!message || typeof message !== 'object') {
      return false;
    }
    const client = await this.client();
    switch (message.type) {
      case 'toggle-favorite': {
        const ref = { providerID: message.providerID, modelID: message.modelID };
        await this.saveModelState(toggleFavorite(this.modelState(), ref));
        this.log.appendLine(`[models] ${isFavorite(this.modelState(), ref) ? 'favorited' : 'unfavorited'} ${modelKey(ref)}`);
        return true;
      }
      case 'set-model-visibility': {
        const entries = Array.isArray(message.models) ? message.models : [];
        await this.saveModelState(setVisibility(this.modelState(), entries));
        return true;
      }
      case 'set-variant': {
        const ref = { providerID: message.providerID, modelID: message.modelID };
        const state = setStateVariant(this.modelState(), ref, message.variant);
        await this.saveModelState(state);
        // The open session follows the flyout choice (§2.4: `⌘⇧D` steps it).
        if (this.sessionID && this.activeModel && modelKey(this.activeModel) === modelKey(ref)) {
          await client.setSessionModel(this.sessionID, { id: ref.modelID, providerID: ref.providerID, variant: message.variant });
          await this.refreshCatalog();
        }
        return true;
      }
      case 'rename-session': {
        const patched = await client.patchSession(message.sessionID, { title: message.title ?? '' });
        this.sessionInfo.set(message.sessionID, patched);
        if (message.sessionID === this.sessionID) {
          this.title = patched.title ?? this.title;
          this.post({ type: 'state', state: this.decorate(this.state), sessionID: message.sessionID });
        }
        await this.refreshSessions();
        return true;
      }
      case 'archive-session': {
        await client.patchSession(message.sessionID, { archived: message.archived !== false });
        await this.refreshSessions();
        return true;
      }
      case 'delete-session': {
        await client.deleteSession(message.sessionID);
        this.sessionInfo.delete(message.sessionID);
        this.history.delete(message.sessionID);
        this.lastMessages.delete(message.sessionID);
        this.shared.transcripts.delete(message.sessionID);
        if (message.sessionID === this.sessionID) {
          this.shared.setSessionID(undefined);
          await this.newSession();
        }
        await this.refreshSessions();
        return true;
      }
      case 'fork-session': {
        const forked = await client.forkSession(message.sessionID, message.before);
        this.sessionInfo.set(forked.id, forked);
        this.shared.setSessionID(forked.id);
        await this.switchSession(forked.id);
        await this.refreshSessions();
        // A partial fork restores the prompt from before the boundary (§6.4).
        if (message.before) {
          const previous = await client
            .listMessages(message.sessionID)
            .then((messages) => (messages as SessionMessage[]).find((entry) => entry.id === message.before))
            .catch(() => undefined);
          const text = previous && previous.type === 'user' ? previous.text : undefined;
          if (text) {
            this.post({ type: 'context-pending', files: [] });
          }
        }
        return true;
      }
      case 'compact-session': {
        await client.compactSession(message.sessionID, { delivery: 'steer' });
        this.post({ type: 'connection', status: 'ready', detail: 'Compacting the session…' });
        return true;
      }
      case 'revert': {
        await this.stageRevert(message.sessionID, message.messageID, message.files);
        return true;
      }
      case 'redo': {
        await client.clearRevert(message.sessionID);
        await this.afterRevert(message.sessionID);
        return true;
      }
      case 'run-shell': {
        await this.runShell(message.command, message.sessionID ?? undefined);
        return true;
      }
      case 'refresh-diff': {
        await this.refreshDiff(message.mode === 'turn' ? 'turn' : 'working', message.sessionID ?? undefined);
        return true;
      }
      case 'open-diff': {
        await this.openDiffFor(message.path, message.mode === 'turn' ? 'turn' : 'working');
        return true;
      }
      case 'export-session': {
        const line = await this.exportSession(message.sessionID);
        this.log.appendLine(`[export] ${line}`);
        return true;
      }
      case 'list-mcp': {
        await this.refreshMcp();
        return true;
      }
      case 'mcp-toggle': {
        if (message.enabled) {
          await client.connectMcp(message.server);
        } else {
          await client.disconnectMcp(message.server);
        }
        await this.refreshMcp();
        return true;
      }
      case 'mcp-signin': {
        // The sign-in can wait minutes for the browser: it must not hold the
        // message pipeline, so it runs in the background and reports through
        // `provider-auth`.
        void this.signInMcp(message.server).catch((error: unknown) => {
          this.post({ type: 'error', message: describe(error) });
        });
        return true;
      }
      case 'open-usage': {
        await this.refreshUsageLimits();
        return true;
      }
      case 'reload-config': {
        await this.reloadConfiguration();
        return true;
      }
      case 'credential-activate': {
        // ADDED (multi-account): the server switches which key it sends
        // inference requests with; then the catalog (`providers`/`models`) and
        // the quota snapshot are refreshed immediately, so the picker chips,
        // the active card and the meter all follow within the same message
        // burst.
        await client.activateCredential(message.id);
        await Promise.all([this.refreshCredentials(), this.refreshCatalog()]);
        this.onAccountsChanged?.();
        return true;
      }
      case 'credential-rename': {
        await client.renameCredential(message.id, message.label ?? '');
        await this.refreshCredentials();
        this.onAccountsChanged?.();
        return true;
      }
      case 'credential-remove': {
        await client.deleteCredential(message.id);
        await Promise.all([this.refreshCredentials(), this.refreshProviders().catch(() => undefined), this.refreshCatalog()]);
        this.onUsageLimitsChanged?.();
        this.onAccountsChanged?.();
        return true;
      }
      case 'save-custom-provider': {
        await this.saveCustomProvider(message);
        return true;
      }
      // ADDED (context inspector §12): the context panel (system prompt, tools, messages, usage).
      case 'inspect-context': {
        await this.inspectContext(message.sessionID);
        return true;
      }
      // ADDED (code blocks §13): real language-server answers for the chat's fenced blocks.
      case 'code-diagnostics': {
        const answer = this.lsp.diagnostics({ paths: message.paths });
        this.post(answer as unknown as HostToWebview);
        return true;
      }
      case 'code-hover': {
        const answer = await this.lsp.hover({
          requestId: message.requestId,
          path: message.path,
          language: message.language,
          line: message.line,
          character: message.character,
          text: message.text,
        });
        this.post(answer as unknown as HostToWebview);
        return true;
      }
      case 'open-location': {
        const where = await this.lsp.openLocation({ path: message.path, line: message.line, character: message.character });
        this.log.appendLine(`[open-location] ${where}`);
        return true;
      }
      // ADDED (tunnel): "Connect your phone" (docs/tunnel.md). `start`/`stop` answer through `tunnel`.
      case 'tunnel-status':
        await this.tunnel.status();
        return true;
      case 'tunnel-start':
        await this.tunnel.start();
        return true;
      case 'tunnel-stop':
        await this.tunnel.stop();
        return true;
      default:
        return false;
    }
  }

  /**
   * ADDED (context inspector §12): reads the context of a session and posts `context-inspect`.
   *
   * `context/raw?includePrompt=true` is the primary source (the assembled system prompt, the tool
   * definitions, one part per active message); `context/usage` adds the window and the bucket
   * breakdown; the transcript and the agents are the fallback for servers that have neither. A session
   * with nothing to read at all is reported as `error` instead of an empty panel.
   */
  async inspectContext(sessionID: string | undefined = this.sessionID): Promise<ContextInspectDTO | undefined> {
    if (!sessionID) {
      throw new Error('Open a session first: its context is tied to the session.');
    }
    const client = await this.client();
    const payload = await buildContextInspect(sessionID, {
      raw: () => client.contextRaw(sessionID, { includePrompt: true }),
      usage: () => client.contextUsageDetailed(sessionID),
      messages: () => Promise.resolve(client.listMessages(sessionID) as unknown as SessionMessage[]),
      agents: () => client.listAgents(),
      model: () => this.sessionInfo.get(sessionID)?.model?.id,
    });
    this.lastContextInspect.set(sessionID, payload);
    this.post({ type: 'context-inspect', ...payload });
    this.log.appendLine(
      `[context] ${sessionID}: ${payload.tools.length} tool(s), ${payload.messages.length} message(s), ${payload.usage.tokens ?? '?'}/${payload.usage.limit ?? '?'} tokens${payload.note ? ` — ${payload.note}` : ''}`,
    );
    return payload;
  }

  /** ADDED (context inspector §12): the last `context-inspect` of a session, for the integration suite. */
  lastContext(sessionID: string | undefined = this.sessionID): ContextInspectDTO | undefined {
    return sessionID ? this.lastContextInspect.get(sessionID) : undefined;
  }

  /** ADDED (code blocks §13): reveals the document at a 0-based position (already validated). */
  private async showLocation(path: string, line: number, character: number): Promise<boolean> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(path));
    const position = new vscode.Position(Math.max(0, Math.min(line, document.lineCount - 1)), Math.max(0, character));
    const editor = await vscode.window.showTextDocument(document, { preview: true });
    const selection = new vscode.Selection(position, position);
    editor.selection = selection;
    editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    return true;
  }

  /**
   * `mcp-signin` (§5 / §9.17): a `needs_auth` server is signed in through its
   * integration's first OAuth method **without a form** — the same flow the
   * provider dialog uses, reported through `provider-auth`, so nothing is
   * duplicated.
   */
  private async signInMcp(server: string): Promise<void> {
    const client = await this.client();
    if (this.mcpSignIns.has(server)) {
      throw new Error(`A sign-in for ${server} is already running.`);
    }
    const info = this.mcpServers.find((entry) => entry.name === server) ?? (await client.listMcp().catch(() => [])).find((entry) => entry.name === server);
    if (info?.status?.status !== 'needs_auth') {
      throw new Error(`${server} does not need a sign-in (status: ${info?.status?.status ?? 'unknown'}).`);
    }
    const integrationID = info.integrationID;
    if (!integrationID) {
      throw new Error(`${server} does not report an integration to sign in with.`);
    }
    const integration = await client.getIntegration(integrationID);
    const method = (integration.methods ?? []).find((entry) => entry.type === 'oauth' && ((entry as { form?: unknown[] }).form ?? []).length === 0);
    if (!method || method.type !== 'oauth') {
      // §5: servers with an interactive form are refused, exactly like the TUI.
      throw new Error(`${integration.name} requires an interactive authentication form, which the panel cannot drive. Sign in from the desktop app.`);
    }
    this.mcpSignIns.add(server);
    this.log.appendLine(`[mcp] ${server}: starting the ${integration.id}/${method.id} sign-in`);
    try {
      const attempt = await client.startOauth(integration.id, { methodID: method.id });
      this.oauthAttempts.set(integration.id, attempt.attemptID);
      this.post(providerAuthMessage({ phase: 'url', integrationID: integration.id, methodID: method.id, url: attempt.url, instructions: attempt.instructions, attemptID: attempt.attemptID }));
      void vscode.env.openExternal(vscode.Uri.parse(attempt.url)).then(undefined, () => undefined);
      const deadline = Date.now() + 5 * 60 * 1000;
      while (Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 1200));
        const status = await client.oauthStatus(integration.id, attempt.attemptID).catch(() => undefined);
        if (!status) continue;
        if (status.status === 'complete') {
          this.oauthAttempts.delete(integration.id);
          this.post(providerAuthMessage({ phase: 'done', integrationID: integration.id, methodID: method.id, attemptID: attempt.attemptID }));
          await client.connectMcp(server).catch(() => undefined);
          await this.refreshMcp();
          return;
        }
        if (status.status === 'failed' || status.status === 'expired') {
          this.oauthAttempts.delete(integration.id);
          const message = status.status === 'failed' ? status.message : 'The sign-in attempt expired.';
          this.post(providerAuthMessage({ phase: 'error', integrationID: integration.id, methodID: method.id, attemptID: attempt.attemptID, message }));
          return;
        }
      }
      this.post(providerAuthMessage({ phase: 'error', integrationID: integration.id, methodID: method.id, attemptID: attempt.attemptID, message: 'The sign-in attempt timed out.' }));
    } finally {
      this.mcpSignIns.delete(server);
    }
  }

  /** `save-custom-provider` (§9.25): config document + key store + reload. */
  private async saveCustomProvider(message: { id: string; name: string; baseURL: string; apiKey?: string; models: Array<{ id: string; name: string }> }): Promise<void> {
    const client = await this.client();
    const result = await saveCustomProviderConfig(
      {
        config: async () => (this.configEntries.length > 0 ? this.configEntries : client.listConfig()),
        reload: () => client.reloadLocation(),
        storeKey: async (integrationID, key, label) => {
          await client.createKeyCredential(integrationID, key, { label, activate: true });
          return true;
        },
        log: (line) => this.log.appendLine(`[custom-provider] ${line}`),
      },
      { id: message.id, name: message.name, baseURL: message.baseURL, apiKey: message.apiKey, models: message.models ?? [] },
    );
    this.log.appendLine(`[custom-provider] saved ${result.provider.id} (key: ${result.keyStorage ?? 'none'})`);
    if (result.warnings.length > 0) {
      this.post({ type: 'error', message: result.warnings.join(' ') });
    }
    // Re-read the documents after the reload: the server may normalise them.
    await this.refreshCustomProviders().catch(() => undefined);
    await this.refreshCatalog();
    await Promise.all([this.refreshProviders().catch(() => undefined), this.refreshCredentials().catch(() => undefined)]);
    this.post({ type: 'connection', status: 'ready', detail: `Provider ${result.provider.name} saved — reloading` });
  }

  /**
   * `usage-limits` feeding the quota collector's OpenCode Go card (§9.1):
   * returns the last reading, or `null` when none was taken yet (the collector
   * then falls back to the credential key, §9.2).
   */
  public usageLimitsProvider = (): Promise<UsageLimitsInfo | null | undefined> => Promise.resolve(this.usageLimitsInfo?.info ?? null);

  private async client(): Promise<OpenCodeClient> {
    return this.shared.client();
  }

  private async ensureSession(): Promise<string> {
    if (this.sessionID) {
      return this.sessionID;
    }
    const client = await this.client();
    const config = vscode.workspace.getConfiguration('opencode');
    const session = await client.createSession({
      title: `VS Code — ${new Date().toLocaleString()}`,
      agent: config.get<string>('agent', 'build'),
      directory: this.shared.directory(),
    });
    this.shared.setSessionID(session.id);
    this.shared.onSessionCreated(session.id);
    return this.sessionID ?? session.id;
  }

  private async switchSession(id: string | undefined): Promise<void> {
    if (id === this.sessionID) {
      return;
    }
    this.sessionID = id;
    this.title = undefined;
    if (!id) {
      this.state = emptyState();
      this.post({ type: 'state', state: this.decorate(this.state, ''), sessionID: undefined });
      return;
    }
    await this.refreshSessionInfo(id);
    this.postRevert(id);
    const cached = this.history.get(id);
    if (cached) {
      this.state = cached;
      this.post({ type: 'state', state: this.decorate(cached), sessionID: id });
    } else {
      await this.loadHistory(id);
    }
    // ADDED (parity): the session's todos, diff and context meter follow the switch.
    await Promise.all([
      this.refreshTodos().catch(() => undefined),
      this.refreshContextUsage().catch(() => undefined),
      this.refreshDiff('working').catch(() => undefined),
    ]);
  }

  private async loadHistory(sessionID: string): Promise<void> {
    const client = await this.client();
    this.post({ type: 'connection', status: 'connecting', detail: 'Loading session…' });
    const messages = (await client.listMessages(sessionID)) as SessionMessage[];
    this.rememberMessages(sessionID, messages);
    const state = historyToState(messages);
    this.state = state;
    this.history.set(sessionID, state);
    this.post({ type: 'state', state: this.decorate(state), sessionID });
    this.post({ type: 'connection', status: 'ready', detail: 'Connected' });
  }

  private async refreshSessions(): Promise<void> {
    const client = await this.client();
    const sessions: SessionInfo[] = await client.listSessions();
    const directory = this.shared.directory();
    const scoped = sessions.filter((session) => (session.location?.directory ?? directory) === directory);
    const list: SessionSummary[] = (scoped.length > 0 ? scoped : sessions)
      .slice()
      .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
      .slice(0, 50)
      .map((session) => ({ id: session.id, title: session.title ?? session.id, updated: session.time?.updated ?? 0 }));
    this.post({ type: 'sessions', sessions: list, current: this.sessionID });
  }

  /**
   * Loads the model/agent/provider catalog.
   *
   * The location catalog is built lazily by the server, so the first answer
   * for a fresh directory can be empty or partial (this is what left the panel
   * with no models after a reload). `readCatalog` polls until the list settles,
   * and the same is retried once after `provider.updated`/`model.updated`.
   */
  private async refreshCatalog(): Promise<void> {
    if (this.catalogRefresh) {
      return this.catalogRefresh;
    }
    this.catalogRefresh = this.loadCatalog().finally(() => {
      this.catalogRefresh = undefined;
    });
    return this.catalogRefresh;
  }

  private async loadCatalog(): Promise<void> {
    const client = await this.client();
    const snapshot = await readCatalog(client);
    const { models, agents, providers, integrations } = snapshot;
    const config = vscode.workspace.getConfiguration('opencode');
    const preferred = config.get<string>('model', '');
    const allModels = dedupeModels(selectableModels(models, providers));
    const state = this.modelState();
    const visibleKeys = visibleModelKeys(allModels, state);
    this.modelCatalog.clear();
    for (const model of allModels) {
      this.modelCatalog.set(`${model.providerID}/${model.id}`, {
        variants: (model.variants ?? []).map((variant) => variant.id),
        inputModalities: model.capabilities?.input ?? ['text', 'image'],
        cost: model.cost,
      });
      const limit = model.limit?.context;
      if (typeof limit === 'number' && Number.isFinite(limit)) {
        this.modelLimits.set(`${model.providerID}/${model.id}`, limit);
      }
    }
    // ADDED (parity §2.5): the picker lists the models the visibility rule keeps.
    const shown = allModels.filter((model) => visibleKeys.has(`${model.providerID}/${model.id}`));
    const visibleSource = shown.length > 0 ? shown : allModels;
    const visibleModels: ModelOption[] = visibleSource.map((model) => {
      const option: ModelOption = { providerID: model.providerID, modelID: model.id, name: model.name ?? model.id };
      option.providerName = providerLabel(model.providerID, providers);
      const limit = model.limit?.context;
      if (typeof limit === 'number' && Number.isFinite(limit)) {
        option.contextLimit = limit;
      }
      return option;
    });

    const sessionModel = await this.sessionModel();
    const configured = preferred.includes('/') ? preferred.split('/') : [];
    const candidates: Array<{ providerID: string; modelID: string } | undefined> = [
      sessionModel,
      configured.length === 2 ? { providerID: configured[0], modelID: configured[1] } : undefined,
      state.recent[0],
      visibleModels[0],
    ];
    const current = candidates.find(
      (candidate): candidate is { providerID: string; modelID: string } =>
        candidate !== undefined && visibleModels.some((option) => option.providerID === candidate.providerID && option.modelID === candidate.modelID),
    );
    // Keep the context meter in sync with whichever model the UI shows.
    const selected = visibleModels.find((option) => option.providerID === current?.providerID && option.modelID === current?.modelID) ?? visibleModels[0];
    if (selected?.contextLimit !== undefined) {
      this.contextLimit = selected.contextLimit;
    }
    const primaryAgents = agents.filter((agent) => !agent.hidden && agent.mode !== 'subagent').map((agent) => ({ id: agent.id, name: agent.name ?? agent.id }));
    if (primaryAgents.length === 0) {
      // The server reports agents only once an instance is bootstrapped; the
      // built-in pair is always valid to request.
      primaryAgents.push({ id: 'build', name: 'Build' }, { id: 'plan', name: 'Plan' });
    }
    this.agents = agents;
    if (current) {
      this.activeModel = { providerID: current.providerID, modelID: current.modelID };
    }
    const rows = providerRowsOf(visibleModels, providers, integrations).map((row) => {
      const subscription = subscriptionOf(row.id);
      return subscription ? { ...row, subscription } : row;
    });
    this.post({
      type: 'catalog',
      models: visibleModels,
      agents: primaryAgents,
      // ADDED (parity §9.4): the current variant rides on `currentModel`.
      currentModel: current ? { providerID: current.providerID, modelID: current.modelID, variant: variantOf(state, current) } : undefined,
      currentAgent: config.get<string>('agent', 'build'),
      server: this.shared.serverSummary(),
      // Shown even when the model list is empty: a provider that needs a key
      // must be reachable from the picker instead of a blank menu.
      providers: rows,
    });
    // ADDED (parity §9.4): the picker rows with variants/free/latest/cost.
    const dtoRows: ModelOptionDTO[] = buildModelOptions(
      visibleModels.map((option) => {
        const model = visibleSource.find((entry) => entry.providerID === option.providerID && entry.id === option.modelID);
        const input: ModelOptionInput = {
          providerID: option.providerID,
          modelID: option.modelID,
          name: option.name,
          providerName: option.providerName ?? option.providerID,
          contextLimit: option.contextLimit,
          variants: model?.variants,
          cost: model?.cost,
          releaseDate: model?.time?.released,
          family: model?.family,
          inputModalities: model?.capabilities?.input,
          speed: model?.experimental?.speed?.faster === true,
        };
        return input;
      }),
      allModels.map((model) => ({
        providerID: model.providerID,
        modelID: model.id,
        releaseDate: model.time?.released,
        family: model.family,
        cost: model.cost,
      })),
    );
    this.post({ type: 'models', models: dtoRows });
    this.postModelPrefs();
    this.log.appendLine(
      `[catalog] ${visibleModels.length} model(s) across ${new Set(visibleModels.map((model) => model.providerID)).size} provider(s), ${primaryAgents.length} agent(s), ${providers.length} provider definition(s)`,
    );
    if (models.length === 0) {
      // Keep trying in the background; `provider.updated` usually arrives next.
      this.scheduleCatalogRetry();
    }
  }

  /** One delayed retry, used when the server answered an empty catalog. */
  private scheduleCatalogRetry(): void {
    if (this.catalogRetry) {
      return;
    }
    this.catalogRetry = setTimeout(() => {
      this.catalogRetry = undefined;
      void this.refreshCatalog().catch((error: unknown) => {
        this.log.appendLine(`[catalog] retry failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, 1500);
    this.catalogRetry.unref?.();
  }

  /** The model the current session runs on (preferred over the setting). */
  private async sessionModel(): Promise<{ providerID: string; modelID: string } | undefined> {
    const session = this.sessionID ? this.sessionInfo.get(this.sessionID) : undefined;
    return session?.model ? { providerID: session.model.providerID, modelID: session.model.id } : undefined;
  }

  /** Slash commands of the location (built-in + custom). */
  private async refreshCommands(): Promise<void> {
    const commands = await (await this.client()).listCommands().catch(() => [] as CommandInfo[]);
    this.commands = commands;
    // ADDED (parity §9.13): every row carries `kind: 'server' | 'client'`, and
    // client rows the action the UI dispatches itself.
    this.post({ type: 'commands', commands: commandRows(commands) });
  }

  /** Provider/connection rows for the UI. */
  private async refreshProviders(): Promise<void> {
    const client = await this.client();
    const { entries } = await this.shared.providers.snapshot(client);
    this.providerEntries = entries;
    this.post({
      type: 'providers',
      providers: entries.map((entry) => ({
        id: entry.id,
        name: entry.name,
        providerIDs: entry.providerIDs,
        connected: entry.connected,
        connections: entry.connections,
        methods: entry.methods,
      })),
    });
  }

  /**
   * Sends a prompt. A message starting with a known `/command` goes through
   * `POST /api/session/:id/command` (the server answers `204` and runs the
   * command as a turn); everything else is a `/prompt` with the picked files
   * and agents attached. Mentions typed as `@path`/`@agent` are recovered from
   * the text, so they work even when the UI only sent `text`.
   */
  private async send(
    text: string,
    parts: PickedPart[] = [],
    command?: { name: string; args: string },
    options: { mode?: 'prompt' | 'shell'; attachments?: IncomingAttachment[] } = {},
  ): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === '' && (options.attachments ?? []).length === 0) {
      return;
    }
    const client = await this.client();
    const sessionID = await this.ensureSession();
    const directory = this.shared.directory();
    const files = this.pendingContext.splice(0, this.pendingContext.length);
    this.post({ type: 'context-pending', files: [] });

    // ADDED (parity §9.14): shell mode — `!cmd` or `{ mode: 'shell' }`.
    const shellText = options.mode === 'shell' ? trimmed.replace(/^!/, '').trim() : shellCommandOf(trimmed);
    if (shellText !== undefined && options.mode !== 'prompt') {
      if (shellText === '') {
        return;
      }
      await this.runShell(shellText, sessionID);
      return;
    }

    // ADDED (parity §9.18): pasted / dropped files.
    const model = this.activeModel ? this.modelCatalog.get(modelKey(this.activeModel)) : undefined;
    const pasted = await this.attachmentsOf(options.attachments ?? [], model?.inputModalities);

    // ADDED (parity §9.13): client slash commands are intercepted before the
    // server call; a plain prompt routed to a client action is emitted as
    // `client-command` for the UI to run.
    const routed = command ? undefined : routeSlashCommand(trimmed, this.commands);
    if (routed && routed.kind === 'host') {
      const line = await this.runHostCommand(routed.action, routed.args, sessionID);
      this.post({ type: 'connection', status: 'ready', detail: line });
      return;
    }
    if (routed && routed.kind === 'client') {
      this.post({ type: 'client-command', name: routed.name, args: routed.args, action: routed.action });
      return;
    }

    // Only a *known* command goes to the command endpoint: an unknown `/foo`
    // stays a normal prompt so the text reaches the model unchanged.
    const parsed = command ?? parseSlashCommand(trimmed);
    const knownCommand = parsed ? (command ?? this.commands.find((entry) => entry.name === parsed.name)) : undefined;
    const inferred = [...parts, ...attachmentsFromText(trimmed, this.agents, directory)];
    const attachments = mergeAttachments(buildAttachments(inferred, trimmed, directory), files);
    const allFiles = [...attachments.files, ...pasted];

    this.state = appendUserMessage(this.state, `local-${Date.now()}`, trimmed);
    this.state = { ...this.state, status: 'running' };
    this.post({ type: 'state', state: this.decorate(this.state), sessionID });
    try {
      if (parsed && knownCommand) {
        this.log.appendLine(`[send] command /${parsed.name} ${parsed.args} (${attachments.files.length} file(s), ${attachments.agents.length} agent(s))`);
        await client.command(sessionID, {
          name: parsed.name,
          text: parsed.args,
          files: allFiles.length > 0 ? allFiles : undefined,
          agents: attachments.agents.length > 0 ? attachments.agents : undefined,
        });
      } else {
        await client.prompt(sessionID, {
          text: trimmed,
          files: allFiles.length > 0 ? allFiles : undefined,
          agents: attachments.agents.length > 0 ? attachments.agents : undefined,
          delivery: 'steer',
        });
      }
    } catch (error) {
      this.state = { ...this.state, status: 'idle' };
      this.post({ type: 'state', state: this.decorate(this.state), sessionID });
      throw error;
    }
    void this.openEventStream();
    await this.refreshSessions();
  }

  /**
   * ADDED (parity §9.18): turns pasted/dropped `data:` URLs into prompt
   * attachments — inline for native media the model accepts, uploaded to
   * `<paths.tmp>/uploads/<uuid>/<name>` otherwise, refused above 20 MB.
   * A refusal is reported (`error` + status) and the rest still go through.
   */
  private async attachmentsOf(incoming: IncomingAttachment[], inputModalities: string[] | undefined): Promise<PromptFileAttachment[]> {
    if (incoming.length === 0) {
      return [];
    }
    const client = await this.client();
    const out: PromptFileAttachment[] = [];
    let tmp: string | undefined;
    for (const attachment of incoming) {
      const plan = planAttachment(attachment, { inputModalities });
      if (plan.kind === 'inline') {
        out.push(attachmentOf(plan, plan.dataUrl));
        this.log.appendLine(`[attach] ${plan.name}: inline ${plan.mime} (${Math.round(plan.bytes / 1024)} KB)`);
        continue;
      }
      if (plan.kind === 'rejected') {
        this.log.appendLine(`[attach] ${plan.name}: refused (${plan.reason})`);
        this.post({ type: 'error', message: `${plan.name}: ${plan.reason}` });
        continue;
      }
      tmp ??= (await client.paths().catch(() => undefined))?.tmp;
      if (!tmp) {
        throw new Error('The server does not report a temporary directory (GET /api/info → paths.tmp).');
      }
      const target = uploadPathOf(tmp, plan.name);
      const written = await client.writeFileByPath(target, plan.data);
      const path = written?.path ?? target;
      out.push(attachmentOf(plan, `file:${path.startsWith('/') ? path : `/${path}`}`, `uploaded ${plan.mime}, ${Math.round(plan.bytes / 1024)} KB`));
      this.log.appendLine(`[attach] ${plan.name}: uploaded ${plan.bytes} bytes → ${path}`);
    }
    return out;
  }

  /** `@` autocomplete: files from the server, agents and symbols locally. */
  private async searchMentions(query: string, limit = 20): Promise<void> {
    const client = await this.client();
    const limit0 = Math.max(1, Math.min(50, limit));
    const files = await client
      .findFiles(query.trim(), { type: 'file', limit: Math.max(limit0, 10) })
      .catch(() => []);
    const transcript = this.state.messages.map((message) => message.text);
    const items = composeMentionResults(
      {
        agent: matchAgents(this.agents, query),
        file: fileItems(files, this.shared.directory()),
        symbol: symbolItems(transcript, query),
      },
      limit0,
    );
    this.post({ type: 'mention-results', query, items });
  }

  private async submitOauthCode(providerID: string, code: string): Promise<void> {
    const client = await this.client();
    const { integration } = await this.shared.providers.resolve(client, providerID);
    const attemptID = this.oauthAttempts.get(integration.id);
    if (!attemptID) {
      throw new Error(`No pending sign-in for ${integration.name}. Start the connection again.`);
    }
    await this.shared.providers.submitCode(client, integration.id, attemptID, code);
    this.oauthAttempts.delete(integration.id);
    await this.refreshProviders().catch(() => undefined);
    await this.refreshCatalog();
  }

  /**
   * Answers a permission request. The decision is sent to the request's own
   * session (a subagent's request lives on the child session).
   */
  private async replyPermission(message: { id: string; reply: PermissionDecision; sessionID?: string; message?: string }): Promise<void> {
    const request = this.pendingPermissions.get(message.id);
    const sessionID = message.sessionID ?? request?.sessionID;
    if (!sessionID) {
      throw new Error('Permission request not found.');
    }
    const client = await this.client();
    await client.respondPermission(sessionID, message.id, message.reply, message.message);
    this.pendingPermissions.delete(message.id);
    this.post({ type: 'permission-dismissed', id: message.id });
    this.log.appendLine(`[permission] ${message.id} (${request?.action ?? '?'}) → ${message.reply}`);
  }

  /**
   * Lists pending permission requests (the event stream only reports requests
   * raised while the view was open) and forwards them to the UI.
   */
  private async syncPermissions(): Promise<void> {
    const client = await this.client();
    const requests = await client.listPendingPermissions().catch(() => [] as PermissionRequest[]);
    for (const request of requests) {
      this.announcePermission(request);
    }
  }

  private announcePermission(request: PermissionRequest): void {
    if (this.pendingPermissions.has(request.id)) {
      return;
    }
    this.pendingPermissions.set(request.id, request);
    const parent = parentOf(request.sessionID, this.sessionInfo);
    this.post({ type: 'permission', ...permissionToDTO(request, parent) });
  }

  private async abort(): Promise<void> {
    if (!this.sessionID) {
      return;
    }
    const client = await this.client();
    const interrupted = await client.interrupt(this.sessionID).catch(() => false);
    this.state = { ...this.state, status: 'idle', messages: this.state.messages.map((message) => (message.streaming ? { ...message, streaming: false } : message)) };
    this.post({ type: 'state', state: this.decorate(this.state), sessionID: this.sessionID });
    this.post({ type: 'connection', status: 'ready', detail: interrupted ? 'Stopped' : 'Nothing to stop' });
  }

  private async newSession(): Promise<void> {
    const client = await this.client();
    const config = vscode.workspace.getConfiguration('opencode');
    const session = await client.createSession({
      title: `VS Code — ${new Date().toLocaleString()}`,
      agent: config.get<string>('agent', 'build'),
      directory: this.shared.directory(),
    });
    this.shared.setSessionID(session.id);
    this.shared.onSessionCreated(session.id);
    await this.switchSession(session.id);
    await this.refreshSessions();
  }

  /**
   * `select-model` (§9.4): sets the session model with its `variant`, records
   * the choice in `ModelState` (recent + variant) and keeps the setting.
   */
  private async selectModel(providerID: string, modelID: string, variant?: string): Promise<void> {
    const client = await this.client();
    if (this.sessionID) {
      await client.setSessionModel(this.sessionID, { id: modelID, providerID, variant });
      const session = await client.getSession(this.sessionID).catch(() => undefined);
      if (session) {
        this.sessionInfo.set(this.sessionID, session);
      }
    }
    const ref = { providerID, modelID };
    let state = pushRecent(this.modelState(), ref);
    if (variant !== undefined) {
      state = setStateVariant(state, ref, variant);
    }
    (this.shared as { modelState: ModelState }).modelState = state;
    await this.shared.saveModelState(state);
    await vscode.workspace.getConfiguration('opencode').update('model', modelKey(ref), vscode.ConfigurationTarget.Global);
    await this.refreshCatalog();
  }

  private async selectAgent(agent: string): Promise<void> {
    const client = await this.client();
    if (this.sessionID) {
      await client.setSessionAgent(this.sessionID, agent);
    }
    await vscode.workspace.getConfiguration('opencode').update('agent', agent, vscode.ConfigurationTarget.Global);
    await this.refreshCatalog();
  }

  /** Opens (or keeps) one SSE subscription for the whole view lifetime. */
  async openEventStream(): Promise<void> {
    if (this.eventAbort) {
      return;
    }
    const epoch = this.serverEpoch;
    const controller = new AbortController();
    this.eventAbort = controller;
    let client: OpenCodeClient;
    try {
      client = await this.client();
    } catch (error) {
      this.eventAbort = undefined;
      this.post({ type: 'connection', status: 'error', detail: error instanceof Error ? error.message : String(error) });
      return;
    }
    this.post({ type: 'connection', status: 'ready', detail: `Connected to ${client.baseUrl}` });
    void (async () => {
      try {
        await client.subscribe((event) => this.onServerEvent(event), controller.signal);
      } catch (error) {
        if (!controller.signal.aborted) {
          this.log.appendLine(`[events] stream error: ${error instanceof Error ? error.message : String(error)}`);
          this.post({ type: 'connection', status: 'error', detail: 'Event stream lost. Retrying…' });
        }
      } finally {
        if (this.eventAbort === controller) {
          this.eventAbort = undefined;
        }
        // Reconnect unless this was a deliberate reset (server replaced).
        if (!controller.signal.aborted && epoch === this.serverEpoch && this.view) {
          setTimeout(() => void this.openEventStream(), 1500);
        }
      }
    })();
  }

  private onServerEvent(event: ServerEvent): void {
    const data = event.data ?? {};
    if (event.type === 'server.connected') {
      this.post({ type: 'connection', status: 'ready', detail: 'Connected' });
      // The server replays nothing: re-read what the connection may have missed.
      void this.refreshCommands().catch(() => undefined);
      void this.syncPermissions().catch(() => undefined);
      return;
    }
    // Catalog changes: the provider list, models, agents and commands are
    // rebuilt per location and published when they settle.
    if (event.type === 'provider.updated' || event.type === 'model.updated') {
      void this.refreshCatalog().catch((error: unknown) => this.log.appendLine(`[catalog] refresh failed: ${describe(error)}`));
      return;
    }
    if (event.type === 'agent.updated') {
      void this.refreshCatalog().catch(() => undefined);
      return;
    }
    if (event.type === 'command.updated') {
      void this.refreshCommands().catch(() => undefined);
      return;
    }
    if (event.type === 'credential.updated' || event.type === 'credential.switched' || event.type === 'integration.updated') {
      void this.refreshProviders().catch(() => undefined);
      void this.refreshCatalog().catch(() => undefined);
      // ADDED (parity §9.7 / §9.19): the account list follows the credentials.
      void this.refreshCredentials().catch(() => undefined);
      // A new OpenCode key changes the fallback of the Go card.
      this.usageLimitsInfo = undefined;
      this.onUsageLimitsChanged?.();
      return;
    }

    // ------------------------------------------------------------------
    // ADDED (parity §9.7) — delta events that push a matching message.
    // ------------------------------------------------------------------
    const eventSession = typeof data.sessionID === 'string' ? data.sessionID : undefined;
    switch (event.type) {
      case 'mcp.status.changed':
        void this.refreshMcp().catch(() => undefined);
        return;
      case 'session.model.selected':
      case 'session.agent.selected': {
        if (!eventSession) return;
        void this.refreshSessionInfo(eventSession).then(() => {
          if (eventSession === this.sessionID) {
            this.post({ type: 'state', state: this.decorate(this.state), sessionID: eventSession });
          }
          return this.refreshCatalog();
        }).catch(() => undefined);
        return;
      }
      case 'session.renamed':
      case 'session.archived':
      case 'session.unarchived': {
        if (eventSession) {
          void this.refreshSessionInfo(eventSession).then(() => {
            if (eventSession === this.sessionID) {
              this.post({ type: 'state', state: this.decorate(this.state), sessionID: eventSession });
            }
          }).catch(() => undefined);
        }
        void this.refreshSessions();
        return;
      }
      case 'session.revert.staged':
      case 'session.revert.cleared':
      case 'session.revert.committed': {
        if (!eventSession) return;
        // The staged-revert boundary is server state: re-read it, then re-send
        // `revert` (+ the visible transcript, todos and diff).
        void this.afterRevert(eventSession).catch(() => undefined);
        return;
      }
      case 'session.compaction.started':
        if (eventSession === this.sessionID) {
          this.post({ type: 'connection', status: 'connecting', detail: 'Compacting the session…' });
        }
        return;
      case 'session.compaction.ended':
      case 'session.compaction.failed':
        if (eventSession === this.sessionID) {
          this.post({ type: 'connection', status: 'ready', detail: event.type === 'session.compaction.ended' ? 'Compacted' : 'Compaction failed' });
          void this.refreshContextUsage(eventSession).catch(() => undefined);
        }
        return;
      case 'session.step.failed':
        // ADDED (parity §9.1): a budget-limit failure means the spend changed.
        this.usageLimits.onStepFailed(data);
        return;
      case 'session.execution.succeeded':
        // ADDED (parity §9.1): spend changes with each request (throttled 10 s).
        this.usageLimits.onExecutionSucceeded();
        if (eventSession && eventSession === this.sessionID) {
          void this.refreshContextUsage(eventSession).catch(() => undefined);
        }
        return;
      case 'session.compaction.delta':
      default:
        break;
    }
    if (event.type === 'permission.asked') {
      const request = parsePermissionEvent(data);
      if (request) {
        this.announcePermission(request);
      }
      return;
    }
    if (event.type === 'permission.replied') {
      const id = typeof data.requestID === 'string' ? data.requestID : undefined;
      if (id) {
        this.pendingPermissions.delete(id);
        this.post({ type: 'permission-dismissed', id });
      }
      return;
    }
    if (event.type === 'session.created' || event.type === 'session.deleted') {
      const created = typeof data.sessionID === 'string' ? data.sessionID : undefined;
      if (created && typeof data.parentID === 'string') {
        // A subagent started for the open session: its tools and permissions
        // must reach the parent transcript, so remember the relationship.
        this.sessionInfo.set(created, {
          id: created,
          parentID: data.parentID as string,
          title: typeof data.title === 'string' ? data.title : undefined,
          projectID: '',
          time: { created: 0, updated: 0 },
        } as SessionInfo);
        this.log.appendLine(`[subagent] child session ${created} of ${String(data.parentID)}`);
      }
      if (event.type === 'session.deleted' && created) {
        this.sessionInfo.delete(created);
      }
      if (event.type === 'session.created' && created) {
        void this.decorateChildTools(created);
      }
      void this.refreshSessions();
      return;
    }
    if (event.type === 'session.inbox.enqueued') {
      void this.refreshSessions();
    }
    const watched = new Set([this.sessionID, ...this.history.keys()]);
    const sessionID = typeof data.sessionID === 'string' ? data.sessionID : undefined;
    if (!sessionID || !watched.has(sessionID)) {
      return;
    }
    const current = sessionID === this.sessionID ? this.state : this.history.get(sessionID) ?? emptyState();
    const next = applyEvent(current, sessionID, event);
    if (next === current) {
      return;
    }
    this.history.set(sessionID, next);
    if (sessionID === this.sessionID) {
      this.state = next;
      this.post({ type: 'state', state: this.decorate(next), sessionID });
    }
    if (event.type.startsWith('session.execution.')) {
      void this.refreshSessions();
      // ADDED (parity §9.15): a finished run settles the todo list.
      if (sessionID === this.sessionID) {
        void this.readMessages(sessionID).then(() => this.refreshTodos(sessionID)).catch(() => undefined);
        void this.refreshDiff(this.diffMode).catch(() => undefined);
      }
    }
    // ADDED (parity §9.15): a `todowrite` tool call changes the list mid-run.
    if (event.type === 'session.tool.success' && sessionID === this.sessionID) {
      void this.refreshTodos(sessionID).catch(() => undefined);
    }
  }

  /**
   * Links a subagent tool card to the child session it opened. The link comes
   * from `session.tool.progress` while the child runs, or from the tool's
   * stored metadata once the call completes; the transcript is re-read once so
   * a card whose metadata was truncated still gets its link.
   */
  private async decorateChildTools(childSessionID: string): Promise<void> {
    if (!this.sessionID) {
      return;
    }
    try {
      const client = await this.client();
      const messages = (await client.listMessages(this.sessionID)) as SessionMessage[];
      const hasSubagent = messages.some(
        (message) =>
          message.type === 'assistant' &&
          (message.content ?? []).some((part) => part.type === 'tool' && /^(subagent|task)$/i.test(part.name)),
      );
      if (!hasSubagent) {
        return;
      }
      const state = historyToState(messages);
      const index = this.history.get(this.sessionID) ?? this.state;
      // Keep the live state when it is already streaming; only fill in links.
      const merged = index.status === 'running' ? index : state;
      this.history.set(this.sessionID, merged);
      if (this.sessionID && merged === this.state) {
        this.post({ type: 'state', state: this.decorate(merged), sessionID: this.sessionID });
      }
      this.log.appendLine(`[subagent] child ${childSessionID} visible from ${this.sessionID}`);
    } catch (error) {
      this.log.appendLine(`[subagent] could not refresh child links: ${describe(error)}`);
    }
  }

  dispose(): void {
    this.eventAbort?.abort();
    // ADDED (tunnel): closing the view must not leave an internet-facing tunnel behind; stop it.
    void this.tunnel.dispose().then(() => this.tunnel.stop()).catch(() => undefined);
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

/**
 * Reads the model/agent/provider catalog of the location, waiting for the
 * server to finish booting it. See `CatalogReadiness`: a fresh location answers
 * an empty or partial `/api/model` on the first calls.
 */

/** Human-readable provider label (`opencode-go` → `OpenCode Go`). */
export function providerName(providerID: string): string {
  const known: Record<string, string> = {
    anthropic: 'Anthropic',
    openai: 'OpenAI',
    'opencode-go': 'OpenCode Go',
    openrouter: 'OpenRouter',
    google: 'Google',
    'google-vertex': 'Google Vertex',
    copilot: 'Copilot',
    deepseek: 'DeepSeek',
    mistral: 'Mistral',
    xai: 'xAI',
    zai: 'Z.ai',
    groq: 'Groq',
    together: 'Together',
    ollama: 'Ollama',
  };
  const lower = providerID.toLowerCase();
  if (known[lower]) {
    return known[lower];
  }
  return lower
    .split(/[-_]/)
    .filter((part) => part !== '')
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}
