/**
 * Where every provider's credential may live.
 *
 * Port of the credential-resolution rules of `dsh-model-quota-panel`
 * (§5.1 of docs/spec-quota-accounts.md), widened to the OpenCode catalog: the
 * extension does not own a provider *profile*, it serves one OpenCode server,
 * so the ids below are OpenCode's own provider ids and store ids.
 *
 * Order of resolution for a key-based vendor (first match wins):
 *   1. VS Code SecretStorage (the name in `secretKey`, then `KNOWN_SECRET_KEYS`);
 *   2. `process.env[envNames…]`;
 *   3. an OpenCode `auth.json` entry (`type:"api"` → `key`, `type:"oauth"` → `access`);
 *   4. the DSH credential plane (`refs[envName]`, then a `records` grant).
 *
 * `openai-codex` and `anthropic` add the subscription stores: Codex prefers
 * whichever grant — the Codex CLI file or OpenCode's own `openai` entry — is
 * freshest, and Anthropic also reads the Claude Code store (see `./adapters`).
 */

import type { QuotaKind } from '../../webview/protocolQuota';

/** Optional extra sources an adapter may consult (and tests may stub). */
export interface AuthExtras {
  /** `~/.codex/auth.json` contents. */
  codexCli?: string | undefined;
  /** `<configDir>/.credentials.json` contents (Claude Code). */
  claudeCli?: string | undefined;
}

export interface AuthSpec {
  /** Canonical OpenCode provider id. */
  id: string;
  /** Store ids the credential may live under (`openai`, `minimax-coding-plan`…). */
  aliases?: string[];
  /** SecretStorage key the account UI writes to. */
  secretKey: string;
  /** Environment variables, in order. */
  envNames: string[];
  /** Kind of credential this provider needs. */
  kind: 'api-key' | 'oauth' | 'claude-oauth' | 'codex-oauth';
}

/** Every SecretStorage key this extension may write, so the account UI can clear them. */
export const KNOWN_SECRET_KEYS = {
  anthropic: 'opencodeHarness.accounts.anthropicOAuth',
  openai: 'opencodeHarness.accounts.openaiOAuth',
} as const;

export const AUTH_SPECS: Record<Exclude<QuotaKind, 'anthropic' | 'openai-codex'>, AuthSpec> = {
  'opencode-go': {
    id: 'opencode',
    aliases: ['opencode-go', 'opencode'],
    secretKey: 'opencodeHarness.quota.opencodeApiKey',
    envNames: ['OPENCODE_API_KEY', 'OPENCODE_GO_API_KEY'],
    kind: 'api-key',
  },
  'github-copilot': {
    id: 'github-copilot',
    aliases: ['github-copilot', 'copilot'],
    secretKey: 'opencodeHarness.quota.githubCopilotToken',
    envNames: ['GITHUB_COPILOT_TOKEN', 'COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'],
    kind: 'oauth',
  },
  zai: {
    id: 'zai',
    aliases: ['zai', 'z.ai'],
    secretKey: 'opencodeHarness.quota.zaiApiKey',
    envNames: ['ZAI_API_KEY', 'Z_AI_API_KEY', 'ZHIPU_API_KEY', 'GLM_API_KEY'],
    kind: 'api-key',
  },
  minimax: {
    id: 'minimax',
    aliases: ['minimax', 'minimax-coding-plan'],
    secretKey: 'opencodeHarness.quota.minimaxApiKey',
    envNames: ['MINIMAX_API_KEY'],
    kind: 'api-key',
  },
  openrouter: {
    id: 'openrouter',
    aliases: ['openrouter'],
    secretKey: 'opencodeHarness.quota.openrouterApiKey',
    envNames: ['OPENROUTER_API_KEY'],
    kind: 'api-key',
  },
  moonshot: {
    id: 'moonshot',
    aliases: ['moonshot', 'moonshotai', 'kimi', 'kimi-coding'],
    secretKey: 'opencodeHarness.quota.moonshotApiKey',
    envNames: ['MOONSHOT_API_KEY', 'KIMI_API_KEY'],
    kind: 'api-key',
  },
};

/** The subscription families, which resolve through the vendor CLIs as well. */
export const ANTHROPIC_AUTH: AuthSpec = {
  id: 'anthropic',
  aliases: ['anthropic', 'claude'],
  secretKey: KNOWN_SECRET_KEYS.anthropic,
  envNames: ['ANTHROPIC_API_KEY'],
  kind: 'claude-oauth',
};

export const CODEX_AUTH: AuthSpec = {
  id: 'openai',
  // OpenCode stores the ChatGPT grant under `openai` (`~/.local/share/opencode/auth.json`).
  aliases: ['openai', 'openai-codex', 'codex'],
  secretKey: KNOWN_SECRET_KEYS.openai,
  envNames: ['OPENAI_API_KEY'],
  kind: 'codex-oauth',
};

/** Every spec, for the account manager and the adapter table. */
export function authSpec(kind: QuotaKind): AuthSpec {
  if (kind === 'anthropic') return ANTHROPIC_AUTH;
  if (kind === 'openai-codex') return CODEX_AUTH;
  return AUTH_SPECS[kind];
}
