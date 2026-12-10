/**
 * Credential material for the tests.
 *
 * Only field *names* are taken from the live layout of
 * `~/.claude/.credentials.json`, `~/.codex/auth.json` and
 * `~/.local/share/opencode/auth.json`; every value below is invented.
 * "Tokens" are structurally valid JWTs so the parsers are exercised for real —
 * none of them is a credential.
 */

const ANTHROPIC_API_KEY = 'sk-ant-api03-fixture-key-not-a-secret';
const CLAUDE_SUBSCRIPTION_TOKEN = 'sk-ant-oat01-fixture-subscription-token-not-a-secret';

function b64(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

/** A structurally valid JWT (header.payload.signature) with the given claims. */
export function jwt(claims: Record<string, unknown>): string {
  return `${b64({ alg: 'none', typ: 'JWT' })}.${b64(claims)}.signature`;
}

export const NOW = Date.parse('2026-12-10T00:00:00.000Z');
const HOUR = 60 * 60 * 1000;

/** An OpenAI token with the ChatGPT auth claim, as pi-ai reads it. */
export function openAiToken(options: { exp?: number; plan?: string; accountId?: string; refreshAt?: number } = {}): string {
  const exp = options.exp ?? NOW + 10 * 24 * HOUR;
  const claims: Record<string, unknown> = {
    exp: Math.floor(exp / 1000),
    iat: Math.floor(NOW / 1000),
    'https://api.openai.com/auth': {
      chatgpt_account_id: options.accountId ?? 'acct-fixture-0001',
      chatgpt_plan_type: options.plan ?? 'plus',
      chatgpt_user_id: 'user-fixture',
    },
    'https://api.openai.com/profile': { email: 'fixture@example.test', email_verified: true },
  };
  if (options.refreshAt !== undefined) claims.earliest_refresh_at = new Date(options.refreshAt).toISOString();
  return jwt(claims);
}

export function claudeToken(options: { exp?: number } = {}): string {
  return options.exp === undefined ? CLAUDE_SUBSCRIPTION_TOKEN : `${CLAUDE_SUBSCRIPTION_TOKEN}-${options.exp}`;
}

/** `~/.claude/.credentials.json`, the Claude Code wrapper shape. */
export function claudeCredentials(options: { accessToken?: string; expiresAt?: number; refreshToken?: string } = {}): string {
  return JSON.stringify(
    {
      claudeAiOauth: {
        accessToken: options.accessToken ?? claudeToken(),
        refreshToken: options.refreshToken ?? 'claude-refresh-fixture',
        expiresAt: options.expiresAt ?? NOW + 300 * 60 * 1000,
        refreshTokenExpiresAt: NOW + 15 * 24 * HOUR,
        scopes: ['user:inference', 'user:profile'],
        subscriptionType: 'pro',
        rateLimitTier: 'default_claude_max_20x',
        accountUuid: '00000000-0000-0000-0000-000000000001',
        organizationUuid: '00000000-0000-0000-0000-000000000002',
      },
      mcpOAuth: { 'plugin:design:notion|abc': { accessToken: '' } },
    },
    null,
    2,
  );
}

/** `~/.codex/auth.json`. */
export function codexCliAuth(options: { accessToken?: string; refreshToken?: string; accountId?: string } = {}): string {
  const access = options.accessToken ?? openAiToken();
  return JSON.stringify(
    {
      auth_mode: 'chatgpt',
      OPENAI_API_KEY: null,
      tokens: {
        id_token: openAiToken(),
        access_token: access,
        refresh_token: options.refreshToken ?? 'codex-refresh-fixture',
        account_id: options.accountId ?? 'acct-fixture-0001',
        login_owner_id: 'owner-fixture',
      },
      last_refresh: '2026-12-09T22:00:00.000Z',
    },
    null,
    2,
  );
}

/** `~/.local/share/opencode/auth.json`. */
export function opencodeAuth(entries: Record<string, unknown> = {}): string {
  return JSON.stringify(
    {
      openai: {
        type: 'oauth',
        refresh: 'codex-refresh-fixture',
        access: openAiToken(),
        expires: NOW + 10 * 24 * HOUR,
        accountId: 'acct-fixture-0001',
      },
      google: { type: 'api', key: 'google-fixture-key' },
      ...entries,
    },
    null,
    2,
  );
}

export const tokens = { ANTHROPIC_API_KEY, CLAUDE_SUBSCRIPTION_TOKEN };
