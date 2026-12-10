import * as vscode from 'vscode';
import { applyEvent, emptyState, historyToState, MessageView, SessionState } from './core/eventReducer';
import { OpenCodeClient } from './core/opencodeClient';
import { parseSlashCommand } from './core/mentions';
import { PromptFileAttachment, ServerEvent, SessionMessage } from './core/types';

export interface ChatShared {
  client(): Promise<OpenCodeClient>;
  directory(): string;
  /** Slash commands of the location, so `/review …` is sent as a command. */
  commandNames?: (threadKey: string) => Promise<string[]>;
}

/** `request.prompt` starting with a known command → that command and its args. */
export function knownSlashCommand(prompt: string, names: readonly string[]): { name: string; args: string } | undefined {
  const parsed = parseSlashCommand(prompt);
  if (!parsed || !names.includes(parsed.name)) {
    return undefined;
  }
  return parsed;
}

interface ThreadState {
  sessionID: string;
  state: SessionState;
}

/**
 * Layer B — a stable-API chat participant so `/opencode` and `@opencode` work in
 * the Copilot Chat / agent-mode panel.
 *
 * One OpenCode session is kept per VS Code chat thread (`request.sessionId`),
 * so follow-up turns stay in the same agent context. Cancellation interrupts
 * the running turn on the server.
 */
export class ChatParticipant {
  private readonly participants: vscode.Disposable[] = [];
  /** The registered participant, needed by the experimental chat-sessions API. */
  participant: vscode.ChatParticipant | undefined;
  private readonly threads = new Map<string, ThreadState>();
  /** Threads whose next turn must use a specific agent (/plan, /build). */
  private readonly pendingAgent = new Map<string, string>();

  constructor(
    private readonly shared: ChatShared,
    private readonly log: vscode.OutputChannel,
  ) {}

  register(): void {
    const api = vscode.chat;
    if (!api || typeof api.createChatParticipant !== 'function') {
      this.log.appendLine('[chat] Chat participants are not available in this VS Code build.');
      return;
    }
    const participant = api.createChatParticipant('opencode.agent', (request, context, stream, token) => this.handleRequest(request, context, stream, token));
    participant.iconPath = new vscode.ThemeIcon('terminal');
    // Slash commands declared here show up in the chat picker; any other
    // `/name` still works because `handleRequest` sends it as a command when
    // the server knows it (see `knownSlashCommand`).
    const commandApi = participant as unknown as { commandList?: Array<{ name: string; description: string }> };
    commandApi.commandList = [
      { name: 'new', description: 'Start a fresh OpenCode session for this chat thread' },
      { name: 'plan', description: 'Run the next request with the OpenCode plan agent (read-only)' },
      { name: 'build', description: 'Run the next request with the OpenCode build agent' },
      { name: 'commands', description: 'List the OpenCode slash commands available in this workspace' },
    ];
    this.participant = participant;
    this.participants.push(participant);
  }

  private async handleRequest(request: vscode.ChatRequest, context: vscode.ChatContext, stream: vscode.ChatResponseStream, token: vscode.CancellationToken): Promise<void> {
    const threadKey = (request as unknown as { sessionId?: string }).sessionId ?? 'default';
    try {
      if (request.command === 'new') {
        await this.startThread(threadKey);
        stream.markdown(await this.renderReady(threadKey));
        return;
      }
      if (request.command === 'commands') {
        const names = (await this.shared.commandNames?.(threadKey).catch(() => [])) ?? [];
        stream.markdown(names.length > 0 ? `OpenCode commands in this workspace:\n\n${names.map((name) => `- \`/${name}\``).join('\n')}` : 'The server reports no slash commands for this workspace.');
        return;
      }
      if (request.command === 'plan') {
        this.pendingAgent.set(threadKey, 'plan');
      } else if (request.command === 'build') {
        this.pendingAgent.set(threadKey, 'build');
      }

      // A message that starts with a known OpenCode slash command is a command,
      // not prompt text: `/review HEAD~2` → POST /api/session/:id/command.
      const knownCommands = await this.shared.commandNames?.(threadKey).catch(() => [] as string[]);
      const command = knownCommands && knownCommands.length > 0 ? knownSlashCommand(request.prompt, knownCommands) : undefined;
      if (command) {
        stream.progress(`Running /${command.name}…`);
      }
      const prompt = command ? request.prompt : this.composePrompt(request, context);
      if (prompt.trim() === '') {
        stream.markdown('Nothing to send — type a message after `@opencode`.');
        return;
      }

      const client = await this.shared.client();
      const thread = await this.ensureThread(threadKey, client);
      if (thread.state.status === 'running') {
        stream.markdown('_OpenCode is still working on the previous turn; the message was queued behind it._\n\n');
      }

      const agent = this.pendingAgent.get(threadKey);
      if (agent) {
        await client.setSessionAgent(thread.sessionID, agent).catch((error: unknown) => this.log.appendLine(`[chat] agent switch failed: ${String(error)}`));
        this.pendingAgent.delete(threadKey);
      }

      const files = this.referencesToFiles(request.references, context);
      const eventAbort = new AbortController();
      const cancelRegistration = token.onCancellationRequested(() => {
        eventAbort.abort();
        void client.interrupt(thread.sessionID).catch(() => undefined);
      });

      let announcedRun = false;
      const progress = new Map<string, boolean>();

      const subscription = (async () => {
        await client.subscribe(
          (event) => {
            if (!event.type.startsWith('session.') || event.data?.sessionID !== thread.sessionID) {
              return;
            }
            if (event.type === 'session.tool.called') {
              const name = typeof event.data?.id === 'string' ? event.data.id : 'tool';
              const input = (event.data?.input as Record<string, unknown> | undefined) ?? {};
              const label = [input.command, input.path, input.description].find((value) => typeof value === 'string' && value !== '') as string | undefined;
              stream.progress(`⚙ ${name}${label ? `: ${label}` : ''}`);
              progress.set(name, true);
            }
            if (event.type === 'session.execution.started' && !announcedRun) {
              announcedRun = true;
              stream.progress('OpenCode is working…');
            }
            thread.state = applyEvent(thread.state, thread.sessionID, event);
          },
          eventAbort.signal,
        );
      })().catch(() => undefined);

      stream.progress('Sending to OpenCode…');
      if (command) {
        await client.command(thread.sessionID, { name: command.name, text: command.args, files: files.length > 0 ? files : undefined });
      } else {
        await client.prompt(thread.sessionID, { text: prompt, files: files.length > 0 ? files : undefined, delivery: 'steer' });
      }

      const finished = await waitForExecution(thread.sessionID, client, eventAbort.signal, token);
      eventAbort.abort();
      await subscription;
      cancelRegistration.dispose();

      if (token.isCancellationRequested) {
        stream.markdown('\n\n_Stopped._');
        return;
      }

      // The authoritative transcript is safer than the streamed deltas.
      const messages = (await client.listMessages(thread.sessionID).catch(() => [])) as SessionMessage[];
      if (messages.length > 0) {
        thread.state = historyToState(messages);
      }
      const lastAssistant = [...thread.state.messages].reverse().find((message: MessageView) => message.role === 'assistant');
      if (lastAssistant?.text) {
        stream.markdown(lastAssistant.text);
      } else {
        stream.markdown('_OpenCode finished without a text answer._');
      }
      const tools = lastAssistant?.tools ?? [];
      for (const tool of tools) {
        if (tool.output) {
          stream.markdown(`\n\n<details><summary>${escapeForMarkdown(tool.name)} output</summary>\n\n\`\`\`\n${tool.output.slice(0, 2000)}\n\`\`\`\n</details>`);
        }
      }
      if (!finished) {
        stream.markdown('\n\n_OpenCode is still running; open the OpenCode sidebar to follow it._');
      }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.log.appendLine(`[chat] request failed: ${detail}`);
      stream.markdown(`OpenCode error: ${detail}`);
    }
  }

  /** Flattens the prompt and any file/selection references into one message. */
  composePrompt(request: vscode.ChatRequest, context: vscode.ChatContext): string {
    const parts: string[] = [request.prompt.trim()];
    const quoted: string[] = [];
    for (const reference of [...(context.history ?? []), ...(request.references ?? [])]) {
      if ('value' in reference && reference.value instanceof vscode.Uri) {
        const uri = reference.value;
        if (uri.scheme === 'file') {
          quoted.push(`- \`${vscode.workspace.asRelativePath(uri)}\``);
        }
      }
    }
    if (quoted.length > 0) {
      parts.push(`\n\nReferenced files:\n${[...new Set(quoted)].join('\n')}`);
    }
    return parts.join('');
  }

  private async renderReady(threadKey: string): Promise<string> {
    const thread = this.threads.get(threadKey);
    return thread ? `Started a new OpenCode session (\`${thread.sessionID}\`).` : 'Started a new OpenCode session.';
  }

  /** File attachments sent with the prompt: only real files on disk are accepted. */
  referencesToFiles(references: readonly vscode.ChatPromptReference[] | undefined, _context: vscode.ChatContext): PromptFileAttachment[] {
    const files: PromptFileAttachment[] = [];
    for (const reference of references ?? []) {
      if ('value' in reference && reference.value instanceof vscode.Uri) {
        const uri = reference.value;
        if (uri.scheme !== 'file') {
          continue;
        }
        const range = (reference as unknown as { range?: vscode.Range }).range;
        files.push({
          uri: uri.fsPath,
          name: vscode.workspace.asRelativePath(uri),
          description: range ? `selection lines ${range.start.line + 1}-${range.end.line + 1}` : undefined,
        });
      }
    }
    return files;
  }

  private async startThread(threadKey: string): Promise<void> {
    const client = await this.shared.client();
    const previous = this.threads.get(threadKey);
    const config = vscode.workspace.getConfiguration('opencode');
    const session = await client.createSession({
      title: `Copilot Chat — ${new Date().toLocaleString()}`,
      agent: this.pendingAgent.get(threadKey) ?? config.get<string>('agent', 'build'),
      directory: this.shared.directory(),
    });
    this.threads.set(threadKey, { sessionID: session.id, state: emptyState() });
    // We do not delete the previous session: its transcript stays useful in the
    // desktop app and the sidebar.
    if (previous) {
      this.log.appendLine(`[chat] thread ${threadKey}: new session ${session.id} (previous ${previous.sessionID})`);
    }
  }

  private async ensureThread(threadKey: string, client: OpenCodeClient): Promise<ThreadState> {
    const existing = this.threads.get(threadKey);
    if (existing) {
      // Verify the session still exists (it may have been deleted elsewhere).
      const alive = await client.getSession(existing.sessionID).then(() => true).catch(() => false);
      if (alive) {
        return existing;
      }
      this.threads.delete(threadKey);
    }
    await this.startThread(threadKey);
    const created = this.threads.get(threadKey);
    if (!created) {
      throw new Error('Could not create an OpenCode session');
    }
    return created;
  }

  dispose(): void {
    for (const participant of this.participants) {
      participant.dispose();
    }
    this.participant = undefined;
  }
}

function escapeForMarkdown(value: string): string {
  return value.replace(/([\\`*_{}[\]()#+\-.!|])/g, '\\$1');
}

/**
 * Waits until the session reports an idle execution. Falls back to polling the
 * message list, which also covers servers that do not emit execution events.
 */
export async function waitForExecution(sessionID: string, client: OpenCodeClient, signal: AbortSignal, token: vscode.CancellationToken): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) {
        return;
      }
      settled = true;
      controller.abort();
      clearInterval(poll);
      resolve(value);
    };
    const controller = new AbortController();
    signal.addEventListener('abort', () => finish(false), { once: true });
    token.onCancellationRequested(() => finish(false));

    void client
      .subscribe(
        (event: ServerEvent) => {
          if (event.data?.sessionID !== sessionID) {
            return;
          }
          if (
            event.type === 'session.execution.succeeded' ||
            event.type === 'session.execution.failed' ||
            event.type === 'session.execution.interrupted'
          ) {
            finish(true);
          }
        },
        controller.signal,
      )
      .catch(() => undefined);

    // Safety net: poll for `idle` in case the event stream is unavailable.
    const poll = setInterval(() => {
      void client
        .listMessages(sessionID)
        .then((messages) => {
          const idle = messages.some((message) => (message as { type?: string }).type === 'idle');
          if (idle) {
            finish(true);
          }
        })
        .catch(() => undefined);
    }, 2000);
    poll.unref?.();
    setTimeout(() => finish(false), 15 * 60 * 1000).unref?.();
  });
}
