/**
 * Webview state. Message shapes for the newer host features (models, prefs,
 * usage-limits, mcp, todos, diff, credentials, custom providers) are typed
 * loosely here so the UI tolerates additive host changes.
 */
import type { AgentOption, HostToWebview, ModelOption, SessionSummary, StateDTO } from './protocol';
import type { AccountKind, AccountStatusMessage, AccountsMessage, QuotaMessage } from './protocolQuota';

export const vscodeApi = window.acquireVsCodeApi?.();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const post = (message: { type: string; [key: string]: any }): void => vscodeApi?.postMessage(message);

export interface ModelDTO extends ModelOption {
  variants?: string[];
  free?: boolean;
  latest?: boolean;
  releaseDate?: string | number;
  family?: string;
  inputModalities?: string[];
}
export interface ModelRef { providerID: string; modelID: string }
export type ProvidersMsg = Extract<HostToWebview, { type: 'providers' }>;
export type IntegrationRow = ProvidersMsg['providers'][number] & { subscription?: AccountKind; source?: string; recommended?: boolean };
export type CatalogProviders = NonNullable<Extract<HostToWebview, { type: 'catalog' }>['providers']>;
export type MentionItem = Extract<HostToWebview, { type: 'mention-results' }>['items'][number];
export type Permission = Extract<HostToWebview, { type: 'permission' }>;
export type ProviderAuth = Extract<HostToWebview, { type: 'provider-auth' }>;

export interface UsageWindow { percent?: number; usedPct?: number; limited?: boolean; resetsAt?: string | number | null }
export interface UsageLimits {
  workspace?: { name?: string } | string;
  go?: { rolling?: UsageWindow; weekly?: UsageWindow; monthly?: UsageWindow } | null;
  budgets?: Array<{ name?: string; label?: string; used?: number; limit?: number; percent?: number; resetsAt?: string | number | null }>;
}
export interface McpServer { name: string; status: string; error?: string; integrationID?: string; enabled?: boolean; tools?: number }
export interface Todo { content: string; status: string; priority?: string }
export interface FileDiff { file?: string; path?: string; additions?: number; deletions?: number; status?: string }
export interface Credential { id: string; integrationID: string; label?: string; type?: string; active?: boolean }
export interface ContextInspect {
  sessionID?: string;
  model?: string;
  systemPrompt?: string;
  tools: Array<{ name: string; description?: string; source?: string; inputSchema?: string }>;
  messages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; tokens?: number; preview: string }>;
  usage: { tokens?: number; limit?: number; buckets?: Array<{ label: string; tokens?: number; percent?: number }> };
  note?: string;
}

export interface CustomProvider { id: string; name?: string; baseURL?: string; models?: Array<{ id: string; name?: string }>; path?: string }

export const store = {
  state: { messages: [], status: 'idle' } as StateDTO,
  sessions: [] as SessionSummary[],
  currentSession: undefined as string | undefined,
  models: [] as ModelDTO[],
  agents: [] as AgentOption[],
  catalogProviders: [] as CatalogProviders,
  integrations: [] as IntegrationRow[],
  commands: [] as Array<{ name: string; description?: string; kind?: string }>,
  currentModel: undefined as (ModelRef & { variant?: string }) | undefined,
  currentAgent: undefined as string | undefined,
  context: [] as Array<{ uri: string; name?: string }>,
  connection: { status: 'connecting', detail: undefined as string | undefined },
  server: undefined as { origin?: string; baseUrl?: string; version?: string } | undefined,
  quota: undefined as QuotaMessage | undefined,
  accounts: undefined as AccountsMessage | undefined,
  accountStatus: new Map<AccountKind, AccountStatusMessage>(),
  permissions: new Map<string, Permission>(),
  auth: undefined as ProviderAuth | undefined,
  prefs: { favorites: [] as ModelRef[], recent: [] as ModelRef[], visibility: {} as Record<string, 'show' | 'hide'>, variants: {} as Record<string, string> },
  usage: undefined as { info: UsageLimits | null; readAt?: number } | undefined,
  mcp: [] as McpServer[],
  todos: [] as Todo[],
  diff: [] as FileDiff[],
  revert: undefined as { messageID?: string; files?: FileDiff[] } | undefined,
  credentials: [] as Credential[],
  customProviders: [] as CustomProvider[],
  contextInspect: undefined as ContextInspect | undefined,
  shellMode: false,
};

export const key = (r: ModelRef): string => `${r.providerID}/${r.modelID}`;

/** Desktop visibility rule: explicit pref → newest-per-family (`latest`) → free → no release date. */
export function isVisible(m: ModelDTO): boolean {
  const pref = store.prefs.visibility[key(m)];
  if (pref) return pref === 'show';
  if (m.latest !== undefined) return m.latest || !!m.free || !m.releaseDate;
  return true;
}

export const POPULAR = ['opencode-go', 'opencode', 'google-ai-plan', 'openai', 'anthropic', 'claude-agent', 'github-copilot', 'google', 'openrouter', 'vercel'];
export const EFFORT_ORDER = ['none', 'thinking', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'];

export function sortVariants(v: string[]): string[] {
  return [...v].sort((a, b) => {
    const ia = EFFORT_ORDER.indexOf(a);
    const ib = EFFORT_ORDER.indexOf(b);
    return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || a.localeCompare(b);
  });
}

export function providerOrder(a: string, b: string, nameA: string, nameB: string): number {
  const ia = POPULAR.indexOf(a);
  const ib = POPULAR.indexOf(b);
  return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib) || nameA.localeCompare(nameB);
}

export function connectedProviderIDs(): Set<string> {
  const ids = new Set(store.catalogProviders.filter((p) => p.connected).map((p) => p.id));
  for (const row of store.integrations) if (row.connected) row.providerIDs.forEach((id) => ids.add(id));
  return ids;
}

export function currentModelDTO(): ModelDTO | undefined {
  const c = store.currentModel;
  return c ? store.models.find((m) => m.providerID === c.providerID && m.modelID === c.modelID) : undefined;
}

export function currentVariant(): string | undefined {
  const c = store.currentModel;
  if (!c) return undefined;
  return c.variant ?? store.prefs.variants[key(c)];
}
