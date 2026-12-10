import {
  AgentInfo,
  AttemptStatus,
  CommandAttemptStatus,
  CommandBody,
  CommandInfo,
  Envelope,
  FileEntry,
  IntegrationInfo,
  MessagesEnvelope,
  ModelInfo,
  OAuthAttempt,
  PermissionDecision,
  PermissionRequest,
  PromptBody,
  ProviderInfo,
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

/** A `Form.Answer` value: string, number, boolean or a string list. */
export type FormValue = string | number | boolean | string[];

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

  private url(path: string, directory?: string | null, query?: Record<string, string | undefined>): string {
    const target = new URL(`${this.baseUrl}${path}`);
    const dir = directory === null ? undefined : directory ?? this.defaultDirectory;
    if (dir) {
      target.searchParams.set('location[directory]', dir);
    }
    for (const [key, value] of Object.entries(query ?? {})) {
      if (value !== undefined && value !== '') {
        target.searchParams.set(key, value);
      }
    }
    return target.toString();
  }

  async request<T>(
    method: 'GET' | 'POST' | 'PATCH' | 'DELETE',
    path: string,
    options: { body?: unknown; directory?: string | null; signal?: AbortSignal; accept?: string; query?: Record<string, string | undefined> } = {},
  ): Promise<T> {
    const headers: Record<string, string> = { ...this.authHeaders(), accept: options.accept ?? 'application/json' };
    let payload: string | undefined;
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(options.body);
    }
    const response = await this.fetchImpl(this.url(path, options.directory, options.query), {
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
   * Sends a slash command. The server answers `204` immediately and runs the
   * command as an ordinary turn, so the transcript streams over `/api/event`
   * exactly like a prompt.
   */
  async command(sessionID: string, body: CommandBody): Promise<void> {
    await this.request<void>('POST', `/api/session/${encodeURIComponent(sessionID)}/command`, { body });
  }

  // ---------------------------------------------------------------------------
  // Providers & integrations (the "Connect provider" dialog of the desktop app)

  /** `GET /api/provider`: configured providers for the location. */
  async listProviders(): Promise<ProviderInfo[]> {
    const payload = await this.request<Envelope<ProviderInfo[]>>('GET', '/api/provider');
    return payload?.data ?? [];
  }

  /**
   * `GET /api/integration`: every integration the server knows (hundreds), with
   * the methods it supports and the connections already stored.
   */
  async listIntegrations(): Promise<IntegrationInfo[]> {
    const payload = await this.request<Envelope<IntegrationInfo[]>>('GET', '/api/integration');
    return payload?.data ?? [];
  }

  async getIntegration(integrationID: string): Promise<IntegrationInfo> {
    const payload = await this.request<Envelope<IntegrationInfo>>('GET', `/api/integration/${encodeURIComponent(integrationID)}`);
    return payload.data;
  }

  /** `POST …/connect/key`: stores an API key form answer. */
  async connectKey(integrationID: string, body: { key: string; answer?: Record<string, FormValue> | null; label?: string | null }): Promise<void> {
    await this.request<unknown>('POST', `/api/integration/${encodeURIComponent(integrationID)}/connect/key`, {
      body: { key: body.key, answer: body.answer ?? null, label: body.label ?? null },
    });
  }

  /**
   * `POST …/connect/oauth`: opens a browser OAuth device/PKCE flow. The
   * response carries the URL to open and whether the user must paste a code.
   */
  async startOauth(integrationID: string, body: { methodID: string; answer?: Record<string, FormValue> | null; label?: string | null }): Promise<OAuthAttempt> {
    const payload = await this.request<Envelope<OAuthAttempt>>('POST', `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth`, {
      body: { methodID: body.methodID, answer: body.answer ?? null, label: body.label ?? null },
    });
    return payload.data;
  }

  /** `GET …/connect/oauth/:attemptID`: poll the attempt. */
  async oauthStatus(integrationID: string, attemptID: string): Promise<AttemptStatus> {
    const payload = await this.request<Envelope<AttemptStatus>>(
      'GET',
      `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`,
    );
    return payload.data;
  }

  /** `POST …/connect/oauth/:attemptID/complete`: hand the pasted code back. */
  async completeOauth(integrationID: string, attemptID: string, code?: string): Promise<void> {
    await this.request<unknown>('POST', `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}/complete`, {
      body: { code: code ?? null },
    });
  }

  async cancelOauth(integrationID: string, attemptID: string): Promise<void> {
    await this.request<unknown>('DELETE', `/api/integration/${encodeURIComponent(integrationID)}/connect/oauth/${encodeURIComponent(attemptID)}`);
  }

  /** `POST …/connect/command`: methods that run a local CLI login. */
  async connectCommand(integrationID: string, body: { methodID: string; label?: string | null }): Promise<{ attemptID: string }> {
    const payload = await this.request<Envelope<{ attemptID: string; time: { created: number; expires: number } }>>(
      'POST',
      `/api/integration/${encodeURIComponent(integrationID)}/connect/command`,
      { body: { methodID: body.methodID, label: body.label ?? null } },
    );
    return payload.data;
  }

  /** `GET …/connect/command/:attemptID`: poll a command-backed sign-in. */
  async commandStatus(integrationID: string, attemptID: string): Promise<CommandAttemptStatus> {
    const payload = await this.request<Envelope<CommandAttemptStatus>>(
      'GET',
      `/api/integration/${encodeURIComponent(integrationID)}/connect/command/${encodeURIComponent(attemptID)}`,
    );
    return payload.data;
  }

  /** `POST …/connect/external`: methods handled by a local CLI or gcloud (`external`). */
  async connectExternal(integrationID: string, body: { methodID: string; answer?: Record<string, FormValue> | null; label?: string | null }): Promise<void> {
    await this.request<unknown>('POST', `/api/integration/${encodeURIComponent(integrationID)}/connect/external`, {
      body: { methodID: body.methodID, answer: body.answer ?? null, label: body.label ?? null },
    });
  }

  // ---------------------------------------------------------------------------
  // Commands, mentions, permissions

  /** `GET /api/command`: built-in slash commands plus custom ones from the config. */
  async listCommands(): Promise<CommandInfo[]> {
    const payload = await this.request<Envelope<CommandInfo[]>>('GET', '/api/command');
    return payload?.data ?? [];
  }

  /** `GET /api/fs/find`: ripgrep-backed path search inside the location. */
  async findFiles(query: string, options: { type?: 'file' | 'directory'; limit?: number } = {}): Promise<FileEntry[]> {
    const payload = await this.request<Envelope<FileEntry[]>>('GET', '/api/fs/find', {
      query: { query, type: options.type, limit: options.limit !== undefined ? String(options.limit) : undefined },
    });
    return payload?.data ?? [];
  }

  /**
   * Pending permission requests of one session. A child (subagent) session's
   * requests are reported on the child, so callers must ask for each session
   * they watch.
   */
  async listPermissions(sessionID: string): Promise<PermissionRequest[]> {
    const payload = await this.request<{ data: PermissionRequest[] }>('GET', `/api/session/${encodeURIComponent(sessionID)}/permission`);
    return payload?.data ?? [];
  }

  /** Pending permission requests of every session in the location. */
  async listPendingPermissions(): Promise<PermissionRequest[]> {
    const payload = await this.request<Envelope<PermissionRequest[]>>('GET', '/api/permission/request');
    return payload?.data ?? [];
  }

  /** Child sessions of a session (subagents started by the `subagent` tool). */
  async listChildSessions(sessionID: string): Promise<SessionInfo[]> {
    const sessions = await this.listSessions();
    return sessions.filter((session) => session.parentID === sessionID);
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
