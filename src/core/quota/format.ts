/**
 * Pure normalisation helpers shared by every quota adapter.
 *
 * Direct port of `lib/format.js` from the DSH plugin `dsh-model-quota-panel`
 * (1.9.0). No I/O, no Node imports: every rule here is deterministic and
 * covered by unit tests.
 */

/** Clamp a percentage into 0..100, or `null` when the value is not a number. */
export function pct(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return null;
  }
  return Math.max(0, Math.min(100, Math.round(value)));
}

/** Accept Unix seconds, Unix milliseconds, an ISO string or a Date. */
export function toIso(value: unknown): string | null {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : value.toISOString();
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    // Values above 1e12 are milliseconds; anything else is epoch seconds.
    return new Date(value > 1e12 ? value : value * 1000).toISOString();
  }
  if (typeof value === 'string' && value !== '') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }
  return null;
}

/**
 * Human label for a vendor window length, in seconds.
 *
 * The DSH plugin ships French labels (`Semaine`, `Fenêtre N h`). The extension
 * UI is English, so the same thresholds answer the English wording.
 */
export function windowLabel(seconds: unknown, fallback?: string): string | undefined {
  if (typeof seconds !== 'number' || !Number.isFinite(seconds) || seconds <= 0) {
    return fallback;
  }
  if (seconds >= 7 * 86400) return 'Week';
  if (seconds >= 86400) return `${Math.round(seconds / 86400)} d window`;
  if (seconds >= 3600) return `${Math.round(seconds / 3600)} h window`;
  return `${Math.round(seconds / 60)} min window`;
}

/** Highest utilisation across one provider's percentage windows. */
export function worstPercent(provider: { windows?: Array<{ usedPct?: number | null }> } | null | undefined): number | null {
  const windows = Array.isArray(provider?.windows) ? provider.windows : [];
  let worst: number | null = null;
  for (const window of windows) {
    if (typeof window?.usedPct !== 'number') continue;
    if (worst === null || window.usedPct > worst) worst = window.usedPct;
  }
  return worst;
}

/** Milliseconds since the epoch for an ISO string, or `0` when unreadable. */
export function parseIsoMs(value: unknown): number {
  if (typeof value !== 'string' || value === '') return 0;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? 0 : ms;
}
