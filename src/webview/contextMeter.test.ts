import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { contextMeter } from './contextMeter';

describe('context total meter', () => {
  it('adds the three segment widths to the measured occupancy, not the breakdown sum', () => {
    const meter = contextMeter({ tokens: 80, limit: 200, breakdown: { system: 6, tools: 3, messages: 3 } });
    assert.equal(meter.fraction, 0.4);
    assert.deepEqual(meter.segments, [
      { kind: 'system', width: 20 }, { kind: 'tools', width: 10 }, { kind: 'messages', width: 10 },
    ]);
  });

  it('uses one neutral segment on older servers without raw data', () => {
    assert.deepEqual(contextMeter(undefined, { tokens: 40, limit: 200 }).segments, [{ kind: 'total', width: 20 }]);
  });

  it('distinguishes known empty, unavailable and over-capacity readings', () => {
    assert.equal(contextMeter({ tokens: 0, limit: 200 }, { tokens: 50 }).fraction, 0);
    assert.equal(contextMeter({ limit: 200 }).fraction, undefined);
    assert.equal(contextMeter({ tokens: 50, limit: 0 }).fraction, undefined);
    const over = contextMeter({ tokens: 220, limit: 200, breakdown: { system: 0, tools: 2, messages: 8 } });
    assert.equal(over.tokens, 220);
    assert.equal(over.fraction, 1);
    assert.deepEqual(over.segments, [{ kind: 'tools', width: 20 }, { kind: 'messages', width: 80 }]);
  });

  it('uses fallback values if the detailed data contains invalid figures', () => {
    const meter = contextMeter({ tokens: NaN, limit: -1 }, { tokens: 50, limit: 200 });
    assert.equal(meter.fraction, 0.25);
  });
});
