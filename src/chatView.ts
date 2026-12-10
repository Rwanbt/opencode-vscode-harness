import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { dedupeModels, providerLabel, providerRowsOf, selectableModels } from './core/catalog';
import { applyEvent, appendUserMessage, emptyState, historyToState, SessionState, UsageView } from './core/eventReducer';
import { buildAttachments, composeMentionResults, fileItems, matchAgents, mergeAttachments, parseSlashCommand, symbolItems } from './core/mentions';
import { OpenCodeClient } from './core/opencodeClient';
import { attachmentsFromText, describe, parsePermissionEvent, permissionToDTO, parentOf, readCatalog } from './core/viewHost';
import type { PickedPart } from './core/mentions';
import { ProviderEntry, ProvidersService } from './core/providers';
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
import type { HostToWebview, ModelOption, SessionSummary, StateDTO, WebviewToHost } from './webview/protocol';

export interface SharedState {
  client(): Promise<OpenCodeClient>;
  directory(): string;
  serverSummary(): { origin?: string; baseUrl?: string; version?: string };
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

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly shared: SharedState,
    private readonly log: vscode.OutputChannel,
  ) {
    this.subscriptions.push(shared.onDidChangeSession((id) => void this.switchSession(id)));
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
    void vscode.commands.executeCommand('opencode.chatView.focus');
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
      <button id="session-trigger" class="title-button" title="Sessions">
        <span id="session-title" class="title-text">New session</span>
        <span class="chevron" data-icon="chevron"></span>
      </button>
      <div class="header-actions">
        <button id="back-parent" class="icon-btn" title="Back to parent session" data-icon="back" hidden></button>
        <div id="context-ring" class="context-ring" tabindex="0" role="img" aria-label="Context usage"></div>
        <button id="quota-ring" class="quota-ring" title="Subscription quotas" aria-haspopup="dialog"></button>
        <button id="new-session" class="icon-btn" title="New session" data-icon="plus"></button>
      </div>
    </header>
    <main id="messages" class="messages"></main>
    <footer class="dock">
      <div id="banners" class="banners"></div>
      <div class="composer" id="composer">
        <div id="context-chips" class="chips"></div>
        <textarea id="input" rows="1" placeholder="Ask anything…  « / » commands · « @ » files &amp; agents"></textarea>
        <div class="composer-footer">
          <div class="composer-left">
            <button id="agent-trigger" class="pill" title="Agent"><span id="agent-label">Build</span><span class="chevron" data-icon="chevron"></span></button>
            <button id="model-trigger" class="pill ghost" title="Model"><span id="model-label">Default model</span><span class="chevron" data-icon="chevron"></span></button>
          </div>
          <div class="composer-right">
            <button id="add-context" class="icon-btn" title="Add file or context" data-icon="plus"></button>
            <button id="send" class="submit" title="Send (Enter)" data-icon="arrow-up"></button>
          </div>
        </div>
      </div>
      <div id="status" class="status"></div>
    </footer>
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

  /** Posts a message defined outside protocol.ts (quota/accounts). */
  postRaw(message: unknown): void {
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
      switch (message.type) {
        case 'ready': {
          for (const queued of this.queue.splice(0, this.queue.length)) {
            this.post(queued);
          }
          await this.refreshCatalog();
          await Promise.all([this.refreshCommands().catch(() => undefined), this.refreshProviders().catch(() => undefined)]);
          await this.ensureSession();
          await this.refreshSessions();
          void this.openEventStream();
          void this.syncPermissions().then(() => undefined).catch(() => undefined);
          return;
        }
        case 'send':
          await this.send(message.text, message.parts, message.command);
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
          await this.selectModel(message.providerID, message.modelID);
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
      const detail = error instanceof Error ? error.message : String(error);
      this.log.appendLine(`[webview] error: ${detail}`);
      this.post({ type: 'error', message: detail });
    }
  }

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
    const cached = this.history.get(id);
    if (cached) {
      this.state = cached;
      this.post({ type: 'state', state: this.decorate(cached), sessionID: id });
      return;
    }
    await this.loadHistory(id);
  }

  private async loadHistory(sessionID: string): Promise<void> {
    const client = await this.client();
    this.post({ type: 'connection', status: 'connecting', detail: 'Loading session…' });
    const messages = await client.listMessages(sessionID);
    const state = historyToState(messages as SessionMessage[]);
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
    const visibleModels: ModelOption[] = dedupeModels(selectableModels(models, providers)).map((model) => {
      const option: ModelOption = { providerID: model.providerID, modelID: model.id, name: model.name ?? model.id };
      option.providerName = providerLabel(model.providerID, providers);
      const limit = model.limit?.context;
      if (typeof limit === 'number' && Number.isFinite(limit)) {
        option.contextLimit = limit;
        this.modelLimits.set(`${model.providerID}/${model.id}`, limit);
      }
      return option;
    });

    const sessionModel = await this.sessionModel();
    const configured = preferred.includes('/') ? preferred.split('/') : [];
    const candidates = [
      sessionModel,
      configured.length === 2 ? { providerID: configured[0], modelID: configured[1] } : undefined,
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
    const rows = providerRowsOf(visibleModels, providers, integrations);
    this.post({
      type: 'catalog',
      models: visibleModels,
      agents: primaryAgents,
      currentModel: current ? { providerID: current.providerID, modelID: current.modelID } : undefined,
      currentAgent: config.get<string>('agent', 'build'),
      server: this.shared.serverSummary(),
      // Shown even when the model list is empty: a provider that needs a key
      // must be reachable from the picker instead of a blank menu.
      providers: rows,
    });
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
    this.post({ type: 'commands', commands: commands.map((command) => ({ name: command.name, description: command.description })) });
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
  private async send(text: string, parts: PickedPart[] = [], command?: { name: string; args: string }): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === '') {
      return;
    }
    const client = await this.client();
    const sessionID = await this.ensureSession();
    const directory = this.shared.directory();
    const files = this.pendingContext.splice(0, this.pendingContext.length);
    this.post({ type: 'context-pending', files: [] });

    // Only a *known* command goes to the command endpoint: an unknown `/foo`
    // stays a normal prompt so the text reaches the model unchanged.
    const parsed = command ?? parseSlashCommand(trimmed);
    const knownCommand = parsed ? (command ?? this.commands.find((entry) => entry.name === parsed.name)) : undefined;
    const inferred = [...parts, ...attachmentsFromText(trimmed, this.agents, directory)];
    const attachments = mergeAttachments(buildAttachments(inferred, trimmed, directory), files);

    this.state = appendUserMessage(this.state, `local-${Date.now()}`, trimmed);
    this.state = { ...this.state, status: 'running' };
    this.post({ type: 'state', state: this.decorate(this.state), sessionID });
    try {
      if (parsed && knownCommand) {
        this.log.appendLine(`[send] command /${parsed.name} ${parsed.args} (${attachments.files.length} file(s), ${attachments.agents.length} agent(s))`);
        await client.command(sessionID, {
          name: parsed.name,
          text: parsed.args,
          files: attachments.files.length > 0 ? attachments.files : undefined,
          agents: attachments.agents.length > 0 ? attachments.agents : undefined,
        });
      } else {
        await client.prompt(sessionID, {
          text: trimmed,
          files: attachments.files.length > 0 ? attachments.files : undefined,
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

  private async selectModel(providerID: string, modelID: string): Promise<void> {
    const client = await this.client();
    if (this.sessionID) {
      await client.setSessionModel(this.sessionID, { id: modelID, providerID });
    }
    await vscode.workspace.getConfiguration('opencode').update('model', `${providerID}/${modelID}`, vscode.ConfigurationTarget.Global);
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
      return;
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
