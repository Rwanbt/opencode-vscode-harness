/** "Connect your phone": tunnel + QR code popover (mirrors OpenCode Desktop). */
import { button, countdown, el, iconEl } from './dom';
import { openCustom, popOwner } from './overlay';
import { post } from './store';

export interface TunnelState {
  status: 'off' | 'starting' | 'on' | 'error';
  url?: string;
  qrSvg?: string;
  qrPayload?: string;
  expiresAt?: string | number;
  message?: string;
  devices?: Array<{ name?: string; connectedAt?: string | number }>;
}

let state: TunnelState = { status: 'off' };
let btn: HTMLButtonElement;
let copied = false;

export function initMobile(button_: HTMLButtonElement): void {
  btn = button_;
  btn.addEventListener('click', () => {
    post({ type: 'tunnel-status' });
    openCustom(btn, render, { width: 280, alignRight: true, above: false, cls: 'mobile-popover' });
  });
  setInterval(() => { if (popOwner() === btn && state.status === 'on') refresh(); }, 30_000);
}

export function setTunnel(next: TunnelState): void {
  state = next;
  btn.dataset.status = state.status;
  btn.title = state.status === 'on' ? 'Phone access is on' : 'Connect your phone';
  if (popOwner() === btn) refresh();
}

function refresh(): void {
  const pop = document.getElementById('popover');
  if (pop) { pop.replaceChildren(); render(pop); }
}

/** Host-generated QR SVG: keep only <svg> markup made of rect/path elements. */
function safeSvg(markup: string): HTMLElement | undefined {
  const doc = new DOMParser().parseFromString(markup, 'image/svg+xml');
  const svg = doc.documentElement;
  if (svg.nodeName.toLowerCase() !== 'svg' || doc.querySelector('parsererror')) return undefined;
  for (const node of Array.from(svg.querySelectorAll('*'))) {
    if (!['rect', 'path', 'g'].includes(node.nodeName.toLowerCase())) node.remove();
    else for (const a of Array.from(node.attributes)) if (a.name.startsWith('on') || a.name.includes('href')) node.removeAttribute(a.name);
  }
  return document.importNode(svg, true) as unknown as HTMLElement;
}

function render(root: HTMLElement): void {
  const panel = el('div', 'panel mobile');
  const head = el('div', 'mobile-head');
  head.append(iconEl('phone', 'ic'), el('span', 'grow', 'Connect your phone'));
  if (state.status === 'on') head.append(el('span', 'badge accent', 'live'));
  panel.append(head);

  if (state.status === 'off' || state.status === 'error') {
    panel.append(el('p', 'q-note', 'Open a secure tunnel to this OpenCode session, then scan the QR code with your phone to continue the conversation from anywhere.'));
    if (state.status === 'error') panel.append(el('div', 'q-note err', state.message ?? 'Could not start the tunnel.'));
    const a = el('div', 'row-actions end');
    a.append(button('btn primary', state.status === 'error' ? 'Retry' : 'Start phone access', () => { state = { status: 'starting' }; refresh(); post({ type: 'tunnel-start' }); }));
    panel.append(a);
  } else if (state.status === 'starting') {
    const s = el('div', 'mobile-wait');
    s.append(el('span', 'spinner'), el('span', 'shimmer', 'Opening tunnel…'));
    panel.append(s);
  } else {
    const qr = el('div', 'qr');
    const svg = state.qrSvg ? safeSvg(state.qrSvg) : undefined;
    if (svg) qr.append(svg);
    else qr.append(el('div', 'q-note', 'QR code unavailable — use the link below.'));
    panel.append(qr);
    panel.append(el('p', 'q-note center', 'Scan with your phone camera to open this session.'));
    if (state.url) {
      const link = el('div', 'inline-input');
      const field = el('input');
      field.readOnly = true;
      field.value = state.url;
      link.append(field, button('btn', copied ? 'Copied' : 'Copy', () => {
        void navigator.clipboard?.writeText(state.url ?? '');
        copied = true;
        refresh();
        setTimeout(() => { copied = false; if (popOwner() === btn) refresh(); }, 1500);
      }));
      panel.append(link);
    }
    if (state.expiresAt) panel.append(el('div', 'q-note', `Pairing code renews in ${countdown(state.expiresAt)} · single use`));
    if (state.devices?.length) {
      const d = el('div', 'q-section');
      d.append(el('div', 'q-head', 'Connected devices'));
      for (const dev of state.devices) {
        const r = el('div', 'q-row');
        r.append(el('span', 'dot on'), el('span', 'lbl', dev.name ?? 'Device'));
        d.append(r);
      }
      panel.append(d);
    }
    const a = el('div', 'row-actions end');
    a.append(button('btn danger', 'Stop phone access', () => post({ type: 'tunnel-stop' })));
    panel.append(a);
  }
  root.append(panel);
}
