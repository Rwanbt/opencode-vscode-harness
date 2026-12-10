import { renderMarkdown } from '../core/markdown';
import type { AgentOption, HostToWebview, MessageViewDTO, ModelOption, SessionSummary, StateDTO, WebviewToHost } from './protocol';
import { meterPercentOf, pickQuotaProvider } from './protocolQuota';
import type { AccountItem, AccountKind, AccountStatusMessage, AccountsMessage, QuotaMessage, QuotaProvider } from './protocolQuota';

type Outgoing = WebviewToHost | { type: 'account-connect'; kind: AccountKind; method: 'oauth' | 'import-cli' } | { type: 'account-disconnect'; kind: AccountKind } | { type: 'accounts-refresh' } | { type: 'account-submit-code'; kind: AccountKind; code: string } | { type: 'account-cancel'; kind: AccountKind };
type Incoming = HostToWebview | QuotaMessage | AccountsMessage | AccountStatusMessage;

const vscode = window.acquireVsCodeApi?.();
const post = (message: Outgoing): void => vscode?.postMessage(message);

/* ---------------- icons ---------------- */
const svg = (body: string): string =>
  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
const ICONS: Record<string, string> = {
  chevron: svg('<path d="m6 9 6 6 6-6"/>'),
  plus: svg('<path d="M12 5v14M5 12h14"/>'),
  back: svg('<path d="m15 18-6-6 6-6"/>'),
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
  shield: svg('<path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/>'),
  slash: svg('<path d="M15 4 9 20"/>'),
  symbol: svg('<path d="M4 7h16M4 17h16M9 3 7 21M17 3l-2 18"/>'),
  plug: svg('<path d="M9 2v6M15 2v6M6 8h12v4a6 6 0 0 1-12 0zM12 18v4"/>'),
  key: svg('<circle cx="7.5" cy="15.5" r="4.5"/><path d="m10.7 12.3 9.3-9.3M17 6l3 3M14 9l2 2"/>'),
  logo: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5"><rect x="4" y="3" width="16" height="18" rx="2"/><rect x="8" y="7" width="8" height="10" rx="1" fill="currentColor" opacity=".35"/></svg>',
};
const icon = (name: string): string => ICONS[name] ?? ICONS.tool;
const hydrateIcons = (root: ParentNode = document): void => {
  root.querySelectorAll<HTMLElement>('[data-icon]').forEach((e) => {
    if (!e.dataset.hydrated) {
      e.insertAdjacentHTML('beforeend', icon(e.dataset.icon ?? ''));
      e.dataset.hydrated = '1';
    }
  });
};

/* ---------------- state ---------------- */
type ProvidersMsg = Extract<HostToWebview, { type: 'providers' }>;
type CatalogProviders = NonNullable<Extract<HostToWebview, { type: 'catalog' }>['providers']>;
type MentionItem = Extract<HostToWebview, { type: 'mention-results' }>['items'][number];
type Permission = Extract<HostToWebview, { type: 'permission' }>;
type ProviderAuth = Extract<HostToWebview, { type: 'provider-auth' }>;

const view = {
  state: { messages: [], status: 'idle' } as StateDTO,
  sessions: [] as SessionSummary[],
  currentSession: undefined as string | undefined,
  models: [] as ModelOption[],
  agents: [] as AgentOption[],
  catalogProviders: [] as CatalogProviders,
  integrations: [] as ProvidersMsg['providers'],
  commands: [] as Array<{ name: string; description?: string }>,
  currentModel: undefined as { providerID: string; modelID: string } | undefined,
  currentAgent: undefined as string | undefined,
  context: [] as Array<{ uri: string; name?: string }>,
  connection: { status: 'connecting', detail: undefined as string | undefined },
  server: undefined as { origin?: string; baseUrl?: string; version?: string } | undefined,
  quota: undefined as QuotaMessage | undefined,
  accounts: undefined as AccountsMessage | undefined,
  accountStatus: new Map<AccountKind, AccountStatusMessage>(),
  permissions: new Map<string, Permission>(),
  auth: undefined as ProviderAuth | undefined,
};
/** Parts collected from @ mentions for the next send. */
let pendingParts: NonNullable<Extract<WebviewToHost, { type: 'send' }>['parts']> = [];
const openTools = new Set<string>();

const $ = <T extends HTMLElement>(id: string): T => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Missing element #${id}`);
  return e as T;
};
const messagesEl = $('messages');
const input = $<HTMLTextAreaElement>('input');
const sendButton = $<HTMLButtonElement>('send');
const statusEl = $('status');
const chipsEl = $('context-chips');
const popover = $('popover');
const ring = $('context-ring');
const quotaRing = $<HTMLButtonElement>('quota-ring');
const sessionTitle = $('session-title');
const agentTrigger = $<HTMLButtonElement>('agent-trigger');
const modelTrigger = $<HTMLButtonElement>('model-trigger');
const sessionTrigger = $<HTMLButtonElement>('session-trigger');
const addButton = $<HTMLButtonElement>('add-context');
const backButton = $<HTMLButtonElement>('back-parent');
const bannersEl = $('banners');
const composerEl = $('composer');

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
const button = (cls: string, text: string, onClick: () => void): HTMLButtonElement => {
  const b = el('button', cls, text) as HTMLButtonElement;
  b.addEventListener('click', (e) => { e.stopPropagation(); onClick(); });
  return b;
};
const fmt = (n: number): string => (n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(1)}K` : String(n));
const ringSvg = (pct: number, size: number, r: number, width: number): string => {
  const c = 2 * Math.PI * r;
  const mid = size / 2;
  return `<svg viewBox="0 0 ${size} ${size}"><circle class="bg" cx="${mid}" cy="${mid}" r="${r}" fill="none" stroke-width="${width}"/>` +
    `<circle class="fg" cx="${mid}" cy="${mid}" r="${r}" fill="none" stroke-width="${width}" stroke-linecap="round" stroke-dasharray="${(c * pct).toFixed(2)} ${c.toFixed(2)}"/></svg>`;
};

/* ---------------- tools ---------------- */
type Tool = MessageViewDTO['tools'][number];
const TOOL_ICON: Record<string, string> = {
  bash: 'terminal', read: 'file', write: 'edit', edit: 'edit', patch: 'edit', multiedit: 'edit',
  webfetch: 'globe', websearch: 'globe', glob: 'search', grep: 'search', list: 'list', todowrite: 'list', todoread: 'list', task: 'bot', subagent: 'bot',
};
function toolSubtitle(tool: Tool): string {
  const i = tool.input ?? {};
  const v = [i.description, i.command, i.filePath, i.path, i.pattern, i.query, i.url].find((x) => typeof x === 'string' && x !== '');
  return typeof v === 'string' ? v.replace(/^.*\/(?=[^/]+\/[^/]+$)/, '') : '';
}
function toolRow(tool: Tool): HTMLElement {
  const wrap = el('div');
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
  wrap.append(d);
  if (tool.childSessionID) {
    const id = tool.childSessionID;
    wrap.append(button('sub-link', 'Open subagent session →', () => post({ type: 'select-session', sessionID: id })));
  }
  return wrap;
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
    md.innerHTML = renderMarkdown(m.text); // renderMarkdown escapes its input first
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
    e.append(logo, el('h2', '', 'OpenCode'), el('p', '', 'Ask anything. « / » for commands, « @ » for files and agents.'));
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

/* ---------------- header: context + quota rings ---------------- */
function currentModelOption(): ModelOption | undefined {
  return view.models.find((m) => m.providerID === view.currentModel?.providerID && m.modelID === view.currentModel?.modelID);
}
function renderHeader(): void {
  const s = view.sessions.find((x) => x.id === view.currentSession);
  sessionTitle.textContent = view.state.title || s?.title || 'New session';
  backButton.hidden = !view.state.parentSessionID;
  const usage = view.state.usage;
  const limit = usage?.limit ?? currentModelOption()?.contextLimit;
  const tokens = usage?.tokens ?? 0;
  const pct = limit ? Math.min(1, tokens / limit) : 0;
  ring.dataset.level = pct >= 0.9 ? 'full' : pct >= 0.7 ? 'warn' : 'ok';
  ring.innerHTML = ringSvg(pct, 20, 8, 2.5);
  const tip = el('div', 'tip');
  const row = (k: string, v: string): HTMLElement => {
    const r = el('div', 'tip-row');
    r.append(el('span', '', k), el('b', '', v));
    return r;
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
  renderQuotaRing();
}

function activeQuota(): QuotaProvider | undefined {
  const q = view.quota;
  if (!q) return undefined;
  const byId = q.activeProviderID ? q.providers.find((p) => p.id === q.activeProviderID) : undefined;
  return byId ?? pickQuotaProvider(q.providers, view.currentModel);
}
function renderQuotaRing(): void {
  const active = activeQuota();
  const pct = active ? meterPercentOf(active) : undefined;
  quotaRing.innerHTML = ringSvg((pct ?? 0) / 100, 14, 5.5, 2);
  quotaRing.append(el('span', '', pct === undefined ? '—' : `${pct} %`));
  quotaRing.title = active ? `${active.label} · ${pct === undefined ? 'no quota data' : `${pct} % used`}` : 'No quota data available';
  quotaRing.setAttribute('aria-label', quotaRing.title);
  if (popOwner === quotaRing) renderQuotaPanel();
}

/* ---------------- quota panel ---------------- */
const TINTS = ['color-mix(in srgb, var(--vscode-foreground) 45%, transparent)', '#a78bfa', 'var(--vscode-charts-blue, #3794ff)', 'var(--vscode-charts-green, #89d185)'];
function countdown(resetsAt?: string | null): string {
  if (!resetsAt) return '—';
  let ms = Date.parse(resetsAt) - Date.now();
  if (!Number.isFinite(ms)) return '—';
  if (ms <= 0) return 'now';
  const d = Math.floor(ms / 86_400_000); ms -= d * 86_400_000;
  const h = Math.floor(ms / 3_600_000); ms -= h * 3_600_000;
  const m = Math.floor(ms / 60_000);
  return d > 0 ? `${d} d ${h} h` : h > 0 ? `${h} h ${m} min` : `${m} min`;
}
function quotaSection(p: QuotaProvider, headline: boolean): HTMLElement {
  const sec = el('div', 'q-section');
  const head = el('div', 'q-head');
  head.append(el('span', 'name', p.label));
  if (p.plan) head.append(el('span', 'badge', p.plan));
  const pct = meterPercentOf(p);
  if (pct !== undefined) head.append(el('span', 'pct', headline ? `${pct} % used` : `${pct} %`));
  sec.append(head);
  if (headline && p.windows.length) {
    const bar = el('div', 'q-bar');
    p.windows.forEach((w, i) => {
      const seg = document.createElement('i');
      seg.style.width = `${Math.max(0, Math.min(100, w.usedPct)) / p.windows.length}%`;
      seg.style.background = TINTS[i % TINTS.length];
      bar.append(seg);
    });
    sec.append(bar);
  }
  p.windows.forEach((w, i) => {
    const r = el('div', 'q-row');
    const sw = el('span', 'sw');
    sw.style.background = TINTS[i % TINTS.length];
    const value = el('span', '', `${Math.round(w.usedPct)} % · ${countdown(w.resetsAt)}`);
    if (w.resetsAt) value.title = `Resets in ${countdown(w.resetsAt)} (${new Date(w.resetsAt).toLocaleString()})`;
    r.append(sw, el('span', 'lbl', w.label), value);
    sec.append(r);
  });
  if (p.status !== 'ok') {
    const r = el('div', 'q-row');
    r.append(el('span', 'lbl', 'State'), el('span', '', p.reason ?? p.status));
    sec.append(r);
  }
  if (p.status === 'error' && p.reason) sec.append(el('div', 'q-note err', p.reason));
  if (p.stale && p.readAt) sec.append(el('div', 'q-note', `Read at ${new Date(p.readAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`));
  return sec;
}
const ACCOUNT_LABEL: Record<AccountKind, string> = { claude: 'Claude (Pro/Max)', codex: 'ChatGPT (Codex)' };
function accountCard(kind: AccountKind): HTMLElement {
  const item: AccountItem | undefined = view.accounts?.items.find((a) => a.kind === kind);
  const status = view.accountStatus.get(kind);
  const card = el('div', 'acct');
  const head = el('div', 'acct-head');
  const dot = el('span', `dot${item?.connected ? ' on' : ''}`);
  head.append(dot, el('span', 'name', ACCOUNT_LABEL[kind]));
  if (item?.connected) head.append(el('span', 'badge', item.plan ? `${item.plan}` : 'connected'));
  card.append(head);
  if (item?.connected && (item.email || item.source)) card.append(el('div', 'q-note', [item.email, item.source ? `via ${item.source}` : ''].filter(Boolean).join(' · ')));
  if (status?.phase === 'waiting-browser') {
    card.append(el('div', 'q-note', status.message ?? 'Finish signing in in your browser…'));
    if (status.userCode) {
      const r = el('div', 'acct-actions');
      r.append(el('span', 'code', status.userCode), button('btn', 'Copy', () => void navigator.clipboard?.writeText(status.userCode ?? '')));
      card.append(r);
    }
    const actions = el('div', 'acct-actions');
    if (status.url) actions.append(button('btn primary', 'Open the page', () => post({ type: 'open-external', url: status.url ?? '' })));
    actions.append(button('btn', 'Cancel', () => post({ type: 'account-cancel', kind })));
    card.append(actions);
    const form = el('div', 'inline-input');
    const field = document.createElement('input');
    field.placeholder = kind === 'claude' ? 'Paste code or redirect URL' : 'Paste redirect URL (optional)';
    form.append(field, button('btn', 'Validate', () => { if (field.value.trim()) post({ type: 'account-submit-code', kind, code: field.value.trim() }); }));
    card.append(form);
    return card;
  }
  if (status?.phase === 'error') card.append(el('div', 'q-note err', status.message ?? 'Sign-in failed'));
  const actions = el('div', 'acct-actions');
  if (item?.connected) {
    actions.append(button('btn', 'Sign in again', () => post({ type: 'account-connect', kind, method: 'oauth' })));
    actions.append(button('btn danger', 'Disconnect', () => post({ type: 'account-disconnect', kind })));
  } else {
    actions.append(button('btn primary', 'Sign in', () => post({ type: 'account-connect', kind, method: 'oauth' })));
    const canImport = kind === 'claude' ? view.accounts?.available?.importClaudeCli : view.accounts?.available?.importCodexCli;
    if (canImport) actions.append(button('btn', `Import from ${kind === 'claude' ? 'Claude Code' : 'Codex CLI'}`, () => post({ type: 'account-connect', kind, method: 'import-cli' })));
  }
  card.append(actions);
  return card;
}
function renderQuotaPanel(): void {
  const panel = el('div', 'panel');
  panel.setAttribute('role', 'dialog');
  const q = view.quota;
  const active = activeQuota();
  if (!q || q.providers.length === 0) {
    panel.append(el('div', 'q-note', q?.error ? `Quota data unavailable: ${q.error}` : 'No quota data available'));
  } else {
    if (active) panel.append(quotaSection(active, true));
    for (const p of q.providers) if (p !== active) panel.append(quotaSection(p, false));
  }
  const h = el('h3', '', 'Subscriptions');
  h.style.marginTop = '10px';
  panel.append(h);
  panel.append(accountCard('claude'), accountCard('codex'));
  popover.replaceChildren(panel);
}
quotaRing.addEventListener('click', () => {
  if (popOwner === quotaRing) return closePopover();
  post({ type: 'accounts-refresh' });
  openCustom(quotaRing, renderQuotaPanel, { width: 264 });
});

/* ---------------- composer ---------------- */
function renderComposer(): void {
  const busy = view.state.status === 'running';
  sendButton.dataset.running = String(busy);
  sendButton.title = busy ? 'Stop' : 'Send (Enter)';
  sendButton.innerHTML = icon(busy ? 'stop' : 'arrow-up');
  sendButton.disabled = !busy && input.value.trim() === '';
  const agent = view.agents.find((a) => a.id === view.currentAgent);
  $('agent-label').textContent = agent?.name ?? view.currentAgent ?? 'Build';
  const model = currentModelOption();
  $('model-label').textContent = model?.name ?? (view.currentModel ? view.currentModel.modelID : connectedModels().length ? 'Select model' : 'Connect a provider');
  statusEl.dataset.status = view.connection.status;
  statusEl.replaceChildren(el('span', 'dot'));
  const parts = [view.connection.detail ?? (view.connection.status === 'ready' ? 'Connected' : view.connection.status)];
  if (view.server?.version) parts.push(`OpenCode v${view.server.version}`);
  statusEl.append(el('span', '', parts.filter(Boolean).join(' · ')));
}
function renderChips(): void {
  chipsEl.replaceChildren();
  const chip = (label: string, onRemove: () => void): void => {
    const c = el('span', 'chip');
    const b = document.createElement('button');
    b.title = 'Remove';
    b.innerHTML = icon('x');
    b.addEventListener('click', onRemove);
    c.append(el('span', '', label), b);
    chipsEl.append(c);
  };
  for (const f of view.context) chip(f.name ?? f.uri.split('/').pop() ?? f.uri, () => post({ type: 'clear-context' }));
  pendingParts.forEach((p, i) => chip(`${p.kind === 'agent' ? '@' : ''}${p.label ?? p.value}`, () => { pendingParts.splice(i, 1); renderChips(); }));
}

/* ---------------- banners: permissions + provider auth ---------------- */
function renderBanners(): void {
  bannersEl.replaceChildren();
  for (const p of view.permissions.values()) {
    const b = el('div', 'banner');
    const head = el('div', 'b-head');
    const ic = el('span', 'ic');
    ic.innerHTML = icon('shield');
    head.append(ic, el('span', '', p.title || `Allow ${p.tool}?`));
    b.append(head);
    if (p.message) b.append(el('div', 'q-note', p.message));
    if (p.patterns.length) b.append(el('pre', '', p.patterns.join('\n')));
    const actions = el('div', 'b-actions');
    const reply = (r: 'once' | 'always' | 'reject'): void => {
      post({ type: 'permission-reply', id: p.id, reply: r, sessionID: p.sessionID });
      view.permissions.delete(p.id);
      renderBanners();
    };
    actions.append(button('btn', 'Reject', () => reply('reject')), button('btn', 'Always allow', () => reply('always')), button('btn primary', 'Allow once', () => reply('once')));
    b.append(actions);
    bannersEl.append(b);
  }
  const a = view.auth;
  if (a && a.phase !== 'done') {
    const b = el('div', 'banner');
    const head = el('div', 'b-head');
    const ic = el('span', 'ic');
    ic.innerHTML = icon(a.phase === 'error' ? 'alert' : 'key');
    head.append(ic, el('span', '', `Connect ${providerName(a.integrationID)}`));
    b.append(head);
    if (a.instructions) b.append(el('div', 'q-note', a.instructions));
    if (a.message) b.append(el('div', `q-note${a.phase === 'error' ? ' err' : ''}`, a.message));
    const actions = el('div', 'b-actions');
    if (a.url) actions.append(button('btn primary', 'Open the page', () => post({ type: 'open-external', url: a.url ?? '' })));
    actions.append(button('btn', a.phase === 'error' ? 'Close' : 'Dismiss', () => { view.auth = undefined; renderBanners(); }));
    if (a.phase === 'code' || a.phase === 'url' || a.phase === 'waiting') {
      const form = el('div', 'inline-input');
      const field = document.createElement('input');
      field.placeholder = 'Paste the authorization code';
      form.append(field, button('btn', 'Validate', () => { if (field.value.trim()) post({ type: 'provider-oauth-code', providerID: a.integrationID, code: field.value.trim() }); }));
      b.append(form);
    }
    b.append(actions);
    bannersEl.append(b);
  }
}
function providerName(id: string): string {
  return view.integrations.find((p) => p.id === id || p.providerIDs.includes(id))?.name ?? view.catalogProviders.find((p) => p.id === id)?.name ?? id;
}

/* ---------------- floating panels ---------------- */
interface PopItem { id: string; name: string; meta?: string; group?: string; selected?: boolean; kindIcon?: string; onPick: () => void }
let popOwner: HTMLElement | undefined;
/** Keyboard state of the open list (used by the composer autocomplete too). */
let popNav: { move: (d: number) => void; pick: () => boolean } | undefined;
function closePopover(): void {
  popover.hidden = true;
  popOwner?.setAttribute('aria-expanded', 'false');
  popOwner = undefined;
  popNav = undefined;
}
function place(owner: HTMLElement, width: number, above: boolean): void {
  const app = $('app').getBoundingClientRect();
  const r = owner.getBoundingClientRect();
  const w = Math.min(width, app.width - 16);
  popover.style.width = `${w}px`;
  const left = owner === quotaRing ? r.right - w : r.left;
  popover.style.left = `${Math.max(8, Math.min(left, app.width - w - 8))}px`;
  if (above) { popover.style.top = ''; popover.style.bottom = `${app.height - r.top + 6}px`; }
  else { popover.style.bottom = ''; popover.style.top = `${r.bottom + 6}px`; }
}
function openCustom(owner: HTMLElement, render: () => void, opts: { width: number; above?: boolean }): void {
  closePopover();
  popOwner = owner;
  owner.setAttribute('aria-expanded', 'true');
  render();
  popover.hidden = false;
  place(owner, opts.width, opts.above ?? owner.getBoundingClientRect().top > 260);
}
function openPopover(owner: HTMLElement, items: PopItem[], opts: { search?: boolean; placeholder?: string; above?: boolean; footer?: HTMLElement; keepFocus?: boolean }): void {
  if (popOwner === owner && !opts.keepFocus) return closePopover();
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
      if (it.kindIcon) {
        const k = el('span', 'kind');
        k.innerHTML = icon(it.kindIcon);
        b.append(k);
      } else {
        const ck = el('span', 'check');
        if (it.selected) ck.innerHTML = icon('check');
        b.append(ck);
      }
      b.append(el('span', 'name', it.name));
      if (it.meta) b.append(el('span', 'meta', it.meta));
      b.addEventListener('mousedown', (e) => e.preventDefault());
      b.addEventListener('click', () => { closePopover(); it.onPick(); });
      list.append(b);
    });
    list.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' });
  };
  popNav = {
    move: (d) => { active = Math.max(0, Math.min(filtered.length - 1, active + d)); draw(); },
    pick: () => { const it = filtered[active]; if (!it) return false; closePopover(); it.onPick(); return true; },
  };
  if (opts.search) {
    const s = el('div', 'pop-search');
    s.innerHTML = icon('search');
    const q = document.createElement('input');
    q.placeholder = opts.placeholder ?? 'Search';
    q.addEventListener('input', () => { query = q.value.toLowerCase(); active = 0; draw(); });
    q.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') { popNav?.move(1); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { popNav?.move(-1); e.preventDefault(); }
      else if (e.key === 'Enter') { popNav?.pick(); e.preventDefault(); }
      else if (e.key === 'Escape') { closePopover(); input.focus(); }
    });
    s.append(q);
    popover.append(s);
    setTimeout(() => q.focus(), 0);
  }
  popover.append(list);
  if (opts.footer) popover.append(opts.footer);
  draw();
  popover.hidden = false;
  place(owner, Math.max(240, owner.getBoundingClientRect().width), opts.above ?? false);
}
document.addEventListener('mousedown', (e) => {
  const t = e.target as Node;
  if (!popover.hidden && !popover.contains(t) && !popOwner?.contains(t)) closePopover();
});
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !popover.hidden) closePopover(); });

/* ---------------- model / provider pickers ---------------- */
function connectedModels(): ModelOption[] {
  const connected = new Set(view.catalogProviders.filter((p) => p.connected).map((p) => p.id));
  return connected.size ? view.models.filter((m) => connected.has(m.providerID)) : view.models;
}
function footerLink(label: string, iconName: string, onClick: () => void): HTMLElement {
  const f = el('div', 'pop-foot');
  const b = el('button', 'pop-item');
  const k = el('span', 'kind');
  k.innerHTML = icon(iconName);
  b.append(k, el('span', 'name', label));
  b.addEventListener('click', () => { closePopover(); onClick(); });
  f.append(b);
  return f;
}
modelTrigger.addEventListener('click', () => {
  const items: PopItem[] = connectedModels().map((m) => ({
    id: `${m.providerID}/${m.modelID}`, name: m.name, group: m.providerName ?? m.providerID,
    meta: m.contextLimit ? fmt(m.contextLimit) : undefined,
    selected: m.providerID === view.currentModel?.providerID && m.modelID === view.currentModel?.modelID,
    onPick: () => { view.currentModel = { providerID: m.providerID, modelID: m.modelID }; post({ type: 'select-model', providerID: m.providerID, modelID: m.modelID }); renderComposer(); renderHeader(); },
  }));
  openPopover(modelTrigger, items, { search: true, placeholder: 'Search models', above: true, footer: footerLink('Connect a provider…', 'plug', openProviders) });
});
function openProviders(): void {
  post({ type: 'list-providers' });
  const items: PopItem[] = [];
  const sorted = [...view.integrations].sort((a, b) => Number(b.connected) - Number(a.connected) || a.name.localeCompare(b.name));
  for (const p of sorted) {
    if (p.methods.length === 0 && !p.connected) continue;
    for (const m of p.methods) {
      items.push({
        id: `${p.id}:${m.id}`, name: `${p.name} — ${m.label}`, group: p.connected ? 'Connected' : 'Available',
        meta: p.connected ? '✓' : undefined, kindIcon: m.kind === 'key' ? 'key' : 'plug',
        onPick: () => { view.auth = { type: 'provider-auth', phase: 'waiting', integrationID: p.id, methodID: m.id, message: 'Starting…' }; renderBanners(); post({ type: 'connect-provider', providerID: p.id, method: m.id }); },
      });
    }
    if (p.connected) items.push({ id: `${p.id}:disconnect`, name: `Disconnect ${p.name}`, group: 'Connected', kindIcon: 'x', onPick: () => post({ type: 'disconnect-provider', providerID: p.id }) });
  }
  openPopover(modelTrigger, items, { search: true, placeholder: 'Search providers', above: true, footer: footerLink('Subscriptions (Claude / Codex)…', 'key', () => quotaRing.click()) });
}
agentTrigger.addEventListener('click', () => {
  openPopover(agentTrigger, view.agents.map((a) => ({
    id: a.id, name: a.name, selected: a.id === view.currentAgent, meta: a.description?.slice(0, 40),
    onPick: () => { view.currentAgent = a.id; post({ type: 'select-agent', agent: a.id }); renderComposer(); },
  })), { above: true });
});
sessionTrigger.addEventListener('click', () => {
  const items: PopItem[] = [
    { id: '__new', name: '+ New session', onPick: () => post({ type: 'new-session' }) },
    ...view.sessions.filter((s) => !s.parentID).map((s) => ({
      id: s.id, name: s.title || s.id, selected: s.id === view.currentSession,
      meta: s.updated ? new Date(s.updated).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : undefined,
      onPick: () => { view.currentSession = s.id; post({ type: 'select-session', sessionID: s.id }); },
    })),
  ];
  openPopover(sessionTrigger, items, { search: true, placeholder: 'Search sessions' });
});
backButton.addEventListener('click', () => { if (view.state.parentSessionID) post({ type: 'select-session', sessionID: view.state.parentSessionID }); });

/* "+" menu: add context */
addButton.addEventListener('click', () => {
  openPopover(addButton, [
    { id: 'editor', name: 'Current file / selection', kindIcon: 'file', onPick: () => post({ type: 'add-context' }) },
    { id: 'mention', name: 'File or agent…  (@)', kindIcon: 'search', onPick: () => insertTrigger('@') },
    { id: 'command', name: 'Command…  (/)', kindIcon: 'slash', onPick: () => insertTrigger('/') },
  ], { above: true });
});
function insertTrigger(ch: string): void {
  const pos = input.selectionStart ?? input.value.length;
  const before = input.value.slice(0, pos);
  const pad = before && !/\s$/.test(before) ? ' ' : '';
  input.value = `${before}${pad}${ch}${input.value.slice(pos)}`;
  const caret = before.length + pad.length + 1;
  input.focus();
  input.setSelectionRange(caret, caret);
  onInput();
}

/* ---------------- autocomplete: / commands and @ mentions ---------------- */
let suggest: { kind: '/' | '@'; start: number; query: string } | undefined;
let mentionTimer: ReturnType<typeof setTimeout> | undefined;
function currentTrigger(): typeof suggest {
  const pos = input.selectionStart ?? 0;
  const before = input.value.slice(0, pos);
  const slash = /^\/(\S*)$/.exec(before);
  if (slash) return { kind: '/', start: 0, query: slash[1] };
  const at = /(^|\s)@([^\s@]*)$/.exec(before);
  if (at) return { kind: '@', start: before.length - at[2].length - 1, query: at[2] };
  return undefined;
}
function replaceTrigger(text: string): void {
  if (!suggest) return;
  const end = input.selectionStart ?? input.value.length;
  input.value = `${input.value.slice(0, suggest.start)}${text}${input.value.slice(end)}`;
  const caret = suggest.start + text.length;
  input.setSelectionRange(caret, caret);
  suggest = undefined;
  input.focus();
  autoResize();
}
function showCommands(query: string): void {
  const q = query.toLowerCase();
  const items: PopItem[] = view.commands
    .filter((c) => c.name.toLowerCase().includes(q))
    .slice(0, 50)
    .map((c) => ({ id: c.name, name: `/${c.name}`, meta: c.description?.slice(0, 48), kindIcon: 'slash', onPick: () => replaceTrigger(`/${c.name} `) }));
  if (!items.length) return closePopover();
  openPopover(composerEl, items, { above: true, keepFocus: true });
}
function showMentions(query: string, results: MentionItem[]): void {
  const items: PopItem[] = results.map((m) => ({
    id: `${m.kind}:${m.value}`, name: m.label, meta: m.detail?.slice(0, 40),
    kindIcon: m.kind === 'file' ? 'file' : m.kind === 'agent' ? 'bot' : 'symbol',
    group: m.kind === 'file' ? 'Files' : m.kind === 'agent' ? 'Agents' : 'Symbols',
    onPick: () => {
      const label = m.kind === 'agent' ? (m.agentID ?? m.label) : m.label;
      replaceTrigger(`@${label} `);
      if (m.kind === 'file' || m.kind === 'agent') {
        pendingParts.push({ kind: m.kind, value: m.kind === 'agent' ? (m.agentID ?? m.value) : (m.path ?? m.value), label, detail: m.detail });
        renderChips();
      }
    },
  }));
  if (!items.length) { if (query) closePopover(); return; }
  openPopover(composerEl, items, { above: true, keepFocus: true });
}
function onInput(): void {
  autoResize();
  suggest = currentTrigger();
  if (!suggest) { if (popOwner === composerEl) closePopover(); return; }
  if (suggest.kind === '/') { showCommands(suggest.query); return; }
  const q = suggest.query;
  if (mentionTimer) clearTimeout(mentionTimer);
  mentionTimer = setTimeout(() => post({ type: 'search-mentions', query: q, limit: 30 }), 120);
}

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
  const cmd = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  const known = cmd && view.commands.some((c) => c.name === cmd[1]);
  const parts = pendingParts.filter((p) => text.includes(`@${p.label ?? p.value}`) || p.kind === 'file');
  post({ type: 'send', text, parts: parts.length ? parts : undefined, command: known && cmd ? { name: cmd[1], args: cmd[2] ?? '' } : undefined });
  input.value = '';
  pendingParts = [];
  renderChips();
  stickToBottom = true;
  closePopover();
  autoResize();
}
sendButton.addEventListener('click', submit);
input.addEventListener('input', onInput);
input.addEventListener('keydown', (e) => {
  if (popOwner === composerEl && popNav) {
    if (e.key === 'ArrowDown') { popNav.move(1); e.preventDefault(); return; }
    if (e.key === 'ArrowUp') { popNav.move(-1); e.preventDefault(); return; }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { if (popNav.pick()) { e.preventDefault(); return; } }
    if (e.key === 'Escape') { closePopover(); e.preventDefault(); return; }
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
});
$('new-session').addEventListener('click', () => post({ type: 'new-session' }));
messagesEl.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement | null)?.closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) post({ type: 'open-external', url: href });
});

/* ---------------- host messages ---------------- */
window.addEventListener('message', (event: MessageEvent<Incoming>) => {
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
      if (m.providers) view.catalogProviders = m.providers;
      renderHeader(); renderComposer();
      return;
    case 'commands':
      view.commands = m.commands;
      return;
    case 'providers':
      view.integrations = m.providers;
      return;
    case 'mention-results':
      if (suggest?.kind === '@' && suggest.query === m.query) showMentions(m.query, m.items);
      return;
    case 'provider-auth':
      view.auth = m;
      if (m.phase === 'done') { view.auth = undefined; post({ type: 'list-providers' }); }
      renderBanners();
      return;
    case 'permission':
      view.permissions.set(m.id, m);
      renderBanners();
      return;
    case 'permission-dismissed':
      view.permissions.delete(m.id);
      renderBanners();
      return;
    case 'context-pending':
      view.context = m.files; renderChips();
      return;
    case 'connection':
      view.connection = { status: m.status, detail: m.detail }; renderComposer();
      if (m.status === 'ready') { post({ type: 'list-commands' }); post({ type: 'list-providers' }); }
      return;
    case 'error':
      view.connection = { status: 'error', detail: m.message }; renderComposer();
      return;
    case 'quota':
      view.quota = m; renderQuotaRing();
      return;
    case 'accounts':
      view.accounts = m;
      if (popOwner === quotaRing) renderQuotaPanel();
      return;
    case 'account-status':
      if (m.phase === 'done') view.accountStatus.delete(m.kind); else view.accountStatus.set(m.kind, m);
      if (popOwner === quotaRing) renderQuotaPanel();
      return;
  }
});

hydrateIcons();
renderMessages(); renderHeader(); renderComposer(); renderChips(); renderBanners(); autoResize();
post({ type: 'ready' });
setInterval(() => { if (popOwner === quotaRing) renderQuotaPanel(); }, 30_000);
