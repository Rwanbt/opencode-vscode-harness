import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { anthropicQuota } from './adapters';
import { ANTHROPIC_REFRESH_MS, QuotaCollector, STALE_MAX_MS, readCredentialSources, resolveKey, type QuotaContext } from './collector';
import { AUTH_SPECS, ANTHROPIC_AUTH, CODEX_AUTH } from './auth';
import { MemoryFileSystem } from './files';
import { meterPercentOf, pickQuotaProvider, quotaKindOfModel, quotaKindOfProvider, type QuotaProvider } from '../../webview/protocolQuota';
import * as F from './fixtures';
import { NOW, claudeCredentials, codexCliAuth, openAiToken, opencodeAuth, tokens } from './fixtureTokens';

const MIN = 60 * 1000;

interface Route {
  match: (url: string) => boolean;
  respond: () => Response;
}

/** A fetch driven by URL routes, recording how often each one was hit. */
function routedFetch(routes: Route[]): { fetchImpl: typeof fetch; hits: Map<string, number> } {
  const hits = new Map<string, number>();
  const fetchImpl = (async (url: any) => {
    const key = String(url);
    for (const route of routes) {
      if (!route.match(key)) continue;
      hits.set(key, (hits.get(key) ?? 0) + 1);
      return route.respond();
    }
    throw new Error(`no route for ${key}`);
  }) as unknown as typeof fetch;
  return { fetchImpl, hits };
}

function ok(body: unknown): () => Response {
  return () => new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

function failing(status: number, body: unknown): () => Response {
  return () => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
}

const PATHS = {
  opencode: '/data/opencode/auth.json',
  codex: '/home/u/.codex/auth.json',
  claude: '/home/u/.claude/.credentials.json',
  dsh: '/home/u/.dsh/.credentials.yaml',
};

interface Harness {
  ctx: QuotaContext;
  fs: MemoryFileSystem;
  collector: QuotaCollector;
  hits: Map<string, number>;
  advance: (ms: number) => void;
  persisted: Array<{ accessToken: string }>;
}

function harness(options: {
  files?: Record<string, string>;
  routes: Route[];
  env?: NodeJS.ProcessEnv;
  secrets?: Record<string, string>;
}): Harness {
  const fs = new MemoryFileSystem(options.files ?? {});
  let now = NOW;
  const { fetchImpl, hits } = routedFetch(options.routes);
  const persisted: Array<{ accessToken: string }> = [];
  const ctx: QuotaContext = {
    now: () => now,
    fetchImpl,
    fs,
    opencodeAuthPaths: [PATHS.opencode],
    codexAuthPath: PATHS.codex,
    claudeCredentialsPaths: [PATHS.claude],
    dshCredentialsPath: PATHS.dsh,
    env: options.env ?? {},
    sessionId: 'sess-fixture',
    secrets: options.secrets
      ? {
          async get(key: string) {
            return options.secrets![key];
          },
        }
      : undefined,
    onGrantRotated: async (_kind, oauth) => {
      persisted.push({ accessToken: oauth.accessToken });
    },
  };
  return {
    ctx,
    fs,
    collector: new QuotaCollector(ctx),
    hits,
    advance: (ms: number) => {
      now += ms;
    },
    persisted,
  };
}

/** Ten AI providers, each answering with its own fixture. */
const ALL_ROUTES: Route[] = [
  { match: (url) => url.includes('opencode.ai/inference/go/v1/usage'), respond: ok(F.OPENCODE_USAGE) },
  { match: (url) => url.includes('chatgpt.com/backend-api/wham/usage'), respond: ok(F.CODEX_USAGE) },
  { match: (url) => url.includes('api.anthropic.com/api/oauth/usage'), respond: ok(F.ANTHROPIC_USAGE) },
  { match: (url) => url.includes('copilot_internal/v2/token'), respond: ok(F.COPILOT_TOKEN_EXCHANGE) },
  { match: (url) => url.includes('copilot_internal/user'), respond: ok(F.COPILOT_USER) },
  { match: (url) => url.includes('z.ai/api/monitor/usage/quota/limit'), respond: ok(F.ZAI_LIMIT_OK) },
  { match: (url) => url.includes('minimax.io/v1/coding_plan/remains'), respond: ok(F.MINIMAX_REMAINS) },
  { match: (url) => url.includes('openrouter.ai/api/v1/key'), respond: ok(F.OPENROUTER_KEY) },
  { match: (url) => url.includes('moonshot.cn/v1/users/me/balance'), respond: ok(F.MOONSHOT_BALANCE) },
];

/** A DSH credential plane carrying the one reference the env does not. */
const DSH_PLANE = 'refs:\n  MOONSHOT_API_KEY: moonshot-ref\n';

const ALL_KEYS_ENV: NodeJS.ProcessEnv = {
  OPENCODE_API_KEY: 'opencode-fixture',
  GITHUB_COPILOT_TOKEN: 'github-fixture',
  ZAI_API_KEY: 'zai-fixture',
  MINIMAX_API_KEY: 'minimax-fixture',
  OPENROUTER_API_KEY: 'openrouter-fixture',
  MOONSHOT_API_KEY: 'moonshot-fixture',
};

describe('provider → quota mapping', () => {
  it('maps OpenCode provider ids onto quota families', () => {
    assert.equal(quotaKindOfProvider('opencode'), 'opencode-go');
    assert.equal(quotaKindOfProvider('opencode-go'), 'opencode-go');
    assert.equal(quotaKindOfProvider('anthropic'), 'anthropic');
    assert.equal(quotaKindOfProvider('openai'), 'openai-codex');
    assert.equal(quotaKindOfProvider('github-copilot'), 'github-copilot');
    assert.equal(quotaKindOfProvider('copilot'), 'github-copilot');
    assert.equal(quotaKindOfProvider('zai'), 'zai');
    assert.equal(quotaKindOfProvider('minimax-coding-plan'), 'minimax');
    assert.equal(quotaKindOfProvider('openrouter'), 'openrouter');
    assert.equal(quotaKindOfProvider('moonshot'), 'moonshot');
    assert.equal(quotaKindOfProvider('google'), undefined);
    assert.equal(quotaKindOfProvider(undefined), undefined);
  });

  it('lets a Codex/ChatGPT model id carry an OpenAI session to the Codex card', () => {
    assert.equal(quotaKindOfModel('openai', 'gpt-5.4'), 'openai-codex');
    assert.equal(quotaKindOfModel('some-router', 'codex-mini'), 'openai-codex');
    assert.equal(quotaKindOfModel('anthropic', 'claude-sonnet-5-5'), 'anthropic');
    assert.equal(quotaKindOfModel('some-router', 'llama'), undefined);
  });

  it('picks the exact card, then the family, then the first measured card', () => {
    const providers: QuotaProvider[] = [
      { id: 'opencode-go', label: 'OpenCode Go', status: 'ok', windows: [{ label: 'Week', usedPct: 40 }] },
      { id: 'anthropic', label: 'Claude', status: 'ok', windows: [{ label: 'Week', usedPct: 82 }] },
    ];
    assert.equal(pickQuotaProvider(providers, { providerID: 'anthropic', modelID: 'x' })?.id, 'anthropic');
    assert.equal(pickQuotaProvider(providers, { providerID: 'opencode-go', modelID: 'x' })?.id, 'opencode-go');
    assert.equal(pickQuotaProvider(providers, { providerID: 'vllm', modelID: 'x' })?.id, 'opencode-go');
    assert.equal(meterPercentOf(providers[1]), 82);
    assert.equal(meterPercentOf(undefined), undefined);
  });
});

describe('credential sources', () => {
  it('resolves SecretStorage, then env, then the OpenCode store, then the DSH plane', async () => {
    const fs = new MemoryFileSystem({
      [PATHS.opencode]: opencodeAuth({ zai: { type: 'api', key: 'zai-store-key' } }),
      [PATHS.dsh]: 'refs:\n  MOONSHOT_API_KEY: moonshot-ref\n',
    });
    const ctx = harness({ files: {}, routes: [], env: { MINIMAX_API_KEY: 'minimax-env' } });
    const ctxWithFs = { ...ctx.ctx, fs };
    const sources = await readCredentialSources(ctxWithFs);
    const zai = resolveKey(AUTH_SPECS.zai, sources, { ZAI_API_KEY: 'zai-env' });
    assert.deepEqual(zai, { key: 'zai-env', source: 'env' }, 'the env var wins over the store');
    const minimax = resolveKey(AUTH_SPECS.minimax, sources, { MINIMAX_API_KEY: 'minimax-env' });
    assert.deepEqual(minimax, { key: 'minimax-env', source: 'env' });
    const hidden = resolveKey(AUTH_SPECS.zai, sources, {});
    assert.deepEqual(hidden, { key: 'zai-store-key', source: 'opencode' });
    const fromDsh = resolveKey(AUTH_SPECS.moonshot, sources, {});
    assert.deepEqual(fromDsh, { key: 'moonshot-ref', source: 'dsh' });
    assert.equal(resolveKey(AUTH_SPECS.openrouter, sources, {}), undefined);
  });

  it('reads a SecretStorage value before everything else', async () => {
    const fs = new MemoryFileSystem({ [PATHS.opencode]: opencodeAuth({ zai: { type: 'api', key: 'zai-store-key' } }) });
    const ctx = harness({ files: {}, routes: [], secrets: { 'opencodeHarness.quota.zaiApiKey': 'zai-secret' } });
    const sources = await readCredentialSources({ ...ctx.ctx, fs });
    assert.deepEqual(resolveKey(AUTH_SPECS.zai, sources, { ZAI_API_KEY: 'zai-env' }), { key: 'zai-secret', source: 'secret-storage' });
  });

  it('knows where the two subscription grants live', async () => {
    const fs = new MemoryFileSystem({
      [PATHS.opencode]: opencodeAuth({ anthropic: { type: 'oauth', access: tokens.CLAUDE_SUBSCRIPTION_TOKEN, refresh: 'r', expires: NOW + MIN } }),
    });
    const ctx = harness({ files: {}, routes: [] });
    const sources = await readCredentialSources({ ...ctx.ctx, fs });
    assert.ok(sources.opencode.anthropic, 'the anthropic grant is read from OpenCode');
    assert.equal(ANTHROPIC_AUTH.secretKey, 'opencodeHarness.accounts.anthropicOAuth');
    assert.deepEqual(CODEX_AUTH.aliases, ['openai', 'openai-codex', 'codex']);
  });
});

describe('QuotaCollector', () => {
  it('collects every provider the machine holds a credential for', async () => {
    const ctx = harness({
      files: { [PATHS.codex]: codexCliAuth(), [PATHS.claude]: claudeCredentials(), [PATHS.dsh]: DSH_PLANE },
      routes: ALL_ROUTES,
      env: ALL_KEYS_ENV,
    });
    const message = await ctx.collector.collect({ providerID: 'anthropic', modelID: 'claude-sonnet-5-5' });
    assert.equal(message.type, 'quota');
    const ids = message.providers.map((p) => p.id).sort();
    // Moonshot answered with a balance only: unpublished while other cards are ok.
    assert.deepEqual(ids, ['anthropic', 'github-copilot', 'minimax', 'openai-codex', 'opencode-go', 'openrouter', 'zai']);
    assert.equal(ctx.hits.get('https://api.moonshot.cn/v1/users/me/balance'), 1);
    assert.ok(message.providers.every((p) => p.status === 'ok' || p.status === 'unavailable'));
    const codex = message.providers.find((p) => p.id === 'openai-codex');
    assert.equal(codex?.plan, 'plus');
    assert.deepEqual(codex?.windows.map((w) => w.usedPct), [23, 56]);
    const claude = message.providers.find((p) => p.id === 'anthropic');
    assert.deepEqual(claude?.windows.map((w) => w.usedPct), [7, 82]);
    assert.equal(message.activeProviderID, 'anthropic');
    assert.equal(message.meterPct, 82);
    assert.equal(message.providers[0].id, 'anthropic', 'the active family is published first');
  });

  it('sends the subscription identity headers and the account id', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = (async (url: any, init: any) => {
      seen.push({ url: String(url), ...(init?.headers ?? {}) });
      if (String(url).includes('wham/usage')) return ok(F.CODEX_USAGE)();
      return ok(F.ANTHROPIC_USAGE)();
    }) as unknown as typeof fetch;
    const ctx = harness({ files: { [PATHS.codex]: codexCliAuth(), [PATHS.claude]: claudeCredentials() }, routes: [] });
    const collector = new QuotaCollector({ ...ctx.ctx, fetchImpl });
    await collector.collect({ providerID: 'openai', modelID: 'gpt-5.4' });
    const anthropic = seen.find((call) => call.url.includes('api.anthropic.com'));
    assert.equal(anthropic?.['anthropic-beta'], 'oauth-2025-04-20');
    assert.equal(anthropic?.['x-app'], 'cli');
    assert.match(anthropic?.['user-agent'] ?? '', /^claude-cli\//);
    const codex = seen.find((call) => call.url.includes('wham/usage'));
    assert.equal(codex?.['chatgpt-account-id'], 'acct-fixture-0001');
  });

  it('sends x-opencode-session on the Go usage call and falls back without it', async () => {
    const seen: Array<Record<string, string>> = [];
    const fetchImpl = (async (_url: any, init: any) => {
      seen.push(init?.headers ?? {});
      if (seen.length === 1) return failing(400, { error: { message: 'MissingSessionID' } })();
      return ok(F.OPENCODE_USAGE)();
    }) as unknown as typeof fetch;
    const ctx = harness({ files: {}, routes: [], env: { OPENCODE_API_KEY: 'k' } });
    const message = await new QuotaCollector({ ...ctx.ctx, fetchImpl }).collect(undefined);
    assert.equal(seen.length, 2);
    assert.equal(seen[0]['x-opencode-session'], 'sess-fixture');
    assert.equal(seen[1]['x-opencode-session'], undefined);
    assert.equal(seen[1]['x-api-key'], 'k');
    assert.equal(message.providers[0].status, 'ok');
  });

  it('reports a failed poll as error, and serves the last good reading as stale', async () => {
    let fail = false;
    // Only a 5xx retries/fails here; a missing-session 400 would be retried
    // once without the header by design, and the second call is the one asserted.
    const routes: Route[] = [
      { match: (url) => url.includes('opencode.ai'), respond: () => (fail ? failing(503, { error: { message: 'boom' } })() : ok(F.OPENCODE_USAGE)()) },
    ];
    const ctx = harness({ files: {}, routes, env: { OPENCODE_API_KEY: 'k' } });
    const first = await ctx.collector.collect(undefined);
    assert.equal(first.providers[0].status, 'ok');
    assert.equal(first.providers[0].stale, false);
    fail = true;
    const second = await ctx.collector.collect(undefined);
    assert.equal(second.providers[0].status, 'ok');
    assert.equal(second.providers[0].stale, true);
    assert.deepEqual(second.providers[0].windows.map((w) => w.usedPct), [13, 5, 2]);
    // Past the stale window the cached reading is dropped: nothing answers, so
    // the failure itself is published so the panel can explain itself.
    ctx.advance(STALE_MAX_MS + MIN);
    const third = await ctx.collector.collect(undefined);
    assert.equal(third.providers.length, 1);
    assert.equal(third.providers[0].status, 'error');
    assert.equal(third.providers[0].reason, 'HTTP 503 — boom');
    assert.equal(third.providers[0].stale, false);
  });

  it('publishes the error cards when nothing answers, with the HTTP message', async () => {
    const ctx = harness({
      files: {},
      routes: [{ match: (url) => url.includes('openrouter'), respond: failing(401, { error: { message: 'No auth credentials found' } }) }],
      env: { OPENROUTER_API_KEY: 'k' },
    });
    const message = await ctx.collector.collect(undefined);
    assert.equal(message.providers.length, 1);
    assert.equal(message.providers[0].status, 'error');
    assert.equal(message.providers[0].reason, 'HTTP 401 — No auth credentials found');
    assert.equal(message.meterPct, undefined);
  });

  it('publishes no card at all when the only vendor answers without a percentage', async () => {
    const ctx = harness({
      files: { [PATHS.dsh]: DSH_PLANE },
      routes: [{ match: (url) => url.includes('moonshot'), respond: ok(F.MOONSHOT_BALANCE) }],
    });
    const message = await ctx.collector.collect(undefined);
    // The adapter still resolves through the DSH reference (one call made)…
    assert.equal(ctx.hits.get('https://api.moonshot.cn/v1/users/me/balance'), 1);
    // …and a balance-only answer is `unavailable`, which - like the DSH
    // `visibleProviders` rule - is not published while nothing is measured.
    assert.deepEqual(message.providers, []);
  });

  it('refreshes Anthropic at most every four minutes, then serves it stale', async () => {
    const ctx = harness({ files: { [PATHS.claude]: claudeCredentials() }, routes: ALL_ROUTES });
    await ctx.collector.collect(undefined);
    const anthropicHits = () => ctx.hits.get('https://api.anthropic.com/api/oauth/usage') ?? 0;
    assert.equal(anthropicHits(), 1);
    ctx.advance(MIN);
    const second = await ctx.collector.collect(undefined);
    assert.equal(anthropicHits(), 1, 'still inside the 4-minute window');
    assert.equal(second.providers.find((p) => p.id === 'anthropic')?.stale, true);
    ctx.advance(ANTHROPIC_REFRESH_MS);
    await ctx.collector.collect(undefined);
    assert.equal(anthropicHits(), 2, 'refreshed after the window');
  });

  it('keeps an Anthropic reading that has been severed, but never crosses the stale limit', async () => {
    let fail = false;
    const routes = ALL_ROUTES.map((route) =>
      route.match('https://api.anthropic.com/api/oauth/usage')
        ? { match: route.match, respond: () => (fail ? failing(429, { error: { message: 'rate limited' } })() : ok(F.ANTHROPIC_USAGE)()) }
        : route,
    );
    const ctx = harness({ files: { [PATHS.claude]: claudeCredentials() }, routes });
    await ctx.collector.collect(undefined);
    fail = true;
    ctx.advance(ANTHROPIC_REFRESH_MS + MIN);
    const stale = await ctx.collector.collect(undefined);
    const anthropic = stale.providers.find((p) => p.id === 'anthropic');
    assert.equal(anthropic?.stale, true);
    assert.deepEqual(anthropic?.windows.map((w) => w.usedPct), [7, 82]);
  });

  it('refuses an Anthropic API key with a reason instead of calling the endpoint', async () => {
    // A subscription grant elsewhere must not mask the refusal: the DSH rules
    // prefer the OpenCode entry, and an API key must never reach the endpoint.
    const ctx = harness({
      files: {
        [PATHS.opencode]: opencodeAuth({ anthropic: { type: 'api', key: tokens.ANTHROPIC_API_KEY } }),
        [PATHS.claude]: claudeCredentials({ accessToken: tokens.ANTHROPIC_API_KEY }),
        [PATHS.dsh]: DSH_PLANE,
      },
      routes: [{ match: () => true, respond: failing(503, { error: { message: 'down' } }) }],
    });
    const message = await ctx.collector.collect(undefined);
    assert.equal(ctx.hits.get('https://api.anthropic.com/api/oauth/usage'), undefined, 'the endpoint is never called');
    // Nothing measured, so the error cards are published rather than the refusal;
    // the refusal is still the outcome of the adapter, covered by the direct call.
    assert.ok(message.providers.length >= 1);
    assert.ok(message.providers.every((provider) => provider.status === 'error'));
    assert.ok(!message.providers.some((provider) => provider.id === 'anthropic'));
    const direct = await anthropicQuota({ access: tokens.ANTHROPIC_API_KEY }, { fetchImpl: ctx.ctx.fetchImpl });
    assert.equal(direct.status, 'unavailable');
    assert.match(direct.status === 'unavailable' ? direct.reason : '', /API key/);
  });

  it('prefers the fresher Codex grant between the CLI file and OpenCode', async () => {
    const fresh = openAiToken({ exp: NOW + 30 * 24 * 60 * MIN });
    const ctx = harness({
      files: {
        [PATHS.codex]: codexCliAuth({ accessToken: openAiToken({ exp: NOW + 2 * 24 * 60 * MIN }) }),
        [PATHS.opencode]: opencodeAuth({ openai: { type: 'oauth', access: fresh, refresh: 'r', expires: NOW + 30 * 24 * 60 * MIN, accountId: 'acct-fixture-0001' } }),
      },
      routes: ALL_ROUTES,
    });
    let authorization = '';
    const fetchImpl = (async (_url: any, init: any) => {
      authorization = init?.headers?.authorization ?? '';
      return ok(F.CODEX_USAGE)();
    }) as unknown as typeof fetch;
    await new QuotaCollector({ ...ctx.ctx, fetchImpl }).collect(undefined);
    assert.equal(authorization, `Bearer ${fresh}`, 'the OpenCode grant is newer and wins');
  });

  it('refreshes an expiring Claude grant once and reports it for persistence', async () => {
    const ctx = harness({
      files: { [PATHS.claude]: claudeCredentials({ accessToken: tokens.CLAUDE_SUBSCRIPTION_TOKEN, expiresAt: NOW + 2 * MIN }) },
      routes: [
        { match: (url) => url.includes('claude.ai/v1/oauth/token'), respond: ok({ access_token: 'sk-ant-oat01-rotated', refresh_token: 'rotated', expires_in: 28800 }) },
        { match: (url) => url.includes('api.anthropic.com'), respond: ok(F.ANTHROPIC_USAGE) },
      ],
    });
    const message = await ctx.collector.collect(undefined);
    assert.equal(ctx.persisted.length, 1);
    assert.equal(ctx.persisted[0].accessToken, 'sk-ant-oat01-rotated');
    assert.equal(message.providers[0].status, 'ok');
  });

  it('seeds from a previous snapshot, but not from one older than the stale window', () => {
    const ctx = harness({ files: {}, routes: [] });
    const readAt = new Date(NOW - MIN).toISOString();
    ctx.collector.seed({
      type: 'quota',
      providers: [
        { id: 'opencode-go', label: 'OpenCode Go', status: 'ok', windows: [{ label: 'Week', usedPct: 40 }], readAt, kind: 'opencode-go' },
        { id: 'zai', label: 'Z.ai', status: 'ok', windows: [{ label: 'Week', usedPct: 90 }], readAt: new Date(NOW - STALE_MAX_MS - MIN).toISOString(), kind: 'zai' },
      ],
    });
    const snapshot = ctx.collector.snapshot();
    assert.equal(snapshot, undefined, 'seeding fills the cache, not the published snapshot');
  });

  it('serves a seeded card as stale while its provider is unreachable', async () => {
    let fail = false;
    const ctx = harness({
      files: {},
      routes: [{ match: (url) => url.includes('opencode.ai'), respond: () => (fail ? failing(503, {})() : ok(F.OPENCODE_USAGE)()) }],
      env: { OPENCODE_API_KEY: 'k' },
    });
    const first = await ctx.collector.collect(undefined);
    // A fresh collector (an extension restart) seeded with that snapshot.
    const restarted = new QuotaCollector(ctx.ctx);
    restarted.seed(first);
    fail = true;
    ctx.advance(MIN);
    const message = await restarted.collect(undefined);
    assert.equal(message.providers[0].status, 'ok');
    assert.equal(message.providers[0].stale, true);
    assert.deepEqual(message.providers[0].windows.map((w) => w.usedPct), [13, 5, 2]);
  });

  it('survives a credential file that is not JSON', async () => {
    const ctx = harness({ files: { [PATHS.opencode]: '{oops', [PATHS.codex]: 'nope', [PATHS.claude]: '' }, routes: [] });
    const message = await ctx.collector.collect(undefined);
    assert.deepEqual(message.providers, []);
  });

  it('maps the active model when only a Codex card answers', async () => {
    const ctx = harness({ files: { [PATHS.codex]: codexCliAuth() }, routes: ALL_ROUTES });
    const message = await ctx.collector.collect({ providerID: 'openai', modelID: 'gpt-5.4' });
    assert.equal(message.activeProviderID, 'openai-codex');
    assert.equal(message.meterPct, 56);
  });
});
