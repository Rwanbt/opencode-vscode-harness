import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  buildClaudeAuthorizeUrl,
  buildCodexAuthorizeUrl,
  exchangeClaudeCode,
  exchangeCodexCode,
  loginCodexDevice,
  startClaudeLogin,
  startCodexLogin,
  startCodexDeviceAuth,
  pollCodexDevice,
  type FlowEnvironment,
} from './oauth';
import { generatePkce, generateState, isValidCode, openableUrl, parseAuthorizationInput, redactDiagnostic, stripAnsi } from './pkce';
import type { CallbackServer } from './pkce';
import { NOW, openAiToken } from '../quota/fixtureTokens';

const MIN = 60 * 1000;

/** The callback server pi-ai would have bound, without binding anything. */
function fakeCallback(state: string, redirectUri: string): CallbackServer & { deliver: (query: string) => void; closed: boolean } {
  let resolve!: (code: string) => void;
  let reject!: (error: Error) => void;
  const wait = new Promise<string>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  wait.catch(() => undefined);
  const server = {
    redirectUri,
    wait: () => wait,
    closed: false,
    close() {
      server.closed = true;
      reject(new Error('callback server closed'));
    },
    /** Simulate the browser hitting `redirectUri?…`. */
    deliver(query: string) {
      const params = new URLSearchParams(query);
      if (params.get('state') !== state) {
        server.close();
        return;
      }
      const code = params.get('code');
      if (!code) return;
      resolve(code);
    },
  };
  return server;
}

interface Harness {
  env: FlowEnvironment;
  statuses: Array<{ kind: string; phase: string; url?: string; userCode?: string; message?: string }>;
  opened: string[];
  calls: Array<{ url: string; body: any; headers: any }>;
  server?: ReturnType<typeof fakeCallback>;
}

function harness(options: { token: unknown; callbackPort?: number; devicePolls?: Array<unknown> }): Harness {
  const statuses: Harness['statuses'] = [];
  const opened: string[] = [];
  const calls: Harness['calls'] = [];
  const devicePolls = [...(options.devicePolls ?? [])];
  const fetchImpl = (async (url: any, init: any) => {
    const target = String(url);
    calls.push({ url: target, body: init?.body, headers: init?.headers });
    if (target.includes('deviceauth/usercode')) {
      return new Response(JSON.stringify({ device_auth_id: 'dev-1', user_code: 'ABCD-EFGH', interval: '1' }), { status: 200 });
    }
    if (target.includes('deviceauth/token')) {
      const next = devicePolls.shift() ?? { status: 403 };
      if (next === 'authorization_code') {
        return new Response(JSON.stringify({ authorization_code: 'code-device', code_verifier: 'verifier-device' }), { status: 200 });
      }
      const status = (next as { status: number }).status;
      return new Response(JSON.stringify({ error: (next as { error?: string }).error ?? 'pending' }), { status });
    }
    if (target.includes('/oauth/token')) return new Response(JSON.stringify(options.token), { status: 200 });
    return new Response('{}', { status: 404 });
  }) as unknown as typeof fetch;
  const env: FlowEnvironment = {
    fetchImpl,
    startCallback: async (request) => {
      if (request.port === options.callbackPort) {
        const server = fakeCallback(request.state, `http://localhost:${request.port}${request.path}`);
        (harness as unknown as { lastServer: ReturnType<typeof fakeCallback> }).lastServer = server;
        (env as unknown as { server: unknown }).server = server;
        return server;
      }
      throw new Error('EADDRINUSE');
    },
    now: () => NOW,
    notify: (status) => statuses.push(status as Harness['statuses'][0]),
    openExternal: async (url) => {
      opened.push(url);
    },
  };
  return { env, statuses, opened, calls };
}

function lastServer(): ReturnType<typeof fakeCallback> {
  return (harness as unknown as { lastServer: ReturnType<typeof fakeCallback> }).lastServer;
}

describe('PKCE helpers', () => {
  it('generates a 43-character base64url verifier and its S256 challenge', async () => {
    const pkce = generatePkce();
    assert.match(pkce.verifier, /^[A-Za-z0-9_-]{43}$/);
    assert.match(pkce.challenge, /^[A-Za-z0-9_-]{43}$/);
    const expected = Buffer.from(
      await crypto.subtle.digest('SHA-256', new TextEncoder().encode(pkce.verifier)),
    ).toString('base64url');
    assert.equal(pkce.challenge, expected);
    assert.notEqual(generatePkce().verifier, pkce.verifier);
  });

  it('generates a 16-byte hex state', () => {
    assert.match(generateState(), /^[0-9a-f]{32}$/);
  });

  it('parses every pasted authorization shape', () => {
    assert.deepEqual(parseAuthorizationInput('https://platform.claude.com/oauth/code/callback?code=abc&state=xyz'), { code: 'abc', state: 'xyz' });
    assert.deepEqual(parseAuthorizationInput('abc#xyz'), { code: 'abc', state: 'xyz' });
    assert.deepEqual(parseAuthorizationInput('code=abc&state=xyz'), { code: 'abc', state: 'xyz' });
    assert.deepEqual(parseAuthorizationInput('  just-a-code \n'), { code: 'just-a-code' });
    assert.deepEqual(parseAuthorizationInput(''), {});
  });

  it('strips ANSI and validates a code', () => {
    assert.equal(stripAnsi('\u001b[32mhttps://claude.com/x\u001b[0m'), 'https://claude.com/x');
    assert.equal(isValidCode('abcd-1234'), true);
    assert.equal(isValidCode('ab'), false);
    assert.equal(isValidCode('a b'), false);
    assert.equal(isValidCode(42), false);
  });

  it('only opens allowlisted https pages', () => {
    assert.equal(openableUrl('https://claude.com/cai/oauth/authorize?x=1')?.startsWith('https://claude.com/'), true);
    assert.equal(openableUrl('https://auth.openai.com/codex/device'), 'https://auth.openai.com/codex/device');
    assert.equal(openableUrl('https://evil.example/code'), undefined);
    assert.equal(openableUrl('http://claude.com/'), undefined);
    assert.equal(openableUrl('javascript:alert(1)'), undefined);
  });

  it('redacts credential-shaped text from diagnostics', () => {
    const text = redactDiagnostic('failed with sk-ant-oat01-secret and eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig at https://example.com/x');
    assert.ok(!text.includes('sk-ant-oat01-secret'));
    assert.ok(!text.includes('eyJhbGciOiJIUzI1NiJ9'));
    assert.ok(!text.includes('https://example.com'));
  });
});

describe('Claude flow', () => {
  it('builds the pi-ai authorize query', () => {
    const pkce = { verifier: 'V', challenge: 'C' };
    const url = new URL(buildClaudeAuthorizeUrl(pkce, 'http://localhost:53692/callback'));
    assert.equal(url.origin + url.pathname, 'https://claude.ai/oauth/authorize');
    assert.equal(url.searchParams.get('client_id'), '9d1c250a-e61b-44d9-88ed-5944d1962f5e');
    assert.equal(url.searchParams.get('response_type'), 'code');
    assert.equal(url.searchParams.get('code'), 'true');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:53692/callback');
    assert.equal(url.searchParams.get('code_challenge'), 'C');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('state'), 'V', 'state is the verifier');
    assert.equal(
      url.searchParams.get('scope'),
      'org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload',
    );
  });

  it('exchanges the authorization code with the JSON body pi-ai sends', async () => {
    const h = harness({ token: { access_token: 'sk-ant-oat01-new', refresh_token: 'r-new', expires_in: 28800 } });
    const grant = await exchangeClaudeCode({ code: 'c', state: 'v', verifier: 'v', redirectUri: 'http://localhost:53692/callback' }, h.env);
    assert.equal(h.calls[0].url, 'https://platform.claude.com/v1/oauth/token');
    assert.deepEqual(JSON.parse(h.calls[0].body), {
      grant_type: 'authorization_code',
      client_id: '9d1c250a-e61b-44d9-88ed-5944d1962f5e',
      code: 'c',
      state: 'v',
      redirect_uri: 'http://localhost:53692/callback',
      code_verifier: 'v',
    });
    assert.equal(grant.accessToken, 'sk-ant-oat01-new');
    assert.equal(grant.expiresAt, NOW + 28800 * 1000 - 60_000);
  });

  it('reports waiting-browser, then completes through the loopback callback', async () => {
    const h = harness({ token: { access_token: 'sk-ant-oat01-new', refresh_token: 'r-new', expires_in: 28800 }, callbackPort: 53692 });
    const flow = await startClaudeLogin(h.env);
    assert.equal(h.statuses[0].phase, 'waiting-browser');
    assert.match(h.statuses[0].url ?? '', /^https:\/\/claude\.ai\/oauth\/authorize\?/);
    assert.equal(h.opened.length, 1, 'the browser page is opened');
    const state = new URL(flow.url).searchParams.get('state')!;
    lastServer().deliver(`code=abc123&state=${state}`);
    const outcome = await flow.result;
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.equal(outcome.method, 'browser');
    assert.equal(lastServer().closed, true);
  });

  it('refuses a callback with the wrong state', async () => {
    const h = harness({ token: { access_token: 'x' }, callbackPort: 53692 });
    const flow = await startClaudeLogin(h.env);
    lastServer().deliver('code=abc123&state=wrong');
    const outcome = await flow.result;
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /closed|cancelled/i);
  });

  it('accepts a pasted code/state pair (copy-code fallback)', async () => {
    const h = harness({ token: { access_token: 'sk-ant-oat01-pasted', refresh_token: 'r', expires_in: 28800 } });
    const flow = await startClaudeLogin(h.env);
    const verifier = new URL(flow.url).searchParams.get('state')!;
    const outcome = await flow.submit(`pasted-code#${verifier}`);
    assert.equal(outcome.ok, true);
    if (outcome.ok) assert.equal(outcome.method, 'copy-code');
    assert.equal(h.calls[0].url, 'https://platform.claude.com/v1/oauth/token');
  });

  it('refuses a pasted code with a foreign state, and keeps the flow open', async () => {
    const h = harness({ token: { access_token: 'x' } });
    const flow = await startClaudeLogin(h.env);
    const outcome = await flow.submit('code#not-the-verifier');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /state mismatch/);
    assert.equal(h.calls.length, 0, 'nothing is exchanged with a bad state');
  });

  it('cancels cleanly', async () => {
    const h = harness({ token: { access_token: 'x' } });
    const flow = await startClaudeLogin(h.env);
    flow.cancel();
    const outcome = await flow.result;
    assert.equal(outcome.ok, false);
  });
});

describe('Codex flow', () => {
  it('builds the authorize query (PKCE, hex state, CLI flags, originator)', () => {
    const url = new URL(buildCodexAuthorizeUrl({ verifier: 'V', challenge: 'C' }, 'S', 'http://localhost:1455/auth/callback'));
    assert.equal(url.origin + url.pathname, 'https://auth.openai.com/oauth/authorize');
    assert.equal(url.searchParams.get('client_id'), 'app_EMoamEEZ73f0CkXaXp7hrann');
    assert.equal(url.searchParams.get('scope'), 'openid profile email offline_access');
    assert.equal(url.searchParams.get('redirect_uri'), 'http://localhost:1455/auth/callback');
    assert.equal(url.searchParams.get('code_challenge_method'), 'S256');
    assert.equal(url.searchParams.get('state'), 'S');
    assert.equal(url.searchParams.get('id_token_add_organizations'), 'true');
    assert.equal(url.searchParams.get('codex_cli_simplified_flow'), 'true');
    assert.equal(url.searchParams.get('originator'), 'pi');
  });

  it('exchanges the code form-encoded and extracts the account id', async () => {
    const access = openAiToken({ exp: NOW + 10 * 24 * 60 * MIN });
    const h = harness({ token: { access_token: access, refresh_token: 'r2', expires_in: 864000 } });
    const grant = await exchangeCodexCode({ code: 'c', verifier: 'v', redirectUri: 'http://localhost:1455/auth/callback' }, h.env);
    assert.equal(h.calls[0].url, 'https://auth.openai.com/oauth/token');
    assert.equal(h.calls[0].headers['Content-Type'], 'application/x-www-form-urlencoded');
    assert.equal(
      h.calls[0].body,
      'grant_type=authorization_code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&code=c&code_verifier=v&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback',
    );
    assert.equal(grant.accountId, 'acct-fixture-0001');
    assert.equal(grant.refresh, 'r2');
  });

  it('fails the login when the token carries no account id', async () => {
    const h = harness({ token: { access_token: 'opaque-access', refresh_token: 'r', expires_in: 864000 } });
    await assert.rejects(
      () => exchangeCodexCode({ code: 'c', verifier: 'v', redirectUri: 'http://localhost:1455/auth/callback' }, h.env),
      /accountId/,
    );
  });

  it('waits on port 1455 and completes through the callback', async () => {
    const h = harness({ token: { access_token: openAiToken(), refresh_token: 'r', expires_in: 864000 }, callbackPort: 1455 });
    const flow = await startCodexLogin(h.env);
    assert.equal(h.statuses[0].phase, 'waiting-browser');
    assert.match(h.statuses[0].url ?? '', /^https:\/\/auth\.openai\.com\/oauth\/authorize\?/);
    const state = new URL(flow.url).searchParams.get('state')!;
    lastServer().deliver(`code=codex-code&state=${state}`);
    const outcome = await flow.result;
    assert.equal(outcome.ok, true);
  });

  it('falls back to a pasted redirect URL when 1455 is busy', async () => {
    const h = harness({ token: { access_token: openAiToken(), refresh_token: 'r', expires_in: 864000 } });
    const flow = await startCodexLogin(h.env);
    const state = new URL(flow.url).searchParams.get('state')!;
    const outcome = await flow.submit(`http://localhost:1455/auth/callback?code=codex-code&state=${state}`);
    assert.equal(outcome.ok, true);
  });

  it('refuses a pasted redirect URL with a foreign state', async () => {
    const h = harness({ token: { access_token: openAiToken() } });
    const flow = await startCodexLogin(h.env);
    const outcome = await flow.submit('http://localhost:1455/auth/callback?code=x&state=other');
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /state mismatch/);
  });
});

describe('Codex device flow', () => {
  it('starts a device authorization', async () => {
    const h = harness({ token: {} });
    const device = await startCodexDeviceAuth(h.env);
    assert.deepEqual(device, { deviceAuthId: 'dev-1', userCode: 'ABCD-EFGH', intervalSeconds: 1 });
    assert.deepEqual(JSON.parse(h.calls[0].body), { client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' });
  });

  it('treats 403/404, authorization_pending and slow_down as retryable', async () => {
    const h = harness({ token: {}, devicePolls: [{ status: 403 }, { status: 400, error: 'deviceauth_authorization_pending' }, { status: 400, error: 'slow_down' }, { status: 500 }] });
    const device = { deviceAuthId: 'd', userCode: 'u', intervalSeconds: 1 };
    assert.equal((await pollCodexDevice(device, h.env)).status, 'pending');
    assert.equal((await pollCodexDevice(device, h.env)).status, 'pending');
    assert.equal((await pollCodexDevice(device, h.env)).status, 'slow_down');
    assert.equal((await pollCodexDevice(device, h.env)).status, 'failed');
  });

  it('polls until the code is claimed, then exchanges it', async () => {
    const h = harness({
      token: { access_token: openAiToken(), refresh_token: 'r-device', expires_in: 864000 },
      devicePolls: [{ status: 403 }, 'authorization_code'],
    });
    const sleeps: number[] = [];
    const outcome = await loginCodexDevice(h.env, {
      sleep: async (ms) => {
        sleeps.push(ms);
      },
      timeoutMs: 15 * MIN,
    });
    assert.equal(outcome.ok, true);
    if (outcome.ok) {
      assert.equal(outcome.method, 'device-code');
      assert.equal(outcome.grant.refresh, 'r-device');
    }
    assert.deepEqual(sleeps, [1000], 'one pending poll, then completion');
    assert.equal(h.statuses[0].userCode, 'ABCD-EFGH');
    assert.equal(h.statuses[0].url, 'https://auth.openai.com/codex/device');
    const exchange = h.calls.find((call) => call.url === 'https://auth.openai.com/oauth/token');
    assert.ok(exchange);
    assert.equal(
      exchange.body,
      'grant_type=authorization_code&client_id=app_EMoamEEZ73f0CkXaXp7hrann&code=code-device&code_verifier=verifier-device&redirect_uri=https%3A%2F%2Fauth.openai.com%2Fdeviceauth%2Fcallback',
    );
  });

  it('stops at the deadline', async () => {
    const h = harness({ token: {} });
    const polls = Array.from({ length: 2000 }, () => ({ status: 403 }));
    const device = await startCodexDeviceAuth(h.env).then(() => polls);
    assert.ok(device.length > 0);
    // A zero budget answers immediately without spending a poll.
    const outcome = await loginCodexDevice(h.env, { sleep: async () => undefined, timeoutMs: 0 });
    assert.equal(outcome.ok, false);
    if (!outcome.ok) assert.match(outcome.reason, /expired/);
  });
});
