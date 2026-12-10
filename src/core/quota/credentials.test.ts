import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  claudeExpiryMs,
  codexAccountId,
  codexAccountIdFromTokens,
  codexEmail,
  codexPlan,
  isAnthropicApiKey,
  isSubscriptionToken,
  jwtExpiry,
  keychainServiceNames,
  needsRefresh,
  openCodeAccessToken,
  openCodeApiKey,
  openCodeStoreKeys,
  parseClaudeDocument,
  parseCodexCliDocument,
  parseOpenCodeAuth,
  parseRecords,
  parseRefs,
} from './credentials';
import { CODEX_AUTH, ANTHROPIC_AUTH } from './auth';
import {
  GrantRevokedError,
  claudeGrantFromTokenResponse,
  codexGrantFromToken,
  ensureClaudeAccess,
  freshestCodexGrant,
  grantFromCodexCli,
  refreshClaudeToken,
  refreshCodexToken,
} from './tokens';
import { NOW, claudeCredentials, codexCliAuth, jwt, openAiToken, opencodeAuth, tokens } from './fixtureTokens';

const MIN = 60 * 1000;

type Call = { url: string; init: any };

/** A fake fetch answering a queue of scripted responses and recording every call. */
function fakeFetch(responses: Array<() => Response | Promise<Response>>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    calls.push({ url: String(url), init });
    const next = responses.shift();
    if (!next) throw new Error(`unexpected fetch ${String(url)}`);
    return next();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function jsonResponse(body: unknown, status = 200): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

describe('Claude credential document', () => {
  it('reads the Claude Code wrapper shape', () => {
    const parsed = parseClaudeDocument(claudeCredentials());
    assert.ok(parsed);
    assert.equal(parsed.oauth.subscriptionType, 'pro');
    assert.equal(parsed.oauth.refreshToken, 'claude-refresh-fixture');
    assert.ok(parsed.oauth.expiresAt && parsed.oauth.expiresAt > NOW);
    assert.ok(parsed.document.claudeAiOauth, 'the whole document is kept, so a rewrite preserves siblings');
    assert.ok(parsed.document.mcpOAuth);
  });

  it('accepts the flat legacy shape', () => {
    const parsed = parseClaudeDocument(JSON.stringify({ accessToken: tokens.CLAUDE_SUBSCRIPTION_TOKEN, expiresAt: NOW + MIN }));
    assert.equal(parsed?.oauth.accessToken, tokens.CLAUDE_SUBSCRIPTION_TOKEN);
  });

  it('refuses an mcpOAuth-only blob and a document without an access token', () => {
    assert.equal(parseClaudeDocument(JSON.stringify({ mcpOAuth: { a: { accessToken: 'x' } } })), undefined);
    assert.equal(parseClaudeDocument(JSON.stringify({ claudeAiOauth: { refreshToken: 'r' } })), undefined);
    assert.equal(parseClaudeDocument('not json'), undefined);
    assert.equal(parseClaudeDocument(undefined), undefined);
  });

  it('accepts only sk-ant-oat tokens as subscription credentials', () => {
    assert.equal(isSubscriptionToken(tokens.CLAUDE_SUBSCRIPTION_TOKEN), true);
    assert.equal(isSubscriptionToken(tokens.ANTHROPIC_API_KEY), false);
    assert.equal(isAnthropicApiKey(tokens.ANTHROPIC_API_KEY), true);
    assert.equal(isSubscriptionToken(undefined), false);
  });

  it('computes the grant expiry from the stored field or the JWT', () => {
    assert.equal(claudeExpiryMs({ accessToken: 'x', expiresAt: NOW + MIN }), NOW + MIN);
    const token = jwt({ exp: Math.floor((NOW + 5 * MIN) / 1000) });
    assert.equal(claudeExpiryMs({ accessToken: token }), Math.floor((NOW + 5 * MIN) / 1000) * 1000);
    assert.equal(claudeExpiryMs(undefined), 0);
  });

  it('refreshes ten minutes before expiry, and pi-ai refreshes five minutes before', () => {
    assert.equal(needsRefresh(NOW + 4 * MIN, NOW, 10 * MIN), true);
    assert.equal(needsRefresh(NOW + 11 * MIN, NOW, 10 * MIN), false);
    assert.equal(needsRefresh(NOW + 4 * MIN, NOW), true);
    assert.equal(needsRefresh(0, NOW), true);
  });

  it('names the Keychain services the CLI writes', () => {
    const services = keychainServiceNames(['/home/u/.claude']);
    assert.equal(services[0], 'Claude Code-credentials');
    assert.match(services[1], /^Claude Code-credentials-[0-9a-f]{8}$/);
  });
});

describe('Codex documents', () => {
  it('reads ~/.codex/auth.json', () => {
    const parsed = parseCodexCliDocument(codexCliAuth());
    assert.ok(parsed);
    assert.equal(parsed.tokens.account_id, 'acct-fixture-0001');
    assert.equal(codexAccountIdFromTokens(parsed.tokens), 'acct-fixture-0001');
    assert.equal(codexPlan(parsed.tokens.id_token), 'plus');
    assert.equal(codexEmail(parsed.tokens.id_token), 'fixture@example.test');
  });

  it('reads the ChatGPT account id from the nested claim, then the flat one', () => {
    assert.equal(codexAccountId(openAiToken({ accountId: 'acct-a' })), 'acct-a');
    assert.equal(codexAccountId(jwt({ chatgpt_account_id: 'acct-b' })), 'acct-b');
    assert.equal(codexAccountId('not-a-jwt'), null);
  });

  it('refuses a document without tokens', () => {
    assert.equal(parseCodexCliDocument(JSON.stringify({ auth_mode: 'apikey', OPENAI_API_KEY: 'sk-x' })), undefined);
    assert.equal(parseCodexCliDocument(undefined), undefined);
  });

  it('decodes a JWT expiry, or answers 0', () => {
    assert.equal(jwtExpiry(openAiToken({ exp: NOW + MIN })), Math.floor((NOW + MIN) / 1000) * 1000);
    assert.equal(jwtExpiry('opaque-token'), 0);
  });
});

describe('OpenCode store', () => {
  it('reads oauth and api entries, and tolerates a broken file', () => {
    const store = parseOpenCodeAuth(opencodeAuth({ anthropic: { type: 'oauth', access: tokens.CLAUDE_SUBSCRIPTION_TOKEN, refresh: 'r', expires: NOW } }));
    assert.equal(openCodeAccessToken(store.openai), openAiToken());
    assert.equal(openCodeApiKey(store.google), 'google-fixture-key');
    // Anthropic's OAuth route can also be fed a plain API key, so an `api` entry
    // counts as an access token; the adapters refuse it for the usage endpoint.
    assert.equal(openCodeAccessToken(store.google), 'google-fixture-key');
    assert.equal(openCodeApiKey(store.openai), undefined);
    assert.deepEqual(parseOpenCodeAuth('{broken'), {});
    assert.deepEqual(parseOpenCodeAuth(undefined), {});
  });

  it('knows the store ids a provider may live under', () => {
    assert.deepEqual(openCodeStoreKeys('openai', CODEX_AUTH), ['openai', 'openai-codex', 'codex']);
    assert.deepEqual(openCodeStoreKeys('anthropic', ANTHROPIC_AUTH), ['anthropic', 'claude']);
  });
});

describe('DSH credential plane', () => {
  it('reads refs and grant records', () => {
    const text = [
      'refs:',
      '  OPENCODE_API_KEY: "opencode-ref-1"',
      "  ZAI_API_KEY: 'zai-ref'",
      'records:',
      '  llm-pi-ai/openai-codex:',
      '    kind: grant',
      '    payload:',
      '      access: codex-record-access',
      '      expires: 1797335210000',
      '  llm-pi-ai/other:',
      '    kind: api-key',
      '    payload:',
      '      key: other-key',
    ].join('\n');
    assert.deepEqual(parseRefs(text), { OPENCODE_API_KEY: 'opencode-ref-1', ZAI_API_KEY: 'zai-ref' });
    const records = parseRecords(text);
    assert.equal(records['llm-pi-ai/openai-codex'].kind, 'grant');
    assert.equal(records['llm-pi-ai/openai-codex'].payload.access, 'codex-record-access');
    assert.equal(records['llm-pi-ai/other'].payload.key, 'other-key');
  });
});

describe('Claude grant rules', () => {
  it('turns expires_in into an absolute expiry with the one-minute skew (Claude Code rule)', () => {
    const grant = claudeGrantFromTokenResponse({ access_token: 'a', refresh_token: 'r', expires_in: 28800 }, undefined, NOW);
    assert.equal(grant.accessToken, 'a');
    assert.equal(grant.refreshToken, 'r');
    assert.equal(grant.expiresAt, NOW + 28800 * 1000 - 60_000);
  });

  it('honours an absolute expires_at in seconds or milliseconds', () => {
    assert.equal(claudeGrantFromTokenResponse({ access_token: 'a', expires_at: 1797335210 }, 'prev', NOW).expiresAt, 1797335210000);
    assert.equal(claudeGrantFromTokenResponse({ access_token: 'a', expires_at: 1797335210000 }, 'prev', NOW).expiresAt, 1797335210000);
  });

  it('keeps the previous refresh token when the response rotates none', () => {
    assert.equal(claudeGrantFromTokenResponse({ access_token: 'a', expires_in: 10 }, 'prev', NOW).refreshToken, 'prev');
  });

  it('defaults to ten hours minus a minute and reads the account plan', () => {
    const grant = claudeGrantFromTokenResponse({ access_token: 'a', account: { subscription_type: 'max' } }, undefined, NOW);
    assert.equal(grant.expiresAt, NOW + 10 * 3600 * 1000 - 60_000);
    assert.equal(grant.subscriptionType, 'max');
  });

  it('refuses a response without an access token', () => {
    assert.throws(() => claudeGrantFromTokenResponse({ expires_in: 10 }, undefined, NOW), /access_token/);
  });

  it('tries the form-encoded claude.ai endpoint first, then JSON on platform', async () => {
    const { fetchImpl, calls } = fakeFetch([jsonResponse({ error: 'rate_limited' }, 429), jsonResponse({ access_token: 'new-a', refresh_token: 'new-r', expires_in: 28800 })]);
    const grant = await refreshClaudeToken('old-r', { fetchImpl, now: NOW });
    assert.equal(calls.length, 2);
    assert.equal(calls[0].url, 'https://claude.ai/v1/oauth/token');
    assert.match(calls[0].init.headers['content-type'], /x-www-form-urlencoded/);
    assert.equal(calls[0].init.body, 'grant_type=refresh_token&client_id=9d1c250a-e61b-44d9-88ed-5944d1962f5e&refresh_token=old-r');
    assert.equal(calls[1].url, 'https://platform.claude.com/v1/oauth/token');
    assert.match(calls[1].init.headers['content-type'], /json/);
    assert.deepEqual(JSON.parse(calls[1].init.body), {
      grant_type: 'refresh_token',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      refresh_token: 'old-r',
    });
    assert.equal(grant.accessToken, 'new-a');
  });

  it('treats a 400 invalid_grant as terminal (no fallback endpoint)', async () => {
    const { fetchImpl, calls } = fakeFetch([jsonResponse({ error: 'invalid_grant' }, 400)]);
    await assert.rejects(() => refreshClaudeToken('dead-r', { fetchImpl, now: NOW }), GrantRevokedError);
    assert.equal(calls.length, 1);
  });

  it('never refreshes without a way to persist the rotation', async () => {
    const parsed = parseClaudeDocument(claudeCredentials({ expiresAt: NOW + MIN }));
    assert.ok(parsed);
    const { fetchImpl, calls } = fakeFetch([]);
    const grant = await ensureClaudeAccess(parsed, { fetchImpl, now: NOW });
    assert.equal(grant.accessToken, parsed.oauth.accessToken);
    assert.equal(calls.length, 0);
  });

  it('refreshes and reports the new grant through the persistence hook', async () => {
    const parsed = parseClaudeDocument(claudeCredentials({ expiresAt: NOW + MIN }));
    assert.ok(parsed);
    const { fetchImpl, calls } = fakeFetch([jsonResponse({ access_token: 'fresh', refresh_token: 'fresh-r', expires_in: 28800 })]);
    const persisted: unknown[] = [];
    const grant = await ensureClaudeAccess(parsed, { fetchImpl, now: NOW, persist: async (next) => void persisted.push(next) });
    assert.equal(calls.length, 1);
    assert.equal(grant.accessToken, 'fresh');
    assert.equal(persisted.length, 1);
  });

  it('does not refresh a grant that is comfortably valid', async () => {
    const parsed = parseClaudeDocument(claudeCredentials({ expiresAt: NOW + 300 * MIN }));
    assert.ok(parsed);
    const { fetchImpl, calls } = fakeFetch([]);
    await ensureClaudeAccess(parsed, { fetchImpl, now: NOW, persist: async () => undefined });
    assert.equal(calls.length, 0);
  });
});

describe('Codex grant rules', () => {
  it('builds a grant from an OpenAI token response and requires the account id', () => {
    const grant = codexGrantFromToken({ access_token: openAiToken({ exp: NOW + 10 * 24 * 60 * MIN }), refresh_token: 'r1', expires_in: 864000 }, NOW);
    assert.equal(grant.accountId, 'acct-fixture-0001');
    assert.equal(grant.refresh, 'r1');
    assert.equal(grant.expires, NOW + 864000 * 1000);
    assert.throws(() => codexGrantFromToken({ access_token: 'opaque', refresh_token: 'r' }, NOW), /accountId/);
  });

  it('refreshes with a form-encoded body at auth.openai.com', async () => {
    const { fetchImpl, calls } = fakeFetch([jsonResponse({ access_token: openAiToken(), refresh_token: 'r2', expires_in: 864000 })]);
    const grant = await refreshCodexToken('r1', { fetchImpl, now: NOW });
    assert.equal(calls[0].url, 'https://auth.openai.com/oauth/token');
    assert.equal(
      calls[0].init.body,
      'grant_type=refresh_token&refresh_token=r1&client_id=app_EMoamEEZ73f0CkXaXp7hrann',
    );
    assert.equal(grant.refresh, 'r2');
  });

  it('builds the CLI grant, falling back to one hour without a JWT expiry', () => {
    const parsed = parseCodexCliDocument(codexCliAuth());
    assert.ok(parsed);
    const grant = grantFromCodexCli(parsed, NOW);
    assert.equal(grant.accountId, 'acct-fixture-0001');
    assert.equal(grant.refresh, 'codex-refresh-fixture');
    const opaque = parseCodexCliDocument(codexCliAuth({ accessToken: 'opaque-access' }));
    assert.ok(opaque);
    assert.equal(grantFromCodexCli(opaque, NOW).expires, NOW + 60 * MIN);
  });

  it('prefers the freshest grant and the stored one on a tie', () => {
    const fresh = openAiToken({ exp: NOW + 20 * 24 * 60 * MIN });
    const stale = openAiToken({ exp: NOW + 5 * 24 * 60 * MIN });
    const file = parseCodexCliDocument(codexCliAuth({ accessToken: fresh }));
    const stored = { access: stale, expires: NOW + 5 * 24 * 60 * MIN, accountId: 'acct-fixture-0001' };
    const picked = freshestCodexGrant(stored, file, NOW);
    assert.equal(picked?.source, 'codex-cli');
    assert.equal(picked?.grant.access, fresh);

    const tie = freshestCodexGrant({ access: fresh, expires: NOW + 20 * 24 * 60 * MIN }, file, NOW);
    assert.equal(tie?.source, 'opencode', 'the stored grant wins ties');

    const newerStored = freshestCodexGrant(
      { access: openAiToken({ exp: NOW + 40 * 24 * 60 * MIN }), expires: NOW + 40 * 24 * 60 * MIN },
      file,
      NOW,
    );
    assert.equal(newerStored?.source, 'opencode');

    assert.deepEqual(freshestCodexGrant(undefined, undefined, NOW), undefined);
  });

  it('keeps the stored account id when the CLI file has none', () => {
    const file = parseCodexCliDocument(JSON.stringify({ tokens: { access_token: openAiToken({ accountId: 'acct-a' }) } }));
    assert.ok(file);
    const picked = freshestCodexGrant(undefined, file, NOW);
    assert.equal(picked?.grant.accountId, 'acct-a');
  });
});
