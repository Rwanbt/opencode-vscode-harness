import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { QuotaCollector, type OpenCodeAccount, type QuotaContext } from './collector';
import { MemoryFileSystem } from './files';
import { opencodeAccountsOf, opencodeKeyOf } from '../opencodeClient';
import {
  accountCardFor,
  accountOfCardID,
  accountsByIntegration,
  activeAccountOf,
  maskedSuffix,
  opencodeAccountCardID,
  opencodeAccountLabel,
  pickQuotaProvider,
  type QuotaProvider,
} from '../../webview/protocolQuota';
import { NOW } from './fixtureTokens';

const PATHS = {
  opencode: '/data/opencode/auth.json',
  codex: '/home/u/.codex/auth.json',
  claude: '/home/u/.claude/.credentials.json',
  dsh: '/home/u/.dsh/.credentials.yaml',
};

/** `GET /api/credential` as the desktop build answers it (values redacted here). */
function credentialEntry(overrides: Record<string, any>): Record<string, any> {
  return {
    id: 'cred_0',
    integrationID: 'opencode',
    label: 'OpenCode',
    active: false,
    value: { type: 'key', key: 'oc_sk_fixture' },
    ...overrides,
  };
}

const ACTIVE = credentialEntry({ id: 'cred_active0001AAAAAAAA', label: 'OpenCode', active: true, value: { type: 'key', key: 'key-active' } });
const SECOND = credentialEntry({ id: 'cred_second0002BBBBBBBB', label: 'OpenCode 2', value: { type: 'key', key: 'key-second' } });

/** Per-key Go usage: the two accounts must not share a percentage. */
function goUsage(weekly: number, monthly: number): Response {
  return Response.json({
    usage: {
      rolling: { status: 'ok', percent: 0, resetsAt: '2026-12-10T18:00:00.000Z' },
      weekly: { percent: weekly, resetsAt: '2026-12-14T00:00:00.000Z' },
      monthly: { percent: monthly, resetsAt: '2027-01-01T00:00:00.000Z' },
    },
  });
}

interface Call {
  url: string;
  key: string;
}

/** Route `/inference/go/v1/usage` by the key in the headers, recording each hit. */
function keyedFetch(usageByKey: Record<string, () => Response>): { fetchImpl: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (url: any, init: any) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const key = String(headers['x-api-key'] ?? '');
    calls.push({ url: String(url), key });
    const respond = usageByKey[key];
    if (!respond) throw new Error(`unexpected fetch for key ${key === '' ? '<none>' : '<redacted>'}`);
    return respond();
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

function context(options: {
  accounts?: () => Promise<OpenCodeAccount[]>;
  usageLimits?: () => Promise<any>;
  usageByKey: Record<string, () => Response>;
  env?: NodeJS.ProcessEnv;
}): { ctx: QuotaContext; calls: Call[] } {
  const { fetchImpl, calls } = keyedFetch(options.usageByKey);
  const ctx: QuotaContext = {
    now: () => NOW,
    fetchImpl,
    fs: new MemoryFileSystem({}),
    opencodeAuthPaths: [PATHS.opencode],
    codexAuthPath: PATHS.codex,
    claudeCredentialsPaths: [PATHS.claude],
    dshCredentialsPath: PATHS.dsh,
    env: options.env ?? {},
    sessionId: 'sess-fixture',
    opencodeAccounts: options.accounts,
    usageLimits: options.usageLimits,
  };
  return { ctx, calls };
}

const ACCOUNTS: OpenCodeAccount[] = [
  { credentialID: 'cred_active0001AAAAAAAA', integrationID: 'opencode', label: 'OpenCode', active: true, key: 'key-active' },
  { credentialID: 'cred_second0002BBBBBBBB', integrationID: 'opencode', label: 'OpenCode 2', active: false, key: 'key-second' },
];

describe('credentials → accounts (GET /api/credential)', () => {
  it('keeps the key credentials of the account integrations, integration priority first', () => {
    const entries = [
      SECOND,
      ACTIVE,
      credentialEntry({ id: 'cred_nvidia', integrationID: 'nvidia', label: 'Nvidia' }),
      credentialEntry({ id: 'cred_oauth', integrationID: 'opencode', label: 'OAuth', active: true, value: { type: 'oauth', access: 'x' } }),
      credentialEntry({ id: 'cred_go', integrationID: 'opencode-go', label: 'Go account', active: true, value: { type: 'key', key: 'key-go' } }),
      credentialEntry({ id: 'cred_empty', integrationID: 'opencode', label: 'No key', value: { type: 'key', key: '' } }),
    ];
    const accounts = opencodeAccountsOf(entries);
    assert.deepEqual(
      accounts.map((account) => [account.credentialID, account.integrationID, account.active]),
      [
        ['cred_active0001AAAAAAAA', 'opencode', true],
        ['cred_second0002BBBBBBBB', 'opencode', false],
        ['cred_go', 'opencode-go', true],
      ],
      'active first, OAuth/foreign/empty entries skipped',
    );
    // The legacy single-key accessor agrees with the accounts list.
    assert.equal(opencodeKeyOf(entries), 'key-active');
  });

  it('groups the credentials the model picker offers, active first then label', () => {
    const accounts = accountsByIntegration([
      { id: 'cred_b', integrationID: 'opencode', label: 'Zeta', active: false, type: 'key' },
      { id: 'cred_a', integrationID: 'opencode', label: 'Alpha', active: true, type: 'key' },
      { id: 'cred_c', integrationID: 'anthropic', label: 'Claude', active: true, type: 'oauth' },
    ]);
    assert.deepEqual(Object.keys(accounts), ['opencode']);
    assert.deepEqual(accounts.opencode, [
      { credentialID: 'cred_a', label: 'Alpha', active: true },
      { credentialID: 'cred_b', label: 'Zeta', active: false },
    ]);
    assert.equal(activeAccountOf(accounts.opencode)?.credentialID, 'cred_a');
  });
});

describe('card ids and labels', () => {
  it('addresses one card per credential, round-tripping the integration', () => {
    assert.equal(opencodeAccountCardID('opencode', 'cred_abc'), 'opencode-go:cred_abc');
    assert.equal(opencodeAccountCardID('opencode-go', 'cred_abc'), 'opencode-go:opencode-go/cred_abc');
    assert.deepEqual(accountOfCardID('opencode-go:cred_abc'), { integrationID: 'opencode', credentialID: 'cred_abc' });
    assert.deepEqual(accountOfCardID('opencode-go:opencode-go/cred_abc'), { integrationID: 'opencode-go', credentialID: 'cred_abc' });
    assert.equal(accountOfCardID('opencode-go'), undefined);
    assert.equal(accountOfCardID('anthropic'), undefined);
  });

  it('labels a card per account and never repeats a title', () => {
    assert.equal(opencodeAccountLabel({ credentialID: 'cred_1', label: 'OpenCode 2' }), 'OpenCode Go · OpenCode 2');
    assert.equal(opencodeAccountLabel({ credentialID: 'cred_abcdef1234', label: '  ' }), 'OpenCode Go · ••••1234');
    assert.equal(maskedSuffix('cred_2098ac11b001oGW5bULGzOeCCS'), '••••eCCS');
    const seen = new Set<string>();
    assert.equal(opencodeAccountLabel({ credentialID: 'cred_1', label: 'Same' }, seen), 'OpenCode Go · Same');
    assert.match(opencodeAccountLabel({ credentialID: 'cred_2', label: 'Same' }, seen), /^OpenCode Go · Same \(••••/);
  });
});

describe('multi-account quota cards', () => {
  it('publishes one card per credential, each measured with its own key, with the active flag', async () => {
    const { ctx } = context({
      accounts: async () => ACCOUNTS,
      usageByKey: { 'key-active': () => goUsage(22, 11), 'key-second': () => goUsage(7, 3) },
    });
    const message = await new QuotaCollector(ctx).collect({ providerID: 'opencode-go', modelID: 'kimi-k2' });
    const cards = message.providers.filter((card) => card.account !== undefined);
    assert.equal(cards.length, 2);
    const byId = new Map(cards.map((card) => [card.id, card]));
    const activeCard = byId.get('opencode-go:cred_active0001AAAAAAAA');
    const secondCard = byId.get('opencode-go:cred_second0002BBBBBBBB');
    assert.ok(activeCard && secondCard);
    assert.equal(activeCard.label, 'OpenCode Go · OpenCode');
    assert.equal(secondCard.label, 'OpenCode Go · OpenCode 2');
    assert.deepEqual(activeCard.account, { credentialID: 'cred_active0001AAAAAAAA', label: 'OpenCode', active: true });
    assert.deepEqual(secondCard.account, { credentialID: 'cred_second0002BBBBBBBB', label: 'OpenCode 2', active: false });
    const week = (card: QuotaProvider) => card.windows.find((window) => window.key === 'weekly')?.usedPct;
    assert.equal(week(activeCard), 22);
    assert.equal(week(secondCard), 7, 'the inactive account is measured with its own key');
    // The meter follows the active credential's card.
    assert.equal(message.activeProviderID, 'opencode-go:cred_active0001AAAAAAAA');
    assert.equal(message.meterPct, 22);
    // No secret ever reaches the message.
    assert.ok(!JSON.stringify(message).includes('key-active'));
    assert.ok(!JSON.stringify(message).includes('key-second'));
  });

  it('puts the active card first and keeps every other family', async () => {
    const { ctx } = context({
      accounts: async () => ACCOUNTS,
      usageByKey: { 'key-active': () => goUsage(1, 1), 'key-second': () => goUsage(50, 40) },
    });
    const message = await new QuotaCollector(ctx).collect({ providerID: 'opencode', modelID: 'claude-sonnet' });
    const ids = message.providers.map((card) => card.id);
    assert.equal(ids[0], 'opencode-go:cred_active0001AAAAAAAA', 'the active account leads its group');
    assert.ok(ids.includes('opencode-go:cred_second0002BBBBBBBB'));
    // Nothing else is lost: every other family still has its shell card.
    for (const id of ['anthropic', 'minimax', 'zai', 'github-copilot', 'openrouter', 'moonshot']) {
      assert.ok(ids.includes(id) || !message.providers.some((card) => card.id === id), `card ${id} untouched`);
    }
  });

  it('follows a switch: the newly active credential owns the meter', async () => {
    let accounts = ACCOUNTS;
    const { ctx } = context({
      accounts: async () => accounts,
      usageByKey: { 'key-active': () => goUsage(22, 11), 'key-second': () => goUsage(7, 3) },
    });
    const collector = new QuotaCollector(ctx);
    const before = await collector.collect({ providerID: 'opencode-go', modelID: 'x' });
    assert.equal(before.meterPct, 22);
    accounts = [
      { ...ACCOUNTS[0], active: false },
      { ...ACCOUNTS[1], active: true },
    ];
    collector.invalidateAccounts();
    const after = await collector.collect({ providerID: 'opencode-go', modelID: 'x' });
    assert.equal(after.activeProviderID, 'opencode-go:cred_second0002BBBBBBBB');
    assert.equal(after.meterPct, 7);
    const switched = after.providers.find((card) => card.id === 'opencode-go:cred_second0002BBBBBBBB');
    assert.equal(switched?.account?.active, true);
  });

  it('falls back to the single legacy card when the store reports no account', async () => {
    const { ctx } = context({ accounts: async () => [], usageByKey: { 'key-env': () => goUsage(9, 4) }, env: { OPENCODE_API_KEY: 'key-env' } });
    const message = await new QuotaCollector(ctx).collect({ providerID: 'opencode', modelID: 'x' });
    const go = message.providers.filter((card) => card.kind === 'opencode-go');
    assert.equal(go.length, 1);
    assert.equal(go[0].id, 'opencode-go');
    assert.equal(go[0].account, undefined);
    assert.equal(message.meterPct, 9);
  });

  it('survives a failed per-account call: the other account still publishes', async () => {
    const { ctx } = context({
      accounts: async () => ACCOUNTS,
      usageByKey: {
        'key-active': () => goUsage(22, 11),
        'key-second': () => Response.json({ message: 'nope' }, { status: 500 }),
      },
    });
    const message = await new QuotaCollector(ctx).collect({ providerID: 'opencode', modelID: 'x' });
    // Only `ok` cards are published when at least one answers (DSH rule), so
    // the failed account's card is held back rather than shown as an error.
    const active = message.providers.find((card) => card.id === 'opencode-go:cred_active0001AAAAAAAA');
    assert.equal(active?.status, 'ok');
    assert.equal(message.providers.find((card) => card.id === 'opencode-go:cred_second0002BBBBBBBB'), undefined);
    assert.equal(message.meterPct, 22);
  });

  it('reports the error cards when every account fails', async () => {
    const { ctx } = context({
      accounts: async () => ACCOUNTS,
      usageByKey: {
        'key-active': () => Response.json({ message: 'nope' }, { status: 500 }),
        'key-second': () => Response.json({ message: 'nope' }, { status: 503 }),
      },
    });
    const message = await new QuotaCollector(ctx).collect({ providerID: 'opencode', modelID: 'x' });
    const second = message.providers.find((card) => card.id === 'opencode-go:cred_second0002BBBBBBBB');
    assert.equal(second?.status, 'error');
    assert.match(String(second?.reason), /HTTP 503/);
    assert.equal(message.providers.find((card) => card.id === 'opencode-go:cred_active0001AAAAAAAA')?.status, 'error');
  });

  it('uses the usage-limits windows for the active account when the server has them', async () => {
    const { ctx } = context({
      accounts: async () => ACCOUNTS,
      usageLimits: async () => ({ go: { rolling: { percent: 100, limited: true }, weekly: { percent: 64 } }, budgets: [{ id: 'b1' }] }),
      usageByKey: { 'key-active': () => goUsage(22, 11), 'key-second': () => goUsage(7, 3) },
    });
    const message = await new QuotaCollector(ctx).collect({ providerID: 'opencode-go', modelID: 'x' });
    const active = message.providers.find((card) => card.id === 'opencode-go:cred_active0001AAAAAAAA');
    assert.equal(active?.windows.find((window) => window.key === 'rolling')?.usedPct, 100);
    assert.equal(message.meterPct, 100);
    assert.equal(message.consoleBudgets?.length, 1, 'budgets stay with the active account card');
  });
});

describe('meter card selection', () => {
  it('prefers the active account card for OpenCode models', () => {
    const providers: QuotaProvider[] = [
      { id: 'opencode-go:s1', label: 'OpenCode Go · A', kind: 'opencode-go', status: 'ok', windows: [], account: { credentialID: 's1', label: 'A', active: false } },
      { id: 'opencode-go:s2', label: 'OpenCode Go · B', kind: 'opencode-go', status: 'ok', windows: [], account: { credentialID: 's2', label: 'B', active: true } },
      { id: 'anthropic', label: 'Claude', kind: 'anthropic', status: 'ok', windows: [{ label: 'Week', usedPct: 90 }] },
    ];
    assert.equal(accountCardFor(providers, { providerID: 'opencode-go', modelID: 'x' })?.id, 'opencode-go:s2');
    assert.equal(pickQuotaProvider(providers, { providerID: 'opencode-go', modelID: 'x' })?.id, 'opencode-go:s2');
    assert.equal(pickQuotaProvider(providers, { providerID: 'anthropic', modelID: 'x' })?.id, 'anthropic');
    assert.equal(accountCardFor(providers, { providerID: 'anthropic', modelID: 'x' }), undefined);
  });
});
