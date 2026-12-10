import type { AuthMethodOption } from '../core/catalog';
import type { PromptFileAttachment } from '../core/types';

export interface MessageViewDTO {
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** Markdown for assistant/system messages, plain text for user messages. */
  text: string;
  tools: Array<{
    id: string;
    name: string;
    status: 'streaming' | 'running' | 'completed' | 'error';
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
    /**
     * ADDED (parity): set when the tool call opened a child session — the
     * `subagent`/`task` tool. The webview may call `select-session` with it to
     * open that subagent's transcript (`{ type: 'select-session', sessionID }`).
     */
    childSessionID?: string;
  }>;
  streaming: boolean;
  error?: string;
}

export interface StateDTO {
  messages: MessageViewDTO[];
  status: 'idle' | 'running';
  activeMessageID?: string;
  /** Tokens currently occupying the context window (last assistant message input+output+cache). */
  usage?: { tokens: number; limit?: number; cost?: number };
  title?: string;
  /**
   * ADDED (parity): parent session id when this transcript is a subagent
   * (child) session, so the webview can render a "back to parent" affordance.
   */
  parentSessionID?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated: number;
  /** ADDED (parity): parent session id for subagent sessions. */
  parentID?: string;
}

export interface ModelOption {
  providerID: string;
  modelID: string;
  name: string;
  providerName?: string;
  contextLimit?: number;
}

/**
 * ADDED (parity §9.4): one row of the `models` message — the model picker's
 * data. It carries everything the desktop's row/flyout needs: reasoning
 * efforts, the free/latest badges, the release date, the accepted input
 * modalities and the price list.
 */
export interface ModelOptionDTO {
  providerID: string;
  modelID: string;
  name: string;
  providerName: string;
  /** Context window of the model, `0` when the server does not report one. */
  contextLimit: number;
  /** `Model.Info.variants[].id`, ordered by `EFFORT_ORDER` then alphabetically. */
  variants: string[];
  /** `opencode` model with `cost.input === 0` (or any model priced at 0). */
  free: boolean;
  /** Newest of its `family` for this provider (the visibility rule's family index). */
  latest: boolean;
  /** Epoch ms of `time.released`, `null` when unknown. */
  releaseDate: number | null;
  family: string | null;
  /** `capabilities.input`: `text`, `image`, `pdf`, `video`, `audio`… */
  inputModalities: string[];
  /** USD per 1M tokens, as `Model.Info.cost` reports it. */
  cost: Array<{ input: number; output: number; cache?: { read: number; write: number } }>;
  /** ADDED (parity §2.7): the row is the fast/slow twin of another model. */
  speed?: boolean;
}

/** ADDED (parity §9.1): the Console `usage/limits` payload, `resetsAt` in epoch ms. */
export interface UsageLimitsDTO {
  workspace?: { id: string; name?: string; usageURL?: string };
  go?: {
    rolling?: { percent: number; limited: boolean; resetsAt?: number };
    weekly?: { percent: number; limited: boolean; resetsAt?: number };
    monthly?: { percent: number; limited: boolean; resetsAt?: number };
  };
  budgets: Array<{
    id: string;
    limit: number;
    spent: number;
    scope: 'each' | 'combined';
    per: 'set' | 'model';
    coverage: 'all' | 'models';
    models: Array<{ providerID: string; modelID: string; name: string; spent?: number }>;
    vendors: string[];
    inputPriceAtLeast?: number;
    picked: boolean;
    shared: boolean;
    resetsAt?: number;
  }>;
}

/** ADDED (parity §9.16): one changed file of the review panel. */
export interface FileDiffDTO {
  /** Path relative to the workspace, as the server reports it. */
  file: string;
  additions: number;
  deletions: number;
  status: 'added' | 'deleted' | 'modified' | 'renamed';
  /** Unified patch (may be large; the UI renders counts, `open-diff` shows the editor). */
  patch?: string;
  /** Set when the server truncated the patch. */
  more?: boolean;
}

/** ADDED (parity §9.19): one stored credential, values never included. */
export interface CredentialDTO {
  id: string;
  integrationID: string;
  label: string;
  type: 'key' | 'oauth' | 'external' | 'command' | 'env';
  active: boolean;
}

/**
 * ADDED (multi-account): one account row of the model-picker switcher, as
 * grouped under `credentials.accounts[integrationID]`.
 */
export interface AccountDTO {
  credentialID: string;
  label: string;
  active: boolean;
}

/** ADDED (parity §9.25): a custom (OpenAI-compatible) provider of the user config. */
export interface CustomProviderDTO {
  id: string;
  name: string;
  baseURL?: string;
  models: Array<{ id: string; name: string }>;
}

/**
 * ADDED (context inspector, docs/host-protocol.md §12): answer to `inspect-context`.
 *
 * `systemPrompt` is the prompt the model actually receives (`GET …/context/raw`, verbatim slices with
 * their labels as `# ` headers) when the server exposes it; otherwise it is the agent definition and
 * `note` says so. `tools` are the definitions in effect (`source` from the definition's origin),
 * `messages` the transcript rows with their prompt-token cost, and `usage` the window `measured`/`limit`
 * plus the per-bucket breakdown. Previews are one line, ≤ 120 characters; nothing here is a secret and
 * no file content beyond what the prompt itself carries is included.
 */
export interface ContextInspectDTO {
  sessionID: string;
  /** `provider/model` the session runs on. */
  model?: string;
  systemPrompt?: string;
  tools: Array<{ name: string; description?: string; source?: 'builtin' | 'mcp' | 'custom'; inputSchema?: string }>;
  messages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; tokens?: number; preview: string }>;
  usage: { tokens?: number; limit?: number; buckets?: Array<{ label: string; tokens: number; percent?: number }> };
  /** Where the data came from, and what is missing. Absent when everything answered. */
  note?: string;
}

/**
 * ADDED (code blocks, §13): one file of a `code-diagnostics` answer. `path` is the key the webview sent
 * (so a refused or missing file still matches its block); `line`/`character` are 0-based in that file.
 */
export interface CodeDiagnosticDTO {
  line: number;
  character: number;
  endLine?: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
}

export interface CodeDiagnosticsFileDTO {
  path: string;
  exists: boolean;
  languageId?: string;
  diagnostics: CodeDiagnosticDTO[];
}

export interface AgentOption {
  id: string;
  name: string;
  /** ADDED (parity): `subagent` agents can only be @-mentioned, not selected. */
  mode?: 'subagent' | 'primary' | 'all';
  description?: string;
}

export type HostToWebview =
  | { type: 'state'; state: StateDTO; sessionID?: string }
  | { type: 'sessions'; sessions: SessionSummary[]; current?: string }
  | {
      type: 'catalog';
      models: ModelOption[];
      agents: AgentOption[];
      currentModel?: { providerID: string; modelID: string; /** ADDED (parity §9.4): the selected variant. */ variant?: string };
      currentAgent?: string;
      server?: { origin?: string; baseUrl?: string; version?: string };
      /**
       * ADDED (parity): the server's own provider list, so the UI can group
       * models and show "not connected" rather than an empty model menu.
       */
      providers?: Array<{
        id: string;
        name: string;
        /** `undefined` when the provider has no integration the extension can connect. */
        integrationID?: string;
        connected: boolean;
        /** Short state line: credential label, env var, or why it needs auth. */
        detail?: string;
        modelCount: number;
        /**
         * ADDED (parity §9 / providers panel): `claude`/`codex` when this
         * provider row is served by a subscription the `accounts` message also
         * lists, so the UI can merge both cards into one row.
         */
        subscription?: 'claude' | 'codex';
      }>;
    }
  | { type: 'context-pending'; files: PromptFileAttachment[] }
  | { type: 'connection'; status: 'connecting' | 'ready' | 'error'; detail?: string }
  | { type: 'error'; message: string }
  /* ------------------------------------------------------------------ */
  /* ADDED — parity messages. Every message below is new; the existing  */
  /* ones above are unchanged in shape.                                 */
  /* ------------------------------------------------------------------ */
  /**
   * ADDED: the slash-command list of the current location (`GET /api/command`):
   * built-ins (`init`, `review`, …) plus custom commands from the user config.
   * Sent after `ready`, after a server reconnect, and when the server reports
   * `command.updated`.
   * EXTENDED (parity §9.13): `kind` is `'server'` for a `GET /api/command`
   * entry (goes to `POST …/command`) and `'client'` for a command the client
   * owns; `action` names what the UI (or the host) does with it, and
   * `takesArgs` flags commands that expect arguments (`/rename <title>`).
   */
  | { type: 'commands'; commands: Array<{ name: string; description?: string; kind?: 'server' | 'client'; action?: string; takesArgs?: boolean }> }
  /**
   * ADDED: one entry per provider in the server's integration catalog, with
   * the ways it can be connected. `connected` counts stored credentials/env
   * vars; `methods` lists what the host can drive. Sent after `ready` and after
   * every successful connect; the UI may request a refresh with
   * `{ type: 'list-providers' }`.
   */
  | {
      type: 'providers';
      providers: Array<{
        id: string;
        name: string;
        /** Provider ids that authenticate through this integration. */
        providerIDs: string[];
        connected: boolean;
        connections: Array<{ id: string; label: string; method: 'key' | 'oauth' | 'external' }>;
        methods: AuthMethodOption[];
      }>;
    }
  /**
   * ADDED: answer to `search-mentions`. `items` is ordered files first, then
   * agents (subagents), then symbols. `value` is what to insert in the prompt:
   * a workspace-relative path for files, `@agent` for agents, `symbol:name` for
   * symbols.
   */
  | {
      type: 'mention-results';
      query: string;
      items: Array<{ kind: 'file' | 'agent' | 'symbol'; label: string; detail?: string; value: string; agentID?: string; path?: string }>;
    }
  /**
   * ADDED: a provider connection needs the user. Sent while an OAuth attempt
   * waits for the browser, and by non-interactive callers of the connect
   * command. The user pastes the code from the browser in the UI, which sends
   * `provider-oauth-code`.
   */
  | {
      type: 'provider-auth';
      phase: 'url' | 'waiting' | 'code' | 'done' | 'error';
      integrationID: string;
      methodID?: string;
      /** URL to open in the browser (`phase: 'url'`). */
      url?: string;
      /** What the server or the provider asks the user to do. */
      instructions?: string;
      attemptID?: string;
      message?: string;
    }
  /**
   * ADDED: a tool permission request (`permission.asked` event, or the pending
   * list when the view opens). The user answers with `permission-reply`.
   * `childSessionID` is set when the request belongs to a subagent session.
   */
  | {
      type: 'permission';
      id: string;
      sessionID: string;
      tool: string;
      action: string;
      title: string;
      patterns: string[];
      message?: string;
      childSessionID?: string;
    }
  /** ADDED: a permission request was answered or expired; drop it from the UI. */
  | { type: 'permission-dismissed'; id: string }

  /* ---------------------------------------------------------------- */
  /* ADDED — model picker, usage, credentials, MCP, custom providers.  */
  /* ---------------------------------------------------------------- */
  /**
   * ADDED (parity §9.4): the picker rows. Sent after every catalog refresh
   * (`ready`, `relay-config`, `provider.updated`, `select-model`, …). The
   * `catalog` message keeps its original shape for older clients.
   */
  | { type: 'models'; models: ModelOptionDTO[] }
  /**
   * ADDED (parity §9.13): a slash command the *client* owns was typed
   * (`/model`, `/usage`, `/connect`…). The host performs every command that
   * needs the server itself; this is only for actions that open a UI surface,
   * so the webview stays the owner of its dialogs. `action` is a
   * `core/commands.ts` `ClientAction`.
   */
  | { type: 'client-command'; name: string; args: string; action: string }
  /**
   * ADDED (parity §9.4): persisted picker preferences (`ModelState` in
   * `globalState`): favorites (newest first), recent (≤ 5, newest first),
   * explicit visibility per `"provider/model"`, and the chosen variant per
   * `"p/m"` (`undefined`/absent = Default).
   */
  | {
      type: 'model-prefs';
      favorites: Array<{ providerID: string; modelID: string }>;
      recent: Array<{ providerID: string; modelID: string }>;
      visibility: Record<string, 'show' | 'hide'>;
      variants: Record<string, string>;
    }
  /**
   * ADDED (parity §9.1 / §8.1): `GET /api/experimental/usage/limits`, values
   * redacted of anything secret. `info: null` = this location is not signed in
   * to an OpenCode Console workspace (the Go card then comes from the key).
   * Refreshed on `ready`, on `open-usage`, on a budget-limit step failure and
   * (throttled 10 s) when a run succeeds.
   */
  | { type: 'usage-limits'; info: UsageLimitsDTO | null; readAt: number }
  /**
   * ADDED (parity §9.17 / §5): `GET /api/mcp`. `status` is the server's
   * `Mcp.Server.status.status`; `error` its message when the server is failed.
   * Refreshed on `ready`, `list-mcp`, `mcp-toggle`, `mcp-signin`, `reload-config`
   * and `mcp.status.changed`.
   */
  | { type: 'mcp'; servers: Array<{ name: string; status: string; error?: string; tools?: number; integrationID?: string }> }
  /**
   * ADDED (parity §9.15 / §6.8): the latest completed `todowrite` tool call of
   * the session (before the revert boundary). Sent whenever the transcript
   * changes; `items: []` clears the pill.
   */
  | { type: 'todos'; sessionID: string; items: Array<{ content: string; status: string }> }
  /**
   * ADDED (parity §9.16 / §6.9): changed files. `mode: 'turn'` is
   * `GET /api/session/:id/diff` (the session's turns), `'working'` is
   * `GET /api/vcs/diff {mode:'working', untracked:'folders'}` (the working tree).
   * Answer to `refresh-diff`; `mode` is omitted for older clients.
   */
  | { type: 'diff'; sessionID: string; files: FileDiffDTO[]; mode?: 'turn' | 'working' }
  /**
   * ADDED (parity §9.16 / §6.5): the staged revert boundary of the session
   * (`Session.Info.revert`), with the files the server would restore.
   * `messageID` absent = nothing staged ("redo" is available/irrelevant).
   */
  | { type: 'revert'; sessionID: string; messageID?: string; files?: FileDiffDTO[] }
  /**
   * ADDED (parity §9.19 / §3.1): `GET /api/credential` summaries (never values)
   * so the providers panel can activate / rename / remove an account.
   *
   * ADDED (multi-account): `accounts` groups the same summaries per
   * account-bearing integration (`opencode`, `opencode-go`), active first and
   * then by label — exactly what the model picker's account switcher renders.
   * `items` stays the flat list; both carry ids and labels only.
   */
  | { type: 'credentials'; items: CredentialDTO[]; accounts?: Record<string, AccountDTO[]> }
  /**
   * ADDED (parity §9.25): the custom providers declared in the user's global
   * OpenCode config document (`GET /api/config` → first `document` entry with a
   * `path`). `baseURL` is `providers.<id>.settings.baseURL`.
   */
  | { type: 'custom-providers'; providers: CustomProviderDTO[] }
  /**
   * ADDED (parity §9.23 / §6.6): `GET …/context/usage` for the open session —
   * the context meter's window plus the per-bucket breakdown. `usage` in
   * `state` keeps working; this message adds the decomposition.
   */
  | {
      type: 'context-usage';
      sessionID: string;
      usage: {
        window: { measured: number; limit: number; compactionTrigger?: number; reserve?: number; lastOutput?: number; lastReasoning?: number; model?: string };
        /** `label → tokens`, biggest first. */
        buckets: Array<{ label: string; tokens: number }>;
        estimatedTotal?: number;
        cache?: { input?: number; cacheRead?: number; cacheWrite?: number };
        compacted?: boolean;
        compactionCount?: number;
      };
    }
  /**
   * ADDED (tunnel, docs/tunnel.md): "Connect your phone" — the OpenTunnel remote-access state of the
   * server this extension talks to, plus a pairing QR code generated in the host.
   *
   * `qrPayload` is the JSON the code encodes, byte for byte what OpenCode Desktop encodes:
   * `{"code":"<one-time pairing code>","urls":["https://<route>.<host>"]}`. Nothing in it is a secret: the
   * code expires after 5 minutes, works once, and the address still requires the server password, which
   * only the phone receives when it redeems the code.
   *
   * `qrSvg` is a self-contained `<svg>` made of `<rect>` and `<path>` only (no script, style or handler), as
   * the webview's sanitiser expects. Sent after `ready` and on every change of state.
   */
  | {
      type: 'tunnel';
      status: 'off' | 'starting' | 'on' | 'error';
      /** The remote HTTPS origin (`https://<route>.<tunnel-host>`), no trailing slash. */
      url?: string;
      qrSvg?: string;
      qrPayload?: string;
      /** Epoch ms at which the pairing code expires (5 minutes after it was minted). */
      expiresAt?: number;
      message?: string;
      /** Currently always empty — neither OpenTunnel nor the server reports connected devices. */
      devices?: Array<{ name: string; connectedAt: number }>;
    }
  /**
   * ADDED (context inspector, §12): answer to `inspect-context` — the context panel's data, identical to
   * `ContextInspectDTO`. Also posted by the `opencode.inspectContext` command (with the open session).
   */
  | ({ type: 'context-inspect' } & ContextInspectDTO)
  /**
   * ADDED (code blocks, §13): answer to `code-diagnostics`, one row per requested path, in request order
   * (`files.length` ≤ 20, `diagnostics` ≤ 50 per file, errors first). `exists: false` = refused (outside
   * the workspace) or no such file, and `diagnostics` is then empty.
   */
  | { type: 'code-diagnostics'; files: CodeDiagnosticsFileDTO[] }
  /**
   * ADDED (code blocks, §13): answer to `code-hover`, carrying the request id back. `markdown` is the
   * language server's hover (`Hover.contents` stringified, ≤ 600 characters) or absent when there is
   * none — a block whose `path` is not a workspace file gets no answer, nothing is guessed.
   */
  | { type: 'code-hover'; requestId: string; markdown?: string };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'abort' }
  | { type: 'new-session' }
  | { type: 'select-session'; sessionID: string }
  /**
   * `select-model` — EXTENDED (parity §9.4): `variant` is a
   * `ModelOptionDTO.variants` id; absent (or `'default'`) = no explicit effort.
   * The host sends it in `POST /api/session/:id/model`, remembers it in
   * `ModelState.variant` and pushes the model to `recent`.
   */
  | { type: 'select-model'; providerID: string; modelID: string; variant?: string }
  | { type: 'select-agent'; agent: string }
  | { type: 'add-context' }
  | { type: 'clear-context' }
  | { type: 'open-external'; url: string }
  /* ------------------------------------------------------------------ */
  /* ADDED — parity messages (see the matching HostToWebview message).  */
  /* ------------------------------------------------------------------ */
  /**
   * `send` — REPLACED (parity): the original `{ type: 'send'; text }` still
   * validates; `parts` and `command` are optional additions. `parts` is a
   * list (files/agents collected
   * from `@` mentions or the file picker) and an optional `command`. With a
   * command the host calls `POST /api/session/:id/command`
   * (`{ name, text: args }`) instead of `.../prompt`; file and agent parts are
   * attached either way. `text` stays the authoritative prompt text; mention
   * offsets are recomputed host-side from `value` when omitted.
   */
  | {
      type: 'send';
      text: string;
      parts?: Array<{
        kind: 'file' | 'agent';
        /** File: workspace-relative or absolute path. Agent: the agent id. */
        value: string;
        label?: string;
        /** Description shown in the transcript attachment list. */
        detail?: string;
        /** Offsets of the `@mention` in `text`, if the UI tracked them. */
        mention?: { start: number; end: number };
      }>;
      command?: { name: string; args: string };
      /**
       * ADDED (parity §9.14): `'shell'` sends the text to
       * `POST /api/session/:id/shell` instead of the model. The webview sets it
       * in shell mode (`!` prefix, `⌘!`); a literal `!cmd` is understood too.
       */
      mode?: 'prompt' | 'shell';
      /**
       * ADDED (parity §9.18): pasted / dropped files as `data:` URLs. The host
       * inlines native media (png/jpeg/gif/webp/pdf, ≤ 20 MB) that the current
       * model accepts and uploads everything else to `<tmp>/uploads/…`.
       */
      attachments?: Array<{ name: string; mime: string; dataUrl: string }>;
    }
  /** ADDED: ask the host for the slash-command list (answer: `commands`). */
  | { type: 'list-commands' }
  /** ADDED: ask the host for the provider/connection catalog (answer: `providers`). */
  | { type: 'list-providers' }
  /**
   * ADDED: `@` autocomplete query. The host answers `mention-results` with
   * files (`GET /api/fs/find`), agents (`GET /api/agent`, subagents included)
   * and symbols (fuzzy match over the current session's tool traces).
   */
  | { type: 'search-mentions'; query: string; limit?: number }
  /**
   * ADDED: start a provider connection. `method` is an `AuthMethodOption.id`
   * (`'key'`, an oauth/external/command method id, or `'env'`).
   * `answer` supplies external-form fields. For OAuth the host answers with
   * `provider-auth` (`url`) and waits; for `key` it shows an input box unless
   * `apiKey` is supplied.
   */
  | { type: 'connect-provider'; providerID: string; method: string; answer?: Record<string, FormFieldValue>; label?: string }
  /**
   * ADDED: the code the user pasted from the OAuth browser page. `providerID`
   * is the provider whose card started the flow.
   */
  | { type: 'provider-oauth-code'; providerID: string; code: string }
  /**
   * ADDED: store an API key for a provider without the input-box round trip.
   * The host validates it against the provider, then refreshes the catalog.
   */
  | { type: 'set-api-key'; providerID: string; apiKey: string; answer?: Record<string, FormFieldValue>; label?: string }
  /** ADDED: forget every credential of a provider's integration. */
  | { type: 'disconnect-provider'; providerID: string }
  /**
   * ADDED: answer a permission request. `reply` maps 1:1 to the server's
   * `Permission.Reply`: `once` allows this call, `always` stores a rule,
   * `reject` denies it.
   */
  | { type: 'permission-reply'; id: string; reply: 'once' | 'always' | 'reject'; sessionID?: string; message?: string };

export type WebviewToHostParity =
  /** ADDED (parity §9.4): favorite toggle; the host writes `ModelState` and re-sends `model-prefs`. */
  | { type: 'toggle-favorite'; providerID: string; modelID: string }
  /** ADDED (parity §9.4 / §2.6): explicit visibility writes ("Manage models"). */
  | { type: 'set-model-visibility'; models: Array<{ providerID: string; modelID: string; visible: boolean }> }
  /** ADDED (parity §9.4): the variant picked in the flyout; also sent in the next prompt's model. */
  | { type: 'set-variant'; providerID: string; modelID: string; variant?: string }
  /** ADDED (parity §9.13 / §6.3): rename; an empty title asks the server to regenerate it. */
  | { type: 'rename-session'; sessionID: string; title: string }
  /** ADDED (parity §9.13 / §6.1): archive toggle (`PATCH /api/session/:id { archived }`). */
  | { type: 'archive-session'; sessionID: string; archived: boolean }
  /** ADDED (parity §9.13 / §6.1): delete the session (and its children). */
  | { type: 'delete-session'; sessionID: string }
  /** ADDED (parity §9.13 / §6.4): fork; `before` = fork from before that message. */
  | { type: 'fork-session'; sessionID: string; before?: string }
  /** ADDED (parity §9.13 / §6.6): compact (`POST …/compact`). */
  | { type: 'compact-session'; sessionID: string }
  /** ADDED (parity §9.13 / §6.5): stage a revert at `messageID` (undo / "revert to here"). */
  | { type: 'revert'; sessionID: string; messageID: string; files?: boolean }
  /** ADDED (parity §9.13 / §6.5): `POST …/revert/clear` — restore everything. */
  | { type: 'redo'; sessionID: string }
  /** ADDED (parity §9.14): shell mode; the host runs `POST /api/session/:id/shell`. */
  | { type: 'run-shell'; sessionID?: string; command: string }
  /** ADDED (parity §9.16): refresh the review panel (`turn` = session diff, `working` = git working tree). */
  | { type: 'refresh-diff'; sessionID?: string; mode?: 'turn' | 'working' }
  /** ADDED (parity §9.16): open one changed file in the VS Code diff editor. */
  | { type: 'open-diff'; path: string; mode?: 'turn' | 'working' }
  /** ADDED (parity §9.13 / §6.10): write the transcript to disk via a save dialog. */
  | { type: 'export-session'; sessionID: string }
  /** ADDED (parity §9.17 / §5): connect or disconnect one MCP server. */
  | { type: 'mcp-toggle'; server: string; enabled: boolean }
  /** ADDED (parity §9.17 / §5): start the OAuth sign-in of a `needs_auth` MCP server. */
  | { type: 'mcp-signin'; server: string }
  /** ADDED (parity §9.17 / §5): ask for the MCP list (answer: `mcp`). */
  | { type: 'list-mcp' }
  /** ADDED (parity §9.1 / §8.1): ask for a fresh `usage-limits` (the host also polls on events). */
  | { type: 'open-usage' }
  /** ADDED (parity §9.13 / §4 `/reload`): `POST /api/location/reload`, then re-send every catalog. */
  | { type: 'reload-config' }
  /** ADDED (parity §9.19): make one credential the active account of its integration. */
  | { type: 'credential-activate'; id: string; label?: string }
  /** ADDED (parity §9.19): rename a credential (`PATCH /api/credential/:id { label }`). */
  | { type: 'credential-rename'; id: string; label: string }
  /** ADDED (parity §9.19): remove a credential (`DELETE /api/credential/:id`). */
  | { type: 'credential-remove'; id: string; label?: string }
  /** ADDED (context inspector, §12): ask for the context panel's data of a session (default: the open one). */
  | { type: 'inspect-context'; sessionID?: string }
  /**
   * ADDED (code blocks, §13): the diagnostics of the files the blocks claim to show. `paths` are the
   * block paths as written (workspace-relative, absolute or `file:`); at most 20 are answered.
   */
  | { type: 'code-diagnostics'; paths: string[] }
  /**
   * ADDED (code blocks, §13): a hover inside a fenced block. `line`/`character` are 0-based in the block
   * (the host maps them onto the file of `path`); `text` is the hovered line's text, unused today.
   */
  | { type: 'code-hover'; requestId: string; path?: string; language?: string; line: number; character: number; text?: string }
  /** ADDED (code blocks, §13): open `path` (workspace-relative or `file:`) at `line:character`, 0-based. */
  | { type: 'open-location'; path: string; line?: number; character?: number }
  /**
   * ADDED (parity §9.25): create or update a custom OpenAI-compatible provider
   * in the user's global OpenCode config document, then `POST /api/location/reload`.
   * `apiKey` (optional) is stored through the server key store
   * (`POST /api/credential { integrationID: id, value: { type: 'key', key } }`)
   * and never in the config document.
   */
  | {
      type: 'save-custom-provider';
      id: string;
      name: string;
      baseURL: string;
      apiKey?: string;
      models: Array<{ id: string; name: string }>;
    }
  /** ADDED (tunnel): answer with the current `tunnel` state (and adopt a tunnel turned on elsewhere). */
  | { type: 'tunnel-status' }
  /** ADDED (tunnel): enable remote access for the server, then send `tunnel` with a pairing QR code. */
  | { type: 'tunnel-start' }
  /** ADDED (tunnel): turn remote access off again if this extension turned it on; send `tunnel` `off`. */
  | { type: 'tunnel-stop' };

/** A form answer value, accepted by the connect endpoints. */
export type FormFieldValue = string | number | boolean | string[];

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void; getState: () => unknown; setState: (state: unknown) => void };
  }
}
