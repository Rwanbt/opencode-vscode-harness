/**
 * One adapter per vendor: fetch the usage endpoint, map it, report why not.
 *
 * Direct port of the adapter section of `dsh-model-quota-panel/index.js`
 * (1.9.0): same URLs, headers, 12 s timeout, JSON-body requirement and
 * `HTTP <status> — <detail>` error text. Two deliberate changes, both stated in
 * docs/spec-quota-accounts.md:
 *
 * - **Anthropic** sends the subscription wire-shape identity headers
 *   (`user-agent: claude-cli/<version>`, `x-app: cli`) that pi-ai and Claude
 *   Code send. The usage endpoint answers without them, but the DSH plugin's
 *   bare `fetch` is only tolerated by luck; reproducing the real client is the
 *   documented intent (§4.2, §9).
 * - **OpenCode Go** can send `x-opencode-session`. The gateway requires it on
 *   every `/inference/…` request (`dsh-opencode-session`, §4.3); the quota
 *   endpoint under `/inference/go/v1/usage` is probed with and without it so a
 *   gateway that starts enforcing it does not silently break the card.
 */

import type { QuotaKind, QuotaProvider } from '../../webview/protocolQuota';
import type { QuotaMapping } from './map';
import { mapAnthropicUsage, mapCodexUsage, mapCopilotUser, mapMinimaxRemains, mapMoonshotBalance, mapOpencodeUsage, mapOpenrouterKey, mapZaiLimit } from './map';
import { codexAccountId, isSubscriptionToken } from './credentials';

export const REQUEST_TIMEOUT_MS = 12_000;

/** Claude Code identity headers, as pi-ai sends them on subscription requests. */
export const CLAUDE_CLI_USER_AGENT = 'claude-cli/2.1.280 (external, sdk-cli)';
export const CLAUDE_BETAS = 'claude-code-20250219,oauth-2025-04-20';

export type FetchLike = typeof fetch;

/** What an adapter is given: a token (never logged) and the HTTP seam. */
export interface AdapterContext {
  fetchImpl?: FetchLike;
  /** Stable id sent as `x-opencode-session`. */
  sessionId?: string;
}

/** Outcome of one adapter: a card body, or the reason there is none. */
export type AdapterResult =
  | { status: 'ok'; mapping: QuotaMapping }
  | { status: 'unavailable'; reason: string }
  | { status: 'error'; reason: string };

/** A quota family whose vendor has no API entry here. */
export class MissingCredential extends Error {
  constructor() {
    super('no credential');
    this.name = 'MissingCredential';
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** `GET` + JSON body, `HTTP <status> — <body.error.message|msg|message>` on failure. */
export async function getJson(url: string, headers: Record<string, string>, ctx: AdapterContext = {}): Promise<any> {
  const fetchImpl = ctx.fetchImpl ?? fetch;
  const response = await fetchImpl(url, { headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  const text = await response.text();
  let body: any = null;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = body && (body.error?.message || body.msg || body.message);
    throw new Error(`HTTP ${response.status}${detail ? ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}` : ''}`);
  }
  if (body === null) throw new Error('response is not JSON');
  return body;
}

function unavailable(reason: string): AdapterResult {
  return { status: 'unavailable', reason };
}

// ---------------------------------------------------------------------------
// OpenCode Go
// ---------------------------------------------------------------------------

const OPENCODE_USAGE_URL = 'https://opencode.ai/inference/go/v1/usage';

/** Headers the DSH plugin sends, plus the Go session header when one is known. */
export function opencodeUsageHeaders(token: string, sessionId?: string): Array<Record<string, string>> {
  const base: Record<string, string> = {
    authorization: `Bearer ${token}`,
    'x-api-key': token,
    'anthropic-version': '2023-06-01',
    accept: 'application/json',
  };
  const withSession: Record<string, string> = sessionId
    ? { ...base, 'x-opencode-session': sessionId }
    : { ...base };
  // With a session id, the plugin's exact headers stay as the fallback a
  // gateway that does not require the header will accept anyway.
  return [withSession, base];
}

export async function opencodeGoQuota(token: string | undefined, ctx: AdapterContext = {}): Promise<AdapterResult> {
  if (!token) throw new MissingCredential();
  let lastError: string | undefined;
  for (const headers of opencodeUsageHeaders(token, ctx.sessionId)) {
    try {
      return { status: 'ok', mapping: mapOpencodeUsage(await getJson(OPENCODE_USAGE_URL, headers, ctx)) };
    } catch (error) {
      lastError = messageOf(error);
      // Only the "missing session" refusal justifies retrying without the header
      // (a 5xx, a 429 or a timeout is not about the header).
      if (!/MissingSession/i.test(lastError)) break;
    }
  }
  return { status: 'error', reason: lastError ?? 'OpenCode Go usage failed' };
}

// ---------------------------------------------------------------------------
// Codex (ChatGPT)
// ---------------------------------------------------------------------------

const CODEX_USAGE_URL = 'https://chatgpt.com/backend-api/wham/usage';

export async function codexQuota(
  credential: { access: string; accountId?: string | null } | undefined,
  ctx: AdapterContext = {},
): Promise<AdapterResult> {
  if (!credential || credential.access === '') throw new MissingCredential();
  const headers: Record<string, string> = {
    authorization: `Bearer ${credential.access}`,
    accept: 'application/json',
  };
  const accountId = credential.accountId ?? codexAccountId(credential.access);
  if (accountId) headers['chatgpt-account-id'] = accountId;
  try {
    return { status: 'ok', mapping: mapCodexUsage(await getJson(CODEX_USAGE_URL, headers, ctx)) };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

// ---------------------------------------------------------------------------
// Anthropic
// ---------------------------------------------------------------------------

const ANTHROPIC_USAGE_URL = 'https://api.anthropic.com/api/oauth/usage';

export async function anthropicQuota(
  credential: { access: string; plan?: string | null } | undefined,
  ctx: AdapterContext = {},
): Promise<AdapterResult> {
  if (!credential || credential.access === '') throw new MissingCredential();
  if (!isSubscriptionToken(credential.access)) {
    // A plain API key has no quota endpoint.
    return unavailable('Anthropic API key: no quota endpoint for API keys');
  }
  try {
    const payload = await getJson(
      ANTHROPIC_USAGE_URL,
      {
        authorization: `Bearer ${credential.access}`,
        'anthropic-beta': 'oauth-2025-04-20',
        'user-agent': CLAUDE_CLI_USER_AGENT,
        'x-app': 'cli',
        accept: 'application/json',
      },
      ctx,
    );
    const mapping = mapAnthropicUsage(payload);
    if (mapping.plan === null && credential.plan) mapping.plan = credential.plan;
    return { status: 'ok', mapping };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

// ---------------------------------------------------------------------------
// GitHub Copilot
// ---------------------------------------------------------------------------

const COPILOT_TOKEN_URL = 'https://api.github.com/copilot_internal/v2/token';
const COPILOT_USER_URL = 'https://api.github.com/copilot_internal/user';
const COPILOT_USER_AGENT = 'GitHubCopilotChat/0.26.7';

export async function copilotQuota(token: string | undefined, ctx: AdapterContext = {}): Promise<AdapterResult> {
  if (!token) throw new MissingCredential();
  try {
    const exchange = await getJson(
      COPILOT_TOKEN_URL,
      { authorization: `token ${token}`, accept: 'application/json', 'user-agent': COPILOT_USER_AGENT },
      ctx,
    );
    const copilotToken = exchange?.token;
    if (typeof copilotToken !== 'string' || copilotToken === '') throw new Error('Copilot token missing');
    const payload = await getJson(
      COPILOT_USER_URL,
      { authorization: `Bearer ${copilotToken}`, accept: 'application/json', 'user-agent': COPILOT_USER_AGENT },
      ctx,
    );
    return { status: 'ok', mapping: mapCopilotUser(payload) };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

// ---------------------------------------------------------------------------
// Z.ai, MiniMax, OpenRouter, Moonshot
// ---------------------------------------------------------------------------

export async function zaiQuota(token: string | undefined, ctx: AdapterContext = {}): Promise<AdapterResult> {
  if (!token) throw new MissingCredential();
  try {
    const payload = await getJson(
      'https://api.z.ai/api/monitor/usage/quota/limit',
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      ctx,
    );
    return { status: 'ok', mapping: mapZaiLimit(payload) };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

export async function minimaxQuota(token: string | undefined, ctx: AdapterContext = {}): Promise<AdapterResult> {
  if (!token) throw new MissingCredential();
  try {
    const payload = await getJson(
      'https://api.minimax.io/v1/coding_plan/remains',
      { authorization: `Bearer ${token}`, accept: 'application/json' },
      ctx,
    );
    return { status: 'ok', mapping: mapMinimaxRemains(payload) };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

export async function openrouterQuota(token: string | undefined, ctx: AdapterContext = {}): Promise<AdapterResult> {
  if (!token) throw new MissingCredential();
  try {
    const payload = await getJson('https://openrouter.ai/api/v1/key', { authorization: `Bearer ${token}`, accept: 'application/json' }, ctx);
    return { status: 'ok', mapping: mapOpenrouterKey(payload) };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

export async function moonshotQuota(token: string | undefined, ctx: AdapterContext = {}): Promise<AdapterResult> {
  if (!token) throw new MissingCredential();
  try {
    const payload = await getJson('https://api.moonshot.cn/v1/users/me/balance', { authorization: `Bearer ${token}`, accept: 'application/json' }, ctx);
    return { status: 'ok', mapping: mapMoonshotBalance(payload) };
  } catch (error) {
    return { status: 'error', reason: messageOf(error) };
  }
}

/** Adapter table; the subscription families take a resolved credential object. */
export const ADAPTERS: Partial<Record<QuotaKind, (credential: any, ctx: AdapterContext) => Promise<AdapterResult>>> = {
  'opencode-go': opencodeGoQuota,
  'openai-codex': codexQuota,
  anthropic: anthropicQuota,
  'github-copilot': copilotQuota,
  zai: zaiQuota,
  minimax: minimaxQuota,
  openrouter: openrouterQuota,
  moonshot: moonshotQuota,
};

/** The card shell every provider starts from. */
export function providerShell(id: string, label: string, kind: QuotaKind): QuotaProvider {
  return { id, label, kind, status: 'ok', windows: [], plan: null, reason: null, stale: false, readAt: null };
}
