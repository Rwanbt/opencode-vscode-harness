import {
  AgentInfo,
  Envelope,
  MessagesEnvelope,
  ModelInfo,
  PermissionDecision,
  PromptBody,
  SessionInfo,
  SessionsEnvelope,
  ServerEvent,
} from './types';

export interface ServerInfo {
  version?: string;
  pid?: number;
  urls?: string[];
  capabilities?: { persistentPty?: boolean };
}

export interface ClientOptions {
  baseUrl: string;
  password?: string;
  /** Default directory used for `location[directory]` when a call does not pass one. */
  directory?: string;
  fetchImpl?: typeof fetch;
}

export class OpenCodeError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly tag?: string,
  ) {
    super(message);
    this.name = 'OpenCodeError';
  }
}

const BASIC_USER = 'opencode';

/**
 * Minimal typed client over the OpenCode server HTTP API (`/api/*`).
 *
 * The generated `@opencode-ai/sdk` bundled with the OpenCode CLI targets the
 * older `/session`, `/event`, … routes of server `2.2.x`. The v2 server used by
 * OpenCode Desktop moved everything under `/api` and answers `/v2/**` with the
 * SPA HTML, so a small explicit client is both smaller and easier to keep in
 * sync than aliasing SDK routes.
 */
export class OpenCodeClient {
  readonly baseUrl: string;
  private readonly password: string | undefined;
  private readonly defaultDirectory: string | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(options: ClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '');
    this.password = options.password;
    this.defaultDirectory = options.directory;
    // `fetch` is bound so undici never receives the client as `this`.
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
  }

  private authHeaders(): Record<string, string> {
    if (!this.password) {
      return {};
    }
    const token = Buffer.from(`${BASIC_USER}:${this.password}`, 'utf8').toString('base64');
    return { authorization: `Basic ${token}` };
  }

  private url(path: string, directory?: string | null): string {
    const target = new URL(`${this.baseUrl}${path}`);
    const dir = directory === null ? undefined : directory ?? this.defaultDirectory;
    if (dir) {
      target.searchParams.set('location[directory]', dir);
    }
    return target.toString();
  }

  async request<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, options: { body?: unknown; directory?: string | null; signal?: AbortSignal; accept?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { ...this.authHeaders(), accept: options.accept ?? 'application/json' };
    let payload: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(options.body);
    }
    const response = await this.fetchImpl(this.url(path, options.directory), {
      method,
      headers,
      body: payload,
      signal: options.signal,
    });
    if (!response.ok) {
      throw await toError(response);
    }
    if (response.status === 204) {
      return undefined as T;
    }
    const text = await response.text();
    if (text.trim() === '') {
      return undefined as T;
    }
    return JSON.parse(text) as T;
  }

  /** GET `/api/info`: unauthenticated-shaped metadata used as a liveness probe. */
  async info(options: { signal?: AbortSignal } = {}): Promise<ServerInfo> {
    return this.request<ServerInfo>('GET', '/api/info', { directory: null, signal: options.signal });
  }

  async listSessions(): Promise<SessionInfo[]> {
    const payload = await this.request<SessionsEnvelope>('GET', '/api/session');
    return payload?.data ?? [];
  }

  async getSession(sessionID: string): Promise<SessionInfo> {
    const payload = await this.request<Envelope<SessionInfo>>('GET', `/api/session/${encodeURIComponent(sessionID)}`);
    return payload.data;
  }

  async createSession(options: { title?: string; agent?: string; model?: { id: string; providerID: string }; directory?: string } = {}): Promise<SessionInfo> {
    const body: Record<string, unknown> = {};
    if (options.title) {
      body.title = options.title;
    }
    if (options.agent) {
      body.agent = options.agent;
    }
    if (options.model) {
      body.model = options.model;
    }
    if (options.directory) {
      body.location = { directory: options.directory };
    }
    const payload = await this.request<Envelope<SessionInfo>>('POST', '/api/session', { body });
    return payload.data;
  }

  async deleteSession(sessionID: string): Promise<void> {
    await this.request<void>('DELETE', `/api/session/${encodeURIComponent(sessionID)}`);
  }

  async listMessages(sessionID: string): Promise<MessagesEnvelope['data']> {
    const payload = await this.request<MessagesEnvelope>('GET', `/api/session/${encodeURIComponent(sessionID)}/message`);
    return payload?.data ?? [];
  }

  /**
   * Queues a prompt. The call returns as soon as the message is queued; the
   * answer streams over `/api/event`. `delivery: 'steer'` delivers before the
   * agent's next model call, `queue` waits for the current turn to finish.
   */
  async prompt(sessionID: string, body: PromptBody): Promise<{ id: string }> {
    const payload = await this.request<Envelope<{ id: string }>>('POST', `/api/session/${encodeURIComponent(sessionID)}/prompt`, {
      body: { ...body, delivery: body.delivery ?? 'steer' },
    });
    return payload?.data;
  }

  async interrupt(sessionID: string): Promise<boolean> {
    const payload = await this.request<{ interrupted?: boolean }>('POST', `/api/session/${encodeURIComponent(sessionID)}/interrupt`);
    return payload?.interrupted === true;
  }

  /** The server expects `{ model: { providerID, id } }`. */
  async setSessionModel(sessionID: string, model: { id: string; providerID: string }): Promise<void> {
    await this.request<unknown>('POST', `/api/session/${encodeURIComponent(sessionID)}/model`, { body: { model } });
  }

  /** The server expects `{ agent: "<id>" }`. */
  async setSessionAgent(sessionID: string, agent: string): Promise<void> {
    await this.request<unknown>('POST', `/api/session/${encodeURIComponent(sessionID)}/agent`, { body: { agent } });
  }

  async respondPermission(sessionID: string, requestID: string, decision: PermissionDecision, message?: string): Promise<void> {
    await this.request<unknown>('POST', `/api/session/${encodeURIComponent(sessionID)}/permission/${encodeURIComponent(requestID)}/reply`, {
      body: { decision, message: message ?? null },
    });
  }

  async listModels(): Promise<ModelInfo[]> {
    const payload = await this.request<Envelope<ModelInfo[]>>('GET', '/api/model');
    return payload?.data ?? [];
  }

  async listAgents(): Promise<AgentInfo[]> {
    const payload = await this.request<Envelope<AgentInfo[]>>('GET', '/api/agent');
    return payload?.data ?? [];
  }

  /**
   * Opens the server-sent event stream. The caller owns the abort signal; the
   * returned promise resolves when the stream closes.
   */
  async subscribe(onEvent: (event: ServerEvent) => void, signal: AbortSignal): Promise<void> {
    const response = await this.fetchImpl(this.url('/api/event', null), {
      method: 'GET',
      headers: { ...this.authHeaders(), accept: 'text/event-stream' },
      signal,
    });
    if (!response.ok) {
      throw await toError(response);
    }
    if (!response.body) {
      throw new OpenCodeError('Event stream has no body', response.status);
    }
    await readEventStream(response.body, onEvent, signal);
  }
}

async function toError(response: Response): Promise<OpenCodeError> {
  let tag: string | undefined;
  let message = `${response.status} ${response.statusText}`;
  try {
    const text = await response.text();
    if (text) {
      const parsed = JSON.parse(text) as { _tag?: string; message?: string };
      tag = parsed._tag;
      message = [parsed.message ?? text, parsed._tag ? `(${parsed._tag})` : ''].filter(Boolean).join(' ');
    }
  } catch {
    // Non-JSON error body: keep the status line.
  }
  if (response.status === 401) {
    message = `Unauthorized: ${message}. Check the server password.`;
  }
  return new OpenCodeError(message, response.status, tag);
}

/**
 * Incremental SSE parser. Handles `\n\n` and `\r\n\r\n` frame separators,
 * multi-line `data:` fields, comment lines (`:` heartbeat) and returns each
 * parsed JSON payload to `onEvent`. Malformed frames are skipped rather than
 * breaking the stream.
 */
export async function readEventStream(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: ServerEvent) => void,
  signal?: AbortSignal,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      if (signal?.aborted) {
        break;
      }
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      buffer = buffer.replace(/\r\n/g, '\n');
      let boundary = buffer.indexOf('\n\n');
      while (boundary !== -1) {
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        dispatchFrame(frame, onEvent);
        boundary = buffer.indexOf('\n\n');
      }
    }
    if (buffer.trim() !== '') {
      dispatchFrame(buffer, onEvent);
    }
  } finally {
    // Cancelling releases the underlying socket. `releaseLock()` alone leaves
    // the TCP connection open, which keeps the server's SSE registrations (and
    // its accept queue) alive across reconnects.
    try {
      await reader.cancel();
    } catch {
      // The stream may already be closed or errored; nothing to release.
    }
    reader.releaseLock();
  }
}

/** Exported for unit tests: parses one SSE frame and emits its JSON payload. */
export function dispatchFrame(frame: string, onEvent: (event: ServerEvent) => void): void {
  const dataLines: string[] = [];
  for (const rawLine of frame.split('\n')) {
    const line = rawLine.trimEnd();
    if (line === '' || line.startsWith(':')) {
      continue;
    }
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /, ''));
    }
  }
  if (dataLines.length === 0) {
    return;
  }
  const payload = dataLines.join('\n');
  try {
    const parsed = JSON.parse(payload) as ServerEvent;
    if (parsed && typeof parsed === 'object' && typeof parsed.type === 'string') {
      onEvent(parsed);
    }
  } catch {
    // Ignore malformed payloads; the stream stays open.
  }
}
