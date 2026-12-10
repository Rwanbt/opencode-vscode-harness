import { renderMarkdown } from '../core/markdown';
import type { AgentOption, HostToWebview, MessageViewDTO, ModelOption, SessionSummary, StateDTO, WebviewToHost } from './protocol';

const vscode = window.acquireVsCodeApi?.();
const post = (message: WebviewToHost): void => vscode?.postMessage(message);

/* ---------------- icons (lucide-style, 16px, currentColor) ---------------- */
const svg = (body: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS: Record<string, string> = {
  chevron: svg('<path d="m6 9 6 6 6-6"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  at: svg('<circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/>'),
  'arrow-up': svg('<path d="m5 12 7-7 7 7M12 19V5"/>'),
  stop: '<svg viewBox="0 0 24 24"><rect x="7" y="7" width="10" height="10" rx="2" fill="currentColor"/></svg>',
  check: svg('<path d="M20 6 9 17l-5-5"/>'),
  x: svg('<path d="M18 6 6 18M6 6l12 12"/>'),
  search: svg('<circle cx="11" cy="11" r="7"/><path d="m21 21-4.3-4.3"/>'),
  terminal: svg('<path d="m4 17 6-6-6-6M12 19h8"/>'),
  file: svg('<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6"/>'),
  edit: svg('<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>'),
  globe: svg('<circle cx="12" cy="12" r="10"/><path d="M2 12h20M12 2a15 15 0 0 1 0 20 15 15 0 0 1 0-20"/>'),
  list: svg('<path d="M8 6h13M8 12h13M8 18h13M3 6h.01M3 12h.01M3 18h.01"/>'),
  bot: svg('<rect x="3" y="8" width="18" height="12" rx="3"/><path d="M12 8V4M8 14h.01M16 14h.01"/>'),
  tool: svg('<path d="M14.7 6.3a4 4 0 0 0-5.4 5.4L3 18l3 3 6.3-6.3a4 4 0 0 0 5.4-5.4l-2.5 2.5-2.4-.6-.6-2.4z"/>'),
  alert: svg('<circle cx="12" cy="12" r="10"/><path d="M12 8v4M12 16h.01"/>'),
  logo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="3" width="16" height="18" rx="2"/><rect x="8" y="7" width="8" height="10" rx="1" fill="currentColor" opacity=".35"/></svg>',
};
const icon = (name: string): string => ICONS[name] ?? ICONS.tool;
const hydrateIcons = (root: ParentNode = document): void => {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((el) => {
    if (!el.dataset.hydrated) {
      el.insertAdjacentHTML('beforeend', icon(el.dataset.icon ?? ''));
      el.dataset.hydrated = '1';
    }
  });
};

/* ---------------- state ---------------- */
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
const view: ViewModel = { state: { messages: [], status: 'idle' }, sessions: [], models: [], agents: [], context: [], connection: { status: 'connecting' } };
const openTools = new Set<string>();

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el as T;
};
const messagesEl = $('messages');
const input = $<HTMLTextAreaElement>('input');
const sendButton = $<HTMLButtonElement>('send');
const statusEl = $('status');
const chipsEl = $('context-chips');
const popover = $('popover');
const ring = $('context-ring');
const sessionTitle = $('session-title');
const agentTrigger = $<HTMLButtonElement>('agent-trigger');
const modelTrigger = $<HTMLButtonElement>('model-trigger');
const sessionTrigger = $<HTMLButtonElement>('session-trigger');

let stickToBottom = true;
messagesEl.addEventListener('scroll', () => {
  stickToBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 48;
});

const el = (tag: string, cls?: string, text?: string): HTMLElement => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const fmt = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));

/* ---------------- tools ---------------- */
type Tool = MessageViewDTO['tools'][number];
const TOOL_ICON: Record<string, string> = {
  bash: 'terminal', read: 'file', write: 'edit', edit: 'edit', patch: 'edit', multiedit: 'edit',
  webfetch: 'globe', websearch: 'globe', glob: 'search', grep: 'search', list: 'list', todowrite: 'list', todoread: 'list', task: 'bot',
};
function toolSubtitle(tool: Tool): string {
  const i = tool.input ?? {};
  const v = [i.description, i.command, i.filePath, i.path, i.pattern, i.query, i.url].find((x) => typeof x === 'string' && x !== '');
  if (typeof v !== 'string') return '';
  return v.replace(/^.*\/(?=[^/]+\/[^/]+$)/, '');
}
function toolRow(tool: Tool): HTMLElement {
  const d = document.createElement('details');
  d.className = 'tool';
  d.dataset.status = tool.status;
  d.open = openTools.has(tool.id);
  d.addEventListener('toggle', () => (d.open ? openTools.add(tool.id) : openTools.delete(tool.id)));
  const s = document.createElement('summary');
  const ic = el('span', 'tool-ic');
  ic.innerHTML = icon(tool.status === 'error' ? 'alert' : TOOL_ICON[tool.name.toLowerCase()] ?? 'tool');
  const state = el('span', 'tool-state');
  if (tool.status === 'running' || tool.status === 'streaming') state.append(el('span', 'spinner'));
  s.append(ic, el('span', 'tool-title', tool.name), el('span', 'tool-sub', toolSubtitle(tool)), state);
  d.append(s);
  const body = el('div', 'tool-body');
  if (tool.input && Object.keys(tool.input).length) body.append(el('pre', '', JSON.stringify(tool.input, null, 2)));
  if (tool.output) body.append(el('pre', '', tool.output.length > 6000 ? `${tool.output.slice(0, 6000)}\n…` : tool.output));
  if (tool.error) body.append(el('pre', 'err', tool.error));
  d.append(body);
  return d;
}

/* ---------------- messages ---------------- */
function renderMessage(m: MessageViewDTO): HTMLElement {
  if (m.role === 'user') {
    const w = el('div', 'user-message');
    w.append(el('div', 'user-text', m.text));
    return w;
  }
  const w = el('div', 'assistant');
  if (m.text) {
    const md = el('div', 'markdown');
    md.innerHTML = renderMarkdown(m.text); // renderMarkdown escapes input first
    w.append(md);
  }
  for (const t of m.tools) w.append(toolRow(t));
  if (m.error) w.append(el('div', 'message-error', m.error));
  return w;
}
function renderMessages(): void {
  messagesEl.replaceChildren();
  if (view.state.messages.length === 0) {
    const e = el('div', 'empty');
    const logo = el('div', 'logo');
    logo.innerHTML = icon('logo');
    e.append(logo, el('h2', '', 'OpenCode'), el('p', '', 'Ask anything about your code. Press Enter to send, Shift+Enter for a new line.'));
    messagesEl.append(e);
    return;
  }
  for (const m of view.state.messages) messagesEl.append(renderMessage(m));
  const last = view.state.messages[view.state.messages.length - 1];
  if (view.state.status === 'running' && !(last?.role === 'assistant' && last.text && last.streaming)) {
    const t = el('div', 'thinking');
    t.append(el('span', 'spinner'), el('span', 'shimmer', 'Thinking'));
    messagesEl.append(t);
  }
  if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* ---------------- header / context ring ---------------- */
function currentModelOption(): ModelOption | undefined {
  return view.models.find((m) => m.providerID === view.currentModel?.providerID && m.modelID === view.currentModel?.modelID);
}
function renderHeader(): void {
  const s = view.sessions.find((x) => x.id === view.currentSession);
  sessionTitle.textContent = view.state.title || s?.title || 'New session';
  const usage = view.state.usage;
  const limit = usage?.limit ?? currentModelOption()?.contextLimit;
  const tokens = usage?.tokens ?? 0;
  const pct = limit ? Math.min(1, tokens / limit) : 0;
  const r = 8, c = 2 * Math.PI * r;
  ring.dataset.level = pct >= 0.9 ? 'full' : pct >= 0.7 ? 'warn' : 'ok';
  ring.innerHTML =
    `<svg viewBox="0 0 20 20"><circle class="bg" cx="10" cy="10" r="${r}" fill="none" stroke-width="2.5"/>` +
    `<circle class="fg" cx="10" cy="10" r="${r}" fill="none" stroke-width="2.5" stroke-linecap="round" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - pct)}"/></svg>`;
  const tip = el('div', 'tip');
  const row = (k: string, v: string): HTMLElement => {
    const r2 = el('div', 'tip-row');
    r2.append(el('span', '', k), el('b', '', v));
    return r2;
  };
  tip.append(row('Context', limit ? `${Math.round(pct * 100)}%` : '—'));
  const bar = el('div', 'tip-bar');
  const fill = document.createElement('i');
  fill.style.width = `${pct * 100}%`;
  bar.append(fill);
  tip.append(bar, row('Tokens', limit ? `${fmt(tokens)} / ${fmt(limit)}` : fmt(tokens)));
  if (usage?.cost !== undefined) tip.append(row('Cost', `$${usage.cost.toFixed(4)}`));
  ring.append(tip);
  ring.setAttribute('aria-label', `Context usage ${Math.round(pct * 100)}%`);
}

function renderComposer(): void {
  const busy = view.state.status === 'running';
  sendButton.dataset.running = String(busy);
  sendButton.title = busy ? 'Stop' : 'Send (Enter)';
  sendButton.innerHTML = icon(busy ? 'stop' : 'arrow-up');
  sendButton.disabled = !busy && input.value.trim() === '';
  const agent = view.agents.find((a) => a.id === view.currentAgent);
  $('agent-label').textContent = agent?.name ?? view.currentAgent ?? 'Build';
  const model = currentModelOption();
  $('model-label').textContent = model?.name ?? (view.currentModel ? view.currentModel.modelID : 'Default model');
  statusEl.dataset.status = view.connection.status;
  statusEl.replaceChildren(el('span', 'dot'));
  const parts = [view.connection.detail ?? (view.connection.status === 'ready' ? 'Connected' : view.connection.status)];
  if (view.server?.version) parts.push(`OpenCode v${view.server.version}`);
  statusEl.append(el('span', '', parts.filter(Boolean).join(' · ')));
}

function renderChips(): void {
  chipsEl.replaceChildren();
  for (const f of view.context) {
    const chip = el('span', 'chip');
    const b = document.createElement('button');
    b.title = 'Remove';
    b.innerHTML = icon('x');
    b.addEventListener('click', () => post({ type: 'clear-context' }));
    chip.append(el('span', '', f.name ?? f.uri.split('/').pop() ?? f.uri), b);
    chipsEl.append(chip);
  }
}

/* ---------------- floating panels ---------------- */
interface PopItem { id: string; name: string; meta?: string; group?: string; selected?: boolean; onPick: () => void }
let popOwner: HTMLElement | undefined;
function closePopover(): void {
  popover.hidden = true;
  popOwner?.setAttribute('aria-expanded', 'false');
  popOwner = undefined;
}
function openPopover(owner: HTMLElement, items: PopItem[], opts: { search?: boolean; placeholder?: string; above?: boolean }): void {
  if (popOwner === owner) return closePopover();
  closePopover();
  popOwner = owner;
  owner.setAttribute('aria-expanded', 'true');
  popover.replaceChildren();
  let query = '';
  let active = Math.max(0, items.findIndex((i) => i.selected));
  const list = el('div', 'pop-list');
  let filtered = items;
  const draw = (): void => {
    filtered = items.filter((i) => !query || `${i.name} ${i.group ?? ''} ${i.id}`.toLowerCase().includes(query));
    active = Math.min(active, Math.max(0, filtered.length - 1));
    list.replaceChildren();
    if (!filtered.length) list.append(el('div', 'pop-empty', 'No results'));
    let group: string | undefined;
    filtered.forEach((it, idx) => {
      if (it.group && it.group !== group) list.append(el('div', 'pop-group', (group = it.group)));
      const b = el('button', 'pop-item');
      b.dataset.selected = String(!!it.selected);
      b.dataset.active = String(idx === active);
      const ck = el('span', 'check');
      if (it.selected) ck.innerHTML = icon('check');
      b.append(ck, el('span', 'name', it.name));
      if (it.meta) b.append(el('span', 'meta', it.meta));
      b.addEventListener('click', () => { it.onPick(); closePopover(); });
      list.append(b);
    });
    list.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' });
  };
  if (opts.search) {
    const s = el('div', 'pop-search');
    s.innerHTML = icon('search');
    const q = document.createElement('input');
    q.placeholder = opts.placeholder ?? 'Search';
    q.addEventListener('input', () => { query = q.value.toLowerCase(); active = 0; draw(); });
    q.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { active = Math.min(filtered.length - 1, active + 1); draw(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { active = Math.max(0, active - 1); draw(); e.preventDefault(); }
      else if (e.key === 'Enter') { filtered[active]?.onPick(); closePopover(); e.preventDefault(); }
      else if (e.key === 'Escape') { closePopover(); input.focus(); }
    });
    s.append(q);
    popover.append(s);
    setTimeout(() => q.focus(), 0);
  }
  popover.append(list);
  draw();
  popover.hidden = false;
  const app = $('app').getBoundingClientRect();
  const r = owner.getBoundingClientRect();
  const width = Math.min(Math.max(240, r.width), app.width - 16);
  popover.style.width = `${width}px`;
  popover.style.left = `${Math.max(8, Math.min(r.left, app.width - width - 8))}px`;
  if (opts.above) { popover.style.top = ''; popover.style.bottom = `${app.height - r.top + 6}px`; }
  else { popover.style.bottom = ''; popover.style.top = `${r.bottom + 6}px`; }
}
document.addEventListener('mousedown', (e) => {
  const t = e.target as Node;
  if (!popover.hidden && !popover.contains(t) && !popOwner?.contains(t)) closePopover();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !popover.hidden) closePopover(); });

modelTrigger.addEventListener('click', () => {
  const items: PopItem[] = view.models.map((m) => ({
    id: `${m.providerID}/${m.modelID}`, name: m.name, group: m.providerName ?? m.providerID,
    meta: m.contextLimit ? fmt(m.contextLimit) : undefined,
    selected: m.providerID === view.currentModel?.providerID && m.modelID === view.currentModel?.modelID,
    onPick: () => { view.currentModel = { providerID: m.providerID, modelID: m.modelID }; post({ type: 'select-model', providerID: m.providerID, modelID: m.modelID }); renderComposer(); renderHeader(); },
  }));
  openPopover(modelTrigger, items, { search: true, placeholder: 'Search models', above: true });
});
agentTrigger.addEventListener('click', () => {
  openPopover(agentTrigger, view.agents.map((a) => ({
    id: a.id, name: a.name, selected: a.id === view.currentAgent,
    onPick: () => { view.currentAgent = a.id; post({ type: 'select-agent', agent: a.id }); renderComposer(); },
  })), { above: true });
});
sessionTrigger.addEventListener('click', () => {
  const items: PopItem[] = [
    { id: '__new', name: '+ New session', onPick: () => post({ type: 'new-session' }) },
    ...view.sessions.map((s) => ({
      id: s.id, name: s.title || s.id, selected: s.id === view.currentSession,
      meta: s.updated ? new Date(s.updated).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : undefined,
      onPick: () => { view.currentSession = s.id; post({ type: 'select-session', sessionID: s.id }); },
    })),
  ];
  openPopover(sessionTrigger, items, { search: true, placeholder: 'Search sessions' });
});

/* ---------------- input ---------------- */
function autoResize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
  sendButton.disabled = view.state.status !== 'running' && input.value.trim() === '';
}
function submit(): void {
  if (view.state.status === 'running') return post({ type: 'abort' });
  const text = input.value;
  if (!text.trim()) return;
  post({ type: 'send', text });
  input.value = '';
  stickToBottom = true;
  autoResize();
}
sendButton.addEventListener('click', submit);
input.addEventListener('input', () => {
  autoResize();
  if (input.value.endsWith('@') && (input.value.length === 1 || /\s@$/.test(input.value))) {
    input.value = input.value.slice(0, -1);
    post({ type: 'add-context' });
  }
});
input.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
});
$('add-context').addEventListener('click', () => post({ type: 'add-context' }));
$('new-session').addEventListener('click', () => post({ type: 'new-session' }));
messagesEl.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement | null)?.closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) post({ type: 'open-external', url: href });
});

/* ---------------- host messages ---------------- */
window.addEventListener('message', (event: MessageEvent<HostToWebview>) => {
  const m = event.data;
  switch (m.type) {
    case 'state':
      if (m.sessionID !== view.currentSession) openTools.clear();
      view.state = m.state;
      view.currentSession = m.sessionID;
      renderMessages(); renderHeader(); renderComposer();
      return;
    case 'sessions':
      view.sessions = m.sessions;
      view.currentSession = m.current ?? view.currentSession;
      renderHeader();
      return;
    case 'catalog':
      view.models = m.models; view.agents = m.agents;
      view.currentModel = m.currentModel; view.currentAgent = m.currentAgent; view.server = m.server;
      renderHeader(); renderComposer();
      return;
    case 'context-pending':
      view.context = m.files; renderChips();
      return;
    case 'connection':
      view.connection = { status: m.status, detail: m.detail }; renderComposer();
      return;
    case 'error':
      view.connection = { status: 'error', detail: m.message }; renderComposer();
      return;
  }
});

hydrateIcons();
renderMessages(); renderHeader(); renderComposer(); renderChips(); autoResize();
post({ type: 'ready' });
