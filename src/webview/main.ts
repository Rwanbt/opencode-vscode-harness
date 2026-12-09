import { renderMarkdown } from '../core/markdown';
import type { AgentOption, HostToWebview, MessageViewDTO, ModelOption, SessionSummary, StateDTO, WebviewToHost } from './protocol';

const vscode = window.acquireVsCodeApi?.();

const post = (message: WebviewToHost): void => {
  vscode?.postMessage(message);
};

interface ViewModel {
  state: StateDTO;
  sessions: SessionSummary[];
  currentSession?: string;
  models: ModelOption[];
  agents: AgentOption[];
  currentModel?: { providerID: string; modelID: string };
  currentAgent?: string;
  context: Array<{ uri: string; name?: string }>;
  connection: { status: string; detail?: string };
  server?: { origin?: string; baseUrl?: string; version?: string };
}

const view: ViewModel = {
  state: { messages: [], status: 'idle' },
  sessions: [],
  models: [],
  agents: [],
  context: [],
  connection: { status: 'connecting' },
};

const $ = <T extends HTMLElement>(id: string): T => {
  const element = document.getElementById(id);
  if (!element) {
    throw new Error(`Missing element #${id}`);
  }
  return element as T;
};

const messagesEl = $<HTMLElement>('messages');
const sessionSelect = $<HTMLSelectElement>('session-select');
const modelSelect = $<HTMLSelectElement>('model-select');
const agentSelect = $<HTMLSelectElement>('agent-select');
const input = $<HTMLTextAreaElement>('input');
const sendButton = $<HTMLButtonElement>('send');
const abortButton = $<HTMLButtonElement>('abort');
const statusEl = $<HTMLElement>('status');
const chipsEl = $<HTMLElement>('context-chips');

/** Tracks whether the user is near the bottom so streaming does not steal scroll. */
let stickToBottom = true;

messagesEl.addEventListener('scroll', () => {
  const distance = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight;
  stickToBottom = distance < 48;
});

function describeToolInput(tool: MessageViewDTO['tools'][number]): string {
  const input = tool.input ?? {};
  const candidate = [input.command, input.path, input.filePath, input.pattern, input.query, input.description, input.url].find((value) => typeof value === 'string' && value !== '');
  return typeof candidate === 'string' ? candidate : '';
}

function toolCard(tool: MessageViewDTO['tools'][number]): HTMLElement {
  const card = document.createElement('details');
  card.className = `tool tool-${tool.status}`;
  const summary = document.createElement('summary');
  const statusDot = document.createElement('span');
  statusDot.className = 'tool-status';
  statusDot.textContent = tool.status === 'completed' ? '✓' : tool.status === 'error' ? '✗' : tool.status === 'running' ? '⟳' : '…';
  const name = document.createElement('span');
  name.className = 'tool-name';
  name.textContent = tool.name;
  const detail = document.createElement('span');
  detail.className = 'tool-detail';
  detail.textContent = describeToolInput(tool);
  summary.append(statusDot, name, detail);
  card.append(summary);
  const body = document.createElement('div');
  body.className = 'tool-body';
  if (tool.input && Object.keys(tool.input).length > 0) {
    const pre = document.createElement('pre');
    pre.className = 'tool-input';
    pre.textContent = JSON.stringify(tool.input, null, 2);
    body.append(pre);
  }
  if (tool.output) {
    const out = document.createElement('pre');
    out.className = 'tool-output';
    out.textContent = tool.output.length > 4000 ? `${tool.output.slice(0, 4000)}\n… (truncated)` : tool.output;
    body.append(out);
  }
  if (tool.error) {
    const error = document.createElement('pre');
    error.className = 'tool-error';
    error.textContent = tool.error;
    body.append(error);
  }
  card.append(body);
  return card;
}

function renderMessage(message: MessageViewDTO): HTMLElement {
  const wrapper = document.createElement('article');
  wrapper.className = `message message-${message.role}${message.streaming ? ' streaming' : ''}`;
  const role = document.createElement('div');
  role.className = 'message-role';
  role.textContent = message.role === 'user' ? 'You' : message.role === 'assistant' ? 'OpenCode' : 'System';
  wrapper.append(role);

  if (message.role === 'user') {
    const text = document.createElement('div');
    text.className = 'message-text plain';
    text.textContent = message.text;
    wrapper.append(text);
  } else if (message.text) {
    const text = document.createElement('div');
    text.className = 'message-text markdown';
    // renderMarkdown escapes all input before emitting a fixed tag set.
    text.innerHTML = renderMarkdown(message.text);
    wrapper.append(text);
  }

  for (const tool of message.tools) {
    wrapper.append(toolCard(tool));
  }

  if (message.error) {
    const error = document.createElement('div');
    error.className = 'message-error';
    error.textContent = message.error;
    wrapper.append(error);
  }
  return wrapper;
}

function renderMessages(): void {
  messagesEl.replaceChildren();
  if (view.state.messages.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty';
    empty.innerHTML = '<p>Ask OpenCode to read, edit or explain your code.</p><p class="hint">Use <strong>@</strong> to add the current file or selection as context.</p>';
    messagesEl.append(empty);
    return;
  }
  for (const message of view.state.messages) {
    messagesEl.append(renderMessage(message));
  }
  if (view.state.status === 'running') {
    const thinking = document.createElement('div');
    thinking.className = 'thinking';
    thinking.textContent = 'OpenCode is working…';
    messagesEl.append(thinking);
  }
  if (stickToBottom) {
    messagesEl.scrollTop = messagesEl.scrollHeight;
  }
}

function renderSessions(): void {
  sessionSelect.replaceChildren();
  if (view.sessions.length === 0) {
    const option = document.createElement('option');
    option.textContent = 'No sessions yet';
    option.value = '';
    sessionSelect.append(option);
    return;
  }
  for (const session of view.sessions) {
    const option = document.createElement('option');
    option.value = session.id;
    option.textContent = (session.title || session.id).slice(0, 60);
    option.selected = session.id === view.currentSession;
    sessionSelect.append(option);
  }
}

function renderCatalog(): void {
  modelSelect.replaceChildren();
  for (const model of view.models) {
    const option = document.createElement('option');
    option.value = `${model.providerID}/${model.modelID}`;
    option.textContent = model.name;
    option.selected = view.currentModel?.providerID === model.providerID && view.currentModel?.modelID === model.modelID;
    modelSelect.append(option);
  }
  if (view.models.length === 0) {
    const option = document.createElement('option');
    option.textContent = 'Server default model';
    option.value = '';
    modelSelect.append(option);
  }

  agentSelect.replaceChildren();
  for (const agent of view.agents) {
    const option = document.createElement('option');
    option.value = agent.id;
    option.textContent = agent.name;
    option.selected = agent.id === view.currentAgent;
    agentSelect.append(option);
  }
}

function renderChips(): void {
  chipsEl.replaceChildren();
  for (const file of view.context) {
    const chip = document.createElement('span');
    chip.className = 'chip';
    const label = document.createElement('span');
    label.textContent = file.name ?? file.uri.split('/').pop() ?? file.uri;
    const remove = document.createElement('button');
    remove.className = 'chip-remove';
    remove.textContent = '×';
    remove.title = 'Remove context';
    remove.addEventListener('click', () => post({ type: 'clear-context' }));
    chip.append(label, remove);
    chipsEl.append(chip);
  }
}

function renderStatus(): void {
  const busy = view.state.status === 'running';
  abortButton.disabled = !busy;
  sendButton.disabled = busy;
  sendButton.textContent = busy ? 'Working…' : 'Send';
  statusEl.className = `status status-${view.connection.status}`;
  const parts = [view.connection.detail ?? view.connection.status];
  if (view.server?.origin) {
    parts.push(`${view.server.origin}${view.server.version ? ` v${view.server.version}` : ''}`);
  }
  statusEl.textContent = parts.filter(Boolean).join(' · ');
  messagesEl.querySelector('.thinking')?.scrollIntoView({ block: 'end' });
}

function renderAll(): void {
  renderSessions();
  renderCatalog();
  renderChips();
  renderMessages();
  renderStatus();
}

sendButton.addEventListener('click', () => {
  const text = input.value;
  if (text.trim() === '') {
    return;
  }
  post({ type: 'send', text });
  input.value = '';
  autoResize();
});

abortButton.addEventListener('click', () => post({ type: 'abort' }));
$<HTMLButtonElement>('new-session').addEventListener('click', () => post({ type: 'new-session' }));
$<HTMLButtonElement>('add-context').addEventListener('click', () => post({ type: 'add-context' }));

sessionSelect.addEventListener('change', () => {
  if (sessionSelect.value) {
    view.currentSession = sessionSelect.value;
    post({ type: 'select-session', sessionID: sessionSelect.value });
  }
});

modelSelect.addEventListener('change', () => {
  const [providerID, modelID] = modelSelect.value.split('/');
  if (providerID && modelID) {
    view.currentModel = { providerID, modelID };
    post({ type: 'select-model', providerID, modelID });
  }
});

agentSelect.addEventListener('change', () => {
  view.currentAgent = agentSelect.value;
  post({ type: 'select-agent', agent: agentSelect.value });
});

function autoResize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
}

input.addEventListener('input', autoResize);
input.addEventListener('keydown', (event) => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    sendButton.click();
  }
});

// Delegate link clicks so they open in the real browser through the host.
messagesEl.addEventListener('click', (event) => {
  const target = event.target as HTMLElement | null;
  const anchor = target?.closest('a');
  if (!anchor) {
    return;
  }
  event.preventDefault();
  const href = anchor.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) {
    post({ type: 'open-external', url: href });
  }
});

window.addEventListener('message', (event: MessageEvent<HostToWebview>) => {
  const message = event.data;
  switch (message.type) {
    case 'state':
      view.state = message.state;
      view.currentSession = message.sessionID;
      renderMessages();
      renderStatus();
      return;
    case 'sessions':
      view.sessions = message.sessions;
      view.currentSession = message.current ?? view.currentSession;
      renderSessions();
      return;
    case 'catalog':
      view.models = message.models;
      view.agents = message.agents;
      view.currentModel = message.currentModel;
      view.currentAgent = message.currentAgent;
      view.server = message.server;
      renderCatalog();
      renderStatus();
      return;
    case 'context-pending':
      view.context = message.files;
      renderChips();
      return;
    case 'connection':
      view.connection = { status: message.status, detail: message.detail };
      renderStatus();
      return;
    case 'error':
      view.connection = { status: 'error', detail: message.message };
      renderStatus();
      return;
    default:
      return;
  }
});

autoResize();
renderAll();
post({ type: 'ready' });
