/**
 * Wire types for the OpenCode server (`opencode serve`) as shipped by
 * OpenCode Desktop v2 (server `opencode-cli serve`, `2.4.x`).
 *
 * The server exposes a single HTTP API under `/api/*` protected by HTTP basic
 * auth (user `opencode`). `/v2/**` on the same port is only the SPA route
 * namespace of the desktop web client and returns HTML, so it is *not* an API
 * prefix. These types mirror the JSON shapes we rely on; they are intentionally
 * structural and tolerant so a server upgrade degrades gracefully.
 */

export interface ModelRef {
  id: string;
  providerID: string;
  variant?: string;
}

/** ADDED (parity §2.4, §9.5): a reasoning-effort / thinking level of a model. */
export interface ModelVariant {
  id: string;
  /** Opaque request settings; clients present the id, never interpret it. */
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
  body?: Record<string, unknown>;
}

/** ADDED (parity §9.4, §9.5): price per 1M tokens, as `Model.Info.cost` reports it. */
export interface ModelCost {
  input: number;
  output: number;
  cache?: { read: number; write?: number };
}

export interface ModelInfo {
  id: string;
  modelID: string;
  providerID: string;
  name: string;
  type?: string;
  family?: string;
  status?: string;
  enabled?: boolean;
  limit?: { context: number; output: number };
  /** ADDED (parity): reasoning efforts (`GET /api/model` → `Model.Info.variants`). */
  variants?: ModelVariant[];
  /** ADDED (parity): price list; `input === 0` marks a free model (§2.2). */
  cost?: ModelCost[];
  /** ADDED (parity): release date, used by the visibility rule (§2.5). */
  time?: { released?: number; created?: number; updated?: number };
  /** ADDED (parity): what the model accepts (`capabilities.input`, §6.7 / §9.18). */
  capabilities?: { input?: string[]; output?: string[]; tools?: boolean; temperature?: boolean };
  /** ADDED (parity §2.7): `{ base, id, faster }` marks a fast/slow twin of another model. */
  experimental?: { speed?: { base?: string; id?: string; faster?: boolean }; promotion?: unknown };
}

export interface AgentInfo {
  id: string;
  name: string;
  description?: string;
  mode?: 'subagent' | 'primary' | 'all';
  hidden?: boolean;
  model?: ModelRef;
}

/**
 * `GET /api/provider`: a configured provider (credentials and integrations
 * resolved server-side). `activation` is the user's switch: `enabled`,
 * `disabled`, or `auto` (on when it has a usable credential).
 */
export interface ProviderInfo {
  id: string;
  canonical?: string;
  /** Integration id the provider authenticates through (a key in `/api/integration`). */
  integrationID?: string;
  name: string;
  activation?: 'auto' | 'enabled' | 'disabled';
  package?: string;
  settings?: Record<string, unknown>;
  headers?: Record<string, string>;
}

/**
 * A stored connection of an integration: a credential (`type: 'credential'`)
 * or an environment variable the server noticed (`type: 'env'`).
 */
export type ConnectionInfo =
  | {
      type: 'credential';
      id: string;
      label: string;
      method: 'key' | 'oauth' | 'external';
      status?: { status: 'needs_auth'; message: string; url?: string };
    }
  | { type: 'env'; name: string; status?: { status: 'needs_auth'; message: string } };

/** Form field of an `external` (or `oauth`) connection method. */
export interface FormField {
  key: string;
  type: 'string' | 'number' | 'integer' | 'boolean' | 'multiselect' | 'external';
  title?: string;
  description?: string;
  required?: boolean;
  hidden?: boolean;
  placeholder?: string;
  default?: string | number | boolean | string[];
  options?: Array<{ value: string; label: string; description?: string }>;
  pattern?: string;
  custom?: boolean;
  when?: Array<{ key: string; op: 'eq' | 'neq'; value: string | number | boolean }>;
  /** `external` fields only: URL to open. */
  url?: string;
}

export type IntegrationMethod =
  | { type: 'key'; label?: string; id?: string; form?: FormField[] }
  | { type: 'oauth'; id: string; label: string; form?: FormField[] }
  | { type: 'command'; id: string; label: string; command: string[] }
  | { type: 'external'; id: string; label: string; form?: FormField[] }
  | { type: 'env'; names: string[] };

export interface IntegrationInfo {
  id: string;
  name: string;
  metadata?: Record<string, unknown>;
  methods: IntegrationMethod[];
  connections: ConnectionInfo[];
}

/**
 * One OAuth attempt (`POST /api/integration/:id/connect/oauth`).
 * `mode: 'auto'` means the browser callback completes it; `mode: 'code'`
 * means the user pastes a code into `.../complete` (also required when
 * `paste` is set, together with `instructions`).
 */
export interface OAuthAttempt {
  attemptID: string;
  url: string;
  instructions?: string;
  mode: 'auto' | 'code';
  paste?: true;
  time: { created: number; expires: number };
}

export type AttemptStatus =
  | { status: 'pending'; time: { created: number; expires: number } }
  | { status: 'complete'; time: { created: number; expires: number } }
  | { status: 'failed'; message: string; time: { created: number; expires: number } }
  | { status: 'expired'; time: { created: number; expires: number } };

/** Status of a `command`-method sign-in attempt (`…/connect/command/:attemptID`). */
export type CommandAttemptStatus =
  | { status: 'pending'; message?: string; time: { created: number; expires: number } }
  | { status: 'complete'; time: { created: number; expires: number } }
  | { status: 'failed'; message: string; time: { created: number; expires: number } }
  | { status: 'expired'; time: { created: number; expires: number } };

export interface CommandInfo {
  name: string;
  description?: string;
}

/** `GET /api/fs/find`: a path relative to the location directory. */
export interface FileEntry {
  path: string;
  type: 'file' | 'directory';
}

/**
 * `Permission.Request`: asked over `permission.asked` and listed by
 * `GET /api/session/:id/permission`. `action` is the tool permission class
 * (`read`, `write`, `bash`, `question`, …), `resources` the paths or command
 * patterns the rule applies to.
 */
export interface PermissionRequest {
  id: string;
  sessionID: string;
  action: string;
  resources: string[];
  save?: string[];
  metadata?: Record<string, unknown>;
  source?: { type: 'tool'; messageID: string; id: string };
  message?: string;
}

/**
 * ADDED (parity §6.5): the *staged* revert boundary of a session
 * (`Session.Info.revert`). `messageID` is the first message hidden by the
 * revert; `files` the snapshot diff the server would restore.
 */
export interface SessionRevert {
  messageID: string;
  snapshot?: string;
  files?: FileDiffInfo[];
}

/** ADDED (parity §6.9): one changed file (`FileDiff.Info`). */
export interface FileDiffInfo {
  file: string;
  patch?: string;
  additions?: number;
  deletions?: number;
  status?: 'added' | 'deleted' | 'modified' | 'renamed';
  more?: boolean;
  /** Some builds report the path as `path`; normalised by `diffFilesOf`. */
  path?: string;
}

export interface SessionInfo {
  id: string;
  projectID: string;
  parentID?: string;
  title?: string;
  agent?: string;
  model?: ModelRef;
  time: { created: number; updated: number; archived?: number };
  outcome?: 'succeeded' | 'failed' | 'interrupted';
  location?: { directory: string };
  /** ADDED (parity): the staged revert boundary, when one is staged. */
  revert?: SessionRevert | null;
  permissions?: unknown;
}

/** ADDED (parity §8.1): `UsageLimits.Info` as `GET /api/experimental/usage/limits` returns it. */
export interface UsageMeter {
  /** Consumed percentage, 0..100. */
  percent: number;
  limited: boolean;
  /** Epoch milliseconds. */
  resetsAt?: number;
}

export interface UsageBudgetModel {
  providerID: string;
  modelID: string;
  name?: string;
  spent?: number;
}

export interface UsageBudget {
  id: string;
  limit: number;
  spent: number;
  scope: 'each' | 'combined';
  per: 'set' | 'model';
  coverage: 'all' | 'models';
  models?: UsageBudgetModel[];
  vendors?: string[];
  inputPriceAtLeast?: number;
  picked?: boolean;
  shared?: boolean;
  resetsAt?: number;
}

export interface UsageLimitsInfo {
  workspace?: { id: string; name?: string; usageURL?: string };
  go?: { rolling?: UsageMeter; weekly?: UsageMeter; monthly?: UsageMeter };
  budgets?: UsageBudget[];
}

/** ADDED (parity §3.1 / §9.19): one `GET /api/credential` entry, values excluded. */
export interface CredentialSummary {
  id: string;
  integrationID: string;
  label: string;
  type: 'key' | 'oauth' | 'external' | 'command' | 'env';
  active: boolean;
}

/** ADDED (parity §5): `GET /api/mcp` → `Mcp.Server`. */
export interface McpServerInfo {
  name: string;
  status: {
    status: 'connected' | 'pending' | 'disabled' | 'failed' | 'needs_auth';
    error?: string;
  };
  title?: string;
  integrationID?: string;
  tools?: number;
}

/** ADDED (parity §9.25): one entry of `GET /api/config` (document or directory). */
export interface ConfigDocumentEntry {
  type: 'document';
  path?: string;
  info?: Record<string, unknown>;
}

export interface ConfigDirectoryEntry {
  type: 'directory';
  path?: string;
  /** The server's answer for a directory entry is opaque to us. */
  info?: unknown;
}

export type ConfigEntry = ConfigDocumentEntry | ConfigDirectoryEntry;

/** ADDED (parity §2.1): `GET /api/command` entry, now with a human description. */
export interface CommandInfoFull extends CommandInfo {
  kind?: 'server' | 'client';
}

export interface TokenUsage {
  input?: number;
  output?: number;
  reasoning?: number;
  cache?: { read?: number; write?: number };
}

export interface ToolContentPart {
  type: string;
  text?: string;
}

export type ToolState =
  | { status: 'streaming' }
  | { status: 'running'; input?: Record<string, unknown> }
  | { status: 'completed'; input?: Record<string, unknown>; content?: ToolContentPart[]; metadata?: Record<string, unknown> }
  | { status: 'error'; input?: Record<string, unknown>; content?: ToolContentPart[]; error?: string; metadata?: Record<string, unknown> };

export type ContentPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text?: string }
  | { type: 'tool'; id: string; name: string; executed?: boolean; state?: ToolState };

export interface UserMessage {
  id: string;
  type: 'user';
  time: { created: number };
  text: string;
  files?: unknown[];
  agents?: unknown[];
  metadata?: Record<string, unknown>;
}

export interface AssistantMessage {
  id: string;
  type: 'assistant';
  time: { created: number; completed?: number; streamed?: number };
  agent?: string;
  model?: ModelRef;
  content?: ContentPart[];
  finish?: string;
  error?: unknown;
  cost?: number;
  tokens?: TokenUsage;
}

export interface IdleMessage {
  id: string;
  type: 'idle';
  outcome?: string;
  time?: { created: number };
}

export interface SystemMessage {
  id: string;
  type: 'synthetic' | 'system';
  time?: { created: number };
  text?: string;
  description?: string;
}

export type SessionMessage = UserMessage | AssistantMessage | IdleMessage | SystemMessage;

/** Server response envelope for list/get routes. */
export interface Envelope<T> {
  data: T;
  location?: { directory: string };
}

export interface SessionsEnvelope {
  data: SessionInfo[];
  cursor?: { previous?: string | null; next?: string | null };
}

export interface MessagesEnvelope {
  data: SessionMessage[];
  cursor?: { previous?: string | null; next?: string | null };
}

export interface InboxUser {
  id: string;
  sessionID: string;
  type: 'user';
  time: { created: number };
  payload: { text?: string };
  delivery?: 'steer' | 'queue';
}

/**
 * Streaming events observed from `GET /api/event` (server-sent events).
 * `data` carries the payload; `session.execution.*` bracket one agent run.
 */
export interface ServerEvent {
  id: string;
  type: string;
  created?: number;
  location?: { directory: string };
  data?: Record<string, unknown>;
}

export interface PromptFileAttachment {
  uri: string;
  name?: string;
  description?: string;
  /** Offsets of the `@`-mention in the prompt text this attachment replaces. */
  mention?: { start: number; end: number; text: string };
}

/** An `@agent` mention; the server records it next to the `@name` in the text. */
export interface PromptAgentAttachment {
  name: string;
  mention?: { start: number; end: number; text: string };
}

export interface PromptBody {
  text: string;
  files?: PromptFileAttachment[];
  agents?: PromptAgentAttachment[];
  skills?: Array<{ id: string; mention?: { start: number; end: number; text: string } }>;
  metadata?: Record<string, unknown>;
  delivery?: 'steer' | 'queue';
  /** `false` queues the message without starting the agent. */
  resume?: boolean;
}

/** `POST /api/session/:id/command`: a slash command and its arguments. */
export interface CommandBody {
  name: string;
  text: string;
  files?: PromptFileAttachment[];
  agents?: PromptAgentAttachment[];
  skills?: Array<{ id: string; mention?: { start: number; end: number; text: string } }>;
  delivery?: 'steer' | 'queue';
}

export type PermissionDecision = 'once' | 'always' | 'reject';

export interface ApiErrorBody {
  _tag?: string;
  message?: string;
}

/** Normalises the `{ location, data }` and bare-payload response shapes. */
export function unwrap<T>(payload: unknown): T {
  if (payload && typeof payload === 'object' && 'data' in (payload as Record<string, unknown>) && 'location' in (payload as Record<string, unknown>)) {
    return (payload as Envelope<T>).data;
  }
  if (payload && typeof payload === 'object' && 'data' in (payload as Record<string, unknown>)) {
    return (payload as Envelope<T>).data;
  }
  return payload as T;
}
