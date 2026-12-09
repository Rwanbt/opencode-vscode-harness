import * as vscode from 'vscode';
import { historyToState } from './core/eventReducer';
import { OpenCodeClient } from './core/opencodeClient';
import { SessionMessage } from './core/types';

export const SESSION_SCHEME = 'opencode';
export const SESSION_TYPE = 'opencode';

/** Runtime shape of the proposed API we rely on; everything is optional. */
interface ExperimentalChatApi {
  registerChatSessionContentProvider?: (
    scheme: string,
    provider: unknown,
    defaultChatParticipant: vscode.ChatParticipant,
    capabilities?: { supportsInterruptions?: boolean },
  ) => vscode.Disposable;
  createChatSessionItemController?: (chatSessionType: string, refreshHandler: (token: vscode.CancellationToken) => Thenable<void>) => unknown;
}

export interface SessionShared {
  client(): Promise<OpenCodeClient>;
  directory(): string;
  onSessionsChanged: vscode.Event<void>;
}

/**
 * Layer C — experimental `chatSessionsProvider` integration.
 *
 * Surfaces OpenCode sessions as native agent sessions in VS Code's chat
 * sessions UI. The proposed API only exists when the extension is listed in
 * `argv.json` → `"enable-proposed-api"`; in every other launch this whole class
 * resolves to a no-op (`registered === false`) and the extension behaves
 * exactly like the stable build.
 */
export class AgentSessions {
  private controller: unknown;
  private contentProvider: vscode.Disposable | undefined;
  private sessionRefresh: vscode.Disposable | undefined;
  registered = false;
  /** Reason the experimental layer stayed off, for logging / status. */
  skippedReason: string | undefined;

  constructor(
    private readonly shared: SessionShared,
    private readonly log: vscode.OutputChannel,
  ) {}

  static isEnabledBySetting(): boolean {
    return vscode.workspace.getConfiguration('opencode.experimental').get<boolean>('agentSessions', false) === true;
  }

  static hasApi(): boolean {
    const chat = vscode.chat as unknown as ExperimentalChatApi | undefined;
    return typeof chat?.registerChatSessionContentProvider === 'function' && typeof chat?.createChatSessionItemController === 'function';
  }

  /** Registers the provider. Never throws: failures are logged and reported. */
  register(defaultParticipant: vscode.ChatParticipant | undefined): void {
    try {
      if (!AgentSessions.isEnabledBySetting()) {
        this.skippedReason = 'setting opencode.experimental.agentSessions is off';
        return;
      }
      if (!AgentSessions.hasApi()) {
        this.skippedReason = 'chatSessionsProvider proposed API is not enabled (add "rwanbt.opencode-harness" to enable-proposed-api in ~/.vscode/argv.json)';
        this.log.appendLine(`[agentSessions] ${this.skippedReason}`);
        return;
      }
      if (!defaultParticipant) {
        this.skippedReason = 'chat participant opencode.agent is unavailable';
        return;
      }
      const chat = vscode.chat as unknown as ExperimentalChatApi;
      const controller = chat.createChatSessionItemController!(SESSION_TYPE, () => this.refreshItems());
      this.controller = controller;
      this.installNewItemHandler(controller);

      this.contentProvider = chat.registerChatSessionContentProvider!(
        SESSION_SCHEME,
        {
          provideChatSessionContent: (resource: vscode.Uri, _token: vscode.CancellationToken) => this.provideContent(resource),
        },
        defaultParticipant,
        { supportsInterruptions: true },
      );
      this.sessionRefresh = this.shared.onSessionsChanged(() => void this.refreshItems());
      void this.refreshItems();
      this.registered = true;
      this.log.appendLine('[agentSessions] OpenCode chat sessions provider registered.');
    } catch (error) {
      this.registered = false;
      this.skippedReason = error instanceof Error ? error.message : String(error);
      this.log.appendLine(`[agentSessions] registration failed: ${this.skippedReason}`);
    }
  }

  private installNewItemHandler(controller: unknown): void {
    const target = controller as {
      newChatSessionItemHandler?: (context: { request: vscode.ChatRequest }, token: vscode.CancellationToken) => Promise<unknown>;
      items: { add(item: unknown): void };
      createChatSessionItem(resource: vscode.Uri, label: string): unknown;
    };
    target.newChatSessionItemHandler = async (context) => {
      const client = await this.shared.client();
      const config = vscode.workspace.getConfiguration('opencode');
      const firstMessage = context.request.prompt?.slice(0, 80);
      const session = await client.createSession({
        title: firstMessage && firstMessage !== '' ? firstMessage : `OpenCode — ${new Date().toLocaleString()}`,
        agent: config.get<string>('agent', 'build'),
        directory: this.shared.directory(),
      });
      return target.createChatSessionItem(sessionUri(session.id), session.title ?? session.id);
    };
  }

  /** Repopulates the session list from the server. */
  async refreshItems(): Promise<void> {
    const target = this.controller as
      | {
          items: { replace(items: unknown[]): void; size?: number };
          createChatSessionItem(resource: vscode.Uri, label: string): { resource: vscode.Uri; label: string; description?: string | vscode.MarkdownString; status?: number; timing?: { created: number; lastRequestEnded?: number } };
        }
      | undefined;
    if (!target) {
      return;
    }
    try {
      const client = await this.shared.client();
      const sessions = await client.listSessions();
      const directory = this.shared.directory();
      const items = sessions
        .filter((session) => session.parentID === undefined)
        .sort((a, b) => (b.time?.updated ?? 0) - (a.time?.updated ?? 0))
        .slice(0, 100)
        .map((session) => {
          const item = target.createChatSessionItem(sessionUri(session.id), session.title ?? session.id);
          item.description = session.location?.directory === directory ? undefined : session.location?.directory;
          item.timing = { created: session.time?.created ?? 0, lastRequestEnded: session.time?.updated };
          const status = (vscode as unknown as { ChatSessionStatus?: { Completed: number; InProgress: number; Failed: number } }).ChatSessionStatus;
          if (session.model && status) {
            item.status = session.outcome === 'failed' ? status.Failed : status.Completed;
          }
          return item;
        });
      target.items.replace(items);
      this.log.appendLine(`[agentSessions] ${items.length} session(s) listed.`);
    } catch (error) {
      this.log.appendLine(`[agentSessions] refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Builds the history the chat UI renders when a session is opened. */
  async provideContent(resource: vscode.Uri): Promise<unknown> {
    const sessionID = resource.path.replace(/^\/+/, '');
    const client = await this.shared.client();
    const messages = (await client.listMessages(sessionID).catch(() => [])) as SessionMessage[];
    const view = historyToState(messages);
    const history: unknown[] = [];
    for (const message of view.messages) {
      if (message.role === 'user') {
        history.push(new (vscode as unknown as { ChatRequestTurn: new (prompt: string, command: string | undefined, references: unknown[], participant: string) => unknown }).ChatRequestTurn(message.text, undefined, [], SESSION_TYPE));
      } else if (message.role === 'assistant' && message.text) {
        history.push(new (vscode as unknown as { ChatResponseTurn: new (response: unknown[], responseKind: unknown, participant: string, command: unknown) => unknown }).ChatResponseTurn([], { label: 'OpenCode' }, SESSION_TYPE, undefined));
      }
    }
    // The request handler lives on the participant; the session just declares
    // that it is writable and exposes the model/agent options it supports.
    return {
      title: resource.path,
      history,
      requestHandler: async (request: vscode.ChatRequest, _context: vscode.ChatContext, stream: vscode.ChatResponseStream, _token: vscode.CancellationToken) => {
        const client = await this.shared.client();
        await client.prompt(sessionID, { text: request.prompt });
        stream.markdown('_Sent to OpenCode — open the OpenCode sidebar to follow the run._');
      },
    };
  }

  dispose(): void {
    this.sessionRefresh?.dispose();
    this.contentProvider?.dispose();
    const controller = this.controller as { dispose?: () => void } | undefined;
    controller?.dispose?.();
    this.controller = undefined;
    this.registered = false;
  }
}

export function sessionUri(sessionID: string): vscode.Uri {
  return vscode.Uri.from({ scheme: SESSION_SCHEME, path: `/${sessionID}` });
}
