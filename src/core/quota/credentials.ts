/**
 * Credential material shared by the two layers that need it: the quota
 * adapters (a token to call a usage endpoint with) and the account manager (a
 * token to hand to OpenCode).
 *
 * Ported from:
 * - `dsh-model-quota-panel/lib/config.js` (parsers for the DSH credential
 *   plane, `.credentials.yaml`) — kept for the reference names that file
 *   carries;
 * - `dsh-anthropic-account/lib/credentials.mjs` (Claude Code document
 *   parsing, refresh margin, `sk-ant-oat` rule, JWT/Codex grant rules).
 *
 * Pure functions only: paths are built here, file access happens in
 * `./files`. No function in this module ever logs or returns a token to a
 * caller that writes it to a file, a status message or a configuration value.
 */

import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';

import type { AuthSpec } from './auth';

/** Token prefix of a Claude subscription access token. */
export const SUBSCRIPTION_TOKEN_PREFIX = 'sk-ant-oat';
/** Anthropic API-key prefix (has no quota endpoint and no subscription access). */
export const ANTHROPIC_API_KEY_PREFIX = 'sk-ant-api';

/** Refresh a Claude access token when it has less than ten minutes left (`REFRESH_MARGIN_MS`). */
export const CLAUDE_REFRESH_MARGIN_MS = 10 * 60 * 1000;
/** pi-ai refreshes any OAuth grant five minutes before expiry. */
export const OAUTH_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** The Keychain service the Claude Code CLI writes on macOS. */
export const CLAUDE_KEYCHAIN_SERVICE = 'Claude Code-credentials';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

/** `$XDG_DATA_HOME` or `~/.local/share` on Linux. */
export function xdgDataHome(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.XDG_DATA_HOME;
  return configured && configured.trim() !== '' ? configured : join(homedir(), '.local', 'share');
}

/**
 * Every place OpenCode may keep its CLI credential store (`auth.json`), the
 * most authoritative first. Mirrors `OPENCODE_AUTH_CANDIDATES` of the DSH
 * quota panel, plus the macOS application-support path.
 */
export function opencodeAuthPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates: string[] = [];
  if (env.OPENCODE_AUTH_PATH && env.OPENCODE_AUTH_PATH.trim() !== '') {
    candidates.push(env.OPENCODE_AUTH_PATH);
  }
  if (env.XDG_DATA_HOME && env.XDG_DATA_HOME.trim() !== '') {
    candidates.push(join(env.XDG_DATA_HOME, 'opencode', 'auth.json'));
  }
  const home = homedir();
  candidates.push(join(home, '.local', 'share', 'opencode', 'auth.json'));
  candidates.push(join(home, 'Library', 'Application Support', 'opencode', 'auth.json'));
  return [...new Set(candidates)];
}

/** `~/.codex/auth.json` — the Codex CLI (ChatGPT) credential store. */
export function codexAuthPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.CODEX_HOME && env.CODEX_HOME.trim() !== '' ? env.CODEX_HOME : join(homedir(), '.codex');
  return join(home, 'auth.json');
}

/**
 * Config directories Claude Code may use, most specific first
 * (`claudeConfigDirs` of `dsh-anthropic-account`).
 */
export function claudeConfigDirs(env: NodeJS.ProcessEnv = process.env): string[] {
  const dirs: string[] = [];
  const configured = env.CLAUDE_CONFIG_DIR;
  if (typeof configured === 'string' && configured.trim() !== '') dirs.push(configured);
  const fallback = join(homedir(), '.claude');
  if (!dirs.includes(fallback)) dirs.push(fallback);
  return dirs;
}

/** `<configDir>/.credentials.json` candidates, most specific first. */
export function claudeCredentialsPaths(env: NodeJS.ProcessEnv = process.env): string[] {
  return claudeConfigDirs(env).map((directory) => join(directory, '.credentials.json'));
}

/**
 * Keychain services Claude Code may have written: the primary one, then the
 * per-config-directory ones whose suffix is `sha256(configDir)[0:8]`.
 */
export function keychainServiceNames(configDirs: string[]): string[] {
  const services = [CLAUDE_KEYCHAIN_SERVICE];
  for (const directory of configDirs) {
    services.push(`${CLAUDE_KEYCHAIN_SERVICE}-${createHash('sha256').update(directory).digest('hex').slice(0, 8)}`);
  }
  return services;
}

/** `$DSH_HOME` (or `~/.dsh`) `.credentials.yaml`. */
export function dshCredentialsPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = env.DSH_HOME && env.DSH_HOME.trim() !== '' ? env.DSH_HOME : join(homedir(), '.dsh');
  return join(home, '.credentials.yaml');
}

// ---------------------------------------------------------------------------
// Token rules
// ---------------------------------------------------------------------------

/** Whether an access token is a Claude subscription grant (`sk-ant-oat…`). */
export function isSubscriptionToken(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(SUBSCRIPTION_TOKEN_PREFIX);
}

/** Whether a token looks like a plain Anthropic API key. */
export function isAnthropicApiKey(value: unknown): boolean {
  return typeof value === 'string' && value.startsWith(ANTHROPIC_API_KEY_PREFIX);
}

/** Whether an OAuth grant is close enough to expiry to be refreshed. */
export function needsRefresh(expires: unknown, now: number, marginMs: number = OAUTH_REFRESH_MARGIN_MS): boolean {
  const absolute = Number(expires);
  if (!Number.isFinite(absolute) || absolute <= 0) return true;
  return absolute - now < marginMs;
}

/** Absolute expiry of a JWT access token, in milliseconds (`0` when unreadable). */
export function jwtExpiry(token: unknown): number {
  const payload = decodeJwt(token);
  const exp = Number((payload as { exp?: unknown } | null)?.exp);
  return Number.isFinite(exp) && exp > 0 ? exp * 1000 : 0;
}

/** Decoded JWT payload, or `null` when the token is not a readable JWT. */
export function decodeJwt(token: unknown): Record<string, unknown> | null {
  if (typeof token !== 'string') return null;
  const payload = token.split('.')[1];
  if (payload === undefined || payload === '') return null;
  try {
    const value = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The `https://api.openai.com/auth` claim block of an OpenAI access/id token. */
function openAiAuthClaim(payload: Record<string, unknown> | null): Record<string, unknown> | undefined {
  if (!payload) return undefined;
  const nested = payload['https://api.openai.com/auth'];
  return nested && typeof nested === 'object' ? (nested as Record<string, unknown>) : undefined;
}

/**
 * The ChatGPT account id a Codex credential is scoped to: the JWT claim
 * `"https://api.openai.com/auth".chatgpt_account_id` (pi-ai's
 * `JWT_CLAIM_PATH`), or the flat claim OpenCode writes.
 */
export function codexAccountId(token: unknown): string | null {
  const payload = decodeJwt(token);
  const nested = openAiAuthClaim(payload);
  const value = nested?.chatgpt_account_id ?? (payload?.chatgpt_account_id as unknown);
  return typeof value === 'string' && value !== '' ? value : null;
}

/** The account id from an `id_token`/`access_token` pair, preferring the id token. */
export function codexAccountIdFromTokens(tokens: { id_token?: unknown; access_token?: unknown } | null | undefined): string | null {
  return codexAccountId(tokens?.id_token) ?? codexAccountId(tokens?.access_token);
}

/** The e-mail a Codex token belongs to, when it carries the profile claim. */
export function codexEmail(token: unknown): string | null {
  const payload = decodeJwt(token);
  if (!payload) return null;
  const profile = payload['https://api.openai.com/profile'];
  const email =
    profile && typeof profile === 'object'
      ? (profile as Record<string, unknown>).email
      : payload.email;
  return typeof email === 'string' && email !== '' ? email : null;
}

/** The ChatGPT plan a Codex token reports (`plus`, `pro`, `free`…). */
export function codexPlan(token: unknown): string | null {
  const payload = decodeJwt(token);
  const value = openAiAuthClaim(payload)?.chatgpt_plan_type ?? payload?.chatgpt_plan_type;
  return typeof value === 'string' && value !== '' ? value : null;
}

// ---------------------------------------------------------------------------
// Claude Code document
// ---------------------------------------------------------------------------

export interface ClaudeOAuthFields {
  accessToken: string;
  refreshToken?: string;
  expiresAt?: number;
  refreshTokenExpiresAt?: number;
  scopes?: string[];
  subscriptionType?: string;
  rateLimitTier?: string;
  accountUuid?: string;
  organizationUuid?: string;
}

export interface ClaudeDocument {
  /** The whole parsed document, so a rewrite preserves every sibling key. */
  document: Record<string, unknown>;
  oauth: ClaudeOAuthFields;
}

/**
 * Parse one stored Claude credential document, accepting both the Claude Code
 * wrapper (`{ claudeAiOauth: { accessToken, refreshToken, expiresAt } }`) and
 * the flat legacy shape.
 *
 * An `mcpOAuth`-only blob is an MCP grant rather than a Claude account, and a
 * document without an access token is not a grant at all: both answer
 * `undefined` instead of a half-usable credential.
 */
export function parseClaudeDocument(text: string | undefined | null): ClaudeDocument | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return undefined;
  const record = document as Record<string, unknown>;
  const wrapped = record.claudeAiOauth;
  const oauth = wrapped !== null && typeof wrapped === 'object' && !Array.isArray(wrapped) ? (wrapped as Record<string, unknown>) : record;
  if (typeof oauth.accessToken !== 'string' || oauth.accessToken.length === 0) return undefined;
  const fields: ClaudeOAuthFields = { accessToken: oauth.accessToken };
  if (typeof oauth.refreshToken === 'string' && oauth.refreshToken !== '') fields.refreshToken = oauth.refreshToken;
  const expiresAt = Number(oauth.expiresAt);
  if (Number.isFinite(expiresAt) && expiresAt > 0) fields.expiresAt = expiresAt;
  const refreshExpiresAt = Number(oauth.refreshTokenExpiresAt);
  if (Number.isFinite(refreshExpiresAt) && refreshExpiresAt > 0) fields.refreshTokenExpiresAt = refreshExpiresAt;
  if (Array.isArray(oauth.scopes)) fields.scopes = oauth.scopes.filter((scope): scope is string => typeof scope === 'string');
  if (typeof oauth.subscriptionType === 'string' && oauth.subscriptionType !== '') fields.subscriptionType = oauth.subscriptionType;
  if (typeof oauth.rateLimitTier === 'string' && oauth.rateLimitTier !== '') fields.rateLimitTier = oauth.rateLimitTier;
  if (typeof oauth.accountUuid === 'string' && oauth.accountUuid !== '') fields.accountUuid = oauth.accountUuid;
  if (typeof oauth.organizationUuid === 'string' && oauth.organizationUuid !== '') fields.organizationUuid = oauth.organizationUuid;
  return { document: record, oauth: fields };
}

/** Absolute expiry of a Claude grant: the stored field, else the JWT `exp`. */
export function claudeExpiryMs(oauth: ClaudeOAuthFields | null | undefined): number {
  const stored = Number(oauth?.expiresAt);
  if (Number.isFinite(stored) && stored > 0) return stored;
  return jwtExpiry(oauth?.accessToken);
}

// ---------------------------------------------------------------------------
// Codex CLI document
// ---------------------------------------------------------------------------

export interface CodexCliTokens {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  account_id?: string;
}

export interface CodexCliDocument {
  document: Record<string, unknown>;
  tokens: CodexCliTokens;
}

/**
 * Parse `~/.codex/auth.json`. The CLI writes
 * `{ auth_mode, OPENAI_API_KEY, tokens: { access_token, refresh_token,
 * id_token, account_id, … }, last_refresh }`; a document without an access
 * token holds no ChatGPT grant.
 */
export function parseCodexCliDocument(text: string | undefined | null): CodexCliDocument | undefined {
  if (typeof text !== 'string' || text.length === 0) return undefined;
  let document: unknown;
  try {
    document = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (document === null || typeof document !== 'object' || Array.isArray(document)) return undefined;
  const record = document as Record<string, unknown>;
  const tokens = record.tokens;
  if (tokens === null || typeof tokens !== 'object') return undefined;
  const raw = tokens as Record<string, unknown>;
  if (typeof raw.access_token !== 'string' || raw.access_token === '') return undefined;
  const parsed: CodexCliTokens = { access_token: raw.access_token };
  if (typeof raw.refresh_token === 'string' && raw.refresh_token !== '') parsed.refresh_token = raw.refresh_token;
  if (typeof raw.id_token === 'string' && raw.id_token !== '') parsed.id_token = raw.id_token;
  if (typeof raw.account_id === 'string' && raw.account_id !== '') parsed.account_id = raw.account_id;
  return { document: record, tokens: parsed };
}

// ---------------------------------------------------------------------------
// DSH credential plane (`.credentials.yaml`) — reference names only
// ---------------------------------------------------------------------------

/**
 * Parse the `refs:` block of `<DSH_HOME>/.credentials.yaml` (a flat
 * `NAME: value` map; values may be quoted, the file may use CRLF).
 */
export function parseRefs(text: string | undefined | null): Record<string, string> {
  const map: Record<string, string> = {};
  if (typeof text !== 'string') return map;
  let inRefs = false;
  for (const line of text.split(/\r?\n/)) {
    if (/^refs:\s*$/.test(line)) {
      inRefs = true;
      continue;
    }
    if (!inRefs) continue;
    if (line.trim() === '') continue;
    if (!line.startsWith(' ')) break;
    const match = line.match(/^\s{1,4}([A-Za-z0-9_.-]+)\s*:\s*(.+?)\s*$/);
    if (!match) continue;
    let value = match[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (value !== '') map[match[1]] = value;
  }
  return map;
}

export interface CredentialRecord {
  kind?: string;
  payload: Record<string, string>;
}

/** Parse the `records:` block of `<DSH_HOME>/.credentials.yaml`. */
export function parseRecords(text: string | undefined | null): Record<string, CredentialRecord> {
  const map: Record<string, CredentialRecord> = {};
  if (typeof text !== 'string') return map;
  let inRecords = false;
  let current: string | null = null;
  for (const line of text.split(/\r?\n/)) {
    if (/^records:\s*$/.test(line)) {
      inRecords = true;
      continue;
    }
    if (!inRecords) continue;
    if (line.trim() === '') continue;
    if (!line.startsWith(' ')) break;
    const record = line.match(/^ {2}([^\s:][^:]*):\s*$/);
    if (record) {
      current = record[1];
      map[current] = { payload: {} };
      continue;
    }
    if (current === null) continue;
    const kind = line.match(/^ {4}kind:\s*(.+?)\s*$/);
    if (kind) {
      map[current].kind = unquoteScalar(kind[1]);
      continue;
    }
    const field = line.match(/^ {6}([A-Za-z0-9_.-]+):\s*(.*?)\s*$/);
    if (field) map[current].payload[field[1]] = unquoteScalar(field[2]);
  }
  return map;
}

function unquoteScalar(value: string): string {
  const scalar = typeof value === 'string' ? value.trim() : '';
  if (scalar.length >= 2) {
    const first = scalar[0];
    const last = scalar[scalar.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) return scalar.slice(1, -1);
  }
  return scalar;
}

// ---------------------------------------------------------------------------
// OpenCode credential store (`auth.json`)
// ---------------------------------------------------------------------------

/** One `auth.json` entry: an OAuth grant or an API key (OpenCode's own shape). */
export type OpenCodeAuthEntry =
  | { type: 'oauth'; access?: string; refresh?: string; expires?: number; accountId?: string }
  | { type: 'api'; key?: string };

export type OpenCodeAuthStore = Record<string, OpenCodeAuthEntry | undefined>;

/** Parse an `auth.json` document; `{}` when it is not a JSON object. */
export function parseOpenCodeAuth(text: string | undefined | null): OpenCodeAuthStore {
  if (typeof text !== 'string' || text.trim() === '') return {};
  try {
    const value = JSON.parse(text);
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as OpenCodeAuthStore) : {};
  } catch {
    return {};
  }
}

/**
 * The access token a quota adapter can use for the two subscription families,
 * whatever shape the store entry has: an OAuth entry's `access`, an API entry's
 * `key`, or a bare string (the shape some older builds wrote).
 */
export function openCodeAccessToken(entry: OpenCodeAuthEntry | string | undefined): string | undefined {
  if (typeof entry === 'string') return entry !== '' ? entry : undefined;
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.type === 'oauth') return typeof entry.access === 'string' && entry.access !== '' ? entry.access : undefined;
  if (entry.type === 'api') return typeof entry.key === 'string' && entry.key !== '' ? entry.key : undefined;
  return undefined;
}

/** The API key an adapter can use for a key-based vendor (z.ai, OpenRouter…). */
export function openCodeApiKey(entry: OpenCodeAuthEntry | string | undefined): string | undefined {
  if (typeof entry === 'string') return entry !== '' ? entry : undefined;
  if (!entry || typeof entry !== 'object') return undefined;
  if (entry.type === 'api') return typeof entry.key === 'string' && entry.key !== '' ? entry.key : undefined;
  return undefined;
}

/** Store ids a catalog provider id may live under (OpenCode's own alias scheme). */
export function openCodeStoreKeys(providerID: string, auth?: AuthSpec): string[] {
  const keys = [providerID, ...(auth?.aliases ?? []), auth?.id ?? ''].filter((value) => value !== '');
  return [...new Set(keys)];
}

// ---------------------------------------------------------------------------
// SecretStorage candidate names
// ---------------------------------------------------------------------------

/** Environment variables a quota/account provider reads when SecretStorage is empty. */
export function secretStorageNames(auth?: AuthSpec): string[] {
  if (!auth) return [];
  return [...new Set([auth.secretKey, ...auth.envNames])];
}
