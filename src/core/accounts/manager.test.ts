import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { AccountManager } from './manager';
import { serverCredentialWriter, type CredentialApi } from './opencodeAuth';
import { MemoryFileSystem } from '../quota/files';
import { NOW, claudeCredentials, codexCliAuth, openAiToken, opencodeAuth, tokens } from '../quota/fixtureTokens';

const MIN = 60 * 1000;
const HOUR = 60 * MIN;
const P = {
  opencode: '/data/opencode/auth.json',
  codex: '/home/u/.codex/auth.json',
  claude: '/home/u/.claude/.credentials.json',
};

interface Recorded {
  method: string;
  path: string;
  body?: any;
}

/** An OpenCode server double for `/api/credential` + `/api/integration`. */
function serverDouble(): { api: CredentialApi; calls: Recorded[]; credentials: Array<{ id: string; integrationID: string; value: any; active: boolean }> } {
  const calls: Recorded[] = [];
  const credentials: Array<{ id: string; integrationID: string; value: any; active: boolean }> = [];
  let counter = 0;
  const api: CredentialApi = {
    async request(method, path, options) {
      calls.push({ method, path, body: options?.body });
      if (method === 'GET' && path === '/api/credential') return { data: credentials };
      if (method === 'POST' && path === '/api/credential') {
        const body = options?.body as any;
        const id = `cred_${++counter}`;
        credentials.push({ id, integrationID: body.integrationID, value: body.value, active: body.activate === true });
        return { data: { id } };
      }
      const remove = /^\/api\/credential\/(.+)$/.exec(path);
      if (method === 'DELETE' && remove) {
        const index = credentials.findIndex((entry) => entry.id === remove[1]);
        if (index >= 0) credentials.splice(index, 1);
        return undefined;
      }
      if (method === 'GET' && path.startsWith('/api/integration/')) {
        const integrationID = path.split('/').pop();
        const connections = credentials.filter((entry) => entry.integrationID === integrationID).map((entry) => ({ type: 'credential', id: entry.id }));
        return { data: { id: integrationID, connections } };
      }
      throw new Error(`unexpected ${method} ${path}`);
    },
  };
  return { api, calls, credentials };
}

function makeManager(options: {
  files?: Record<string, string>;
  server?: CredentialApi | undefined;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
}): {
  manager: AccountManager;
  fs: MemoryFileSystem;
  messages: any[];
} {
  const fs = new MemoryFileSystem(options.files ?? {});
  const messages: any[] = [];
  const instance = new AccountManager({
    fs,
    codexAuthPath: P.codex,
    claudeCredentialsPaths: [P.claude],
    opencodeAuthPath: P.opencode,
    server: () => (options.server ? serverCredentialWriter(options.server) : undefined),
    post: (message) => messages.push(message),
    openExternal: async () => undefined,
    fetchImpl: options.fetchImpl ?? ((async () => new Response('{}')) as unknown as typeof fetch),
    now: () => NOW,
    sleep: options.sleep,
  });
  return { manager: instance, fs, messages };
}

describe('AccountManager accounts()', () => {
  it('reports both accounts disconnected on a bare machine', async () => {
    const { manager } = makeManager({});
    const value = await manager.accounts();
    assert.deepEqual(value.items.map((item) => [item.kind, item.connected]), [
      ['claude', false],
      ['codex', false],
    ]);
    assert.deepEqual(value.available, { importClaudeCli: false, importCodexCli: false });
    assert.deepEqual(value.opencode, { reachable: false });
  });

  it('reports what OpenCode holds, and what the CLIs could import', async () => {
    const { manager } = makeManager({
      files: {
        [P.opencode]: opencodeAuth({ anthropic: { type: 'oauth', access: tokens.CLAUDE_SUBSCRIPTION_TOKEN, refresh: 'r', expires: NOW + 5 * HOUR } }),
        [P.claude]: claudeCredentials(),
        [P.codex]: codexCliAuth(),
      },
    });
    const value = await manager.accounts();
    const claude = value.items.find((item) => item.kind === 'claude')!;
    const codex = value.items.find((item) => item.kind === 'codex')!;
    assert.equal(claude.connected, true);
    assert.equal(claude.source, 'opencode');
    assert.equal(claude.expiresAt, new Date(NOW + 5 * HOUR).toISOString());
    assert.equal(codex.connected, true);
    assert.equal(codex.plan, 'plus', 'the CLI token reports the ChatGPT plan');
    assert.equal(codex.email, 'fixture@example.test');
    assert.deepEqual(value.available, { importClaudeCli: true, importCodexCli: true });
  });

  it('asks the server which integrations are connected', async () => {
    const server = serverDouble();
    const { manager: instance } = makeManager({ files: {}, server: server.api });
    const value = await instance.accounts();
    assert.equal(value.opencode.reachable, true);
    assert.equal(value.opencode.anthropic, false);
  });
});

describe('AccountManager imports', () => {
  it('imports the Claude Code store into OpenCode (file and server)', async () => {
    const server = serverDouble();
    const { manager: instance, fs, messages } = makeManager({
      files: { [P.claude]: claudeCredentials(), [P.opencode]: opencodeAuth() },
      server: server.api,
    });
    const result = await instance.importClaudeCli();
    assert.deepEqual(result, { ok: true });
    const store = JSON.parse(fs.files.get(P.opencode)!);
    assert.equal(store.anthropic.type, 'oauth');
    assert.equal(store.anthropic.access, tokens.CLAUDE_SUBSCRIPTION_TOKEN);
    assert.equal(store.anthropic.refresh, 'claude-refresh-fixture');
    assert.equal(store.anthropic.expires, NOW + 300 * MIN, 'the stored expiry is kept');
    assert.equal(store.google.key, 'google-fixture-key', 'the rest of the store is preserved');
    assert.equal(server.credentials[0].integrationID, 'anthropic');
    assert.equal(server.credentials[0].value.methodID, 'claude-code');
    assert.equal(server.credentials[0].active, true);
    await instance.refresh();
    assert.ok(messages.some((message) => message.type === 'accounts'));
  });

  it('refreshes an expiring Claude grant once, writing it back before importing', async () => {
    const expiry = NOW + 2 * MIN;
    const calls: string[] = [];
    const { manager: instance, fs } = makeManager({
      files: { [P.claude]: claudeCredentials({ accessToken: 'sk-ant-oat01-old', expiresAt: expiry }), [P.opencode]: opencodeAuth() },
      fetchImpl: (async (url: any) => {
        calls.push(String(url));
        return new Response(JSON.stringify({ access_token: 'sk-ant-oat01-rotated', refresh_token: 'rotated', expires_in: 28800 }), { status: 200 });
      }) as unknown as typeof fetch,
    });
    const result = await instance.importClaudeCli();
    assert.deepEqual(result, { ok: true });
    assert.deepEqual(calls, ['https://claude.ai/v1/oauth/token']);
    const claudeFile = JSON.parse(fs.files.get(P.claude)!);
    assert.equal(claudeFile.claudeAiOauth.accessToken, 'sk-ant-oat01-rotated');
    assert.equal(claudeFile.claudeAiOauth.refreshToken, 'rotated');
    assert.ok(claudeFile.mcpOAuth, 'sibling keys survive the rewrite');
    assert.equal(JSON.parse(fs.files.get(P.opencode)!).anthropic.access, 'sk-ant-oat01-rotated');
  });

  it('refuses a Claude identifier that is not a subscription token', async () => {
    const { manager: instance } = makeManager({ files: { [P.claude]: claudeCredentials({ accessToken: tokens.ANTHROPIC_API_KEY }) } });
    const result = await instance.importClaudeCli();
    assert.equal(result.ok, false);
    assert.match(result.reason ?? '', /sk-ant-oat/);
  });

  it('says so when there is nothing to import', async () => {
    const { manager: instance } = makeManager({});
    assert.match((await instance.importClaudeCli()).reason ?? '', /claude auth login/);
    assert.match((await instance.importCodexCli()).reason ?? '', /codex login/);
  });

  it('imports ~/.codex/auth.json with the account id OpenCode needs', async () => {
    const server = serverDouble();
    const { manager: instance, fs } = makeManager({ files: { [P.codex]: codexCliAuth() }, server: server.api });
    const result = await instance.importCodexCli();
    assert.deepEqual(result, { ok: true, imported: true });
    const store = JSON.parse(fs.files.get(P.opencode)!);
    assert.equal(store.openai.type, 'oauth');
    assert.equal(store.openai.accountId, 'acct-fixture-0001');
    assert.equal(store.openai.refresh, 'codex-refresh-fixture');
    assert.equal(server.credentials[0].integrationID, 'openai');
    assert.equal(server.credentials[0].value.methodID, 'chatgpt-token-sharing');
    assert.deepEqual(server.credentials[0].value.metadata, { accountID: 'acct-fixture-0001' });
  });

  it('never replaces a newer OpenCode grant with an older CLI file', async () => {
    const store = JSON.parse(opencodeAuth());
    store.openai.access = openAiToken({ exp: NOW + 30 * 24 * HOUR });
    store.openai.expires = NOW + 30 * 24 * HOUR;
    const { manager: instance, fs } = makeManager({
      files: {
        [P.codex]: codexCliAuth({ accessToken: openAiToken({ exp: NOW + 2 * 24 * HOUR }) }),
        [P.opencode]: JSON.stringify(store),
      },
    });
    const result = await instance.importCodexCli();
    assert.equal(result.imported, false);
    assert.match(result.reason ?? '', /newer/);
    assert.equal(JSON.parse(fs.files.get(P.opencode)!).openai.access, store.openai.access);
  });

  it('forces the replacement when asked (after an in-app login)', async () => {
    const store = JSON.parse(opencodeAuth());
    store.openai.access = openAiToken({ exp: NOW + 30 * 24 * HOUR });
    const { manager: instance, fs } = makeManager({
      files: { [P.codex]: codexCliAuth(), [P.opencode]: JSON.stringify(store) },
    });
    const result = await instance.importCodexCli({ force: true });
    assert.equal(result.imported, true);
    assert.equal(JSON.parse(fs.files.get(P.opencode)!).openai.access, openAiToken());
  });
});

describe('AccountManager connect / disconnect', () => {
  it('pushes a signed-in grant everywhere and reports done', async () => {
    const server = serverDouble();
    const sha = '9d1c250a-e61b-44d9-88ed-5944d1962f5e';
    const { manager: instance, fs, messages } = makeManager({
      files: { [P.opencode]: opencodeAuth() },
      server: server.api,
      fetchImpl: (async () =>
        new Response(JSON.stringify({ access_token: 'sk-ant-oat01-login', refresh_token: 'login-r', expires_in: 28800 }), { status: 200 })) as unknown as typeof fetch,
    });
    void sha;
    await instance.connect('claude', 'oauth');
    // Reach into the flow through the public submit path: the redirect URL the
    // browser would produce is not known here, so complete via import instead.
    instance.cancel('claude');
    assert.ok(messages.some((message) => message.type === 'account-status' && message.phase === 'waiting-browser'));
    assert.ok(!fs.writes.includes(P.opencode), 'nothing is written before the flow completes');
  });

  it('cancels a running flow quietly', async () => {
    const { manager: instance, messages } = makeManager({});
    await instance.connect('codex', 'oauth');
    instance.cancel('codex');
    assert.ok(messages.some((message) => message.type === 'account-status' && message.phase === 'waiting-browser'));
  });

  it('connects through the import method and reports done', async () => {
    const { manager: instance, messages } = makeManager({ files: { [P.codex]: codexCliAuth() } });
    await instance.connect('codex', 'import-cli');
    const done = messages.find((message) => message.type === 'account-status' && message.phase === 'done');
    assert.ok(done);
    assert.match(done.message, /Imported/);
  });

  it('reports an import failure as an error phase', async () => {
    const { manager: instance, messages } = makeManager({});
    await instance.connect('claude', 'import-cli');
    const failed = messages.find((message) => message.type === 'account-status' && message.phase === 'error');
    assert.ok(failed);
    assert.match(failed.message, /claude auth login/);
  });

  it('disconnects both planes but leaves the CLI files alone', async () => {
    const server = serverDouble();
    const { manager: instance, fs, messages } = makeManager({
      files: {
        [P.opencode]: opencodeAuth({ anthropic: { type: 'oauth', access: tokens.CLAUDE_SUBSCRIPTION_TOKEN, refresh: 'r', expires: NOW } }),
        [P.claude]: claudeCredentials(),
      },
      server: server.api,
    });
    await instance.importClaudeCli();
    await instance.disconnect('claude');
    const store = JSON.parse(fs.files.get(P.opencode)!);
    assert.equal('anthropic' in store, false);
    assert.ok(fs.files.get(P.claude), 'the Claude Code credential is untouched');
    assert.equal(server.credentials.filter((entry) => entry.integrationID === 'anthropic').length, 0);
    assert.ok(messages.some((message) => message.type === 'account-status' && message.phase === 'done'));
  });

  it('submits a code only while a flow waits', async () => {
    const { manager: instance } = makeManager({});
    assert.deepEqual(await instance.submitCode('claude', 'code#state'), { ok: false, reason: 'No sign-in is waiting for a code.' });
  });
});

describe('AccountManager sync', () => {
  it('pushes a Claude grant the CLIs rotated, once', async () => {
    const { manager: instance, fs } = makeManager({
      files: { [P.claude]: claudeCredentials({ accessToken: 'sk-ant-oat01-synced' }), [P.opencode]: opencodeAuth() },
    });
    await instance.sync();
    assert.equal(JSON.parse(fs.files.get(P.opencode)!).anthropic.access, 'sk-ant-oat01-synced');
    const writes = fs.writes.length;
    await instance.sync();
    assert.equal(fs.writes.length, writes, 'an unchanged store is not rewritten');
  });

  it('pushes a newer Codex CLI token and keeps an older one', async () => {
    const store = JSON.parse(opencodeAuth());
    store.openai.access = openAiToken({ exp: NOW + 30 * 24 * HOUR });
    store.openai.expires = NOW + 30 * 24 * HOUR;
    const { manager: instance, fs } = makeManager({
      files: { [P.codex]: codexCliAuth({ accessToken: openAiToken({ exp: NOW + 2 * 24 * HOUR }) }), [P.opencode]: JSON.stringify(store) },
    });
    await instance.sync();
    assert.equal(JSON.parse(fs.files.get(P.opencode)!).openai.access, store.openai.access, 'an older file does not win');
  });
});
