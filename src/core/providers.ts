import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { AuthMethodOption, authMethods, connectionSummary, methodLabel } from './catalog';
import { FormValue, OpenCodeClient } from './opencodeClient';
import { IntegrationInfo, OAuthAttempt, ProviderInfo } from './types';

/** One row of the provider/connection catalog sent to the UI. */
export interface ProviderEntry {
  id: string;
  name: string;
  providerIDs: string[];
  connected: boolean;
  connections: Array<{ id: string; label: string; method: 'key' | 'oauth' | 'external' }>;
  methods: AuthMethodOption[];
}

/** One step of a provider sign-in, as forwarded to the UI. */
export interface ProviderAuthEvent {
  phase: 'url' | 'waiting' | 'code' | 'done' | 'error';
  integrationID: string;
  methodID?: string;
  url?: string;
  instructions?: string;
  attemptID?: string;
  message?: string;
}

/** `ProviderAuthEvent` → the `provider-auth` webview message (kept in one place). */
export function providerAuthMessage(event: ProviderAuthEvent): {
  type: 'provider-auth';
  phase: ProviderAuthEvent['phase'];
  integrationID: string;
  methodID?: string;
  url?: string;
  instructions?: string;
  attemptID?: string;
  message?: string;
} {
  return {
    type: 'provider-auth',
    phase: event.phase,
    integrationID: event.integrationID,
    ...(event.methodID !== undefined ? { methodID: event.methodID } : {}),
    ...(event.url !== undefined ? { url: event.url } : {}),
    ...(event.instructions !== undefined ? { instructions: event.instructions } : {}),
    ...(event.attemptID !== undefined ? { attemptID: event.attemptID } : {}),
    ...(event.message !== undefined ? { message: event.message } : {}),
  };
}

/** What the connect flow needs from the extension host. */
export interface ProviderHost {
  log: (message: string) => void;
  /** Opens the OAuth URL in the user's browser; resolves `false` if it could not. */
  openExternal: (url: string) => Promise<boolean> | boolean;
  /** Asks for an API key (modal input). `prompt: true` renders a password input. */
  promptInput: (options: { title: string; prompt: string; placeHolder?: string; password?: boolean; value?: string }) => Promise<string | undefined>;
  /** Copies text to the clipboard (fallback when no browser can be opened). */
  copyToClipboard?: (text: string) => Promise<void>;
  /** Called when the server-side state changed (a credential was stored/removed). */
  onChanged?: () => void;
  /** Called for every step of an OAuth attempt so the UI can follow it. */
  onAuth?: (event: ProviderAuthEvent) => void;
}

export class ProviderError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderError';
  }
}

/** How long an OAuth attempt is polled before giving up (the server expires it too). */
const OAUTH_POLL_INTERVAL_MS = 1200;
const OAUTH_DEADLINE_MS = 5 * 60 * 1000;

/**
 * A local mirror of what `GET /api/credential` reports: which integration
 * holds which credential ids. The server exposes credential *values* through
 * that route (API keys included), so the values are never kept or written —
 * only the ids needed to identify a connection for removal.
 */
export interface CredentialIndex {
  byIntegration: Record<string, Array<{ id: string; label: string }>>;
  updated?: number;
}

export function credentialIndexPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim() !== '' ? env.XDG_DATA_HOME : join(homedir(), '.local', 'share');
  return join(home, 'opencode-harness', 'credentials.json');
}

export function readCredentialIndex(path: string = credentialIndexPath()): CredentialIndex {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as CredentialIndex;
    if (parsed && typeof parsed === 'object' && parsed.byIntegration && typeof parsed.byIntegration === 'object') {
      return parsed;
    }
  } catch {
    // Missing or unreadable: start empty; the index is only a hint.
  }
  return { byIntegration: {} };
}

export function writeCredentialIndex(index: CredentialIndex, path: string = credentialIndexPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const temporary = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(index, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, path);
  } catch {
    // A read-only home must not break the connect flow.
  }
}

/** `GET /api/credential` entry, as far as we rely on it. */
interface CredentialEntry {
  id: string;
  integrationID: string;
  label?: string;
  active?: boolean;
}

/**
 * Provider connections for the sidebar: turns the server's integration
 * catalog into rows, and drives the three connect flows (`key`, `oauth`,
 * `external`) the same way the desktop "Connect provider" dialog does.
 */
export class ProvidersService {
  private integrations = new Map<string, IntegrationInfo>();

  /** Credential id index; loaded lazily so `storePath` is initialised first. */
  private index: CredentialIndex;

  constructor(
    private readonly host: ProviderHost,
    private readonly storePath: string = credentialIndexPath(),
  ) {
    this.index = readCredentialIndex(this.storePath);
  }

  /**
   * Builds the provider rows the UI lists. Providers come from
   * `/api/provider`; their auth methods from the integration they name. A few
   * providers (plugin-provided consoles) have no integration, so they are only
   * shown as connected when the server already reports them enabled.
   */
  async snapshot(client: OpenCodeClient): Promise<{ entries: ProviderEntry[]; integrations: IntegrationInfo[]; providers: ProviderInfo[]; integrationsById: Map<string, IntegrationInfo> }> {
    const [providers, integrations] = await Promise.all([client.listProviders(), client.listIntegrations()]);
    this.integrations = new Map(integrations.map((integration) => [integration.id, integration]));
    await this.refreshCredentialIndex(client, integrations).catch((error: unknown) => {
      this.host.log(`Providers: could not read /api/credential: ${errorMessage(error)}`);
    });
    const entries = buildProviderRows(providers, this.integrations, this.index);
    return { entries, integrations, providers, integrationsById: this.integrations };
  }

  /** Integration behind a provider id, if connectable. */
  integrationFor(providerID: string, providers: readonly ProviderInfo[]): IntegrationInfo | undefined {
    const provider = providers.find((entry) => entry.id === providerID);
    if (!provider?.integrationID) {
      return undefined;
    }
    return this.integrations.get(provider.integrationID);
  }

  /**
   * Resolves a provider id (or an integration id) to an integration.
   *
   * `/api/provider` only lists providers that are *configured*; a provider the
   * user has not connected yet (the whole point of the dialog) is absent from
   * it. The integration catalog lists all of them, so it is the fallback — and
   * the match is by id or by display name (`Mistral` → `mistral`).
   */
  async resolve(client: OpenCodeClient, providerID: string): Promise<{ integration: IntegrationInfo; provider?: ProviderInfo }> {
    const providers = await client.listProviders();
    const provider = providers.find((entry) => entry.id === providerID || entry.integrationID === providerID);
    const cached = provider?.integrationID ? this.integrations.get(provider.integrationID) : this.integrations.get(providerID);
    if (provider?.integrationID && cached) {
      return { integration: cached, provider };
    }
    if (this.integrations.size === 0) {
      for (const integration of await client.listIntegrations().catch(() => [] as IntegrationInfo[])) {
        this.integrations.set(integration.id, integration);
      }
    }
    const integration =
      (provider?.integrationID ? this.integrations.get(provider.integrationID) : undefined) ??
      this.integrations.get(providerID) ??
      [...this.integrations.values()].find((entry) => entry.name.toLowerCase() === providerID.toLowerCase());
    if (integration) {
      return provider ? { integration, provider } : { integration };
    }
    for (const candidate of [provider?.integrationID, providerID]) {
      if (!candidate) {
        continue;
      }
      const fetched = await client.getIntegration(candidate).catch(() => undefined);
      if (fetched) {
        this.integrations.set(fetched.id, fetched);
        return provider ? { integration: fetched, provider } : { integration: fetched };
      }
    }
    throw new ProviderError(`${provider?.name ?? providerID} has no connectable integration (it is configured in opencode.json or provided by a plugin).`);
  }

  // -------------------------------------------------------------------------
  // Connect flows

  /** `connect-provider`: dispatch on the method id the UI picked. */
  async connect(
    client: OpenCodeClient,
    request: { providerID: string; method: string; answer?: Record<string, FormValue>; label?: string },
  ): Promise<{ status: 'connected' | 'pending'; attemptID?: string; url?: string }> {
    const { integration } = await this.resolve(client, request.providerID);
    const option = authMethods(integration, 0).find((method) => method.id === request.method);
    if (!option) {
      throw new ProviderError(`Unknown connect method "${request.method}" for ${integration.name}.`);
    }
    switch (option.kind) {
      case 'key':
        await this.connectWithKey(client, integration, { answer: request.answer, label: request.label });
        return { status: 'connected' };
      case 'oauth': {
        const attempt = await this.startOauth(client, integration, option, request.answer, request.label);
        return { status: 'pending', attemptID: attempt.attemptID, url: attempt.url };
      }
      case 'external':
        await this.tap(() => client.connectExternal(integration.id, { methodID: option.id, answer: request.answer ?? null, label: request.label ?? null }), integration);
        await this.refresh(client);
        return { status: 'connected' };
      case 'command': {
        // Command methods run a local CLI login (`claude auth login`). The
        // server starts it and reports progress; the attempt is polled like an
        // OAuth one. A terminal is still needed for the interactive part, so
        // the instructions carry the exact command.
        const attempt = await this.tap(() => client.connectCommand(integration.id, { methodID: option.id, label: request.label ?? null }), integration);
        const command = (option.command ?? []).join(' ');
        this.notify({
          phase: 'waiting',
          integrationID: integration.id,
          methodID: option.id,
          attemptID: attempt.attemptID,
          instructions: `Finish the sign-in in a terminal: ${command}`,
        });
        void this.pollCommand(client, integration, attempt.attemptID, command);
        return { status: 'pending', attemptID: attempt.attemptID };
      }
      case 'env':
      default:
        throw new ProviderError(`${integration.name} is configured through an environment variable; start VS Code from a shell exporting it.`);
    }
  }

  /** `set-api-key` / the `key` branch of `connect`: prompts, stores, and verifies by re-reading. */
  async connectWithKey(
    client: OpenCodeClient,
    integration: IntegrationInfo,
    options: { apiKey?: string; answer?: Record<string, FormValue>; label?: string } = {},
  ): Promise<void> {
    const keyMethod = integration.methods.find((method) => method.type === 'key');
    const fields = keyMethod && keyMethod.type === 'key' ? keyMethod.form ?? [] : [];
    const answer: Record<string, FormValue> = { ...(options.answer ?? {}) };
    for (const field of fields) {
      if (field.hidden || answer[field.key] !== undefined) {
        continue;
      }
      if (field.default !== undefined) {
        answer[field.key] = field.default as FormValue;
        continue;
      }
      const value = await this.host.promptInput({
        title: integration.name,
        prompt: field.title ?? field.key,
        placeHolder: field.placeholder,
      });
      if (value === undefined) {
        throw new ProviderError('Cancelled.');
      }
      answer[field.key] = value;
    }
    let apiKey = options.apiKey;
    if (apiKey === undefined || apiKey.trim() === '') {
      const entered = await this.host.promptInput({
        title: integration.name,
        prompt: keyMethod && keyMethod.type === 'key' && keyMethod.label ? keyMethod.label : 'API key',
        placeHolder: 'Paste the API key',
        password: true,
      });
      if (entered === undefined) {
        throw new ProviderError('Cancelled.');
      }
      apiKey = entered;
    }
    const trimmed = apiKey.trim();
    if (trimmed === '') {
      throw new ProviderError('The API key is empty.');
    }
    await this.tap(
      () =>
        client.connectKey(integration.id, {
          key: trimmed,
          answer: Object.keys(answer).length > 0 ? answer : null,
          label: options.label ?? null,
        }),
      integration,
    );
    this.host.log(`Providers: stored an API key for ${integration.name}.`);
    await this.refresh(client);
  }

  /**
   * Starts an OAuth attempt and opens the browser. The attempt completes by
   * itself for `mode: 'auto'` flows (the server listens on the redirect URI);
   * `paste` flows wait for `provider-oauth-code`, and `mode: 'code'` flows also
   * accept it. The host is told about every step through `onAuth`.
   */
  async startOauth(
    client: OpenCodeClient,
    integration: IntegrationInfo,
    option: AuthMethodOption,
    answer?: Record<string, FormValue>,
    label?: string,
  ): Promise<OAuthAttempt> {
    const attempt = await this.tap(() => client.startOauth(integration.id, { methodID: option.id, answer: answer ?? null, label: label ?? null }), integration);
    this.notify({
      phase: 'url',
      integrationID: integration.id,
      methodID: option.id,
      url: attempt.url,
      instructions: attempt.instructions,
      attemptID: attempt.attemptID,
    });
    const opened = await Promise.resolve(this.host.openExternal(attempt.url)).catch(() => false);
    if (!opened && this.host.copyToClipboard) {
      await this.host.copyToClipboard(attempt.url).catch(() => undefined);
    }
    this.notify({ phase: 'waiting', integrationID: integration.id, methodID: option.id, url: attempt.url, attemptID: attempt.attemptID });
    void this.pollOauth(client, integration, attempt);
    return attempt;
  }

  /**
   * Polls a `command` method attempt (`connect/command/:attemptID`). The CLI
   * may print a URL or device code; whatever message the server reports is
   * forwarded as instructions.
   */
  private async pollCommand(client: OpenCodeClient, integration: IntegrationInfo, attemptID: string, command: string): Promise<void> {
    const deadline = Date.now() + OAUTH_DEADLINE_MS;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, OAUTH_POLL_INTERVAL_MS));
      let status;
      try {
        status = await client.commandStatus(integration.id, attemptID);
      } catch {
        continue;
      }
      if (status.status === 'complete') {
        this.notify({ phase: 'done', integrationID: integration.id, attemptID });
        await this.refresh(client);
        return;
      }
      if (status.status === 'failed' || status.status === 'expired') {
        const message = status.status === 'failed' ? status.message : 'The sign-in attempt expired.';
        this.notify({ phase: 'error', integrationID: integration.id, attemptID, message });
        return;
      }
      if (status.status === 'pending' && status.message) {
        this.notify({ phase: 'code', integrationID: integration.id, attemptID, instructions: status.message });
      }
    }
    this.notify({ phase: 'error', integrationID: integration.id, attemptID, message: `The sign-in did not finish. Run \`${command}\` in a terminal.` });
  }

  /** Completes an attempt with the code the user pasted; then refreshes. */
  async submitCode(client: OpenCodeClient, integrationID: string, attemptID: string, code: string): Promise<void> {
    const integration = this.integrations.get(integrationID) ?? (await client.getIntegration(integrationID));
    const trimmed = code.trim();
    // Users often paste the whole redirect URL; the server wants the `code` it carries.
    const extracted = /[?&]code=([^&\s]+)/.exec(trimmed);
    const value = extracted ? decodeURIComponent(extracted[1]) : trimmed;
    if (value === '') {
      throw new ProviderError('The code is empty.');
    }
    await this.tap(() => client.completeOauth(integration.id, attemptID, value), integration);
    this.notify({ phase: 'done', integrationID: integration.id, attemptID });
    await this.refresh(client);
  }

  /** Disconnect: remove every credential the integration holds. */
  async disconnect(client: OpenCodeClient, providerID: string): Promise<number> {
    const { integration } = await this.resolve(client, providerID);
    // Ids remembered from earlier sessions (the live dump below is authoritative
    // for what exists *now*, but a credential the server no longer lists may
    // still be revocable).
    const known = new Set((this.index.byIntegration[integration.id] ?? []).map((credential) => credential.id));
    await this.refreshCredentialIndex(client, [...this.integrations.values()]);
    const listed = await client
      .request<{ data: CredentialEntry[] }>('GET', '/api/credential', { directory: null })
      .then((payload) => payload?.data ?? [])
      .catch(() => [] as CredentialEntry[]);
    const targets = listed.filter((credential) => credential.integrationID === integration.id).map((credential) => credential.id);
    // Server-listed credentials first, then the ones only the index remembers.
    let removed = 0;
    for (const id of new Set([...targets, ...known])) {
      const ok = await client
        .request<unknown>('DELETE', `/api/credential/${encodeURIComponent(id)}`, { directory: null })
        .then(() => true)
        .catch((error: unknown) => {
          this.host.log(`Providers: could not remove ${id}: ${errorMessage(error)}`);
          return false;
        });
      removed += ok ? 1 : 0;
    }
    delete this.index.byIntegration[integration.id];
    writeCredentialIndex(this.index, this.storePath);
    this.host.log(`Providers: disconnected ${integration.name} (${removed} credential(s) removed).`);
    await this.refresh(client);
    return removed;
  }

  /** Re-reads provider/integration/credential state and notifies the UI. */
  async refresh(client: OpenCodeClient): Promise<void> {
    await this.refreshCredentialIndex(client, [...this.integrations.values()]).catch(() => undefined);
    this.host.onChanged?.();
  }

  private async pollOauth(client: OpenCodeClient, integration: IntegrationInfo, attempt: OAuthAttempt): Promise<void> {
    const deadline = Math.min(attempt.time?.expires ?? Number.POSITIVE_INFINITY, Date.now() + OAUTH_DEADLINE_MS);
    let toldCode = false;
    while (Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, OAUTH_POLL_INTERVAL_MS));
      let status;
      try {
        status = await client.oauthStatus(integration.id, attempt.attemptID);
      } catch (error) {
        if (error instanceof Error && /40[34]/.test(error.message)) {
          this.notify({ phase: 'error', integrationID: integration.id, attemptID: attempt.attemptID, message: 'The sign-in attempt expired. Start again.' });
          return;
        }
        continue;
      }
      if (status.status === 'complete') {
        this.notify({ phase: 'done', integrationID: integration.id, attemptID: attempt.attemptID });
        await this.refresh(client);
        return;
      }
      if (status.status === 'failed' || status.status === 'expired') {
        const message = status.status === 'failed' ? status.message : 'The sign-in attempt expired.';
        this.host.log(`Providers: OAuth for ${integration.name} ${status.status}: ${message}`);
        this.notify({ phase: 'error', integrationID: integration.id, attemptID: attempt.attemptID, message });
        return;
      }
      if ((attempt.paste || attempt.mode === 'code') && !toldCode) {
        toldCode = true;
        this.notify({
          phase: 'code',
          integrationID: integration.id,
          attemptID: attempt.attemptID,
          url: attempt.url,
          instructions: attempt.instructions ?? 'Paste the code from the browser page.',
        });
      }
    }
    this.notify({ phase: 'error', integrationID: integration.id, attemptID: attempt.attemptID, message: 'The sign-in attempt timed out.' });
  }

  /**
   * Refreshes the credential id index. Values are dropped immediately: the
   * route returns them, and neither the index file nor the logs may hold them.
   */
  private async refreshCredentialIndex(client: OpenCodeClient, integrations: readonly IntegrationInfo[]): Promise<void> {
    const payload = await client.request<{ data: CredentialEntry[] }>('GET', '/api/credential', { directory: null });
    const byIntegration: CredentialIndex['byIntegration'] = {};
    for (const credential of payload?.data ?? []) {
      if (!credential?.id || !credential.integrationID) {
        continue;
      }
      (byIntegration[credential.integrationID] ??= []).push({ id: credential.id, label: credential.label ?? credential.id });
    }
    this.index = { byIntegration, updated: Date.now() };
    if (integrations.length > 0) {
      // Keep the in-memory integration catalog aligned with the server.
      for (const integration of integrations) {
        const credentials = byIntegration[integration.id] ?? [];
        this.integrations.set(integration.id, {
          ...integration,
          connections: [
            ...integration.connections.filter((connection) => connection.type !== 'credential'),
            ...credentials.map((credential) => {
              const previous = integration.connections.find((connection) => connection.type === 'credential' && connection.id === credential.id);
              const method = previous && previous.type === 'credential' ? previous.method : 'key';
              return { type: 'credential' as const, id: credential.id, label: credential.label, method };
            }),
          ],
        });
      }
    }
    writeCredentialIndex(this.index, this.storePath);
  }

  /** `onAuth` is optional: every step is also logged so `Show Logs` tells the story. */
  private notify(event: ProviderAuthEvent): void {
    this.host.log(`Providers: ${event.integrationID} ${event.phase}${event.url ? ` ${event.url}` : ''}${event.message ? ` (${event.message})` : ''}`);
    this.host.onAuth?.(event);
  }

  private async tap<T>(action: () => Promise<T>, integration: IntegrationInfo): Promise<T> {
    try {
      return await action();
    } catch (error) {
      throw new ProviderError(`${integration.name}: ${errorMessage(error)}`);
    }
  }
}

/**
 * Every provider row the dialog should offer: the server's configured
 * providers first, then the integrations that are not configured yet.
 *
 * A provider only appears in `/api/provider` once it is configured (has a
 * credential or a model section), which is exactly the state a user with
 * "no models" is in: the dialog must still offer those integrations, so they
 * are added as rows of their own. `connected` reflects stored credentials.
 */
export function buildProviderRows(
  providers: readonly ProviderInfo[],
  integrations: ReadonlyMap<string, IntegrationInfo>,
  index?: CredentialIndex,
): ProviderEntry[] {
  const entries = buildProviderEntries(providers, integrations, index);
  const configured = new Set(entries.flatMap((entry) => [entry.id, ...entry.providerIDs]));
  const missing: ProviderEntry[] = [];
  for (const integration of integrations.values()) {
    if (configured.has(integration.id) || (integration.methods ?? []).length === 0) {
      continue;
    }
    const summary = connectionSummary(integration);
    missing.push({
      id: integration.id,
      name: integration.name,
      providerIDs: [integration.id],
      connected: summary.connected,
      connections: integration.connections
        .filter((connection): connection is Extract<IntegrationInfo['connections'][number], { type: 'credential' }> => connection.type === 'credential')
        .map((connection) => ({ id: connection.id, label: connection.label, method: connection.method })),
      methods: authMethods(integration, summary.connected ? 1 : 0),
    });
  }
  return [...entries, ...missing.sort((left, right) => left.name.localeCompare(right.name))];
}

/**
 * Provider rows for the UI. Providers are grouped by the integration they use
 * (several providers can share one, e.g. `opencode` and `opencode-go`), and the
 * auth methods are taken from that integration.
 */
export function buildProviderEntries(
  providers: readonly ProviderInfo[],
  integrations: ReadonlyMap<string, IntegrationInfo>,
  index?: CredentialIndex,
): ProviderEntry[] {
  const entries: ProviderEntry[] = [];
  const groups = new Map<string, ProviderEntry>();
  for (const provider of providers) {
    const integration = provider.integrationID ? integrations.get(provider.integrationID) : undefined;
    const key = provider.integrationID ?? provider.id;
    const existing = groups.get(key);
    if (existing) {
      existing.providerIDs.push(provider.id);
      continue;
    }
    const credentials = index?.byIntegration[integration?.id ?? ''] ?? [];
    const connections = integration
      ? [
          ...integration.connections.filter((connection): connection is Extract<IntegrationInfo['connections'][number], { type: 'credential' }> => connection.type === 'credential'),
          ...credentials
            .filter((credential) => !integration.connections.some((connection) => connection.type === 'credential' && connection.id === credential.id))
            .map((credential) => ({ type: 'credential' as const, id: credential.id, label: credential.label, method: 'key' as const })),
        ]
      : [];
    const summary = connectionSummary(integration ? { ...integration, connections } : undefined);
    const entry: ProviderEntry = {
      id: provider.id,
      name: provider.name,
      providerIDs: [provider.id],
      connected: integration ? summary.connected : provider.activation === 'enabled' || provider.activation === 'auto',
      connections: connections.map((connection) => ({ id: connection.id, label: connection.label, method: connection.method })),
      methods: integration ? authMethods(integration, connections.length) : [],
    };
    groups.set(key, entry);
    entries.push(entry);
  }
  return entries.sort((left, right) => left.name.localeCompare(right.name));
}

/** Method label of a provider row, for QuickPick rows. */
export function describeMethod(entry: ProviderEntry, methodID: string): string {
  return entry.methods.find((method) => method.id === methodID)?.label ?? methodID;
}

/** Label helpers reused by the commands. */
export { methodLabel };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
