import { renderMarkdown } from '../core/markdown';
import { button, el, fmt, hydrateIcons, icon, iconButton, iconEl, ringSvg } from './dom';
import { clientCommands, openMcp, openReview, openSessionMenu, renderTodos, type ClientCommand } from './features';
import { initModels, openEffortPicker, openManageModels, openModelPicker, setVariant } from './models';
import { activeSheet, closePopover, nav, openList, popOwner, refreshSheet, type PopItem } from './overlay';
import { openProviders } from './providers';
import { initQuota, renderQuotaRing } from './quota';
import { initMobile, setTunnel } from './mobile';
import { initContextPanel, refreshContextPanel } from './context';
import { attachHover, enhanceCodeBlocks, onDiagnostics, onHover } from './codeblocks';
import type { HostToWebview, MessageViewDTO, WebviewToHost } from './protocol';
import { currentModelDTO, currentVariant, key, post, sortVariants, store, type MentionItem } from './store';
import type { AccountStatusMessage, AccountsMessage, QuotaMessage } from './protocolQuota';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Incoming = HostToWebview | QuotaMessage | AccountsMessage | AccountStatusMessage | { type: string; [k: string]: any };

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
const ring = $('context-ring');
const sessionTitle = $('session-title');
const agentTrigger = $<HTMLButtonElement>('agent-trigger');
const modelTrigger = $<HTMLButtonElement>('model-trigger');
const effortTrigger = $<HTMLButtonElement>('effort-trigger');
const sessionTrigger = $<HTMLButtonElement>('session-trigger');
const addButton = $<HTMLButtonElement>('add-context');
const backButton = $<HTMLButtonElement>('back-parent');
const bannersEl = $('banners');
const todosEl = $('todos');
const composerEl = $('composer');
const shellTag = $('shell-tag');
const quotaRingEl = $<HTMLButtonElement>('quota-ring');

let pendingParts: NonNullable<Extract<WebviewToHost, { type: 'send' }>['parts']> = [];
let attachments: Array<{ name: string; mime: string; dataUrl: string }> = [];
const openTools = new Set<string>();
let stickToBottom = true;
messagesEl.addEventListener('scroll', () => {
  stickToBottom = messagesEl.scrollHeight - messagesEl.scrollTop - messagesEl.clientHeight < 48;
});

/* ---------------- hooks shared with modules ---------------- */
function refreshAll(): void {
  renderHeader();
  renderComposer();
}
initModels({ changed: refreshAll, openProviders });
initQuota(quotaRingEl, openProviders);
initMobile($<HTMLButtonElement>('phone-button'));
initContextPanel(ring);

/* ---------------- tools ---------------- */
type Tool = MessageViewDTO['tools'][number];
const TOOL_ICON: Record<string, string> = {
  bash: 'terminal', shell: 'terminal', read: 'file', write: 'edit', edit: 'edit', patch: 'edit', multiedit: 'edit', apply_patch: 'edit',
  webfetch: 'globe', websearch: 'globe', glob: 'search', grep: 'search', list: 'list', todowrite: 'todo', todoread: 'todo', task: 'bot', subagent: 'bot',
};
function toolSubtitle(tool: Tool): string {
  const i = tool.input ?? {};
  const v = [i.description, i.command, i.filePath, i.path, i.pattern, i.query, i.url].find((x) => typeof x === 'string' && x !== '');
  return typeof v === 'string' ? v.replace(/^.*\/(?=[^/]+\/[^/]+$)/, '') : '';
}
function toolRow(tool: Tool): HTMLElement {
  const wrap = el('div');
  const d = el('details', 'tool');
  d.dataset.status = tool.status;
  d.open = openTools.has(tool.id);
  d.addEventListener('toggle', () => (d.open ? openTools.add(tool.id) : openTools.delete(tool.id)));
  const s = el('summary');
  s.append(iconEl(tool.status === 'error' ? 'alert' : TOOL_ICON[tool.name.toLowerCase()] ?? 'tool', 'tool-ic'));
  const state = el('span', 'tool-state');
  if (tool.status === 'running' || tool.status === 'streaming') state.append(el('span', 'spinner'));
  s.append(el('span', 'tool-title', tool.name), el('span', 'tool-sub', toolSubtitle(tool)), state);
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
  const reverted = store.revert?.messageID !== undefined && isAfterRevert(m.id);
  if (m.role === 'user') {
    const w = el('div', `user-message${reverted ? ' reverted' : ''}`);
    w.append(el('div', 'user-text', m.text));
    const actions = el('div', 'msg-actions');
    actions.append(iconButton('undo', 'Revert to here (undo this message and its changes)', () => {
      if (store.currentSession) post({ type: 'revert', sessionID: store.currentSession, messageID: m.id, files: true });
    }, 'icon-btn sm'));
    actions.append(iconButton('fork', 'Fork from here', () => {
      if (store.currentSession) post({ type: 'fork-session', sessionID: store.currentSession, before: m.id });
    }, 'icon-btn sm'));
    actions.append(iconButton('edit', 'Edit and resend', () => { input.value = m.text; input.focus(); autoResize(); }, 'icon-btn sm'));
    w.append(actions);
    return w;
  }
  const w = el('div', `assistant${reverted ? ' reverted' : ''}`);
  if (m.text) {
    const md = el('div', 'markdown');
    md.innerHTML = renderMarkdown(m.text); // escapes its input first
    w.append(md);
  }
  for (const t of m.tools) w.append(toolRow(t));
  if (m.error) w.append(el('div', 'message-error', m.error));
  return w;
}
function isAfterRevert(id: string): boolean {
  const idx = store.state.messages.findIndex((x) => x.id === store.revert?.messageID);
  const mine = store.state.messages.findIndex((x) => x.id === id);
  return idx >= 0 && mine >= idx;
}
function renderMessages(): void {
  messagesEl.replaceChildren();
  if (store.state.messages.length === 0) {
    const e = el('div', 'empty');
    const logo = el('div', 'logo');
    logo.innerHTML = icon('logo');
    e.append(logo, el('h2', '', 'OpenCode'), el('p', '', 'Ask anything about your code.'));
    const tips = el('div', 'tips');
    for (const [k, v] of [['/', 'commands'], ['@', 'files & agents'], ['!', 'shell']]) {
      const t = el('span', 'tip-chip');
      t.append(el('kbd', '', k), el('span', '', v));
      tips.append(t);
    }
    e.append(tips);
    messagesEl.append(e);
    return;
  }
  for (const m of store.state.messages) messagesEl.append(renderMessage(m));
  enhanceCodeBlocks(messagesEl);
  for (const pre of Array.from(messagesEl.querySelectorAll<HTMLElement>('pre.code-block'))) attachHover(pre);
  const last = store.state.messages[store.state.messages.length - 1];
  if (store.state.status === 'running' && !(last?.role === 'assistant' && last.text && last.streaming)) {
    const t = el('div', 'thinking');
    t.append(el('span', 'spinner'), el('span', 'shimmer', 'Thinking'));
    messagesEl.append(t);
  }
  if (stickToBottom) messagesEl.scrollTop = messagesEl.scrollHeight;
}

/* ---------------- header ---------------- */
function renderHeader(): void {
  const s = store.sessions.find((x) => x.id === store.currentSession);
  sessionTitle.textContent = store.state.title || s?.title || 'New session';
  backButton.hidden = !store.state.parentSessionID;
  const usage = store.state.usage;
  const limit = usage?.limit ?? currentModelDTO()?.contextLimit;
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
  const fill = el('i');
  fill.style.width = `${pct * 100}%`;
  bar.append(fill);
  tip.append(bar, row('Tokens', limit ? `${fmt(tokens)} / ${fmt(limit)}` : fmt(tokens)));
  if (usage?.cost !== undefined) tip.append(row('Cost', `$${usage.cost.toFixed(4)}`));
  if (pct >= 0.7 && store.currentSession) {
    const sid = store.currentSession;
    tip.append(button('btn sm', 'Compact now', () => post({ type: 'compact-session', sessionID: sid })));
  }
  ring.append(tip);
  ring.setAttribute('aria-label', `Context usage ${Math.round(pct * 100)}%`);
  renderQuotaRing();
}

/* ---------------- composer ---------------- */
function renderComposer(): void {
  const busy = store.state.status === 'running';
  sendButton.dataset.running = String(busy);
  sendButton.title = busy ? 'Stop' : 'Send (Enter)';
  sendButton.innerHTML = icon(busy ? 'stop' : 'arrow-up');
  sendButton.disabled = !busy && input.value.trim() === '' && attachments.length === 0;
  const agent = store.agents.find((a) => a.id === store.currentAgent);
  $('agent-label').textContent = agent?.name ?? store.currentAgent ?? 'Build';
  const model = currentModelDTO();
  $('model-label').textContent = model?.name.replace(/\s*\(latest\)\s*/i, '') ?? (store.currentModel ? store.currentModel.modelID : store.models.length ? 'Select model' : 'Connect a provider');
  effortTrigger.hidden = !model?.variants?.length;
  $('effort-label').textContent = currentVariant() ?? 'default';
  composerEl.dataset.shell = String(store.shellMode);
  shellTag.hidden = !store.shellMode;
  modelTrigger.disabled = store.shellMode;
  statusEl.dataset.status = store.connection.status;
  statusEl.replaceChildren(el('span', 'dot'));
  const parts = [store.connection.detail ?? (store.connection.status === 'ready' ? 'Connected' : store.connection.status)];
  if (store.server?.version) parts.push(`OpenCode v${store.server.version}`);
  statusEl.append(el('span', '', parts.filter(Boolean).join(' · ')));
}
function renderChips(): void {
  chipsEl.replaceChildren();
  const chip = (label: string, iconName: string, onRemove: () => void, thumb?: string): void => {
    const c = el('span', 'chip');
    if (thumb) {
      const img = el('img', 'thumb');
      img.src = thumb;
      img.alt = '';
      c.append(img);
    } else c.append(iconEl(iconName, 'kind'));
    const b = el('button');
    b.title = 'Remove';
    b.innerHTML = icon('x');
    b.addEventListener('click', onRemove);
    c.append(el('span', '', label), b);
    chipsEl.append(c);
  };
  for (const f of store.context) chip(f.name ?? f.uri.split('/').pop() ?? f.uri, 'file', () => post({ type: 'clear-context' }));
  pendingParts.forEach((p, i) => chip(p.label ?? p.value, p.kind === 'agent' ? 'bot' : 'file', () => { pendingParts.splice(i, 1); renderChips(); }));
  attachments.forEach((a, i) => chip(a.name, 'image', () => { attachments.splice(i, 1); renderChips(); renderComposer(); }, a.mime.startsWith('image/') ? a.dataUrl : undefined));
}

/* ---------------- banners ---------------- */
function renderBanners(): void {
  bannersEl.replaceChildren();
  for (const p of store.permissions.values()) {
    const b = el('div', 'banner');
    const head = el('div', 'b-head');
    head.append(iconEl('shield', 'ic'), el('span', '', p.title || `Allow ${p.tool}?`));
    b.append(head);
    if (p.message) b.append(el('div', 'q-note', p.message));
    if (p.patterns.length) b.append(el('pre', '', p.patterns.join('\n')));
    const actions = el('div', 'b-actions');
    const reply = (r: 'once' | 'always' | 'reject'): void => {
      post({ type: 'permission-reply', id: p.id, reply: r, sessionID: p.sessionID });
      store.permissions.delete(p.id);
      renderBanners();
    };
    actions.append(button('btn', 'Reject', () => reply('reject')), button('btn', 'Always allow', () => reply('always')), button('btn primary', 'Allow once', () => reply('once')));
    b.append(actions);
    bannersEl.append(b);
  }
  if (store.revert?.messageID && store.currentSession) {
    const sid = store.currentSession;
    const b = el('div', 'banner compact');
    const head = el('div', 'b-head');
    const n = store.revert.files?.length;
    head.append(iconEl('undo', 'ic muted'), el('span', 'grow', `Reverted${n ? ` · ${n} file${n > 1 ? 's' : ''} restored` : ''}`));
    head.append(button('btn', 'Redo', () => post({ type: 'redo', sessionID: sid })));
    b.append(head);
    bannersEl.append(b);
  }
  const a = store.auth;
  if (a && a.phase !== 'done') {
    const b = el('div', 'banner');
    const head = el('div', 'b-head');
    head.append(iconEl(a.phase === 'error' ? 'alert' : 'key', 'ic'), el('span', 'grow', `Connect ${providerName(a.integrationID)}`));
    head.append(iconButton('x', 'Dismiss', () => { store.auth = undefined; renderBanners(); }, 'icon-btn sm'));
    b.append(head);
    if (a.instructions) b.append(el('div', 'q-note', a.instructions));
    if (a.message) b.append(el('div', `q-note${a.phase === 'error' ? ' err' : ''}`, a.message));
    if (a.phase !== 'error') {
      const form = el('div', 'inline-input');
      const field = el('input');
      field.placeholder = 'Paste the authorization code (if asked)';
      form.append(field);
      if (a.url) form.append(button('btn', 'Open page', () => post({ type: 'open-external', url: a.url ?? '' })));
      form.append(button('btn primary', 'Validate', () => { if (field.value.trim()) post({ type: 'provider-oauth-code', providerID: a.integrationID, code: field.value.trim() }); }));
      b.append(form);
    }
    bannersEl.append(b);
  }
}
function providerName(id: string): string {
  return store.integrations.find((p) => p.id === id || p.providerIDs.includes(id))?.name ?? store.catalogProviders.find((p) => p.id === id)?.name ?? id;
}

/* ---------------- pickers ---------------- */
modelTrigger.addEventListener('click', () => openModelPicker(modelTrigger));
effortTrigger.addEventListener('click', () => openEffortPicker(effortTrigger));
function selectAgent(id: string): void {
  store.currentAgent = id;
  post({ type: 'select-agent', agent: id });
  renderComposer();
}
agentTrigger.addEventListener('click', () => {
  openList(agentTrigger, store.agents.filter((a) => a.mode !== 'subagent').map((a) => ({
    id: a.id, name: a.name, selected: a.id === store.currentAgent, meta: a.description?.slice(0, 40), onPick: () => selectAgent(a.id),
  })), { above: true, width: 260 });
});
sessionTrigger.addEventListener('click', () => {
  const items: PopItem[] = [
    { id: '__new', name: 'New session', kindIcon: 'plus', onPick: () => post({ type: 'new-session' }) },
    ...store.sessions.filter((s) => !s.parentID).map((s) => ({
      id: s.id, name: s.title || s.id, selected: s.id === store.currentSession,
      meta: s.updated ? new Date(s.updated).toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) : undefined,
      onPick: () => { store.currentSession = s.id; post({ type: 'select-session', sessionID: s.id }); },
    })),
  ];
  openList(sessionTrigger, items, { search: true, placeholder: 'Search sessions', width: 320 });
});
backButton.addEventListener('click', () => { if (store.state.parentSessionID) post({ type: 'select-session', sessionID: store.state.parentSessionID }); });
$('session-menu').addEventListener('click', (e) => openSessionMenu(e.currentTarget as HTMLElement, { rename: startRename }));
$('new-session').addEventListener('click', () => post({ type: 'new-session' }));

function startRename(): void {
  const sid = store.currentSession;
  if (!sid) return;
  const field = el('input', 'title-input');
  field.value = sessionTitle.textContent ?? '';
  sessionTrigger.replaceWith(field);
  field.focus();
  field.select();
  const done = (save: boolean): void => {
    if (save) post({ type: 'rename-session', sessionID: sid, title: field.value.trim() });
    field.replaceWith(sessionTrigger);
  };
  field.addEventListener('keydown', (e) => { if (e.key === 'Enter') done(true); if (e.key === 'Escape') done(false); });
  field.addEventListener('blur', () => done(false), { once: true });
}

/* "+" menu */
const filePicker = el('input');
filePicker.type = 'file';
filePicker.multiple = true;
filePicker.accept = 'image/png,image/jpeg,image/gif,image/webp,application/pdf';
filePicker.addEventListener('change', () => { void addFiles(Array.from(filePicker.files ?? [])); filePicker.value = ''; });
addButton.addEventListener('click', () => {
  openList(addButton, [
    { id: 'editor', name: 'Current file / selection', kindIcon: 'file', onPick: () => post({ type: 'add-context' }) },
    { id: 'mention', name: 'File or agent…', meta: '@', kindIcon: 'search', onPick: () => insertTrigger('@') },
    { id: 'image', name: 'Image or PDF…', kindIcon: 'image', onPick: () => filePicker.click() },
    { id: 'command', name: 'Command…', meta: '/', kindIcon: 'slash', onPick: () => insertTrigger('/') },
    { id: 'shell', name: 'Shell command…', meta: '!', kindIcon: 'terminal', onPick: () => setShell(true) },
  ], { above: true, width: 240 });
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

/* ---------------- attachments (paste / drop / picker) ---------------- */
const MAX_INLINE = 20 * 1024 * 1024;
async function addFiles(files: File[]): Promise<void> {
  for (const f of files) {
    if (f.size > MAX_INLINE) { store.connection.detail = `${f.name} is larger than 20 MB`; renderComposer(); continue; }
    const dataUrl = await new Promise<string>((resolve) => { const r = new FileReader(); r.onload = () => resolve(String(r.result)); r.readAsDataURL(f); });
    attachments.push({ name: f.name || 'pasted-image.png', mime: f.type || 'application/octet-stream', dataUrl });
  }
  renderChips();
  renderComposer();
}
input.addEventListener('paste', (e) => {
  const files = Array.from(e.clipboardData?.files ?? []);
  if (files.length) { e.preventDefault(); void addFiles(files); }
});
composerEl.addEventListener('dragover', (e) => { e.preventDefault(); composerEl.dataset.drop = 'true'; });
composerEl.addEventListener('dragleave', () => { composerEl.dataset.drop = 'false'; });
composerEl.addEventListener('drop', (e) => {
  e.preventDefault();
  composerEl.dataset.drop = 'false';
  const files = Array.from(e.dataTransfer?.files ?? []);
  if (files.length) { void addFiles(files); return; }
  const uri = e.dataTransfer?.getData('text/uri-list') || e.dataTransfer?.getData('text/plain');
  if (uri) for (const line of uri.split(/\r?\n/).filter((l) => l && !l.startsWith('#'))) {
    const path = decodeURIComponent(line.replace(/^file:\/\//, ''));
    pendingParts.push({ kind: 'file', value: path, label: path.split('/').pop() });
  }
  renderChips();
});

/* ---------------- shell mode ---------------- */
function setShell(on: boolean): void {
  store.shellMode = on;
  input.placeholder = on ? 'Run a shell command in the workspace…' : 'Ask anything…  / commands · @ files & agents · ! shell';
  renderComposer();
  input.focus();
}

/* ---------------- slash commands & mentions ---------------- */
const cycle = <T,>(list: T[], current: T | undefined): T | undefined => (list.length ? list[(list.indexOf(current as T) + 1) % list.length] : undefined);
const COMMANDS: ClientCommand[] = clientCommands({
  newSession: () => post({ type: 'new-session' }),
  models: () => openModelPicker(modelTrigger),
  manageModels: openManageModels,
  providers: openProviders,
  usage: () => quotaRingEl.click(),
  agentCycle: () => { const next = cycle(store.agents.filter((a) => a.mode !== 'subagent').map((a) => a.id), store.currentAgent); if (next) selectAgent(next); },
  effortCycle: () => {
    const m = currentModelDTO();
    if (!m?.variants?.length) return;
    const next = cycle([undefined as string | undefined, ...sortVariants(m.variants)], currentVariant());
    setVariant(m, next);
  },
  shell: () => setShell(!store.shellMode),
  rename: (t) => { if (store.currentSession) post({ type: 'rename-session', sessionID: store.currentSession, title: t }); },
});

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
  const client = COMMANDS.filter((c) => c.name.includes(q)).map<PopItem>((c) => ({
    id: `c:${c.name}`, name: `/${c.name}`, meta: c.description, kindIcon: 'sparkle', group: 'OpenCode',
    onPick: () => {
      if (c.args) { replaceTrigger(`/${c.name} `); return; }
      input.value = '';
      autoResize();
      suggest = undefined;
      c.run('');
    },
  }));
  const server = store.commands.filter((c) => c.name.toLowerCase().includes(q) && !COMMANDS.some((x) => x.name === c.name)).slice(0, 60).map<PopItem>((c) => ({
    id: `s:${c.name}`, name: `/${c.name}`, meta: c.description?.slice(0, 60), kindIcon: 'slash', group: 'Commands', onPick: () => replaceTrigger(`/${c.name} `),
  }));
  const items = [...client, ...server];
  if (!items.length) return closePopover();
  openList(composerEl, items, { above: true, keepOpen: true, width: composerEl.getBoundingClientRect().width });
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
  openList(composerEl, items, { above: true, keepOpen: true, width: composerEl.getBoundingClientRect().width });
}
function onInput(): void {
  if (!store.shellMode && input.value === '!') { input.value = ''; setShell(true); return; }
  autoResize();
  if (store.shellMode) return;
  suggest = currentTrigger();
  if (!suggest) { if (popOwner() === composerEl) closePopover(); return; }
  if (suggest.kind === '/') { showCommands(suggest.query); return; }
  const q = suggest.query;
  if (mentionTimer) clearTimeout(mentionTimer);
  mentionTimer = setTimeout(() => post({ type: 'search-mentions', query: q, limit: 30 }), 120);
}

/* ---------------- send ---------------- */
function autoResize(): void {
  input.style.height = 'auto';
  input.style.height = `${Math.min(input.scrollHeight, 240)}px`;
  sendButton.disabled = store.state.status !== 'running' && input.value.trim() === '' && attachments.length === 0;
}
function submit(): void {
  if (store.state.status === 'running' && !input.value.trim()) return post({ type: 'abort' });
  const text = input.value;
  if (!text.trim() && !attachments.length) return;
  if (store.shellMode) {
    post({ type: 'run-shell', sessionID: store.currentSession, command: text });
  } else {
    const cmd = /^\/(\S+)(?:\s+([\s\S]*))?$/.exec(text.trim());
    const client = cmd ? COMMANDS.find((c) => c.name === cmd[1]) : undefined;
    if (client && cmd) {
      client.run(cmd[2] ?? '');
    } else {
      const known = cmd && store.commands.some((c) => c.name === cmd[1]);
      const parts = pendingParts.filter((p) => text.includes(`@${p.label ?? p.value}`) || p.kind === 'file');
      post({
        type: 'send', text, parts: parts.length ? parts : undefined,
        command: known && cmd ? { name: cmd[1], args: cmd[2] ?? '' } : undefined,
        attachments: attachments.length ? attachments : undefined,
      });
    }
  }
  input.value = '';
  pendingParts = [];
  attachments = [];
  renderChips();
  stickToBottom = true;
  closePopover();
  autoResize();
}
sendButton.addEventListener('click', () => (store.state.status === 'running' && !input.value.trim() ? post({ type: 'abort' }) : submit()));
input.addEventListener('input', onInput);
input.addEventListener('keydown', (e) => {
  if (popOwner() === composerEl && nav) {
    if (e.key === 'ArrowDown') { nav.move(1); e.preventDefault(); return; }
    if (e.key === 'ArrowUp') { nav.move(-1); e.preventDefault(); return; }
    if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey) { if (nav.pick()) { e.preventDefault(); return; } }
    if (e.key === 'Escape') { closePopover(); e.preventDefault(); return; }
  }
  if (store.shellMode && (e.key === 'Escape' || (e.key === 'Backspace' && input.value === ''))) { setShell(false); e.preventDefault(); return; }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submit(); }
});
document.addEventListener('keydown', (e) => {
  const mod = e.ctrlKey || e.metaKey;
  if (mod && e.key === "'") { e.preventDefault(); openModelPicker(modelTrigger); }
  else if (mod && e.shiftKey && (e.key === 'D' || e.key === 'd')) { e.preventDefault(); COMMANDS.find((c) => c.name === 'effort')?.run(''); }
  else if (mod && e.key === '.') { e.preventDefault(); COMMANDS.find((c) => c.name === 'agent')?.run(''); }
  else if (mod && e.key === ';') { e.preventDefault(); openMcp(); }
});
messagesEl.addEventListener('click', (e) => {
  const a = (e.target as HTMLElement | null)?.closest('a');
  if (!a) return;
  e.preventDefault();
  const href = a.getAttribute('href') ?? '';
  if (/^https?:\/\//i.test(href)) post({ type: 'open-external', url: href });
});

/* ---------------- host messages ---------------- */
window.addEventListener('message', (event: MessageEvent<Incoming>) => {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const m = event.data as any;
  switch (m.type) {
    case 'state':
      if (m.sessionID !== store.currentSession) { openTools.clear(); store.revert = undefined; }
      store.state = m.state;
      store.currentSession = m.sessionID;
      renderMessages(); renderHeader(); renderComposer(); renderTodos(todosEl);
      return;
    case 'sessions':
      store.sessions = m.sessions;
      store.currentSession = m.current ?? store.currentSession;
      renderHeader();
      return;
    case 'catalog':
      store.models = m.models; store.agents = m.agents;
      store.currentModel = m.currentModel ? { ...m.currentModel, variant: m.currentModel.variant ?? store.currentModel?.variant } : undefined;
      store.currentAgent = m.currentAgent; store.server = m.server;
      if (m.providers) store.catalogProviders = m.providers;
      refreshAll(); refreshSheet();
      return;
    case 'models':
      store.models = m.models;
      refreshAll(); refreshSheet('models');
      return;
    case 'model-prefs':
      store.prefs = { favorites: m.favorites ?? [], recent: m.recent ?? [], visibility: m.visibility ?? {}, variants: m.variants ?? store.prefs.variants };
      refreshAll(); refreshSheet('models');
      return;
    case 'commands':
      store.commands = m.commands;
      return;
    case 'providers':
      store.integrations = m.providers;
      refreshSheet('providers');
      return;
    case 'credentials':
      store.credentials = m.items ?? [];
      refreshSheet('providers');
      return;
    case 'custom-providers':
      store.customProviders = m.providers ?? m.items ?? [];
      refreshSheet('providers');
      return;
    case 'mention-results':
      if (suggest?.kind === '@' && suggest.query === m.query) showMentions(m.query, m.items);
      return;
    case 'provider-auth':
      store.auth = m;
      if (m.phase === 'done') { store.auth = undefined; post({ type: 'list-providers' }); }
      renderBanners(); refreshSheet('providers');
      return;
    case 'permission':
      store.permissions.set(m.id, m); renderBanners();
      return;
    case 'permission-dismissed':
      store.permissions.delete(m.id); renderBanners();
      return;
    case 'context-pending':
      store.context = m.files; renderChips();
      return;
    case 'connection':
      store.connection = { status: m.status, detail: m.detail }; renderComposer();
      if (m.status === 'ready') { post({ type: 'list-commands' }); post({ type: 'list-providers' }); }
      return;
    case 'error':
      store.connection = { status: 'error', detail: m.message }; renderComposer();
      return;
    case 'quota':
      store.quota = m; renderQuotaRing();
      return;
    case 'usage-limits':
      store.usage = { info: m.info, readAt: m.readAt }; renderQuotaRing();
      return;
    case 'accounts':
      store.accounts = m; refreshSheet('providers');
      return;
    case 'account-status':
      if (m.phase === 'done') store.accountStatus.delete(m.kind); else store.accountStatus.set(m.kind, m);
      refreshSheet('providers');
      return;
    case 'context-inspect':
      store.contextInspect = m;
      refreshContextPanel();
      return;
    case 'code-diagnostics':
      onDiagnostics(m.files ?? []);
      return;
    case 'code-hover':
      onHover(m.requestId, m.markdown);
      return;
    case 'tunnel':
      setTunnel(m);
      return;
    case 'client-command': {
      const c = COMMANDS.find((x) => x.name === m.name);
      c?.run(m.args ?? '');
      return;
    }
    case 'mcp':
      store.mcp = m.servers ?? []; refreshSheet('mcp');
      return;
    case 'todos':
      if (!m.sessionID || m.sessionID === store.currentSession) { store.todos = m.items ?? []; renderTodos(todosEl); }
      return;
    case 'diff':
      store.diff = m.files ?? []; refreshSheet('review');
      return;
    case 'revert':
      if (!m.sessionID || m.sessionID === store.currentSession) { store.revert = m.messageID ? { messageID: m.messageID, files: m.files } : undefined; renderMessages(); renderBanners(); }
      return;
  }
});

hydrateIcons();
renderMessages(); renderHeader(); renderComposer(); renderChips(); renderBanners(); autoResize();
post({ type: 'ready' });
void activeSheet;
void openReview;
void key;
