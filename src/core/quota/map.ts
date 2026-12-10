/**
 * Pure payload mappers: each vendor usage response becomes
 * `{ windows, plan, reason? }`.
 *
 * Direct port of `lib/map.js` from the DSH plugin `dsh-model-quota-panel`
 * (1.9.0). No network, no I/O — the adapters in `./adapters` only deal with
 * fetch and error handling, so every mapping rule here is unit-tested against
 * crafted fixtures (`src/core/quota/map.test.ts`).
 *
 * Only the vendor labels are translated (the DSH original is French): the
 * numbers, thresholds and field precedence are identical.
 */

import { pct, toIso, windowLabel } from './format';
import type { QuotaWindow } from '../../webview/protocolQuota';

export interface QuotaMapping {
  windows: QuotaWindow[];
  plan: string | null;
  reason?: string;
}

/** OpenCode Go: rolling / weekly / monthly percentages. */
export function mapOpencodeUsage(payload: any): QuotaMapping {
  const usage = payload?.usage ?? {};
  const windows: QuotaWindow[] = [];
  const rows: Array<[string, string]> = [
    ['rolling', 'Rolling window'],
    ['weekly', 'Week'],
    ['monthly', 'Month'],
  ];
  for (const [key, label] of rows) {
    const window = usage[key];
    if (!window || typeof window.percent !== 'number') continue;
    windows.push({ label, key, usedPct: pct(window.percent) ?? 0, resetsAt: toIso(window.resetsAt) });
  }
  return { windows, plan: 'Go' };
}

/**
 * Codex (ChatGPT): `used_percent` is the *consumed* percentage, so the panel
 * stays progressive like every other provider.
 */
export function mapCodexUsage(payload: any): QuotaMapping {
  const limit = payload?.rate_limit;
  const windows: QuotaWindow[] = [];
  const rows: Array<[string, string]> = [
    ['primary_window', 'Short window'],
    ['secondary_window', 'Week'],
  ];
  for (const [key, fallback] of rows) {
    const window = limit?.[key];
    if (!window || typeof window.used_percent !== 'number') continue;
    const seconds = window.limit_window_seconds;
    const weekly = typeof seconds === 'number' && seconds >= 7 * 86400;
    windows.push({
      label: windowLabel(seconds, fallback) ?? fallback,
      key: weekly ? 'weekly' : 'short',
      params:
        typeof seconds === 'number' && seconds > 0 && seconds < 7 * 86400
          ? { count: Math.max(1, Math.round(seconds / 3600)) }
          : undefined,
      usedPct: pct(window.used_percent) ?? 0,
      resetsAt: toIso(window.reset_at),
    });
  }
  return { windows, plan: typeof payload?.plan_type === 'string' ? payload.plan_type : null };
}

/** Anthropic OAuth usage: five-hour and seven-day utilization. */
export function mapAnthropicUsage(payload: any): QuotaMapping {
  const windows: QuotaWindow[] = [];
  const rows: Array<[string, string, string]> = [
    ['five_hour', '5 h window', 'fiveHour'],
    ['seven_day', 'Week', 'weekly'],
  ];
  for (const [key, label, windowKey] of rows) {
    const window = payload?.[key];
    if (!window || typeof window.utilization !== 'number') continue;
    windows.push({ label, key: windowKey, usedPct: pct(window.utilization) ?? 0, resetsAt: toIso(window.resets_at) });
  }
  return { windows, plan: null };
}

/** GitHub Copilot: quota snapshots expose the *remaining* percentage. */
export function mapCopilotUser(payload: any): QuotaMapping {
  const snapshots = payload?.quota_snapshots ?? {};
  const windows: QuotaWindow[] = [];
  const rows: Array<[string, string, string]> = [
    ['chat', 'Chat', 'chat'],
    ['completions', 'Completions', 'completions'],
    ['premium_interactions', 'Premium', 'premium'],
  ];
  for (const [key, label, windowKey] of rows) {
    const snapshot = snapshots[key];
    if (!snapshot || typeof snapshot.percent_remaining !== 'number') continue;
    windows.push({
      label,
      key: windowKey,
      usedPct: pct(100 - snapshot.percent_remaining) ?? 0,
      resetsAt: toIso(snapshot.quota_reset_at),
    });
  }
  return { windows, plan: typeof payload?.copilot_plan === 'string' ? payload.copilot_plan : null };
}

/** OpenRouter: credit usage against the key's own limit. */
export function mapOpenrouterKey(payload: any): QuotaMapping {
  const data = payload?.data ?? {};
  const limit = typeof data.limit === 'number' ? data.limit : null;
  const usage = typeof data.usage === 'number' ? data.usage : null;
  const windows: QuotaWindow[] = [];
  if (limit !== null && limit > 0 && usage !== null) {
    windows.push({ label: 'Credit', key: 'credit', usedPct: pct((usage / limit) * 100) ?? 0, resetsAt: null });
  }
  return { windows, plan: null };
}

/** Z.ai coding plan: `success: false` carries the reason (no coding plan). */
export function mapZaiLimit(payload: any): QuotaMapping {
  if (payload?.success === false) {
    const message = payload?.msg;
    return {
      windows: [],
      plan: null,
      reason: typeof message === 'string' && message !== '' ? message : 'No coding plan on this account',
    };
  }
  const limits = payload?.data?.limits ?? payload?.data ?? null;
  const rows: any[] = Array.isArray(limits) ? limits : limits && typeof limits === 'object' ? [limits] : [];
  const windows: QuotaWindow[] = [];
  for (const item of rows) {
    const used = item?.used ?? item?.usage;
    const total = item?.total ?? item?.limit;
    if (typeof used !== 'number' || typeof total !== 'number' || total <= 0) continue;
    const name = item?.name ?? item?.type;
    windows.push({
      label: typeof name === 'string' && name !== '' ? name : 'Quota',
      usedPct: pct((used / total) * 100) ?? 0,
      resetsAt: toIso(item?.resetTime ?? item?.reset_at),
    });
  }
  return { windows, plan: null };
}

/** MiniMax coding plan: interval and weekly counters, plus the vendor status. */
export function mapMinimaxRemains(payload: any): QuotaMapping {
  const status = payload?.base_resp?.status_code;
  if (status !== 0 && status !== undefined) {
    const message = payload?.base_resp?.status_msg;
    return {
      windows: [],
      plan: null,
      reason: typeof message === 'string' && message !== '' ? message : 'No active MiniMax plan',
    };
  }
  const model = Array.isArray(payload?.model_remains) ? payload.model_remains[0] : null;
  if (!model) return { windows: [], plan: null, reason: 'MiniMax returned no quota' };
  const windows: QuotaWindow[] = [];
  const rows: Array<[string, string | undefined, unknown, unknown, unknown]> = [
    ['Interval', 'interval', model.current_interval_usage_count, model.current_interval_total_count, model.end_time],
    ['Week', 'weekly', model.current_weekly_usage_count, model.current_weekly_total_count, model.weekly_end_time],
  ];
  for (const [label, windowKey, used, total, resetsAt] of rows) {
    if (typeof used !== 'number' || typeof total !== 'number' || total <= 0) continue;
    windows.push({ label, key: windowKey, usedPct: pct((used / total) * 100) ?? 0, resetsAt: toIso(resetsAt) });
  }
  return { windows, plan: typeof model.model === 'string' ? model.model : null };
}

/** Moonshot / Kimi: a balance, not a percentage. */
export function mapMoonshotBalance(payload: any): QuotaMapping {
  const balance = payload?.data?.available_balance;
  if (typeof balance !== 'number') return { windows: [], plan: null, reason: 'Moonshot returned no balance' };
  return { windows: [], plan: null, reason: `Balance: ¥${balance.toFixed(2)}` };
}
