import {
  AgentInfo,
  AttemptStatus,
  CommandAttemptStatus,
  CommandBody,
  CommandInfo,
  ConfigEntry,
  CredentialSummary,
  Envelope,
  FileDiffInfo,
  FileEntry,
  IntegrationInfo,
  McpServerInfo,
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
  UsageLimitsInfo,
  unwrap,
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
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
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

  /**
   * The server expects `{ model: { providerID, id, variant? } }`.
   * ADDED (parity §2.4): `variant` is a `Model.Info.variants[].id` (a
   * reasoning effort); `undefined` or the `"default"` sentinel means "no
   * explicit effort", which the server normalises itself.
   */
  async setSessionModel(sessionID: string, model: { id: string; providerID: string; variant?: string }): Promise<void> {
    const body: Record<string, unknown> = { id: model.id, providerID: model.providerID };
    if (model.variant !== undefined && model.variant !== '' && model.variant !== 'default') {
      body.variant = model.variant;
    }
    await this.request<unknown>('POST', `/api/session/${encodeURIComponent(sessionID)}/model`, { body: { model: body } });
  }

  /** The server expects `{ agent: "<id>" }`. */
  async setSessionAgent(sessionID: string, agent: string): Promise<void> {
    await this.request<unknown>('POST', `/api/session/${encodeURIComponent(sessionID)}/agent`, { body: { agent } });
  }


  // ---------------------------------------------------------------------------
  // ADDED (parity §9.3) — session mutations used by the client commands,
  // the session menu, undo/redo and the review panel.

  /**
   * `PATCH /api/session/:id { title?, archived?, permissions? }` (§6.1, §6.3).
   * An empty `title` asks the server to regenerate it from the transcript.
   */
  async patchSession(
    sessionID: string,
    patch: { title?: string; archived?: boolean; permissions?: unknown },
  ): Promise<SessionInfo> {
    const payload = await this.request<Envelope<SessionInfo>>('PATCH', `/api/session/${encodeURIComponent(sessionID)}`, { body: patch });
    return unwrap<SessionInfo>(payload);
  }

  /** `POST /api/session/:id/fork { before? }` → the new (child) session (§6.4). */
  async forkSession(sessionID: string, before?: string): Promise<SessionInfo> {
    const payload = await this.request<Envelope<SessionInfo>>('POST', `/api/session/${encodeURIComponent(sessionID)}/fork`, {
      body: { before: before ?? null },
    });
    return unwrap<SessionInfo>(payload);
  }

  /**
   * `POST /api/session/:id/compact { id?, delivery? }` (§6.6). The server
   * answers `204` and emits `session.compaction.*` while it summarises.
   */
  async compactSession(sessionID: string, body: { id?: string; delivery?: 'steer' | 'queue' } = {}): Promise<void> {
    await this.request<void>('POST', `/api/session/${encodeURIComponent(sessionID)}/compact`, {
      body: { id: body.id ?? null, delivery: body.delivery ?? null },
    });
  }

  /**
   * `POST /api/session/:id/revert/stage { messageID, files? }` (§6.5): stages
   * a revert boundary. `files: false` leaves the working tree alone.
   */
  async stageRevert(sessionID: string, body: { messageID: string; files?: boolean }): Promise<void> {
    await this.request<void>('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/stage`, {
      body: { messageID: body.messageID, files: body.files ?? null },
    });
  }

  /** `POST /api/session/:id/revert/commit` (§6.5): discard what the revert hides. */
  async commitRevert(sessionID: string): Promise<void> {
    await this.request<void>('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/commit`);
  }

  /**
   * "Redo" (§6.5): restores every reverted message at once.
   *
   * LIVE NOTE (2.5.1): the documented `POST …/revert/clear` does not exist on
   * this server (the OpenAPI lists `…/revert/stage`, `…/revert` and
   * `…/revert/commit`; `…/revert/clear` answers 404, and `…/revert` without a
   * body is 400). Clearing is therefore implemented through the staged-revert
   * control the build does expose: re-read `Session.Info.revert`, and when one
   * is staged commit it with `…/revert/commit` — the only route that settles a
   * staging without a body.
   */
  async clearRevert(sessionID: string): Promise<void> {
    const legacy = await this.request<void>('POST', `/api/session/${encodeURIComponent(sessionID)}/revert/clear`).catch((error: unknown) => error);
    if (!(legacy instanceof OpenCodeError) || legacy.status !== 404) {
      return;
    }
    const session = await this.getSession(sessionID);
    if (session.revert && session.revert.messageID) {
      await this.commitRevert(sessionID);
    }
  }

  /** `POST /api/experimental/session/:id/wait` (§6.5): blocks until the run ends. */
  async waitSession(sessionID: string, options: { signal?: AbortSignal } = {}): Promise<void> {
    await this.request<void>('POST', `/api/experimental/session/${encodeURIComponent(sessionID)}/wait`, { signal: options.signal });
  }

  /**
   * `POST /api/session/:id/shell { command }` (§4, shell mode): the command is
   * run by the server in the session's location and recorded as a transcript
   * entry, exactly like typing `!cmd` in the desktop composer.
   */
  async runShell(sessionID: string, body: { command: string }): Promise<void> {
    await this.request<void>('POST', `/api/session/${encodeURIComponent(sessionID)}/shell`, { body: { command: body.command } });
  }

  /** `GET /api/session/:id/diff` → `FileDiff.Info[]` of the turn (§6.9). */
  async sessionDiff(sessionID: string, options: { from?: string; to?: string } = {}): Promise<FileDiffInfo[]> {
    const payload = await this.request<Envelope<FileDiffInfo[]>>('GET', `/api/session/${encodeURIComponent(sessionID)}/diff`, {
      query: { from: options.from, to: options.to },
    });
    return unwrap<FileDiffInfo[]>(payload) ?? [];
  }

  /**
   * `GET /api/vcs/diff { mode, base?, untracked? }` (§6.9). `untracked` is a
   * closed enum (`files` | `folders`); anything else makes the server answer
   * `400 Expected Vcs.Untracked`, so the caller's value is validated here.
   */
  async vcsDiff(options: { mode?: 'working' | 'branch' | 'committed'; base?: string; untracked?: 'files' | 'folders' } = {}): Promise<FileDiffInfo[]> {
    const untracked = options.untracked === 'files' || options.untracked === 'folders' ? options.untracked : 'folders';
    const payload = await this.request<Envelope<FileDiffInfo[]>>('GET', '/api/vcs/diff', {
      query: { mode: options.mode ?? 'working', base: options.base, untracked },
    });
    return unwrap<FileDiffInfo[]>(payload) ?? [];
  }

  /**
   * `GET /api/experimental/session/:id/export?sanitize=` → `SessionTransfer.Data`
   * (§6.10). Written to disk by the caller; never carries credentials.
   */
  async exportSession(sessionID: string, options: { sanitize?: boolean } = {}): Promise<unknown> {
    const payload = await this.request<Envelope<unknown> | unknown>('GET', `/api/experimental/session/${encodeURIComponent(sessionID)}/export`, {
      query: { sanitize: options.sanitize === false ? 'false' : 'true' },
    });
    return unwrap<unknown>(payload);
  }

  /** `POST /api/location/reload` (§4 `/reload`): re-reads config, agents, commands, MCP. */
  async reloadLocation(): Promise<void> {
    await this.request<void>('POST', '/api/location/reload');
  }

  // ---------------------------------------------------------------------------
  // ADDED (parity §9.1, §9.2, §9.19, §9.23, §9.25) — usage, credentials,
  // MCP, config documents and context usage.

  /** `GET /api/experimental/usage/limits` (§8.1) — `null` when not signed in. */
  async usageLimits(options: { signal?: AbortSignal } = {}): Promise<UsageLimitsInfo | null> {
    const payload = await this.request<Envelope<UsageLimitsInfo | null>>('GET', '/api/experimental/usage/limits', { signal: options.signal });
    const info = unwrap<UsageLimitsInfo | null>(payload);
    return info && typeof info === 'object' ? info : null;
  }

  /**
   * `GET /api/credential` (§8.2). The server returns credential **values** in
   * clear; this method keeps only the non-secret summary (id, integration,
   * label, type, active) so a caller can never accidentally log or forward a
   * key. Use `opencodeGoKey()` for the one place a value is actually needed.
   */
  async listCredentials(): Promise<CredentialSummary[]> {
    const raw = await this.rawCredentials();
    return raw.map((entry) => ({
      id: String(entry.id ?? ''),
      integrationID: String(entry.integrationID ?? ''),
      label: String(entry.label ?? entry.integrationID ?? ''),
      type: credentialValueType(entry.value),
      active: entry.active === true,
    }));
  }

  /**
   * ADDED (parity §9.2): the OpenCode key the Go gateway accepts — the active
   * `integrationID === 'opencode'` credential of `type: 'key'`. The value is
   * returned to the caller only; it is never logged and never leaves memory.
   */
  async opencodeGoKey(): Promise<string | undefined> {
    const raw = await this.rawCredentials();
    return opencodeKeyOf(raw);
  }

  /**
   * ADDED (multi-account): every OpenCode account of the server credential
   * store, each with the key behind it, so the quota collector can publish one
   * card per account. Covers the `opencode` integration of the desktop build
   * and the Go-only `opencode-go` one, in that order. Inactive accounts are
   * included (they are what the switcher offers). SECRET: `key` is handed to
   * the collector only; callers must never log or forward it.
   */
  async listOpencodeAccounts(options: { integrations?: string[] } = {}): Promise<OpenCodeAccountEntry[]> {
    const raw = await this.rawCredentials();
    return opencodeAccountsOf(raw, options.integrations ?? [...OPENCODE_ACCOUNT_INTEGRATIONS]);
  }

  /** Raw `GET /api/credential` list. SECRET: values must not be logged. */
  private async rawCredentials(): Promise<Array<Record<string, any>>> {
    const payload = await this.request<{ data?: unknown } | unknown[]>('GET', '/api/credential', { directory: null });
    const data = Array.isArray(payload) ? payload : Array.isArray((payload as { data?: unknown })?.data) ? (payload as { data: unknown[] }).data : [];
    return (data as unknown[]).filter((entry): entry is Record<string, any> => !!entry && typeof entry === 'object');
  }

  /** Store an API key (`POST /api/credential`, §9.25 / §9.19 — the server's key store). */
  async createKeyCredential(integrationID: string, key: string, options: { label?: string; activate?: boolean } = {}): Promise<CredentialSummary | undefined> {
    const payload = await this.request<Envelope<any>>('POST', '/api/credential', {
      directory: null,
      body: { integrationID, label: options.label, value: { type: 'key', key }, activate: options.activate ?? true },
    });
    const created = unwrap<any>(payload);
    if (!created || typeof created !== 'object') {
      return undefined;
    }
    return {
      id: String(created.id ?? ''),
      integrationID: String(created.integrationID ?? integrationID),
      label: String(created.label ?? integrationID),
      type: credentialValueType(created.value),
      active: created.active === true,
    };
  }

  /** `POST /api/credential/:id/activate` (§3.1 "Manage accounts"). */
  async activateCredential(credentialID: string): Promise<void> {
    await this.request<void>('POST', `/api/credential/${encodeURIComponent(credentialID)}/activate`, { directory: null });
  }

  /** `PATCH /api/credential/:id { label }`. */
  async renameCredential(credentialID: string, label: string): Promise<void> {
    await this.request<void>('PATCH', `/api/credential/${encodeURIComponent(credentialID)}`, { directory: null, body: { label } });
  }

  /** `DELETE /api/credential/:id`. */
  async deleteCredential(credentialID: string): Promise<void> {
    await this.request<void>('DELETE', `/api/credential/${encodeURIComponent(credentialID)}`, { directory: null });
  }

  /** `GET /api/mcp` (§5). */
  async listMcp(): Promise<McpServerInfo[]> {
    const payload = await this.request<Envelope<McpServerInfo[]>>('GET', '/api/mcp');
    return unwrap<McpServerInfo[]>(payload) ?? [];
  }

  /** `POST /api/experimental/mcp/:server/connect` (enable, §5). */
  async connectMcp(server: string): Promise<void> {
    await this.request<void>('POST', `/api/experimental/mcp/${encodeURIComponent(server)}/connect`);
  }

  /** `POST /api/experimental/mcp/:server/disconnect` (disable for this run, §5). */
  async disconnectMcp(server: string): Promise<void> {
    await this.request<void>('POST', `/api/experimental/mcp/${encodeURIComponent(server)}/disconnect`);
  }

  /** `GET /api/config` (§3.2): the config documents of the location, highest precedence last. */
  async listConfig(): Promise<ConfigEntry[]> {
    const payload = await this.request<ConfigEntry[] | Envelope<ConfigEntry[]>>('GET', '/api/config');
    const list = Array.isArray(payload) ? payload : unwrap<ConfigEntry[]>(payload);
    return Array.isArray(list) ? list : [];
  }

  /**
   * `GET /api/experimental/session/:id/context/usage` (§6.6, §9.23): the
   * window, per-bucket prompt breakdown and cache statistics. The build on
   * this machine returns a richer shape than the documented
   * `SessionContextUsage.Info`; the whole body is passed through untouched and
   * `contextUsageOf()` normalises what the meter needs.
   */
  async contextUsage(sessionID: string): Promise<Record<string, unknown> | undefined> {
    const payload = await this.request<Envelope<Record<string, unknown>>>('GET', `/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`);
    const data = unwrap<Record<string, unknown>>(payload);
    return data && typeof data === 'object' ? data : undefined;
  }

  /**
   * ADDED (context inspector): `GET /api/experimental/session/:id/context/raw?includePrompt=true`
   * (`SessionContextUsage.RawInfo`): the wire-ordered prompt — one `system` part per system-prompt
   * slice (verbatim text), one `tools` part with the JSON of every tool definition, then one part per
   * active message. This is the only endpoint that exposes the *assembled* system prompt and the tool
   * schemas; see `docs/host-protocol.md` §12. 404s on servers that predate it, which callers handle.
   */
  async contextRaw(sessionID: string, options: { includePrompt?: boolean } = {}): Promise<Record<string, unknown> | undefined> {
    const payload = await this.request<Envelope<Record<string, unknown>>>('GET', `/api/experimental/session/${encodeURIComponent(sessionID)}/context/raw`, {
      query: { includePrompt: options.includePrompt === false ? 'false' : 'true' },
    });
    const data = unwrap<Record<string, unknown>>(payload);
    return data && typeof data === 'object' ? data : undefined;
  }

  /**
   * ADDED (context inspector): `GET /api/experimental/session/:id/context/usage` with the per-tool labels
   * the panel needs when `context/raw` is not available (`topItems` ≤ 50, the server's own cap).
   */
  async contextUsageDetailed(sessionID: string): Promise<Record<string, unknown> | undefined> {
    const payload = await this.request<Envelope<Record<string, unknown>>>('GET', `/api/experimental/session/${encodeURIComponent(sessionID)}/context/usage`, {
      query: { topItems: '50' },
    });
    const data = unwrap<Record<string, unknown>>(payload);
    return data && typeof data === 'object' ? data : undefined;
  }

  /** `GET /api/info → paths.tmp`, where uploads go (`<tmp>/uploads/<uuid>/`, §6.7). */
  async paths(): Promise<{ tmp?: string } | undefined> {
    const info = await this.info();
    return (info as { paths?: { tmp?: string } }).paths;
  }

  /**
   * `POST /api/experimental/fs/write?path=<path>` with a binary body (§6.7).
   * Used for attachments the server cannot read from the shared filesystem.
   */
  async writeFileByPath(path: string, payload: Uint8Array): Promise<{ path?: string; bytes?: number } | undefined> {
    const response = await this.fetchImpl(this.url('/api/experimental/fs/write', undefined, { path }), {
      method: 'POST',
      headers: { ...this.authHeaders(), 'content-type': 'application/octet-stream' },
      body: payload as unknown as BodyInit,
    });
    if (!response.ok) {
      throw await toError(response);
    }
    const text = await response.text();
    if (text.trim() === '') {
      return undefined;
    }
    return unwrap<{ path?: string; bytes?: number }>(JSON.parse(text));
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

/** `value.type` of a credential entry, clamped to what the UI understands. */
function credentialValueType(value: unknown): CredentialSummary['type'] {
  const type = value && typeof value === 'object' ? (value as { type?: unknown }).type : undefined;
  return type === 'oauth' || type === 'external' || type === 'command' || type === 'env' || type === 'key' ? type : 'key';
}

/**
 * ADDED (parity §9.2): the OpenCode Go gateway key among `GET /api/credential`
 * entries: the active `integrationID === 'opencode'` key credential. Active
 * wins over inactive; the first active one is the key the server itself uses.
 */
export function opencodeKeyOf(entries: ReadonlyArray<Record<string, any>>): string | undefined {
  const candidates = entries.filter(
    (entry) => entry && entry.integrationID === 'opencode' && entry.value && typeof entry.value === 'object' && entry.value.type === 'key',
  );
  const keyed = candidates
    .map((entry) => ({ active: entry.active === true, key: typeof entry.value.key === 'string' ? (entry.value.key as string) : '' }))
    .filter((entry) => entry.key !== '');
  return keyed.find((entry) => entry.active)?.key ?? keyed[0]?.key;
}

/**
 * ADDED (multi-account): the account-bearing integrations, most specific
 * first. The desktop build keeps both OpenCode accounts under `opencode`;
 * the Go-only integration is read when it holds a credential too.
 */
export const OPENCODE_ACCOUNT_INTEGRATIONS: readonly string[] = ['opencode', 'opencode-go'];

/** ADDED (multi-account): one OpenCode account with its key. SECRET, never logged. */
export interface OpenCodeAccountEntry {
  credentialID: string;
  integrationID: string;
  label: string;
  active: boolean;
  key: string;
}

/**
 * ADDED (multi-account): `GET /api/credential` → the accounts the quota cards
 * and the model-picker switcher render. Only key credentials (`type: 'key'`)
 * of one of `integrations` are accounts here: an OAuth grant is a sign-in, not
 * a switchable account. A credential with no usable key is skipped, since
 * nothing can be measured for it.
 */
export function opencodeAccountsOf(
  entries: ReadonlyArray<Record<string, any>>,
  integrations: readonly string[] = OPENCODE_ACCOUNT_INTEGRATIONS,
): OpenCodeAccountEntry[] {
  const accounts: OpenCodeAccountEntry[] = [];
  const seen = new Set<string>();
  for (const entry of entries ?? []) {
    if (!entry || typeof entry !== 'object') continue;
    const integrationID = typeof entry.integrationID === 'string' ? entry.integrationID : '';
    if (!integrations.includes(integrationID)) continue;
    const value = entry.value && typeof entry.value === 'object' ? entry.value : undefined;
    if (!value || value.type !== 'key') continue;
    const key = typeof value.key === 'string' ? value.key : '';
    const credentialID = String(entry.id ?? '');
    if (key === '' || credentialID === '' || seen.has(credentialID)) continue;
    seen.add(credentialID);
    accounts.push({
      credentialID,
      integrationID,
      label: typeof entry.label === 'string' && entry.label !== '' ? entry.label : integrationID,
      active: entry.active === true,
      key,
    });
  }
  // Integration priority, then the active account, then label: the active
  // credential of the preferred integration is the first row.
  const priority = (integrationID: string): number => {
    const index = integrations.indexOf(integrationID);
    return index === -1 ? integrations.length : index;
  };
  return accounts.sort((a, b) => {
    const byIntegration = priority(a.integrationID) - priority(b.integrationID);
    if (byIntegration !== 0) return byIntegration;
    if (a.active !== b.active) return a.active ? -1 : 1;
    return a.label.localeCompare(b.label);
  });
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
