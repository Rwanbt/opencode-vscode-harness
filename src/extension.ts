import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import { AgentSessions } from './agentSessions';
import { ChatParticipant } from './chatParticipant';
import { ChatViewProvider, SharedState } from './chatView';
import { buildDeepLink, discoverService, findDesktopClis, readServiceConfig } from './core/desktopDiscovery';
import { OpenCodeClient } from './core/opencodeClient';
import { ServerManager } from './core/serverManager';
import { maybeStartIntegrationRunner } from './integrationRunner';
import { PromptFileAttachment } from './core/types';

let manager: ServerManager | undefined;
let view: ChatViewProvider | undefined;
let participant: ChatParticipant | undefined;
let agentSessions: AgentSessions | undefined;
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

async function getClient(): Promise<OpenCodeClient> {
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

  const shared: SharedState = {
    client: getClient,
    directory,
    serverSummary: () => ({
      origin: manager?.current?.origin,
      baseUrl: manager?.current?.baseUrl,
      version: manager?.current?.version,
    }),
    sessionID: () => currentSessionID,
    setSessionID: (id) => {
      currentSessionID = id;
      sessionChanged.fire(id);
    },
    onDidChangeSession: sessionChanged.event,
    onSessionCreated: () => sessionsChanged.fire(),
  };

  view = new ChatViewProvider(context.extensionUri, shared, channel);
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(ChatViewProvider.viewType, view, { webviewOptions: { retainContextWhenHidden: true } }),
    view,
    sessionChanged,
    sessionsChanged,
  );

  participant = new ChatParticipant({ client: getClient, directory }, channel);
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
    vscode.commands.registerCommand('opencode.focus', async () => {
      await vscode.commands.executeCommand('opencode.chatView.focus');
    }),
    vscode.commands.registerCommand('opencode.addSelection', async () => {
      const files = activeEditorContext();
      if (files.length === 0) {
        void vscode.window.showInformationMessage('OpenCode: open a file to add it as context.');
        return;
      }
      await vscode.commands.executeCommand('opencode.chatView.focus');
      view?.addContext(files);
    }),
    vscode.commands.registerCommand('opencode.restartServer', async () => {
      const server = await manager!.restart(directory());
      channel.appendLine(`[server] restarted: ${server.baseUrl} (${server.origin})`);
      view?.notifyServerReplaced();
      void vscode.window.showInformationMessage(`OpenCode: connected to ${server.baseUrl} (${server.origin}).`);
    }),
    vscode.commands.registerCommand('opencode.openInDesktop', () => openInDesktop(currentSessionID)),
    vscode.commands.registerCommand('opencode.showLogs', () => channel.show(true)),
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
    vscode.commands.registerCommand('opencode._test.models', async () => {
      const client = await getClient();
      return client.listModels();
    }),
    vscode.commands.registerCommand('opencode._test.probe', async (text: string) => {
      const client = await getClient();
      const session = await client.createSession({ title: 'opencode-harness selftest', directory: directory(), agent: 'build' });
      const messages: string[] = [];
      const controller = new AbortController();
      const stream = client
        .subscribe((event) => {
          if (event.data?.sessionID !== session.id) {
            return;
          }
          if (event.type === 'session.text.delta' && typeof event.data?.delta === 'string') {
            messages.push(event.data.delta);
          }
          if (event.type.startsWith('session.execution.')) {
            controller.abort();
          }
        }, controller.signal)
        .catch(() => undefined);
      await client.prompt(session.id, { text });
      await Promise.race([stream, new Promise((resolve) => setTimeout(resolve, 60000))]);
      controller.abort();
      const history = await client.listMessages(session.id);
      return {
        sessionID: session.id,
        streamed: messages.join(''),
        messages: history.map((message) => ({ type: message.type, text: (message as { text?: string }).text ?? '' })),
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
  manager?.dispose();
  manager = undefined;
  view?.dispose();
  view = undefined;
  participant?.dispose();
  participant = undefined;
  agentSessions?.dispose();
  agentSessions = undefined;
  sessionChanged.dispose();
  sessionsChanged.dispose();
}
