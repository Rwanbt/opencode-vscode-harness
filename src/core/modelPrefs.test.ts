import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  DEFAULT_VARIANT,
  FAVORITE_LIMIT,
  RECENT_LIMIT,
  SIX_MONTHS_MS,
  emptyModelState,
  isFreeModel,
  isLatestModel,
  isModelVisible,
  modelKey,
  nextVariant,
  parseModelState,
  pushRecent,
  setVariant,
  setVisibility,
  sortVariants,
  toggleFavorite,
  variantOf,
  visibleModelKeys,
} from './modelPrefs';
import { buildModelOptions, modelPrefsMessage } from './modelCatalog';
import type { ModelInfo } from './types';

const NOW = Date.UTC(2026, 11, 10);
const DAY = 24 * 60 * 60 * 1000;

function model(overrides: Partial<ModelInfo> & { id: string; providerID: string }): ModelInfo {
  return { modelID: overrides.id, name: overrides.id, ...overrides } as ModelInfo;
}

describe('model visibility rule (§2.5)', () => {
  const opus = model({ id: 'claude-opus-4', providerID: 'anthropic', family: 'claude-opus', time: { released: NOW - 10 * DAY } });
  const sonnet = model({ id: 'claude-sonnet-4-5', providerID: 'anthropic', family: 'claude-sonnet', time: { released: NOW - 20 * DAY } });
  const sonnetOld = model({ id: 'claude-sonnet-4', providerID: 'anthropic', family: 'claude-sonnet', time: { released: NOW - 200 * DAY } });
  const sonnetAncient = model({ id: 'claude-sonnet-3', providerID: 'anthropic', family: 'claude-sonnet', time: { released: NOW - 400 * DAY } });
  const free = model({ id: 'free-model', providerID: 'opencode', family: 'free-model', cost: [{ input: 0, output: 0 }], time: { released: NOW - 400 * DAY } });
  const undated = model({ id: 'mystery', providerID: 'local' });
  const catalog = [opus, sonnet, sonnetOld, sonnetAncient, free, undated];

  it('shows a model with no release date, and any free model', () => {
    assert.equal(isModelVisible(undated, emptyModelState(), catalog, NOW), true);
    assert.equal(isModelVisible(free, emptyModelState(), catalog, NOW), true);
    assert.equal(isFreeModel(free), true);
    assert.equal(isFreeModel(opus), false);
  });

  it('keeps the newest of a family and hides older siblings', () => {
    const state = emptyModelState();
    assert.equal(isModelVisible(sonnet, state, catalog, NOW), true);
    assert.equal(isModelVisible(sonnetOld, state, catalog, NOW), false);
    assert.equal(isModelVisible(opus, state, catalog, NOW), true);
  });

  it('drops a family whose newest member is older than six months', () => {
    const old = model({ id: 'ancient', providerID: 'anthropic', family: 'ancient', time: { released: NOW - SIX_MONTHS_MS - DAY } });
    const recent = model({ id: 'recent', providerID: 'anthropic', family: 'ancient', time: { released: NOW - SIX_MONTHS_MS + DAY } });
    assert.equal(isModelVisible(old, emptyModelState(), [old, recent], NOW), false);
    assert.equal(isModelVisible(recent, emptyModelState(), [old, recent], NOW), true);
  });

  it('lets an explicit show/hide entry win over every other rule', () => {
    let state = setVisibility(emptyModelState(), [{ providerID: 'anthropic', modelID: 'claude-sonnet-4', visible: true }]);
    assert.equal(isModelVisible(sonnetOld, state, catalog, NOW), true);
    state = setVisibility(state, [{ providerID: 'anthropic', modelID: 'claude-sonnet-4-5', visible: false }]);
    assert.equal(isModelVisible(sonnet, state, catalog, NOW), false);
    const keys = visibleModelKeys(catalog, state, NOW);
    assert.ok(keys.has('anthropic/claude-sonnet-4'));
    assert.ok(!keys.has('anthropic/claude-sonnet-4-5'));
  });

  it('marks the newest of each family as latest, whatever its visibility', () => {
    assert.equal(isLatestModel(sonnet, catalog, NOW), true);
    assert.equal(isLatestModel(sonnetOld, catalog, NOW), false);
    const hiddenLatest = setVisibility(emptyModelState(), [{ providerID: 'anthropic', modelID: sonnet.id, visible: false }]);
    assert.equal(isModelVisible(sonnet, hiddenLatest, catalog, NOW), false);
    assert.equal(isLatestModel(sonnet, catalog, NOW), true, 'the badge keeps the family order');
  });

  it('groups per provider: two providers can each have a "newest sonnet"', () => {
    const gateway = model({ id: 'claude-sonnet-4-5', providerID: 'opencode', family: 'claude-sonnet', time: { released: NOW - 30 * DAY } });
    const keys = visibleModelKeys([sonnet, gateway], emptyModelState(), NOW);
    assert.equal(keys.size, 2);
  });

  it('accepts seconds as well as milliseconds in time.released', () => {
    const seconds = model({ id: 's', providerID: 'p', family: 's', time: { released: Math.round((NOW - DAY) / 1000) } });
    assert.equal(isModelVisible(seconds, emptyModelState(), [seconds], NOW), true);
  });
});

describe('favorites and recent (§2.5, §9.6)', () => {
  it('toggles a favorite, newest first, without duplicating it', () => {
    const ref = { providerID: 'anthropic', modelID: 'claude' };
    let state = toggleFavorite(emptyModelState(), ref);
    assert.deepEqual(state.favorite, [ref]);
    state = toggleFavorite(state, { providerID: 'openai', modelID: 'gpt' });
    assert.deepEqual(state.favorite, [{ providerID: 'openai', modelID: 'gpt' }, ref]);
    state = toggleFavorite(state, ref);
    assert.deepEqual(state.favorite, [{ providerID: 'openai', modelID: 'gpt' }], 'toggling twice removes it');
    state = toggleFavorite(state, ref);
    assert.deepEqual(state.favorite, [ref, { providerID: 'openai', modelID: 'gpt' }], 're-favoriting puts it first');
  });

  it('caps favorites and keeps them through a visibility write', () => {
    let state = emptyModelState();
    for (let index = 0; index < FAVORITE_LIMIT + 5; index += 1) {
      state = toggleFavorite(state, { providerID: 'p', modelID: `m${index}` });
    }
    assert.equal(state.favorite.length, FAVORITE_LIMIT);
    state = setVisibility(state, [{ providerID: 'p', modelID: `m${FAVORITE_LIMIT + 4}`, visible: true }]);
    assert.equal(state.user[0].favorite, true, 'the favorite flag survives a visibility write');
  });

  it('keeps recent unique and at most RECENT_LIMIT entries', () => {
    let state = emptyModelState();
    for (let index = 0; index < RECENT_LIMIT + 3; index += 1) {
      state = pushRecent(state, { providerID: 'p', modelID: `m${index}` });
    }
    assert.equal(state.recent.length, RECENT_LIMIT);
    assert.equal(state.recent[0].modelID, `m${RECENT_LIMIT + 2}`);
    state = pushRecent(state, { providerID: 'p', modelID: 'm3' });
    assert.equal(state.recent.length, RECENT_LIMIT, 're-selecting moves, never duplicates');
    assert.equal(state.recent[0].modelID, 'm3');
  });

  it('round-trips through globalState JSON and rejects garbage', () => {
    const original = toggleFavorite(pushRecent(emptyModelState(), { providerID: 'p', modelID: 'm' }), { providerID: 'p', modelID: 'm' });
    const restored = parseModelState(JSON.parse(JSON.stringify(original)));
    assert.deepEqual(restored, original);
    assert.deepEqual(parseModelState(undefined), emptyModelState());
    assert.deepEqual(parseModelState('nope'), emptyModelState());
    assert.deepEqual(parseModelState({ favorite: [{ providerID: 1 }, null] }).favorite, []);
    const deduped = parseModelState({ recent: [{ providerID: 'p', modelID: 'm' }, { providerID: 'p', modelID: 'm' }] });
    assert.equal(deduped.recent.length, 1);
  });

  it('builds the model-prefs payload with the variants map', () => {
    let state = setVariant(emptyModelState(), { providerID: 'opencode-go', modelID: 'x' }, 'high');
    state = setVisibility(state, [{ providerID: 'opencode-go', modelID: 'x', visible: false }]);
    const message = modelPrefsMessage(state);
    assert.deepEqual(message.visibility, { 'opencode-go/x': 'hide' });
    assert.deepEqual(message.variants, { 'opencode-go/x': 'high' });
    const cleared = modelPrefsMessage(setVariant(state, { providerID: 'opencode-go', modelID: 'x' }, DEFAULT_VARIANT));
    assert.deepEqual(cleared.variants, {});
    assert.equal(variantOf(setVariant(state, { providerID: 'opencode-go', modelID: 'x' }, DEFAULT_VARIANT), { providerID: 'opencode-go', modelID: 'x' }), undefined);
  });
});

describe('variant ordering (§2.4)', () => {
  it('orders by EFFORT_ORDER then alphabetically', () => {
    assert.deepEqual(sortVariants(['max', 'high', 'fast', 'minimal', 'none', 'xhigh', 'medium', 'low', 'thinking']), [
      'none',
      'thinking',
      'minimal',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
      'fast',
    ]);
    assert.deepEqual(sortVariants([{ id: 'b' }, { id: 'a' }]), ['a', 'b']);
    assert.deepEqual(sortVariants([]), []);
  });

  it('cycles Default → first → … → last → Default and back', () => {
    const variants = ['medium', 'low', 'high'];
    assert.equal(nextVariant(variants, undefined), 'low');
    assert.equal(nextVariant(variants, 'low'), 'medium');
    assert.equal(nextVariant(variants, 'medium'), 'high');
    assert.equal(nextVariant(variants, 'high'), undefined, 'wraps to Default');
    assert.equal(nextVariant(variants, undefined, { reverse: true }), 'high');
    assert.equal(nextVariant(variants, 'high', { reverse: true }), 'medium');
    assert.equal(nextVariant(variants, 'unknown'), 'low');
    assert.equal(nextVariant([], 'low'), undefined);
  });
});

describe('models message rows (§9.4)', () => {
  const variants = [{ id: 'high' }, { id: 'minimal' }, { id: 'low' }];

  it('carries variants, free, latest, release date, family, modalities and cost', () => {
    const catalog = [
      { providerID: 'opencode', modelID: 'free-a', releaseDate: NOW - DAY, family: 'free', cost: [{ input: 0, output: 0 }] },
      { providerID: 'opencode', modelID: 'free-b', releaseDate: NOW - 2 * DAY, family: 'free', cost: [{ input: 0, output: 0 }] },
    ];
    const rows = buildModelOptions(
      [
        {
          providerID: 'opencode',
          modelID: 'free-a',
          name: 'Free A',
          providerName: 'OpenCode',
          contextLimit: 200000,
          variants,
          cost: [{ input: 0, output: 0, cache: { read: 0 } }],
          releaseDate: NOW - DAY,
          family: 'free',
          inputModalities: ['text', 'image', 'pdf'],
        },
      ],
      catalog,
      NOW,
    );
    assert.equal(rows.length, 1);
    const row = rows[0];
    assert.deepEqual(row.variants, ['minimal', 'low', 'high']);
    assert.equal(row.free, true);
    assert.equal(row.latest, true);
    assert.equal(row.releaseDate, NOW - DAY);
    assert.equal(row.family, 'free');
    assert.deepEqual(row.inputModalities, ['text', 'image', 'pdf']);
    assert.deepEqual(row.cost, [{ input: 0, output: 0, cache: { read: 0, write: 0 } }]);
    assert.equal(row.contextLimit, 200000);
    assert.equal(row.providerName, 'OpenCode');
  });

  it('marks only the newest of a family as latest and defaults missing fields', () => {
    const rows = buildModelOptions(
      [
        { providerID: 'p', modelID: 'old', name: 'Old', releaseDate: NOW - 40 * DAY, family: 'f' },
        { providerID: 'p', modelID: 'new', name: 'New', releaseDate: NOW - 2 * DAY, family: 'f' },
        { providerID: 'p', modelID: 'undated', name: 'Undated' },
      ],
      [
        { providerID: 'p', modelID: 'old', releaseDate: NOW - 40 * DAY, family: 'f' },
        { providerID: 'p', modelID: 'new', releaseDate: NOW - 2 * DAY, family: 'f' },
      ],
      NOW,
    );
    assert.deepEqual(
      rows.map((row) => [row.modelID, row.latest, row.free, row.releaseDate]),
      [
        ['old', false, false, NOW - 40 * DAY],
        ['new', true, false, NOW - 2 * DAY],
        ['undated', false, false, null],
      ],
    );
    assert.deepEqual(rows[2].variants, []);
    assert.deepEqual(rows[2].inputModalities, []);
  });

  it('keys a model by provider and id', () => {
    assert.equal(modelKey({ providerID: 'opencode-go', modelID: 'x' }), 'opencode-go/x');
  });
});
