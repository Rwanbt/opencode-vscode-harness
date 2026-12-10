/**
 * Subscription tokens: refresh, and the "freshest wins" rules the DSH plugins
 * implement.
 *
 * Ported from
 * - `@earendil-works/pi-ai/dist/auth/oauth/{anthropic,openai-codex}.js`
 *   (token endpoints, bodies, expiry rule) and `auth/resolve.js` (refresh only
 *   when the stored grant is within five minutes of expiry), and
 * - `dsh-anthropic-account/logic.js` (`refreshClaudeToken`: form-encoded
 *   `claude.ai` endpoint first, JSON `platform.claude.com` fallback,
 *   `invalid_grant` is terminal) and its `codexCredential` rule (the later
 *   expiry wins, the stored grant wins ties).
 *
 * Refresh tokens rotate: a refresh result must always be persisted by the
 * caller, and nothing here refreshes outside the caller's own serialisation.
 */

import {
  CLAUDE_REFRESH_MARGIN_MS,
  codexAccountId,
  jwtExpiry,
  needsRefresh,
  parseCodexCliDocument,
  type ClaudeDocument,
  type CodexCliDocument,
} from './credentials';

export { CLAUDE_REFRESH_MARGIN_MS };

/** Claude Code's public OAuth client id (also used by pi-ai's Anthropic flow). */
export const CLAUDE_CLIENT_ID = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
/** Token endpoint pi-ai exchanges with, and the refresh endpoint Claude Code uses. */
export const CLAUDE_TOKEN_URL = 'https://platform.claude.com/v1/oauth/token';
export const CLAUDE_REFRESH_URL = 'https://claude.ai/v1/oauth/token';

/** Codex (ChatGPT) OAuth client id — the same id the Codex, OpenCode and pi-ai CLIs use. */
export const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
export const CODEX_TOKEN_URL = 'https://auth.openai.com/oauth/token';

export type FetchLike = typeof fetch;

/** Thrown for a token endpoint refusal that no retry can fix. */
export class GrantRevokedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GrantRevokedError';
  }
}

export interface OAuthGrant {
  access: string;
  refresh?: string;
  /** Absolute expiry, epoch milliseconds (`0` when nothing states it). */
  expires: number;
  accountId?: string;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Read one token JSON body, mapping a failed status onto an Error. */
async function readTokenJson(response: Response, operation: string): Promise<Record<string, any>> {
  const text = await response.text();
  let body: any = null;
  try {
    body = text === '' ? null : JSON.parse(text);
  } catch {
    body = null;
  }
  if (!response.ok) {
    const detail = body?.error_description ?? body?.error?.message ?? body?.error?.code ?? body?.error ?? body?.message;
    const text_ = detail === undefined ? '' : `: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`;
    throw new Error(`${operation} failed (HTTP ${response.status})${text_}`);
  }
  if (!body || typeof body !== 'object') throw new Error(`${operation} returned a non-JSON body`);
  return body as Record<string, any>;
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

/**
 * `grantFromTokenResponse` of `dsh-anthropic-account` (the rule the extension
 * reproduces, docs §3.3): an absolute `expires_at` (seconds or ms) wins, else
 * `now + (expires_in ?? 10 h) * 1000 - 60 s`.
 *
 * pi-ai's own exchange subtracts five minutes instead; both values are inside
 * the ten-minute refresh margin, so only a *stored* expiry differs. The refresh
 * margin (not this field) is what decides when the next refresh happens.
 */
export function claudeGrantFromTokenResponse(
  data: Record<string, any>,
  previousRefreshToken: string | undefined,
  now: number,
): ClaudeDocument['oauth'] {
  if (!data || typeof data.access_token !== 'string' || data.access_token === '') {
    throw new Error('token response carries no access_token');
  }
  const expiresIn = Number(data.expires_in) > 0 ? Number(data.expires_in) : undefined;
  const absolute = Number(data.expires_at) > 0 ? Number(data.expires_at) : undefined;
  const expiresAt =
    absolute !== undefined ? (absolute > 1e12 ? absolute : absolute * 1000) : now + (expiresIn ?? 10 * 3600) * 1000 - 60_000;
  const grant: ClaudeDocument['oauth'] = { accessToken: data.access_token, expiresAt };
  if (typeof data.refresh_token === 'string' && data.refresh_token !== '') grant.refreshToken = data.refresh_token;
  else if (previousRefreshToken !== undefined) grant.refreshToken = previousRefreshToken;
  if (Number(data.refresh_token_expires_in) > 0) grant.refreshTokenExpiresAt = now + Number(data.refresh_token_expires_in) * 1000;
  if (typeof data.scope === 'string' && data.scope !== '') grant.scopes = data.scope.split(' ').filter(Boolean);
  const subscription = data.account?.subscription_type ?? data.subscription_type;
  if (typeof subscription === 'string' && subscription !== '') grant.subscriptionType = subscription;
  return grant;
}

/**
 * Exchange a Claude refresh token for a fresh grant.
 *
 * Two endpoints serve the same grant: `claude.ai` answers a form-encoded
 * request (the Claude Code account integration uses it) and
 * `platform.claude.com` expects JSON. A refused grant (`400 invalid_grant`) is
 * terminal — the fallback endpoint cannot revive it.
 */
export async function refreshClaudeToken(
  refreshToken: string,
  options: { fetchImpl?: FetchLike; now?: number; timeoutMs?: number; signal?: AbortSignal } = {},
): Promise<ClaudeDocument['oauth']> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now();
  const timeoutMs = options.timeoutMs ?? 20_000;
  const attempts: Array<{ url: string; init: () => { headers: Record<string, string>; body: string } }> = [
    {
      url: CLAUDE_REFRESH_URL,
      init: () => ({
        headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
        body: new URLSearchParams({
          grant_type: 'refresh_token',
          client_id: CLAUDE_CLIENT_ID,
          refresh_token: refreshToken,
        }).toString(),
      }),
    },
    {
      url: CLAUDE_TOKEN_URL,
      init: () => ({
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ grant_type: 'refresh_token', client_id: CLAUDE_CLIENT_ID, refresh_token: refreshToken }),
      }),
    },
  ];

  let lastFailure: string | undefined;
  for (const attempt of attempts) {
    const { headers, body } = attempt.init();
    let response: Response;
    try {
      response = await fetchImpl(attempt.url, {
        method: 'POST',
        headers,
        body,
        signal: options.signal ?? AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      lastFailure = `${attempt.url}: ${messageOf(error)}`;
      continue;
    }
    const text = await response.text();
    if (!response.ok) {
      if (response.status === 400 && /invalid_grant/.test(text)) {
        throw new GrantRevokedError('invalid_grant: the Claude refresh token was revoked or expired');
      }
      if (response.status === 401 || response.status === 403) {
        throw new GrantRevokedError(`Claude refresh refused (HTTP ${response.status})`);
      }
      lastFailure = `${attempt.url}: HTTP ${response.status}`;
      continue;
    }
    let data: Record<string, any>;
    try {
      data = JSON.parse(text);
    } catch {
      lastFailure = `${attempt.url}: invalid JSON`;
      continue;
    }
    return claudeGrantFromTokenResponse(data, refreshToken, now);
  }
  throw new Error(lastFailure ?? 'no Claude token endpoint answered');
}

/**
 * A Claude access token that is (or was just made) valid, refreshed under the
 * ten-minute margin. Credentials that cannot be persisted are never refreshed:
 * rotating a refresh token without writing the result back would invalidate
 * the user's only grant.
 */
export async function ensureClaudeAccess(
  doc: ClaudeDocument,
  options: { fetchImpl?: FetchLike; now?: number; persist?: (next: ClaudeDocument['oauth']) => Promise<void> } = {},
): Promise<ClaudeDocument['oauth']> {
  const now = options.now ?? Date.now();
  const oauth = doc.oauth;
  if (!needsRefresh(oauth.expiresAt, now, CLAUDE_REFRESH_MARGIN_MS)) return oauth;
  if (options.persist === undefined) return oauth;
  if (typeof oauth.refreshToken !== 'string' || oauth.refreshToken === '') return oauth;
  const next = await refreshClaudeToken(oauth.refreshToken, { ...options, now });
  await options.persist(next);
  return next;
}

// ---------------------------------------------------------------------------
// Codex
// ---------------------------------------------------------------------------

/** Build the grant an OpenAI token response describes (`credentialsFromToken`). */
export function codexGrantFromToken(
  data: { access_token?: unknown; refresh_token?: unknown; expires_in?: unknown; id_token?: unknown },
  now: number,
): OAuthGrant {
  if (typeof data.access_token !== 'string' || data.access_token === '') throw new Error('token response carries no access_token');
  const expiresIn = Number(data.expires_in);
  const claimExpiry = jwtExpiry(data.access_token);
  const expires = Number.isFinite(expiresIn) && expiresIn > 0 ? now + expiresIn * 1000 : claimExpiry;
  const accountId = codexAccountId(data.id_token) ?? codexAccountId(data.access_token);
  if (accountId === null) throw new Error('Failed to extract accountId from token');
  const grant: OAuthGrant = { access: data.access_token, expires };
  if (typeof data.refresh_token === 'string' && data.refresh_token !== '') grant.refresh = data.refresh_token;
  grant.accountId = accountId;
  return grant;
}

/** `POST https://auth.openai.com/oauth/token` with a form-encoded body (pi-ai's shape). */
export async function refreshCodexToken(
  refreshToken: string,
  options: { fetchImpl?: FetchLike; now?: number; timeoutMs?: number } = {},
): Promise<OAuthGrant> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const now = options.now ?? Date.now();
  const response = await fetchImpl(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CODEX_CLIENT_ID,
    }).toString(),
    signal: AbortSignal.timeout(options.timeoutMs ?? 20_000),
  });
  const body = await readTokenJson(response, 'OpenAI Codex token refresh');
  try {
    return codexGrantFromToken(body, now);
  } catch (error) {
    if (/accountId/.test(messageOf(error)) && typeof body.refresh_token === 'string') {
      // A response without the org claim still rotates the grant.
      return {
        access: body.access_token,
        refresh: body.refresh_token,
        expires: now + (Number(body.expires_in) > 0 ? Number(body.expires_in) : 3600) * 1000,
      };
    }
    throw error;
  }
}

/** The grant a `~/.codex/auth.json` document describes (`buildCodexGrant`). */
export function grantFromCodexCli(doc: CodexCliDocument, now: number): OAuthGrant {
  const tokens = doc.tokens;
  const grant: OAuthGrant = {
    access: tokens.access_token,
    expires: jwtExpiry(tokens.access_token) || now + 60 * 60 * 1000,
  };
  if (tokens.refresh_token !== undefined) grant.refresh = tokens.refresh_token;
  const accountId = tokens.account_id ?? codexAccountId(tokens.id_token) ?? codexAccountId(tokens.access_token);
  if (accountId !== null && accountId !== undefined) grant.accountId = accountId;
  return grant;
}

/** The `chatgpt_account_id` an access token belongs to, or `null`. */
export function accountIdOfAccess(access: string): string | null {
  return codexAccountId(access);
}

/**
 * The freshest Codex grant available on this machine.
 *
 * pi-ai/OpenCode own the grant once they have refreshed it, so the CLI file can
 * be stale; the later expiry wins and the *stored* (OpenCode) grant wins a tie
 * — the rule `codexCredential` implements.
 */
export function freshestCodexGrant(
  opencodeEntry: { access?: string; refresh?: string; expires?: number; accountId?: string } | undefined,
  codexCli: CodexCliDocument | undefined,
  now: number = Date.now(),
): { grant: OAuthGrant; source: 'opencode' | 'codex-cli'; expiresHint: number } | undefined {
  const stored: OAuthGrant | undefined =
    opencodeEntry && typeof opencodeEntry.access === 'string' && opencodeEntry.access !== ''
      ? {
          access: opencodeEntry.access,
          expires: Number(opencodeEntry.expires) > 0 ? Number(opencodeEntry.expires) : jwtExpiry(opencodeEntry.access),
          ...(typeof opencodeEntry.refresh === 'string' && opencodeEntry.refresh !== '' ? { refresh: opencodeEntry.refresh } : {}),
          ...(typeof opencodeEntry.accountId === 'string' && opencodeEntry.accountId !== '' ? { accountId: opencodeEntry.accountId } : {}),
        }
      : undefined;
  const fromFile = codexCli ? grantFromCodexCli(codexCli, now) : undefined;
  if (!stored && !fromFile) return undefined;
  if (!stored) return { grant: fromFile!, source: 'codex-cli', expiresHint: fromFile!.expires };
  if (!fromFile) return { grant: stored, source: 'opencode', expiresHint: stored.expires };
  const storedExpiry = stored.expires || jwtExpiry(stored.access);
  const fileExpiry = fromFile.expires || jwtExpiry(fromFile.access);
  if (storedExpiry >= fileExpiry) return { grant: stored, source: 'opencode', expiresHint: storedExpiry };
  // The CLI file is newer, but it may lack the account id the API needs.
  const merged: OAuthGrant = { ...fromFile };
  if (merged.accountId === undefined && stored.accountId !== undefined) merged.accountId = stored.accountId;
  return { grant: merged, source: 'codex-cli', expiresHint: fileExpiry };
}

/** Parse the Codex CLI document once, so callers do not re-parse it per adapter. */
export function codexCliDocument(text: string | undefined): CodexCliDocument | undefined {
  return parseCodexCliDocument(text);
}
