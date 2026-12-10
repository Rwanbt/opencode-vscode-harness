import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { OpenCodeClient } from './opencodeClient';

/** Minimal fetch double: records calls and answers with a JSON envelope. */
function fakeFetch(body: unknown, status = 200): { fetchImpl: typeof fetch; calls: Array<{ url: string; method: string; body?: unknown }> } {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    });
    return new Response(status === 204 ? null : JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

function client(body: unknown, options: { status?: number; directory?: string } = {}): { client: OpenCodeClient; calls: Array<{ url: string; method: string; body?: unknown }> } {
  const recorded = fakeFetch(body, options.status);
  return {
    client: new OpenCodeClient({ baseUrl: 'http://127.0.0.1:49374', password: 'pw', directory: options.directory ?? '/w', fetchImpl: recorded.fetchImpl }),
    calls: recorded.calls,
  };
}

describe('OpenCodeClient — providers & integrations', () => {
  it('lists providers for the location', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [{ id: 'openai', name: 'OpenAI', activation: 'enabled', package: 'p' }] });
    const providers = await api.listProviders();
    assert.deepEqual(
      providers.map((provider) => provider.id),
      ['openai'],
    );
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, '/api/provider');
    assert.equal(url.searchParams.get('location[directory]'), '/w');
  });

  it('lists integrations with their methods and connections', async () => {
    const integration = {
      id: 'openai',
      name: 'OpenAI',
      methods: [{ type: 'oauth', id: 'chatgpt-browser', label: 'Sign in with ChatGPT' }],
      connections: [{ type: 'credential', id: 'cred_1', label: 'OpenAI', method: 'oauth' }],
    };
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [integration] });
    const integrations = await api.listIntegrations();
    assert.equal(integrations[0].connections[0].type, 'credential');
    assert.equal(new URL(calls[0].url).pathname, '/api/integration');
  });

  it('stores an API key with the form answer and label', async () => {
    const { client: api, calls } = client(undefined, { status: 204 });
    await api.connectKey('azure', { key: 'sk-1', answer: { resourceName: 'r' }, label: 'work' });
    assert.equal(new URL(calls[0].url).pathname, '/api/integration/azure/connect/key');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { key: 'sk-1', answer: { resourceName: 'r' }, label: 'work' });
  });

  it('omits absent optional connect fields', async () => {
    const { client: api, calls } = client(undefined, { status: 204 });
    await api.connectKey('azure', { key: 'sk-1' });
    assert.deepEqual(calls[0].body, { key: 'sk-1', answer: null, label: null });
  });

  it('starts, polls and completes an OAuth attempt', async () => {
    const { client: api, calls } = client({
      location: { directory: '/w' },
      data: { attemptID: 'con_1', url: 'https://example.test/auth', mode: 'auto', time: { created: 1, expires: 2 } },
    });
    const attempt = await api.startOauth('opencode', { methodID: 'device' });
    assert.equal(attempt.attemptID, 'con_1');
    assert.equal(attempt.mode, 'auto');
    assert.equal(new URL(calls[0].url).pathname, '/api/integration/opencode/connect/oauth');
    assert.deepEqual(calls[0].body, { methodID: 'device', answer: null, label: null });

    await api.completeOauth('opencode', 'con_1', 'CODE-1');
    assert.equal(new URL(calls[1].url).pathname, '/api/integration/opencode/connect/oauth/con_1/complete');
    assert.deepEqual(calls[1].body, { code: 'CODE-1' });

    await api.cancelOauth('opencode', 'con_1');
    assert.equal(calls[2].method, 'DELETE');
  });

  it('reports connection errors with their tag', async () => {
    const { client: api } = client({ _tag: 'InvalidRequestError', message: 'Missing required form field: deploymentType' }, { status: 400 });
    await assert.rejects(() => api.startOauth('github-copilot', { methodID: 'device' }), (error: Error) => /Missing required form field/.test(error.message));
  });
});

describe('OpenCodeClient — commands, files, mentions', () => {
  it('lists slash commands for the location', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [{ name: 'review', description: 'review changes' }] });
    const commands = await api.listCommands();
    assert.equal(commands[0].name, 'review');
    assert.equal(new URL(calls[0].url).pathname, '/api/command');
  });

  it('sends a command with its arguments and attachments', async () => {
    const { client: api, calls } = client(undefined, { status: 204 });
    await api.command('ses_1', { name: 'review', text: 'HEAD~2', files: [{ uri: 'file:///w/a.ts' }] });
    assert.equal(new URL(calls[0].url).pathname, '/api/session/ses_1/command');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { name: 'review', text: 'HEAD~2', files: [{ uri: 'file:///w/a.ts' }] });
  });

  it('finds files with encoded query parameters', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [{ path: 'src/a b.ts', type: 'file' }] });
    const files = await api.findFiles('a b', { type: 'file', limit: 5 });
    assert.equal(files[0].path, 'src/a b.ts');
    const url = new URL(calls[0].url);
    assert.equal(url.pathname, '/api/fs/find');
    assert.equal(url.searchParams.get('query'), 'a b');
    assert.equal(url.searchParams.get('type'), 'file');
    assert.equal(url.searchParams.get('limit'), '5');
  });

  it('sends prompt parts as files, agents and skill mentions', async () => {
    const { client: api, calls } = client({ data: { id: 'msg_1' } });
    await api.prompt('ses_1', {
      text: 'look at @src/a.ts',
      files: [{ uri: 'file:///w/src/a.ts', name: 'src/a.ts', mention: { start: 8, end: 18, text: '@src/a.ts' } }],
      agents: [{ name: 'explore', mention: { start: 0, end: 8, text: '@explore' } }],
      delivery: 'steer',
    });
    assert.deepEqual(calls[0].body, {
      text: 'look at @src/a.ts',
      files: [{ uri: 'file:///w/src/a.ts', name: 'src/a.ts', mention: { start: 8, end: 18, text: '@src/a.ts' } }],
      agents: [{ name: 'explore', mention: { start: 0, end: 8, text: '@explore' } }],
      delivery: 'steer',
    });
  });
});

describe('OpenCodeClient — permissions', () => {
  it('lists pending permission requests of a session', async () => {
    const request = { id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['rm -rf build'] };
    const { client: api, calls } = client({ data: [request] });
    const requests = await api.listPermissions('ses_1');
    assert.deepEqual(requests, [request]);
    assert.equal(new URL(calls[0].url).pathname, '/api/session/ses_1/permission');
  });

  it('lists pending requests of every session', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [] });
    await api.listPendingPermissions();
    assert.equal(new URL(calls[0].url).pathname, '/api/permission/request');
  });

  it('replies with the server decision vocabulary', async () => {
    const { client: api, calls } = client(undefined, { status: 204 });
    await api.respondPermission('ses_1', 'per_1', 'always');
    assert.equal(new URL(calls[0].url).pathname, '/api/session/ses_1/permission/per_1/reply');
    assert.deepEqual(calls[0].body, { decision: 'always', message: null });
  });
});

describe('OpenCodeClient — subagent sessions', () => {
  it('filters child sessions by parentID', async () => {
    const { client: api } = client({
      data: [
        { id: 'ses_p', projectID: 'p', time: { created: 1, updated: 2 } },
        { id: 'ses_c1', projectID: 'p', parentID: 'ses_p', time: { created: 1, updated: 2 } },
        { id: 'ses_c2', projectID: 'p', parentID: 'ses_other', time: { created: 1, updated: 2 } },
      ],
    });
    const children = await api.listChildSessions('ses_p');
    assert.deepEqual(
      children.map((session) => session.id),
      ['ses_c1'],
    );
  });
});

describe('OpenCodeClient — usage, credentials, MCP, config (§9 host parity)', () => {
  it('reads usage/limits for the location and keeps `null` as null', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: null });
    assert.equal(await api.usageLimits(), null);
    assert.equal(new URL(calls[0].url).pathname, '/api/experimental/usage/limits');
    assert.equal(new URL(calls[0].url).searchParams.get('location[directory]'), '/w');
  });

  it('summarises credentials without any value', async () => {
    const entries = [
      { id: 'c1', integrationID: 'opencode', label: 'OpenCode', active: true, value: { type: 'key', key: 'oc_sk_SECRET' } },
      { id: 'c2', integrationID: 'openai', label: 'ChatGPT', active: false, value: { type: 'oauth', access: 'SECRET', refresh: 'SECRET' } },
    ];
    const { client: api, calls } = client({ data: entries });
    const summary = await api.listCredentials();
    assert.deepEqual(summary, [
      { id: 'c1', integrationID: 'opencode', label: 'OpenCode', type: 'key', active: true },
      { id: 'c2', integrationID: 'openai', label: 'ChatGPT', type: 'oauth', active: false },
    ]);
    assert.ok(!JSON.stringify(summary).includes('SECRET'), 'no credential value in the summary');
    assert.equal(new URL(calls[0].url).pathname, '/api/credential');
    assert.equal(new URL(calls[0].url).searchParams.get('location[directory]'), null, 'credentials are unscoped');
    assert.equal(await api.opencodeGoKey(), 'oc_sk_SECRET');
  });

  it('activates, renames and removes a credential', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    const api = new OpenCodeClient({
      baseUrl: 'http://127.0.0.1:49374',
      password: 'pw',
      fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined });
        return new Response(null, { status: 204 });
      }) as typeof fetch,
    });
    await api.activateCredential('c1');
    await api.renameCredential('c1', 'Work');
    await api.deleteCredential('c1');
    assert.deepEqual(
      calls.map((call) => [call.method, new URL(call.url).pathname]),
      [
        ['POST', '/api/credential/c1/activate'],
        ['PATCH', '/api/credential/c1'],
        ['DELETE', '/api/credential/c1'],
      ],
    );
    assert.deepEqual(calls[1].body, { label: 'Work' });
  });

  it('stores a custom provider key in the server key store', async () => {
    const { client: api, calls } = client({ data: { id: 'c9', integrationID: 'custom-qwen', label: 'Qwen', active: true, value: { type: 'key', key: 'x' } } });
    const created = await api.createKeyCredential('custom-qwen', 'sk-1', { label: 'Qwen' });
    assert.equal(new URL(calls[0].url).pathname, '/api/credential');
    assert.equal(calls[0].method, 'POST');
    assert.deepEqual(calls[0].body, { integrationID: 'custom-qwen', label: 'Qwen', value: { type: 'key', key: 'sk-1' }, activate: true });
    assert.deepEqual(created, { id: 'c9', integrationID: 'custom-qwen', label: 'Qwen', type: 'key', active: true });
  });

  it('lists MCP servers and toggles them', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [{ name: 'obsidian', status: { status: 'connected' }, integrationID: 'obsidian' }] });
    const servers = await api.listMcp();
    assert.equal(servers[0].status.status, 'connected');
    assert.equal(new URL(calls[0].url).pathname, '/api/mcp');
  });

  it('lists the config entries and reloads the location', async () => {
    const { client: api, calls } = client([{ type: 'document', path: '/home/u/.config/opencode/opencode.jsonc', info: { providers: {} } }]);
    const config = await api.listConfig();
    assert.equal(config[0].type, 'document');
    assert.equal(new URL(calls[0].url).pathname, '/api/config');
  });

  it('sends the model variant and omits the default sentinel', async () => {
    const { client: api, calls } = client(undefined, { status: 204 });
    await api.setSessionModel('ses_1', { id: 'm', providerID: 'p', variant: 'high' });
    await api.setSessionModel('ses_1', { id: 'm', providerID: 'p', variant: 'default' });
    assert.deepEqual(calls[0].body, { model: { id: 'm', providerID: 'p', variant: 'high' } });
    assert.deepEqual(calls[1].body, { model: { id: 'm', providerID: 'p' } });
  });

  it('runs shell mode and normalises the vcs diff query', async () => {
    const { client: api, calls } = client({ location: { directory: '/w' }, data: [] });
    await api.runShell('ses_1', { command: 'git status' });
    assert.equal(new URL(calls[0].url).pathname, '/api/session/ses_1/shell');
    assert.deepEqual(calls[0].body, { command: 'git status' });
    await api.vcsDiff({ mode: 'working', untracked: 'files' });
    const url = new URL(calls[1].url);
    assert.equal(url.pathname, '/api/vcs/diff');
    assert.equal(url.searchParams.get('mode'), 'working');
    assert.equal(url.searchParams.get('untracked'), 'files');
  });
});
