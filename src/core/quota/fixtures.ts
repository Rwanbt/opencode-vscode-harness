/**
 * Crafted usage fixtures: one per vendor, built from the response fields
 * docs/spec-quota-accounts.md §5 lists (`opencode-go`, `openai-codex`,
 * `anthropic`, `github-copilot`, `zai`, `minimax`, `openrouter`, `moonshot`).
 *
 * Values are invented; no live response is stored here.
 */

export const OPENCODE_USAGE = {
  usage: {
    rolling: { status: 'ok', percent: 13, resetsAt: '2026-11-08T18:44:31.000Z' },
    weekly: { percent: 5, resetsAt: '2026-11-09T00:00:00.000Z' },
    monthly: { percent: 2, resetsAt: '2026-12-01T22:33:20.000Z' },
  },
};

export const OPENCODE_USAGE_NO_WEEK = {
  usage: {
    rolling: { percent: 41.6, resetsAt: 1794170891 },
    monthly: { percent: 118, resetsAt: null },
  },
};

export const CODEX_USAGE = {
  plan_type: 'plus',
  rate_limit: {
    allowed: true,
    limit_reached: false,
    primary_window: { used_percent: 23, limit_window_seconds: 18000, reset_at: 1796908922 },
    secondary_window: { used_percent: 56, limit_window_seconds: 604800, reset_at: 1797335210 },
  },
};

export const CODEX_USAGE_ROLLING_DAY = {
  plan_type: 'pro',
  rate_limit: {
    primary_window: { used_percent: 4.4, limit_window_seconds: 86400, reset_at: 1797335210000 },
    secondary_window: null,
  },
};

export const ANTHROPIC_USAGE = {
  five_hour: { utilization: 7, resets_at: '2026-12-10T14:00:00.000Z' },
  seven_day: { utilization: 82.4, resets_at: '2026-12-16T09:00:00+00:00' },
  seven_day_opus: null,
};

export const ANTHROPIC_USAGE_ONLY_WEEK = {
  five_hour: null,
  seven_day: { utilization: 130, resets_at: 1797335210 },
};

export const COPILOT_USER = {
  copilot_plan: 'individual',
  quota_reset_at: 1797335210,
  quota_snapshots: {
    chat: { percent_remaining: 60, quota_reset_at: '2026-12-17T00:00:00.000Z' },
    completions: { percent_remaining: 100, quota_reset_at: '2026-12-17T00:00:00.000Z' },
    premium_interactions: { percent_remaining: 12.5, quota_reset_at: 1797335210 },
    // The vendor sends a snapshot the panel does not know about.
    unknown_thing: { percent_remaining: 0 },
  },
};

// Not a credential: a placeholder standing in for the short-lived token the
// Copilot token-exchange endpoint returns (shape only, never a live value).
export const COPILOT_TOKEN_EXCHANGE = { token: 'copilot-short-lived', expires_at: 1797335210 };

export const ZAI_LIMIT_OK = {
  success: true,
  data: {
    limits: [
      { name: 'Hourly', used: 10, total: 100, resetTime: '2026-12-10T11:00:00.000Z' },
      { type: 'Weekly', usage: 40, limit: 200, reset_at: 1797335210 },
      { name: 'Broken', used: 1, total: 0 },
    ],
  },
};

export const ZAI_LIMIT_NO_PLAN = { success: false, msg: 'No coding plan on this account' };

export const ZAI_LIMIT_SINGLE_OBJECT = { success: true, data: { name: 'Monthly', used: 50, total: 100 } };

export const MINIMAX_REMAINS = {
  base_resp: { status_code: 0, status_msg: 'ok' },
  model_remains: [
    {
      model: 'MiniMax-M2',
      current_interval_usage_count: 15,
      current_interval_total_count: 60,
      current_weekly_usage_count: 100,
      current_weekly_total_count: 400,
      end_time: 1796908922,
      weekly_end_time: 1797335210,
    },
  ],
};

export const MINIMAX_NO_PLAN = { base_resp: { status_code: 1004, status_msg: 'no active coding plan' }, model_remains: [] };

export const OPENROUTER_KEY = { data: { label: 'sk-or-…', limit: 20, usage: 5, limit_remaining: 15 } };

export const OPENROUTER_KEY_UNLIMITED = { data: { limit: null, usage: 3.5 } };

export const MOONSHOT_BALANCE = { code: 0, data: { available_balance: 12.3456 } };

export const MOONSHOT_NO_BALANCE = { code: 1, data: {} };
