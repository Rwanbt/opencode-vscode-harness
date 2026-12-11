import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findServiceByPort, listeningPortOf, portFromArgs, spawnDirectory } from './processScan';
import { parseServerBanner } from './serverBanner';

describe('server manager helpers', () => {
  it('uses a directory we own for spawned servers, never the workspace', () => {
    const env = { XDG_DATA_HOME: join(tmpdir(), 'data'), HOME: join(tmpdir(), 'home') };
    assert.equal(spawnDirectory(env), join(env.XDG_DATA_HOME, 'opencode-harness', 'server'));
    assert.equal(spawnDirectory({ HOME: env.HOME }), join(env.HOME, '.local', 'share', 'opencode-harness', 'server'));
  });

  it('reads --port out of a serve argv', () => {
    assert.equal(portFromArgs('/x/opencode-cli serve --hostname 127.0.0.1 --port 0'), 0);
    assert.equal(portFromArgs('/x/opencode-cli serve --hostname 127.0.0.1 --port 49374'), 49374);
    assert.equal(portFromArgs('/x/opencode-cli serve --service'), undefined);
    assert.equal(portFromArgs('/x/opencode-cli serve --port abc'), undefined);
  });

  it('finds no listener on an unused port', () => {
    // Nothing listens on port 1 (privileged, unused) for this user.
    assert.deepEqual(findServiceByPort(1), undefined);
    assert.equal(listeningPortOf(process.pid), undefined);
  });

  it('reads the url of a banner that does not publish the password', () => {
    // 2.5.x honours OPENCODE_PASSWORD and never prints it, so the password we
    // passed in the environment is the only one that can be used.
    assert.deepEqual(parseServerBanner('server listening on http://127.0.0.1:63745\n', 'env-secret'), {
      url: 'http://127.0.0.1:63745',
      password: 'env-secret',
    });
  });

  it('prefers the password the server publishes', () => {
    const banner = 'server listening on http://127.0.0.1:49171\nserver password 1ZqSecret\n';
    assert.deepEqual(parseServerBanner(banner, 'env-secret'), {
      url: 'http://127.0.0.1:49171',
      password: '1ZqSecret',
    });
  });

  it('tolerates noise and a trailing slash in the banner', () => {
    const banner = 'booting\nserver listening on http://127.0.0.1:49374/\nready\n';
    assert.equal(parseServerBanner(banner, 'x')?.url, 'http://127.0.0.1:49374');
    assert.equal(parseServerBanner('', 'x'), undefined);
    assert.equal(parseServerBanner('server password only\n', 'x'), undefined);
  });
});
