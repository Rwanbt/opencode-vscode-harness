/**
 * Host → webview payload builders that are pure (no `vscode`, no I/O), so the
 * shapes the UI renders are unit tested.
 *
 * - `buildModelOptions` / `buildModelsMessage`: the §9.4 `models` row list
 *   (`variants`, `free`, `latest`, `releaseDate`, `family`, `inputModalities`,
 *   `cost`, …) built from `GET /api/model` + `ModelState` + the catalog.
 * - `usageLimitsDTO`: normalises `GET /api/experimental/usage/limits` (§9.1).
 * - `contextUsageOf`: normalises `GET …/context/usage` for the context meter
 *   (§9.23).
 * - `diffFilesOf`: normalises `FileDiff.Info[]` from `session.diff` and
 *   `vcs.diff` into one `FileDiffDTO[]` shape.
 * - `todosOf`: derives the todo list from the message list (§6.8, §9.15).
 */

import { isFreePriced, isLatestModel, sortVariants, type ModelState } from './modelPrefs';
import type { FileDiffInfo, SessionMessage, UsageLimitsInfo } from './types';
import type { ModelOptionDTO } from '../webview/protocol';
import type { FileDiffDTO, UsageLimitsDTO } from '../webview/protocol';

/** Everything one `models` row needs; the caller supplies the catalog slice. */
export interface ModelOptionInput {
  providerID: string;
  modelID: string;
  name: string;
  providerName?: string;
  contextLimit?: number;
  variants?: ReadonlyArray<{ id: string } | string>;
  cost?: Array<{ input: number; output: number; cache?: { read: number; write?: number } }>;
  releaseDate?: number;
  family?: string;
  inputModalities?: string[];
  /** `experimental.speed.faster` — the row is the fast twin of another model. */
  speed?: boolean;
}

export function approxTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${Math.round(tokens / 100_000) / 10}M`;
  if (tokens >= 1000) return `${Math.round(tokens / 1000)}k`;
  return String(tokens);
}

/** §9.4 row: exactly the documented fields, `latest` per the visibility rule's family index. */
export function buildModelOptions(rows: readonly ModelOptionInput[], catalog: readonly { providerID: string; modelID: string; releaseDate?: number; family?: string; cost?: ModelOptionInput['cost'] }[], now: number = Date.now()): ModelOptionDTO[] {
  const catalogModels = catalog.map((entry) => ({
    id: entry.modelID,
    modelID: entry.modelID,
    providerID: entry.providerID,
    name: entry.modelID,
    family: entry.family,
    cost: entry.cost,
    time: entry.releaseDate === undefined ? undefined : { released: entry.releaseDate },
  }));
  return rows.map((row) => {
    const variants = sortVariants(row.variants ?? []);
    const option: ModelOptionDTO = {
      providerID: row.providerID,
      modelID: row.modelID,
      name: row.name,
      providerName: row.providerName ?? row.providerID,
      contextLimit: row.contextLimit ?? 0,
      variants,
      free: isFreePriced({ cost: row.cost }),
      latest: isLatestModel({ id: row.modelID, modelID: row.modelID, providerID: row.providerID, name: row.name, family: row.family, cost: row.cost, time: row.releaseDate === undefined ? undefined : { released: row.releaseDate } }, catalogModels, now),
      releaseDate: row.releaseDate ?? null,
      family: row.family ?? null,
      inputModalities: (row.inputModalities ?? []).slice(),
      cost: (row.cost ?? []).map((entry) => ({ input: entry.input, output: entry.output, cache: entry.cache ? { read: entry.cache.read, write: entry.cache.write ?? 0 } : undefined })),
    };
    if (row.speed === true) {
      option.speed = true;
    }
    return option;
  });
}

/** The `model-prefs` payload (§9.4 + the `variants` map the UI restores). */
export function modelPrefsMessage(state: ModelState): {
  type: 'model-prefs';
  favorites: Array<{ providerID: string; modelID: string }>;
  recent: Array<{ providerID: string; modelID: string }>;
  visibility: Record<string, 'show' | 'hide'>;
  variants: Record<string, string>;
} {
  const visibility: Record<string, 'show' | 'hide'> = {};
  for (const entry of state.user) {
    visibility[`${entry.providerID}/${entry.modelID}`] = entry.visibility;
  }
  const variants: Record<string, string> = {};
  for (const [key, value] of Object.entries(state.variant)) {
    if (typeof value === 'string' && value !== '') variants[key] = value;
  }
  return {
    type: 'model-prefs',
    favorites: state.favorite.map((entry) => ({ providerID: entry.providerID, modelID: entry.modelID })),
    recent: state.recent.map((entry) => ({ providerID: entry.providerID, modelID: entry.modelID })),
    visibility,
    variants,
  };
}

/** Epoch ms from a number (s or ms) or an ISO string. */
export function epochMs(value: unknown): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e11 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

/**
 * `usage-limits` payload (§9.1): `go {rolling, weekly, monthly {percent,
 * resetsAt, limited}}` and the Console `budgets`, values untouched. `null`
 * input (not signed in to Console) stays `null` and `readAt` is still stamped.
 */
export function usageLimitsDTO(info: UsageLimitsInfo | null | undefined, readAt: number): {
  type: 'usage-limits';
  info: UsageLimitsDTO | null;
  readAt: number;
} {
  if (!info || typeof info !== 'object') {
    return { type: 'usage-limits', info: null, readAt };
  }
  const meter = (value: { percent?: number; limited?: boolean; resetsAt?: number } | undefined) => {
    if (!value || typeof value !== 'object' || typeof value.percent !== 'number') return undefined;
    return { percent: Math.round(value.percent * 10) / 10, limited: value.limited === true, resetsAt: epochMs(value.resetsAt) };
  };
  const go = info.go
    ? {
        rolling: meter(info.go.rolling),
        weekly: meter(info.go.weekly),
        monthly: meter(info.go.monthly),
      }
    : undefined;
  const budgets = Array.isArray(info.budgets)
    ? info.budgets.map((budget) => ({
        id: String(budget.id),
        limit: Number(budget.limit ?? 0),
        spent: Number(budget.spent ?? 0),
        scope: budget.scope,
        per: budget.per,
        coverage: budget.coverage,
        models: (budget.models ?? []).map((model) => ({
          providerID: model.providerID,
          modelID: model.modelID,
          name: model.name ?? model.modelID,
          spent: model.spent,
        })),
        vendors: (budget.vendors ?? []).slice(),
        inputPriceAtLeast: budget.inputPriceAtLeast,
        picked: budget.picked === true,
        shared: budget.shared === true,
        resetsAt: epochMs(budget.resetsAt),
      }))
    : [];
  return {
    type: 'usage-limits',
    info: {
      workspace: info.workspace ? { id: info.workspace.id, name: info.workspace.name, usageURL: info.workspace.usageURL } : undefined,
      go,
      budgets,
    },
    readAt,
  };
}

/**
 * `usage-limits` → the quota card shape (`QuotaMessage.providers`) the ring and
 * the panel already understand, plus the Console budgets the panel shows
 * below it. Windows are rolling (5 h) / weekly / monthly with `resetsAt`; a
 * limited window is reported as `100` so the ring reads "at the cap".
 */
export function opencodeGoCard(info: UsageLimitsInfo | null | undefined, readAt: number): {
  id: string;
  label: string;
  plan: string | null;
  status: 'ok' | 'unavailable';
  reason?: string;
  windows: Array<{ label: string; key: string; usedPct: number; resetsAt: string | null }>;
  readAt: string;
  kind: 'opencode-go';
  limited: boolean;
  workspace?: { id: string; name?: string; usageURL?: string };
  budgets: UsageLimitsDTO['budgets'];
} | undefined {
  const dto = usageLimitsDTO(info, readAt).info;
  if (!dto?.go) return undefined;
  const rows: Array<['rolling' | 'weekly' | 'monthly', string]> = [
    ['rolling', 'Rolling window'],
    ['weekly', 'Week'],
    ['monthly', 'Month'],
  ];
  const windows: Array<{ label: string; key: string; usedPct: number; resetsAt: string | null }> = [];
  for (const [key, label] of rows) {
    const window = dto.go?.[key];
    if (!window) continue;
    const resetsAt = window.resetsAt === undefined ? null : new Date(window.resetsAt).toISOString();
    windows.push({ label, key, usedPct: window.limited ? 100 : Math.max(0, Math.min(100, Math.round(window.percent))), resetsAt });
  }
  const limited = rows.some(([key]) => dto.go?.[key]?.limited === true);
  return {
    id: 'opencode-go',
    label: 'OpenCode Go',
    plan: 'Go',
    status: 'ok',
    windows,
    readAt: new Date(readAt).toISOString(),
    kind: 'opencode-go',
    limited,
    workspace: dto.workspace,
    budgets: dto.budgets ?? [],
  };
}

/**
 * ADDED (parity §9.23): `GET …/context/usage` → the `context-usage` payload.
 * The documented `SessionContextUsage.Info` (`window`) is read as-is when
 * present; the richer build on this machine reports `estimatedTotal` plus a
 * `prompt` breakdown (`system`, `tools`, `skills`, … with per-row `tokens`),
 * which is flattened into `buckets` (biggest first, ≤ 12 rows).
 */
export function contextUsageOf(sessionID: string, data: Record<string, unknown> | undefined): {
  type: 'context-usage';
  sessionID: string;
  usage: {
    window: { measured: number; limit: number; compactionTrigger?: number; reserve?: number; lastOutput?: number; lastReasoning?: number; model?: string };
    buckets: Array<{ label: string; tokens: number }>;
    estimatedTotal?: number;
    cache?: { input?: number; cacheRead?: number; cacheWrite?: number };
    compacted?: boolean;
    compactionCount?: number;
  };
} {
  const raw = data ?? {};
  const window = raw.window && typeof raw.window === 'object' ? (raw.window as Record<string, unknown>) : {};
  const num = (value: unknown): number | undefined => (typeof value === 'number' && Number.isFinite(value) ? value : undefined);
  const buckets: Array<{ label: string; tokens: number }> = [];
  const collect = (value: unknown, prefix: string): void => {
    if (Array.isArray(value)) {
      for (const entry of value) collect(entry, prefix);
      return;
    }
    if (!value || typeof value !== 'object') return;
    const record = value as Record<string, unknown>;
    const tokens = num(record.tokens) ?? num(record.estimated);
    const label = typeof record.label === 'string' ? record.label : typeof record.name === 'string' ? record.name : undefined;
    if (tokens !== undefined && label !== undefined) {
      buckets.push({ label: prefix === '' ? label : `${prefix} · ${label}`, tokens });
      return;
    }
    for (const [key, entry] of Object.entries(record)) {
      if (key === 'window' || key === 'cache') continue;
      collect(entry, label === undefined && prefix === '' ? '' : prefix);
    }
  };
  const prompt = raw.prompt && typeof raw.prompt === 'object' ? (raw.prompt as Record<string, unknown>) : undefined;
  for (const key of ['system', 'tools', 'skills', 'messages', 'other'] as const) {
    if (prompt && key in prompt) collect(prompt[key], key === 'system' ? 'system' : key === 'tools' ? 'tools' : key);
  }
  const merged = new Map<string, number>();
  for (const bucket of buckets) {
    merged.set(bucket.label, (merged.get(bucket.label) ?? 0) + bucket.tokens);
  }
  const list = [...merged.entries()].map(([label, tokens]) => ({ label, tokens })).sort((left, right) => right.tokens - left.tokens);
  const cacheRaw = raw.cache && typeof raw.cache === 'object' ? (raw.cache as Record<string, unknown>) : undefined;
  const cacheLast = cacheRaw?.last && typeof cacheRaw.last === 'object' ? (cacheRaw.last as Record<string, unknown>) : undefined;
  const usage = {
    window: {
      measured: (num(window.measured) || num(raw.estimatedTotal) || 0),
      limit: num(window.limit) ?? 0,
      ...(num(window.compactionTrigger) === undefined ? {} : { compactionTrigger: num(window.compactionTrigger) }),
      ...(num(window.reserve) === undefined ? {} : { reserve: num(window.reserve) }),
      ...(num(window.lastOutput) === undefined ? {} : { lastOutput: num(window.lastOutput) }),
      ...(num(window.lastReasoning) === undefined ? {} : { lastReasoning: num(window.lastReasoning) }),
      ...(typeof window.model === 'string' ? { model: window.model } : {}),
    },
    buckets: list.slice(0, 12),
    ...(num(raw.estimatedTotal) === undefined ? {} : { estimatedTotal: num(raw.estimatedTotal) }),
    ...(cacheLast === undefined
      ? {}
      : {
          cache: {
            ...(num(cacheLast.input) === undefined ? {} : { input: num(cacheLast.input) }),
            ...(num(cacheLast.cacheRead) === undefined ? {} : { cacheRead: num(cacheLast.cacheRead) }),
            ...(num(cacheLast.cacheWrite) === undefined ? {} : { cacheWrite: num(cacheLast.cacheWrite) }),
          },
        }),
    ...(raw.compacted === true ? { compacted: true } : {}),
    ...(num(raw.compactionCount) === undefined ? {} : { compactionCount: num(raw.compactionCount) }),
  };
  return { type: 'context-usage', sessionID, usage };
}

// ---------------------------------------------------------------------------
// Diff (§6.9, §9.16)
// ---------------------------------------------------------------------------

/** Normalises `FileDiff.Info[]` (turn or working tree) into the `diff` payload. */
export function diffFilesOf(files: readonly FileDiffInfo[] | undefined): FileDiffDTO[] {
  return (files ?? [])
    .filter((entry): entry is FileDiffInfo => !!entry && typeof entry === 'object')
    .map((entry) => {
      const path = typeof entry.file === 'string' && entry.file !== '' ? entry.file : typeof entry.path === 'string' ? entry.path : '';
      const dto: FileDiffDTO = {
        file: path,
        additions: typeof entry.additions === 'number' ? entry.additions : countPatch(entry.patch, '+'),
        deletions: typeof entry.deletions === 'number' ? entry.deletions : countPatch(entry.patch, '-'),
        status: entry.status ?? 'modified',
      };
      if (typeof entry.patch === 'string') {
        dto.patch = entry.patch;
      }
      if (entry.more === true) {
        dto.more = true;
      }
      return dto;
    })
    .filter((dto) => dto.file !== '');
}

/** Counts `+`/`-` lines of a unified patch, skipping the `+++`/`---` headers. */
export function countPatch(patch: string | undefined, sign: '+' | '-'): number {
  if (typeof patch !== 'string' || patch === '') return 0;
  let count = 0;
  for (const line of patch.split('\n')) {
    if (!line.startsWith(sign)) continue;
    if (line.startsWith(`${sign}${sign}${sign} `) || line.startsWith(`${sign}${sign}${sign}\t`)) continue;
    count += 1;
  }
  return count;
}

/**
 * The "before" content of a file for the diff editor: the original half of a
 * unified patch, rebuilt per file so `vscode.diff` can show old vs new.
 * Returns `''` for an added file and the whole patch when it is unparseable.
 */
export function beforeContentOf(patch: string | undefined): string | undefined {
  if (typeof patch !== 'string' || patch.trim() === '') return undefined;
  const lines = patch.split('\n');
  const out: string[] = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('+')) continue;
    if (line.startsWith('\\')) continue;
    out.push(line.startsWith('-') || line.startsWith(' ') ? line.slice(1) : line);
  }
  return out.length === 0 ? undefined : `${out.join('\n')}\n`;
}

/** The "after" content: context and added lines of the patch. */
export function afterContentOf(patch: string | undefined): string | undefined {
  if (typeof patch !== 'string' || patch.trim() === '') return undefined;
  const lines = patch.split('\n');
  const out: string[] = [];
  let inHunk = false;
  for (const line of lines) {
    if (line.startsWith('@@')) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('-')) continue;
    if (line.startsWith('\\')) continue;
    out.push(line.startsWith('+') || line.startsWith(' ') ? line.slice(1) : line);
  }
  return out.length === 0 ? undefined : `${out.join('\n')}\n`;
}

// ---------------------------------------------------------------------------
// Todos (§6.8, §9.15)
// ---------------------------------------------------------------------------

export type TodoStatus = 'pending' | 'in_progress' | 'completed' | 'cancelled' | 'canceling';

export interface TodoItem {
  content: string;
  status: TodoStatus;
  priority?: string;
}

const TODO_TOOL = 'todowrite';

function normaliseStatus(value: unknown): TodoStatus {
  return value === 'completed' || value === 'in_progress' || value === 'cancelled' || value === 'canceling' || value === 'pending' ? value : 'pending';
}

/** `state.input.todos` of one `todowrite` tool part. */
function todosOfToolPart(part: { name?: string; state?: { status?: string; input?: Record<string, unknown> } }): TodoItem[] | undefined {
  if (part.name !== TODO_TOOL) return undefined;
  if (part.state?.status !== 'completed') return undefined;
  const input = part.state.input;
  const raw = input && typeof input === 'object' ? (input as { todos?: unknown }).todos : undefined;
  if (!Array.isArray(raw)) return undefined;
  return raw
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return undefined;
      const record = entry as Record<string, unknown>;
      const content = typeof record.content === 'string' ? record.content : typeof record.text === 'string' ? record.text : '';
      if (content === '') return undefined;
      const item: TodoItem = { content, status: normaliseStatus(record.status) };
      if (typeof record.priority === 'string') item.priority = record.priority;
      return item;
    })
    .filter((item): item is TodoItem => item !== undefined);
}

/**
 * The todo list of a session: the input of the latest **completed**
 * `todowrite` call, scanned before the revert boundary (§6.8: the desktop hides
 * everything at or after `revert.messageID`). `[]` when there is none.
 */
export function todosOf(messages: readonly SessionMessage[], revert?: { messageID?: string } | null): TodoItem[] {
  const boundary = revert?.messageID;
  let last: TodoItem[] | undefined;
  for (const message of messages) {
    if (!message || message.type !== 'assistant') continue;
    if (boundary !== undefined && message.id === boundary) break;
    for (const part of (message.content ?? []) as Array<{ type?: string; name?: string; state?: { status?: string; input?: Record<string, unknown> } }>) {
      if (part?.type !== 'tool') continue;
      const todos = todosOfToolPart(part);
      if (todos !== undefined) last = todos;
    }
  }
  return last ?? [];
}

/** Index of the first message at/after the revert boundary (what the transcript hides). */
export function revertingFrom(messages: readonly SessionMessage[], boundary: string | undefined): number {
  if (boundary === undefined) return messages.length;
  const index = messages.findIndex((message) => message.id === boundary);
  return index === -1 ? messages.length : index;
}

/** Messages with the reverted tail removed (the transcript the user sees). */
export function visibleMessages(messages: readonly SessionMessage[], revert?: { messageID?: string } | null): SessionMessage[] {
  return messages.slice(0, revertingFrom(messages, revert?.messageID));
}

/**
 * The user message to revert to for `/undo` (§9.13): the last user message
 * before the current boundary, or the newest one when nothing is staged.
 */
export function undoTargetOf(messages: readonly SessionMessage[], revert?: { messageID?: string } | null): string | undefined {
  const visible = visibleMessages(messages, revert);
  for (let index = visible.length - 1; index >= 0; index -= 1) {
    const message = visible[index];
    if (message && (message.type === 'user' || (message.type === 'synthetic' && (message as { text?: string }).text !== undefined))) {
      return message.id;
    }
  }
  return undefined;
}
