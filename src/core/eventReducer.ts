import { AssistantMessage, ContentPart, SessionMessage, ToolState, UserMessage } from './types';

/**
 * A transport-agnostic view of one chat turn as rendered by every surface
 * (webview, chat participant, chat sessions). Keeping the event → view fold in
 * one pure module lets all three layers share behaviour, and lets it be unit
 * tested without a server.
 */
export interface ToolView {
  id: string;
  name: string;
  status: 'streaming' | 'running' | 'completed' | 'error';
  input?: Record<string, unknown>;
  output?: string;
  error?: string;
  metadata?: Record<string, unknown>;
  /** Session opened by this call (`subagent`/`task` tool): the child transcript. */
  childSessionID?: string;
}

export interface MessageView {
  /** Server message id, or a synthetic id for locally created entries. */
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  tools: ToolView[];
  /** `true` while the assistant message is still being produced. */
  streaming: boolean;
  error?: string;
}

/** Tokens occupying the context window, as reported by the last assistant turn. */
export interface UsageView {
  /** input + output + reasoning + cache.read + cache.write of the last assistant message. */
  tokens: number;
  /** Current model context limit, when known. */
  limit?: number;
  cost?: number;
}

export interface SessionState {
  messages: MessageView[];
  status: 'idle' | 'running';
  /** Assistant message currently receiving deltas. */
  activeMessageID?: string;
  /** Context usage of the current session (last assistant message). */
  usage?: UsageView;
  /** Session title, when the host knows it. */
  title?: string;
}

export function emptyState(): SessionState {
  return { messages: [], status: 'idle' };
}

/** Converts a persisted server message into a view. */
export function messageToView(message: SessionMessage): MessageView | undefined {
  if (message.type === 'user') {
    const user = message as UserMessage;
    return { id: user.id, role: 'user', text: user.text ?? '', tools: [], streaming: false };
  }
  if (message.type === 'assistant') {
    const assistant = message as AssistantMessage;
    const parts = assistant.content ?? [];
    return {
      id: assistant.id,
      role: 'assistant',
      text: parts
        .filter((part): part is Extract<ContentPart, { type: 'text' }> => part.type === 'text')
        .map((part) => part.text)
        .join(''),
      tools: parts
        .filter((part): part is Extract<ContentPart, { type: 'tool' }> => part.type === 'tool')
        .map((part) => toolToView(part.id, part.name, part.state)),
      streaming: assistant.time?.completed === undefined,
      error: assistant.error ? stringifyError(assistant.error) : undefined,
    };
  }
  if (message.type === 'synthetic' || message.type === 'system') {
    const text = (message as { text?: string }).text;
    if (!text) {
      return undefined;
    }
    return { id: message.id, role: 'system', text, tools: [], streaming: false };
  }
  return undefined;
}

export function historyToState(messages: SessionMessage[]): SessionState {
  const views = messages.map(messageToView).filter((view): view is MessageView => view !== undefined);
  // A trailing assistant message without `completed` is a leftover from an
  // interrupted run; render it as finished rather than spinning forever.
  for (const view of views) {
    view.streaming = false;
  }
  return { messages: views, status: 'idle', usage: usageFromMessages(messages) };
}

/** Token accounting of the most recent assistant message, if any. */
export function usageFromMessages(messages: readonly SessionMessage[] | readonly undefined[]): UsageView | undefined {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message && message.type === 'assistant') {
      return usageFromAssistant(message as AssistantMessage);
    }
  }
  return undefined;
}

/** Sums `number | undefined` values without turning gaps into `NaN`. */
function add(left: number | undefined, right: number | undefined): number {
  return (left ?? 0) + (right ?? 0);
}

export function totalTokens(tokens: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | undefined): number {
  if (!tokens) {
    return 0;
  }
  return add(add(add(add(tokens.input, tokens.output), tokens.reasoning), tokens.cache?.read), tokens.cache?.write);
}

export function usageFromAssistant(message: AssistantMessage): UsageView {
  const usage: UsageView = { tokens: totalTokens(message.tokens) };
  if (message.cost !== undefined && Number.isFinite(message.cost)) {
    usage.cost = message.cost;
  }
  return usage;
}

/**
 * Name of the tool that opens a child session. 2.5.x calls it `subagent`;
 * older builds and the CLI used `task`. Both report the child in
 * `metadata.sessionID` (`session.tool.progress`) or in the success metadata.
 */
const CHILD_SESSION_TOOLS = new Set(['subagent', 'task']);

/**
 * Extracts the child session id of a subagent tool call. The id arrives in the
 * tool metadata; the tool output text also names it
 * ("…(sessionID: ses_…)") for calls recorded before the metadata existed, so
 * that is used as a fallback.
 */
export function childSessionIDOf(name: string, metadata: Record<string, unknown> | undefined, output?: string): string | undefined {
  if (!CHILD_SESSION_TOOLS.has(name.toLowerCase())) {
    return undefined;
  }
  const fromMetadata = metadata?.sessionID ?? metadata?.childSessionID;
  if (typeof fromMetadata === 'string' && fromMetadata.startsWith('ses')) {
    return fromMetadata;
  }
  if (output) {
    const match = /sessionID:\s*(ses[A-Za-z0-9]+)/.exec(output);
    if (match) {
      return match[1];
    }
  }
  return undefined;
}

function toolToView(id: string, name: string, state: ToolState | undefined): ToolView {
  const base: ToolView = { id, name, status: 'running' };
  if (!state) {
    return base;
  }
  if (state.status === 'running' || state.status === 'completed' || state.status === 'error') {
    base.input = state.input;
  }
  if (state.status === 'completed' || state.status === 'error') {
    base.status = state.status;
    base.output = renderToolContent(state.content);
    base.metadata = state.metadata;
    base.childSessionID = childSessionIDOf(name, state.metadata, base.output);
    if (state.status === 'error') {
      base.error = state.error ?? base.output ?? 'Tool failed';
    }
  } else {
    base.status = state.status;
  }
  return base;
}

export function renderToolContent(content: Array<{ type: string; text?: string }> | undefined): string | undefined {
  if (!content || content.length === 0) {
    return undefined;
  }
  const text = content
    .map((part) => part.text ?? '')
    .filter((part) => part !== '')
    .join('\n');
  return text === '' ? undefined : text;
}

function stringifyError(error: unknown): string {
  if (typeof error === 'string') {
    return error;
  }
  if (error && typeof error === 'object') {
    const record = error as Record<string, unknown>;
    if (typeof record.message === 'string') {
      return record.message;
    }
    if (record.data && typeof record.data === 'object') {
      const data = record.data as Record<string, unknown>;
      if (typeof data.message === 'string') {
        return data.message;
      }
    }
    try {
      return JSON.stringify(error);
    } catch {
      return 'Unknown error';
    }
  }
  return String(error ?? 'Unknown error');
}

/**
 * Applies one server event to the state. Returns the state identity unchanged
 * when the event is irrelevant, so callers can cheaply skip re-renders.
 */
export function applyEvent(state: SessionState, sessionID: string, event: { type: string; data?: Record<string, unknown> }): SessionState {
  const data = event.data ?? {};
  const eventSession = typeof data.sessionID === 'string' ? data.sessionID : undefined;
  if (eventSession !== undefined && eventSession !== sessionID) {
    return state;
  }
  switch (event.type) {
    case 'session.execution.started':
      return { ...state, status: 'running' };
    case 'session.execution.succeeded':
    case 'session.execution.failed':
    case 'session.execution.interrupted': {
      const messages = state.messages.map((message) => (message.streaming ? { ...message, streaming: false } : message));
      return { ...state, messages, status: 'idle', activeMessageID: undefined };
    }
    case 'session.step.started': {
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      if (!assistantID) {
        return state;
      }
      return { ...state, activeMessageID: assistantID, status: 'running' };
    }
    case 'session.text.started':
    case 'session.text.delta': {
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      const delta = typeof data.delta === 'string' ? data.delta : '';
      if (!assistantID) {
        return state;
      }
      return upsertAssistant(state, assistantID, (message) => ({ ...message, text: message.text + delta, streaming: true }));
    }
    case 'session.text.ended': {
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      const text = typeof data.text === 'string' ? data.text : undefined;
      if (!assistantID) {
        return state;
      }
      return upsertAssistant(state, assistantID, (message) => ({
        ...message,
        // The server sends the authoritative final text; fall back to streamed text.
        text: text ?? message.text,
        streaming: true,
      }));
    }
    case 'session.tool.input.started': {
      const toolID = typeof data.id === 'string' ? data.id : undefined;
      const name = typeof data.name === 'string' ? data.name : 'tool';
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      if (!toolID || !assistantID) {
        return state;
      }
      return upsertAssistant(state, assistantID, (message) => ({
        ...message,
        tools: upsertTool(message.tools, { id: toolID, name, status: 'streaming' }),
      }));
    }
    case 'session.tool.called': {
      const toolID = typeof data.id === 'string' ? data.id : undefined;
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      if (!toolID || !assistantID) {
        return state;
      }
      const input = (data.input as Record<string, unknown> | undefined) ?? undefined;
      return upsertAssistant(state, assistantID, (message) => ({
        ...message,
        tools: upsertTool(message.tools, { id: toolID, name: findToolName(message.tools, toolID) ?? 'tool', status: 'running', input }),
      }));
    }
    case 'session.tool.progress': {
      // Subagent calls advertise their child session here while running.
      const toolID = typeof data.id === 'string' ? data.id : undefined;
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      if (!toolID || !assistantID) {
        return state;
      }
      const metadata = data.metadata as Record<string, unknown> | undefined;
      return upsertAssistant(state, assistantID, (message) => {
        const name = findToolName(message.tools, toolID) ?? 'tool';
        const child = childSessionIDOf(name, metadata);
        const existing = findTool(message.tools, toolID);
        if (child === undefined && existing?.childSessionID === undefined) {
          return message;
        }
        return {
          ...message,
          tools: upsertTool(message.tools, {
            id: toolID,
            name,
            status: existing?.status ?? 'running',
            input: existing?.input,
            metadata: metadata ?? existing?.metadata,
            ...(child !== undefined ? { childSessionID: child } : existing?.childSessionID !== undefined ? { childSessionID: existing.childSessionID } : {}),
          }),
        };
      });
    }
    case 'session.tool.success':
    case 'session.tool.error': {
      const toolID = typeof data.id === 'string' ? data.id : undefined;
      const assistantID = typeof data.assistantMessageID === 'string' ? data.assistantMessageID : undefined;
      if (!toolID || !assistantID) {
        return state;
      }
      const failed = event.type === 'session.tool.error';
      const content = Array.isArray(data.content) ? (data.content as Array<{ type: string; text?: string }>) : undefined;
      return upsertAssistant(state, assistantID, (message) => ({
        ...message,
        tools: upsertTool(message.tools, {
          id: toolID,
          name: findToolName(message.tools, toolID) ?? 'tool',
          status: failed ? 'error' : 'completed',
          input: findTool(message.tools, toolID)?.input,
          output: renderToolContent(content),
          error: failed ? stringifyError(data.error ?? data.content) : undefined,
          metadata: (data.metadata as Record<string, unknown> | undefined) ?? undefined,
          // Keep the id learned from `session.tool.progress` when the final
          // metadata omits it (the success payload is truncated).
          childSessionID:
            childSessionIDOf(nameOf(message.tools, toolID), data.metadata as Record<string, unknown> | undefined, renderToolContent(content)) ??
            findTool(message.tools, toolID)?.childSessionID,
        }),
      }));
    }
    case 'session.usage.updated': {
      const tokens = data.tokens as { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } | undefined;
      const usage: UsageView = { tokens: totalTokens(tokens) };
      if (typeof data.cost === 'number' && Number.isFinite(data.cost)) {
        usage.cost = data.cost;
      }
      return { ...state, usage };
    }
    case 'session.message.updated': {
      // The server re-publishes the stored assistant message (with tokens/cost)
      // once a step completes; use it to refresh the context meter.
      const message = data.message as SessionMessage | undefined;
      if (!message || message.type !== 'assistant') {
        return state;
      }
      return { ...state, usage: usageFromAssistant(message as AssistantMessage) };
    }
    case 'session.step.ended':
      return state;
    default:
      return state;
  }
}

function upsertAssistant(state: SessionState, assistantID: string, update: (message: MessageView) => MessageView): SessionState {
  const index = state.messages.findIndex((message) => message.id === assistantID);
  if (index === -1) {
    const created: MessageView = { id: assistantID, role: 'assistant', text: '', tools: [], streaming: true };
    return { ...state, messages: [...state.messages, update(created)], activeMessageID: assistantID };
  }
  const messages = state.messages.slice();
  messages[index] = update(messages[index]);
  return { ...state, messages, activeMessageID: assistantID };
}

function findTool(tools: ToolView[], id: string): ToolView | undefined {
  return tools.find((tool) => tool.id === id);
}

function findToolName(tools: ToolView[], id: string): string | undefined {
  return findTool(tools, id)?.name;
}

/** Tool name used for the child-session heuristic (`session.tool.success` carries no name). */
function nameOf(tools: ToolView[], id: string): string {
  return findTool(tools, id)?.name ?? 'tool';
}

function upsertTool(tools: ToolView[], next: ToolView): ToolView[] {
  const index = tools.findIndex((tool) => tool.id === next.id);
  if (index === -1) {
    return [...tools, next];
  }
  const copy = tools.slice();
  copy[index] = { ...copy[index], ...next, input: next.input ?? copy[index].input, name: next.name === 'tool' ? copy[index].name : next.name };
  return copy;
}

/** Appends a locally echoed user message (the server event may arrive later). */
export function appendUserMessage(state: SessionState, id: string, text: string): SessionState {
  if (state.messages.some((message) => message.id === id)) {
    return state;
  }
  return { ...state, messages: [...state.messages, { id, role: 'user', text, tools: [], streaming: false }] };
}

/** Summary helper used by the chat participant to build its reply text. */
export function assistantText(state: SessionState, assistantID?: string): string {
  const target = assistantID ? state.messages.find((message) => message.id === assistantID) : [...state.messages].reverse().find((message) => message.role === 'assistant');
  return target?.text ?? '';
}
