/**
 * Wire protocol between the host and the webview for subscription quotas and
 * subscription accounts (Claude Pro/Max, ChatGPT/Codex).
 *
 * This file is intentionally self-contained (types + pure functions only, no
 * imports) so the webview bundle and the extension host can share the exact
 * same shapes and the same provider→quota mapping. It is a straight port of
 * the two DSH plugins the extension reproduces:
 *
 * - `dsh-model-quota-panel` 1.9.0 (quota ring + floating panel),
 * - `dsh-anthropic-account` 1.2.2 (Claude Pro/Max and Codex accounts).
 *
 * Nothing here ever carries a token: values are percentages, labels and ISO
 * timestamps. See docs/spec-quota-accounts.md for the reproduction contract.
 */

// ---------------------------------------------------------------------------
// Quotas
// ---------------------------------------------------------------------------

/** Quota families served by the host (one adapter each, see core/quota). */
export type QuotaKind =
  | 'opencode-go'
  | 'openai-codex'
  | 'anthropic'
  | 'github-copilot'
  | 'zai'
  | 'minimax'
  | 'openrouter'
  | 'moonshot';

/** One measured window (a 5-hour window, the week, a credit balance…). */
export interface QuotaWindow {
  /** Translated label (`5 h window`, `Week`, `Credit`…). */
  label: string;
  /** Used percentage, rounded and clamped to 0..100. */
  usedPct: number;
  /** When the window resets, ISO 8601, or `undefined`/`null` when unknown. */
  resetsAt?: string | null;
  /** Stable machine key (`fiveHour`, `weekly`, `short`, `chat`…). */
  key?: string;
  /** Extra parameters for the label (`{count: 5}` for `Fenêtre N h`). */
  params?: { count: number };
}

/** One published provider card. */
export interface QuotaProvider {
  /** Catalog id: `opencode-go`, `anthropic`, `openai`, `openai-codex`… */
  id: string;
  /** Human label. */
  label: string;
  /** Subscription plan name reported by the vendor, when it reports one. */
  plan?: string | null;
  /** `ok` = measured, `unavailable` = no quota API / no subscription, `error` = the call failed. */
  status: 'ok' | 'unavailable' | 'error';
  /** Why the card reports no percentage (localised by the host). */
  reason?: string | null;
  /** Every window the vendor reported. */
  windows: QuotaWindow[];
  /** True when the numbers come from a cached reading after a failed poll. */
  stale?: boolean;
  /** When the reading was measured, ISO 8601. */
  readAt?: string | null;
  /** Quota family, when the card was discovered through a catalog provider. */
  kind?: QuotaKind;
}

/**
 * ADDED (parity §8.1): one OpenCode Console budget of the signed-in workspace,
 * as `GET /api/experimental/usage/limits` → `data.budgets[]` reports it.
 * Money only: no token, no account id.
 */
export interface ConsoleBudget {
  id: string;
  limit: number;
  spent: number;
  scope: 'each' | 'combined';
  per: 'set' | 'model';
  coverage: 'all' | 'models';
  models: Array<{ providerID: string; modelID: string; name: string; spent?: number }>;
  vendors: string[];
  inputPriceAtLeast?: number;
  picked: boolean;
  shared: boolean;
  /** Epoch ms. */
  resetsAt?: number;
}

/** Host → webview: the quota snapshot. */
export interface QuotaMessage {
  type: 'quota';
  providers: QuotaProvider[];
  /**
   * ADDED (parity §8.1): Console budgets of the OpenCode workspace, when the
   * location is signed in. Rendered under the `opencode-go` card.
   */
  consoleBudgets?: ConsoleBudget[];
  /** Quota card serving the model of the active conversation, when known. */
  activeProviderID?: string;
  /** `max(usedPct)` of that card, rounded — the value the ring shows. */
  meterPct?: number;
  /** Snapshot timestamp, ISO 8601. */
  generatedAt?: string;
  /** Set when the whole collection failed (the panel shows it verbatim). */
  error?: string;
}

// ---------------------------------------------------------------------------
// Accounts
// ---------------------------------------------------------------------------

export type AccountKind = 'claude' | 'codex';

/** How an account can be connected. */
export type AccountConnectMethod = 'oauth' | 'import-cli';

/** One account row. */
export interface AccountItem {
  kind: AccountKind;
  connected: boolean;
  /** `pro`, `max`, `plus`, `pro`… as reported by the vendor CLI/token. */
  plan?: string | null;
  email?: string | null;
  /** Access-token expiry, ISO 8601. */
  expiresAt?: string | null;
  /** Where the credential currently used by OpenCode came from. */
  source?: 'opencode' | 'claude-cli' | 'codex-cli' | 'oauth' | 'secret-storage' | null;
  /** Surface of the subscription token OpenCode is configured with. */
  label?: string | null;
}

/** Host → webview: the account list. */
export interface AccountsMessage {
  type: 'accounts';
  items: AccountItem[];
  /** Local imports that are possible without a browser round trip. */
  available?: { importClaudeCli?: boolean; importCodexCli?: boolean };
  /** Whether OpenCode accepted the credential (`GET /api/integration/{id}`). */
  opencode?: { reachable: boolean; anthropic?: boolean; openai?: boolean };
  error?: string;
}

/** Progress of a live sign-in. */
export interface AccountStatusMessage {
  type: 'account-status';
  kind: AccountKind;
  phase: 'waiting-browser' | 'done' | 'error';
  message?: string;
  /** The vendor page the user must open (never carries a token). */
  url?: string;
  /** One-time device code (Codex), to show and copy. */
  userCode?: string;
}

/** Webview → host: run a sign-in or import. */
export interface AccountConnectRequest {
  type: 'account-connect';
  kind: AccountKind;
  method: AccountConnectMethod;
}

/** Webview → host: sign out of one subscription. */
export interface AccountDisconnectRequest {
  type: 'account-disconnect';
  kind: AccountKind;
}

/** Webview → host: re-read the account list. */
export interface AccountsRefreshRequest {
  type: 'accounts-refresh';
}

/** Webview → host: paste the code Anthropic shows (copy-code flow). */
export interface AccountSubmitCodeRequest {
  type: 'account-submit-code';
  kind: AccountKind;
  code: string;
}

/** Webview → host: abandon a running sign-in. */
export interface AccountCancelRequest {
  type: 'account-cancel';
  kind: AccountKind;
}

/** Every message this feature sends to the webview. */
export type QuotaHostMessage = QuotaMessage | AccountsMessage | AccountStatusMessage;

/** Every message this feature accepts from the webview. */
export type QuotaWebviewMessage =
  | AccountConnectRequest
  | AccountDisconnectRequest
  | AccountsRefreshRequest
  | AccountSubmitCodeRequest
  | AccountCancelRequest;

const QUOTA_HOST_TYPES = new Set<string>(['quota', 'accounts', 'account-status']);
const QUOTA_WEBVIEW_TYPES = new Set<string>([
  'account-connect',
  'account-disconnect',
  'accounts-refresh',
  'account-submit-code',
  'account-cancel',
]);

/** Type guard for a message coming from the webview. */
export function isQuotaWebviewMessage(value: unknown): value is QuotaWebviewMessage {
  if (!value || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && QUOTA_WEBVIEW_TYPES.has(type);
}

/** Type guard for a message produced by this feature (used by the UI/chatView). */
export function isQuotaHostMessage(value: unknown): value is QuotaHostMessage {
  if (!value || typeof value !== 'object') return false;
  const type = (value as { type?: unknown }).type;
  return typeof type === 'string' && QUOTA_HOST_TYPES.has(type);
}

// ---------------------------------------------------------------------------
// Provider mapping (OpenCode catalog id → quota card)
// ---------------------------------------------------------------------------

/** Ordering of the substring tests, most specific first. */
const PROVIDER_HINTS: Array<{ kind: QuotaKind; tests: string[] }> = [
  // `opencode` wins over Anthropic: OpenCode serves Anthropic-shaped models under its own quota.
  { kind: 'opencode-go', tests: ['opencode'] },
  { kind: 'openai-codex', tests: ['codex', 'chatgpt'] },
  { kind: 'anthropic', tests: ['anthropic', 'claude'] },
  { kind: 'minimax', tests: ['minimax'] },
  { kind: 'zai', tests: ['zai', 'z.ai', 'glm'] },
  { kind: 'github-copilot', tests: ['copilot'] },
  { kind: 'openrouter', tests: ['openrouter'] },
  { kind: 'moonshot', tests: ['moonshot', 'kimi'] },
];

/** OpenAI models served by a ChatGPT subscription rather than by an API key. */
const SUBSCRIPTION_MODEL_TEST = /^(codex|chatgpt)|codex/;

/**
 * Quota family of an OpenCode *provider* id (`anthropic`, `openai`,
 * `opencode-go`, `github-copilot`, `zai`, `minimax-coding-plan`, …).
 *
 * `openai` (and therefore every `gpt-*` model) is served from the ChatGPT
 * subscription from the Codex card, and `opencode` / `opencode-go` from the
 * OpenCode Go card. `undefined` means the vendor has no quota API.
 */
export function quotaKindOfProvider(providerID: string | undefined | null): QuotaKind | undefined {
  if (typeof providerID !== 'string' || providerID.trim() === '') return undefined;
  const id = providerID.trim().toLowerCase();
  if (id === 'openai' || id === 'chatgpt') return 'openai-codex';
  const lower = id;
  for (const hint of PROVIDER_HINTS) {
    if (hint.tests.some((test) => lower.includes(test))) return hint.kind;
  }
  return undefined;
}

/**
 * Quota family of a model (as OpenCode records a session's selection).
 * The provider id wins; an OpenAI model id that is a Codex/ChatGPT model maps
 * to the Codex card even when the provider is not recognised.
 */
export function quotaKindOfModel(providerID: string | undefined | null, modelID?: string | null): QuotaKind | undefined {
  const byProvider = quotaKindOfProvider(providerID);
  if (byProvider) return byProvider;
  if (typeof modelID === 'string' && SUBSCRIPTION_MODEL_TEST.test(modelID.toLowerCase())) return 'openai-codex';
  return undefined;
}

/**
 * Pick the quota card that describes the active model: exact id first (two
 * accounts of one vendor are two ids), then the family, then the first card
 * that carries a percentage.
 */
export function pickQuotaProvider(
  providers: QuotaProvider[] | undefined | null,
  active: { providerID?: string; modelID?: string } | undefined,
): QuotaProvider | undefined {
  const list = Array.isArray(providers) ? providers.filter(Boolean) : [];
  if (list.length === 0) return undefined;
  const providerID = typeof active?.providerID === 'string' ? active.providerID : '';
  const modelID = typeof active?.modelID === 'string' ? active.modelID : '';
  if (providerID !== '') {
    const exact = list.find((entry) => entry.id === providerID);
    if (exact) return exact;
    const kind = quotaKindOfModel(providerID, modelID);
    const family = list.find((entry) => entry.kind === kind);
    if (family) return family;
  }
  return (
    list.find((entry) => hasPercent(entry)) ??
    list[0]
  );
}

/** Whether a card carries at least one numeric window. */
export function hasPercent(provider: QuotaProvider | undefined): boolean {
  if (!provider) return false;
  return (provider.windows ?? []).some((window) => typeof window.usedPct === 'number');
}

/** `max(usedPct)` of one card, rounded — the ring value. */
export function meterPercentOf(provider: QuotaProvider | undefined | null): number | undefined {
  if (!provider) return undefined;
  let worst: number | undefined;
  for (const window of provider.windows ?? []) {
    if (typeof window.usedPct !== 'number' || !Number.isFinite(window.usedPct)) continue;
    if (worst === undefined || window.usedPct > worst) worst = window.usedPct;
  }
  return worst === undefined ? undefined : Math.round(worst);
}
