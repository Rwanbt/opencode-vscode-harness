import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { autoAcceptFor, cycleAutoAccept, parseAutoAccept, setAutoAccept } from './prefs';

describe('auto-accept preference (§6.2, §9.6)', () => {
  it('uses the project override, then the default', () => {
    const map = setAutoAccept({}, '/work/project/', 'always');
    assert.equal(autoAcceptFor(map, '/work/project', 'reject'), 'always');
    assert.equal(autoAcceptFor(map, '/work/other', 'once'), 'once');
    assert.equal(autoAcceptFor({}, '/x'), 'reject');
  });

  it('clears an override and rejects garbage', () => {
    const map = setAutoAccept(parseAutoAccept({ '/a': 'once', '/b': 'nope', '/c': 3 }), '/a', undefined);
    assert.deepEqual(map, {});
    assert.deepEqual(parseAutoAccept('nope'), {});
    assert.deepEqual(parseAutoAccept(['x']), {});
  });

  it('cycles reject → once → always → cleared', () => {
    assert.equal(cycleAutoAccept('reject'), 'once');
    assert.equal(cycleAutoAccept('once'), 'always');
    assert.equal(cycleAutoAccept('always'), undefined);
  });
});
