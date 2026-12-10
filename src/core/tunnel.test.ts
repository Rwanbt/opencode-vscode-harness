import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { encode } from './qr';
import {
  PAIRING_CODE_TTL_MS,
  TunnelDeps,
  TunnelService,
  TunnelState,
  applyServiceRemote,
  countdown,
  isLoopbackURL,
  pairingConnectURL,
  pairingLink,
  pairingPayload,
  parseServiceStatus,
  readServiceConfigFile,
  remoteAddress,
  remainingMs,
  serviceRoute,
  tunnelHost,
  writeServiceRemote,
} from './tunnel';

/** Runs a fake host on a virtual clock; `sleep` advances it without waiting. */
function fakeDeps(overrides: Partial<TunnelDeps> & { remote?: string | undefined; failPair?: boolean } = {}) {
  const states: TunnelState[] = [];
  const calls: string[] = [];
  let time = 1_000_000;
  let remote = overrides.remote;
  let pairing: string | undefined;
  const info = () => ({ version: '2.5.1', urls: ['http://127.0.0.1:49374', ...(remote ? [remote] : [])] });
  const deps: TunnelDeps = {
    request: async <T>(method: 'GET' | 'POST', path: string): Promise<T> => {
      calls.push(`${method} ${path}`);
      if (path === '/api/info') return info() as unknown as T;
      if (path === '/api/pair') {
        if (overrides.failPair) throw new Error('403 ForbiddenError');
        return { code: `code-${calls.length}`, expires_in: 300 } as unknown as T;
      }
      throw new Error(`unexpected ${path}`);
    },
    serverOrigin: async () => 'http://127.0.0.1:49374',
    serverPassword: () => 'pw',
    cli: () => '/usr/bin/opencode-cli',
    restartServer: async () => {
      calls.push('restart-server');
    },
    readServiceConfig: (file) => readServiceConfigFile(file),
    runCli: async (_cli, args) => {
      calls.push(`run ${args.join(' ')}`);
      if (args[1] === 'status') return { code: 0, stdout: 'http://127.0.0.1:49374\n', stderr: '' };
      // Enabling remote access is a restart: the server comes back advertising the tunnel.
      if (args[1] === 'set' && args[3] === 'true') remote = 'https://route0123456789ab.host012345.opentunnel.xyz';
      if (args[1] === 'set' && args[3] === 'false') remote = undefined;
      return { code: 0, stdout: '', stderr: '' };
    },
    log: () => undefined,
    onState: (state) => states.push(state),
    now: () => time,
    sleep: async (ms: number, signal?: AbortSignal) => {
      if (signal?.aborted) throw new Error('cancelled');
      time += ms;
    },
    loadPairing: () => pairing,
    savePairing: (value) => {
      pairing = value;
    },
    clearPairing: () => {
      pairing = undefined;
    },
    ...overrides,
  };
  return { deps, states, calls };
}

describe('remoteAddress', () => {
  it('returns the HTTPS origin among the server URLs, as the desktop does', () => {
    assert.equal(
      remoteAddress(['http://127.0.0.1:49374', 'https://0123456789abcdef.fixturetunnel.opentunnel.xyz']),
      'https://0123456789abcdef.fixturetunnel.opentunnel.xyz',
    );
    assert.equal(remoteAddress(['https://a.example.com/']), 'https://a.example.com');
  });

  it('returns undefined without a tunnel (loopback and LAN URLs are plain HTTP)', () => {
    assert.equal(remoteAddress(['http://127.0.0.1:49374', 'http://192.168.1.4:49374']), undefined);
    assert.equal(remoteAddress([]), undefined);
    assert.equal(remoteAddress(undefined), undefined);
  });

  it('ignores entries that are not URLs', () => {
    assert.equal(remoteAddress(['not a url', 'https://ok.example.org']), 'https://ok.example.org');
  });
});

describe('pairing payload', () => {
  const tunnel = 'https://0123456789abcdef.fixturetunnel.opentunnel.xyz';

  it('is the desktop payload: {"code","urls"} with the tunnel when the server only listens on loopback', () => {
    const payload = pairingPayload('abc_-123', ['http://127.0.0.1:49374'], tunnel);
    assert.equal(payload, JSON.stringify({ code: 'abc_-123', urls: [tunnel] }));
    assert.deepEqual(Object.keys(JSON.parse(payload)), ['code', 'urls']);
  });

  it('lists the LAN addresses instead when there are any (`opencode pair` filters loopback out)', () => {
    const payload = pairingPayload('c0de', ['http://127.0.0.1:49374', 'http://192.168.1.20:49374'], tunnel);
    assert.deepEqual(JSON.parse(payload), { code: 'c0de', urls: ['http://192.168.1.20:49374'] });
  });

  it('is empty of urls when there is neither a tunnel nor a reachable address', () => {
    assert.deepEqual(JSON.parse(pairingPayload('x', ['http://localhost:1'])), { code: 'x', urls: [] });
  });

  it('round-trips through the QR encoder', () => {
    const payload = pairingPayload('code-abcdefghijklmnopqrstuv', ['http://127.0.0.1:49374'], tunnel);
    const modules = encode(payload);
    assert.equal(modules.length, modules[0].length);
    // Version n has 4n+17 modules; the payload (108 bytes) fits in a small version.
    const version = (modules.length - 17) / 4;
    assert.ok(version >= 5 && version <= 8, `unexpected version ${version}`);
  });
});

describe('loopback detection', () => {
  it('matches what another device cannot reach', () => {
    for (const value of ['http://localhost:49374', 'http://127.0.0.1:49374', 'http://127.1.2.3:1', 'http://[::1]:4096', 'http://app.localhost:1']) {
      assert.equal(isLoopbackURL(value), true, value);
    }
    for (const value of ['http://192.168.1.4:49374', 'https://10.0.0.5', 'http://myhost:4096']) {
      assert.equal(isLoopbackURL(value), false, value);
    }
  });
});

describe('pairing URLs', () => {
  it('builds /auth/connect/<code> (the endpoint the phone app redeems)', () => {
    assert.equal(
      pairingConnectURL('https://r.h.opentunnel.xyz', 'a+b/c='),
      'https://r.h.opentunnel.xyz/auth/connect/a%2Bb%2Fc%3D',
    );
  });

  it('copy link strips trailing slashes', () => {
    assert.equal(pairingLink('https://r.h.opentunnel.xyz/', 'abc'), 'https://r.h.opentunnel.xyz/auth/connect/abc');
  });
});

describe('countdown', () => {
  it('renders m:ss like the desktop dialog', () => {
    assert.equal(countdown(0), '0:00');
    assert.equal(countdown(remainingMs(1_000_000 + 300_000, 1_000_000)), '5:00');
    assert.equal(countdown(65_000), '1:05');
    assert.equal(remainingMs(10, 20), 0);
  });
});

describe('service configuration', () => {
  it('writes remote.route like `opencode service set remote true`, preserving other keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnel-'));
    const file = join(dir, 'opencode', 'service.json');
    mkdirSync(join(dir, 'opencode'), { recursive: true });
    writeFileSync(file, JSON.stringify({ port: 49374, password: 'unused', cors: ['https://a'] }));
    const next = writeServiceRemote(file, true);
    const written = JSON.parse(readFileSync(file, 'utf8'));
    assert.equal(typeof (written.remote as { route?: unknown }).route, 'string');
    assert.match((written.remote as { route: string }).route, /^[0-9a-f]{16}$/);
    assert.equal(written.port, 49374);
    assert.deepEqual(written.cors, ['https://a']);
    assert.equal(serviceRoute(next), (written.remote as { route: string }).route);
  });

  it('removes the remote key when disabled and tolerates a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnel-'));
    const file = join(dir, 'service.json');
    assert.deepEqual(writeServiceRemote(file, false), {});
    writeServiceRemote(file, true, { route: 'abc' });
    const disabled = writeServiceRemote(file, false);
    assert.equal(serviceRoute(disabled), undefined);
    assert.equal(serviceRoute(undefined), undefined);
  });

  it('keeps a caller-provided route', () => {
    const dir = mkdtempSync(join(tmpdir(), 'tunnel-'));
    const file = join(dir, 'service.json');
    assert.equal(serviceRoute(writeServiceRemote(file, true, { route: '0123456789abcdef' })), '0123456789abcdef');
  });
});

describe('service status parsing', () => {
  it('reads the URL `opencode service status` prints', () => {
    assert.equal(parseServiceStatus('http://127.0.0.1:49374\n'), 'http://127.0.0.1:49374');
    assert.equal(parseServiceStatus('\n  http://127.0.0.1:4/  \n'), 'http://127.0.0.1:4');
    assert.equal(parseServiceStatus(''), undefined);
    assert.equal(parseServiceStatus('not running'), undefined);
  });
});

describe('applyServiceRemote', () => {
  it('sets the key and restarts a running service', async () => {
    const calls: string[] = [];
    const result = await applyServiceRemote('/cli', true, {
      run: async (_cli, args) => {
        calls.push(args.join(' '));
        return { code: 0, stdout: args[1] === 'status' ? 'http://127.0.0.1:49374' : '', stderr: '' };
      },
    });
    assert.deepEqual(result, { changed: true });
    assert.deepEqual(calls, ['service status', 'service set remote true', 'service restart']);
  });

  it('does not restart a service that is not running', async () => {
    const calls: string[] = [];
    await applyServiceRemote('/cli', true, {
      run: async (_cli, args) => {
        calls.push(args.join(' '));
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    assert.deepEqual(calls, ['service status', 'service set remote true']);
  });

  it('reports the CLI error instead of pretending', async () => {
    const result = await applyServiceRemote('/cli', true, {
      run: async (_cli, args) => ({ code: 1, stdout: '', stderr: args[1] === 'set' ? 'Remote must be true or false\n' : '' }),
    });
    assert.deepEqual(result, { changed: false, detail: 'Remote must be true or false' });
  });
});

describe('TunnelService', () => {
  it('adopts a tunnel the server already advertises without touching the CLI', async () => {
    const remote = 'https://0123456789abcdef.fixturetunnel.opentunnel.xyz';
    const { deps, states, calls } = fakeDeps({
      remote,
      runCli: async (_cli, args) => {
        calls.push(`run ${args.join(' ')}`);
        if (args[1] === 'status') return { code: 0, stdout: 'http://127.0.0.1:49374', stderr: '' };
        return { code: 0, stdout: '', stderr: '' };
      },
    });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.start();
    assert.equal(states.at(-1)?.status, 'on');
    assert.equal(states.at(-1)?.url, remote);
    assert.equal(calls.some((call) => call.startsWith('run') || call.startsWith('restart-server')), false);
    const payload = JSON.parse(states.at(-1)!.qrPayload!);
    assert.deepEqual(payload.urls, [remote]);
    assert.equal(typeof payload.code, 'string');
    assert.deepEqual(states.at(-1)?.devices ?? [], []);
    assert.ok(states.at(-1)!.qrSvg!.startsWith('<svg '));
    assert.ok(states.at(-1)!.expiresAt! - 1_000_000 > 0);
    await service.dispose();
  });

  it('enables remote access through the CLI, waits for the tunnel, and stops it again', async () => {
    const { deps, states, calls } = fakeDeps({ remote: undefined });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.start();
    assert.ok(calls.includes('run service set remote true'), calls.join(', '));
    assert.ok(calls.includes('run service restart'), calls.join(', '));
    assert.equal(states.at(-1)?.status, 'on');
    assert.equal(states.at(-1)?.url, 'https://route0123456789ab.host012345.opentunnel.xyz');
    await service.stop();
    assert.equal(states.at(-1)?.status, 'off');
    assert.ok(calls.includes('run service set remote false'), calls.join(', '));
    await service.dispose();
  });

  it('keeps a tunnel the desktop turned on instead of switching another owner’s server off', async () => {
    const remote = 'https://0123456789abcdef.fixturetunnel.opentunnel.xyz';
    const { deps, states, calls } = fakeDeps({ remote });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.start();
    await service.stop();
    assert.equal(states.at(-1)?.status, 'off');
    assert.match(states.at(-1)?.message ?? '', /already on/);
    assert.equal(calls.some((call) => call.startsWith('run service set')), false);
    await service.dispose();
  });

  it('reports an error (never a half-on state) when the CLI refuses', async () => {
    const { deps, states } = fakeDeps({
      remote: undefined,
      runCli: async (_cli, args) => {
        if (args[1] === 'set') return { code: 1, stdout: '', stderr: 'Blocked by configuration policy: remote access is turned off\n' };
        return { code: 0, stdout: 'http://127.0.0.1:49374', stderr: '' };
      },
    });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.start();
    assert.equal(states.at(-1)?.status, 'error');
    assert.match(states.at(-1)?.message ?? '', /Blocked by configuration policy/);
    await service.dispose();
  });

  it('times out with the CLI’s guidance when the tunnel never appears', async () => {
    const { deps, states } = fakeDeps({
      remote: undefined,
      runCli: async (_cli, args) => ({ code: 0, stdout: args[1] === 'status' ? 'http://127.0.0.1:49374' : '', stderr: '' }),
    });
    const service = new TunnelService(deps, { readyPollMs: 1, readyTimeoutMs: 5 });
    await service.start();
    assert.equal(states.at(-1)?.status, 'error');
    assert.match(states.at(-1)?.message ?? '', /Timed out waiting for the remote tunnel/);
    await service.dispose();
  });

  it('refreshes the pairing code before it expires', async () => {
    const remote = 'https://r.h.opentunnel.xyz';
    const { deps, states } = fakeDeps({ remote });
    // A code the server says is nearly over: the refresh must happen (real timers here, 40 ms).
    const request = deps.request;
    deps.request = async <T>(method: 'GET' | 'POST', path: string) => {
      const value = await request<T>(method, path);
      if (path === '/api/pair') return { ...(value as unknown as object), expires_in: 0.04 } as unknown as T;
      return value;
    };
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.start();
    const first = states.at(-1)!.qrPayload;
    await new Promise((resolve) => setTimeout(resolve, 120));
    const payloads = states.map((state) => state.qrPayload).filter(Boolean);
    assert.ok(payloads.length >= 2, 'expected a refreshed code');
    assert.notEqual(payloads.at(-1), first);
    assert.equal(JSON.parse(payloads.at(-1)!).urls[0], remote);
    assert.equal(PAIRING_CODE_TTL_MS, 300_000);
    await service.dispose();
  });

  it('status adopts a tunnel advertised while the host was not looking', async () => {
    const remote = 'https://r.h.opentunnel.xyz';
    const { deps, states } = fakeDeps({ remote });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.status();
    assert.equal(states.at(-1)?.status, 'on');
    assert.deepEqual(JSON.parse(states.at(-1)!.qrPayload!).urls, [remote]);
    await service.dispose();
  });

  it('status is off when the server advertises no https URL', async () => {
    const { deps, states } = fakeDeps({ remote: undefined });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.status();
    assert.equal(states.at(-1)?.status, 'off');
    await service.dispose();
  });

  it('a second start while on only republishes', async () => {
    const remote = 'https://r.h.opentunnel.xyz';
    const { deps, states } = fakeDeps({ remote });
    const service = new TunnelService(deps, { readyPollMs: 1 });
    await service.start();
    const pairs = states.length;
    await service.start();
    assert.equal(states.at(-1)?.status, 'on');
    assert.equal(states.length, pairs + 1);
    await service.dispose();
  });

  it('hostname helper for logs', () => {
    assert.equal(tunnelHost('https://r.h.opentunnel.xyz'), 'r.h.opentunnel.xyz');
    assert.equal(tunnelHost('garbage'), 'garbage');
  });
});

