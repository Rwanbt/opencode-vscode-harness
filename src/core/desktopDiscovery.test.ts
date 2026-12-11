import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  buildDeepLink,
  compareVersions,
  decodeBase64Url,
  desktopAppCandidates,
  discoverService,
  encodeBase64Url,
  findDesktopClis,
  isProcessAlive,
  isServiceProcess,
  listServerProcesses,
  parseServiceConfig,
  parseServiceState,
  readServiceConfig,
  readServiceState,
  serviceConfigPath,
  serviceStateCandidates,
  serviceStatePath,
  versionFromDirName,
} from './desktopDiscovery';
import { expandPath } from './paths';

describe('service.json parsing', () => {
  const valid = { id: 'c5a32b92', version: '2.4.6', url: 'http://127.0.0.1:49374', pid: 3629847, password: 'abc_-' };

  it('accepts the real desktop payload', () => {
    const state = parseServiceState(JSON.stringify(valid));
    assert.equal(state?.url, 'http://127.0.0.1:49374');
    assert.equal(state?.pid, 3629847);
    assert.equal(state?.password, 'abc_-');
    assert.equal(state?.version, '2.4.6');
  });

  it('strips a trailing slash from the URL', () => {
    assert.equal(parseServiceState(JSON.stringify({ ...valid, url: 'http://127.0.0.1:49374/' }))?.url, 'http://127.0.0.1:49374');
  });

  it('rejects malformed payloads instead of throwing', () => {
    const cases = ['', 'not json', '[]', '{}', JSON.stringify({ ...valid, url: '' }), JSON.stringify({ ...valid, pid: 'x' }), JSON.stringify({ ...valid, password: '' }), JSON.stringify({ ...valid, version: '' })];
    for (const raw of cases) {
      assert.equal(parseServiceState(raw), undefined, `expected reject for ${raw}`);
    }
  });

  it('rejects a registration without a version or a password (Health schema)', () => {
    for (const drop of ['version', 'password', 'pid'] as const) {
      const { [drop]: _omitted, ...rest } = valid;
      assert.equal(parseServiceState(JSON.stringify(rest)), undefined, `expected reject without ${drop}`);
    }
  });

  it('reads from disk and tolerates a missing file', () => {
    const dir = mkdtempSync(join(tmpdir(), 'oc-state-'));
    assert.equal(readServiceState(join(dir, 'missing.json')), undefined);
    const path = join(dir, 'service.json');
    writeFileSync(path, JSON.stringify(valid));
    assert.equal(readServiceState(path)?.pid, 3629847);
  });

  it('honours XDG_STATE_HOME', () => {
    const stateHome = join(tmpdir(), 'custom', 'state');
    assert.equal(serviceStatePath({ XDG_STATE_HOME: stateHome }), join(stateHome, 'opencode', 'service.json'));
  });

  it('prefers the CLI state file, then the desktop userData registration', () => {
    const env = { XDG_STATE_HOME: join(tmpdir(), 'custom', 'state'), XDG_CONFIG_HOME: join(tmpdir(), 'custom', 'config') };
    assert.deepEqual(serviceStateCandidates(env), [
      join(env.XDG_STATE_HOME, 'opencode', 'service.json'),
      join(env.XDG_CONFIG_HOME, 'ai.opencode.desktop', 'service.json'),
    ]);
  });

  it('falls back to the desktop registration when the state file is missing', () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-discover-'));
    const env = { XDG_STATE_HOME: join(root, 'state'), XDG_CONFIG_HOME: join(root, 'config') } as NodeJS.ProcessEnv;
    assert.equal(discoverService(env), undefined);
    const desktopFile = join(root, 'config', 'ai.opencode.desktop', 'service.json');
    mkdirSync(join(root, 'config', 'ai.opencode.desktop'), { recursive: true });
    writeFileSync(desktopFile, JSON.stringify(valid));
    assert.equal(discoverService(env)?.source, desktopFile);
    const stateFile = join(root, 'state', 'opencode', 'service.json');
    mkdirSync(join(root, 'state', 'opencode'), { recursive: true });
    writeFileSync(stateFile, JSON.stringify({ ...valid, pid: 42 }));
    assert.equal(discoverService(env)?.pid, 42);
  });
});

describe('service configuration (~/.config/opencode/service.json)', () => {
  it('is a different file from the registration', () => {
    const env = { XDG_STATE_HOME: join(tmpdir(), 'state'), XDG_CONFIG_HOME: join(tmpdir(), 'config') };
    assert.equal(serviceConfigPath(env), join(env.XDG_CONFIG_HOME, 'opencode', 'service.json'));
    assert.notEqual(serviceConfigPath(env), serviceStatePath(env));
  });

  it('extracts the password a client must present', () => {
    const config = parseServiceConfig(JSON.stringify({ password: 'dummy-password', remote: { route: '01234567' }, port: 5000 }));
    assert.equal(config?.password, 'dummy-password');
    assert.equal(config?.port, 5000);
    assert.equal((config as unknown as Record<string, unknown>)?.remote, undefined);
    assert.equal(parseServiceConfig(JSON.stringify({ password: 42 }))?.password, undefined);
    assert.equal(parseServiceConfig('nope'), undefined);
  });

  it('tolerates a missing file', () => {
    assert.equal(readServiceConfig(join(tmpdir(), 'no-such-service.json')), undefined);
  });
});

describe('/proc scanning', () => {
  it('recognises the desktop background service', () => {
    assert.equal(isServiceProcess('/opt/OpenCode/opencode-cli serve --service'), true);
    assert.equal(isServiceProcess('/opt/OpenCode/opencode-cli serve --hostname 127.0.0.1 --port 0'), false);
  });

  it('reports live serve processes on this machine as valid shapes', () => {
    for (const serverProcess of listServerProcesses()) {
      assert.ok(serverProcess.pid > 0);
      assert.match(serverProcess.args, /serve/);
    }
  });

  it('skips itself and non-opencode processes', () => {
    const found = listServerProcesses();
    assert.equal(
      found.some((serverProcess) => serverProcess.pid === process.pid),
      false,
    );
  });
});

describe('process probing', () => {
  it('sees the current process as alive', () => {
    assert.equal(isProcessAlive(process.pid), true);
  });

  it('reports a free PID as dead', () => {
    // PID 2^22+1 is outside any Linux pid_default_max (4194304).
    assert.equal(isProcessAlive(4194305), false);
  });
});

describe('desktop CLI discovery', () => {
  it('lists opencode-cli installs newest first', () => {
    const root = mkdtempSync(join(tmpdir(), 'oc-desktop-'));
    for (const version of ['2.4.5-x64', '2.4.6-x64', '2.10.0-x64']) {
      mkdirSync(join(root, 'cli', version), { recursive: true });
      writeFileSync(join(root, 'cli', version, 'opencode-cli'), '#!/bin/sh\n');
    }
    mkdirSync(join(root, 'cli', 'not-a-version'), { recursive: true });
    const installs = findDesktopClis(root);
    assert.deepEqual(
      installs.map((install) => install.version),
      ['2.10.0', '2.4.6', '2.4.5'],
    );
    assert.equal(installs[0].cliPath, join(root, 'cli', '2.10.0-x64', 'opencode-cli'));
  });

  it('returns an empty list when the app is not installed', () => {
    assert.deepEqual(findDesktopClis(join(tmpdir(), 'definitely-not-here-1234')), []);
  });

  it('parses versions and compares them numerically', () => {
    assert.equal(versionFromDirName('2.4.6-x64'), '2.4.6');
    assert.equal(versionFromDirName('weird'), 'weird');
    assert.ok(compareVersions('2.10.0', '2.9.9') > 0);
    assert.ok(compareVersions('2.4.6', '2.4.6') === 0);
    assert.ok(compareVersions('2', '2.0.1') < 0);
  });

  it('finds launchers that exist on this machine', () => {
    const found = desktopAppCandidates();
    assert.ok(Array.isArray(found));
    for (const candidate of found) {
      assert.equal(typeof candidate, 'string');
    }
  });
});

describe('deep links', () => {
  it('encodes the local server key as base64url("local")', () => {
    assert.equal(buildDeepLink('ses_123', undefined), 'opencode:///server/bG9jYWw/session/ses_123');
  });

  it('encodes a remote server id', () => {
    const link = buildDeepLink('ses_123', 'c5a32b92-d3b2');
    assert.match(link, /^opencode:\/\/\/server\/[A-Za-z0-9_-]+\/session\/ses_123$/);
    assert.equal(decodeBase64Url(link.split('/')[4]), 'c5a32b92-d3b2');
  });

  it('encodes and decodes base64url symmetrically', () => {
    for (const value of ['local', 'a/b+c=d', 'ünïcode']) {
      assert.equal(decodeBase64Url(encodeBase64Url(value)), value);
    }
  });
});

describe('path expansion', () => {
  it('expands a leading tilde', () => {
    assert.equal(expandPath('~/bin/opencode', '/work', '/home/me'), '/home/me/bin/opencode');
    assert.equal(expandPath('~', '/work', '/home/me'), '/home/me');
  });

  it('keeps absolute paths untouched', () => {
    assert.equal(expandPath('/usr/local/bin/opencode', '/work'), '/usr/local/bin/opencode');
  });

  it('resolves relative paths against the workspace', () => {
    assert.equal(expandPath('tools/opencode', '/work'), '/work/tools/opencode');
  });
});
