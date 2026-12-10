/**
 * The two subscription sign-in flows: Claude Pro/Max and ChatGPT (Codex).
 *
 * Port of `@earendil-works/pi-ai/dist/auth/oauth/{anthropic,openai-codex,device-code}.js`,
 * whose constants docs/spec-quota-accounts.md §2.1–2.2 lists. Both flows are
 * injected (`fetch`, loopback factory, clock, browser opener) so a test drives
 * them against a fake token endpoint and an in-memory listener:
 *
 * - **Claude**: PKCE S256, `state` = the verifier, loopback
 *   `127.0.0.1:53692/callback` (an ephemeral port when busy, then copy/paste),
 *   JSON exchange at `platform.claude.com/v1/oauth/token`.
 * - **Codex**: PKCE S256, 16-byte hex `state`, loopback
 *   `127.0.0.1:1455/auth/callback` (pasted redirect URL otherwise),
 *   form-encoded exchange at `auth.openai.com/oauth/token`, account id from the
 *   JWT claim (the login fails without it), and the device-code flow for
 *   headless machines.
 */

import { generatePkce, generateState, parseAuthorizationInput, type CallbackServer, type PkcePair } from './pkce';
import {
  CLAUDE_CLIENT_ID,
  CLAUDE_TOKEN_URL,
  CODEX_CLIENT_ID,
  CODEX_TOKEN_URL,
  claudeGrantFromTokenResponse,
  codexGrantFromToken,
  type FetchLike,
  type OAuthGrant,
} from '../quota/tokens';
import type { ClaudeOAuthFields } from '../quota/credentials';
import type { AccountKind, AccountStatusMessage } from '../../webview/protocolQuota';

// ---------------------------------------------------------------------------
// Constants (spec §2.1, §2.2)
// ---------------------------------------------------------------------------

export const CLAUDE_AUTHORIZE_URL = 'https://claude.ai/oauth/authorize';
export const CLAUDE_SCOPES =
  'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload';
export const CLAUDE_CALLBACK_PORT = 53692;
export const CLAUDE_CALLBACK_PATH = '/callback';
export const CLAUDE_REDIRECT_URI = `http://localhost:${CLAUDE_CALLBACK_PORT}${CLAUDE_CALLBACK_PATH}`;
export const CLAUDE_COPY_CODE_REDIRECT_URI = 'https://platform.claude.com/oauth/code/callback';

export const CODEX_AUTHORIZE_URL = 'https://auth.openai.com/oauth/authorize';
export const CODEX_CALLBACK_PORT = 1455;
export const CODEX_CALLBACK_PATH = '/auth/callback';
export const CODEX_REDIRECT_URI = `http://localhost:${CODEX_CALLBACK_PORT}${CODEX_CALLBACK_PATH}`;
export const CODEX_SCOPES = 'openid profile email offline_access';
export const CODEX_DEVICE_USER_CODE_URL = 'https://auth.openai.com/api/accounts/deviceauth/usercode';
export const CODEX_DEVICE_TOKEN_URL = 'https://auth.openai.com/api/accounts/deviceauth/token';
export const CODEX_DEVICE_VERIFICATION_URI = 'https://auth.openai.com/codex/device';
export const CODEX_DEVICE_REDIRECT_URI = 'https://auth.openai.com/deviceauth/callback';
export const CODEX_DEVICE_TIMEOUT_MS = 15 * 60 * 1000;
/** `originator` of the authorize query (pi-ai sends its own name). */
export const CODEX_ORIGINATOR = 'pi';

/** Worst-case wait for the browser step; both vendor codes expire around 15 minutes. */
export const FLOW_TIMEOUT_MS = 10 * 60 * 1000;

// ---------------------------------------------------------------------------
// Shared plumbing
// ---------------------------------------------------------------------------

/** Everything a flow needs from the outside world. */
export interface FlowEnvironment {
  fetchImpl: FetchLike;
  /** Bind a loopback listener; `undefined` when no port can be bound. */
  startCallback: (options: {
    providerName: string;
    host: string;
    port: number;
    path: string;
    state: string;
    redirectHost?: string;
    timeoutMs?: number;
  }) => Promise<CallbackServer | undefined>;
  now: () => number;
  /** Report progress to the account UI (never carries a token). */
  notify: (status: Omit<AccountStatusMessage, 'type'>) => void;
  /** Open the vendor page in the user's browser (best effort). */
  openExternal: (url: string) => Promise<void>;
  /** Browser-step deadline. */
  timeoutMs?: number;
}

export type ClaudeOutcome = { ok: true; oauth: ClaudeOAuthFields; method: 'browser' | 'copy-code' } | { ok: false; reason: string };
export type CodexOutcome = { ok: true; grant: OAuthGrant; method: 'browser' | 'device-code' } | { ok: false; reason: string };

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function emit(env: FlowEnvironment, kind: AccountKind, phase: AccountStatusMessage['phase'], message: string, extra: Partial<AccountStatusMessage> = {}): void {
  env.notify({ kind, phase, message, ...extra });
}

export interface StartedFlow<T> {
  /** The page (or device page) the user must open. */
  url: string;
  /** Device code to display (Codex device flow). */
  userCode?: string;
  /** Resolves with the grant once the vendor callbacks land. */
  result: Promise<T>;
  /** Feed a pasted code / redirect URL (`account-submit-code`). */
  submit: (input: string) => Promise<T>;
  /** Stop waiting (ports closed, promises settled with a cancellation error). */
  cancel: () => void;
}

// ---------------------------------------------------------------------------
// Claude
// ---------------------------------------------------------------------------

export function buildClaudeAuthorizeUrl(pkce: PkcePair, redirectUri: string): string {
  const params = new URLSearchParams({
    code: 'true',
    client_id: CLAUDE_CLIENT_ID,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: CLAUDE_SCOPES,
    code_challenge: pkce.challenge,
    code_challenge_method: 'S256',
    state: pkce.verifier,
  });
  return `${CLAUDE_AUTHORIZE_URL}?${params.toString()}`;
}

/** `exchangeAuthorizationCode`: JSON body, `expires = now + expires_in*1000 - 5 min`. */
export async function exchangeClaudeCode(
  options: { code: string; state: string; verifier: string; redirectUri: string },
  env: Pick<FlowEnvironment, 'fetchImpl' | 'now'>,
): Promise<ClaudeOAuthFields> {
  const response = await env.fetchImpl(CLAUDE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({
      grant_type: 'authorization_code',
      client_id: CLAUDE_CLIENT_ID,
      code: options.code,
      state: options.state,
      redirect_uri: options.redirectUri,
      code_verifier: options.verifier,
    }),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Claude token exchange failed (HTTP ${response.status}): ${text.slice(0, 200)}`);
  }
  let data: Record<string, any>;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('Claude token exchange returned invalid JSON');
  }
  return claudeGrantFromTokenResponse(data, undefined, env.now());
}

/** Validate a pasted `code#state` / redirect URL and exchange it. */
async function completeWithPastedCode(
  input: string,
  pkce: PkcePair,
  redirectUri: string,
  env: Pick<FlowEnvironment, 'fetchImpl' | 'now'>,
): Promise<ClaudeOAuthFields> {
  const parsed = parseAuthorizationInput(input);
  if (parsed.state !== undefined && parsed.state !== pkce.verifier) throw new Error('OAuth state mismatch');
  if (!parsed.code) throw new Error('Missing authorization code');
  return exchangeClaudeCode({ code: parsed.code, state: parsed.state ?? pkce.verifier, verifier: pkce.verifier, redirectUri }, env);
}

/**
 * Start the browser sign-in. The port is preferred, then ephemeral (Anthropic
 * accepts any loopback port); without any listener the pasted code is the only
 * way forward and `submit` answers once the user pastes it.
 */
export async function startClaudeLogin(env: FlowEnvironment, options: { openBrowser?: boolean } = {}): Promise<StartedFlow<ClaudeOutcome>> {
  const pkce = generatePkce();
  const state = pkce.verifier;
  const callback = await env
    .startCallback({
      providerName: 'Anthropic',
      host: '127.0.0.1',
      port: CLAUDE_CALLBACK_PORT,
      path: CLAUDE_CALLBACK_PATH,
      redirectHost: 'localhost',
      state,
      timeoutMs: env.timeoutMs ?? FLOW_TIMEOUT_MS,
    })
    .catch(() => undefined);
  const fallback = callback === undefined
    ? await env
        .startCallback({ providerName: 'Anthropic', host: '127.0.0.1', port: 0, path: CLAUDE_CALLBACK_PATH, redirectHost: 'localhost', state, timeoutMs: env.timeoutMs ?? FLOW_TIMEOUT_MS })
        .catch(() => undefined)
    : undefined;
  const listener = callback ?? fallback;
  const redirectUri = listener?.redirectUri ?? CLAUDE_REDIRECT_URI;
  const url = buildClaudeAuthorizeUrl(pkce, redirectUri);

  let settled = false;
  let resolveResult: (value: ClaudeOutcome) => void = () => {};
  const result = new Promise<ClaudeOutcome>((resolve) => {
    resolveResult = resolve;
  });
  const settle = (value: ClaudeOutcome) => {
    if (settled) return;
    settled = true;
    listener?.close();
    resolveResult(value);
  };

  emit(env, 'claude', 'waiting-browser', 'Complete the sign-in in your browser, then return to VS Code.', { url });
  if (options.openBrowser !== false) await env.openExternal(url).catch(() => undefined);

  if (listener) {
    listener
      .wait()
      .then(async (code) => {
        const oauth = await exchangeClaudeCode({ code, state, verifier: pkce.verifier, redirectUri }, env);
        settle({ ok: true, oauth, method: 'browser' });
      })
      .catch((error) => settle({ ok: false, reason: messageOf(error) }));
  }

  return {
    url,
    result,
    submit: async (input: string) => {
      if (settled) return { ok: false, reason: 'the sign-in has already finished' };
      try {
        // A pasted redirect URL carries the state the listener would have checked.
        const oauth = await completeWithPastedCode(input, pkce, redirectUri, env);
        settle({ ok: true, oauth, method: 'copy-code' });
        return { ok: true, oauth, method: 'copy-code' };
      } catch (error) {
        const failure: ClaudeOutcome = { ok: false, reason: messageOf(error) };
        // A bad paste leaves the flow open for another attempt; a refused grant closes it.
        if (!/state mismatch|Missing authorization code/.test(failure.reason)) settle(failure);
        return failure;
      }
    },
    cancel: () => settle({ ok: false, reason: 'Sign-in cancelled' }),
  };
}

// ---------------------------------------------------------------------------
// Codex (browser)
// ---------------------------------------------------------------------------

export function buildCodexAuthorizeUrl(pkce: PkcePair, state: string, redirectUri: string): string {
  const url = new URL(CODEX_AUTHORIZE_URL);
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('client_id', CODEX_CLIENT_ID);
  url.searchParams.set('redirect_uri', redirectUri);
  url.searchParams.set('scope', CODEX_SCOPES);
  url.searchParams.set('code_challenge', pkce.challenge);
  url.searchParams.set('code_challenge_method', 'S256');
  url.searchParams.set('state', state);
  url.searchParams.set('id_token_add_organizations', 'true');
  url.searchParams.set('codex_cli_simplified_flow', 'true');
  url.searchParams.set('originator', CODEX_ORIGINATOR);
  return url.toString();
}

/** `exchangeAuthorizationCode` (form-encoded) + `credentialsFromToken` (account id required). */
export async function exchangeCodexCode(
  options: { code: string; verifier: string; redirectUri: string },
  env: Pick<FlowEnvironment, 'fetchImpl' | 'now'>,
): Promise<OAuthGrant> {
  const response = await env.fetchImpl(CODEX_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: CODEX_CLIENT_ID,
      code: options.code,
      code_verifier: options.verifier,
      redirect_uri: options.redirectUri,
    }).toString(),
    signal: AbortSignal.timeout(30_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`OpenAI Codex token exchange failed (HTTP ${response.status}): ${text.slice(0, 200)}`);
  let data: Record<string, any>;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('OpenAI Codex token exchange returned invalid JSON');
  }
  return codexGrantFromToken(data, env.now());
}

/** Start the browser sign-in; port 1455 is shared with the Codex CLI. */
export async function startCodexLogin(env: FlowEnvironment, options: { openBrowser?: boolean } = {}): Promise<StartedFlow<CodexOutcome>> {
  const pkce = generatePkce();
  const state = generateState();
  // pi-ai falls straight back to the pasted redirect URL when 1455 is taken.
  const listener = await env
    .startCallback({
      providerName: 'OpenAI',
      host: '127.0.0.1',
      port: CODEX_CALLBACK_PORT,
      path: CODEX_CALLBACK_PATH,
      state,
      timeoutMs: env.timeoutMs ?? FLOW_TIMEOUT_MS,
    })
    .catch(() => undefined);
  const redirectUri = CODEX_REDIRECT_URI;
  const url = buildCodexAuthorizeUrl(pkce, state, redirectUri);

  let settled = false;
  let resolveResult: (value: CodexOutcome) => void = () => {};
  const result = new Promise<CodexOutcome>((resolve) => {
    resolveResult = resolve;
  });
  const settle = (value: CodexOutcome) => {
    if (settled) return;
    settled = true;
    listener?.close();
    resolveResult(value);
  };

  emit(env, 'codex', 'waiting-browser', 'Complete the sign-in in your browser, then return to VS Code.', { url });
  if (options.openBrowser !== false) await env.openExternal(url).catch(() => undefined);

  if (listener) {
    listener
      .wait()
      .then(async (code) => {
        const grant = await exchangeCodexCode({ code, verifier: pkce.verifier, redirectUri }, env);
        settle({ ok: true, grant, method: 'browser' });
      })
      .catch((error) => settle({ ok: false, reason: messageOf(error) }));
  }

  return {
    url,
    result,
    submit: async (input: string) => {
      if (settled) return { ok: false, reason: 'the sign-in has already finished' };
      const parsed = parseAuthorizationInput(input);
      if (parsed.state !== undefined && parsed.state !== state) {
        return { ok: false, reason: 'OAuth state mismatch' };
      }
      if (!parsed.code) return { ok: false, reason: 'Missing authorization code' };
      try {
        const grant = await exchangeCodexCode({ code: parsed.code, verifier: pkce.verifier, redirectUri }, env);
        settle({ ok: true, grant, method: 'browser' });
        return { ok: true, grant, method: 'browser' };
      } catch (error) {
        const failure: CodexOutcome = { ok: false, reason: messageOf(error) };
        settle(failure);
        return failure;
      }
    },
    cancel: () => settle({ ok: false, reason: 'Sign-in cancelled' }),
  };
}

// ---------------------------------------------------------------------------
// Codex (device code, headless)
// ---------------------------------------------------------------------------

export interface DeviceAuth {
  deviceAuthId: string;
  userCode: string;
  intervalSeconds: number;
}

/** `startOpenAICodexDeviceAuth`: `POST /api/accounts/deviceauth/usercode`. */
export async function startCodexDeviceAuth(env: Pick<FlowEnvironment, 'fetchImpl'>): Promise<DeviceAuth> {
  const response = await env.fetchImpl(CODEX_DEVICE_USER_CODE_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ client_id: CODEX_CLIENT_ID }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    if (response.status === 404) throw new Error('OpenAI Codex device-code login is not enabled for this account; use the browser sign-in.');
    throw new Error(`OpenAI Codex device-code request failed (HTTP ${response.status})`);
  }
  const json: any = await response.json().catch(() => null);
  const interval = typeof json?.interval === 'string' ? Number(json.interval.trim()) : json?.interval;
  if (!json?.device_auth_id || !json.user_code || !Number.isFinite(interval) || interval < 0) {
    throw new Error('Invalid OpenAI Codex device-code response');
  }
  return { deviceAuthId: json.device_auth_id, userCode: json.user_code, intervalSeconds: Number(interval) };
}

export type DevicePoll = { status: 'pending' } | { status: 'slow_down' } | { status: 'complete'; authorizationCode: string; codeVerifier: string } | { status: 'failed'; message: string };

/**
 * One device-code poll: 403/404 and `deviceauth_authorization_pending` are
 * pending, `slow_down` backs off (plus the 3 s grace pi-ai applies).
 */
export async function pollCodexDevice(device: DeviceAuth, env: Pick<FlowEnvironment, 'fetchImpl'>): Promise<DevicePoll> {
  const response = await env.fetchImpl(CODEX_DEVICE_TOKEN_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ device_auth_id: device.deviceAuthId, user_code: device.userCode }),
    signal: AbortSignal.timeout(30_000),
  });
  if (response.ok) {
    const json: any = await response.json().catch(() => null);
    if (!json?.authorization_code || !json?.code_verifier) {
      return { status: 'failed', message: 'Invalid OpenAI Codex device auth token response' };
    }
    return { status: 'complete', authorizationCode: json.authorization_code, codeVerifier: json.code_verifier };
  }
  if (response.status === 403 || response.status === 404) return { status: 'pending' };
  const text = await response.text().catch(() => '');
  let code: unknown;
  try {
    const json = JSON.parse(text);
    code = typeof json?.error === 'object' ? json.error?.code : json?.error;
  } catch {
    code = undefined;
  }
  if (code === 'deviceauth_authorization_pending') return { status: 'pending' };
  if (code === 'slow_down') return { status: 'slow_down' };
  return { status: 'failed', message: `OpenAI Codex device auth failed (HTTP ${response.status})` };
}

export interface DeviceLoginOptions {
  /** Poll interval sleep; injected so tests do not wait. */
  sleep?: (ms: number) => Promise<void>;
  /** Abort poller on cancel. */
  signal?: AbortSignal;
  /** Total budget (pi-ai: 15 min). */
  timeoutMs?: number;
}

/** `pollOpenAICodexDeviceAuth`: poll until the code is claimed, then exchange. */
export async function loginCodexDevice(
  env: FlowEnvironment,
  options: DeviceLoginOptions = {},
): Promise<CodexOutcome> {
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const device = await startCodexDeviceAuth(env);
  emit(env, 'codex', 'waiting-browser', `Enter the code ${device.userCode} at ${CODEX_DEVICE_VERIFICATION_URI}.`, {
    url: CODEX_DEVICE_VERIFICATION_URI,
    userCode: device.userCode,
  });
  await env.openExternal(CODEX_DEVICE_VERIFICATION_URI).catch(() => undefined);

  const deadline = env.now() + (options.timeoutMs ?? CODEX_DEVICE_TIMEOUT_MS);
  let intervalMs = Math.max(device.intervalSeconds, 1) * 1000;
  while (env.now() < deadline) {
    if (options.signal?.aborted === true) return { ok: false, reason: 'Sign-in cancelled' };
    const poll = await pollCodexDevice(device, env);
    if (poll.status === 'complete') {
      try {
        const response = await env.fetchImpl(CODEX_TOKEN_URL, {
          method: 'POST',
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({
            grant_type: 'authorization_code',
            client_id: CODEX_CLIENT_ID,
            code: poll.authorizationCode,
            code_verifier: poll.codeVerifier,
            redirect_uri: CODEX_DEVICE_REDIRECT_URI,
          }).toString(),
          signal: AbortSignal.timeout(30_000),
        });
        const text = await response.text();
        if (!response.ok) return { ok: false, reason: `OpenAI Codex token exchange failed (HTTP ${response.status})` };
        return { ok: true, grant: codexGrantFromToken(JSON.parse(text), env.now()), method: 'device-code' };
      } catch (error) {
        return { ok: false, reason: messageOf(error) };
      }
    }
    if (poll.status === 'failed') return { ok: false, reason: poll.message };
    if (poll.status === 'slow_down') intervalMs += 3000;
    await sleep(intervalMs);
  }
  return { ok: false, reason: 'The device code expired. Start the sign-in again.' };
}
