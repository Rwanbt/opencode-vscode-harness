import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import { applyEvent, appendUserMessage, emptyState, historyToState, SessionState, UsageView } from './core/eventReducer';
import { OpenCodeClient } from './core/opencodeClient';
import { AgentInfo, ModelInfo, PromptFileAttachment, ServerEvent, SessionInfo, SessionMessage } from './core/types';
import type { HostToWebview, ModelOption, SessionSummary, StateDTO, WebviewToHost } from './webview/protocol';

export interface SharedState {
  client(): Promise<OpenCodeClient>;
  directory(): string;
  serverSummary(): { origin?: string; baseUrl?: string; version?: string };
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
        <div id="context-ring" class="context-ring" tabindex="0" role="img" aria-label="Context usage"></div>
        <button id="new-session" class="icon-btn" title="New session" data-icon="plus"></button>
      </div>
    </header>
    <main id="messages" class="messages"></main>
    <footer class="dock">
      <div class="composer" id="composer">
        <div id="context-chips" class="chips"></div>
        <textarea id="input" rows="1" placeholder="Ask anything…  « @ » for context"></textarea>
        <div class="composer-footer">
          <div class="composer-left">
            <button id="agent-trigger" class="pill" title="Agent"><span id="agent-label">Build</span><span class="chevron" data-icon="chevron"></span></button>
            <button id="model-trigger" class="pill ghost" title="Model"><span id="model-label">Default model</span><span class="chevron" data-icon="chevron"></span></button>
          </div>
          <div class="composer-right">
            <button id="add-context" class="icon-btn" title="Add current file or selection" data-icon="at"></button>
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

  private post(message: HostToWebview): void {
    if (!this.view) {
      this.queue.push(message);
      return;
    }
    void this.view.webview.postMessage(message);
  }

  private async handleMessage(message: WebviewToHost): Promise<void> {
    try {
      switch (message.type) {
        case 'ready': {
          for (const queued of this.queue.splice(0, this.queue.length)) {
            this.post(queued);
          }
          await this.refreshCatalog();
          await this.ensureSession();
          await this.refreshSessions();
          void this.openEventStream();
          return;
        }
        case 'send':
          await this.send(message.text);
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

  private async refreshCatalog(): Promise<void> {
    const client = await this.client();
    const [models, agents] = await Promise.all([client.listModels().catch(() => [] as ModelInfo[]), client.listAgents().catch(() => [] as AgentInfo[])]);
    const config = vscode.workspace.getConfiguration('opencode');
    const preferred = config.get<string>('model', '');
    const visibleModels: ModelOption[] = models
      .filter((model) => model.enabled !== false)
      .map((model) => {
        const option: ModelOption = { providerID: model.providerID, modelID: model.id, name: model.name ?? model.id };
        const provider = model.providerID;
        if (provider) {
          option.providerName = providerName(provider);
        }
        const limit = model.limit?.context;
        if (typeof limit === 'number' && Number.isFinite(limit)) {
          option.contextLimit = limit;
          this.modelLimits.set(`${model.providerID}/${model.id}`, limit);
        }
        return option;
      });

    const configured = preferred.includes('/') ? preferred.split('/') : [];
    const current = configured.length === 2 ? { providerID: configured[0], modelID: configured[1] } : visibleModels[0];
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
    this.post({
      type: 'catalog',
      models: visibleModels,
      agents: primaryAgents,
      currentModel: current ? { providerID: current.providerID, modelID: current.modelID } : undefined,
      currentAgent: config.get<string>('agent', 'build'),
      server: this.shared.serverSummary(),
    });
  }

  private async send(text: string): Promise<void> {
    const trimmed = text.trim();
    if (trimmed === '') {
      return;
    }
    const client = await this.client();
    const sessionID = await this.ensureSession();
    const files = this.pendingContext.splice(0, this.pendingContext.length);
    this.post({ type: 'context-pending', files: [] });
    this.state = appendUserMessage(this.state, `local-${Date.now()}`, trimmed);
    this.state = { ...this.state, status: 'running' };
    this.post({ type: 'state', state: this.decorate(this.state), sessionID });
    await client.prompt(sessionID, { text: trimmed, files: files.length > 0 ? files : undefined, delivery: 'steer' });
    void this.openEventStream();
    await this.refreshSessions();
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
    if (event.type === 'server.connected') {
      this.post({ type: 'connection', status: 'ready', detail: 'Connected' });
      return;
    }
    if (event.type === 'session.inbox.enqueued') {
      void this.refreshSessions();
    }
    const watched = new Set([this.sessionID, ...this.history.keys()]);
    const data = event.data ?? {};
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

  dispose(): void {
    this.eventAbort?.abort();
    for (const subscription of this.subscriptions) {
      subscription.dispose();
    }
  }
}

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
