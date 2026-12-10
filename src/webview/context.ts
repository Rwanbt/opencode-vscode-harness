/**
 * Context inspector panel (same aesthetics as the quota panel): context window
 * usage, the system prompt in effect, the tool definitions and the message
 * list with their token sizes — the VS Code counterpart of DSH's context panel.
 */
import { el, fmt, iconEl, ringSvg } from './dom';
import { hoverOpen, openCustom, popOwner } from './overlay';
import { post, store, type ContextInspect } from './store';

let anchorEl: HTMLElement;
let pinned = false;

export function initContextPanel(anchor: HTMLElement): void {
  anchorEl = anchor;
  hoverOpen(anchor, () => openPanel(false));
  anchor.addEventListener('click', () => {
    if (popOwner() === anchor) return;
    pinned = true;
    openPanel(true);
  });
}

function openPanel(pin: boolean): void {
  pinned = pin;
  post({ type: 'inspect-context', sessionID: store.currentSession });
  openCustom(anchorEl, render, { width: 330, alignRight: true, above: false, cls: 'ctx-popover' });
}

export function refreshContextPanel(): void {
  if (popOwner() !== anchorEl || !pinned) return;
  const pop = document.getElementById('popover');
  if (pop) { pop.replaceChildren(); render(pop); }
}

const section = (title: string, opts: { count?: string | number; open?: boolean } = {}): HTMLDetailsElement => {
  const d = el('details', 'ctx-section');
  d.open = opts.open ?? false;
  const sum = el('summary');
  sum.append(el('span', 'grow', title));
  if (opts.count !== undefined) sum.append(el('span', 'count', String(opts.count)));
  sum.append(iconEl('chevron', 'caret'));
  d.append(sum);
  return d;
};

function usageBlock(info: ContextInspect): HTMLElement {
  const usage = info.usage;
  const limit = usage?.limit ?? store.state.usage?.limit;
  const tokens = usage?.tokens ?? store.state.usage?.tokens ?? 0;
  const pct = limit ? Math.min(1, tokens / limit) : 0;
  const head = el('div', 'ctx-head');
  const ringWrap = el('div', 'ctx-ring');
  ringWrap.innerHTML = ringSvg(pct, 26, 10, 3);
  head.append(ringWrap);
  const meta = el('div', 'grow');
  meta.append(el('div', 'ctx-title', limit ? `${fmt(tokens)} / ${fmt(limit)} tokens` : `${fmt(tokens)} tokens`));
  meta.append(el('div', 'row-sub', limit ? `${Math.round(pct * 100)} % of the window used` : 'context window unknown'));
  head.append(meta);
  const box = el('div', 'ctx-usage');
  box.append(head);
  for (const b of usage?.buckets ?? []) {
    const row = el('div', 'q-row');
    const bar = el('div', 'ctx-bar');
    const fill = el('i');
    fill.style.width = `${Math.max(0, Math.min(100, b.percent ?? 0))}%`;
    bar.append(fill);
    const label = el('span', 'lbl', b.label);
    row.append(label, bar, el('span', 'pct', `${Math.round(b.percent ?? 0)} %`), el('span', 'meta', b.tokens ? fmt(b.tokens) : ''));
    box.append(row);
  }
  return box;
}

function render(root: HTMLElement): void {
  const info: ContextInspect | undefined = store.contextInspect;
  const panel = el('div', 'panel ctx');
  panel.append(el('div', 'ctx-header', 'Context'));

  if (!info) {
    const wait = el('div', 'mobile-wait');
    wait.append(el('span', 'spinner'), el('span', 'shimmer', 'Reading context…'));
    panel.append(wait);
    root.append(panel);
    return;
  }

  panel.append(usageBlock(info));
  if (info.note) panel.append(el('div', 'q-note', info.note));

  const sys = section('System prompt', { count: info.systemPrompt ? `${fmt(Math.round((info.systemPrompt.length ?? 0) / 4))} tok` : '—', open: false });
  if (info.systemPrompt) {
    const pre = el('pre', 'ctx-pre', info.systemPrompt);
    sys.append(pre);
    const actions = el('div', 'row-actions end');
    const copy = el('button', 'link', 'Copy');
    copy.addEventListener('click', () => void navigator.clipboard?.writeText(info.systemPrompt ?? ''));
    actions.append(copy);
    sys.append(actions);
  } else {
    sys.append(el('div', 'q-note', 'Not exposed by this server.'));
  }
  panel.append(sys);

  const tools = section('Tools', { count: info.tools.length });
  if (info.tools.length === 0) tools.append(el('div', 'q-note', 'No tool reported.'));
  for (const t of info.tools) {
    const d = el('details', 'tool-def');
    const sum = el('summary');
    sum.append(iconEl('tool', 'kind'), el('span', 'name', t.name));
    if (t.source) sum.append(el('span', 'tag', t.source));
    d.append(sum);
    if (t.description) d.append(el('div', 'q-note', t.description));
    if (t.inputSchema) d.append(el('pre', 'ctx-pre sm', t.inputSchema));
    tools.append(d);
  }
  panel.append(tools);

  const msgs = section('Messages', { count: info.messages.length });
  for (const m of info.messages) {
    const row = el('div', 'ctx-msg');
    row.append(el('span', `role ${m.role}`, m.role === 'user' ? 'U' : m.role === 'system' ? 'S' : 'A'));
    row.append(el('span', 'grow', m.preview));
    if (m.tokens) row.append(el('span', 'meta', fmt(m.tokens)));
    msgs.append(row);
  }
  panel.append(msgs);

  root.append(panel);
}
