/** Providers sheet: subscriptions (Claude / Codex), connected providers, add a provider, custom API. */
import { button, el, iconEl, matches } from './dom';
import { openSheet, refreshSheet, searchBox } from './overlay';
import { POPULAR, post, store, type IntegrationRow } from './store';
import type { AccountItem, AccountKind } from './protocolQuota';

let query = '';
let openRow: string | undefined; // integration whose connect methods are expanded
let keyFor: { id: string; method: string } | undefined;

const SUBS: Array<{ kind: AccountKind; name: string; integration: string; hint: string }> = [
  { kind: 'claude', name: 'Claude Pro / Max', integration: 'anthropic', hint: 'Use your Claude subscription with Anthropic models.' },
  { kind: 'codex', name: 'ChatGPT Plus / Pro (Codex)', integration: 'openai', hint: 'Use your ChatGPT subscription with OpenAI models.' },
];

export function openProviders(): void {
  post({ type: 'list-providers' });
  post({ type: 'accounts-refresh' });
  openSheet('providers', 'Providers', render);
}

function modelCount(row: IntegrationRow): number {
  return store.catalogProviders.filter((p) => row.providerIDs.includes(p.id) || p.id === row.id).reduce((n, p) => n + (p.modelCount ?? 0), 0);
}

function render(body: HTMLElement): void {
  /* ---- subscriptions ---- */
  body.append(sectionTitle('Subscriptions', 'Sign in with your plan instead of an API key.'));
  const subs = el('div', 'card');
  for (const s of SUBS) subs.append(subscriptionRow(s));
  body.append(subs);

  /* ---- connected ---- */
  const connected = store.integrations.filter((r) => r.connected).sort((a, b) => popularity(a) - popularity(b) || a.name.localeCompare(b.name));
  body.append(sectionTitle(`Connected · ${connected.length}`));
  const conn = el('div', 'card');
  if (!connected.length) conn.append(el('div', 'card-empty', 'No provider connected yet.'));
  for (const row of connected) conn.append(connectedRow(row));
  body.append(conn);

  /* ---- add ---- */
  body.append(sectionTitle('Add a provider'));
  const s = searchBox('Search 300+ providers', (q) => { query = q; refreshSheet('providers'); }, false);
  const input = s.querySelector('input')!;
  input.value = query;
  input.dataset.focusKey = 'prov-q';
  body.append(s);
  const avail = store.integrations
    .filter((r) => !r.connected && r.methods.length > 0 && matches(query, [r.name, r.id]))
    .sort((a, b) => popularity(a) - popularity(b) || a.name.localeCompare(b.name));
  const list = el('div', 'card');
  const limit = query ? 60 : 12;
  for (const row of avail.slice(0, limit)) list.append(availableRow(row));
  if (avail.length > limit) list.append(el('div', 'card-empty', `${avail.length - limit} more — refine the search.`));
  if (!avail.length) list.append(el('div', 'card-empty', 'No provider matches.'));
  body.append(list);

  /* ---- custom ---- */
  body.append(sectionTitle('Custom provider', 'Any OpenAI-compatible endpoint (local server, proxy, gateway…).'));
  body.append(customForm());
}

const popularity = (r: IntegrationRow): number => {
  const i = POPULAR.findIndex((p) => p === r.id || r.providerIDs.includes(p));
  return i < 0 ? 99 : i;
};

function sectionTitle(title: string, hint?: string): HTMLElement {
  const h = el('div', 'section-title');
  h.append(el('h4', '', title));
  if (hint) h.append(el('p', 'sheet-hint', hint));
  return h;
}

/* ---------------- subscription rows ---------------- */
function subscriptionRow(s: (typeof SUBS)[number]): HTMLElement {
  const item: AccountItem | undefined = store.accounts?.items.find((a) => a.kind === s.kind);
  const status = store.accountStatus.get(s.kind);
  const row = el('div', 'card-row tall');
  const dot = el('span', `dot${item?.connected ? ' on' : status?.phase === 'error' ? ' err' : ''}`);
  const info = el('div', 'grow');
  const title = el('div', 'row-title');
  title.append(el('span', '', s.name));
  if (item?.connected && item.plan) title.append(el('span', 'badge', item.plan));
  info.append(title);
  const sub = item?.connected ? [item.email, item.source ? `via ${item.source}` : undefined].filter(Boolean).join(' · ') || 'Connected' : s.hint;
  info.append(el('div', 'row-sub', sub));
  row.append(dot, info);
  const actions = el('div', 'row-actions');
  if (status?.phase === 'waiting-browser') {
    actions.append(button('btn', 'Cancel', () => post({ type: 'account-cancel', kind: s.kind })));
  } else if (item?.connected) {
    actions.append(button('btn', 'Sign in again', () => post({ type: 'account-connect', kind: s.kind, method: 'oauth' })));
    actions.append(button('btn danger', 'Disconnect', () => post({ type: 'account-disconnect', kind: s.kind })));
  } else {
    const canImport = s.kind === 'claude' ? store.accounts?.available?.importClaudeCli : store.accounts?.available?.importCodexCli;
    if (canImport) actions.append(button('btn', 'Import CLI login', () => post({ type: 'account-connect', kind: s.kind, method: 'import-cli' })));
    actions.append(button('btn primary', 'Sign in', () => post({ type: 'account-connect', kind: s.kind, method: 'oauth' })));
  }
  row.append(actions);
  const wrap = el('div', 'row-block');
  wrap.append(row);
  if (status?.phase === 'waiting-browser') wrap.append(flowBox(s.kind, status.message, status.url, status.userCode));
  if (status?.phase === 'error') wrap.append(el('div', 'flow-note err', status.message ?? 'Sign-in failed.'));
  return wrap;
}

function flowBox(kind: AccountKind, message?: string, url?: string, userCode?: string): HTMLElement {
  const box = el('div', 'flow');
  box.append(el('div', 'flow-note', message ?? 'Finish signing in in your browser.'));
  if (userCode) {
    const c = el('div', 'flow-code');
    c.append(el('span', 'code', userCode), button('btn', 'Copy', () => void navigator.clipboard?.writeText(userCode)));
    box.append(c);
  }
  const f = el('div', 'inline-input');
  const field = el('input');
  field.placeholder = kind === 'claude' ? 'Paste the code or redirect URL' : 'Paste the redirect URL (if the page did not return)';
  field.dataset.focusKey = `flow-${kind}`;
  f.append(field);
  if (url) f.append(button('btn', 'Open page', () => post({ type: 'open-external', url })));
  f.append(button('btn primary', 'Validate', () => { if (field.value.trim()) post({ type: 'account-submit-code', kind, code: field.value.trim() }); }));
  box.append(f);
  return box;
}

/* ---------------- connected rows ---------------- */
function connectedRow(row: IntegrationRow): HTMLElement {
  const wrap = el('div', 'row-block');
  const r = el('div', 'card-row tall');
  r.append(el('span', 'dot on'));
  const info = el('div', 'grow');
  const title = el('div', 'row-title');
  title.append(el('span', '', row.name));
  const source = row.connections[0]?.method ?? row.source;
  if (source) title.append(el('span', 'tag', source === 'key' ? 'API key' : source === 'oauth' ? 'account' : source));
  if (row.subscription) title.append(el('span', 'tag', 'subscription'));
  info.append(title);
  const n = modelCount(row);
  const labels = row.connections.map((c) => c.label).filter(Boolean);
  info.append(el('div', 'row-sub', [n ? `${n} models` : undefined, labels.join(', ') || undefined].filter(Boolean).join(' · ')));
  r.append(info);
  const actions = el('div', 'row-actions');
  if (row.methods.length) actions.append(button('btn', 'Add account', () => { openRow = openRow === row.id ? undefined : row.id; refreshSheet('providers'); }));
  if (row.connections.length) actions.append(button('btn danger', 'Disconnect', () => post({ type: 'disconnect-provider', providerID: row.id })));
  r.append(actions);
  wrap.append(r);
  const creds = store.credentials.filter((c) => c.integrationID === row.id);
  if (creds.length > 1) {
    for (const c of creds) {
      const cr = el('div', 'sub-row');
      cr.append(el('span', `dot${c.active ? ' on' : ''}`), el('span', 'grow', c.label || c.id));
      if (!c.active) cr.append(button('link', 'Use', () => post({ type: 'credential-activate', id: c.id })));
      cr.append(button('link danger', 'Remove', () => post({ type: 'credential-remove', id: c.id })));
      wrap.append(cr);
    }
  }
  if (openRow === row.id) wrap.append(methods(row));
  return wrap;
}

/* ---------------- available rows ---------------- */
function availableRow(row: IntegrationRow): HTMLElement {
  const wrap = el('div', 'row-block');
  const r = el('div', 'card-row');
  const info = el('div', 'grow');
  const title = el('div', 'row-title');
  title.append(el('span', '', row.name));
  if (row.id === 'opencode' || row.id === 'opencode-go') title.append(el('span', 'badge accent', 'Recommended'));
  info.append(title);
  r.append(info);
  r.append(button(openRow === row.id ? 'btn' : 'btn primary', openRow === row.id ? 'Cancel' : 'Connect', () => {
    openRow = openRow === row.id ? undefined : row.id;
    keyFor = undefined;
    if (openRow && row.methods.length === 1) startMethod(row, row.methods[0]);
    refreshSheet('providers');
  }));
  wrap.append(r);
  if (openRow === row.id) wrap.append(methods(row));
  return wrap;
}

type Method = IntegrationRow['methods'][number];
function methods(row: IntegrationRow): HTMLElement {
  const box = el('div', 'flow');
  for (const m of row.methods) {
    if (keyFor?.id === row.id && keyFor.method === m.id) {
      const f = el('div', 'inline-input');
      const field = el('input');
      field.type = 'password';
      field.placeholder = `${row.name} API key`;
      field.dataset.focusKey = `key-${row.id}`;
      const save = (): void => {
        if (!field.value.trim()) return;
        post({ type: 'set-api-key', providerID: row.id, apiKey: field.value.trim() });
        keyFor = undefined;
        openRow = undefined;
        refreshSheet('providers');
      };
      field.addEventListener('keydown', (e) => { if (e.key === 'Enter') save(); });
      f.append(field, button('btn primary', 'Save', save));
      box.append(f);
      setTimeout(() => field.focus(), 0);
      continue;
    }
    const b = button('method', m.label || m.id, () => startMethod(row, m), m.kind === 'key' ? 'key' : 'plug');
    box.append(b);
  }
  return box;
}

function startMethod(row: IntegrationRow, m: Method): void {
  if (m.kind === 'key') {
    keyFor = { id: row.id, method: m.id };
    refreshSheet('providers');
    return;
  }
  store.auth = { type: 'provider-auth', phase: 'waiting', integrationID: row.id, methodID: m.id, message: 'Starting…' };
  post({ type: 'connect-provider', providerID: row.id, method: m.id });
  openRow = undefined;
  refreshSheet('providers');
}

/* ---------------- custom provider ---------------- */
const draft = { name: '', id: '', baseURL: '', apiKey: '', models: '' };
function customForm(): HTMLElement {
  const card = el('div', 'card form');
  for (const c of store.customProviders) {
    const r = el('div', 'card-row');
    r.append(iconEl('server', 'kind'), el('span', 'grow', `${c.name ?? c.id}`), el('span', 'meta', c.baseURL ?? ''));
    r.append(button('link', 'Edit', () => {
      Object.assign(draft, { name: c.name ?? '', id: c.id, baseURL: c.baseURL ?? '', apiKey: '', models: (c.models ?? []).map((m) => m.id).join(', ') });
      refreshSheet('providers');
    }));
    card.append(r);
  }
  const field = (label: string, k: keyof typeof draft, placeholder: string, type = 'text'): void => {
    const l = el('label', 'field');
    l.append(el('span', '', label));
    const i = el('input');
    i.type = type;
    i.placeholder = placeholder;
    i.value = draft[k];
    i.dataset.focusKey = `custom-${k}`;
    i.addEventListener('input', () => {
      draft[k] = i.value;
      if (k === 'name' && !idTouched) { draft.id = i.value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''); const idInput = card.querySelector<HTMLInputElement>('[data-focus-key="custom-id"]'); if (idInput) idInput.value = draft.id; }
      if (k === 'id') idTouched = true;
    });
    l.append(i);
    card.append(l);
  };
  field('Display name', 'name', 'My local LLM');
  field('Provider ID', 'id', 'my-llm');
  field('Base URL', 'baseURL', 'http://localhost:11434/v1');
  field('API key (optional)', 'apiKey', 'sk-…', 'password');
  field('Model IDs (comma separated)', 'models', 'qwen3-coder, llama-4');
  const actions = el('div', 'row-actions end');
  actions.append(button('btn primary', 'Save provider', () => {
    if (!draft.id || !draft.baseURL) return;
    post({
      type: 'save-custom-provider', id: draft.id, name: draft.name || draft.id, baseURL: draft.baseURL, apiKey: draft.apiKey || undefined,
      models: draft.models.split(',').map((s) => s.trim()).filter(Boolean).map((id) => ({ id, name: id })),
    });
    Object.assign(draft, { name: '', id: '', baseURL: '', apiKey: '', models: '' });
    idTouched = false;
  }));
  card.append(actions);
  return card;
}
let idTouched = false;
