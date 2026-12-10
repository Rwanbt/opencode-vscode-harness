/** One context popover: total window occupancy, prompt, tool definitions and messages. */
import { button, el, fmt, iconEl, ringSvg } from './dom';
import { contextMeter, type ContextGroup } from './contextMeter';
import { bindMeterPanel, closePopover, footerItem, popover, popOwner } from './overlay';
import type { ContextInspectDTO } from './protocol';
import { currentModelDTO, post, store } from './store';

let anchorEl: HTMLButtonElement;
let pendingSession: string | undefined;
let inspectionFailed = false;

export function initContextPanel(anchor: HTMLButtonElement): void {
  anchorEl = anchor;
  bindMeterPanel(anchor, 'Context', render, inspectCurrentSession);
}

function inspectCurrentSession(): void {
  const sessionID = store.currentSession;
  if (!sessionID || pendingSession === sessionID) return;
  pendingSession = sessionID;
  inspectionFailed = false;
  post({ type: 'inspect-context', sessionID });
}

export function resetContextPanel(): void {
  pendingSession = undefined;
  inspectionFailed = false;
  store.contextInspect = undefined;
  if (popOwner() === anchorEl) closePopover();
}

export function onContextInspect(message: ContextInspectDTO | { sessionID?: string }): void {
  if (!message.sessionID || message.sessionID !== store.currentSession) return;
  pendingSession = undefined;
  inspectionFailed = !('usage' in message);
  if ('usage' in message) store.contextInspect = message;
  renderContextRing();
  if (popOwner() !== anchorEl) return;
  const open = new Set(Array.from(popover.querySelectorAll<HTMLDetailsElement>('details[open]'), (d) => d.dataset.contextKey));
  const scroll = popover.scrollTop;
  const restoreFocus = popover.contains(document.activeElement);
  popover.replaceChildren();
  render(popover);
  popover.querySelectorAll<HTMLDetailsElement>('details[data-context-key]').forEach((details) => {
    details.open = open.has(details.dataset.contextKey);
  });
  if (restoreFocus && !popover.contains(document.activeElement)) popover.focus({ preventScroll: true });
  popover.scrollTop = scroll;
}

/** A completed turn or compaction can change the breakdown. Only read it while visible. */
export function invalidateContextInspect(): void {
  if (popOwner() === anchorEl) inspectCurrentSession();
  else store.contextInspect = undefined;
}

function currentMeter() {
  const usage = store.state.usage;
  return contextMeter(store.contextInspect?.usage, { tokens: usage?.tokens, limit: usage?.limit ?? currentModelDTO()?.contextLimit });
}

export function renderContextRing(): void {
  const { fraction } = currentMeter();
  anchorEl.dataset.level = fraction !== undefined && fraction >= 0.9 ? 'full' : fraction !== undefined && fraction >= 0.7 ? 'warn' : 'ok';
  anchorEl.innerHTML = ringSvg(fraction ?? 0, 20, 8, 2.5);
  anchorEl.firstElementChild?.setAttribute('aria-hidden', 'true');
  anchorEl.setAttribute('aria-label', fraction === undefined ? 'Context usage' : `Context usage ${Math.round(fraction * 100)}%`);
}

const section = (key: string, title: string, count?: string | number): HTMLDetailsElement => {
  const d = el('details', 'q-section ctx-section');
  d.dataset.contextKey = key;
  const sum = el('summary', 'q-head');
  sum.append(el('span', 'name', title));
  if (count !== undefined) sum.append(el('span', 'pct', String(count)));
  sum.append(iconEl('chevron', 'caret'));
  d.append(sum);
  return d;
};

const LABELS: Record<ContextGroup, string> = { system: 'System prompt', tools: 'Tools', messages: 'Messages' };

function usageBlock(): HTMLElement {
  const { limit, tokens, fraction, segments } = currentMeter();
  const box = el('div', 'q-section');
  const head = el('div', 'q-head');
  head.append(el('span', 'name', 'Context'));
  if (fraction !== undefined) head.append(el('span', 'pct', `${Math.round(fraction * 100)} % used`));
  box.append(head);
  if (fraction !== undefined) {
    const bar = el('div', 'q-bar ctx-total');
    bar.setAttribute('role', 'meter');
    bar.setAttribute('aria-label', 'Total context usage');
    bar.setAttribute('aria-valuemin', '0');
    bar.setAttribute('aria-valuemax', '100');
    bar.setAttribute('aria-valuenow', String(Math.round(fraction * 100)));
    bar.setAttribute('aria-valuetext', `${tokens} of ${limit} tokens`);
    for (const { kind, width } of segments) {
      const fill = el('i');
      fill.dataset.kind = kind;
      fill.style.width = `${width}%`;
      bar.append(fill);
    }
    box.append(bar);
    for (const { kind } of segments) {
      if (kind === 'total') continue;
      const row = el('div', 'q-row');
      const swatch = el('span', 'sw');
      swatch.dataset.kind = kind;
      row.append(swatch, el('span', 'lbl', LABELS[kind]));
      box.append(row);
    }
  }
  const reading = tokens === undefined ? 'Usage unavailable'
    : limit === undefined ? `${fmt(tokens)} tokens · Context window unknown` : `${fmt(tokens)} / ${fmt(limit)} tokens`;
  const cost = store.state.usage?.cost;
  box.append(el('div', 'q-note', cost === undefined ? reading : `${reading} · $${cost.toFixed(4)}`));
  return box;
}

function render(root: HTMLElement): void {
  const info = store.contextInspect;
  const panel = el('div', 'panel ctx');
  panel.append(usageBlock());
  root.append(panel);
  const sessionID = store.currentSession;
  if (sessionID && (currentMeter().fraction ?? 0) >= 0.7) {
    const foot = el('div', 'pop-foot');
    foot.append(footerItem('Compact now', 'context', () => post({ type: 'compact-session', sessionID })));
    root.append(foot);
  }

  if (inspectionFailed) panel.append(el('div', 'q-note', 'Could not refresh context details. Reopen this panel to retry.'));
  if (!info) {
    if (!store.currentSession) panel.append(el('div', 'q-note', 'Open a session to inspect its context.'));
    else if (!inspectionFailed) {
      const wait = el('div', 'ctx-loading');
      wait.append(el('span', 'spinner'), el('span', 'shimmer', 'Reading context…'));
      panel.append(wait);
    }
    return;
  }

  if (info.usage.buckets?.length) {
    const details = section('buckets', 'Token breakdown');
    for (const bucket of info.usage.buckets) {
      const row = el('div', 'q-row');
      row.append(el('span', 'lbl', bucket.label), el('span', '', `${fmt(bucket.tokens)} tokens`));
      details.append(row);
    }
    panel.append(details);
  }
  if (info.note) panel.append(el('div', 'q-note', info.note));

  const sys = section('system', 'System prompt');
  if (info.systemPrompt) {
    sys.append(el('pre', 'ctx-pre', info.systemPrompt));
    const actions = el('div', 'row-actions end');
    actions.append(button('link', 'Copy', () => void navigator.clipboard?.writeText(info.systemPrompt ?? '')));
    sys.append(actions);
  } else {
    sys.append(el('div', 'q-note', 'Not exposed by this server.'));
  }
  panel.append(sys);

  const tools = section('tools', 'Tools', info.tools.length);
  if (info.tools.length === 0) tools.append(el('div', 'q-note', 'No tool reported.'));
  for (const [index, t] of info.tools.entries()) {
    const d = el('details', 'tool-def');
    d.dataset.contextKey = `tool-${index}-${t.name}`;
    const sum = el('summary');
    sum.append(iconEl('tool', 'kind'), el('span', 'name', t.name));
    if (t.source) sum.append(el('span', 'tag', t.source));
    d.append(sum);
    if (t.description) d.append(el('div', 'q-note', t.description));
    if (t.inputSchema) d.append(el('pre', 'ctx-pre sm', t.inputSchema));
    tools.append(d);
  }
  panel.append(tools);

  const msgs = section('messages', 'Messages', info.messages.length);
  for (const m of info.messages) {
    const row = el('div', 'ctx-msg');
    row.append(el('span', `role ${m.role}`, m.role === 'user' ? 'U' : m.role === 'system' ? 'S' : 'A'));
    row.append(el('span', 'grow', m.preview));
    if (m.tokens) row.append(el('span', 'meta', fmt(m.tokens)));
    msgs.append(row);
  }
  panel.append(msgs);
}
