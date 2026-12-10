/**
 * `GET /api/experimental/usage/limits` (§8.1) — the OpenCode Console / OpenCode
 * Go source, with the refresh rules of the desktop client (`client/src/solid/data.ts`):
 *
 * - refresh on open (`ready`, `open-usage`),
 * - refresh after a `session.step.failed` whose `error.type` is
 *   `provider.budget-limit` or `provider.model-budget-limit`,
 * - refresh on `session.execution.succeeded`, throttled to one per 10 s
 *   (spend changes with every request but is not polled).
 *
 * The store is transport-agnostic: `load()` is injected so the refresh rules
 * are unit tested without a server. Nothing here is a secret: the endpoint
 * needs only the server password the client already holds.
 */

import type { UsageLimitsInfo } from './types';

/** Minimum delay between two refreshes triggered by a successful run. */
export const SUCCESS_THROTTLE_MS = 10_000;

/** Error types that mean "out of budget" (§8.1). */
export const BUDGET_LIMIT_ERRORS: readonly string[] = ['provider.budget-limit', 'provider.model-budget-limit'];

export interface UsageLimitsSnapshot {
  info: UsageLimitsInfo | null;
  readAt: number;
}

export interface UsageLimitsStoreOptions {
  load: () => Promise<UsageLimitsInfo | null>;
  onSnapshot: (snapshot: UsageLimitsSnapshot) => void;
  now?: () => number;
  /** Debounce for concurrent refreshes (ms). */
  throttleMs?: number;
}

/** True when a `session.step.failed` payload carries a budget-limit error. */
export function isBudgetLimitFailure(data: Record<string, unknown> | undefined): boolean {
  const error = data?.error;
  if (!error || typeof error !== 'object') {
    return false;
  }
  const type = (error as { type?: unknown }).type;
  return typeof type === 'string' && BUDGET_LIMIT_ERRORS.includes(type);
}

export class UsageLimitsStore {
  private inFlight: Promise<UsageLimitsSnapshot> | undefined;
  private lastSuccessRead = 0;
  private readonly now: () => number;
  private readonly throttleMs: number;

  constructor(private readonly options: UsageLimitsStoreOptions) {
    this.now = options.now ?? Date.now;
    this.throttleMs = options.throttleMs ?? SUCCESS_THROTTLE_MS;
  }

  /** Refresh now, regardless of the success throttle (open / failure / ready). */
  refresh(): Promise<UsageLimitsSnapshot> {
    if (this.inFlight) {
      return this.inFlight;
    }
    const run = (async () => {
      let info: UsageLimitsInfo | null = null;
      try {
        info = await this.options.load();
      } catch {
        // A failed read keeps the previous snapshot on screen (`null` would
        // claim "not signed in", which is a different, wrong answer).
        return { info: null, readAt: this.now() };
      }
      const snapshot = { info, readAt: this.now() };
      this.lastSuccessRead = snapshot.readAt;
      this.options.onSnapshot(snapshot);
      return snapshot;
    })();
    this.inFlight = run.finally(() => {
      this.inFlight = undefined;
    });
    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    return this.inFlight;
  }

  /**
   * A run succeeded: refresh unless the last one is younger than the throttle.
   * Returns whether a refresh was scheduled (for the log).
   */
  onExecutionSucceeded(): boolean {
    if (this.now() - this.lastSuccessRead < this.throttleMs) {
      return false;
    }
    void this.refresh();
    return true;
  }

  /** A step failed: refresh only for a budget-limit error (§8.1). */
  onStepFailed(data: Record<string, unknown> | undefined): boolean {
    if (!isBudgetLimitFailure(data)) {
      return false;
    }
    void this.refresh();
    return true;
  }
}
