import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { findServiceByPort, listeningPortOf, portFromArgs, spawnDirectory } from './processScan';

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
});
