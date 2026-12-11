import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it, beforeEach, afterEach } from 'node:test';
import { OpenCodeClient } from './opencodeClient';
import { buildProviderEntries, credentialIndexPath, ProvidersService, readCredentialIndex, writeCredentialIndex } from './providers';
import { IntegrationInfo, ProviderInfo } from './types';

interface Call {
  url: string;
  method: string;
  body?: unknown;
}

/** Routes fake HTTP calls by path; unknown paths answer `404`. */
function server(routes: Record<string, (call: Call) => Response | unknown>, options: { credentialDump?: unknown[] } = {}): { client: OpenCodeClient; calls: Call[] } {
  const calls: Call[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
    };
    calls.push(call);
    const path = new URL(call.url).pathname;
    const handler = routes[path];
    if (!handler) {
      if (path === '/api/credential') {
        return new Response(JSON.stringify({ data: options.credentialDump ?? [] }), { status: 200 });
      }
      if (path.startsWith('/api/integration/')) {
        // Resolve/refresh may ask for a single integration.
        const id = path.split('/')[3];
        const found = integrations.find((integration) => integration.id === id);
        return found
          ? new Response(JSON.stringify({ location: { directory: '/w' }, data: found }), { status: 200 })
          : new Response(JSON.stringify({ _tag: 'IntegrationNotFoundError', message: path }), { status: 404 });
      }
      return new Response(JSON.stringify({ _tag: 'NotFoundError', message: path }), { status: 404 });
    }
    const result = handler(call);
    if (result instanceof Response) {
      return result;
    }
    return new Response(result === undefined ? null : JSON.stringify(result), { status: result === undefined ? 204 : 200 });
  }) as typeof fetch;
  return { client: new OpenCodeClient({ baseUrl: 'http://127.0.0.1:1', directory: '/w', fetchImpl }), calls };
}

const providers: ProviderInfo[] = [
  { id: 'openai', name: 'OpenAI', activation: 'enabled', package: 'p', integrationID: 'openai' },
  { id: 'anthropic', name: 'Anthropic', activation: 'enabled', package: 'p', integrationID: 'anthropic' },
  { id: 'plugin', name: 'Plugin Console', activation: 'enabled', package: 'p' },
];

const integrations: IntegrationInfo[] = [
  {
    id: 'openai',
    name: 'OpenAI',
    methods: [
      { type: 'key' },
      { type: 'oauth', id: 'chatgpt-browser', label: 'Codex browser' },
    ],
    connections: [],
  },
  { id: 'anthropic', name: 'Anthropic', methods: [{ type: 'key', form: [{ key: 'region', type: 'string', title: 'Region', default: 'us' }] }], connections: [] },
];

describe('ProvidersService — index file', () => {
  let directory: string;
  beforeEach(() => {
    directory = mkdtempSync(join(tmpdir(), 'oc-harness-providers-'));
  });
  afterEach(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('writes the index with owner-only permissions and round-trips it', () => {
    const path = join(directory, 'nested', 'credentials.json');
    writeCredentialIndex({ byIntegration: { openai: [{ id: 'cred_1', label: 'Work' }] }, updated: 1 }, path);
    // Windows does not expose POSIX owner/group permission bits.
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    assert.deepEqual(readCredentialIndex(path).byIntegration.openai, [{ id: 'cred_1', label: 'Work' }]);
  });

  it('starts empty when the file is missing or corrupt', () => {
    const path = join(directory, 'missing.json');
    assert.deepEqual(readCredentialIndex(path), { byIntegration: {} });
    const corrupt = join(directory, 'corrupt.json');
    writeCredentialIndex({ byIntegration: {} }, corrupt);
    assert.deepEqual(readCredentialIndex(corrupt), { byIntegration: {} });
  });

  it('defaults to ~/.local/share/opencode-harness/credentials.json', () => {
    const dataHome = join(directory, 'data');
    assert.equal(credentialIndexPath({ XDG_DATA_HOME: dataHome }), join(dataHome, 'opencode-harness', 'credentials.json'));
    assert.equal(credentialIndexPath({}), join(homedir(), '.local', 'share', 'opencode-harness', 'credentials.json'));
  });
});

describe('ProvidersService — connect flows', () => {
  let store: string;
  beforeEach(() => {
    store = join(mkdtempSync(join(tmpdir(), 'oc-harness-store-')), 'credentials.json');
  });

  const baseRoutes = (overrides: Record<string, (call: Call) => Response | unknown> = {}) => ({
    '/api/provider': () => ({ location: { directory: '/w' }, data: providers }),
    '/api/integration': () => ({ location: { directory: '/w' }, data: integrations }),
    '/api/model': () => ({ location: { directory: '/w' }, data: [] }),
    '/api/agent': () => ({ location: { directory: '/w' }, data: [] }),
    ...overrides,
  });

  it('stores an API key through the connect/key route and refreshes', async () => {
    const prompts: string[] = [];
    const { client: api, calls } = server(
      baseRoutes({
        '/api/integration/openai/connect/key': () => undefined,
        '/api/integration/anthropic/connect/key': () => undefined,
      }),
    );
    let changes = 0;
    const service = new ProvidersService(
      {
        log: () => undefined,
        openExternal: () => true,
        promptInput: async (options) => {
          prompts.push(options.title ?? '');
          return options.password ? '  sk-test  ' : undefined;
        },
        onChanged: () => {
          changes += 1;
        },
      },
      store,
    );
    // openai has no form: only the key prompt.
    await service.connect(api, { providerID: 'openai', method: 'key', label: 'Work' });
    const post = calls.find((call) => new URL(call.url).pathname === '/api/integration/openai/connect/key');
    assert.deepEqual(post?.body, { key: 'sk-test', answer: null, label: 'Work' });
    assert.equal(changes, 1);
    assert.deepEqual(prompts, ['OpenAI']);

    // anthropic declares a form field with a default, so only the key is asked.
    await service.connectWithKey(api, integrations[1]);
    const second = calls.find((call) => new URL(call.url).pathname === '/api/integration/anthropic/connect/key');
    assert.deepEqual(second?.body, { key: 'sk-test', answer: { region: 'us' }, label: null });
  });

  it('accepts an API key without prompting (set-api-key path)', async () => {
    const { client: api, calls } = server(baseRoutes({ '/api/integration/openai/connect/key': () => undefined }));
    let prompted = 0;
    const service = new ProvidersService(
      { log: () => undefined, openExternal: () => true, promptInput: async () => ((prompted += 1), 'ignored') },
      store,
    );
    await service.connectWithKey(api, integrations[0], { apiKey: 'sk-direct' });
    assert.equal(prompted, 0);
    const post = calls.find((call) => new URL(call.url).pathname === '/api/integration/openai/connect/key');
    assert.equal((post?.body as { key: string }).key, 'sk-direct');
  });

  it('rejects an empty or cancelled key', async () => {
    const { client: api } = server(baseRoutes());
    const empty = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, store);
    await assert.rejects(() => empty.connectWithKey(api, integrations[0]), /Cancelled/);
    const blank = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => '   ' }, store);
    await assert.rejects(() => blank.connectWithKey(api, integrations[0]), /empty/);
  });

  it('starts OAuth, opens the browser and reports the steps', async () => {
    const auth: string[] = [];
    const opened: string[] = [];
    const { client: api, calls } = server(
      baseRoutes({
        '/api/integration/openai/connect/oauth': () => ({
          location: { directory: '/w' },
          data: { attemptID: 'con_1', url: 'https://example.test/oauth', mode: 'auto', time: { created: 1, expires: Date.now() + 60_000 } },
        }),
        '/api/integration/openai/connect/oauth/con_1': () => ({ location: { directory: '/w' }, data: { status: 'complete', time: { created: 1, expires: 2 } } }),
      }),
    );
    const service = new ProvidersService(
      {
        log: () => undefined,
        openExternal: (url) => (opened.push(url), true),
        promptInput: async () => undefined,
        onAuth: (event) => auth.push(event.phase),
      },
      store,
    );
    const result = await service.connect(api, { providerID: 'openai', method: 'chatgpt-browser' });
    assert.equal(result.status, 'pending');
    assert.equal(result.attemptID, 'con_1');
    assert.deepEqual(opened, ['https://example.test/oauth']);
    assert.deepEqual(auth, ['url', 'waiting']);
    assert.ok(calls.some((call) => new URL(call.url).pathname === '/api/integration/openai/connect/oauth'));

    // The poller completes the attempt by itself (`mode: 'auto'`).
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.ok(auth.includes('done'));
  });

  it('turns a pasted redirect URL into the code the server expects', async () => {
    const { client: api, calls } = server(baseRoutes({ '/api/integration/openai/connect/oauth/con_9/complete': () => undefined }));
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, store);
    await service.submitCode(api, 'openai', 'con_9', '  http://localhost:1455/auth/callback?code=abc%20123&state=x  ');
    const post = calls.find((call) => new URL(call.url).pathname === '/api/integration/openai/connect/oauth/con_9/complete');
    assert.deepEqual(post?.body, { code: 'abc 123' });
  });

  it('explains why a provider cannot be connected', async () => {
    const { client: api } = server(baseRoutes());
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, store);
    // A provider id that is neither a configured provider nor an integration.
    await assert.rejects(() => service.connect(api, { providerID: 'no-such-provider', method: 'key' }), /no connectable integration/);
    await assert.rejects(() => service.connect(api, { providerID: 'openai', method: 'nope' }), /Unknown connect method/);
  });

  it('runs an external method through connect/external', async () => {
    const externalIntegrations = [{ ...integrations[0], methods: [{ type: 'external' as const, id: 'google-adc', label: 'gcloud', form: [{ key: 'project', type: 'string' as const, title: 'Project' }] }] }];
    const { client: api, calls } = server(
      baseRoutes({
        '/api/integration': () => ({ location: { directory: '/w' }, data: externalIntegrations }),
        '/api/integration/openai': () => ({ location: { directory: '/w' }, data: externalIntegrations[0] }),
        '/api/integration/openai/connect/external': () => undefined,
      }),
    );
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, store);
    const result = await service.connect(api, { providerID: 'openai', method: 'google-adc', answer: { project: 'p-1' } });
    assert.equal(result.status, 'connected');
    const post = calls.find((call) => new URL(call.url).pathname === '/api/integration/openai/connect/external');
    assert.deepEqual(post?.body, { methodID: 'google-adc', answer: { project: 'p-1' }, label: null });
  });

  it('drives a command-method sign-in and reports its progress', async () => {
    const commandIntegration = [{ ...integrations[0], methods: [{ type: 'command' as const, id: 'claude-login', label: 'Claude Code login', command: ['claude', 'auth', 'login'] }] }];
    const auth: Array<{ phase: string; instructions?: string }> = [];
    const { client: api, calls } = server(
      baseRoutes({
        '/api/integration': () => ({ location: { directory: '/w' }, data: commandIntegration }),
        '/api/integration/openai': () => ({ location: { directory: '/w' }, data: commandIntegration[0] }),
        '/api/integration/openai/connect/command': () => ({ location: { directory: '/w' }, data: { attemptID: 'cmd_1', time: { created: 1, expires: 2 } } }),
        '/api/integration/openai/connect/command/cmd_1': () => ({ location: { directory: '/w' }, data: { status: 'complete', time: { created: 1, expires: 2 } } }),
      }),
    );
    const service = new ProvidersService(
      { log: () => undefined, openExternal: () => true, promptInput: async () => undefined, onAuth: (event) => auth.push({ phase: event.phase, instructions: event.instructions }) },
      store,
    );
    const result = await service.connect(api, { providerID: 'openai', method: 'claude-login' });
    assert.equal(result.status, 'pending');
    assert.equal(auth[0].phase, 'waiting');
    assert.match(auth[0].instructions ?? '', /claude auth login/);
    assert.ok(calls.some((call) => new URL(call.url).pathname === '/api/integration/openai/connect/command'));
    await new Promise((resolve) => setTimeout(resolve, 1500));
    assert.ok(auth.some((event) => event.phase === 'done'));
  });

  it('wraps server failures with the integration name', async () => {
    const { client: api } = server(
      baseRoutes({
        '/api/integration/openai/connect/key': () => new Response(JSON.stringify({ _tag: 'InvalidRequestError', message: 'bad key' }), { status: 400 }),
      }),
    );
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => 'sk' }, store);
    await assert.rejects(() => service.connectWithKey(api, integrations[0]), /OpenAI: bad key/);
  });
});

describe('ProvidersService — disconnect and snapshot', () => {
  it('builds rows with credentials, env vars and methods', () => {
    const entries = buildProviderEntries(
      providers,
      new Map(integrations.map((integration) => [integration.id, integration])),
      { byIntegration: { openai: [{ id: 'cred_1', label: 'Work' }] } },
    );
    const openai = entries.find((entry) => entry.id === 'openai');
    assert.equal(openai?.connected, true);
    assert.deepEqual(openai?.connections, [{ id: 'cred_1', label: 'Work', method: 'key' }]);
    // Connected integrations only offer a second key/sign-in.
    assert.deepEqual(
      openai?.methods.map((method) => method.kind),
      ['oauth', 'key'],
    );
    const anthropic = entries.find((entry) => entry.id === 'anthropic');
    assert.equal(anthropic?.connected, false);
    const plugin = entries.find((entry) => entry.id === 'plugin');
    assert.equal(plugin?.connected, true, 'plugin providers are on when the server enables them');
    assert.deepEqual(plugin?.methods, []);
  });

  it('deletes every credential of the integration and forgets the ids', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-harness-disconnect-'));
    const store = join(dir, 'credentials.json');
    writeCredentialIndex({ byIntegration: { openai: [{ id: 'cred_old', label: 'Old' }] } }, store);
    const deleted: string[] = [];
    const { client: api } = server(
      {
        '/api/provider': () => ({ location: { directory: '/w' }, data: providers }),
        '/api/integration': () => ({ location: { directory: '/w' }, data: integrations }),
        '/api/integration/openai': () => ({ location: { directory: '/w' }, data: integrations[0] }),
      },
      {
        credentialDump: [
          { id: 'cred_1', integrationID: 'openai', label: 'A', value: { type: 'key', key: 'SECRET-1' } },
          { id: 'cred_2', integrationID: 'anthropic', label: 'B', value: { type: 'key', key: 'SECRET-2' } },
        ],
      },
    );
    const fetchImpl = api;
    const deleteCalls: string[] = [];
    const original = fetchImpl.request.bind(fetchImpl);
    (fetchImpl as unknown as { request: typeof original }).request = (async (method: string, path: string, options?: { body?: unknown }) => {
      if (method === 'DELETE') {
        deleteCalls.push(path);
        return undefined;
      }
      return original(method as 'GET', path, options);
    }) as typeof original;
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, store);
    const removed = await service.disconnect(api, 'openai');
    assert.deepEqual(deleteCalls, ['/api/credential/cred_1', '/api/credential/cred_old']);
    assert.equal(removed, 2);
    // The index must never hold credential values.
    const written = readFileSync(store, 'utf8');
    assert.ok(!written.includes('SECRET'));
    assert.equal(deleteCalls.includes('/api/credential/cred_2'), false);
    assert.ok(deleted.length === 0);
    rmSync(dir, { recursive: true, force: true });
  });

  it('offers integrations that are not configured yet', async () => {
    // `/api/provider` only lists configured providers; a provider that still
    // needs a key must stay reachable from the dialog.
    const { client: api } = server(
      {
        '/api/provider': () => ({ location: { directory: '/w' }, data: [providers[0]] }),
        '/api/integration': () => ({ location: { directory: '/w' }, data: integrations }),
      },
      { credentialDump: [] },
    );
    const dir = mkdtempSync(join(tmpdir(), 'oc-harness-unconfigured-'));
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, join(dir, 'c.json'));
    const snapshot = await service.snapshot(api);
    const anthropic = snapshot.entries.find((entry) => entry.id === 'anthropic');
    assert.equal(anthropic?.connected, false);
    assert.deepEqual(
      anthropic?.methods.map((method) => method.kind),
      ['key'],
    );
    // Resolving a provider that has no model yet finds its integration.
    const resolved = await service.resolve(api, 'anthropic');
    assert.equal(resolved.integration.id, 'anthropic');
    rmSync(dir, { recursive: true, force: true });
  });

  it('snapshots providers with connection state', async () => {
    const { client: api } = server(
      {
        '/api/provider': () => ({ location: { directory: '/w' }, data: providers }),
        '/api/integration': () => ({ location: { directory: '/w' }, data: integrations }),
      },
      { credentialDump: [{ id: 'cred_1', integrationID: 'openai', label: 'Work' }] },
    );
    const dir = mkdtempSync(join(tmpdir(), 'oc-harness-snap-'));
    const service = new ProvidersService({ log: () => undefined, openExternal: () => true, promptInput: async () => undefined }, join(dir, 'c.json'));
    const snapshot = await service.snapshot(api);
    assert.equal(snapshot.entries.find((entry) => entry.id === 'openai')?.connected, true);
    assert.equal(snapshot.integrations.length, 2);
    rmSync(dir, { recursive: true, force: true });
  });
});
