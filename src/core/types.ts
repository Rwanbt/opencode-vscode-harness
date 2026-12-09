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
}

export interface AgentInfo {
  id: string;
  name: string;
  description?: string;
  mode?: 'subagent' | 'primary' | 'all';
  hidden?: boolean;
  model?: ModelRef;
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
}

export interface PromptBody {
  text: string;
  files?: PromptFileAttachment[];
  agents?: Array<{ name: string }>;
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
