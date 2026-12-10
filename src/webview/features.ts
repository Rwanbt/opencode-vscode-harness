/** Session menu, MCP sheet, review (diff) sheet, todos and client-side slash commands. */
import { button, el, iconButton, iconEl, toggle } from './dom';
import { openList, openSheet, refreshSheet, type PopItem } from './overlay';
import { post, store } from './store';

/* ---------------- session menu (⋯) ---------------- */
export function openSessionMenu(anchor: HTMLElement, actions: { rename: () => void }): void {
  const id = store.currentSession;
  if (!id) return;
  const items: PopItem[] = [
    { id: 'rename', name: 'Rename', kindIcon: 'edit', onPick: actions.rename },
    { id: 'title', name: 'Regenerate title', kindIcon: 'sparkle', onPick: () => post({ type: 'rename-session', sessionID: id, title: '' }) },
    { id: 'fork', name: 'Fork session', kindIcon: 'fork', onPick: () => post({ type: 'fork-session', sessionID: id }) },
    { id: 'compact', name: 'Compact (summarize)', kindIcon: 'compress', onPick: () => post({ type: 'compact-session', sessionID: id }) },
    { id: 'review', name: 'Review changes', kindIcon: 'diff', onPick: openReview },
    { id: 'export', name: 'Export transcript', kindIcon: 'download', onPick: () => post({ type: 'export-session', sessionID: id }) },
    { id: 'archive', name: 'Archive', kindIcon: 'archive', onPick: () => post({ type: 'archive-session', sessionID: id, archived: true }) },
    { id: 'delete', name: 'Delete session', kindIcon: 'trash', danger: true, onPick: () => post({ type: 'delete-session', sessionID: id }) },
  ];
  openList(anchor, items, { width: 220, alignRight: true });
}

/* ---------------- MCP ---------------- */
export function openMcp(): void {
  post({ type: 'list-mcp' });
  openSheet('mcp', 'MCP servers', (body, actions) => {
    actions.prepend(iconButton('refresh', 'Reload configuration', () => post({ type: 'reload-config' })));
    body.append(el('p', 'sheet-hint', 'Servers declared in your OpenCode configuration. Toggle to connect or disconnect them for this workspace.'));
    const card = el('div', 'card');
    if (!store.mcp.length) card.append(el('div', 'card-empty', 'No MCP server configured.'));
    for (const s of store.mcp) {
      const r = el('div', 'card-row tall');
      const st = s.status.toLowerCase();
      const on = st === 'connected' || st === 'ready';
      r.append(el('span', `dot${on ? ' on' : st.includes('fail') || st.includes('error') ? ' err' : ''}`));
      const info = el('div', 'grow');
      info.append(el('div', 'row-title', s.name));
      info.append(el('div', 'row-sub', [s.status.replace(/_/g, ' '), s.tools ? `${s.tools} tools` : undefined, s.error].filter(Boolean).join(' · ')));
      r.append(info);
      if (st === 'needs_auth' || st === 'needs-auth') r.append(button('btn primary', 'Sign in', () => post({ type: 'mcp-signin', server: s.name })));
      r.append(toggle(on, (next) => post({ type: 'mcp-toggle', server: s.name, enabled: next })));
      card.append(r);
    }
    body.append(card);
  });
}

/* ---------------- review / diff ---------------- */
export function openReview(): void {
  post({ type: 'refresh-diff', sessionID: store.currentSession, mode: 'working' });
  openSheet('review', 'Changes', (body, actions) => {
    actions.prepend(iconButton('refresh', 'Refresh', () => post({ type: 'refresh-diff', sessionID: store.currentSession, mode: 'working' })));
    const card = el('div', 'card');
    if (!store.diff.length) card.append(el('div', 'card-empty', 'No changes in the working tree.'));
    let add = 0;
    let del = 0;
    for (const f of store.diff) {
      add += f.additions ?? 0;
      del += f.deletions ?? 0;
      const path = f.file ?? f.path ?? '';
      const r = el('button', 'card-row clickable');
      r.append(iconEl('file', 'kind'));
      const name = el('span', 'grow mono', path.split('/').pop() ?? path);
      name.title = path;
      r.append(name, el('span', 'meta dir', path.split('/').slice(0, -1).join('/')));
      r.append(el('span', 'add', `+${f.additions ?? 0}`), el('span', 'del', `−${f.deletions ?? 0}`));
      r.addEventListener('click', () => post({ type: 'open-diff', path }));
      card.append(r);
    }
    if (store.diff.length) {
      const s = el('div', 'sheet-hint');
      s.append(el('span', '', `${store.diff.length} files · `), el('span', 'add', `+${add}`), el('span', '', ' '), el('span', 'del', `−${del}`));
      body.append(s);
    }
    body.append(card);
  });
}

/* ---------------- todos ---------------- */
export function renderTodos(host: HTMLElement): void {
  host.replaceChildren();
  const todos = store.todos;
  if (!todos.length) return;
  const done = todos.filter((t) => t.status === 'completed').length;
  if (done === todos.length && store.state.status !== 'running') return;
  const current = todos.find((t) => t.status === 'in_progress') ?? todos.find((t) => t.status === 'pending');
  const pill = el('details', 'todo-pill');
  const sum = el('summary');
  sum.append(iconEl('todo', 'kind'), el('span', 'grow', current?.content ?? 'All tasks done'), el('span', 'count', `${done}/${todos.length}`));
  pill.append(sum);
  const list = el('ul', 'todo-list');
  for (const t of todos) {
    const li = el('li', `todo ${t.status}`);
    li.append(el('span', 'box'), el('span', '', t.content));
    list.append(li);
  }
  pill.append(list);
  host.append(pill);
}

/* ---------------- client-side slash commands ---------------- */
export interface ClientCommand { name: string; description: string; args?: boolean; run: (args: string) => void }

export function clientCommands(h: {
  newSession: () => void; models: () => void; manageModels: () => void; providers: () => void; usage: () => void;
  agentCycle: () => void; effortCycle: () => void; shell: () => void; rename: (t: string) => void;
}): ClientCommand[] {
  const sid = (): string | undefined => store.currentSession;
  const lastUser = (): string | undefined => [...store.state.messages].reverse().find((m) => m.role === 'user')?.id;
  return [
    { name: 'new', description: 'Start a new session', run: h.newSession },
    { name: 'undo', description: 'Revert the last message and its file changes', run: () => { const m = lastUser(); if (sid() && m) post({ type: 'revert', sessionID: sid(), messageID: m, files: true }); } },
    { name: 'redo', description: 'Restore what /undo reverted', run: () => sid() && post({ type: 'redo', sessionID: sid() }) },
    { name: 'compact', description: 'Summarize the session to free context', run: () => sid() && post({ type: 'compact-session', sessionID: sid() }) },
    { name: 'fork', description: 'Fork this session', run: () => sid() && post({ type: 'fork-session', sessionID: sid() }) },
    { name: 'rename', description: 'Rename the session (empty = regenerate)', args: true, run: (a) => h.rename(a) },
    { name: 'export', description: 'Export the transcript', run: () => sid() && post({ type: 'export-session', sessionID: sid() }) },
    { name: 'review', description: 'Review file changes', run: openReview },
    { name: 'model', description: 'Choose a model', run: h.models },
    { name: 'models', description: 'Manage visible models', run: h.manageModels },
    { name: 'effort', description: 'Cycle the reasoning effort', run: h.effortCycle },
    { name: 'agent', description: 'Cycle the primary agent', run: h.agentCycle },
    { name: 'connect', description: 'Connect a provider or subscription', run: h.providers },
    { name: 'mcp', description: 'Manage MCP servers', run: openMcp },
    { name: 'usage', description: 'Show subscription quotas', run: h.usage },
    { name: 'shell', description: 'Toggle shell mode (or start with !)', run: h.shell },
    { name: 'reload', description: 'Reload config, agents, commands and MCP', run: () => post({ type: 'reload-config' }) },
  ];
}

export { refreshSheet };
