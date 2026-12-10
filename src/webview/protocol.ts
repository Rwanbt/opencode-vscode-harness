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
      currentModel?: { providerID: string; modelID: string };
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
   */
  | { type: 'commands'; commands: Array<{ name: string; description?: string }> }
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
  | { type: 'permission-dismissed'; id: string };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'abort' }
  | { type: 'new-session' }
  | { type: 'select-session'; sessionID: string }
  | { type: 'select-model'; providerID: string; modelID: string }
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

/** A form answer value, accepted by the connect endpoints. */
export type FormFieldValue = string | number | boolean | string[];

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void; getState: () => unknown; setState: (state: unknown) => void };
  }
}
