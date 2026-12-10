import { statSync } from 'node:fs';
import { CatalogReadiness } from './catalog';
import type { PickedPart } from './mentions';
import { OpenCodeClient } from './opencodeClient';
import { AgentInfo, IntegrationInfo, ModelInfo, PermissionRequest, ProviderInfo, SessionInfo } from './types';

/**
 * Pure (vscode-free) helpers shared by the sidebar, the chat participant and
 * the commands — kept here so they are unit tested without an extension host.
 */

/**
 * `permission.asked` payload → the request. The event carries the
 * `Permission.Request` schema expanded at the top level
 * (`id`, `sessionID`, `action`, `resources`, …), but some builds nest it under
 * `request`, so both shapes are accepted.
 */
export function parsePermissionEvent(data: Record<string, unknown>): PermissionRequest | undefined {
  const source = (data.request && typeof data.request === 'object' ? (data.request as Record<string, unknown>) : data) ?? {};
  const id = typeof source.id === 'string' ? source.id : undefined;
  const sessionID = typeof source.sessionID === 'string' ? source.sessionID : undefined;
  if (!id || !sessionID) {
    return undefined;
  }
  const resources = Array.isArray(source.resources) ? source.resources.filter((item): item is string => typeof item === 'string') : [];
  const request: PermissionRequest = { id, sessionID, action: typeof source.action === 'string' ? source.action : 'permission', resources };
  if (typeof source.message === 'string') {
    request.message = source.message;
  }
  if (source.metadata && typeof source.metadata === 'object') {
    request.metadata = source.metadata as Record<string, unknown>;
  }
  if (source.source && typeof source.source === 'object') {
    request.source = source.source as PermissionRequest['source'];
  }
  return request;
}

/** Title shown on a permission card: tool, then what it wants to touch. */
export function permissionTitle(request: PermissionRequest): string {
  const target = request.resources.find((resource) => resource.trim() !== '') ?? '*';
  const action = request.action;
  switch (action) {
    case 'bash':
    case 'shell':
      return `Run a command: ${target}`;
    case 'read':
      return `Read ${target}`;
    case 'edit':
    case 'write':
    case 'patch':
      return `Edit ${target}`;
    case 'question':
      return `Answer: ${target}`;
    default:
      return `${action}: ${target}`;
  }
}

export function permissionToDTO(request: PermissionRequest, parentSessionID?: string): { id: string; sessionID: string; tool: string; action: string; title: string; patterns: string[]; message?: string; childSessionID?: string } {
  const dto: { id: string; sessionID: string; tool: string; action: string; title: string; patterns: string[]; message?: string; childSessionID?: string } = {
    id: request.id,
    sessionID: request.sessionID,
    tool: request.action,
    action: request.action,
    title: permissionTitle(request),
    patterns: request.resources,
  };
  if (request.message) {
    dto.message = request.message;
  }
  if (parentSessionID) {
    dto.childSessionID = request.sessionID;
  }
  return dto;
}

/** Parent of a session, from the records seen so far. */
export function parentOf(sessionID: string, known: ReadonlyMap<string, SessionInfo>): string | undefined {
  return known.get(sessionID)?.parentID;
}

/**
 * Recovers `@` mentions the user typed but the UI did not report: a token that
 * names an agent, an existing workspace file, or an existing absolute path.
 * Unknown tokens (e.g. an email address) are left alone.
 */
export function attachmentsFromText(text: string, agents: readonly AgentInfo[], directory: string): PickedPart[] {
  const parts: PickedPart[] = [];
  for (const match of text.matchAll(/@([^\s@]+)/g)) {
    const token = match[1].replace(/[.,;:)+\]]+$/, '');
    if (token === '') {
      continue;
    }
    const start = match.index ?? 0;
    const end = start + 1 + token.length;
    const agent = agents.find((candidate) => candidate.id === token && !candidate.hidden);
    if (agent) {
      parts.push({ kind: 'agent', value: agent.id, label: `@${agent.id}`, mention: { start, end } });
      continue;
    }
    const absolute = token.startsWith('/') ? token : `${directory.replace(/\/+$/, '')}/${token}`;
    try {
      if (statSync(absolute).isFile()) {
        parts.push({ kind: 'file', value: token.startsWith('/') ? absolute : token, label: token.replace(/^\//, ''), mention: { start, end } });
      }
    } catch {
      // Not a file: the model still sees the literal @token.
    }
  }
  return parts;
}

export async function readCatalog(
  client: OpenCodeClient,
  options: { timeoutMs?: number; delayMs?: number } = {},
): Promise<{ models: ModelInfo[]; agents: AgentInfo[]; providers: ProviderInfo[]; integrations: IntegrationInfo[] }> {
  const timeoutMs = options.timeoutMs ?? 8000;
  const delayMs = options.delayMs ?? 250;
  const readiness = new CatalogReadiness();
  const deadline = Date.now() + timeoutMs;
  let models: ModelInfo[] = [];
  let agents: AgentInfo[] = [];
  let providers: ProviderInfo[] = [];
  let integrations: IntegrationInfo[] = [];
  for (;;) {
    const [nextModels, nextAgents, nextProviders, nextIntegrations] = await Promise.all([
      client.listModels().catch(() => [] as ModelInfo[]),
      client.listAgents().catch(() => [] as AgentInfo[]),
      client.listProviders().catch(() => [] as ProviderInfo[]),
      client.listIntegrations().catch(() => [] as IntegrationInfo[]),
    ]);
    models = nextModels;
    agents = nextAgents;
    providers = nextProviders;
    integrations = nextIntegrations;
    if (readiness.observe({ models, providers }) || Date.now() >= deadline) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return { models, agents, providers, integrations };
}







export function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

