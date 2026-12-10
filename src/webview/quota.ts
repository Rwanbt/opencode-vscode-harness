/** Quota ring + floating quota panel (reproduces dsh-model-quota-panel). */
import { countdown, el, ringSvg } from './dom';
import { footerItem, hoverOpen, openCustom, popOwner } from './overlay';
import { post, store } from './store';
import { meterPercentOf, pickQuotaProvider, type QuotaProvider } from './protocolQuota';

const TINTS = ['color-mix(in srgb, var(--vscode-foreground) 45%, transparent)', '#a78bfa', 'var(--vscode-charts-blue, #3794ff)', 'var(--vscode-charts-green, #89d185)'];

let ringEl: HTMLButtonElement;
let manage: () => void = () => undefined;

export function initQuota(ring: HTMLButtonElement, openProviders: () => void): void {
  ringEl = ring;
  manage = openProviders;
  const openPanel = (): void => openCustom(ring, renderPanel, { width: 264, alignRight: true, above: false, cls: 'quota-popover' });
  ring.addEventListener('click', () => { if (popOwner() !== ring) openPanel(); });
  hoverOpen(ring, openPanel);
  setInterval(() => { if (popOwner() === ring) refreshPanel(); }, 30_000);
}

function cards(): QuotaProvider[] {
  const list = [...(store.quota?.providers ?? [])];
  // OpenCode Go / Console usage from /api/experimental/usage/limits, when the collector has no card for it.
  const go = store.usage?.info?.go;
  if (go && !list.some((p) => p.id === 'opencode-go' || p.kind === 'opencode-go')) {
    const windows = (['rolling', 'weekly', 'monthly'] as const)
      .map((k) => ({ k, w: go[k] }))
      .filter((x) => x.w)
      .map(({ k, w }) => ({ label: k === 'rolling' ? '5-hour window' : k === 'weekly' ? 'Week' : 'Month', usedPct: Math.round(w!.percent ?? w!.usedPct ?? 0), resetsAt: typeof w!.resetsAt === 'number' ? new Date(w!.resetsAt).toISOString() : w!.resetsAt ?? null, key: k }));
    list.unshift({ id: 'opencode-go', label: 'OpenCode Go', status: 'ok', windows, kind: 'opencode-go' });
  }
  return list;
}

export function activeQuota(): QuotaProvider | undefined {
  const list = cards();
  const id = store.quota?.activeProviderID;
  return (id ? list.find((p) => p.id === id) : undefined) ?? pickQuotaProvider(list, store.currentModel);
}

export function renderQuotaRing(): void {
  if (!ringEl) return;
  const active = activeQuota();
  const pct = active ? meterPercentOf(active) : undefined;
  ringEl.innerHTML = ringSvg((pct ?? 0) / 100, 14, 5.5, 2);
  ringEl.append(el('span', '', pct === undefined ? '—' : `${pct} %`));
  ringEl.title = active ? `${active.label} · ${pct === undefined ? 'no quota data' : `${pct} % used`}` : 'No quota data available';
  ringEl.setAttribute('aria-label', ringEl.title);
  if (popOwner() === ringEl) refreshPanel();
}

function refreshPanel(): void {
  const pop = document.getElementById('popover');
  if (pop) { pop.replaceChildren(); renderPanel(pop); }
}

function section(p: QuotaProvider, headline: boolean): HTMLElement {
  const sec = el('div', 'q-section');
  const head = el('div', 'q-head');
  head.append(el('span', 'name', p.label));
  if (p.plan) head.append(el('span', 'badge', p.plan));
  const account = (p as QuotaProvider & { account?: { credentialID: string; label?: string; active?: boolean } }).account;
  if (account?.active) head.append(el('span', 'badge accent', 'active'));
  else if (account) {
    const use = el('button', 'link', 'Use');
    use.title = 'Switch OpenCode to this account';
    use.addEventListener('click', (e) => { e.stopPropagation(); post({ type: 'credential-activate', id: account.credentialID }); });
    head.append(use);
  }
  const pct = meterPercentOf(p);
  if (pct !== undefined) head.append(el('span', 'pct', headline ? `${pct} % used` : `${pct} %`));
  sec.append(head);
  if (headline && p.windows.length) {
    const bar = el('div', 'q-bar');
    p.windows.forEach((w, i) => {
      const seg = el('i');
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
    const v = el('span', '', `${Math.round(w.usedPct)} % · ${countdown(w.resetsAt)}`);
    if (w.resetsAt) v.title = `Resets ${new Date(w.resetsAt).toLocaleString()}`;
    r.append(sw, el('span', 'lbl', w.label), v);
    sec.append(r);
  });
  if (p.status !== 'ok') {
    const r = el('div', 'q-row');
    r.append(el('span', 'lbl', 'State'), el('span', '', p.reason ?? p.status));
    sec.append(r);
  }
  if (p.stale && p.readAt) sec.append(el('div', 'q-note', `Read at ${new Date(p.readAt).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`));
  return sec;
}

function renderPanel(root: HTMLElement): void {
  const panel = el('div', 'panel');
  panel.setAttribute('role', 'dialog');
  const list = cards();
  const active = activeQuota();
  if (!list.length) panel.append(el('div', 'q-note', store.quota?.error ? `Quota data unavailable: ${store.quota.error}` : 'No quota data available'));
  if (active) panel.append(section(active, true));
  for (const p of list) if (p !== active) panel.append(section(p, false));
  const budgets = store.usage?.info?.budgets ?? [];
  if (budgets.length) {
    const sec = el('div', 'q-section');
    sec.append(el('div', 'q-head', 'Console budgets'));
    for (const b of budgets) {
      const r = el('div', 'q-row');
      const pct = b.percent ?? (b.limit ? Math.round(((b.used ?? 0) / b.limit) * 100) : undefined);
      r.append(el('span', 'lbl', b.label ?? b.name ?? 'Budget'), el('span', '', `${pct ?? '—'} % · ${countdown(b.resetsAt ?? null)}`));
      sec.append(r);
    }
    panel.append(sec);
  }
  root.append(panel);
  const foot = el('div', 'pop-foot');
  foot.append(footerItem('Providers & subscriptions', 'plug', manage));
  root.append(foot);
}
