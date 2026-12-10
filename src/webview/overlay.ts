/**
 * Floating surfaces:
 * - popover: anchored floating panel (menus, pickers, quota panel) — desktop `menu-v2`.
 * - sheet: full-height panel sliding over the transcript (providers, manage models, MCP) —
 *   the narrow-sidebar equivalent of the desktop dialogs.
 */
import { el, icon, iconButton, iconEl } from './dom';

const $ = (id: string): HTMLElement => {
  const e = document.getElementById(id);
  if (!e) throw new Error(`Missing #${id}`);
  return e;
};

export const popover = $('popover');
let owner: HTMLElement | undefined;
let onClose: (() => void) | undefined;
export let nav: { move: (d: number) => void; pick: () => boolean } | undefined;

export const popOwner = (): HTMLElement | undefined => owner;

export function closePopover(): void {
  popover.hidden = true;
  popover.className = 'popover';
  owner?.setAttribute('aria-expanded', 'false');
  owner = undefined;
  nav = undefined;
  const cb = onClose;
  onClose = undefined;
  cb?.();
}

function place(anchor: HTMLElement, width: number, above: boolean, alignRight: boolean): void {
  const app = $('app').getBoundingClientRect();
  const r = anchor.getBoundingClientRect();
  const w = Math.min(width, app.width - 16);
  popover.style.width = `${w}px`;
  const left = alignRight ? r.right - w : r.left;
  popover.style.left = `${Math.max(8, Math.min(left, app.width - w - 8))}px`;
  if (above) {
    popover.style.top = '';
    popover.style.bottom = `${app.height - r.top + 6}px`;
    popover.style.maxHeight = `${Math.max(160, r.top - 16)}px`;
  } else {
    popover.style.bottom = '';
    popover.style.top = `${r.bottom + 6}px`;
    popover.style.maxHeight = `${Math.max(160, app.height - r.bottom - 16)}px`;
  }
}

/** Opens a custom-rendered popover. `render` fills the popover; call again to refresh. */
export function openCustom(anchor: HTMLElement, render: (root: HTMLElement) => void, opts: { width: number; above?: boolean; alignRight?: boolean; cls?: string; onClose?: () => void; toggle?: boolean }): void {
  if (opts.toggle !== false && owner === anchor) return closePopover();
  closePopover();
  owner = anchor;
  onClose = opts.onClose;
  anchor.setAttribute('aria-expanded', 'true');
  popover.className = `popover${opts.cls ? ` ${opts.cls}` : ''}`;
  popover.replaceChildren();
  render(popover);
  popover.hidden = false;
  place(anchor, opts.width, opts.above ?? anchor.getBoundingClientRect().top > 260, opts.alignRight ?? false);
}

export function setNav(n: typeof nav): void {
  nav = n;
}

export interface PopItem {
  id: string;
  name: string;
  meta?: string;
  group?: string;
  selected?: boolean;
  kindIcon?: string;
  danger?: boolean;
  disabled?: boolean;
  onPick: () => void;
}

/** A keyboard-navigable list popover with optional search and footer. */
export function openList(anchor: HTMLElement, items: PopItem[], opts: { search?: boolean; placeholder?: string; above?: boolean; footer?: HTMLElement[]; keepOpen?: boolean; width?: number; alignRight?: boolean }): void {
  openCustom(
    anchor,
    (root) => {
      let query = '';
      let active = Math.max(0, items.findIndex((i) => i.selected));
      let filtered = items;
      const list = el('div', 'pop-list');
      const draw = (): void => {
        filtered = items.filter((i) => !query || `${i.name} ${i.group ?? ''} ${i.id} ${i.meta ?? ''}`.toLowerCase().includes(query));
        active = Math.min(active, Math.max(0, filtered.length - 1));
        list.replaceChildren();
        if (!filtered.length) list.append(el('div', 'pop-empty', 'No results'));
        let group: string | undefined;
        filtered.forEach((it, idx) => {
          if (it.group && it.group !== group) list.append(el('div', 'pop-group', (group = it.group)));
          const b = el('button', `pop-item${it.danger ? ' danger' : ''}`);
          b.dataset.selected = String(!!it.selected);
          b.dataset.active = String(idx === active);
          b.disabled = !!it.disabled;
          if (it.kindIcon) b.append(iconEl(it.kindIcon, 'kind'));
          else {
            const ck = el('span', 'check');
            if (it.selected) ck.innerHTML = icon('check');
            b.append(ck);
          }
          b.append(el('span', 'name', it.name));
          if (it.meta) b.append(el('span', 'meta', it.meta));
          b.addEventListener('mousedown', (e) => e.preventDefault());
          b.addEventListener('click', () => {
            closePopover();
            it.onPick();
          });
          list.append(b);
        });
        list.querySelector('[data-active=true]')?.scrollIntoView({ block: 'nearest' });
      };
      nav = {
        move: (d) => {
          active = Math.max(0, Math.min(filtered.length - 1, active + d));
          draw();
        },
        pick: () => {
          const it = filtered[active];
          if (!it || it.disabled) return false;
          closePopover();
          it.onPick();
          return true;
        },
      };
      if (opts.search) root.append(searchBox(opts.placeholder ?? 'Search', (q) => { query = q.toLowerCase(); active = 0; draw(); }));
      root.append(list);
      if (opts.footer?.length) {
        const f = el('div', 'pop-foot');
        f.append(...opts.footer);
        root.append(f);
      }
      draw();
    },
    { width: opts.width ?? Math.max(240, anchor.getBoundingClientRect().width), above: opts.above, toggle: !opts.keepOpen, alignRight: opts.alignRight },
  );
}

export function searchBox(placeholder: string, onQuery: (q: string) => void, autofocus = true): HTMLElement {
  const s = el('div', 'pop-search');
  s.innerHTML = icon('search');
  const q = el('input');
  q.placeholder = placeholder;
  q.spellcheck = false;
  q.addEventListener('input', () => onQuery(q.value));
  q.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowDown') { nav?.move(1); e.preventDefault(); }
    else if (e.key === 'ArrowUp') { nav?.move(-1); e.preventDefault(); }
    else if (e.key === 'Enter') { nav?.pick(); e.preventDefault(); }
    else if (e.key === 'Escape') { closePopover(); closeSheet(); }
  });
  s.append(q);
  if (autofocus) setTimeout(() => q.focus(), 0);
  return s;
}

export function footerItem(label: string, iconName: string, onClick: () => void, shortcut?: string): HTMLElement {
  const b = el('button', 'pop-item');
  b.append(iconEl(iconName, 'kind'), el('span', 'name', label));
  if (shortcut) b.append(el('span', 'meta', shortcut));
  b.addEventListener('mousedown', (e) => e.preventDefault());
  b.addEventListener('click', () => {
    closePopover();
    onClick();
  });
  return b;
}

document.addEventListener('mousedown', (e) => {
  const t = e.target as Node;
  if (!popover.hidden && !popover.contains(t) && !owner?.contains(t)) closePopover();
});

/* ---------------- hover panels ---------------- */
const meterAnchors = new Set<HTMLElement>();

/** Context and quotas share one surface and the same mouse/keyboard behavior. */
export function bindMeterPanel(anchor: HTMLButtonElement, label: string, render: (root: HTMLElement) => void, onOpen?: () => void): void {
  meterAnchors.add(anchor);
  anchor.removeAttribute('title');
  anchor.setAttribute('aria-controls', 'popover');
  anchor.setAttribute('aria-expanded', 'false');
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cancel = (): void => { clearTimeout(timer); };
  const open = (): void => {
    if (owner === anchor) return;
    onOpen?.();
    openCustom(anchor, render, { width: 264, alignRight: true, above: false, cls: 'quota-popover', onClose: () => {
      for (const attr of ['role', 'aria-label', 'tabindex']) popover.removeAttribute(attr);
    } });
    popover.tabIndex = -1;
    popover.setAttribute('role', 'dialog');
    popover.setAttribute('aria-label', label);
  };
  const leave = (e: MouseEvent): void => {
    if (owner !== anchor || e.relatedTarget === anchor || (e.relatedTarget instanceof Node && popover.contains(e.relatedTarget))) return;
    cancel();
    timer = setTimeout(() => { if (owner === anchor && !popover.contains(document.activeElement)) closePopover(); }, 280);
  };
  anchor.addEventListener('mouseenter', () => {
    cancel();
    timer = setTimeout(() => { if (!owner || meterAnchors.has(owner)) open(); }, 120);
  });
  anchor.addEventListener('mouseleave', (e) => { cancel(); leave(e); });
  popover.addEventListener('mouseenter', () => { if (owner === anchor) cancel(); });
  popover.addEventListener('mouseleave', leave);
  anchor.addEventListener('click', (e) => {
    cancel();
    open();
    if (e.detail === 0) popover.focus();
  });
  popover.addEventListener('keydown', (e) => {
    if (owner !== anchor || e.key !== 'Escape') return;
    e.stopPropagation();
    closePopover();
    anchor.focus();
  });
}

/* ---------------- sheets ---------------- */
const sheet = $('sheet');
let sheetRender: (() => void) | undefined;
let sheetId: string | undefined;

export const activeSheet = (): string | undefined => sheetId;

export function openSheet(id: string, title: string, render: (body: HTMLElement, header: HTMLElement) => void, opts: { onBack?: () => void } = {}): void {
  closePopover();
  sheetId = id;
  sheetRender = () => {
    const header = el('div', 'sheet-header');
    if (opts.onBack) header.append(iconButton('back', 'Back', opts.onBack));
    header.append(el('div', 'sheet-title', title));
    const actions = el('div', 'sheet-actions');
    header.append(actions);
    actions.append(iconButton('x', 'Close (Esc)', closeSheet));
    const body = el('div', 'sheet-body');
    const scroll = sheet.querySelector('.sheet-body')?.scrollTop ?? 0;
    sheet.replaceChildren(header, body);
    render(body, actions);
    body.scrollTop = scroll;
  };
  const wasOpen = !sheet.hidden;
  sheetRender();
  sheet.hidden = false;
  if (!wasOpen) sheet.querySelector<HTMLElement>('.sheet-body')?.scrollTo(0, 0);
}

/** Re-renders the open sheet (keeps scroll and focus where possible). */
export function refreshSheet(id?: string): void {
  if (sheet.hidden || !sheetRender || (id && id !== sheetId)) return;
  const focused = document.activeElement as HTMLInputElement | null;
  const focusKey = focused?.dataset?.focusKey;
  const caret = focused?.selectionStart ?? null;
  sheetRender();
  if (focusKey) {
    const again = sheet.querySelector<HTMLInputElement>(`[data-focus-key="${focusKey}"]`);
    again?.focus();
    if (again && caret !== null) again.setSelectionRange(caret, caret);
  }
}

export function closeSheet(): void {
  sheet.hidden = true;
  sheet.replaceChildren();
  sheetRender = undefined;
  sheetId = undefined;
}

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (!popover.hidden) closePopover();
  else if (!sheet.hidden) closeSheet();
});
