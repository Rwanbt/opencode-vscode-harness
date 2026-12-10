/**
 * ADDED — Context inspector (`inspect-context` → `context-inspect`).
 *
 * The VS Code counterpart of OpenCode Desktop's context panel (`/context` in the composer): the system
 * prompt as it reaches the model, the tool definitions in effect, the conversation with its token sizes,
 * and the occupancy of the context window.
 *
 * Everything here is pure: the network reads and the VS Code API stay in the caller
 * (`chatView.ts`), which passes `fetch` functions in. That keeps the reconstruction rules unit-testable
 * without a server.
 *
 * Server 2.5.1 exposes three reads that together answer the question, and this module prefers them in
 * this order (documented live in `docs/host-protocol.md` §12):
 *
 * 1. `GET /api/experimental/session/:id/context/raw?includePrompt=true` — `SessionContextUsage.RawInfo`:
 *    the wire-ordered prompt: one `system` part per system-prompt slice (each carrying its verbatim text
 *    when `includePrompt=true`), one `tools` part holding the JSON of every tool definition, and one
 *    part per active conversation message.
 * 2. `GET /api/experimental/session/:id/context/usage` — `SessionContextUsage.Info`: the window
 *    (`measured`/`limit`), the per-bucket breakdown and the prompt labels (without text).
 * 3. `GET /api/session/:id/message` + `GET /api/agent` — the transcript and the agents, from which the
 *    system prompt can *only* be approximated (no raw endpoint, e.g. a server that predates it). When
 *    that happens `note` says so.
 *
 * Nothing secret or bulky crosses the boundary: previews are one line truncated to `PREVIEW_CHARS`, the
 * system prompt and the tool schemas are what the model itself receives, and the tool `inputSchema` is a
 * truncated JSON string.
 */
import type { AgentInfo, SessionMessage } from './types';

/** Message role of the panel's rows; tool traffic is folded into `system`. */
export type InspectRole = 'user' | 'assistant' | 'system';

/** Where a tool definition comes from. */
export type ToolSource = 'builtin' | 'mcp' | 'custom';

export interface InspectTool {
  name: string;
  description?: string;
  source?: ToolSource;
  /** JSON of the tool's `inputSchema`, truncated (`SCHEMA_CHARS`). */
  inputSchema?: string;
}

export interface InspectMessage {
  id: string;
  role: InspectRole;
  tokens?: number;
  /** One line, at most `PREVIEW_CHARS` characters (an ellipsis counted in). */
  preview: string;
}

export interface InspectBucket {
  label: string;
  tokens: number;
  /** Share of the context window, 0–100, one decimal. */
  percent?: number;
}

/** Exactly the `context-inspect` payload (the webview's `ContextInspect` type). */
export interface ContextInspectMessage {
  sessionID: string;
  model?: string;
  systemPrompt?: string;
  tools: InspectTool[];
  messages: InspectMessage[];
  usage: {
    tokens?: number;
    limit?: number;
    /** Estimated wire-part sizes, used as relative weights for the measured window. */
    breakdown?: Record<'system' | 'tools' | 'messages', number>;
    buckets?: InspectBucket[];
  };
  note?: string;
}

export const PREVIEW_CHARS = 120;
export const SCHEMA_CHARS = 2000;
export const DESCRIPTION_CHARS = 240;
/** Cap on the message rows the panel lists (newest kept). */
export const MAX_MESSAGES = 200;

/** Reads used by `inspectContext`; every one may answer `undefined` when the server does not have it. */
export interface ContextInspectorDeps {
  /** `GET /api/experimental/session/:id/context/raw?includePrompt=true`. */
  raw?: () => Promise<unknown>;
  /** `GET /api/experimental/session/:id/context/usage`. */
  usage?: () => Promise<unknown>;
  /** `GET /api/session/:id/message`. */
  messages?: () => Promise<SessionMessage[] | undefined>;
  /** `GET /api/agent`. */
  agents?: () => Promise<AgentInfo[] | undefined>;
  /** Model the session runs on, when the caller knows it (`provider/model`). */
  model?: () => string | undefined;
}

/** Bucket ids the server reports (`SessionContextUsage.BucketID`), as the panel labels them. */
const BUCKET_LABELS: Record<string, string> = {
  codemode: 'Code mode',
  files: 'Files',
  shell: 'Terminal',
  agents: 'Agents',
  media: 'Media',
  compaction: 'Compaction',
  notices: 'Notices',
  skills: 'Skills',
  agents_global: 'Global instructions',
  agents_local: 'Project instructions',
  mcp: 'MCP',
  cm_catalog: 'Tool catalogue',
  baseline: 'Baseline',
  reasoning: 'Reasoning',
  chat: 'Conversation',
};

export function bucketLabel(id: string): string {
  return BUCKET_LABELS[id] ?? id;
}

/**
 * One line, trimmed, at most `limit` characters — the ellipsis is part of the budget. File content a
 * prompt carries is already bounded by the server; this only keeps the panel readable.
 */
export function previewOf(text: unknown, limit = PREVIEW_CHARS): string {
  const value = typeof text === 'string' ? text : text === undefined || text === null ? '' : String(text);
  const flat = value.replace(/\s+/g, ' ').trim();
  if (flat.length <= limit) {
    return flat;
  }
  return `${flat.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/** JSON for display: compact when it fits, truncated with a marker when it does not. */
export function truncateJson(value: unknown, limit = SCHEMA_CHARS): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  let json: string;
  try {
    json = typeof value === 'string' ? value : JSON.stringify(value);
  } catch {
    return undefined;
  }
  if (json === undefined) {
    return undefined;
  }
  if (json.length <= limit) {
    return json;
  }
  return `${json.slice(0, Math.max(0, limit - 1))}…`;
}

/** Reads a nested record without trusting its shape. */
function record(value: unknown): Record<string, any> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, any>) : undefined;
}

function list(value: unknown): any[] {
  return Array.isArray(value) ? value : [];
}

function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}

// ---------------------------------------------------------------------------
// system prompt

export interface SystemPromptSlice {
  label: string;
  source?: string;
  tokens?: number;
  text: string;
}

/**
 * The system prompt slices, in wire order: one per `system` part of the raw index. Identical text is
 * only included once (the server can repeat a slice across turns).
 */
export function systemSlicesOf(raw: unknown): SystemPromptSlice[] {
  const info = record(raw);
  const slices: SystemPromptSlice[] = [];
  const seen = new Set<string>();
  for (const part of list(info?.parts)) {
    const entry = record(part);
    if (!entry || entry.slot !== 'system') continue;
    const text = str(entry.text);
    if (text === undefined || seen.has(text)) continue;
    seen.add(text);
    const ref = record(entry.ref);
    const slice: SystemPromptSlice = {
      label: str(entry.title) ?? str(ref?.source) ?? `system[${slices.length}]`,
      text,
    };
    const source = str(ref?.source) ?? str(entry.meta);
    if (source !== undefined) slice.source = source;
    const tokens = num(entry.tokens);
    if (tokens !== undefined) slice.tokens = tokens;
    slices.push(slice);
  }
  return slices;
}

/** The prompt text of the system slices, with their sources as `# <label>` headers. */
export function systemPromptOf(slices: SystemPromptSlice[]): string | undefined {
  if (slices.length === 0) {
    return undefined;
  }
  return slices.map((slice) => (slice.label === '' ? slice.text : `# ${slice.label}\n${slice.text}`)).join('\n\n');
}

// ---------------------------------------------------------------------------
// tool definitions

/**
 * Where a live tool definition comes from, from its `ref.source` (`tool/<name>`, `mcp/<server>/<name>`,
 * `plugin/<id>/…`, …). Unknown or missing sources count as `builtin`: the server ships them.
 */
export function toolSourceOf(source: string | undefined): ToolSource {
  const value = (source ?? '').toLowerCase();
  if (value.startsWith('mcp/') || value.startsWith('mcp:')) return 'mcp';
  if (value.startsWith('plugin/') || value.startsWith('custom/') || value.startsWith('command/')) return 'custom';
  return 'builtin';
}

/** One tool of the `tools` wire part (the JSON array the provider receives). */
export interface ToolDefinition {
  name: string;
  description?: string;
  inputSchema?: unknown;
}

/**
 * Parses the text of the raw index's `tools` part: a JSON array of
 * `{ name, description, inputSchema }`. A definition without a usable name is skipped; a malformed
 * document yields `[]` (the panel then falls back to the usage endpoint's labels).
 */
export function parseToolDefinitions(text: unknown): ToolDefinition[] {
  if (typeof text !== 'string' || text.trim() === '') {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const entries = Array.isArray(parsed) ? parsed : list(record(parsed)?.tools);
  const tools: ToolDefinition[] = [];
  for (const item of entries) {
    const entry = record(item);
    const name = str(entry?.name);
    if (!entry || name === undefined) continue;
    const tool: ToolDefinition = { name };
    const description = str(entry.description);
    if (description !== undefined) tool.description = description;
    if (entry.inputSchema !== undefined && entry.inputSchema !== null) {
      tool.inputSchema = entry.inputSchema;
    }
    tools.push(tool);
  }
  return tools;
}

/** Tool definitions in effect, from the raw index first, then the usage endpoint's labels. */
export function toolsOf(sources: { raw?: unknown; usage?: unknown }): InspectTool[] {
  const out: InspectTool[] = [];
  const names = new Set<string>();
  const info = record(sources.raw);
  for (const part of list(info?.parts)) {
    const entry = record(part);
    if (!entry || entry.slot !== 'tools') continue;
    const ref = record(entry.ref);
    const source = toolSourceOf(str(ref?.source) ?? str(entry.title));
    for (const definition of parseToolDefinitions(entry.text)) {
      const tool: InspectTool = { name: definition.name, source };
      if (definition.description !== undefined) tool.description = previewOf(definition.description, DESCRIPTION_CHARS);
      const schema = truncateJson(definition.inputSchema);
      if (schema !== undefined) tool.inputSchema = schema;
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      out.push(tool);
    }
  }
  if (out.length > 0) {
    return out.sort((left, right) => left.name.localeCompare(right.name));
  }
  // No raw index (or a server that hides the definitions): the usage endpoint still lists them.
  const prompt = record(record(sources.usage)?.prompt);
  for (const part of list(prompt?.tools)) {
    const entry = record(part);
    const name = str(entry?.label);
    if (!entry || name === undefined || names.has(name)) continue;
    names.add(name);
    const tool: InspectTool = { name, source: toolSourceOf(str(entry.source)) };
    const description = str(entry.text);
    if (description !== undefined) tool.description = previewOf(description, DESCRIPTION_CHARS);
    out.push(tool);
  }
  return out.sort((left, right) => left.name.localeCompare(right.name));
}

// ---------------------------------------------------------------------------
// messages

/** `Session.Message.Info.type` → the panel's role; `undefined` = not a conversation row. */
export function inspectRoleOf(type: string): InspectRole | undefined {
  switch (type) {
    case 'user':
      return 'user';
    case 'assistant':
      return 'assistant';
    // Synthetic and system entries are read by the model as instructions/notices: both are `system`.
    case 'synthetic':
    case 'system':
    case 'shell':
    case 'skill':
    case 'compact':
    case 'compaction':
      return 'system';
    default:
      return undefined;
  }
}

/** The text of a message, from its parts (`Session.Message.Info` shape) or its `text`. */
export function messageText(message: Record<string, any>): string {
  if (typeof message.text === 'string' && message.text !== '') {
    return message.text;
  }
  const pieces: string[] = [];
  for (const part of list(message.content)) {
    const entry = record(part);
    if (!entry) continue;
    if (entry.type === 'text' && typeof entry.text === 'string') {
      pieces.push(entry.text);
    } else if (entry.type === 'tool' && typeof entry.name === 'string') {
      pieces.push(`[${entry.name}]`);
    } else if (entry.type === 'reasoning') {
      pieces.push('[reasoning]');
    }
  }
  if (pieces.length > 0) {
    return pieces.join(' ');
  }
  return typeof message.description === 'string' ? message.description : '';
}

/** Prompt tokens of an assistant message (`tokens.input` + cache reads + cache writes). */
export function promptTokensOf(message: Record<string, any>): number | undefined {
  const tokens = record(message.tokens);
  const cache = record(tokens?.cache);
  if (!tokens) {
    return undefined;
  }
  const parts = [num(tokens.input), num(cache?.read), num(cache?.write)].filter((value): value is number => value !== undefined);
  if (parts.length === 0) {
    return undefined;
  }
  return parts.reduce((sum, value) => sum + value, 0);
}

/**
 * The conversation rows of a transcript: user, assistant and system/synthetic entries only (tool
 * traffic, idle markers, model/agent switches are not rows). `tokens` is only set for assistant rows.
 * The newest `MAX_MESSAGES` are kept when the transcript is longer.
 */
export function messagesOf(transcript: readonly unknown[]): InspectMessage[] {
  const rows: InspectMessage[] = [];
  for (const item of transcript) {
    const message = record(item);
    if (!message) continue;
    const role = inspectRoleOf(String(message.type ?? ''));
    if (!role) continue;
    const row: InspectMessage = { id: String(message.id ?? ''), role, preview: previewOf(messageText(message)) };
    if (role === 'assistant') {
      const tokens = promptTokensOf(message);
      if (tokens !== undefined) row.tokens = tokens;
    }
    rows.push(row);
  }
  return rows.length > MAX_MESSAGES ? rows.slice(rows.length - MAX_MESSAGES) : rows;
}

// ---------------------------------------------------------------------------
// usage

/** The three disjoint wire slots. Don't sum bucket or transcript totals: those are separate views. */
function breakdownOf(raw: unknown): NonNullable<ContextInspectMessage['usage']['breakdown']> | undefined {
  const breakdown = { system: 0, tools: 0, messages: 0 };
  for (const part of list(record(raw)?.parts)) {
    const entry = record(part);
    const slot: unknown = entry?.slot;
    if (slot !== 'system' && slot !== 'tools' && slot !== 'messages') continue;
    const tokens = num(entry?.tokens);
    if (tokens === undefined || tokens < 0) return undefined;
    breakdown[slot] += tokens;
  }
  const total = breakdown.system + breakdown.tools + breakdown.messages;
  return Number.isFinite(total) && total > 0 ? breakdown : undefined;
}

/**
 * The window total and its limit, plus independent breakdowns. Raw part sizes weight the stacked
 * bar; neither they nor the usage buckets are added on top of the measured total.
 */
export function usageOf(usage: unknown, transcript: readonly unknown[] = [], raw?: unknown): ContextInspectMessage['usage'] {
  const info = record(usage);
  const window = record(info?.window);
  const limit = num(window?.limit);
  const totals = [num(window?.measured), num(record(raw)?.measuredPrompt), num(info?.estimatedTotal)];
  let tokens = totals.find((count) => count !== undefined && count > 0) ?? totals.find((count) => count === 0);
  const buckets: InspectBucket[] = [];
  for (const part of list(info?.buckets)) {
    const entry = record(part);
    const id = str(entry?.id);
    const count = num(entry?.tokens);
    if (!entry || id === undefined || count === undefined || count <= 0) continue;
    const bucket: InspectBucket = { label: bucketLabel(id), tokens: count };
    if (limit !== undefined && limit > 0) {
      bucket.percent = Math.round((Math.min(count, limit) / limit) * 1000) / 10;
    }
    buckets.push(bucket);
  }
  buckets.sort((left, right) => right.tokens - left.tokens);
  if (tokens === undefined) {
    // Last assistant message of the transcript: the same figure the context ring shows.
    for (let index = transcript.length - 1; index >= 0; index -= 1) {
      const message = record(transcript[index]);
      if (message?.type !== 'assistant') continue;
      const prompt = promptTokensOf(message);
      if (prompt !== undefined) {
        tokens = prompt;
        break;
      }
    }
  }
  const result: ContextInspectMessage['usage'] = {};
  if (tokens !== undefined) result.tokens = tokens;
  if (limit !== undefined) result.limit = limit;
  const breakdown = breakdownOf(raw);
  if (breakdown) result.breakdown = breakdown;
  if (buckets.length > 0) result.buckets = buckets;
  return result;
}

/** `provider/model` of the session: the raw index's model first, then the last assistant message. */
export function modelOf(raw: unknown, transcript: readonly unknown[], fallback?: string): string | undefined {
  const ref = record(record(raw)?.model);
  if (str(ref?.providerID) && str(ref?.id)) {
    return `${ref!.providerID}/${ref!.id}`;
  }
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const message = record(transcript[index]);
    const model = record(message?.model);
    if (message?.type === 'assistant' && str(model?.providerID) && str(model?.id)) {
      return `${model!.providerID}/${model!.id}`;
    }
  }
  return fallback;
}

/**
 * System prompt reconstructed from the agents (`GET /api/agent` → `Agent.Info.system`).
 *
 * Only used when the server does not expose the raw prompt. The agent is picked by the id the transcript
 * last ran with, then by the configured agent, then the first agent that declares a system prompt. The
 * result is that agent's own prompt plus the instruction variant it selects — **not** the assembled wire
 * prompt (skills, MCP guidance and environment notices are added server-side), which is what `note` says.
 */
export function reconstructedSystemPrompt(agents: readonly AgentInfo[] | undefined, agentID: string | undefined, preferred?: string): string | undefined {
  type AgentWithPrompt = AgentInfo & { system?: unknown; instructions?: unknown };
  const candidates = (agents ?? []).filter(
    (agent): agent is AgentWithPrompt => typeof (agent as AgentWithPrompt).system === 'string' && (agent as AgentWithPrompt).system !== '',
  );
  const pick = candidates.find((agent) => agent.id === agentID) ?? candidates.find((agent) => agent.id === preferred) ?? candidates[0];
  if (!pick) {
    return undefined;
  }
  const parts = [String(pick.system).trim()];
  const selected = str(record(pick.instructions)?.selected);
  if (selected !== undefined) {
    parts.push(selected.trim());
  }
  return parts.filter((part) => part !== '').join('\n\n');
}

/** The agent the session last ran with (last assistant message), if the transcript says. */
export function agentIDOf(transcript: readonly unknown[]): string | undefined {
  for (let index = transcript.length - 1; index >= 0; index -= 1) {
    const message = record(transcript[index]);
    if (message?.type === 'assistant' && str(message.agent)) {
      return message.agent as string;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// assembly

/** What the read of one endpoint produced: the value, and whether it answered. */
export interface Read<T> {
  ok: boolean;
  value?: T;
}

async function read<T>(fetcher: (() => Promise<T | undefined>) | undefined): Promise<Read<T>> {
  if (!fetcher) {
    return { ok: false };
  }
  try {
    const value = await fetcher();
    return value === undefined ? { ok: false } : { ok: true, value };
  } catch {
    return { ok: false };
  }
}

/**
 * Builds the `context-inspect` payload.
 *
 * Never throws: each source is optional, and `note` names the ones that did not answer (a server without
 * the experimental endpoints gets the degraded view instead of an error). It throws only when *nothing*
 * is known about the session — no raw index, no usage, no transcript — because then there is nothing to
 * show and the caller should surface `error`.
 */
export async function inspectContext(sessionID: string, deps: ContextInspectorDeps): Promise<ContextInspectMessage> {
  const [raw, usage, transcript, agents] = await Promise.all([read(deps.raw), read(deps.usage), read(deps.messages), read(deps.agents)]);
  const messages = Array.isArray(transcript.value) ? (transcript.value as unknown[]) : [];
  if (!raw.ok && !usage.ok && messages.length === 0) {
    throw new Error('The server answered none of the context reads (context/raw, context/usage, message).');
  }

  const slices = raw.ok ? systemSlicesOf(raw.value) : [];
  let systemPrompt = systemPromptOf(slices);
  const notes: string[] = [];

  if (systemPrompt === undefined) {
    const recon = reconstructedSystemPrompt(agents.value, agentIDOf(messages), deps.model?.()?.split('/')[1]);
    if (recon !== undefined) {
      systemPrompt = recon;
      notes.push('The server has no prompt endpoint: the system prompt is the agent definition (GET /api/agent → system), not the assembled wire prompt (instructions, skills and MCP guidance are added server-side).');
    } else {
      notes.push('The server exposes no system prompt for this session.');
    }
  } else {
    notes.push(`System prompt from the wire prompt index (GET …/context/raw, ${slices.length} slice${slices.length === 1 ? '' : 's'}).`);
  }

  const tools = toolsOf({ raw: raw.ok ? raw.value : undefined, usage: usage.ok ? usage.value : undefined });
  if (!raw.ok && tools.length > 0) {
    notes.push('Tool definitions without schemas: the raw prompt index is unavailable, only the usage endpoint lists the tools.');
  }

  const rows = messagesOf(messages);
  if (transcript.ok) {
    notes.push(`${rows.length} message${rows.length === 1 ? '' : 's'} in the transcript.`);
  } else {
    notes.push('The message list could not be read.');
  }

  const resultUsage = usageOf(usage.value, messages, raw.value);
  if (!usage.ok) {
    const rawTotal = num(record(raw.value)?.measuredPrompt);
    const source = rawTotal !== undefined && rawTotal >= 0 ? 'the wire prompt index' : 'the last assistant message';
    if (resultUsage.tokens !== undefined) notes.push(`Context usage from ${source}: GET …/context/usage is unavailable.`);
  }
  const source = str(record(record(usage.value)?.prompt)?.source ?? record(raw.value)?.source);
  if (source === 'estimated') {
    notes.push('The server reports the prompt usage as estimated, not measured.');
  }

  const message: ContextInspectMessage = { sessionID, tools, messages: rows, usage: resultUsage };
  const model = modelOf(raw.ok ? raw.value : undefined, messages, deps.model?.());
  if (model !== undefined) message.model = model;
  if (systemPrompt !== undefined) message.systemPrompt = systemPrompt;
  if (notes.length > 0) message.note = notes.join(' ');
  return message;
}
