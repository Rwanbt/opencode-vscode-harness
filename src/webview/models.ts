/** Model picker (popover), reasoning-effort picker and the "Manage models" sheet. */
import { el, fmt, iconButton, iconEl, matches, toggle } from './dom';
import { closePopover, footerItem, openCustom, openList, openSheet, refreshSheet, searchBox, setNav } from './overlay';
import { connectedProviderIDs, currentVariant, isVisible, key, post, providerOrder, sortVariants, store, type ModelDTO, type ModelRef } from './store';

const collapsed = new Set<string>();
let onChange: () => void = () => undefined;
let openProviders: () => void = () => undefined;

export function initModels(hooks: { changed: () => void; openProviders: () => void }): void {
  onChange = hooks.changed;
  openProviders = hooks.openProviders;
}

const isFav = (r: ModelRef): boolean => store.prefs.favorites.some((f) => key(f) === key(r));
const providerLabel = (m: ModelDTO): string => m.providerName ?? store.catalogProviders.find((p) => p.id === m.providerID)?.name ?? m.providerID;

export function selectModel(m: ModelRef, variant?: string): void {
  const v = variant ?? store.prefs.variants[key(m)];
  store.currentModel = { providerID: m.providerID, modelID: m.modelID, variant: v };
  store.prefs.recent = [{ providerID: m.providerID, modelID: m.modelID }, ...store.prefs.recent.filter((r) => key(r) !== key(m))].slice(0, 5);
  post({ type: 'select-model', providerID: m.providerID, modelID: m.modelID, variant: v });
  onChange();
}

export function toggleFavorite(m: ModelRef): void {
  const k = key(m);
  store.prefs.favorites = isFav(m) ? store.prefs.favorites.filter((f) => key(f) !== k) : [{ providerID: m.providerID, modelID: m.modelID }, ...store.prefs.favorites];
  post({ type: 'toggle-favorite', providerID: m.providerID, modelID: m.modelID });
}

export function setVariant(m: ModelRef, variant: string | undefined): void {
  if (variant) store.prefs.variants[key(m)] = variant;
  else delete store.prefs.variants[key(m)];
  if (store.currentModel && key(store.currentModel) === key(m)) store.currentModel = { ...store.currentModel, variant };
  post({ type: 'set-variant', providerID: m.providerID, modelID: m.modelID, variant });
  onChange();
}

/* ---------------- picker ---------------- */
export function openModelPicker(anchor: HTMLElement): void {
  let query = '';
  let expanded: string | undefined; // model key whose variants row is open
  openCustom(
    anchor,
    (root) => {
      root.append(searchBox('Search models', (q) => { query = q; draw(); }));
      const list = el('div', 'pop-list model-list');
      root.append(list);
      const foot = el('div', 'pop-foot');
      foot.append(footerItem('Manage models', 'sliders', openManageModels), footerItem('Connect a provider', 'plug', openProviders));
      root.append(foot);

      let flat: ModelDTO[] = [];
      let active = 0;
      const draw = (): void => {
        const connected = connectedProviderIDs();
        const pool = store.models.filter((m) => connected.size === 0 || connected.has(m.providerID));
        const searching = query.trim() !== '';
        const shown = pool.filter((m) => (searching ? matches(query, [m.name, m.modelID, providerLabel(m)]) : isVisible(m) || isFav(m)));
        list.replaceChildren();
        flat = [];
        const used = new Set<string>();
        const section = (id: string, title: string, models: ModelDTO[], opts: { collapsible?: boolean; count?: boolean; showProvider?: boolean } = {}): void => {
          if (!models.length) return;
          const isCollapsed = !searching && opts.collapsible && collapsed.has(id);
          const head = el('button', 'pop-group group-toggle');
          head.append(el('span', 'grow', title));
          if (opts.count) head.append(el('span', 'count', String(models.length)));
          if (opts.collapsible && !searching) head.append(iconEl(isCollapsed ? 'chevron-right' : 'chevron', 'caret'));
          head.addEventListener('mousedown', (e) => e.preventDefault());
          head.addEventListener('click', () => {
            if (!opts.collapsible || searching) return;
            if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
            draw();
          });
          list.append(head);
          if (isCollapsed) return;
          if (id.startsWith('p:')) {
            const pid = id.slice(2);
            const accounts = store.credentials.filter((c) => (c.type === undefined || c.type === 'key' || c.type === 'api') && (c.integrationID === pid || (pid.startsWith('opencode') && c.integrationID.startsWith('opencode'))));
            if (accounts.length > 1) {
              const chips = el('div', 'variant-chips accounts');
              for (const a of accounts) {
                const c = el('button', 'chip-btn', a.label || a.id.slice(-6));
                c.dataset.selected = String(!!a.active);
                c.title = a.active ? 'Active account' : 'Switch to this account';
                c.addEventListener('mousedown', (e) => e.preventDefault());
                c.addEventListener('click', (e) => {
                  e.stopPropagation();
                  if (a.active) return;
                  store.credentials = store.credentials.map((x) => (x.integrationID === a.integrationID ? { ...x, active: x.id === a.id } : x));
                  post({ type: 'credential-activate', id: a.id });
                  draw();
                });
                chips.append(c);
              }
              list.append(chips);
            }
          }
          for (const m of models) list.append(row(m, !!opts.showProvider || searching));
        };
        const row = (m: ModelDTO, showProvider: boolean): HTMLElement => {
          const k = key(m);
          const idx = flat.push(m) - 1;
          const wrap = el('div', 'model-row-wrap');
          const r = el('div', 'pop-item model-row');
          const selected = store.currentModel && key(store.currentModel) === k;
          r.dataset.selected = String(!!selected);
          r.dataset.active = String(idx === active);
          r.dataset.hidden = String(!isVisible(m));
          r.append(el('span', 'name', m.name.replace(/\s*\(latest\)\s*/i, '')));
          if (showProvider) r.append(el('span', 'meta prov', providerLabel(m)));
          if (m.free) r.append(el('span', 'badge free', 'free'));
          if (m.contextLimit) r.append(el('span', 'meta', fmt(m.contextLimit)));
          const fav = iconButton(isFav(m) ? 'star-fill' : 'star', isFav(m) ? 'Unfavorite' : 'Favorite', () => { toggleFavorite(m); draw(); }, `row-act star${isFav(m) ? ' on' : ''}`);
          r.append(fav);
          if (m.variants?.length) {
            const v = store.prefs.variants[k];
            const vb = el('button', `row-act effort${expanded === k ? ' open' : ''}`);
            vb.title = 'Reasoning effort';
            vb.append(iconEl('brain'), el('span', '', v ?? 'default'));
            vb.addEventListener('mousedown', (e) => e.preventDefault());
            vb.addEventListener('click', (e) => { e.stopPropagation(); expanded = expanded === k ? undefined : k; draw(); });
            r.append(vb);
          }
          r.addEventListener('mousedown', (e) => e.preventDefault());
          r.addEventListener('click', () => { closePopover(); selectModel(m); });
          wrap.append(r);
          if (expanded === k && m.variants?.length) {
            const chips = el('div', 'variant-chips');
            const current = store.prefs.variants[k];
            const chip = (label: string, value: string | undefined): void => {
              const c = el('button', 'chip-btn', label);
              c.dataset.selected = String(current === value);
              c.addEventListener('mousedown', (e) => e.preventDefault());
              c.addEventListener('click', (e) => { e.stopPropagation(); setVariant(m, value); closePopover(); selectModel(m, value); });
              chips.append(c);
            };
            chip('Default', undefined);
            for (const v of sortVariants(m.variants)) chip(v, v);
            wrap.append(chips);
          }
          return wrap;
        };

        if (!searching) {
          const favs = store.prefs.favorites.map((f) => pool.find((m) => key(m) === key(f))).filter((m): m is ModelDTO => !!m);
          favs.forEach((m) => used.add(key(m)));
          section('fav', '★ Favorites', favs, { showProvider: true });
          if (!favs.length) list.append(el('div', 'pop-tip', '☆ Click a star (or Ctrl+F on the highlighted model) to pin favorites here'));
          const recents = store.prefs.recent.map((f) => pool.find((m) => key(m) === key(f))).filter((m): m is ModelDTO => !!m && !used.has(key(m)));
          recents.forEach((m) => used.add(key(m)));
          section('recent', 'Recent', recents, { showProvider: true });
        }
        const byProvider = new Map<string, ModelDTO[]>();
        const free: ModelDTO[] = [];
        for (const m of shown) {
          if (used.has(key(m))) continue;
          if (m.free && m.providerID === 'opencode') { free.push(m); continue; }
          const arr = byProvider.get(m.providerID) ?? [];
          arr.push(m);
          byProvider.set(m.providerID, arr);
        }
        const order = [...byProvider.keys()].sort((a, b) => providerOrder(a, b, providerLabel(byProvider.get(a)![0]), providerLabel(byProvider.get(b)![0])));
        for (const pid of order) {
          const ms = byProvider.get(pid)!.sort((a, b) => a.name.localeCompare(b.name));
          section(`p:${pid}`, providerLabel(ms[0]), ms, { collapsible: true, count: true });
        }
        section('free', 'Free', free.sort((a, b) => a.name.localeCompare(b.name)), { collapsible: true, count: true });
        if (!list.childElementCount) {
          const empty = el('div', 'pop-empty');
          empty.append(el('div', '', searching ? 'No model matches.' : 'No model available.'));
          if (!connectedProviderIDs().size) empty.append(footerItem('Connect a provider', 'plug', openProviders));
          list.append(empty);
        }
        const hiddenCount = pool.filter((m) => !isVisible(m)).length;
        if (!searching && hiddenCount) {
          const hint = el('button', 'pop-hint', `${hiddenCount} hidden models · Manage`);
          hint.addEventListener('click', () => { closePopover(); openManageModels(); });
          list.append(hint);
        }
        active = Math.min(active, Math.max(0, flat.length - 1));
        list.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' });
      };
      const onKey = (e: KeyboardEvent): void => {
        if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
          const m = flat[active];
          if (m) { e.preventDefault(); toggleFavorite(m); draw(); }
        }
      };
      document.addEventListener('keydown', onKey, true);
      const stop = new MutationObserver(() => { if (root.hidden) { document.removeEventListener('keydown', onKey, true); stop.disconnect(); } });
      stop.observe(root, { attributes: true, attributeFilter: ['hidden'] });
      setNav({
        move: (d) => { active = Math.max(0, Math.min(flat.length - 1, active + d)); draw(); },
        pick: () => { const m = flat[active]; if (!m) return false; closePopover(); selectModel(m); return true; },
      });
      draw();
    },
    { width: 340, above: true, cls: 'model-popover' },
  );
}

/* ---------------- reasoning effort pill ---------------- */
export function openEffortPicker(anchor: HTMLElement): void {
  const m = store.models.find((x) => store.currentModel && key(x) === key(store.currentModel));
  if (!m?.variants?.length) return;
  const cur = currentVariant();
  openList(anchor, [
    { id: 'default', name: 'Default', selected: !cur, onPick: () => setVariant(m, undefined) },
    ...sortVariants(m.variants).map((v) => ({ id: v, name: v, selected: cur === v, onPick: () => setVariant(m, v) })),
  ], { above: true, width: 200 });
}

/* ---------------- manage models sheet ---------------- */
let manageQuery = '';
export function openManageModels(): void {
  openSheet('models', 'Manage models', (body) => {
    const s = searchBox('Filter models', (q) => { manageQuery = q; refreshSheet('models'); }, false);
    const input = s.querySelector('input')!;
    input.value = manageQuery;
    input.dataset.focusKey = 'manage-q';
    body.append(s);
    body.append(el('p', 'sheet-hint', 'Choose which models appear in the picker. By default only the newest model of each family is shown.'));
    const connected = connectedProviderIDs();
    const pool = store.models.filter((m) => (connected.size === 0 || connected.has(m.providerID)) && matches(manageQuery, [m.name, m.modelID, m.providerName]));
    const groups = new Map<string, ModelDTO[]>();
    for (const m of pool) groups.set(m.providerID, [...(groups.get(m.providerID) ?? []), m]);
    const order = [...groups.keys()].sort((a, b) => providerOrder(a, b, providerLabel(groups.get(a)![0]), providerLabel(groups.get(b)![0])));
    for (const pid of order) {
      const ms = groups.get(pid)!.sort((a, b) => a.name.localeCompare(b.name));
      const visibleCount = ms.filter(isVisible).length;
      const card = el('section', 'card');
      const head = el('div', 'card-head');
      head.append(el('span', 'card-title', providerLabel(ms[0])), el('span', 'count', `${visibleCount}/${ms.length}`));
      head.append(toggle(visibleCount === 0 ? false : visibleCount === ms.length ? true : 'mixed', (next) => setVisibility(ms, next), 'Show or hide every model of this provider'));
      card.append(head);
      for (const m of ms) {
        const r = el('div', 'card-row');
        r.append(el('span', 'name', m.name));
        if (m.free) r.append(el('span', 'badge free', 'free'));
        if (m.latest) r.append(el('span', 'badge', 'latest'));
        r.append(toggle(isVisible(m), (next) => setVisibility([m], next)));
        card.append(r);
      }
      body.append(card);
    }
    if (!order.length) body.append(el('div', 'pop-empty', 'No model matches.'));
  });
}

function setVisibility(models: ModelDTO[], visible: boolean): void {
  for (const m of models) store.prefs.visibility[key(m)] = visible ? 'show' : 'hide';
  post({ type: 'set-model-visibility', models: models.map((m) => ({ providerID: m.providerID, modelID: m.modelID, visible })) });
  refreshSheet('models');
}
