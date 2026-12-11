import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { AgentInfo, FileEntry, PromptAgentAttachment, PromptFileAttachment } from './types';

/**
 * Turning what the user typed (`text` + `@` mentions) into the attachments the
 * server's prompt/command endpoints accept.
 *
 * The desktop composer sends `files[]` (a `file:` URL plus the `mention`
 * offsets that the attachment replaces) and `agents[]` (`{ name, mention }`).
 * The panel only has to supply the picked parts; the offsets are recovered
 * here from the mention token in the text, which keeps the webview free of
 * caret bookkeeping and makes the mapping unit testable.
 */

/** One part picked in the composer (an `@` mention or the context chips). */
export interface PickedPart {
  kind: 'file' | 'agent';
  /** Workspace-relative path (files) or agent id (agents). */
  value: string;
  label?: string;
  detail?: string;
  /** Explicit offsets, when the UI tracked the caret. */
  mention?: { start: number; end: number };
}

export interface Attachments {
  files: PromptFileAttachment[];
  agents: PromptAgentAttachment[];
}

/** `@name` / `@some/path.ts`, stopping at whitespace. */
const MENTION = /@([^\s@]+)/g;

/**
 * Finds the mention token for `value` in `text`: the explicit offsets when
 * given, otherwise the last occurrence of `@value` (or of the file's basename
 * when the token omits leading directories). Returns `undefined` when the text
 * holds no matching token, which is fine: the attachment still reaches the
 * server, only the highlight is lost.
 */
export function findMention(text: string, part: PickedPart): { start: number; end: number; text: string } | undefined {
  if (part.mention && part.mention.end > part.mention.start) {
    return { start: part.mention.start, end: part.mention.end, text: text.slice(part.mention.start, part.mention.end) };
  }
  const candidates = [part.value, part.label, part.value.split('/').pop()].filter((candidate): candidate is string => typeof candidate === 'string' && candidate !== '');
  for (const candidate of candidates) {
    let found: { start: number; end: number; text: string } | undefined;
    MENTION.lastIndex = 0;
    for (let match = MENTION.exec(text); match !== null; match = MENTION.exec(text)) {
      if (match[1] === candidate || match[1].endsWith(`/${candidate}`)) {
        found = { start: match.index, end: match.index + match[0].length, text: match[0] };
      }
    }
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Resolves a picked path to an absolute `file:` URL the server can read. */
export function fileURL(pathOrUri: string, directory: string): string {
  const windowsAbsolute = process.platform === 'win32' && isAbsolute(pathOrUri) && !pathOrUri.startsWith('/');
  if (!windowsAbsolute && /^[a-z][a-z0-9+.-]*:/i.test(pathOrUri)) {
    return pathOrUri;
  }
  if (windowsAbsolute || (process.platform === 'win32' && !pathOrUri.startsWith('/') && isAbsolute(directory) && !directory.startsWith('/'))) {
    return pathToFileURL(resolve(directory, pathOrUri)).href;
  }
  const absolute = pathOrUri.startsWith('/') ? pathOrUri : `${directory.replace(/\/+$/, '')}/${pathOrUri}`;
  const encoded = absolute
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
  return `file://${encoded}`;
}

/** Workspace-relative display path (the server's `fs.find` already returns these). */
export function relativePath(path: string, directory: string): string {
  const root = directory.replace(/\/+$/, '');
  return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path;
}

/**
 * Builds the `files`/`agents` arrays of a prompt or command body from the
 * parts picked in the composer, de-duplicated by kind+value (the same file
 * mentioned twice is one attachment with the last mention).
 */
export function buildAttachments(parts: readonly PickedPart[], text: string, directory: string): Attachments {
  const files = new Map<string, PromptFileAttachment>();
  const agents = new Map<string, PromptAgentAttachment>();
  for (const part of parts) {
    const mention = findMention(text, part);
    if (part.kind === 'agent') {
      if (agents.has(part.value)) {
        continue;
      }
      const agent: PromptAgentAttachment = { name: part.value };
      if (mention) {
        agent.mention = mention;
      }
      agents.set(part.value, agent);
      continue;
    }
    const uri = fileURL(part.value, directory);
    const file: PromptFileAttachment = { uri };
    const name = part.label ?? relativePath(part.value, directory);
    file.name = name;
    if (part.detail) {
      file.description = part.detail;
    }
    if (mention) {
      file.mention = mention;
    }
    files.set(uri, file);
  }
  return { files: [...files.values()], agents: [...agents.values()] };
}

/** Merges the composer attachments with the context chips (`files` only). */
export function mergeAttachments(primary: Attachments, extraFiles: readonly PromptFileAttachment[]): Attachments {
  const files = new Map(primary.files.map((file) => [file.uri, file]));
  for (const file of extraFiles) {
    if (!files.has(file.uri)) {
      files.set(file.uri, file);
    }
  }
  return { files: [...files.values()], agents: primary.agents };
}

// ---------------------------------------------------------------------------
// Mentions search

export interface MentionItem {
  kind: 'file' | 'agent' | 'symbol';
  label: string;
  detail?: string;
  value: string;
  agentID?: string;
  path?: string;
}

const KIND_ORDER: Record<MentionItem['kind'], number> = { agent: 0, file: 1, symbol: 2 };
const SYMBOL_LIMIT = 8;

/**
 * Ranks agent matches: exact id first, then prefix, then substring of id or
 * description. Only agents are searched here; files come from the server.
 */
export function matchAgents(agents: readonly AgentInfo[], query: string): MentionItem[] {
  const needle = query.trim().toLowerCase().replace(/^@/, '');
  const scored: Array<{ agent: AgentInfo; score: number }> = [];
  for (const agent of agents) {
    if (agent.hidden) {
      continue;
    }
    const id = agent.id.toLowerCase();
    const name = (agent.name ?? '').toLowerCase();
    let score: number | undefined;
    if (needle === '') {
      score = agent.mode === 'subagent' ? 2 : 1;
    } else if (id === needle) {
      score = 100;
    } else if (id.startsWith(needle) || name.startsWith(needle)) {
      score = 80;
    } else if (id.includes(needle) || name.includes(needle)) {
      score = 60;
    } else if ((agent.description ?? '').toLowerCase().includes(needle)) {
      score = 30;
    }
    if (score !== undefined) {
      scored.push({ agent, score });
    }
  }
  scored.sort((left, right) => right.score - left.score || left.agent.id.localeCompare(right.agent.id));
  return scored.slice(0, 10).map(({ agent }) => ({
    kind: 'agent',
    label: `@${agent.id}`,
    detail: [agent.mode === 'subagent' ? 'subagent' : 'agent', agent.description].filter(Boolean).join(' · '),
    value: agent.id,
    agentID: agent.id,
  }));
}

/** `fs.find` entries → mention items carrying workspace-relative values. */
export function fileItems(entries: readonly FileEntry[], directory: string): MentionItem[] {
  return entries
    .filter((entry) => entry.type !== 'directory')
    .map((entry) => {
      const path = relativePath(entry.path, directory);
      const detail = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : undefined;
      return { kind: 'file' as const, label: path, detail, value: path, path };
    });
}

/**
 * Pseudo symbols mined from a session transcript: file paths and tool names
 * the agent touched. The server has no symbol index (`/api/lsp` does not
 * exist), so this is the honest fallback — it only suggests things already
 * present in the conversation.
 */
export function symbolItems(texts: readonly string[], query: string): MentionItem[] {
  const needle = query.trim().toLowerCase().replace(/^@/, '');
  if (needle.length < 2) {
    return [];
  }
  const seen = new Map<string, { path: string; score: number }>();
  const PATH = /(?:^|[\s"'`(])((?:[\w.-]+\/)+[\w.-]+\.[a-z]{1,8})(?=$|[\s"'`),:;])/gi;
  for (const text of texts) {
    PATH.lastIndex = 0;
    for (let match = PATH.exec(text); match !== null; match = PATH.exec(text)) {
      const path = match[1];
      if (!path.toLowerCase().includes(needle)) {
        continue;
      }
      const score = path.split('/').pop()!.toLowerCase().startsWith(needle) ? 2 : 1;
      const previous = seen.get(path);
      if (!previous || score > previous.score) {
        seen.set(path, { path, score });
      }
    }
  }
  return [...seen.values()]
    .sort((left, right) => right.score - left.score || left.path.localeCompare(right.path))
    .slice(0, SYMBOL_LIMIT)
    .map(({ path }) => ({ kind: 'symbol' as const, label: path, detail: 'path seen in this session', value: `symbol:${path}`, path }));
}

/** Merges mention sources into one ordered list (agents, files, symbols). */
export function composeMentionResults(groups: Record<MentionItem['kind'], readonly MentionItem[]>, limit = 20): MentionItem[] {
  const merged: MentionItem[] = [];
  for (const kind of ['agent', 'file', 'symbol'] as const) {
    for (const item of groups[kind] ?? []) {
      if (!merged.some((existing) => existing.kind === item.kind && existing.value === item.value)) {
        merged.push(item);
      }
    }
  }
  return merged.sort((left, right) => KIND_ORDER[left.kind] - KIND_ORDER[right.kind]).slice(0, Math.max(1, limit));
}

// ---------------------------------------------------------------------------
// Slash commands

export interface ParsedCommand {
  name: string;
  args: string;
}

/**
 * Splits `/review HEAD~2` into `{ name: 'review', args: 'HEAD~2' }`. A slash
 * command is only recognised at the very start of the message (`/` in the
 * middle of a sentence is just text). Returns `undefined` for plain prompts.
 */
export function parseSlashCommand(text: string): ParsedCommand | undefined {
  const match = /^\/([^\s/]+)(?:\s+([\s\S]*))?$/.exec(text.trim());
  if (!match) {
    return undefined;
  }
  return { name: match[1], args: (match[2] ?? '').trim() };
}

/** Commands matching the text typed after `/` (empty query lists everything). */
export function filterCommands<T extends { name: string; description?: string }>(commands: readonly T[], query: string): T[] {
  const needle = query.trim().toLowerCase().replace(/^\//, '');
  if (needle === '') {
    return [...commands];
  }
  return commands.filter((command) => command.name.toLowerCase().includes(needle) || (command.description ?? '').toLowerCase().includes(needle));
}
