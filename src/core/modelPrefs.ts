/**
 * Model-picker preferences: the extension-side port of the desktop client's
 * `ModelState` (`opencode.global.dat:model`, docs §2.5) plus the two pure rules
 * the picker hangs off it:
 *
 * - **visibility** (§2.5 `models.tsx: visible`) — explicit `show`/`hide` wins,
 *   otherwise a model is shown when it is the newest of its
 *   `family + isFree` group per provider and not older than six months, or
 *   when it is free, or when its release date is missing;
 * - **variant order** (§2.4 `EFFORT_ORDER`) — `Default` first, then the
 *   known reasoning efforts, then the rest alphabetically.
 *
 * Everything is pure and JSON-serialisable: the caller persists the whole
 * `ModelState` in `context.globalState` under `opencode.modelState`.
 */

import type { ModelInfo } from './types';

/** A model reference as the picker stores it. */
export interface ModelRefKey {
  providerID: string;
  modelID: string;
}

export interface ModelVisibilityEntry extends ModelRefKey {
  visibility: 'show' | 'hide';
  favorite?: boolean;
}

/** Desktop `ModelState` (docs §2.5). */
export interface ModelState {
  user: ModelVisibilityEntry[];
  /** Newest first, unique, ≤ `RECENT_LIMIT`. */
  recent: ModelRefKey[];
  /** Newest first, unique, ≤ `FAVORITE_LIMIT`. */
  favorite: ModelRefKey[];
  /** `"provider/model"` → variant id (`'default'` sentinel allowed). */
  variant: Record<string, string | undefined>;
  speed: Record<string, string | undefined>;
}

/** `RECENT_LIMIT` of the desktop picker. */
export const RECENT_LIMIT = 5;
/**
 * Desktops keep favorites unbounded in practice; the plan (§9.6) caps them at
 * 50 so `globalState` cannot grow without bound.
 */
export const FAVORITE_LIMIT = 50;

/** `sixMonths` of `models.tsx`: 6 × 30.436875 days. */
export const SIX_MONTHS_MS = Math.round(6 * 30.436875 * 24 * 60 * 60 * 1000);

/** `EFFORT_ORDER` of `presets.ts: effortScale`. */
export const EFFORT_ORDER: readonly string[] = ['none', 'thinking', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

/** The sentinel the desktop uses for "no explicit variant". */
export const DEFAULT_VARIANT = 'default';

export function emptyModelState(): ModelState {
  return { user: [], recent: [], favorite: [], variant: {}, speed: {} };
}

/** `"providerID/modelID"` — the key of `ModelState.variant`. */
export function modelKey(ref: ModelRefKey): string {
  return `${ref.providerID}/${ref.modelID}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function refOf(value: unknown): ModelRefKey | undefined {
  if (!isRecord(value)) return undefined;
  const providerID = typeof value.providerID === 'string' ? value.providerID : undefined;
  const modelID = typeof value.modelID === 'string' ? value.modelID : undefined;
  return providerID !== undefined && modelID !== undefined && modelID !== '' ? { providerID, modelID } : undefined;
}

function variantMap(value: unknown): Record<string, string | undefined> {
  const result: Record<string, string | undefined> = {};
  if (!isRecord(value)) return result;
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry === 'string') result[key] = entry;
    else if (entry === null || entry === undefined) result[key] = undefined;
  }
  return result;
}

/** Uniquifies a ref list, keeping the first occurrence (`ModelState` invariant). */
function uniqRefs(refs: ReadonlyArray<ModelRefKey>): ModelRefKey[] {
  const seen = new Set<string>();
  const out: ModelRefKey[] = [];
  for (const ref of refs) {
    const key = modelKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ providerID: ref.providerID, modelID: ref.modelID });
  }
  return out;
}

/**
 * Normalises whatever `globalState` holds (an older extension version, a
 * hand-edited value, `undefined`) into a valid `ModelState`. Never throws.
 */
export function parseModelState(value: unknown): ModelState {
  const state = emptyModelState();
  if (!isRecord(value)) return state;
  if (Array.isArray(value.user)) {
    for (const entry of value.user) {
      const ref = refOf(entry);
      if (!ref || !isRecord(entry)) continue;
      const visibility = entry.visibility === 'hide' ? 'hide' : entry.visibility === 'show' ? 'show' : undefined;
      if (visibility === undefined) continue;
      const next: ModelVisibilityEntry = { ...ref, visibility };
      if (entry.favorite === true) next.favorite = true;
      // Last write wins, like the desktop's `user.find` + replace.
      const index = state.user.findIndex((existing) => modelKey(existing) === modelKey(ref));
      if (index === -1) state.user.push(next);
      else state.user[index] = next;
    }
  }
  if (Array.isArray(value.recent)) {
    state.recent = uniqRefs(value.recent.map(refOf).filter((ref): ref is ModelRefKey => ref !== undefined)).slice(0, RECENT_LIMIT);
  }
  if (Array.isArray(value.favorite)) {
    state.favorite = uniqRefs(value.favorite.map(refOf).filter((ref): ref is ModelRefKey => ref !== undefined)).slice(0, FAVORITE_LIMIT);
  }
  state.variant = variantMap(value.variant);
  state.speed = variantMap(value.speed);
  return state;
}

/** Whether `ref` is a favorite. */
export function isFavorite(state: ModelState, ref: ModelRefKey): boolean {
  const key = modelKey(ref);
  return state.favorite.some((entry) => modelKey(entry) === key);
}

/**
 * Toggles a favorite (newest first). Adding keeps the entry in `user` so an
 * explicitly hidden favorite stays hidden, exactly like the desktop.
 */
export function toggleFavorite(state: ModelState, ref: ModelRefKey): ModelState {
  const key = modelKey(ref);
  const present = state.favorite.some((entry) => modelKey(entry) === key);
  const favorite = present ? state.favorite.filter((entry) => modelKey(entry) !== key) : [{ providerID: ref.providerID, modelID: ref.modelID }, ...state.favorite];
  const user = state.user.map((entry) => {
    if (modelKey(entry) !== key) return entry;
    const next: ModelVisibilityEntry = { providerID: entry.providerID, modelID: entry.modelID, visibility: entry.visibility };
    if (!present) next.favorite = true;
    return next;
  });
  return { ...state, favorite: favorite.slice(0, FAVORITE_LIMIT), user };
}

/**
 * Records a selection in `recent` (newest first, unique, ≤ 5). The desktop
 * pushes on use; re-selecting an old model moves it to the front.
 */
export function pushRecent(state: ModelState, ref: ModelRefKey): ModelState {
  const next = uniqRefs([{ providerID: ref.providerID, modelID: ref.modelID }, ...state.recent]).slice(0, RECENT_LIMIT);
  return { ...state, recent: next };
}

/** Writes explicit visibility entries (the "Manage models" switches). */
export function setVisibility(state: ModelState, entries: ReadonlyArray<{ providerID: string; modelID: string; visible: boolean }>): ModelState {
  const user = state.user.slice();
  for (const entry of entries) {
    const key = modelKey(entry);
    const index = user.findIndex((existing) => modelKey(existing) === key);
    const previous = index === -1 ? undefined : user[index];
    const next: ModelVisibilityEntry = { providerID: entry.providerID, modelID: entry.modelID, visibility: entry.visible ? 'show' : 'hide' };
    // A favorite stays a favorite even when it was never written to `user`.
    if (previous?.favorite || state.favorite.some((favorite) => modelKey(favorite) === key)) next.favorite = true;
    if (index === -1) user.push(next);
    else user[index] = next;
  }
  return { ...state, user };
}

/**
 * Writes the variant of one model. `undefined` (or the `default` sentinel)
 * removes the entry, which is what `Default` means in the flyout.
 */
export function setVariant(state: ModelState, ref: ModelRefKey, variant: string | undefined): ModelState {
  const key = modelKey(ref);
  const next = { ...state.variant };
  if (variant === undefined || variant === '' || variant === DEFAULT_VARIANT) {
    delete next[key];
  } else {
    next[key] = variant;
  }
  return { ...state, variant: next };
}

/** The variant to select for a model (`undefined` = Default). */
export function variantOf(state: ModelState, ref: ModelRefKey): string | undefined {
  const value = state.variant[modelKey(ref)];
  return value === undefined || value === DEFAULT_VARIANT ? undefined : value;
}

// ---------------------------------------------------------------------------
// Visibility (§2.5)
// ---------------------------------------------------------------------------

/**
 * `isFreeModel` (docs §2.2) is `provider.id === "opencode" && cost.input === 0`.
 * The plan (§9.4) asks for the `free` flag on every row, so this variant also
 * treats a zero-priced `opencode-go` model as free; the visibility rule below
 * uses the exact desktop predicate.
 */
export function isFreePriced(model: Pick<ModelInfo, 'cost'>): boolean {
  const cost = Array.isArray(model.cost) ? model.cost[0] : undefined;
  return typeof cost?.input === 'number' && cost.input === 0;
}

/** `isFreeModel`: an `opencode` model that costs nothing to call. */
export function isFreeModel(model: Pick<ModelInfo, 'providerID' | 'cost'>): boolean {
  const cost = Array.isArray(model.cost) ? model.cost[0] : undefined;
  return model.providerID === 'opencode' && typeof cost?.input === 'number' && cost.input === 0;
}

/** `time.released`, tolerating seconds/invalid values. */
export function releaseDateOf(model: Pick<ModelInfo, 'time'>): number | undefined {
  const released = model.time?.released;
  if (typeof released !== 'number' || !Number.isFinite(released) || released <= 0) return undefined;
  // A seconds value (`1796774400`) is small; a millisecond one is ~1.7e12.
  return released < 1e11 ? released * 1000 : released;
}

/** Family used by the visibility grouping (`family`, else the raw id). */
function familyOf(model: ModelInfo): string {
  return typeof model.family === 'string' && model.family !== '' ? model.family : model.id;
}

/** `latestModels`: the newest non-stale model of each `provider + family + free` group. */
export function latestModelKeys(models: readonly ModelInfo[], now: number): Set<string> {
  const best = new Map<string, { key: string; released: number }>();
  for (const model of models) {
    const released = releaseDateOf(model);
    if (released === undefined) continue;
    if (!isFresh(released, now)) continue;
    const group = `${model.providerID}\u0000${familyOf(model)}\u0000${isFreeModel(model) ? 'free' : 'paid'}`;
    const key = modelKey(model);
    const current = best.get(group);
    if (!current || released > current.released) best.set(group, { key, released });
  }
  return new Set([...best.values()].map((entry) => entry.key));
}

export function isFresh(released: number, now: number): boolean {
  return now - released <= SIX_MONTHS_MS;
}

/**
 * The visibility rule of `models.tsx`, in order:
 * 1. explicit `user[].visibility`;
 * 2. newest of its family per provider, released within six months;
 * 3. free models;
 * 4. missing/unparseable release date.
 */
export function isModelVisible(model: ModelInfo, state: ModelState, catalog: readonly ModelInfo[] = [model], now: number = Date.now()): boolean {
  return visibleModelKeys(catalog, state, now).has(modelKey(model));
}

/**
 * Batch form of `isModelVisible`: computes the family index once for the whole
 * catalog (the picker calls this, not the per-model predicate).
 */
export function visibleModelKeys(models: readonly ModelInfo[], state: ModelState, now: number = Date.now()): Set<string> {
  const latest = latestModelKeys(models, now);
  const explicit = new Map(state.user.map((entry) => [modelKey(entry), entry.visibility]));
  const visible = new Set<string>();
  for (const model of models) {
    const key = modelKey(model);
    const flag = explicit.get(key) ?? explicit.get(modelKey({ providerID: model.providerID, modelID: model.id }));
    if (flag !== undefined) {
      if (flag === 'show') visible.add(key);
      continue;
    }
    const released = releaseDateOf(model);
    if (released === undefined) {
      visible.add(key);
      continue;
    }
    if (latest.has(key) || isFreeModel(model)) {
      visible.add(key);
    }
  }
  return visible;
}

/**
 * `(latest)` badge of a row: the model is the newest of its family per
 * provider, whatever its visibility. The desktop marks the same set it keeps
 * with the family rule, so an explicitly shown older sibling is not "latest".
 */
export function isLatestModel(model: ModelInfo, models: readonly ModelInfo[], now: number = Date.now()): boolean {
  const key = modelKey(model);
  return latestModelKeys(models.filter((entry) => entry.providerID === model.providerID), now).has(key);
}

// ---------------------------------------------------------------------------
// Variants (§2.4)
// ---------------------------------------------------------------------------

const EFFORT_RANK = new Map(EFFORT_ORDER.map((effort, index) => [effort.toLowerCase(), index]));

/** `EFFORT_ORDER` first, then alphabetically, case-insensitive. */
export function sortVariants(variants: ReadonlyArray<{ id: string } | string>): string[] {
  const ids = variants.map((variant) => (typeof variant === 'string' ? variant : variant.id)).filter((id) => typeof id === 'string' && id !== '');
  return ids.slice().sort((left, right) => {
    const leftRank = EFFORT_RANK.get(left.toLowerCase());
    const rightRank = EFFORT_RANK.get(right.toLowerCase());
    if (leftRank !== undefined && rightRank !== undefined) return leftRank - rightRank;
    if (leftRank !== undefined) return -1;
    if (rightRank !== undefined) return 1;
    const byName = left.localeCompare(right, undefined, { sensitivity: 'base' });
    return byName !== 0 ? byName : left.localeCompare(right);
  });
}

/**
 * `cycleModelVariant`: `Default → first variant → … → last → Default`.
 * An unknown current value restarts at `Default`'s successor.
 */
export function nextVariant(variants: ReadonlyArray<string>, current: string | undefined, options: { reverse?: boolean } = {}): string | undefined {
  const ordered = sortVariants(variants);
  if (ordered.length === 0) return undefined;
  const ring: Array<string | undefined> = [undefined, ...ordered];
  const index = current === undefined ? 0 : ring.indexOf(current);
  if (index === -1) return options.reverse ? ordered[ordered.length - 1] : ordered[0];
  const step = options.reverse ? -1 : 1;
  return ring[(index + step + ring.length) % ring.length];
}
