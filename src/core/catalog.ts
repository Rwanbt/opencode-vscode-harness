import { FormField, IntegrationInfo, IntegrationMethod, ModelInfo, ProviderInfo } from './types';

/**
 * Pure helpers behind the model/provider picker.
 *
 * Two behaviours of the 2.5.x server shape this module:
 *
 * 1. **A location's catalog is built lazily.** The first `GET /api/model` for a
 *    directory that was never seen boots the location's config services and can
 *    answer an empty (or partial) list; later calls return the full catalog
 *    (`provider.updated`/`model.updated` are published when it settles). The
 *    extension therefore *polls until the list stops growing* instead of
 *    trusting the first answer, which was what left the panel with "no models"
 *    after a window reload.
 * 2. **Model ids are not unique across providers.** `GET /api/model` returns one
 *    entry per provider/model pair, and the same text model can appear under
 *    several providers (`opencode-go`, `opencode`, …). The picker has to key
 *    models by `providerID/modelID`, never by `id` alone.
 */

/** `/a/b/` and `/a/b` are the same location; the cache key must agree. */
export function locationKey(directory: string): string {
  return directory.replace(/\/+$/, '') || '/';
}

/** Provider activation that actually yields models for a session. */
export function isProviderUsable(provider: ProviderInfo): boolean {
  return provider.activation !== 'disabled';
}

/**
 * Models the picker should offer: chat models of a usable provider. The server
 * already defaults `GET /api/model` to `type=chat`; non-chat types (embeddings,
 * decisions, images) are filtered here too so a catalog fetched with explicit
 * types never leaks into the picker.
 */
export function selectableModels(models: readonly ModelInfo[], providers: readonly ProviderInfo[] = []): ModelInfo[] {
  const disabled = new Set(providers.filter((provider) => !isProviderUsable(provider)).map((provider) => provider.id));
  return models.filter((model) => {
    if (disabled.has(model.providerID)) {
      return false;
    }
    if (model.type !== undefined && model.type !== 'chat') {
      return false;
    }
    return model.enabled !== false;
  });
}

/**
 * Removes duplicate models within one provider. The catalog can repeat a model
 * when several variants/overlays resolve to the same id; keeping the first keeps
 * the order the server chose (newest first).
 */
export function dedupeModels(models: readonly ModelInfo[]): ModelInfo[] {
  const seen = new Set<string>();
  const result: ModelInfo[] = [];
  for (const model of models) {
    const key = `${model.providerID}/${model.id}`;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(model);
  }
  return result;
}

/** Human-readable provider label, preferring the server's own name. */
export function providerLabel(providerID: string, providers: readonly ProviderInfo[] = []): string {
  const provider = providers.find((entry) => entry.id === providerID);
  return provider?.name ?? providerID;
}

/** Distinct provider ids of a model list, in first-seen order. */
export function providerIDsOf(models: readonly ModelInfo[]): string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const model of models) {
    if (!seen.has(model.providerID)) {
      seen.add(model.providerID);
      ids.push(model.providerID);
    }
  }
  return ids;
}

export interface CatalogSnapshot {
  models: ModelInfo[];
  providers: ProviderInfo[];
}

/**
 * State of the "wait until the location catalog is ready" loop.
 *
 * The loop stops on the first answer that is consistent (models resolve to
 * providers) and did not grow compared with the previous poll, or when the
 * server actively reports the same count a few times. A server that answers an
 * empty catalog for a location with *configured* providers is still warming up:
 * `provider.updated`/`model.updated` are published afterwards.
 */
export class CatalogReadiness {
  private previous = -1;
  private stable = 0;
  /** Highest count seen in one poll; the server can briefly publish fewer mid-boot. */
  private peak = 0;

  /**
   * How many empty answers to tolerate before stopping. The first poll of a
   * fresh location is normally empty, the second or third already partial.
   */
  maxEmptyPolls = 3;

  /** Largest catalog seen: the server only grows a location's catalog while it boots. */
  private best = 0;
  /** Last smaller-than-peak answer, and how many times in a row it repeated. */
  private dip: number | undefined;
  private dips = 0;

  /** Feeds one poll; `true` when the caller can stop polling. */
  observe(snapshot: { models: readonly ModelInfo[]; providers: readonly ProviderInfo[] }): boolean {
    const count = snapshot.models.length;
    if (count === 0) {
      // An empty catalog is never trusted, but it must not block either.
      this.stable += 1;
      this.previous = 0;
      return this.stable >= this.maxEmptyPolls;
    }
    // Every comparison below uses the state of the *previous* poll.
    const grew = count > this.previous;
    const atPeak = count >= this.peak;
    if (atPeak) {
      this.stable += 1;
      this.dip = undefined;
      this.dips = 0;
    } else {
      // The catalog shrank: the server is still publishing providers one at a
      // time, so this answer is not the final catalog. Remember the dip and
      // wait for it to repeat before settling.
      this.dips = count === this.dip ? this.dips + 1 : 1;
      this.dip = count;
    }
    this.previous = count;
    this.peak = Math.max(this.peak, count);
    this.best = this.peak;
    if (grew) {
      // More models than before: the location is still booting.
      return false;
    }
    if (!atPeak) {
      return this.dips >= 2;
    }
    return this.stable >= 2;
  }

  get settled(): boolean {
    return this.best > 0;
  }

  /** Diagnostic snapshot (used by tests and the output channel). */
  get state(): { stable: number; previous: number; peak: number } {
    return { stable: this.stable, previous: this.previous, peak: this.peak };
  }
}

// ---------------------------------------------------------------------------
// Provider connections

export type AuthMethodKind = 'oauth' | 'key' | 'external' | 'command' | 'env';

/** One entry of the "how do you want to connect?" list of a provider. */
export interface AuthMethodOption {
  /** `method.id` for oauth/external/command methods, `key`/`env` for the others. */
  id: string;
  kind: AuthMethodKind;
  label: string;
  /** Needs a form before the call (external/oauth with a form). */
  fields: FormField[];
  /** Fields that are visible given the current answers. */
  command?: string[];
}

/**
 * Title for a connect method. The server leaves `label` empty for the plain
 * "API key" method, so a stable default is derived from the kind.
 */
export function methodLabel(method: IntegrationMethod, integrationName?: string): string {
  const prefix = integrationName ? `${integrationName} — ` : '';
  switch (method.type) {
    case 'key':
      return method.label ? `${prefix}${method.label}` : `${prefix}API key`;
    case 'oauth':
      return method.label ? `${prefix}${method.label}` : `${prefix}Sign in with OAuth`;
    case 'external':
      return method.label ? `${prefix}${method.label}` : `${prefix}Local credentials`;
    case 'command':
      return method.label ? `${prefix}${method.label}` : `${prefix}Run ${(method.command ?? []).join(' ')}`;
    case 'env':
      return `${prefix}Environment variable (${(method.names ?? []).join(', ')})`;
    default:
      return prefix.trim() || 'Connect';
  }
}

/**
 * Auth methods of an integration, ordered the way the desktop dialog shows them:
 * interactive sign-ins first, then API keys, then local tools, then env vars.
 */
export function authMethods(integration: IntegrationInfo, connectionCount = integration.connections.length): AuthMethodOption[] {
  if (connectionCount > 0) {
    // An integration that already has a connection is "connected"; adding a
    // second one is only offered for the methods that allow it (key/oauth).
    return methods(integration).filter((method) => method.kind === 'key' || method.kind === 'oauth');
  }
  return methods(integration);
}

function methods(integration: IntegrationInfo): AuthMethodOption[] {
  const order: Record<AuthMethodKind, number> = { oauth: 0, key: 1, external: 2, command: 3, env: 4 };
  return (integration.methods ?? [])
    .map((method): AuthMethodOption => {
      switch (method.type) {
        case 'oauth':
          return { id: method.id, kind: 'oauth', label: methodLabel(method, integration.name), fields: visibleFields(method.form) };
        case 'external':
          return { id: method.id, kind: 'external', label: methodLabel(method, integration.name), fields: visibleFields(method.form) };
        case 'command':
          return { id: method.id, kind: 'command', label: methodLabel(method, integration.name), fields: [], command: method.command };
        case 'env':
          return { id: 'env', kind: 'env', label: methodLabel(method, integration.name), fields: [] };
        case 'key':
        default:
          return { id: 'key', kind: 'key', label: methodLabel(method, integration.name), fields: visibleFields(method.form) };
      }
    })
    .sort((left, right) => order[left.kind] - order[right.kind]);
}

/**
 * Applies the `when` conditions of a form to its fields, keeping hidden fields
 * (`server` URLs) and the fields the visible ones depend on.
 */
export function visibleFields(fields: FormField[] | undefined, answers: Record<string, unknown> = {}): FormField[] {
  if (!fields || fields.length === 0) {
    return [];
  }
  const hiddenKeys = new Set(fields.filter((field) => field.hidden === true).map((field) => field.key));
  return fields.filter((field) => {
    if (field.hidden === true) {
      return true;
    }
    if (!field.when || field.when.length === 0) {
      return true;
    }
    return field.when.every((condition) => {
      if (hiddenKeys.has(condition.key) && !(condition.key in answers)) {
        // A hidden field's default counts as its answer.
        const source = fields.find((candidate) => candidate.key === condition.key);
        return matches(condition.op, source?.default, condition.value);
      }
      return matches(condition.op, answers[condition.key], condition.value);
    });
  });
}

function matches(op: 'eq' | 'neq', actual: unknown, expected: unknown): boolean {
  const equal = actual === expected || (actual !== undefined && String(actual) === String(expected));
  return op === 'eq' ? equal : !equal;
}

/**
 * The integration a provider authenticates through. Providers carry
 * `integrationID`; a few (plugin providers) do not, in which case the id is
 * tried directly. Returns `undefined` when the provider cannot be connected
 * through the integration API.
 */
export function integrationIDFor(provider: ProviderInfo): string | undefined {
  const id = provider.integrationID ?? provider.id;
  return id !== undefined && id !== '' ? id : undefined;
}

/** Providers paired with the integration that can (re)connect them. */
export function connectableProviders(providers: readonly ProviderInfo[], integrations: readonly IntegrationInfo[]): Array<{ provider: ProviderInfo; integration: IntegrationInfo }> {
  const byID = new Map(integrations.map((integration) => [integration.id, integration]));
  const result: Array<{ provider: ProviderInfo; integration: IntegrationInfo }> = [];
  for (const provider of providers) {
    const integrationID = provider.integrationID;
    if (!integrationID) {
      continue;
    }
    const integration = byID.get(integrationID);
    if (integration) {
      result.push({ provider, integration });
    }
  }
  return result;
}

/**
 * Integrations worth listing in a "connect another provider" search: those with
 * methods, ordered by whether they are already connected, then by name.
 */
export function searchableIntegrations(integrations: readonly IntegrationInfo[], query: string): IntegrationInfo[] {
  const needle = query.trim().toLowerCase();
  const matching = integrations.filter((integration) => {
    if ((integration.methods ?? []).length === 0) {
      return false;
    }
    if (needle === '') {
      return true;
    }
    return integration.name.toLowerCase().includes(needle) || integration.id.toLowerCase().includes(needle);
  });
  return matching
    .slice()
    .sort((left, right) => {
      const connected = Number(right.connections.length > 0) - Number(left.connections.length > 0);
      return connected !== 0 ? connected : left.name.localeCompare(right.name);
    });
}

/** Short "connected / needs a key" detail for a provider row. */
export function connectionSummary(integration: IntegrationInfo | undefined): { connected: boolean; detail: string } {
  if (!integration) {
    return { connected: false, detail: '' };
  }
  const credential = integration.connections.find((connection) => connection.type === 'credential');
  if (credential) {
    const needsAuth = credential.status?.status === 'needs_auth' ? credential.status.message : undefined;
    return { connected: needsAuth === undefined, detail: needsAuth ?? credential.label };
  }
  const env = integration.connections.find((connection) => connection.type === 'env');
  if (env) {
    return { connected: env.status?.status !== 'needs_auth', detail: env.name };
  }
  return { connected: false, detail: '' };
}

/**
 * ADDED (parity): the subscription an Anthropic/OpenAI provider row is served
 * by, so the UI can merge the Claude / Codex account cards (`accounts`
 * message) into the providers panel. `undefined` for every other provider.
 */
export function subscriptionOf(providerID: string): 'claude' | 'codex' | undefined {
  const id = providerID.toLowerCase();
  if (id === 'anthropic' || id === 'claude' || id === 'claude-agent') return 'claude';
  if (id === 'openai' || id === 'chatgpt' || id === 'codex') return 'codex';
  return undefined;
}

/**
 * Rows of the model picker's "providers" section: the server's provider
 * definitions (so a provider that needs a key can be reached from the picker)
 * plus any provider that only shows up through its models (plugin providers
 * without an integration).
 */
export function providerRowsOf(
  models: ReadonlyArray<{ providerID: string }>,
  providers: readonly ProviderInfo[],
  integrations: readonly IntegrationInfo[],
): Array<{ id: string; name: string; integrationID?: string; connected: boolean; detail?: string; modelCount: number; subscription?: 'claude' | 'codex' }> {
  const counts = new Map<string, number>();
  for (const model of models) {
    counts.set(model.providerID, (counts.get(model.providerID) ?? 0) + 1);
  }
  const byIntegration = new Map(integrations.map((integration) => [integration.id, integration]));
  const seen = new Set<string>();
  const rows: Array<{ id: string; name: string; integrationID?: string; connected: boolean; detail?: string; modelCount: number; subscription?: 'claude' | 'codex' }> = [];
  for (const provider of providers) {
    if (seen.has(provider.id)) {
      continue;
    }
    seen.add(provider.id);
    const integration = provider.integrationID ? byIntegration.get(provider.integrationID) : undefined;
    const summary = connectionSummary(integration);
    const row: { id: string; name: string; integrationID?: string; connected: boolean; detail?: string; modelCount: number; subscription?: 'claude' | 'codex' } = {
      id: provider.id,
      name: provider.name,
      integrationID: provider.integrationID,
      connected: integration ? summary.connected : isProviderUsable(provider),
      detail: summary.detail || undefined,
      modelCount: counts.get(provider.id) ?? 0,
    };
    const subscription = subscriptionOf(provider.id);
    if (subscription) row.subscription = subscription;
    rows.push(row);
  }
  for (const model of models) {
    if (seen.has(model.providerID)) {
      continue;
    }
    seen.add(model.providerID);
    const row: { id: string; name: string; connected: boolean; modelCount: number; subscription?: 'claude' | 'codex' } = { id: model.providerID, name: model.providerID, connected: true, modelCount: counts.get(model.providerID) ?? 0 };
    const subscription = subscriptionOf(model.providerID);
    if (subscription) row.subscription = subscription;
    rows.push(row);
  }
  return rows.sort((left, right) => right.modelCount - left.modelCount || left.name.localeCompare(right.name));
}
