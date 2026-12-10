/**
 * Custom (OpenAI-compatible) providers — the §9.25 host item.
 *
 * OpenCode 2.5.x has no "add a provider" API: `PATCH /api/experimental/config`
 * can only change `shell`, `agents` and `experimental` (docs §3.2). A provider
 * is therefore written into a config **document** on disk — the user's global
 * `opencode.json[c]`, found through `GET /api/config` (the `document` entry
 * that has a `path`) — and the location is reloaded with
 * `POST /api/location/reload`.
 *
 * The shape written is the documented OpenAI-compatible template:
 *
 * ```jsonc
 * "providers": {
 *   "<id>": {
 *     "package": "@opencode/ai/providers/openai-compatible",
 *     "name": "<name>",
 *     "settings": { "baseURL": "<baseURL>", "apiKey": "{env:OPENCODE_CUSTOM_<ID>_API_KEY}" },
 *     "models": { "<modelID>": { "name": "<name>" } }
 *   }
 * }
 * ```
 *
 * **Secrets**: an API key is never written to the config file. It goes to the
 * server key store (`POST /api/credential { integrationID, value: { type: 'key',
 * key } }`, integration `custom-<id>`), which providers resolve. Only when that
 * store refuses does the provider fall back to an env-var reference, whose
 * value is written through the env-secret endpoint
 * (`PUT /api/experimental/secret`, flagged `experimental.env_secrets`).
 *
 * Everything but the file read/write is pure and unit tested against a
 * temporary config file.
 */

import { existsSync, readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { ConfigEntry } from './types';
import type { CustomProviderDTO } from '../webview/protocol';

/** The provider package OpenCode uses for a plain OpenAI-compatible endpoint. */
export const OPENAI_COMPATIBLE_PACKAGE = '@opencode/ai/providers/openai-compatible';

/** Env var the config references when the key lives in the environment. */
export function envVarFor(providerID: string): string {
  return `OPENCODE_CUSTOM_${providerID.replace(/[^A-Za-z0-9]+/g, '_').toUpperCase()}_API_KEY`;
}

/** Integration id the key credential of a custom provider is stored under. */
export function integrationIDFor(providerID: string): string {
  return `custom-${providerID}`;
}

/** Parses the id typed by the user; `undefined` when it is not a valid provider id. */
export function sanitizeProviderID(input: string): string | undefined {
  const id = input.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return id === '' ? undefined : id;
}

/** Parses the OpenAI-compatible Base URL; `undefined` when it is not http(s). */
export function sanitizeBaseURL(input: string): string | undefined {
  const value = input.trim();
  if (!/^https?:\/\//i.test(value)) return undefined;
  try {
    const url = new URL(value);
    return url.toString().replace(/\/+$/, '');
  } catch {
    return undefined;
  }
}

/**
 * Blanks the `//` and block comments of an `opencode.jsonc` buffer with spaces,
 * keeping every offset intact. Strings are respected; trailing commas are left
 * for the caller to tolerate (see `parseConfigText`).
 */
export function stripJsoncComments(text: string): string {
  const chars = text.split('');
  let index = 0;
  let inString = false;
  let quote = '';
  while (index < chars.length) {
    const char = chars[index];
    if (inString) {
      if (char === '\\') {
        index += 2;
        continue;
      }
      if (char === quote) inString = false;
      index += 1;
      continue;
    }
    if (char === '"' || char === "'") {
      // JSONC has no single-quoted strings; leave single quotes alone.
      if (char === '"') {
        inString = true;
        quote = char;
      }
      index += 1;
      continue;
    }
    if (char === '/' && chars[index + 1] === '/') {
      while (index < chars.length && chars[index] !== '\n') {
        chars[index] = ' ';
        index += 1;
      }
      continue;
    }
    if (char === '/' && chars[index + 1] === '*') {
      chars[index] = ' ';
      chars[index + 1] = ' ';
      index += 2;
      while (index < chars.length && !(chars[index] === '*' && chars[index + 1] === '/')) {
        if (chars[index] !== '\n') chars[index] = ' ';
        index += 1;
      }
      if (index < chars.length) {
        chars[index] = ' ';
        chars[index + 1] = ' ';
        index += 2;
      }
      continue;
    }
    index += 1;
  }
  return chars.join('');
}

/** Parses `opencode.json` / `opencode.jsonc` text (comments and trailing commas tolerated). */
export function parseConfigText(text: string): Record<string, unknown> | undefined {
  const withoutComments = stripJsoncComments(text);
  try {
    const parsed = JSON.parse(withoutComments) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
  } catch {
    // Trailing commas: retry after removing them (offsets no longer matter
    // here, the caller re-serialises the whole document).
    const relaxed = withoutComments.replace(/,\s*([}\]])/g, '$1');
    try {
      const parsed = JSON.parse(relaxed) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
}

/** The config document entry to edit: the first `document` entry with a path. */
export function configDocumentOf(entries: readonly ConfigEntry[]): { path: string; info: Record<string, unknown> } | undefined {
  for (const entry of entries) {
    if (entry.type !== 'document') continue;
    const path = (entry as { path?: unknown }).path;
    if (typeof path !== 'string' || path === '') continue;
    const info = (entry as { info?: unknown }).info;
    return { path, info: info && typeof info === 'object' && !Array.isArray(info) ? (info as Record<string, unknown>) : {} };
  }
  return undefined;
}

/** `providers` section of a config document (`info.providers`). */
export function providersOf(info: Record<string, unknown> | undefined): Record<string, Record<string, unknown>> {
  const providers = info?.providers;
  if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return {};
  return providers as Record<string, Record<string, unknown>>;
}

/** Base URL of one provider entry (`settings.baseURL`). */
export function baseURLOf(provider: Record<string, unknown> | undefined): string | undefined {
  const settings = provider?.settings;
  if (!settings || typeof settings !== 'object') return undefined;
  const baseURL = (settings as { baseURL?: unknown }).baseURL;
  return typeof baseURL === 'string' ? baseURL : undefined;
}

/** One provider entry → the `custom-providers` row. */
export function customProviderOf(id: string, provider: Record<string, unknown> | undefined): CustomProviderDTO {
  const models = provider?.models;
  const list: Array<{ id: string; name: string }> = [];
  if (models && typeof models === 'object' && !Array.isArray(models)) {
    for (const [modelID, value] of Object.entries(models as Record<string, unknown>)) {
      const name = value && typeof value === 'object' ? (value as { name?: unknown }).name : undefined;
      list.push({ id: modelID, name: typeof name === 'string' && name !== '' ? name : modelID });
    }
  }
  const dto: CustomProviderDTO = {
    id,
    name: typeof provider?.name === 'string' && provider.name !== '' ? (provider.name as string) : id,
    models: list,
  };
  const baseURL = baseURLOf(provider);
  if (baseURL !== undefined) dto.baseURL = baseURL;
  return dto;
}

/**
 * Which providers count as *custom*: entries the user added, i.e. an
 * OpenAI-compatible package plus a `settings.baseURL`. Built-in providers with
 * a `baseURL` (the gateway) are not custom.
 */
export function isCustomProvider(_providerID: string, provider: Record<string, unknown> | undefined): boolean {
  if (!provider || typeof provider !== 'object') return false;
  return baseURLOf(provider) !== undefined;
}

/** The `custom-providers` payload from a `GET /api/config` answer. */
export function customProvidersOf(entries: readonly ConfigEntry[]): CustomProviderDTO[] {
  const document = configDocumentOf(entries);
  const providers = providersOf(document?.info);
  return Object.entries(providers)
    .filter(([id, provider]) => isCustomProvider(id, provider))
    .map(([id, provider]) => customProviderOf(id, provider))
    .sort((left, right) => left.name.localeCompare(right.name));
}

export interface CustomProviderInput {
  id: string;
  name: string;
  baseURL: string;
  models: Array<{ id: string; name: string }>;
  /** Set when the key lives in an environment variable (fallback). */
  envVar?: string;
}

/**
 * Applies one provider to a parsed config document, returning the new
 * document. Existing entries of the provider are merged: the package and
 * `settings.baseURL` are set, the models are upserted, and an existing
 * `apiKey` reference is **kept** when no new key is supplied.
 */
export function applyCustomProvider(config: Record<string, unknown>, input: CustomProviderInput): Record<string, unknown> {
  const providers = { ...providersOf(config) };
  const previous = providersOf(config)[input.id] ?? {};
  const previousSettings = previous.settings && typeof previous.settings === 'object' ? (previous.settings as Record<string, unknown>) : {};
  const models: Record<string, unknown> = {};
  const previousModels = previous.models && typeof previous.models === 'object' ? (previous.models as Record<string, unknown>) : {};
  Object.assign(models, previousModels);
  for (const model of input.models) {
    if (model.id.trim() === '') continue;
    const existing = previousModels[model.id];
    models[model.id] = {
      ...(existing && typeof existing === 'object' ? (existing as Record<string, unknown>) : {}),
      name: model.name.trim() !== '' ? model.name.trim() : model.id,
    };
  }
  const settings: Record<string, unknown> = { ...previousSettings, baseURL: input.baseURL };
  if (input.envVar) {
    settings.apiKey = `{env:${input.envVar}}`;
  }
  providers[input.id] = {
    ...previous,
    package: OPENAI_COMPATIBLE_PACKAGE,
    name: input.name.trim() !== '' ? input.name.trim() : input.id,
    settings,
    ...(Object.keys(models).length > 0 ? { models } : {}),
  };
  return { ...config, providers };
}

/** Removes one custom provider (not exposed in the UI yet; used by tests/tools). */
export function removeCustomProvider(config: Record<string, unknown>, providerID: string): Record<string, unknown> {
  const providers = { ...providersOf(config) };
  delete providers[providerID];
  return { ...config, providers };
}

/** Reads and parses the config document at `path`. */
export function readConfigDocument(path: string): Record<string, unknown> {
  if (!existsSync(path)) {
    return {};
  }
  const text = readFileSync(path, 'utf8');
  return parseConfigText(text) ?? {};
}

/** Writes the document back atomically (`<path>.tmp` + rename), `0o600`. */
export function writeConfigDocument(path: string, config: Record<string, unknown>): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, path);
}

export interface SaveCustomProviderResult {
  provider: CustomProviderDTO;
  /** `credential` = server key store, `env-secret` = env-secret fallback. */
  keyStorage?: 'credential' | 'env-secret';
  /** The endpoint the key was stored under (never the key itself). */
  keyTarget?: string;
  warnings: string[];
}

export interface SaveCustomProviderHost {
  /** `GET /api/config` entries. */
  config: () => Promise<readonly ConfigEntry[]>;
  /** `POST /api/location/reload`. */
  reload: () => Promise<void>;
  /** Server key store; resolves `false` when the store refused (old build). */
  storeKey?: (integrationID: string, key: string, label: string) => Promise<boolean>;
  /** Env-secret writer (fallback); resolves `false` when the flag is off. */
  setEnvSecret?: (name: string, value: string) => Promise<boolean>;
  log?: (message: string) => void;
}

/**
 * `save-custom-provider`: validate, write the document, store the key, reload.
 * The key is only ever passed to `storeKey`/`setEnvSecret`; it is not part of
 * any thrown error, return value or log line.
 */
export async function saveCustomProvider(
  host: SaveCustomProviderHost,
  request: { id: string; name: string; baseURL: string; apiKey?: string; models: Array<{ id: string; name: string }> },
): Promise<SaveCustomProviderResult> {
  const id = sanitizeProviderID(request.id);
  if (id === undefined) {
    throw new Error('The provider id is empty. Use letters, digits, "-" or "_".');
  }
  const baseURL = sanitizeBaseURL(request.baseURL);
  if (baseURL === undefined) {
    throw new Error('The base URL must be an absolute http(s) URL (e.g. http://localhost:11434/v1).');
  }
  const models = (request.models ?? [])
    .map((model) => ({ id: String(model.id ?? '').trim(), name: String(model.name ?? '').trim() }))
    .filter((model) => model.id !== '');
  const document = configDocumentOf(await host.config());
  if (!document) {
    throw new Error('The OpenCode server reports no config document to edit (GET /api/config has no document path).');
  }
  const warnings: string[] = [];
  const config = readConfigDocument(document.path);

  // 1. The key first: the config document may have to reference where it lives.
  let keyStorage: SaveCustomProviderResult['keyStorage'];
  let keyTarget: string | undefined;
  const key = typeof request.apiKey === 'string' ? request.apiKey.trim() : '';
  let envVar: string | undefined;
  if (key !== '') {
    const integrationID = integrationIDFor(id);
    const stored = host.storeKey ? await host.storeKey(integrationID, key, request.name || id).catch(() => false) : false;
    if (stored) {
      keyStorage = 'credential';
      keyTarget = integrationID;
    } else {
      envVar = envVarFor(id);
      const written = host.setEnvSecret ? await host.setEnvSecret(envVar, key).catch(() => false) : false;
      if (!written) {
        throw new Error(
          'The API key could not be stored: the server key store refused it and the env-secret endpoint is unavailable (enable experimental.env_secrets). Leave the key empty to reference an existing environment variable.',
        );
      }
      keyStorage = 'env-secret';
      keyTarget = envVar;
      warnings.push(`The key is stored as env secret ${envVar} (the server key store was unavailable).`);
    }
  }

  // 2. The document.
  const next = applyCustomProvider(config, { id, name: request.name, baseURL, models, envVar });
  writeConfigDocument(document.path, next);
  host.log?.(`Custom provider ${id}: wrote ${document.path} (${models.length} model(s), key via ${keyStorage ?? 'none'}).`);

  // 3. Reload so agents/models pick the change up.
  await host.reload();
  return {
    provider: customProviderOf(id, providersOf(next)[id]),
    ...(keyStorage ? { keyStorage } : {}),
    ...(keyTarget ? { keyTarget } : {}),
    warnings,
  };
}
