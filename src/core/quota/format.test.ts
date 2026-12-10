import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { pct, toIso, windowLabel, worstPercent } from './format';
import {
  mapAnthropicUsage,
  mapCodexUsage,
  mapCopilotUser,
  mapMinimaxRemains,
  mapMoonshotBalance,
  mapOpencodeUsage,
  mapOpenrouterKey,
  mapZaiLimit,
} from './map';
import * as F from './fixtures';

describe('format helpers', () => {
  it('rounds and clamps a percentage, and refuses non-numbers', () => {
    assert.equal(pct(13.4), 13);
    assert.equal(pct(13.5), 14);
    assert.equal(pct(118), 100);
    assert.equal(pct(-2), 0);
    assert.equal(pct(Number.NaN), null);
    assert.equal(pct('42'), null);
    assert.equal(pct(undefined), null);
  });

  it('accepts Unix seconds, milliseconds, ISO strings and Dates', () => {
    assert.equal(toIso(1797335210), new Date(1797335210000).toISOString());
    assert.equal(toIso(1797335210000), new Date(1797335210000).toISOString());
    assert.equal(toIso('2026-12-10T14:00:00.000Z'), '2026-12-10T14:00:00.000Z');
    assert.equal(toIso('2026-12-10T14:00:00+00:00'), '2026-12-10T14:00:00.000Z');
    assert.equal(toIso(new Date(1797335210000)), new Date(1797335210000).toISOString());
    assert.equal(toIso('not a date'), null);
    assert.equal(toIso(null), null);
    assert.equal(toIso(0), null);
  });

  it('labels a window from its length in seconds', () => {
    assert.equal(windowLabel(604800), 'Week');
    assert.equal(windowLabel(18000), '5 h window');
    assert.equal(windowLabel(86400), '1 d window');
    assert.equal(windowLabel(3600), '1 h window');
    assert.equal(windowLabel(600), '10 min window');
    assert.equal(windowLabel(0, 'fallback'), 'fallback');
    assert.equal(windowLabel('x', 'fallback'), 'fallback');
  });

  it('reports the worst window of a card', () => {
    assert.equal(worstPercent({ windows: [{ usedPct: 12 }, { usedPct: 82 }, { usedPct: null as any }] }), 82);
    assert.equal(worstPercent({ windows: [] }), null);
    assert.equal(worstPercent(null), null);
  });
});

describe('mapOpencodeUsage', () => {
  it('keeps the three windows, their keys and reset times', () => {
    const mapped = mapOpencodeUsage(F.OPENCODE_USAGE);
    assert.equal(mapped.plan, 'Go');
    assert.deepEqual(mapped.windows.map((w) => w.label), ['Rolling window', 'Week', 'Month']);
    assert.deepEqual(mapped.windows.map((w) => w.key), ['rolling', 'weekly', 'monthly']);
    assert.deepEqual(mapped.windows.map((w) => w.usedPct), [13, 5, 2]);
    assert.equal(mapped.windows[0].resetsAt, '2026-11-08T18:44:31.000Z');
  });

  it('clamps percentages, converts second timestamps and skips absent windows', () => {
    const mapped = mapOpencodeUsage(F.OPENCODE_USAGE_NO_WEEK);
    assert.deepEqual(mapped.windows.map((w) => w.usedPct), [42, 100]);
    assert.equal(mapped.windows[0].resetsAt, new Date(1794170891000).toISOString());
    assert.equal(mapped.windows[1].resetsAt, null);
  });

  it('answers an empty window list for an empty payload', () => {
    assert.deepEqual(mapOpencodeUsage({}), { windows: [], plan: 'Go' });
    assert.deepEqual(mapOpencodeUsage(null), { windows: [], plan: 'Go' });
  });
});

describe('mapCodexUsage', () => {
  it('reports consumption and labels the windows from their length', () => {
    const mapped = mapCodexUsage(F.CODEX_USAGE);
    assert.equal(mapped.plan, 'plus');
    assert.deepEqual(mapped.windows.map((w) => w.label), ['5 h window', 'Week']);
    assert.deepEqual(mapped.windows.map((w) => w.usedPct), [23, 56]);
    assert.deepEqual(mapped.windows.map((w) => w.key), ['short', 'weekly']);
    assert.deepEqual(mapped.windows[0].params, { count: 5 });
    assert.equal(mapped.windows[1].params, undefined);
    assert.equal(mapped.windows[1].resetsAt, new Date(1797335210000).toISOString());
  });

  it('handles a rolling-day window and a missing secondary window', () => {
    const mapped = mapCodexUsage(F.CODEX_USAGE_ROLLING_DAY);
    assert.equal(mapped.plan, 'pro');
    assert.deepEqual(mapped.windows.map((w) => [w.label, w.usedPct, w.key]), [['1 d window', 4, 'short']]);
  });

  it('answers no window for an empty payload', () => {
    assert.deepEqual(mapCodexUsage({}), { windows: [], plan: null });
  });
});

describe('mapAnthropicUsage', () => {
  it('maps the five-hour and seven-day utilization', () => {
    const mapped = mapAnthropicUsage(F.ANTHROPIC_USAGE);
    assert.equal(mapped.plan, null);
    assert.deepEqual(mapped.windows.map((w) => [w.label, w.key, w.usedPct]), [
      ['5 h window', 'fiveHour', 7],
      ['Week', 'weekly', 82],
    ]);
    assert.equal(mapped.windows[1].resetsAt, '2026-12-16T09:00:00.000Z');
  });

  it('clamps and survives a missing five-hour window', () => {
    const mapped = mapAnthropicUsage(F.ANTHROPIC_USAGE_ONLY_WEEK);
    assert.deepEqual(mapped.windows.map((w) => [w.key, w.usedPct]), [['weekly', 100]]);
  });
});

describe('mapCopilotUser', () => {
  it('turns percent_remaining into a used percentage for the known snapshots only', () => {
    const mapped = mapCopilotUser(F.COPILOT_USER);
    assert.equal(mapped.plan, 'individual');
    assert.deepEqual(mapped.windows.map((w) => [w.label, w.usedPct]), [
      ['Chat', 40],
      ['Completions', 0],
      ['Premium', 88],
    ]);
    assert.equal(mapped.windows[0].resetsAt, '2026-12-17T00:00:00.000Z');
  });
});

describe('mapZaiLimit', () => {
  it('maps used/total limits and skips a zero total', () => {
    const mapped = mapZaiLimit(F.ZAI_LIMIT_OK);
    assert.deepEqual(mapped.windows.map((w) => [w.label, w.usedPct]), [
      ['Hourly', 10],
      ['Weekly', 20],
    ]);
  });

  it('turns success:false into the vendor reason', () => {
    const mapped = mapZaiLimit(F.ZAI_LIMIT_NO_PLAN);
    assert.deepEqual(mapped.windows, []);
    assert.equal(mapped.reason, 'No coding plan on this account');
  });

  it('accepts a single object in data', () => {
    assert.deepEqual(mapZaiLimit(F.ZAI_LIMIT_SINGLE_OBJECT).windows.map((w) => w.usedPct), [50]);
  });
});

describe('mapMinimaxRemains', () => {
  it('maps the interval and weekly counters, with the model as plan', () => {
    const mapped = mapMinimaxRemains(F.MINIMAX_REMAINS);
    assert.equal(mapped.plan, 'MiniMax-M2');
    assert.deepEqual(mapped.windows.map((w) => [w.key, w.usedPct]), [
      ['interval', 25],
      ['weekly', 25],
    ]);
    assert.equal(mapped.windows[0].resetsAt, new Date(1796908922000).toISOString());
  });

  it('reports the vendor status message when no plan is active', () => {
    const mapped = mapMinimaxRemains(F.MINIMAX_NO_PLAN);
    assert.equal(mapped.reason, 'no active coding plan');
    assert.deepEqual(mapped.windows, []);
  });
});

describe('mapOpenrouterKey', () => {
  it('reports usage against the key limit, without a reset time', () => {
    const mapped = mapOpenrouterKey(F.OPENROUTER_KEY);
    assert.deepEqual(mapped.windows.map((w) => [w.label, w.usedPct, w.resetsAt]), [['Credit', 25, null]]);
  });

  it('reports no window for an unlimited key', () => {
    assert.deepEqual(mapOpenrouterKey(F.OPENROUTER_KEY_UNLIMITED).windows, []);
  });
});

describe('mapMoonshotBalance', () => {
  it('reports a balance as a reason, never a percentage', () => {
    const mapped = mapMoonshotBalance(F.MOONSHOT_BALANCE);
    assert.deepEqual(mapped.windows, []);
    assert.equal(mapped.reason, 'Balance: ¥12.35');
  });

  it('explains a missing balance', () => {
    assert.equal(mapMoonshotBalance(F.MOONSHOT_NO_BALANCE).reason, 'Moonshot returned no balance');
  });
});
