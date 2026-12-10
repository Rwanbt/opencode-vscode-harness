import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  credentialMetadata,
  OPENCODE_TARGETS,
  applyGrantToStore,
  clearGrant,
  fileAuthWriter,
  pushGrant,
  removeFromStore,
  serverCredentialWriter,
  storeEntryFor,
  syncGrantToFile,
  type CredentialApi,
} from './opencodeAuth';
import { MemoryFileSystem } from '../quota/files';
import { parseOpenCodeAuth } from '../quota/credentials';
import { opencodeAuth } from '../quota/fixtureTokens';

const GRANT = { access: 'access-fixture', refresh: 'refresh-fixture', expires: 1797724800000, accountId: 'acct-fixture-0001' };
const AUTH_FILE = '/data/opencode/auth.json';

describe('auth.json store rules', () => {
  it('writes the OpenCode entry shape (type oauth, access, refresh, expires, accountId)', () => {
    assert.deepEqual(storeEntryFor(GRANT), {
      type: 'oauth',
      access: 'access-fixture',
      refresh: 'refresh-fixture',
      expires: 1797724800000,
      accountId: 'acct-fixture-0001',
    });
  });

  it('floors the expiry to whole milliseconds and keeps siblings intact', () => {
    const store = parseOpenCodeAuth(opencodeAuth());
    const { store: next, changed } = applyGrantToStore(store, 'anthropic', { access: 'a', expires: 1797724800999.7 });
    assert.equal(changed, true);
    assert.equal((next.anthropic as { expires: number }).expires, 1797724800999);
    assert.deepEqual(next.google, { type: 'api', key: 'google-fixture-key' });
    assert.ok(next.openai, 'the other subscription entry is untouched');
  });

  it('reports no change when the store already holds the grant', () => {
    const store = { anthropic: storeEntryFor(GRANT) };
    assert.equal(applyGrantToStore(store, 'anthropic', GRANT).changed, false);
  });

  it('removes one entry only', () => {
    const store = { anthropic: storeEntryFor(GRANT), openai: storeEntryFor(GRANT) };
    const { store: next, changed } = removeFromStore(store, 'anthropic');
    assert.equal(changed, true);
    assert.equal('anthropic' in next, false);
    assert.ok(next.openai);
    assert.equal(removeFromStore({}, 'anthropic').changed, false);
  });

  it('writes only on change, at mode 0600 through a .tmp + rename', async () => {
    const fs = new MemoryFileSystem({ [AUTH_FILE]: opencodeAuth() });
    const writer = fileAuthWriter(fs, AUTH_FILE);
    const first = await syncGrantToFile(writer, 'anthropic', GRANT);
    assert.equal(first.changed, true);
    assert.deepEqual(fs.writes, [AUTH_FILE]);
    const second = await syncGrantToFile(writer, 'anthropic', GRANT);
    assert.equal(second.changed, false);
    assert.equal(fs.writes.length, 1, 'an unchanged store is not rewritten');
    const written = JSON.parse(fs.files.get(AUTH_FILE)!);
    assert.equal(written.anthropic.access, 'access-fixture');
    assert.equal(written.openai.type, 'oauth', 'siblings survive the rewrite');
  });

  it('opens a missing store as empty', async () => {
    const fs = new MemoryFileSystem();
    assert.deepEqual(await fileAuthWriter(fs, AUTH_FILE).read(), {});
  });
});

describe('server credential API', () => {
  it('builds the per-subscription credential metadata', () => {
    assert.deepEqual(credentialMetadata('codex', { access: 'a', expires: 1, accountId: 'acct-1' }), { accountID: 'acct-1' });
    assert.equal(credentialMetadata('codex', { access: 'a', expires: 1 }), undefined);
    assert.deepEqual(credentialMetadata('claude', { access: 'a', expires: 1 }), {
      'opencode-claude-auth/claude-code-oauth': 'v1',
      source: 'file',
    });
  });

  it('maps each subscription onto the OpenCode-owned OAuth method id', () => {
    assert.deepEqual(OPENCODE_TARGETS.claude, {
      integrationID: 'anthropic',
      storeID: 'anthropic',
      methodID: 'claude-code',
      label: 'Claude Code subscription',
    });
    assert.deepEqual(OPENCODE_TARGETS.codex, {
      integrationID: 'openai',
      storeID: 'openai',
      methodID: 'chatgpt-token-sharing',
      label: 'ChatGPT (Codex) subscription',
    });
  });

  it('creates the credential with activate: true when none exists', async () => {
    const calls: Array<{ method: string; path: string; body?: unknown }> = [];
    const client: CredentialApi = {
      async request(method, path, options) {
        calls.push({ method, path, body: options?.body });
        if (method === 'GET' && path === '/api/credential') return { data: [] };
        return { data: { id: 'cred_new' } };
      },
    };
    const outcome = await serverCredentialWriter(client).upsert(OPENCODE_TARGETS.claude, {
      access: GRANT.access,
      refresh: GRANT.refresh,
      expires: GRANT.expires,
      configDir: '/home/u/.claude',
      subscriptionType: 'pro',
    });
    assert.deepEqual(outcome, { ok: true });
    assert.ok(!JSON.stringify(calls).includes('accountID'), 'a Claude grant carries no account id');
    const create = calls.find((call) => call.method === 'POST');
    assert.ok(create);
    assert.equal(create.path, '/api/credential');
    const body = create.body as any;
    assert.equal(body.integrationID, 'anthropic');
    assert.equal(body.activate, true);
    assert.deepEqual(body.value, {
      type: 'oauth',
      methodID: 'claude-code',
      refresh: 'refresh-fixture',
      access: 'access-fixture',
      expires: 1797724800000,
      // The marker `claude-auth-v2` requires before it rewrites requests into
      // the Claude Code wire shape, plus the store it refreshes from.
      metadata: {
        'opencode-claude-auth/claude-code-oauth': 'v1',
        source: 'file',
        configDir: '/home/u/.claude',
        subscriptionType: 'pro',
      },
    });
  });

  it('replaces an existing credential of the same method, then activates the new one', async () => {
    const calls: string[] = [];
    const client: CredentialApi = {
      async request(method, path, options) {
        calls.push(`${method} ${path}`);
        if (method === 'GET' && path === '/api/credential') {
          return {
            data: [
              { id: 'cred_old', integrationID: 'openai', value: { type: 'oauth', methodID: 'chatgpt-token-sharing' } },
              { id: 'cred_key', integrationID: 'openai', value: { type: 'key' } },
            ],
          };
        }
        void options;
        return { data: { id: 'cred_new' } };
      },
    };
    const outcome = await serverCredentialWriter(client).upsert(OPENCODE_TARGETS.codex, GRANT);
    assert.equal(outcome.ok, true);
    assert.deepEqual(calls, ['GET /api/credential', 'DELETE /api/credential/cred_old', 'POST /api/credential']);
  });

  it('reports a refused write instead of throwing', async () => {
    const client: CredentialApi = {
      async request() {
        throw new Error('OpenCodeError: HTTP 409 already exists');
      },
    };
    const outcome = await serverCredentialWriter(client).upsert(OPENCODE_TARGETS.claude, GRANT);
    assert.equal(outcome.ok, false);
    assert.match(outcome.reason ?? '', /409/);
  });

  it('removes only the OAuth credential it created', async () => {
    const calls: string[] = [];
    const client: CredentialApi = {
      async request(method, path) {
        calls.push(`${method} ${path}`);
        if (method === 'GET') {
          return {
            data: [
              { id: 'cred_oauth', integrationID: 'anthropic', value: { type: 'oauth', methodID: 'claude-code' } },
              { id: 'cred_key', integrationID: 'anthropic', value: { type: 'key' } },
            ],
          };
        }
        return undefined;
      },
    };
    assert.deepEqual(await serverCredentialWriter(client).remove(OPENCODE_TARGETS.claude), { ok: true });
    assert.deepEqual(calls, ['GET /api/credential', 'DELETE /api/credential/cred_oauth']);
  });

  it('reads the integration connections', async () => {
    const client: CredentialApi = {
      async request(_method, path) {
        assert.equal(path, '/api/integration/anthropic');
        return { data: { id: 'anthropic', connections: [{ type: 'credential', id: 'cred_x', method: 'oauth' }] } };
      },
    };
    assert.equal(await serverCredentialWriter(client).connected(OPENCODE_TARGETS.claude), true);
    const offline: CredentialApi = {
      async request() {
        throw new Error('ECONNREFUSED');
      },
    };
    assert.equal(await serverCredentialWriter(offline).connected(OPENCODE_TARGETS.claude), undefined);
  });
});

describe('pushGrant / clearGrant', () => {
  it('writes both planes and reports each outcome', async () => {
    const fs = new MemoryFileSystem({ [AUTH_FILE]: opencodeAuth() });
    const created: unknown[] = [];
    const client: CredentialApi = {
      async request(method, _path, options) {
        if (method === 'GET') return { data: [] };
        created.push(options?.body);
        return {};
      },
    };
    const outcome = await pushGrant(GRANT, {
      target: OPENCODE_TARGETS.codex,
      server: serverCredentialWriter(client),
      file: fileAuthWriter(fs, AUTH_FILE),
    });
    assert.deepEqual(outcome.server, { ok: true });
    assert.deepEqual(outcome.file, { changed: true });
    assert.equal(created.length, 1);
    assert.equal(JSON.parse(fs.files.get(AUTH_FILE)!).openai.access, 'access-fixture');
  });

  it('still writes the file when no server is connected', async () => {
    const fs = new MemoryFileSystem();
    const outcome = await pushGrant(GRANT, { target: OPENCODE_TARGETS.claude, file: fileAuthWriter(fs, AUTH_FILE) });
    assert.equal(outcome.server, undefined);
    assert.deepEqual(outcome.file, { changed: true });
  });

  it('surfaces a file write failure instead of pretending success', async () => {
    const failing = {
      read: async (): Promise<string | undefined> => '{}',
      writeAtomic: async () => {
        throw new Error('EACCES');
      },
      remove: async () => undefined,
    };
    const outcome = await pushGrant(GRANT, { target: OPENCODE_TARGETS.claude, file: fileAuthWriter(failing, AUTH_FILE) });
    assert.equal(outcome.file && 'ok' in outcome.file ? outcome.file.ok : true, false);
  });

  it('removes from both planes', async () => {
    const fs = new MemoryFileSystem({ [AUTH_FILE]: opencodeAuth({ anthropic: storeEntryFor(GRANT) }) });
    const calls: string[] = [];
    const client: CredentialApi = {
      async request(method, path) {
        calls.push(`${method} ${path}`);
        if (method === 'GET') return { data: [{ id: 'cred_a', integrationID: 'anthropic', value: { type: 'oauth', methodID: 'claude-code' } }] };
        return undefined;
      },
    };
    const outcome = await clearGrant({ target: OPENCODE_TARGETS.claude, server: serverCredentialWriter(client), file: fileAuthWriter(fs, AUTH_FILE) });
    assert.deepEqual(outcome.server, { ok: true });
    assert.deepEqual(outcome.file, { changed: true });
    assert.equal('anthropic' in JSON.parse(fs.files.get(AUTH_FILE)!), false);
    assert.ok(calls.includes('DELETE /api/credential/cred_a'));
  });
});
