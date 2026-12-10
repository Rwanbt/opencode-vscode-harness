/**
 * Making OpenCode *use* a subscription grant.
 *
 * OpenCode 2.5.1 keeps two credential planes, and the extension writes both so
 * whichever the running server reads is up to date:
 *
 * 1. **The server credential API** — the plane the desktop server actually
 *    resolves providers from. Its OpenAPI document (`GET /openapi.json`)
 *    declares `POST /api/credential` with
 *    `value: {type:"oauth", methodID, refresh, access, expires}` and the
 *    OpenCode-owned OAuth method ids `claude-code` (integration `anthropic`) and
 *    `chatgpt-token-sharing` (integration `openai`). This is the equivalent of
 *    `PUT /auth/{id}` of the older SDK server.
 * 2. **`~/.local/share/opencode/auth.json`** — the legacy CLI store, read by
 *    `opencode auth`/`serve` ("auth.json" is still in the 2.5.1 binary): entries
 *    `{ "<id>": {type:"oauth", access, refresh, expires, accountId?} }`, written
 *    `mode 0o600` through a `.tmp` + rename.
 *
 * Both are written: the credential API first (when the server answers), then the
 * file. `expires` is always a JWT `exp` in **milliseconds**, because OpenCode
 * checks it against `Date.now()` on every request (a 10-day Codex token with a
 * seconds value would be considered expired forever).
 *
 * The file is rewritten only when it changes, and always re-read first: other
 * tools (the CLI, the desktop app) own their sibling keys.
 */

import type { FileSystemLike } from '../quota/files';
import { parseOpenCodeAuth, type OpenCodeAuthStore } from '../quota/credentials';

/**
 * The marker the installed `claude-auth-v2` plugin (OpenCode's `anthropic`
 * `claude-code` method) requires in a credential's metadata before its
 * `http.request` hook rewrites the call into the subscription wire shape
 * (`Bearer` auth, Claude Code identity headers and betas). Verified in its
 * `dist/index.js` and `dist/oauth-method.js` on this machine.
 */
export const CLAUDE_CODE_OAUTH_METADATA_KEY = 'opencode-claude-auth/claude-code-oauth';
export const CLAUDE_CODE_OAUTH_METADATA_VALUE = 'v1';

/** Which OpenCode integration and OAuth method a subscription maps to. */
export interface OpenCodeAuthTarget {
  /** Integration id (`anthropic`, `openai`). */
  integrationID: 'anthropic' | 'openai';
  /** Key in the legacy `auth.json` store. */
  storeID: 'anthropic' | 'openai';
  /** The OpenCode-owned OAuth method id this grant impersonates. */
  methodID: 'claude-code' | 'chatgpt-token-sharing';
  label: string;
}

export const OPENCODE_TARGETS: Record<'claude' | 'codex', OpenCodeAuthTarget> = {
  claude: { integrationID: 'anthropic', storeID: 'anthropic', methodID: 'claude-code', label: 'Claude Code subscription' },
  codex: { integrationID: 'openai', storeID: 'openai', methodID: 'chatgpt-token-sharing', label: 'ChatGPT (Codex) subscription' },
};

/**
 * `metadata` of the server credential, per subscription.
 *
 * - Claude: the `claude-auth-v2` marker plus the account source it refreshes
 *   from (`claudeAuthMetadata`), so OpenCode's own Anthropic provider sends the
 *   subscription wire shape and the plugin can keep the token fresh.
 * - Codex: the ChatGPT account id OpenCode reads to set `chatgpt-account-id`.
 */
export function credentialMetadata(kind: 'claude' | 'codex', grant: SubscriptionGrant): Record<string, unknown> | undefined {
  if (kind === 'claude') {
    return {
      [CLAUDE_CODE_OAUTH_METADATA_KEY]: CLAUDE_CODE_OAUTH_METADATA_VALUE,
      ...claudeAuthMetadata(grant),
    };
  }
  return grant.accountId === undefined ? undefined : { accountID: grant.accountId };
}

/**
 * The `claude-auth-v2` account fields: the credential source (`file` for the
 * `~/.claude/.credentials.json` store, `keychain:<service>` on macOS), so the
 * plugin reads and writes the same store this extension just updated.
 */
export function claudeAuthMetadata(grant: SubscriptionGrant): Record<string, unknown> {
  const metadata: Record<string, unknown> = { source: grant.source ?? 'file' };
  if (grant.configDir !== undefined) metadata.configDir = grant.configDir;
  if (grant.label !== undefined) metadata.label = grant.label;
  if (grant.subscriptionType !== undefined) metadata.subscriptionType = grant.subscriptionType;
  return metadata;
}

/** What the account manager hands to OpenCode for one subscription. */
export interface SubscriptionGrant {
  access: string;
  refresh?: string;
  /** Absolute expiry, epoch milliseconds. */
  expires: number;
  /** ChatGPT account id (Codex only, read from the JWT claim). */
  accountId?: string;
  /** Claude Code credential source the vendor plugin refreshes from (`file`, `keychain:…`). */
  source?: string;
  /** Claude config directory the source belongs to. */
  configDir?: string;
  /** Account label shown by OpenCode. */
  label?: string;
  /** Subscription tier reported by the Claude store (`pro`, `max`…). */
  subscriptionType?: string;
}

/** The credential plane written into the server. */
export interface CredentialWriter {
  /** Create/update the integration's credential; resolves once it is active. */
  upsert(target: OpenCodeAuthTarget, grant: SubscriptionGrant): Promise<{ ok: boolean; reason?: string }>;
  /** Remove every OAuth credential the extension created for that integration. */
  remove(target: OpenCodeAuthTarget): Promise<{ ok: boolean; reason?: string }>;
  /** Whether the integration currently has an active connection. */
  connected(target: OpenCodeAuthTarget): Promise<boolean | undefined>;
}

/** The legacy `auth.json` plane. */
export interface AuthFileWriter {
  read(): Promise<OpenCodeAuthStore>;
  write(store: OpenCodeAuthStore): Promise<void>;
}

// ---------------------------------------------------------------------------
// auth.json (pure rules)
// ---------------------------------------------------------------------------

/**
 * The `auth.json` entry for a grant. `expires` is clamped to whole
 * milliseconds and omits fields OpenCode would otherwise clear.
 */
export function storeEntryFor(grant: SubscriptionGrant): OpenCodeAuthStore[string] {
  const entry: { type: 'oauth'; access: string; refresh?: string; expires: number; accountId?: string } = {
    type: 'oauth',
    access: grant.access,
    expires: Math.max(0, Math.floor(grant.expires)),
  };
  if (grant.refresh !== undefined && grant.refresh !== '') entry.refresh = grant.refresh;
  if (grant.accountId !== undefined && grant.accountId !== '') entry.accountId = grant.accountId;
  return entry;
}

/**
 * Apply one grant to a store copy without touching sibling keys. Returns the
 * new store and whether anything changed (so an unchanged store is not
 * rewritten on every poll).
 */
export function applyGrantToStore(store: OpenCodeAuthStore, storeID: string, grant: SubscriptionGrant): { store: OpenCodeAuthStore; changed: boolean } {
  const next: OpenCodeAuthStore = { ...store };
  const entry = storeEntryFor(grant) as { type?: string; access?: string; refresh?: string; expires?: number } | undefined;
  const current = next[storeID] as { type?: string; access?: string; refresh?: string; expires?: number } | undefined;
  const changed =
    !current ||
    current.type !== 'oauth' ||
    current.access !== entry?.access ||
    current.refresh !== entry?.refresh ||
    Number(current.expires) !== Math.floor(grant.expires);
  next[storeID] = entry as OpenCodeAuthStore[string];
  return { store: next, changed };
}

/** Remove one entry; `changed` is false when the store had none. */
export function removeFromStore(store: OpenCodeAuthStore, storeID: string): { store: OpenCodeAuthStore; changed: boolean } {
  if (!(storeID in store)) return { store, changed: false };
  const next: OpenCodeAuthStore = { ...store };
  delete next[storeID];
  return { store: next, changed: true };
}

/** An `auth.json` writer backed by a file (`mode 0o600`, atomic rename). */
export function fileAuthWriter(fs: FileSystemLike, path: string): AuthFileWriter {
  return {
    async read() {
      return parseOpenCodeAuth((await fs.read(path)) ?? '');
    },
    async write(store) {
      await fs.writeAtomic(path, `${JSON.stringify(store, null, 2)}\n`);
    },
  };
}

/** Write one grant to the legacy store, only when it differs. */
export async function syncGrantToFile(writer: AuthFileWriter, storeID: string, grant: SubscriptionGrant): Promise<{ changed: boolean }> {
  const current = await writer.read();
  const { store, changed } = applyGrantToStore(current, storeID, grant);
  if (changed) await writer.write(store);
  return { changed };
}

/** Drop one grant from the legacy store. */
export async function removeGrantFromFile(writer: AuthFileWriter, storeID: string): Promise<{ changed: boolean }> {
  const current = await writer.read();
  const { store, changed } = removeFromStore(current, storeID);
  if (changed) await writer.write(store);
  return { changed };
}

// ---------------------------------------------------------------------------
// Server credential API
// ---------------------------------------------------------------------------

/** The slice of `OpenCodeClient` the credential writer needs (keeps this testable). */
export interface CredentialApi {
  /** `OpenCodeClient.request` answers the parsed JSON (or `undefined` for an empty body). */
  request(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, options?: { body?: unknown; query?: Record<string, string | undefined> }): Promise<any>;
}

interface CredentialEntry {
  id?: string;
  integrationID?: string;
  label?: string;
  active?: boolean;
  value?: { type?: string; methodID?: string };
}

interface IntegrationEntry {
  id?: string;
  connections?: Array<{ type?: string; id?: string; method?: string }>;
}

function entriesOf<T>(payload: any): T[] {
  if (Array.isArray(payload)) return payload as T[];
  if (Array.isArray(payload?.data)) return payload.data as T[];
  return [];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Writes the server credential plane through `/api/credential`.
 * `kind` is the subscription the writer serves, so each credential carries the
 * metadata its OpenCode method expects.
 */
export function serverCredentialWriter(client: CredentialApi): {
  upsert(target: OpenCodeAuthTarget, grant: SubscriptionGrant): Promise<{ ok: boolean; reason?: string }>;
  remove(target: OpenCodeAuthTarget): Promise<{ ok: boolean; reason?: string }>;
  connected(target: OpenCodeAuthTarget): Promise<boolean | undefined>;
} {
  const labelOf = (target: OpenCodeAuthTarget) => `OpenCode Harness — ${target.label}`;

  return {
    async upsert(target, grant) {
      const kind = target.integrationID === 'anthropic' ? 'claude' : 'codex';
      const metadata = credentialMetadata(kind, grant);
      const value = {
        type: 'oauth' as const,
        methodID: target.methodID,
        refresh: grant.refresh ?? '',
        access: grant.access,
        expires: Math.max(0, Math.floor(grant.expires)),
        ...(metadata === undefined ? {} : { metadata }),
      };
      try {
        const list = entriesOf<CredentialEntry>(await client.request('GET', '/api/credential', {}));
        const existing = list.find(
          (entry) => entry.integrationID === target.integrationID && entry.value?.type === 'oauth' && entry.value?.methodID === target.methodID,
        );
        if (existing?.id) {
          // No update route for a credential value: replace it, then activate.
          await client.request('DELETE', `/api/credential/${encodeURIComponent(existing.id)}`);
        }
        await client.request('POST', '/api/credential', {
          body: { integrationID: target.integrationID, label: labelOf(target), value, activate: true },
        });
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: messageOf(error) };
      }
    },

    async remove(target) {
      try {
        const list = entriesOf<CredentialEntry>(await client.request('GET', '/api/credential', {}));
        for (const entry of list) {
          if (entry.integrationID === target.integrationID && entry.value?.type === 'oauth' && entry.value?.methodID === target.methodID && entry.id) {
            await client.request('DELETE', `/api/credential/${encodeURIComponent(entry.id)}`);
          }
        }
        return { ok: true };
      } catch (error) {
        return { ok: false, reason: messageOf(error) };
      }
    },

    async connected(target) {
      try {
        const payload: any = await client.request('GET', `/api/integration/${encodeURIComponent(target.integrationID)}`, {});
        const entry = (payload?.data ?? payload) as IntegrationEntry;
        return Array.isArray(entry?.connections) && entry.connections.length > 0;
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Push one grant everywhere OpenCode can read it.
 *
 * The server is tried first; the file is always written (the CLI and a
 * file-owned server read it), and a failure of either is reported so the
 * account UI can say what is missing instead of pretending the connection
 * worked.
 */
export async function pushGrant(
  grant: SubscriptionGrant,
  options: {
    target: OpenCodeAuthTarget;
    server?: CredentialWriter;
    file?: AuthFileWriter;
  },
): Promise<{ server?: { ok: boolean; reason?: string }; file?: { changed: boolean } | { ok: false; reason: string } }> {
  const outcome: { server?: { ok: boolean; reason?: string }; file?: { changed: boolean } | { ok: false; reason: string } } = {};
  if (options.server) {
    outcome.server = await options.server.upsert(options.target, grant);
  }
  if (options.file) {
    try {
      outcome.file = await syncGrantToFile(options.file, options.target.storeID, grant);
    } catch (error) {
      outcome.file = { ok: false, reason: messageOf(error) };
    }
  }
  return outcome;
}

/** Remove one grant everywhere. */
export async function clearGrant(options: { target: OpenCodeAuthTarget; server?: CredentialWriter; file?: AuthFileWriter }): Promise<{
  server?: { ok: boolean; reason?: string };
  file?: { changed: boolean } | { ok: false; reason: string };
}> {
  const outcome: { server?: { ok: boolean; reason?: string }; file?: { changed: boolean } | { ok: false; reason: string } } = {};
  if (options.server) outcome.server = await options.server.remove(options.target);
  if (options.file) {
    try {
      outcome.file = await removeGrantFromFile(options.file, options.target.storeID);
    } catch (error) {
      outcome.file = { ok: false, reason: messageOf(error) };
    }
  }
  return outcome;
}
