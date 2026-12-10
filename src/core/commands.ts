/**
 * Slash commands — the client half (§4, §9.13).
 *
 * The server's own commands (`GET /api/command`, e.g. `init`) are *prompts* and
 * keep going to `POST /api/session/:id/command`. The commands below exist only
 * in the client and must be intercepted **before** the server call. The host
 * owns the ones that need a server call or a host facility and performs them
 * itself; the purely visual ones are handed to the webview as
 * `{ kind: 'client', action }` (the UI dispatches its own client commands).
 */

import { parseSlashCommand } from './mentions';

/** What the host does with a typed slash command. */
export type SlashAction =
  /** `GET /api/command` names it (or it is unknown and goes out as text). */
  | { kind: 'server'; name: string; args: string }
  /** The webview handles it (model picker, provider dialog, palette, toggle…). */
  | { kind: 'client'; name: string; args: string; action: ClientAction }
  /** The host performs it (session mutation, revert, shell, redefine…). */
  | { kind: 'host'; name: string; args: string; action: HostAction };

export type ClientAction =
  | 'session.new'
  | 'model.choose'
  | 'models.manage'
  | 'agent.cycle'
  | 'model.variant.cycle'
  | 'session.compress'
  | 'provider.connect'
  | 'mcp.dialog'
  | 'usage.view'
  | 'shell.toggle'
  | 'review.toggle'
  | 'context.addSelection'
  | 'command.palette'
  | 'session.fork'
  | 'session.rename';

export type HostAction =
  | 'session.compact'
  | 'session.fork'
  | 'session.rename'
  | 'session.undo'
  | 'session.redo'
  | 'session.export'
  | 'session.delete'
  | 'session.archive'
  | 'session.unarchive'
  | 'session.background'
  | 'config.reload'
  | 'secret.set'
  | 'shell.run';

/** One `commands` row (`kind` added by §9.13). */
export interface CommandRow {
  name: string;
  description?: string;
  kind: 'server' | 'client';
  /** Host/client action, for the UI's palette routing. */
  action?: ClientAction | HostAction;
  /** The command takes arguments (`/rename <title>`). */
  takesArgs?: boolean;
}

export interface ClientCommandSpec {
  /** Without the leading slash. */
  name: string;
  description: string;
  action: ClientAction;
  /** Aliases, without the slash. */
  aliases?: string[];
  takesArgs?: boolean;
}

/** Commands the desktop client owns (docs §4 table, client column). */
export const CLIENT_COMMANDS: readonly ClientCommandSpec[] = [
  { name: 'new', description: 'Start a new session', action: 'session.new' },
  { name: 'model', description: 'Choose a model', action: 'model.choose' },
  { name: 'models', description: 'Manage visible models', action: 'models.manage' },
  { name: 'agent', description: 'Cycle the primary agent', action: 'agent.cycle' },
  { name: 'effort', description: 'Cycle the reasoning effort of the model', action: 'model.variant.cycle' },
  { name: 'variant', description: 'Choose the reasoning effort', action: 'model.variant.cycle', takesArgs: true },
  { name: 'compact', description: 'Summarize the session to free context', action: 'session.compress' },
  { name: 'connect', description: 'Connect a provider or subscription', action: 'provider.connect' },
  { name: 'mcp', description: 'Manage MCP servers', action: 'mcp.dialog' },
  { name: 'usage', description: 'Show subscription quotas and OpenCode Go usage', action: 'usage.view' },
  { name: 'shell', description: 'Toggle shell mode (or start the prompt with !)', action: 'shell.toggle' },
  { name: 'review', description: 'Review file changes', action: 'review.toggle' },
  { name: 'context', description: 'Add the editor selection to the prompt', action: 'context.addSelection' },
  { name: 'commands', description: 'Open the command palette', action: 'command.palette' },
];

/** Host-performed commands (§9.13). `compact`, `fork` and `rename` are here too. */
export const HOST_COMMANDS = [
  { name: 'undo', description: 'Revert the last message and its file changes', kind: 'client', action: 'session.undo' },
  { name: 'redo', description: 'Restore what /undo reverted', kind: 'client', action: 'session.redo' },
  { name: 'export', description: 'Export the transcript to a file', kind: 'client', action: 'session.export' },
  { name: 'rename', description: 'Rename the session (empty title = regenerate)', kind: 'client', action: 'session.rename', takesArgs: true },
  { name: 'title', description: 'Regenerate the session title from the conversation', kind: 'client', action: 'session.rename' },
  { name: 'fork', description: 'Fork this session', kind: 'client', action: 'session.fork', takesArgs: true },
  { name: 'archive', description: 'Archive the session', kind: 'client', action: 'session.archive' },
  { name: 'unarchive', description: 'Un-archive the session', kind: 'client', action: 'session.unarchive' },
  { name: 'delete', description: 'Delete the session', kind: 'client', action: 'session.delete' },
  { name: 'background', description: 'Move the blocking tools of the run to the background', kind: 'client', action: 'session.background' },
  { name: 'reload', description: 'Reload config, agents, commands and MCP', kind: 'client', action: 'config.reload' },
  { name: 'secret', description: 'Set an environment secret for shell commands', kind: 'client', action: 'secret.set', takesArgs: true },
  { name: 'compact', description: 'Summarize the session to free context', kind: 'client', action: 'session.compact' },
] as const satisfies readonly CommandRow[];

/** Commands the UI handles itself, keyed by an alias too. */
function clientSpecOf(name: string): ClientCommandSpec | undefined {
  const lower = name.toLowerCase();
  return CLIENT_COMMANDS.find((spec) => spec.name === lower || (spec.aliases ?? []).includes(lower));
}

function hostRowOf(name: string): HostAction | undefined {
  const lower = name.toLowerCase();
  const row = HOST_COMMANDS.find((entry) => entry.name === lower);
  return row?.action as HostAction | undefined;
}

/**
 * Routes one typed prompt. A text that is not a slash command (or whose name
 * nothing knows) is returned as `server`, which the caller sends through the
 * command endpoint when `GET /api/command` lists it, as a prompt otherwise.
 */
export function routeSlashCommand(text: string, serverCommands: ReadonlyArray<{ name: string }>): SlashAction | undefined {
  const parsed = parseSlashCommand(text);
  if (!parsed) return undefined;
  const name = parsed.name.toLowerCase();
  const isServer = serverCommands.some((command) => command.name.toLowerCase() === name);
  if (isServer) {
    return { kind: 'server', name: parsed.name, args: parsed.args };
  }
  const hostAction = hostRowOf(name);
  if (hostAction) {
    return { kind: 'host', name, args: parsed.args, action: hostAction };
  }
  const client = clientSpecOf(name);
  if (client) {
    return { kind: 'client', name: client.name, args: parsed.args, action: client.action };
  }
  return { kind: 'server', name: parsed.name, args: parsed.args };
}

/** `commands` rows: the server's commands plus the client ones (§9.13 `kind`). */
export function commandRows(serverCommands: ReadonlyArray<{ name: string; description?: string }>): CommandRow[] {
  const rows: CommandRow[] = [];
  const names = new Set<string>();
  for (const command of serverCommands) {
    const name = command.name;
    if (names.has(name)) continue;
    names.add(name);
    const row: CommandRow = { name, kind: 'server' };
    if (command.description) row.description = command.description;
    rows.push(row);
  }
  for (const spec of CLIENT_COMMANDS) {
    if (names.has(spec.name)) continue;
    names.add(spec.name);
    rows.push({ name: spec.name, description: spec.description, kind: 'client', action: spec.action, takesArgs: spec.takesArgs === true });
  }
  for (const row of HOST_COMMANDS) {
    if (names.has(row.name)) continue;
    names.add(row.name);
    rows.push({ ...row });
  }
  return rows;
}

/** Shell mode text: `!cmd` → `{ mode: 'shell', command: 'cmd' }` (§9.14). */
export function shellCommandOf(text: string): string | undefined {
  const trimmed = text.trim();
  return trimmed.startsWith('!') ? trimmed.slice(1).trim() : undefined;
}
