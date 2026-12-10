/**
 * Code-block enhancements: a header with the language, the file path (when the
 * block names one), copy/open actions, and real editor feedback — diagnostics
 * from the language server drawn as gutter marks, and LSP hovers on hover.
 */
import { button, el, icon, iconEl } from './dom';
import { post } from './store';

interface Diagnostic {
  line: number;
  character: number;
  endLine?: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
}

const cache = new Map<string, Diagnostic[]>();
let hoverSeq = 0;
const pendingHovers = new Map<string, (markdown: string | undefined) => void>();

const SEV_ICON: Record<string, string> = { error: 'alert', warning: 'alert', info: 'globe', hint: 'sparkle' };

/** `// src/app.ts` / `# path/file.py` / `<!-- file -->` on the first line. */
export function pathOf(block: HTMLElement): string | undefined {
  const code = block.querySelector('code')?.textContent ?? '';
  const first = code.split('\n')[0]?.trim() ?? '';
  const m = /^(?:\/\/|#|<!--|--|\/\*)\s*(?:file:\s*)?([\w@./\\-]+\.[a-z0-9]{1,8})\b/i.exec(first);
  return m ? m[1] : undefined;
}

export function enhanceCodeBlocks(root: ParentNode): void {
  for (const pre of Array.from(root.querySelectorAll<HTMLElement>('pre.code-block'))) {
    if (pre.dataset.enhanced) continue;
    pre.dataset.enhanced = '1';
    const lang = (pre.dataset.lang ?? pre.getAttribute('data-lang') ?? '').trim();
    const path = pathOf(pre);
    const wrap = el('div', 'code-wrap');
    pre.replaceWith(wrap);
    const head = el('div', 'code-head');
    if (lang) head.append(el('span', 'lang', lang));
    if (path) {
      const p = el('button', 'path', path);
      p.title = `Open ${path}`;
      p.addEventListener('click', () => post({ type: 'open-location', path }));
      head.append(p);
    }
    const code = pre.querySelector('code')?.textContent ?? '';
    const actions = el('div', 'code-actions');
    actions.append(button('code-btn', '', () => {
      void navigator.clipboard?.writeText(code);
      notify(actions, 'Copied');
    }, 'file'));
    if (path) actions.append(button('code-btn', '', () => post({ type: 'open-location', path }), 'globe'));
    head.append(actions);
    wrap.append(head, pre);
    if (path) decorate(pre, path);
  }
}

function notify(host: HTMLElement, text: string): void {
  const old = host.querySelector('.code-toast');
  old?.remove();
  const t = el('span', 'code-toast', text);
  host.append(t);
  setTimeout(() => t.remove(), 1200);
}

/** Applies cached diagnostics and asks for a fresh set when stale or missing. */
function decorate(pre: HTMLElement, path: string): void {
  const apply = (diags: Diagnostic[]): void => {
    pre.querySelectorAll('.diag').forEach((n) => n.classList.remove('diag', 'diag-error', 'diag-warning', 'diag-info', 'diag-hint'));
    pre.querySelectorAll(".diag-gutter").forEach((n) => n.remove());
    for (const d of diags) {
      const lines = pre.querySelectorAll('.code-line');
      const target = lines[d.line] as HTMLElement | undefined;
      if (!target) continue;
      target.classList.add('diag', `diag-${d.severity}`);
      target.title = d.message;
      const marker = el('span', `diag-gutter ${d.severity}`);
      marker.innerHTML = icon(SEV_ICON[d.severity] ?? 'alert');
      marker.title = d.message;
      target.append(marker);
    }
    const count = diags.filter((d) => d.severity === 'error').length;
    const head = pre.parentElement?.querySelector('.code-head');
    if (head && count) head.append(el('span', 'diag-count', `${count} error${count > 1 ? 's' : ''}`));
  };
  splitLines(pre);
  const cached = cache.get(path);
  if (cached) apply(cached);
  else post({ type: 'code-diagnostics', paths: [path] });
}

function splitLines(pre: HTMLElement): void {
  const code = pre.querySelector('code');
  if (!code || code.dataset.split) return;
  code.dataset.split = '1';
  const lines = (code.textContent ?? '').split('\n');
  code.textContent = '';
  for (const line of lines) {
    const row = el('span', 'code-line', line || ' ');
    code.append(row, document.createTextNode('\n'));
  }
}

export function onDiagnostics(files: Array<{ path: string; diagnostics?: Diagnostic[] }>): void {
  for (const f of files) {
    const diags = (f.diagnostics ?? []).filter((d) => d.line >= 0);
    cache.set(f.path, diags);
    for (const pre of Array.from(document.querySelectorAll<HTMLElement>('pre.code-block'))) {
      const head = pre.parentElement?.querySelector('.path');
      if (head && (head as HTMLElement).textContent === f.path) {
        pre.parentElement?.querySelector('.diag-count')?.remove();
        decorate(pre, f.path);
      }
    }
  }
}

export function onHover(requestId: string, markdown: string | undefined): void {
  const resolve = pendingHovers.get(requestId);
  if (!resolve) return;
  pendingHovers.delete(requestId);
  resolve(markdown);
}

/** Hovering a decorated code block asks the language server for the symbol info. */
export function attachHover(pre: HTMLElement): void {
  pre.addEventListener('mousemove', (event) => {
    const line = (event.target as HTMLElement | null)?.closest('.code-line') as HTMLElement | null;
    if (!line) return;
    const host = pre.parentElement;
    const path = host?.querySelector<HTMLElement>('.path')?.textContent;
    const text = line.textContent ?? '';
    const character = Math.max(0, Math.min(text.length, caretOf(line, event.clientX)));
    const key = `${path ?? ''}:${lineIndex(pre, line)}:${character}`;
    if (host?.dataset.hoverKey === key) return;
    if (host) host.dataset.hoverKey = key;
    const requestId = `h${++hoverSeq}`;
    pendingHovers.set(requestId, (markdown) => showHover(pre, line, markdown));
    post({ type: 'code-hover', requestId, path, language: pre.parentElement?.querySelector('.lang')?.textContent, line: lineIndex(pre, line), character, text });
  });
  pre.addEventListener('mouseleave', () => {
    pre.parentElement?.querySelector('.code-hover')?.remove();
    if (pre.parentElement) pre.parentElement.dataset.hoverKey = '';
  });
}

function lineIndex(pre: HTMLElement, line: HTMLElement): number {
  return Array.from(pre.querySelectorAll('.code-line')).indexOf(line);
}

function caretOf(line: HTMLElement, x: number): number {
  const rect = line.getBoundingClientRect();
  const chars = (line.textContent ?? '').length || 1;
  const ratio = rect.width ? (x - rect.left) / rect.width : 0;
  return Math.round(Math.max(0, Math.min(1, ratio)) * chars);
}

function showHover(pre: HTMLElement, line: HTMLElement, markdown: string | undefined): void {
  const host = pre.parentElement;
  if (!host || !markdown || !markdown.trim()) return;
  host.querySelector('.code-hover')?.remove();
  const box = el('div', 'code-hover');
  const text = markdown.replace(/```[a-z]*\n?/g, '').replace(/`/g, '').slice(0, 600);
  box.append(el('div', 'mono', text));
  const rect = line.getBoundingClientRect();
  const parentRect = host.getBoundingClientRect();
  box.style.left = `${Math.max(0, rect.left - parentRect.left)}px`;
  box.style.top = `${rect.bottom - parentRect.top + 4}px`;
  host.append(box);
}

export { iconEl };
