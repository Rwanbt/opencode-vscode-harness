/**
 * Host-side quota collection: a 20 s poll into a snapshot the webview renders.
 *
 * Port of the collect/publish half of `dsh-model-quota-panel/index.js` (§5.2 of
 * docs/spec-quota-accounts.md):
 *
 * - 20 s publish loop (the panel also refetches every 20 s);
 * - Anthropic refreshed at most every 4 minutes (its endpoint rate-limits hard);
 * - the last good reading per provider is served with `stale: true` for up to
 *   20 minutes after a failed poll;
 * - only `ok` cards are published; when none is, the `error` ones are, so the
 *   panel can explain why it is empty (`visibleProviders`);
 * - active first, then label;
 * - the meter is `max(usedPct)` of the card serving the active model.
 *
 * Everything is injected (clock, fetch, filesystem, SecretStorage) so the
 * whole loop is unit-tested against fixtures; `collectOnce` is the live entry.
 */

import type { QuotaKind, QuotaMessage, QuotaProvider, QuotaWindow } from '../../webview/protocolQuota';
import {
  accountCardFor,
  meterPercentOf,
  opencodeAccountCardID,
  opencodeAccountLabel,
  pickQuotaProvider,
  quotaKindOfModel,
} from '../../webview/protocolQuota';
import { worstPercent } from './format';
import { ADAPTERS, MissingCredential, opencodeGoQuota, providerShell, type AdapterContext, type AdapterResult } from './adapters';
import type { QuotaMapping } from './map';
import {
  ANTHROPIC_AUTH,
  AUTH_SPECS,
  CODEX_AUTH,
  type AuthExtras,
  type AuthSpec,
} from './auth';
import {
  codexAccountIdFromTokens,
  codexPlan,
  isSubscriptionToken,
  jwtExpiry,
  openCodeAccessToken,
  openCodeApiKey,
  openCodeStoreKeys,
  parseCodexCliDocument,
  parseClaudeDocument,
  parseOpenCodeAuth,
  parseRecords,
  parseRefs,
  type ClaudeDocument,
  type CodexCliDocument,
  type OpenCodeAuthStore,
} from './credentials';
import type { FileSystemLike } from './files';
import type { UsageLimitsInfo } from '../types';
import { opencodeGoCard } from '../modelCatalog';
import { anthropicQuota, codexQuota } from './adapters';
import { ensureClaudeAccess, freshestCodexGrant } from './tokens';

// ---------------------------------------------------------------------------
// Configuration (also used by the account manager)
// ---------------------------------------------------------------------------

export const POLL_INTERVAL_MS = 20_000;
export const ANTHROPIC_REFRESH_MS = 4 * 60_000;
export const STALE_MAX_MS = 20 * 60_000;

/** Every secret this feature may read; the extension reads them at most once per poll. */
export type SecretStore = Pick<Map<string, string>, 'get'> & { get(key: string): string | undefined };

export interface QuotaContext extends AuthExtras {
  /** Epoch milliseconds. */
  now: () => number;
  /** Injected `fetch` (tests); the real one by default. */
  fetchImpl?: typeof fetch;
  /** Credential files. */
  fs: FileSystemLike;
  /** Where the OpenCode CLI credential store may live, most specific first. */
  opencodeAuthPaths: string[];
  /** `~/.codex/auth.json`. */
  codexAuthPath: string;
  /** `<configDir>/.credentials.json`, most specific first. */
  claudeCredentialsPaths: string[];
  /** `<DSH_HOME>/.credentials.yaml`. */
  dshCredentialsPath: string;
  /** VS Code SecretStorage read side. */
  secrets?: { get(key: string): Promise<string | undefined> } | undefined;
  /** Environment (`process.env` in the extension). */
  env: NodeJS.ProcessEnv;
  /** Stable OpenCode Go session id (`x-opencode-session`). */
  sessionId?: string;
  /**
   * Persist a Claude grant the collector refreshed (Claude Code file + mirror).
   * Without it the collector never refreshes: an unpersisted rotation would
   * burn the refresh token.
   */
  onGrantRotated?: (kind: 'anthropic', oauth: { accessToken: string; refreshToken?: string; expiresAt?: number }) => Promise<void> | void;
  /**
   * ADDED (parity §9.1, §9.2): `GET /api/experimental/usage/limits` of the
   * location. When it answers `go`, that card replaces the key-based OpenCode
   * Go reading: it is the only source of `limited` / `resetsAt` / budgets.
   */
  usageLimits?: () => Promise<UsageLimitsInfo | null | undefined>;
  /**
   * ADDED (parity §9.2): the OpenCode Go key from the server credential store
   * (`GET /api/credential`, active `opencode` key). It outranks SecretStorage
   * and the environment, and it is never logged.
   */
  opencodeGoKey?: () => Promise<string | undefined>;
  /**
   * ADDED (multi-account): every OpenCode account (credential) of the server,
   * each with the gateway key behind it. One card is published per entry; the
   * `active` one is the credential the server sends requests with. Values are
   * only read here, never logged, never put on a message.
   */
  opencodeAccounts?: () => Promise<OpenCodeAccount[]>;
  /**
   * ADDED (multi-account): integration ids that take part in the account
   * switcher, in priority order (default `['opencode', 'opencode-go']`).
   */
  accountIntegrations?: string[];
}

/** ADDED (multi-account): one OpenCode account as the credential store reports it. */
export interface OpenCodeAccount {
  credentialID: string;
  integrationID: string;
  label: string;
  active: boolean;
  /** Gateway key. SECRET: never logged, never published. */
  key: string;
}

/**
 * ADDED (multi-account): the integrations holding OpenCode accounts, in the
 * order the collector prefers them (the desktop build stores both accounts
 * under `opencode`; the Go-only build uses `opencode-go`).
 */
export const DEFAULT_ACCOUNT_INTEGRATIONS: readonly string[] = ['opencode', 'opencode-go'];

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

/** Read every credential source once per poll. */
export interface CredentialSources {
  now: number;
  opencode: OpenCodeAuthStore;
  codexCli: CodexCliDocument | undefined;
  claude: ClaudeDocument | undefined;
  refs: Record<string, string>;
  records: Record<string, { kind?: string; payload: Record<string, string> }>;
  /** SecretStorage values, by key. */
  secrets: Record<string, string | undefined>;
}

export async function readCredentialSources(ctx: QuotaContext): Promise<CredentialSources> {
  const [opencodeText, refsText, ...rest] = await Promise.all([
    firstExisting(ctx.fs, ctx.opencodeAuthPaths),
    ctx.fs.read(ctx.dshCredentialsPath),
    ctx.fs.read(ctx.codexAuthPath),
    firstExisting(ctx.fs, ctx.claudeCredentialsPaths),
  ]);
  const codexText = rest[0];
  const claudeText = rest[1];

  const secrets: Record<string, string | undefined> = {};
  if (ctx.secrets) {
    const names = new Set<string>();
    for (const spec of Object.values(AUTH_SPECS)) names.add(spec.secretKey);
    names.add(ANTHROPIC_AUTH.secretKey);
    names.add(CODEX_AUTH.secretKey);
    for (const name of names) {
      try {
        const value = await ctx.secrets.get(name);
        if (typeof value === 'string' && value !== '') secrets[name] = value;
      } catch {
        // SecretStorage unavailable: the other sources still work.
      }
    }
  }

  return {
    now: ctx.now(),
    opencode: parseOpenCodeAuth(opencodeText),
    codexCli: parseCodexCliDocument(codexText),
    claude: parseClaudeDocument(claudeText),
    refs: parseRefs(refsText),
    records: parseRecords(refsText),
    secrets,
  };
}

async function firstExisting(fs: FileSystemLike, paths: string[]): Promise<string | undefined> {
  for (const path of paths) {
    const text = await fs.read(path);
    if (text !== undefined) return text;
  }
  return undefined;
}

/** SecretStorage, then environment, then the OpenCode store, then the DSH credential plane. */
export function resolveKey(
  spec: AuthSpec,
  sources: CredentialSources,
  env: NodeJS.ProcessEnv,
): { key: string; source: 'secret-storage' | 'env' | 'opencode' | 'dsh' } | undefined {
  const stored = sources.secrets[spec.secretKey];
  if (typeof stored === 'string' && stored !== '') return { key: stored, source: 'secret-storage' };
  for (const name of spec.envNames) {
    const value = env[name];
    if (typeof value === 'string' && value !== '') return { key: value, source: 'env' };
  }
  for (const storeKey of openCodeStoreKeys(spec.id, spec)) {
    const entry = sources.opencode[storeKey];
    const key = spec.kind === 'api-key' ? openCodeApiKey(entry) ?? openCodeAccessToken(entry) : openCodeAccessToken(entry);
    if (key !== undefined) return { key, source: 'opencode' };
  }
  for (const name of spec.envNames) {
    const ref = sources.refs[name];
    if (typeof ref === 'string' && ref !== '') return { key: ref, source: 'dsh' };
  }
  for (const storeKey of openCodeStoreKeys(spec.id, spec)) {
    const record = sources.records[storeKey] ?? sources.records[`llm-pi-ai/${storeKey}`];
    const payload = record?.kind === 'grant' ? record.payload : undefined;
    const key = payload?.access ?? payload?.key;
    if (typeof key === 'string' && key !== '') return { key, source: 'dsh' };
  }
  return undefined;
}

/**
 * The OpenCode store entry that holds a subscription credential: an `oauth`
 * grant, or an `api` key typed into the same slot (an Anthropic API key placed
 * on the OAuth route, which the adapter must refuse, not use).
 */
function subscriptionEntry(sources: CredentialSources, spec: AuthSpec): Record<string, any> | undefined {
  for (const storeKey of openCodeStoreKeys(spec.id, spec)) {
    const entry = sources.opencode[storeKey];
    if (!entry || typeof entry !== 'object') continue;
    if (entry.type !== 'oauth' && entry.type !== 'api') continue;
    if (typeof (entry as { access?: unknown }).access === 'string' || typeof (entry as { key?: unknown }).key === 'string') {
      return entry as Record<string, any>;
    }
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Credential resolution for the subscription families
// ---------------------------------------------------------------------------

export interface ClaudeCredential {
  access: string;
  plan: string | null;
  source: 'secret-storage' | 'opencode' | 'claude-cli' | 'env';
  expiresAt: number;
}

/**
 * The Claude subscription token to call the usage endpoint with.
 *
 * Order: SecretStorage → OpenCode `anthropic` grant → Claude Code store →
 * environment. The Claude Code store is refreshed (ten-minute margin) only when
 * it is the source, and the refreshed grant is written back and mirrored into
 * SecretStorage, exactly as `mirrorClaudeToken` keeps the store fresh.
 */
export async function resolveClaudeCredential(ctx: QuotaContext, sources: CredentialSources): Promise<ClaudeCredential | CliMissing> {
  const stored = sources.secrets[ANTHROPIC_AUTH.secretKey];
  if (typeof stored === 'string' && isSubscriptionToken(stored)) {
    return { access: stored, plan: null, source: 'secret-storage', expiresAt: jwtExpiry(stored) };
  }
  const entry = subscriptionEntry(sources, ANTHROPIC_AUTH);
  const entryAccess = entry ? openCodeAccessToken(entry as any) : undefined;
  if (entry && typeof entryAccess === 'string' && entryAccess !== '') {
    // A subscription grant, or a plain API key: `anthropicQuota` refuses the
    // key without calling the endpoint, which is the DSH behaviour.
    return {
      access: entryAccess,
      plan: typeof entry.subscriptionType === 'string' ? entry.subscriptionType : null,
      source: 'opencode',
      expiresAt: Number(entry.expires) > 0 ? Number(entry.expires) : jwtExpiry(entryAccess),
    };
  }
  if (sources.claude) {
    let doc = sources.claude;
    if (!isSubscriptionToken(doc.oauth.accessToken)) return { missing: 'no Claude subscription token (sk-ant-oat) on this machine' };
    try {
      const next = await ensureClaudeAccess(doc, {
        fetchImpl: ctx.fetchImpl,
        now: sources.now,
        persist: async (oauth) => {
          // Rotating a refresh token without persisting it would invalidate the
          // user's only grant, so persistence is required before the refresh.
          if (ctx.onGrantRotated === undefined) throw new Error('no persistence hook for the refreshed Claude grant');
          await ctx.onGrantRotated('anthropic', oauth);
        },
      });
      doc = { ...doc, oauth: next };
    } catch (error) {
      // A refresh failure is not fatal while the access token is still valid.
      const failed = error instanceof Error ? error.message : String(error);
      if (doc.oauth.expiresAt !== undefined && doc.oauth.expiresAt <= sources.now) return { missing: `Claude token expired (refresh failed: ${failed})` };
    }
    return {
      access: doc.oauth.accessToken,
      plan: doc.oauth.subscriptionType ?? null,
      source: 'claude-cli',
      expiresAt: doc.oauth.expiresAt ?? jwtExpiry(doc.oauth.accessToken),
    };
  }
  for (const name of ANTHROPIC_AUTH.envNames) {
    const value = ctx.env[name];
    if (typeof value === 'string' && value !== '') return { access: value, plan: null, source: 'env', expiresAt: 0 };
  }
  return { missing: 'no Claude subscription found (sign in, or run `claude auth login`)' };
}

export interface CodexCredential {
  access: string;
  accountId: string | null;
  plan: string | null;
  source: 'opencode' | 'codex-cli' | 'secret-storage';
  expiresAt: number;
  /** The freshest grant was the CLI file, and OpenCode's entry is older/absent. */
  needsSync: boolean;
}

/** The freshest Codex grant (§3.2 "freshest wins"), plus whether OpenCode lags behind. */
export function resolveCodexCredential(sources: CredentialSources): CodexCredential | CliMissing {
  const stored = sources.secrets[CODEX_AUTH.secretKey];
  const entry = codexOAuthEntry(sources);
  const entryAccess = entry ? openCodeAccessToken(entry as any) : undefined;
  const freshest = freshestCodexGrant(
    entry && entryAccess !== undefined
      ? { access: entryAccess, refresh: entry.refresh, expires: Number(entry.expires), accountId: typeof entry.accountId === 'string' ? entry.accountId : undefined }
      : undefined,
    sources.codexCli,
    sources.now,
  );
  const secretGrant = isSubscriptionToken(stored) || (typeof stored === 'string' && stored.split('.').length === 3) ? stored : undefined;
  if (freshest && (secretGrant === undefined || freshest.expiresHint >= jwtExpiry(secretGrant))) {
    const source = freshest.source === 'codex-cli' ? 'codex-cli' : entryAccess !== undefined ? 'opencode' : 'codex-cli';
    return {
      access: freshest.grant.access,
      accountId: freshest.grant.accountId ?? codexAccountIdFromTokens(sources.codexCli?.tokens) ?? null,
      plan: codexPlan(sources.codexCli?.tokens.id_token) ?? codexPlan(freshest.grant.access),
      source,
      expiresAt: freshest.expiresHint,
      needsSync: freshest.source === 'codex-cli' && entryAccess !== freshest.grant.access,
    };
  }
  if (secretGrant !== undefined) {
    return {
      access: secretGrant,
      accountId: codexAccountIdFromTokens({ access_token: secretGrant }),
      plan: codexPlan(secretGrant),
      source: 'secret-storage',
      expiresAt: jwtExpiry(secretGrant),
      needsSync: false,
    };
  }
  return { missing: 'no Codex/ChatGPT login found (sign in, or run `codex login`)' };
}

export interface CliMissing {
  missing: string;
}

function isMissing(value: unknown): value is CliMissing {
  return typeof value === 'object' && value !== null && typeof (value as CliMissing).missing === 'string';
}

/** The OpenCode entry that can hold a ChatGPT grant (an `oauth` entry only). */
function codexOAuthEntry(sources: CredentialSources): Record<string, any> | undefined {
  for (const storeKey of openCodeStoreKeys(CODEX_AUTH.id, CODEX_AUTH)) {
    const entry = sources.opencode[storeKey];
    if (entry && typeof entry === 'object' && entry.type === 'oauth' && typeof entry.access === 'string') return entry as Record<string, any>;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Collector
// ---------------------------------------------------------------------------

interface GoodReading {
  at: number;
  readAt: string;
  entry: QuotaProvider;
}

export interface CollectorOptions {
  /** Catalog provider label used when a card has none. */
  labelOf?: (kind: QuotaKind) => string;
  /** Model ids per OpenCode provider (used to keep empty cards informative). */
  catalogModels?: (providerID: string) => number | undefined;
}

export class QuotaCollector {
  private readonly good = new Map<string, GoodReading>();
  private readonly context: QuotaContext;
  private readonly options: CollectorOptions;
  private last: QuotaMessage | undefined;

  constructor(context: QuotaContext, options: CollectorOptions = {}) {
    this.context = context;
    this.options = options;
  }

  /** Last snapshot (served while a poll is in flight). */
  snapshot(): QuotaMessage | undefined {
    return this.last;
  }

  /** Seed the cache from a persisted snapshot so cards survive an extension restart. */
  seed(message: QuotaMessage | undefined): void {
    const providers = Array.isArray(message?.providers) ? message.providers : [];
    const now = this.context.now();
    for (const provider of providers) {
      if (!provider || typeof provider.id !== 'string' || !Array.isArray(provider.windows)) continue;
      // A seeded card is only kept for the stale window; otherwise a restart would
      // resurrect a reading from days ago.
      if (now - Date.parse(provider.readAt ?? '') > STALE_MAX_MS) continue;
      this.good.set(provider.id, {
        at: Date.parse(provider.readAt ?? '') || now,
        readAt: provider.readAt ?? new Date(now).toISOString(),
        entry: { ...provider, stale: false },
      });
    }
  }

  /** One collection pass; `active` is the model of the conversation currently shown. */
  async collect(active?: { providerID?: string; modelID?: string }): Promise<QuotaMessage> {
    const ctx = this.context;
    const sources = await readCredentialSources(ctx);
    const activeKind = quotaKindOfModel(active?.providerID, active?.modelID);
    const kinds = this.kindsToCollect(sources, activeKind);

    // ADDED (multi-account): the OpenCode accounts can be read once per poll.
    const accounts = await this.readAccounts();

    const entries: QuotaProvider[] = [];
    const seenCards = new Set<string>();
    for (const kind of kinds) {
      if (kind === 'opencode-go') {
        // One card per Go-capable account: the Go windows (and the Console
        // budgets) belong to the signed-in workspace, which every account of
        // the integration shares, so each card is keyed to its own credential
        // and only the active one carries the budgets.
        for (const card of await this.describeAccounts(accounts, sources, activeKind)) {
          if (!seenCards.has(card.id)) {
            seenCards.add(card.id);
            entries.push(card);
          }
        }
        continue;
      }
      const entry = await this.describe(kind, sources);
      if (entry && !seenCards.has(entry.id)) {
        seenCards.add(entry.id);
        entries.push(entry);
      }
    }

    // Only cards that answer are published; when none does, the failures are,
    // so the panel can say why it is empty. A vendor that answered without a
    // percentage (a balance-only account, an API key with no quota endpoint) is
    // an answer too: it is published with its reason instead of vanishing.
    const ok = entries.filter((entry) => entry.status === 'ok');
    const visible = ok.length > 0 ? ok : entries.filter((entry) => entry.status === 'error');
    const activeCard = accountCardFor(visible, active);
    visible.sort((a, b) => {
      // ADDED: the active account of the active family leads its group.
      const aActive = (a.kind === activeKind ? 1 : 0) + (activeCard !== undefined && a.id === activeCard.id ? 2 : 0);
      const bActive = (b.kind === activeKind ? 1 : 0) + (activeCard !== undefined && b.id === activeCard.id ? 2 : 0);
      if (aActive !== bActive) return bActive - aActive;
      return a.label.localeCompare(b.label);
    });

    const activeProvider = pickQuotaProvider(visible, active);
    const message: QuotaMessage = {
      type: 'quota',
      providers: visible,
      activeProviderID: activeProvider?.id,
      generatedAt: new Date(sources.now).toISOString(),
    };
    // ADDED (parity §8.1): the Console budgets ride on the quota snapshot.
    // ADDED (multi-account): they belong to the active account card, so a
    // reading taken for one account never decorates another account's card.
    const activeAccount = activeProvider?.account;
    const budgets =
      activeAccount !== undefined && this.accountBudgets.size > 0
        ? (this.accountBudgets.get(activeProvider?.id ?? '') ?? [])
        : (this.consoleBudgets ?? []);
    if (budgets.length > 0) {
      message.consoleBudgets = budgets;
    }
    const meter = meterPercentOf(activeProvider);
    if (meter !== undefined) message.meterPct = meter;
    this.last = message;
    return message;
  }

  /**
   * Which families to poll.
   *
   * The six key-based vendors are all polled: with no credential the adapter
   * answers `MissingCredential` and the card is not published, exactly like the
   * DSH plugin, where "an instance with no key is not published at all". The two
   * subscription families are polled when any of their stores exists (the DSH
   * `claudeCliQuota`/`codexCliQuota` cards, which appear without a profile).
   */
  private kindsToCollect(sources: CredentialSources, activeKind: QuotaKind | undefined): QuotaKind[] {
    const kinds: QuotaKind[] = [];
    for (const kind of Object.keys(AUTH_SPECS) as Array<Exclude<QuotaKind, 'anthropic' | 'openai-codex'>>) {
      kinds.push(kind);
    }
    const subscription: QuotaKind[] = ['anthropic', 'openai-codex'];
    for (const kind of subscription) {
      if (this.hasCredential(kind, sources)) kinds.push(kind);
    }
    if (activeKind && !kinds.includes(activeKind)) kinds.push(activeKind);
    return kinds;
  }

  /** Whether a subscription family still needs to be measured at all. */
  private hasCredential(kind: QuotaKind, sources: CredentialSources): boolean {
    if (kind === 'anthropic') {
      const stored = sources.secrets[ANTHROPIC_AUTH.secretKey];
      return (
        isSubscriptionToken(stored) ||
        subscriptionEntry(sources, ANTHROPIC_AUTH) !== undefined ||
        sources.claude !== undefined ||
        ANTHROPIC_AUTH.envNames.some((name) => (this.context.env[name] ?? '') !== '')
      );
    }
    if (kind === 'openai-codex') {
      // An API key is not a ChatGPT subscription: only a grant (or a CLI file) counts.
      return codexOAuthEntry(sources) !== undefined || sources.codexCli !== undefined;
    }
    // A key-based vendor is always polled: without a key the adapter answers
    // `MissingCredential` and nothing is published.
    const spec = AUTH_SPECS[kind as Exclude<QuotaKind, 'anthropic' | 'openai-codex'>];
    return spec !== undefined;
  }

  /**
   * ADDED (multi-account): every OpenCode account card.
   *
   * - No account API, or no account with a usable key: the single legacy
   *   `opencode-go` card, exactly as before.
   * - Otherwise one card per credential (`opencode-go:<credentialID>`), each
   *   measured with **its own** key through `…/inference/go/v1/usage`, so two
   *   accounts show two different percentages.
   * - When `usage/limits` reports the Go windows they fill every card (the
   *   server only knows the active account). Cards of an inactive account then
   *   keep their own key reading, which is the per-account truth; the active
   *   card gets the server windows (`limited`, `resetsAt`).
   */
  private async describeAccounts(
    accounts: OpenCodeAccount[],
    sources: CredentialSources,
    activeKind: QuotaKind | undefined,
  ): Promise<QuotaProvider[]> {
    const keyed = accounts.filter((account) => typeof account.key === 'string' && account.key !== '');
    if (keyed.length === 0) {
      const single = await this.describe('opencode-go', sources);
      return single ? [single] : [];
    }
    const activeID = keyed.find((account) => account.active)?.credentialID;
    const cards: QuotaProvider[] = [];
    for (const account of keyed) {
      const isActive = account.credentialID === activeID;
      const card =
        isActive && activeKind === 'opencode-go'
          ? await this.describeAccount('opencode-go', sources, account, true)
          : await this.describeAccount('opencode-go', sources, account, false);
      if (card) cards.push(card);
    }
    return cards;
  }

  /**
   * One account card: cache, adapter (this account's key), stale fallback and
   * finalisation — the pre-existing `describe` pipeline, addressed by the card
   * id `opencode-go:<credentialID>` so the cache stays per account.
   */
  private async describeAccount(
    kind: QuotaKind,
    sources: CredentialSources,
    account: OpenCodeAccount,
    preferServer: boolean,
  ): Promise<QuotaProvider | undefined> {
    const cardID = opencodeAccountCardID(account.integrationID, account.credentialID);
    const label = opencodeAccountLabel({ credentialID: account.credentialID, label: account.label });
    const cached = this.good.get(cardID);
    const shell = { ...providerShell(cardID, label, kind), account: { credentialID: account.credentialID, label: account.label, active: account.active === true } };

    let result: AdapterResult | undefined;
    try {
      let fromServer: AdapterResult | undefined;
      if (preferServer) {
        const card = await this.limitsCard(sources.now);
        if (card) {
          fromServer = { status: 'ok', mapping: card };
          const windows = card.windows.length;
          if (windows > 0) this.accountBudgets.set(cardID, this.consoleBudgets);
        }
      }
      result = fromServer ?? (await opencodeGoQuota(account.key, { fetchImpl: this.context.fetchImpl, sessionId: this.context.sessionId }));
      if (result.status === 'ok' && result.mapping.windows.length === 0) {
        // Nothing measured with this account's key: keep the server windows.
        const shared = await this.limitsCard(sources.now);
        if (shared) result = { status: 'ok', mapping: shared };
      }
    } catch (error) {
      if (error instanceof MissingCredential) return undefined;
      result = { status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }

    const entry = applyResult(shell, result);
    if (entry.account) entry.account.active = account.active === true;
    if (entry.status === 'ok') {
      const readAt = new Date(sources.now).toISOString();
      this.good.set(cardID, { at: sources.now, readAt, entry: clone(entry) });
      return finalize(entry, kind, readAt, false, entry.plan ?? null);
    }
    if (cached && sources.now - cached.at < STALE_MAX_MS) {
      const fallback = finalize(cached.entry, kind, cached.readAt, true, cached.entry.plan ?? null);
      if (fallback.account) fallback.account.active = account.active === true;
      return fallback;
    }
    return finalize(entry, kind, null, false, entry.plan ?? null);
  }

  /** ADDED: the accounts of the server credential store (read once per poll). */
  private async readAccounts(): Promise<OpenCodeAccount[]> {
    if (!this.context.opencodeAccounts) return this.cachedAccounts ?? [];
    try {
      const accounts = await this.context.opencodeAccounts();
      const integrations = this.context.accountIntegrations ?? DEFAULT_ACCOUNT_INTEGRATIONS;
      const kept = (Array.isArray(accounts) ? accounts : [])
        .filter((account) => account && typeof account === 'object' && integrations.includes(account.integrationID))
        .filter((account) => typeof account.credentialID === 'string' && account.credentialID !== '');
      this.cachedAccounts = kept;
      return kept;
    } catch {
      // A failed credential read must not empty the panel: reuse the last good list.
      return this.cachedAccounts ?? [];
    }
  }

  /** ADDED (multi-account): forget cached account keys after a credential switch. */
  invalidateAccounts(): void {
    this.cachedAccounts = undefined;
    this.cachedGoKey = undefined;
    this.cachedGoKeyAt = 0;
  }

  private cachedAccounts: OpenCodeAccount[] | undefined;

  /** ADDED (multi-account): budgets are attached to the active account card. */
  private readonly accountBudgets = new Map<string, QuotaMessage['consoleBudgets']>();

  /** One card: cache policy, adapter, stale fallback, finalisation. */
  private async describe(kind: QuotaKind, sources: CredentialSources): Promise<QuotaProvider | undefined> {    const label = this.options.labelOf?.(kind) ?? DEFAULT_LABELS[kind];
    const cached = this.good.get(kind);
    const refreshMs = kind === 'anthropic' ? ANTHROPIC_REFRESH_MS : 0;
    if (cached && refreshMs > 0 && sources.now - cached.at < refreshMs) {
      return finalize(cached.entry, kind, cached.readAt, true, cached.entry.plan ?? null);
    }

    let entry: QuotaProvider | undefined;
    try {
      entry = await this.measure(kind, sources, label);
    } catch (error) {
      entry = { ...providerShell(kind, label, kind), status: 'error', reason: error instanceof Error ? error.message : String(error) };
    }

    if (entry && entry.status === 'ok') {
      const readAt = new Date(sources.now).toISOString();
      this.good.set(kind, { at: sources.now, readAt, entry: clone(entry) });
      return finalize(entry, kind, readAt, false, entry.plan ?? null);
    }
    if (cached && sources.now - cached.at < STALE_MAX_MS) {
      return finalize(cached.entry, kind, cached.readAt, true, cached.entry.plan ?? null);
    }
    return entry ? finalize(entry, kind, null, false, entry.plan ?? null) : undefined;
  }

  private async measure(kind: QuotaKind, sources: CredentialSources, label: string): Promise<QuotaProvider | undefined> {
    const ctx: AdapterContext = { fetchImpl: this.context.fetchImpl, sessionId: this.context.sessionId };
    const shell = { ...providerShell(kind, label, kind) };

    let result: AdapterResult | undefined;
    try {
      result = await this.measureWith(kind, sources, ctx);
    } catch (error) {
      // No credential: the vendor is not published at all (DSH rule).
      if (error instanceof MissingCredential) return undefined;
      throw error;
    }
    if (!result) return undefined;
    return applyResult(shell, result);
  }

  private async measureWith(kind: QuotaKind, sources: CredentialSources, ctx: AdapterContext): Promise<AdapterResult | undefined> {
    if (kind === 'anthropic') {
      // Precedence of docs §5.1: SecretStorage, then OpenCode, then the Claude
      // Code store, then the environment; an API key is refused by the adapter.
      const spec = ANTHROPIC_AUTH;
      const stored = sources.secrets[spec.secretKey];
      if (typeof stored === 'string' && stored !== '') return anthropicQuota({ access: stored }, ctx);
      const entry = subscriptionEntry(sources, spec);
      const entryAccess = entry ? openCodeAccessToken(entry as any) : undefined;
      if (typeof entryAccess === 'string' && entryAccess !== '') {
        const plan = typeof entry?.subscriptionType === 'string' ? entry.subscriptionType : null;
        return anthropicQuota({ access: entryAccess, plan }, ctx);
      }
      const credential = await resolveClaudeCredential(this.context, sources);
      if (isMissing(credential)) return { status: 'unavailable', reason: credential.missing };
      const result = await anthropicQuota(credential, ctx);
      if (result.status === 'ok') result.mapping.plan = result.mapping.plan ?? credential.plan;
      return result;
    }
    if (kind === 'openai-codex') {
      const credential = resolveCodexCredential(sources);
      if (isMissing(credential)) return { status: 'unavailable', reason: credential.missing };
      const result = await codexQuota({ access: credential.access, accountId: credential.accountId }, ctx);
      if (result.status === 'ok') result.mapping.plan = result.mapping.plan ?? credential.plan;
      return result;
    }
    if (kind === 'opencode-go') {
      return this.measureOpencodeGo(sources, ctx);
    }
    const spec = AUTH_SPECS[kind as Exclude<QuotaKind, 'anthropic' | 'openai-codex'>];
    const resolved = resolveKey(spec, sources, this.context.env);
    const adapter = ADAPTERS[kind];
    if (!adapter) return undefined;
    if (!resolved) throw new MissingCredential();
    return adapter(resolved.key, ctx);
  }

  /**
   * ADDED (parity §8.2): OpenCode Go, in the documented order.
   *
   * 1. `GET /api/experimental/usage/limits` → `data.go` (rolling / weekly /
   *    monthly with `limited` + `resetsAt`, plus the Console budgets). This is
   *    what the desktop's Go meter shows and the only source of "limited".
   * 2. Otherwise the gateway key from `GET /api/credential` (the active
   *    `opencode` key credential, §9.2), then SecretStorage, then the
   *    environment, against `https://opencode.ai/inference/go/v1/usage`.
   *
   * The Console budgets of (1) are kept on the card (`budgets`) so the
   * `quota` message carries them with the Go windows.
   */
  private async measureOpencodeGo(sources: CredentialSources, ctx: AdapterContext): Promise<AdapterResult | undefined> {
    const fromServer = await this.limitsCard(sources.now);
    if (fromServer) {
      return { status: 'ok', mapping: fromServer };
    }
    const spec = AUTH_SPECS['opencode-go'];
    let key: string | undefined;
    const stored = sources.secrets[spec.secretKey];
    if (typeof stored === 'string' && stored !== '') {
      key = stored;
    } else {
      key = await this.serverGoKey();
      if (key === undefined) {
        for (const name of spec.envNames) {
          const value = this.context.env[name];
          if (typeof value === 'string' && value !== '') {
            key = value;
            break;
          }
        }
      }
    }
    if (key === undefined) {
      // No Console session and no key: the card is not published at all.
      throw new MissingCredential();
    }
    return opencodeGoQuota(key, ctx);
  }

  /** The Go card built from `usage/limits`, or `undefined` when it has no `go` windows. */
  private async limitsCard(now: number): Promise<QuotaMapping | undefined> {
    if (!this.context.usageLimits) return undefined;
    let info: UsageLimitsInfo | null | undefined;
    try {
      info = await this.context.usageLimits();
    } catch {
      return undefined;
    }
    const card = opencodeGoCard(info, now);
    if (!card) return undefined;
    if (card.windows.length > 0) {
      this.consoleBudgets = card.budgets ?? [];
    }
    // A `go` object without any numeric window still means "signed in, nothing
    // used yet" only when the server reported at least one meter; otherwise the
    // key-based reading is the better answer.
    if (card.windows.length === 0) return undefined;
    return {
      windows: card.windows.map((window) => ({
        label: window.label,
        key: window.key,
        usedPct: window.usedPct,
        resetsAt: window.resetsAt,
      })),
      plan: card.plan ?? 'Go',
    };
  }

  /** Console budgets of the last `usage/limits` reading (published on the Go card). */
  consoleBudgets: QuotaMessage['consoleBudgets'] = [];

  /** The Go key from the server credential store, cached for `GO_KEY_TTL_MS`. */
  private async serverGoKey(): Promise<string | undefined> {
    if (!this.context.opencodeGoKey) return undefined;
    const now = this.context.now();
    if (this.cachedGoKey !== undefined && now - this.cachedGoKeyAt < GO_KEY_TTL_MS) {
      return this.cachedGoKey.key;
    }
    try {
      const key = await this.context.opencodeGoKey();
      this.cachedGoKey = key === undefined ? undefined : { key };
      this.cachedGoKeyAt = now;
      return key;
    } catch {
      return undefined;
    }
  }

  private cachedGoKey: { key: string } | undefined;
  private cachedGoKeyAt = 0;
}

/** How long a key read from `GET /api/credential` is reused (no secret is stored). */
export const GO_KEY_TTL_MS = 5 * 60 * 1000;

const DEFAULT_LABELS: Record<QuotaKind, string> = {
  'opencode-go': 'OpenCode Go',
  anthropic: 'Claude',
  'openai-codex': 'Codex (ChatGPT)',
  minimax: 'MiniMax',
  zai: 'Z.ai (GLM)',
  'github-copilot': 'GitHub Copilot',
  openrouter: 'OpenRouter',
  moonshot: 'Moonshot / Kimi',
};

function clone(entry: QuotaProvider): QuotaProvider {
  return { ...entry, windows: (entry.windows ?? []).map((window: QuotaWindow) => ({ ...window })) };
}

/** `applyMapping` of the DSH plugin: an empty `ok` card becomes `unavailable`. */
export function applyResult(shell: QuotaProvider, result: AdapterResult): QuotaProvider {
  if (result.status !== 'ok') {
    return { ...shell, status: result.status, reason: result.reason, windows: [] };
  }
  const { mapping } = result;
  const entry: QuotaProvider = { ...shell, windows: mapping.windows.map((window) => ({ ...window })) };
  if (mapping.plan !== undefined) entry.plan = mapping.plan;
  if (mapping.reason) {
    entry.status = 'unavailable';
    entry.reason = mapping.reason;
  }
  if (entry.windows.length === 0 && entry.status === 'ok') {
    entry.status = 'unavailable';
    entry.reason = entry.reason ?? 'The provider returned no window';
  }
  return entry;
}

function finalize(
  entry: QuotaProvider,
  kind: QuotaKind,
  readAt: string | null,
  stale: boolean,
  plan: string | null,
): QuotaProvider {
  return {
    ...clone(entry),
    id: entry.id || kind,
    kind,
    plan: entry.plan ?? plan,
    stale,
    readAt,
  };
}

/** Convenience: one collection pass with a fresh context. */
export async function collectOnce(
  context: QuotaContext,
  active?: { providerID?: string; modelID?: string },
  options: CollectorOptions = {},
): Promise<QuotaMessage> {
  return new QuotaCollector(context, options).collect(active);
}

/** Worst utilisation of a card (exported for the UI tests). */
export { worstPercent };
