import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { createQuotaFeature } from './index';
import { MemoryFileSystem } from './files';
import * as F from './fixtures';
import { NOW, claudeCredentials, codexCliAuth, opencodeAuth, tokens } from './fixtureTokens';
import {
  hasPercent,
  isQuotaHostMessage,
  isQuotaWebviewMessage,
  meterPercentOf,
  pickQuotaProvider,
  quotaKindOfModel,
  type QuotaProvider,
} from '../../webview/protocolQuota';

const P = {
  opencode: '/data/opencode/auth.json',
  codex: '/home/u/.codex/auth.json',
  claude: '/home/u/.claude/.credentials.json',
  dsh: '/home/u/.dsh/.credentials.yaml',
};

function ok(body: unknown): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}

/** The hook exactly as `chatView` will call it (timers off so the test is deterministic). */
function feature(options: { files?: Record<string, string>; active?: { providerID: string; modelID: string } } = {}) {
  const fs = new MemoryFileSystem(options.files ?? {});
  const posted: any[] = [];
  const credentialCalls: string[] = [];
  const instance = createQuotaFeature(
    undefined,
    (message) => posted.push(message),
    () => options.active,
    {
      fs,
      now: () => NOW,
      autoPoll: false,
      paths: {
        opencodeAuthPaths: [P.opencode],
        codexAuthPath: P.codex,
        claudeCredentialsPaths: [P.claude],
        dshCredentialsPath: P.dsh,
      },
      openExternal: async () => undefined,
      fetchImpl: (async (url: any) => {
        const target = String(url);
        if (target.includes('wham/usage')) return ok(F.CODEX_USAGE);
        if (target.includes('api.anthropic.com')) return ok(F.ANTHROPIC_USAGE);
        if (target.includes('opencode.ai')) return ok(F.OPENCODE_USAGE);
        return new Response('{}', { status: 404 });
      }) as unknown as typeof fetch,
      credentialApi: () => ({
        async request(method: string, path: string) {
          credentialCalls.push(`${method} ${path}`);
          if (method === 'GET' && path === '/api/credential') return { data: [] };
          if (method === 'GET') return { data: { connections: [] } };
          return { data: {} };
        },
      }),
    },
  );
  return { instance, posted, fs, credentialCalls };
}

async function settle(): Promise<void> {
  // The hook starts its first poll and account read without awaiting them.
  for (let index = 0; index < 20; index++) await new Promise((resolve) => setImmediate(resolve));
}

describe('registerQuotaFeature hook', () => {
  it('posts a quota snapshot with the meter of the active model', async () => {
    const { instance, posted } = feature({
      files: { [P.claude]: claudeCredentials(), [P.codex]: codexCliAuth(), [P.opencode]: opencodeAuth({ opencode: { type: 'api', key: 'go-key' } }) },
      active: { providerID: 'anthropic', modelID: 'claude-sonnet-5-5' },
    });
    try {
      await settle();
      const quota = posted.find((message) => message.type === 'quota');
      assert.ok(quota, 'a quota message is posted at start');
      assert.equal(quota.activeProviderID, 'anthropic');
      assert.equal(quota.meterPct, 82);
      assert.ok(quota.providers.every((provider: QuotaProvider) => ['ok', 'unavailable', 'error'].includes(provider.status)));
      const accounts = posted.find((message) => message.type === 'accounts');
      assert.ok(accounts, 'an accounts snapshot is posted at start');
      assert.equal(accounts.items.length, 2);
      assert.equal(isQuotaHostMessage(quota), true);
      assert.equal(isQuotaHostMessage(accounts), true);
    } finally {
      instance.dispose();
    }
  });

  it('consumes only its own webview messages', () => {
    const { instance, posted } = feature({});
    try {
      assert.equal(instance.handle({ type: 'send', text: 'hi' }), false);
      assert.equal(instance.handle({ type: 'quota' }), false);
      assert.equal(instance.handle(null), false);
      assert.equal(instance.handle({ type: 'accounts-refresh' }), true);
      assert.equal(instance.handle({ type: 'account-cancel', kind: 'claude' }), true);
      assert.equal(instance.handle({ type: 'account-disconnect', kind: 'codex' }), true);
      assert.equal(instance.handle({ type: 'account-connect', kind: 'codex', method: 'import-cli' }), true);
      // A connect with an unknown kind is swallowed (never forwarded) but does nothing.
      assert.equal(instance.handle({ type: 'account-connect', kind: 'gemini', method: 'oauth' }), true);
      void posted;
    } finally {
      instance.dispose();
    }
  });

  it('imports the Codex CLI credentials on account-connect import-cli, then reports accounts', async () => {
    const { instance, posted, fs, credentialCalls } = feature({ files: { [P.codex]: codexCliAuth() } });
    try {
      instance.handle({ type: 'account-connect', kind: 'codex', method: 'import-cli' });
      await settle();
      const done = posted.find((message) => message.type === 'account-status' && message.phase === 'done');
      assert.ok(done);
      assert.equal(done.kind, 'codex');
      assert.equal(JSON.parse(fs.files.get(P.opencode)!).openai.accountId, 'acct-fixture-0001');
      assert.ok(credentialCalls.includes('POST /api/credential'), 'the server credential API is used');
    } finally {
      instance.dispose();
    }
  });

  it('answers account-submit-code failures with an account-status error', async () => {
    const { instance, posted } = feature({});
    try {
      instance.handle({ type: 'account-submit-code', kind: 'claude', code: 'abc#def' });
      await settle();
      const failure = posted.find((message) => message.type === 'account-status' && message.phase === 'error');
      assert.ok(failure);
      assert.match(failure.message, /No sign-in is waiting/);
    } finally {
      instance.dispose();
    }
  });

  it('stops posting after dispose()', async () => {
    const { instance, posted } = feature({
      files: { [P.claude]: claudeCredentials() },
      active: { providerID: 'anthropic', modelID: 'x' },
    });
    await settle();
    instance.dispose();
    const count = posted.length;
    instance.refresh();
    await settle();
    assert.ok(posted.length <= count + 1, 'at most the in-flight refresh lands');
    assert.ok(!posted.slice(count).some((message) => message.type === 'quota' && message.providers.length > 0));
  });
});

describe('protocolQuota helpers', () => {
  it('guards both message directions', () => {
    assert.equal(isQuotaWebviewMessage({ type: 'accounts-refresh' }), true);
    assert.equal(isQuotaWebviewMessage({ type: 'quota' }), false);
    assert.equal(isQuotaHostMessage({ type: 'account-status', kind: 'claude', phase: 'done' }), true);
    assert.equal(isQuotaHostMessage({ type: 'state' }), false);
    assert.equal(isQuotaHostMessage(undefined), false);
  });

  it('maps models the way the ring picks its card', () => {
    const providers: QuotaProvider[] = [
      { id: 'opencode-go', label: 'OpenCode Go', status: 'ok', kind: 'opencode-go', windows: [{ label: 'Week', usedPct: 40 }] },
      { id: 'openai-codex', label: 'Codex (ChatGPT)', status: 'ok', kind: 'openai-codex', windows: [{ label: 'Week', usedPct: 56 }] },
    ];
    assert.equal(quotaKindOfModel('openai', 'gpt-6-sol'), 'openai-codex');
    assert.equal(pickQuotaProvider(providers, { providerID: 'openai', modelID: 'gpt-6-sol' })?.id, 'openai-codex');
    assert.equal(pickQuotaProvider(providers, { providerID: 'opencode', modelID: 'x' })?.id, 'opencode-go');
    assert.equal(pickQuotaProvider(providers, undefined)?.id, 'opencode-go', 'falls back to the first measured card');
    assert.equal(hasPercent(providers[1]), true);
    assert.equal(meterPercentOf(providers[1]), 56);
    assert.equal(meterPercentOf({ id: 'x', label: 'x', status: 'unavailable', windows: [] }), undefined);
    assert.equal(quotaKindOfModel('webbridge', 'claude-ish'), undefined);
  });

  it('agrees with the host about the Claude subscription secret entry', () => {
    // Documented contract: the SecretStorage keys the caller may clear.
    assert.equal(tokens.CLAUDE_SUBSCRIPTION_TOKEN.startsWith('sk-ant-oat'), true);
  });
});
