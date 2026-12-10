import type { PromptFileAttachment } from '../core/types';

export interface MessageViewDTO {
  id: string;
  role: 'user' | 'assistant' | 'system';
  /** Markdown for assistant/system messages, plain text for user messages. */
  text: string;
  tools: Array<{
    id: string;
    name: string;
    status: 'streaming' | 'running' | 'completed' | 'error';
    input?: Record<string, unknown>;
    output?: string;
    error?: string;
  }>;
  streaming: boolean;
  error?: string;
}

export interface StateDTO {
  messages: MessageViewDTO[];
  status: 'idle' | 'running';
  activeMessageID?: string;
  /** Tokens currently occupying the context window (last assistant message input+output+cache). */
  usage?: { tokens: number; limit?: number; cost?: number };
  title?: string;
}

export interface SessionSummary {
  id: string;
  title: string;
  updated: number;
}

export interface ModelOption {
  providerID: string;
  modelID: string;
  name: string;
  providerName?: string;
  contextLimit?: number;
}

export interface AgentOption {
  id: string;
  name: string;
}

export type HostToWebview =
  | { type: 'state'; state: StateDTO; sessionID?: string }
  | { type: 'sessions'; sessions: SessionSummary[]; current?: string }
  | {
      type: 'catalog';
      models: ModelOption[];
      agents: AgentOption[];
      currentModel?: { providerID: string; modelID: string };
      currentAgent?: string;
      server?: { origin?: string; baseUrl?: string; version?: string };
    }
  | { type: 'context-pending'; files: PromptFileAttachment[] }
  | { type: 'connection'; status: 'connecting' | 'ready' | 'error'; detail?: string }
  | { type: 'error'; message: string };

export type WebviewToHost =
  | { type: 'ready' }
  | { type: 'send'; text: string }
  | { type: 'abort' }
  | { type: 'new-session' }
  | { type: 'select-session'; sessionID: string }
  | { type: 'select-model'; providerID: string; modelID: string }
  | { type: 'select-agent'; agent: string }
  | { type: 'add-context' }
  | { type: 'clear-context' }
  | { type: 'open-external'; url: string };

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void; getState: () => unknown; setState: (state: unknown) => void };
  }
}
