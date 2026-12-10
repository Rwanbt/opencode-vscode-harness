import { registerQuotaFeature } from './core/quota';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { AgentSessions } from './agentSessions';
import { ChatParticipant } from './chatParticipant';
import { ChatViewProvider, SharedState } from './chatView';
import { buildDeepLink, discoverService, findDesktopClis, readServiceConfig } from './core/desktopDiscovery';
// ADDED (tunnel): run the CLI so it turns the service's remote access on or off (docs/tunnel.md).
import { runCli } from './core/tunnel';
import { expandPath } from './core/paths';
import { authMethods } from './core/catalog';
import { OpenCodeClient } from './core/opencodeClient';
import { ProviderAuthEvent, ProvidersService } from './core/providers';
import { ServerManager } from './core/serverManager';
import { readCatalog } from './core/viewHost';
import { DiffDocumentProvider } from './core/diffHost';
import { emptyModelState, parseModelState, type ModelState } from './core/modelPrefs';
import { commandRows } from './core/commands';
import { customProvidersOf } from './core/customProviders';
import type { SessionMessage } from './core/types';
import { maybeStartIntegrationRunner } from './integrationRunner';
import { IntegrationInfo, PromptFileAttachment, ProviderInfo } from './core/types';

let manager: ServerManager | undefined;
let view: ChatViewProvider | undefined;
let participant: ChatParticipant | undefined;
let agentSessions: AgentSessions | undefined;
let providers: ProvidersService | undefined;
let log: vscode.OutputChannel | undefined;
let currentSessionID: string | undefined;
const sessionChanged = new vscode.EventEmitter<string | undefined>();
const sessionsChanged = new vscode.EventEmitter<void>();

/** Directory the OpenCode server works in. */
export function workspaceDirectory(): string {
  const folders = vscode.workspace.workspaceFolders;
  if (!folders || folders.length === 0) {
    const uri = vscode.workspace.workspaceFile?.scheme === 'file' ? vscode.workspace.workspaceFile : undefined;
    if (uri) {
      return vscode.Uri.joinPath(uri, '..').fsPath;
    }
    return homedir();
  }
  if (folders.length === 1) {
    return folders[0].uri.fsPath;
  }
  const strategy = vscode.workspace.getConfiguration('opencode').get<string>('multiRootStrategy', 'firstFolder');
  if (strategy === 'workspaceFile' && vscode.workspace.workspaceFile) {
    return vscode.Uri.joinPath(vscode.workspace.workspaceFile, '..').fsPath;
  }
  const active = vscode.window.activeTextEditor?.document.uri;
  if (active?.scheme === 'file') {
    const match = folders.find((folder) => active.fsPath.startsWith(folder.uri.fsPath));
    if (match) {
      return match.uri.fsPath;
    }
  }
  return folders[0].uri.fsPath;
}

let lastClient: OpenCodeClient | undefined;
async function getClient(): Promise<OpenCodeClient> {
  return (lastClient = await getClientInner());
}
async function getClientInner(): Promise<OpenCodeClient> {
  if (!manager) {
    throw new Error('OpenCode server manager is not initialised');
  }
  const server = await manager.ensure(workspaceDirectory());
  return server.client;
}

function directory(): string {
  return workspaceDirectory();
}

/** Context chip from the active editor: selection if present, else the whole file. */
function activeEditorContext(): PromptFileAttachment[] {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.document.uri.scheme !== 'file') {
    return [];
  }
  const file = editor.document.uri.fsPath;
  const name = vscode.workspace.asRelativePath(editor.document.uri);
  const selection = editor.selection;
  if (selection.isEmpty) {
    return [{ uri: file, name }];
  }
  return [
    {
      uri: file,
      name: `${name}:${selection.start.line + 1}-${selection.end.line + 1}`,
      description: `selection lines ${selection.start.line + 1}-${selection.end.line + 1}`,
    },
  ];
}

/** Opens a `opencode://` URL in the desktop app, starting it when needed. */
async function openInDesktop(sessionID: string | undefined): Promise<void> {
  const channel = log;
  if (!sessionID) {
    void vscode.window.showWarningMessage('OpenCode: start a session in the sidebar first.');
    return;
  }
  const state = discoverService();
  const deepLink = buildDeepLink(sessionID, state?.id);
  const configured = vscode.workspace.getConfiguration('opencode');
  const appPath = ServerManager.desktopApp(configured.get<string>('desktopBinaryPath', ''));

  if (!appPath && process.platform !== 'linux') {
    void vscode.window.showWarningMessage(`OpenCode: desktop app not found. Open ${deepLink} manually.`, 'Copy link').then((choice) => {
      if (choice === 'Copy link') {
        void vscode.env.clipboard.writeText(deepLink);
      }
    });
    return;
  }

  if (process.platform === 'linux') {
    // Linux has no OS-level protocol registration for AppImage installs; try
    // xdg-open first (works once the launcher registered the scheme), then fall
    // back to launching the Electron binary with the URL as argv.
    const opened = await runCommand('xdg-open', [deepLink], configured.get<string>('desktopBinaryPath', '')).catch(() => false);
    if (opened) {
      channel?.appendLine(`[desktop] xdg-open ${deepLink}`);
      return;
    }
  } else {
    const opened = await vscode.env.openExternal(vscode.Uri.parse(deepLink));
    if (opened) {
      channel?.appendLine(`[desktop] openExternal ${deepLink}`);
      return;
    }
  }

  if (appPath && existsSync(appPath)) {
    channel?.appendLine(`[desktop] launching ${appPath} ${deepLink}`);
    // `execFile` merges `options` into a `spawn` call but its typings omit the
    // spawn-only flags, so the detach/stdio pair is supplied through a cast.
    const spawnOptions = { detached: true, stdio: 'ignore' } as unknown as Record<string, never>;
    execFile(appPath, [deepLink], spawnOptions, (error: Error | null) => {
      if (error) {
        channel?.appendLine(`[desktop] launch failed: ${error.message}`);
      }
    }).unref();
    return;
  }

  void vscode.env.clipboard.writeText(deepLink);
  void vscode.window.showInformationMessage(`OpenCode: could not launch the desktop app. Deep link copied: ${deepLink}`);
}

function runCommand(command: string, args: string[], cwd: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    execFile(command, args, { cwd: cwd || homedir() }, (error) => resolve(!error));
  });
}

/** Provider picker for the connect/disconnect commands. */
async function pickProvider(entries: ReadonlyArray<{ id: string; name: string; connected: boolean; connections: Array<{ label: string }> }>, integrations: IntegrationInfo[], title: string): Promise<string | undefined> {
  const connectable = new Set(integrations.map((integration) => integration.id));
  const items = entries
    .filter((entry) => connectable.has(entry.id) || entry.connected)
    .map((entry) => ({
      label: entry.name,
      description: entry.connected ? `connected${entry.connections[0] ? ` · ${entry.connections[0].label}` : ''}` : 'not connected',
      providerID: entry.id,
    }));
  const picked = await vscode.window.showQuickPick(items, { title, matchOnDescription: true });
  return picked?.providerID;
}

/**
 * QuickPick equivalent of the sidebar's "Connect provider" dialog: pick a
 * method, fill the form if the method declares one, then run the flow.
 * OAuth opens the browser and reports progress in the output channel.
 */
async function runConnectFlow(client: OpenCodeClient, providerID: string, integrations: IntegrationInfo[], providerDefs: ProviderInfo[]): Promise<void> {
  const provider = providerDefs.find((entry) => entry.id === providerID);
  const integration = integrations.find((entry) => entry.id === provider?.integrationID);
  if (!integration || !providers) {
    void vscode.window.showWarningMessage(`OpenCode: ${provider?.name ?? providerID} has no connectable integration (configured in opencode.json or by a plugin).`);
    return;
  }
  const options = authMethods(integration, 0);
  const methodPick = await vscode.window.showQuickPick(
    options.map((method) => ({ label: method.label, description: method.kind, method })),
    { title: `Connect ${integration.name}` },
  );
  if (!methodPick) {
    return;
  }
  const method = methodPick.method;
  const answer: Record<string, string | number | boolean | string[]> = {};
  for (const field of method.fields.filter((entry) => !entry.hidden)) {
    const values = field.options && field.options.length > 0 ? field.options.map((option) => option.value) : undefined;
    const value = await vscode.window.showInputBox({
      title: field.title ?? field.key,
      prompt: field.description,
      placeHolder: field.placeholder,
      value: typeof field.default === 'string' ? field.default : undefined,
      ignoreFocusOut: true,
      validateInput: (input) => {
        if (field.required && input.trim() === '') {
          return `${field.title ?? field.key} is required`;
        }
        if (field.pattern && input !== '' && !new RegExp(field.pattern).test(input)) {
          return `Does not match ${field.pattern}`;
        }
        if (values && input !== '' && !values.includes(input)) {
          return `Choose one of: ${values.join(', ')}`;
        }
        return undefined;
      },
    });
    if (value === undefined) {
      return;
    }
    answer[field.key] = value;
  }
  try {
    const result = await providers.connect(client, { providerID, method: method.id, answer: Object.keys(answer).length > 0 ? answer : undefined });
    view?.notifyServerReplaced();
    if (result.status === 'connected') {
      void vscode.window.showInformationMessage(`OpenCode: ${integration.name} connected.`);
      return;
    }
    if (result.attemptID && (method.kind === 'oauth')) {
      const code = await vscode.window.showInputBox({
        title: `Sign in to ${integration.name}`,
        prompt: 'Paste the code shown by the provider (or press Enter if the browser completed the sign-in)',
        ignoreFocusOut: true,
      });
      if (code && code.trim() !== '') {
        await providers.submitCode(client, integration.id, result.attemptID, code);
        view?.notifyServerReplaced();
      }
    }
  } catch (error) {
    void vscode.window.showErrorMessage(`OpenCode: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** `globalState` key of the persisted `ModelState` (parity §9.6). */
export const MODEL_STATE_KEY = 'opencode.modelState';

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  log = vscode.window.createOutputChannel('OpenCode');
  const channel = log;
  context.subscriptions.push(channel);

  const desktopClis = findDesktopClis();
  channel.appendLine(`[activate] OpenCode extension on ${process.platform}; workspace directory ${workspaceDirectory()}`);
  channel.appendLine(`[activate] desktop CLI candidates: ${desktopClis.map((install) => `${install.version} (${install.cliPath})`).join(', ') || 'none'}`);

  manager = new ServerManager(channel, {
    log: (message) => channel.appendLine(`[server] ${message}`),
    onServerLost: () => {
      channel.appendLine('[server] connection lost; the next request re-resolves the server.');
      view?.notifyServerReplaced();
    },
  });
  context.subscriptions.push({ dispose: () => manager?.dispose() });

  // Provider connections: the service is shared by the sidebar and the
  // commands so QuickPick flows and webview flows see the same state.
  providers = new ProvidersService({
    log: (message) => channel.appendLine(`[providers] ${message}`),
    openExternal: (url) => Promise.resolve(vscode.env.openExternal(vscode.Uri.parse(url))),
    promptInput: async (options) => vscode.window.showInputBox({ ...options, ignoreFocusOut: true }),
    copyToClipboard: async (text) => {
      await vscode.env.clipboard.writeText(text);
      void vscode.window.showInformationMessage(`OpenCode: sign-in URL copied to the clipboard. ${text}`);
    },
    onChanged: () => {
      channel.appendLine('[providers] catalog changed; refreshing surfaces.');
      view?.notifyServerReplaced();
    },
    onAuth: (event: ProviderAuthEvent) => view?.showAuthEvent(event),
  });

  // ADDED (parity §9.6): the desktop's `ModelState` (favorites, recent,
  // visibility, variants) lives in `globalState`, like `opencode.global.dat:model`.
  const modelState: ModelState = parseModelState(context.globalState.get(MODEL_STATE_KEY)) ?? emptyModelState();
  // ADDED (parity §9.16): the virtual documents behind `open-diff`.
  const diffs = new DiffDocumentProvider();
  context.subscriptions.push(
    diffs,
    vscode.workspace.registerTextDocumentContentProvider(DiffDocumentProvider.scheme, diffs),
  );
  // ADDED (parity): transcripts of every session this window has read.
  const transcripts = new Map<string, SessionMessage[]>();

  const shared: SharedState = {
    client: getClient,
    directory,
    providers,
    modelState,
    saveModelState: async (state) => {
      Object.assign(modelState, state);
      await context.globalState.update(MODEL_STATE_KEY, state);
    },
    diffs,
    transcripts,
    serverSummary: () => ({
      origin: manager?.current?.origin,
      baseUrl: manager?.current?.baseUrl,
      version: manager?.current?.version,
      // ADDED (tunnel): the host's own server credential; it is never posted to the webview or logged.
      password: manager?.current?.password,
    }),
    // ADDED (tunnel): the CLI that owns the background service's settings (`opencode service set remote`),
    // preferring the one bundled with OpenCode Desktop, else `opencode.binaryPath`, else `opencode` on PATH.
    cliPath: () => {
      const configured = vscode.workspace.getConfiguration('opencode').get<string>('binaryPath', '').trim();
      if (configured !== '') return expandPath(configured, homedir());
      const desktop = findDesktopClis()[0];
      return desktop && existsSync(desktop.cliPath) ? desktop.cliPath : 'opencode';
    },
    runCli: (cli, args, timeoutMs) => runCli(cli, args, timeoutMs),
    // ADDED (tunnel): a spawned `serve` reads the service configuration once, at startup, so the server the
    // extension talks to has to be opened again after the CLI changed `remote`.
    restartServer: async () => {
      if (!manager) return;
      const server = await manager.restart(directory());
      channel.appendLine(`[server] restarted after a tunnel change: ${server.baseUrl} (${server.origin})`);
      view?.notifyServerReplaced();
    },
    sessionID: () => currentSessionID,
    setSessionID: (id) => {
      currentSessionID = id;
      sessionChanged.fire(id);
    },
    onDidChangeSession: sessionChanged.event,
    onSessionCreated: () => sessionsChanged.fire(),
  };

  /** Focuses whichever chat view this VS Code build actually shows. */
  const focusChat = async (): Promise<void> => {
    for (const id of [ChatViewProvider.viewType, ChatViewProvider.fallbackViewType]) {
      try {
        await vscode.commands.executeCommand(`${id}.focus`);
        return;
      } catch {
        // The command only exists when that container is contributed and shown.
      }
    }
  };
  view = new ChatViewProvider(context.extensionUri, shared, channel);
  // Fallback container for builds without a secondary sidebar: a distinct view
  // id and a distinct provider (VS Code rejects duplicate view ids).
  const fallbackView = new ChatViewProvider(context.extensionUri, shared, channel, ChatViewProvider.fallbackViewType);
  {
    const chatView = view;
    const quota = registerQuotaFeature(context, (message) => chatView.postRaw(message), () => chatView.activeModel, {
      credentialApi: () => {
        void getClient().catch(() => undefined);
        return lastClient as never;
      },
      // ADDED (parity §9.1): the Go card and the Console budgets come from the
      // server endpoint when it has them; §9.2 supplies the key otherwise.
      usageLimitsApi: () => chatView.usageLimitsProvider(),
      goKeyApi: async () => (await getClient()).opencodeGoKey().catch(() => undefined),
      // ADDED (multi-account): one quota card per OpenCode credential, each
      // measured with its own key (cards `opencode-go:<credentialID>`).
      accountsApi: async () =>
        (await getClient())
          .listOpencodeAccounts()
          .then((accounts) => accounts.map(({ credentialID, integrationID, label, active, key }) => ({ credentialID, integrationID, label, active, key })))
          .catch(() => []),
    });
    chatView.extraHandler = (message) => quota.handle(message as never);
    chatView.onUsageLimitsChanged = () => quota.refresh();
    // ADDED (multi-account): after `credential-activate` (or a rename/remove)
    // the chat view asks for a fresh snapshot with the new active flags and the
    // re-keyed cards, instead of showing the previous account's numbers.
    chatView.onAccountsChanged = () => quota.invalidateAccounts();
    context.subscriptions.push({ dispose: () => quota.dispose() });
  }
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, view, { webviewOptions: { retainContextWhenHidden: true } }),
    vscode.window.registerWebviewViewProvider(ChatViewProvider.fallbackViewType, fallbackView, { webviewOptions: { retainContextWhenHidden: true } }),
    fallbackView,
    view,
    sessionChanged,
    sessionsChanged,
  );

  participant = new ChatParticipant(
    {
      client: getClient,
      directory,
      commandNames: async () => {
        const client = await getClient();
        const commands = await client.listCommands().catch(() => []);
        return commands.map((command) => command.name);
      },
    },
    channel,
  );
  participant.register();

  agentSessions = new AgentSessions(
    {
      client: getClient,
      directory,
      onSessionsChanged: sessionsChanged.event,
    },
    channel,
  );
  context.subscriptions.push(agentSessions);

  // Start the connection eagerly so the first chat message is instant, but never
  // block activation on it.
  void manager.ensure(directory()).catch((error: unknown) => {
    channel.appendLine(`[server] initial connection failed: ${error instanceof Error ? error.message : String(error)}`);
  });

  context.subscriptions.push(
    vscode.commands.registerCommand('opencode.newSession', async () => {
      const client = await getClient();
      const config = vscode.workspace.getConfiguration('opencode');
      const session = await client.createSession({
        title: `VS Code — ${new Date().toLocaleString()}`,
        agent: config.get<string>('agent', 'build'),
        directory: directory(),
      });
      currentSessionID = session.id;
      sessionChanged.fire(session.id);
      sessionsChanged.fire();
      view?.reveal();
      return session.id;
    }),
    vscode.commands.registerCommand('opencode.focus', async () => focusChat()),
    vscode.commands.registerCommand('opencode.addSelection', async () => {
      const files = activeEditorContext();
      if (files.length === 0) {
        void vscode.window.showInformationMessage('OpenCode: open a file to add it as context.');
        return;
      }
      await focusChat();
      view?.addContext(files);
    }),
    vscode.commands.registerCommand('opencode.restartServer', async () => {
      const server = await manager!.restart(directory());
      channel.appendLine(`[server] restarted: ${server.baseUrl} (${server.origin})`);
      view?.notifyServerReplaced();
      void vscode.window.showInformationMessage(`OpenCode: connected to ${server.baseUrl} (${server.origin}).`);
    }),
    // ADDED (context inspector §12): reveals the chat and asks it for the context of the open session. It
    // goes through `focusChat()`, so it works on whichever container this build shows (secondary sidebar or
    // the activity-bar fallback).
    vscode.commands.registerCommand('opencode.inspectContext', async () => {
      await focusChat();
      return view!.inspectContext(currentSessionID);
    }),
    vscode.commands.registerCommand('opencode.openInDesktop', () => openInDesktop(currentSessionID)),
    vscode.commands.registerCommand('opencode.showLogs', () => channel.show(true)),
    vscode.commands.registerCommand('opencode.connectProvider', async (providerID?: string) => {
      const client = await getClient();
      const snapshot = await providers!.snapshot(client);
      const chosen = providerID ?? (await pickProvider(snapshot.entries, snapshot.integrations, 'Connect a provider'));
      if (!chosen) {
        return;
      }
      await runConnectFlow(client, chosen, snapshot.integrations, snapshot.providers);
    }),
    vscode.commands.registerCommand('opencode.disconnectProvider', async (providerID?: string) => {
      const client = await getClient();
      const snapshot = await providers!.snapshot(client);
      const chosen = providerID ?? (await pickProvider(snapshot.entries, snapshot.integrations, 'Disconnect a provider'));
      if (!chosen) {
        return;
      }
      const removed = await providers!.disconnect(client, chosen);
      view?.notifyServerReplaced();
      void vscode.window.showInformationMessage(`OpenCode: ${removed} credential(s) removed for ${chosen}.`);
    }),
    vscode.commands.registerCommand('opencode._test.providers', async () => {
      const client = await getClient();
      const snapshot = await providers!.snapshot(client);
      // Probe with the same polled read the panel uses.
      const catalog = await readCatalog(client);
      const models = catalog.models;
      const counts: Record<string, number> = {};
      for (const model of models) {
        counts[model.providerID] = (counts[model.providerID] ?? 0) + 1;
      }
      return {
        server: manager?.current?.baseUrl,
        providers: snapshot.entries.map((entry) => ({ id: entry.id, name: entry.name, connected: entry.connected, methods: entry.methods.map((method) => `${method.kind}:${method.id}`), credentials: entry.connections.length })),
        providerDefs: snapshot.providers.length,
        integrations: snapshot.integrations.length,
        models: models.length,
        modelsByProvider: counts,
      };
    }),
    vscode.commands.registerCommand('opencode._test.commands', async () => {
      const client = await getClient();
      return client.listCommands();
    }),
    vscode.commands.registerCommand('opencode._test.mention', async (query: string) => {
      const client = await getClient();
      const [files, agents] = await Promise.all([client.findFiles(query, { limit: 10 }).catch(() => []), client.listAgents().catch(() => [])]);
      return { files, agents: agents.map((agent) => ({ id: agent.id, mode: agent.mode })) };
    }),
    vscode.commands.registerCommand('opencode._test.runCommand', async (sessionID: string, name: string, args = '') => {
      const client = await getClient();
      await client.command(sessionID, { name, text: args });
      return { sessionID, name };
    }),
    vscode.commands.registerCommand('opencode.selectModel', async () => {
      const client = await getClient();
      const models = (await client.listModels()).filter((model) => model.enabled !== false);
      if (models.length === 0) {
        void vscode.window.showInformationMessage('OpenCode: the server reports no enabled models yet.');
        return;
      }
      const picked = await vscode.window.showQuickPick(
        models.map((model) => ({ label: model.name, description: `${model.providerID}/${model.id}`, providerID: model.providerID, modelID: model.id })),
        { title: 'OpenCode model' },
      );
      if (!picked) {
        return;
      }
      if (currentSessionID) {
        await client.setSessionModel(currentSessionID, { id: picked.modelID, providerID: picked.providerID });
      }
      await vscode.workspace.getConfiguration('opencode').update('model', `${picked.providerID}/${picked.modelID}`, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`OpenCode: model set to ${picked.label}.`);
    }),
    vscode.commands.registerCommand('opencode.selectAgent', async () => {
      const client = await getClient();
      const agents = (await client.listAgents()).filter((agent) => !agent.hidden && agent.mode !== 'subagent');
      const options = agents.length > 0 ? agents.map((agent) => agent.id) : ['build', 'plan'];
      const picked = await vscode.window.showQuickPick(options, { title: 'OpenCode agent' });
      if (!picked) {
        return;
      }
      if (currentSessionID) {
        await client.setSessionAgent(currentSessionID, picked);
      }
      await vscode.workspace.getConfiguration('opencode').update('agent', picked, vscode.ConfigurationTarget.Global);
      void vscode.window.showInformationMessage(`OpenCode: agent set to ${picked}.`);
    }),
    // ADDED (parity): the client-command list the composer mixes with the
    // server's (`kind: 'server' | 'client'`, §9.13).
    vscode.commands.registerCommand('opencode._test.parity', async () => {
      const client = await getClient();
      const [commands, credentials, mcp, config, usageLimits, models] = await Promise.all([
        client.listCommands().catch(() => []),
        client.listCredentials().catch(() => []),
        client.listMcp().catch(() => []),
        client.listConfig().catch(() => []),
        client.usageLimits().catch(() => null),
        client.listModels().catch(() => []),
      ]);
      const goKey = await client.opencodeGoKey().catch(() => undefined);
      // ADDED (multi-account): the switcher rows, without the keys they carry.
      const accounts = (await client.listOpencodeAccounts().catch(() => [])).map(({ credentialID, integrationID, label, active }) => ({
        credentialID,
        integrationID,
        label,
        active,
      }));
      return {
        commands: commandRows(commands).map((row) => ({ name: row.name, kind: row.kind, action: row.action })),
        credentials,
        accounts,
        // Whether a Go key is reachable, never the key itself.
        hasGoKey: goKey !== undefined && goKey !== '',
        mcp,
        customProviders: customProvidersOf(config),
        configDocuments: config.filter((entry) => entry.type === 'document').map((entry) => ({ path: (entry as { path?: string }).path })),
        usageLimits,
        models: models.length,
        modelsWithVariants: models.filter((model) => (model.variants ?? []).length > 0).length,
        sampleVariants: models
          .filter((model) => (model.variants ?? []).length > 0)
          .slice(0, 3)
          .map((model) => ({ key: `${model.providerID}/${model.id}`, variants: (model.variants ?? []).map((variant) => variant.id) })),
        modelState: shared.modelState,
      };
    }),
    // ADDED (parity): the quota snapshot the webview receives (values redacted
    // upstream; the collector never logs a key).
    vscode.commands.registerCommand('opencode._test.quota', async () => {
      const chatView = view;
      return chatView ? chatView.lastQuota : undefined;
    }),
    // Exposed for the integration test suite; not documented user surface.
    vscode.commands.registerCommand('opencode._test.status', async () => ({
      server: manager?.current
        ? {
            origin: manager.current.origin,
            baseUrl: manager.current.baseUrl,
            version: manager.current.version,
            pid: manager.current.pid,
            owned: manager.current.owned,
          }
        : undefined,
      sessionID: currentSessionID,
      agentSessions: { registered: agentSessions?.registered ?? false, reason: agentSessions?.skippedReason },
      chatApi: typeof (vscode.chat as unknown as { registerChatSessionContentProvider?: unknown })?.registerChatSessionContentProvider === 'function',
      // The password itself is never reported: only whether it was found.
      desktop: { serviceState: discoverService() ? { url: discoverService()!.url, pid: discoverService()!.pid } : undefined, clis: findDesktopClis().length, serviceConfig: readServiceConfig()?.password !== undefined },
    })),
    // ADDED (tunnel): the "Connect your phone" state the webview would receive. Read-only: it never
    // starts or stops remote access, so the integration suite can check the wire shape offline.
    vscode.commands.registerCommand('opencode._test.tunnel', async () => view?.lastTunnel ?? { status: 'off' }),
    // ADDED (context inspector §12): one `context-inspect` read for a session id (`'current'` = the open
    // session), so the integration suite can check the wire shape the panel consumes.
    vscode.commands.registerCommand('opencode._test.context', async (sessionID?: string) => {
      const id = !sessionID || sessionID === 'current' ? currentSessionID : sessionID;
      if (!id) {
        return undefined;
      }
      return view!.inspectContext(id);
    }),
    // ADDED (code blocks §13): drives the same bridge the chat's code blocks use (`code-hover`,
    // `code-diagnostics`, `open-location`), so the suite can check the real language servers.
    vscode.commands.registerCommand('opencode._test.lsp', async (request: { kind: 'hover' | 'diagnostics'; path: string; line?: number; character?: number; text?: string } | undefined) => {
      const bridge = view!.lsp;
      if (request?.kind === 'hover') {
        return bridge.hover({ requestId: 'test', path: request.path, line: request.line ?? 0, character: request.character ?? 0, text: request.text });
      }
      return bridge.diagnostics({ paths: request?.path ? [request.path] : [] });
    }),
    vscode.commands.registerCommand('opencode._test.models', async () => {
      const client = await getClient();
      return client.listModels();
    }),
    // CHANGED (integration check): the probe now reports everything the check needs to tell a real reply
    // from an empty one — the text streamed over `/api/event`, the assistant text and errors of the stored
    // transcript, whether the run ended — instead of a bare `streamed` string that could be `""` while the
    // model had in fact answered (the deltas were observed from a flush the probe no longer waits on, and
    // the transcript's `text` was never read for assistant messages, whose parts live in `content`).
    vscode.commands.registerCommand('opencode._test.probe', async (text: string) => {
      const client = await getClient();
      const session = await client.createSession({ title: 'opencode-harness selftest', directory: directory(), agent: 'build' });
      const deltas: string[] = [];
      let ended = false;
      const controller = new AbortController();
      const stream = client
        .subscribe((event) => {
          if (event.data?.sessionID !== session.id) {
            return;
          }
          if (event.type === 'session.text.delta' && typeof event.data?.delta === 'string') {
            deltas.push(event.data.delta);
          }
          if (event.type.startsWith('session.execution.')) {
            ended = true;
            controller.abort();
          }
        }, controller.signal)
        .catch(() => undefined);
      await client.prompt(session.id, { text });
      await Promise.race([stream, new Promise((resolve) => setTimeout(resolve, 90000))]);
      controller.abort();
      // The transcript settles — and the server persists the assistant's parts — a moment after the run
      // event, so read it until an assistant message with text appears (bounded, never an empty pass).
      const collect = async (): Promise<Array<{ type: string; text: string; error?: string }>> => {
        const history = (await client.listMessages(session.id)) as unknown as Array<Record<string, any>>;
        return history.map((message) => {
          const content = Array.isArray(message.content) ? (message.content as Array<Record<string, any>>) : [];
          const text = [
            typeof message.text === 'string' ? message.text : '',
            ...content.filter((part) => part?.type === 'text' && typeof part.text === 'string').map((part) => String(part.text)),
          ]
            .filter((piece) => piece !== '')
            .join('\n');
          return {
            type: String(message.type ?? ''),
            text,
            ...(message.error ? { error: JSON.stringify(message.error).slice(0, 300) } : {}),
          };
        });
      };
      const answered = (rows: Array<{ type: string; text: string }>): boolean => rows.some((row) => row.type === 'assistant' && row.text.trim() !== '');
      let rows = await collect();
      for (let attempt = 0; attempt < 20 && !answered(rows); attempt += 1) {
        await new Promise((resolve) => setTimeout(resolve, 500));
        rows = await collect();
      }
      return {
        sessionID: session.id,
        streamed: deltas.join(''),
        messages: rows,
        ended,
      };
    }),
  );

  // Layer C is optional and must never break activation.
  try {
    agentSessions.register(participant.participant);
  } catch (error) {
    channel.appendLine(`[agentSessions] skipped: ${error instanceof Error ? error.message : String(error)}`);
  }

  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('opencode.experimental.agentSessions')) {
        void vscode.window.showInformationMessage('OpenCode: reload the window to apply the agent-sessions setting.');
      }
    }),
  );

  channel.appendLine('[activate] ready.');

  // No-op unless the integration runner asked for a self-test launch.
  maybeStartIntegrationRunner();
}

export function deactivate(): void {
  log?.appendLine('[deactivate] stopping OpenCode server connection');
  // ADDED (tunnel): never leave an internet-facing tunnel running after the window closes.
  view?.dispose();
  view = undefined;
  manager?.dispose();
  manager = undefined;
  participant?.dispose();
  participant = undefined;
  agentSessions?.dispose();
  agentSessions = undefined;
  sessionChanged.dispose();
  sessionsChanged.dispose();
}
