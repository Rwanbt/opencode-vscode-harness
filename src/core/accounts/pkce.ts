/**
 * PKCE and the loopback callback server shared by the two sign-in flows.
 *
 * Port of `@earendil-works/pi-ai/dist/auth/oauth/{pkce,callback-server}.js`:
 * a 32-byte base64url verifier, its S256 challenge, one-shot callbacks that
 * reject a state mismatch, and small HTML pages the browser can close.
 *
 * This module is only reachable from the extension host (Node `http`), never
 * from the webview bundle.
 */

import { randomBytes, createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';

export interface PkcePair {
  verifier: string;
  challenge: string;
}

/** 32 random bytes, base64url — the verifier pi-ai generates from WebCrypto. */
export function generatePkce(): PkcePair {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

/** 16 random bytes, hex — the Codex `state` (never reused as the verifier). */
export function generateState(): string {
  return randomBytes(16).toString('hex');
}

/**
 * `parseAuthorizationInput` of both pi-ai flows: a full redirect URL, a
 * `code#state` string, a `code=…&state=…` string, or a bare code.
 */
export function parseAuthorizationInput(input: string): { code?: string; state?: string } {
  const value = typeof input === 'string' ? input.trim() : '';
  if (value === '') return {};
  try {
    const url = new URL(value);
    const code = url.searchParams.get('code') ?? undefined;
    const state = url.searchParams.get('state') ?? undefined;
    if (code !== undefined || state !== undefined) return { code, state };
  } catch {
    // not a URL
  }
  if (value.includes('#')) {
    const [code, state] = value.split('#', 2);
    return { code, state };
  }
  if (value.includes('code=')) {
    const params = new URLSearchParams(value);
    return { code: params.get('code') ?? undefined, state: params.get('state') ?? undefined };
  }
  return { code: value };
}

/** Strip ANSI SGR/CSI sequences (a user pasting terminal output must still parse). */
export function stripAnsi(text: string): string {
  if (typeof text !== 'string') return '';
  // eslint-disable-next-line no-control-regex
  return text
    .replace(/\u001b\][^\u0007]*(?:\u0007|\u001b\\)/gu, '')
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/gu, '');
}

/** A pasted authorization code that can be written to a CLI: printable ASCII, one line. */
export function isValidCode(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const code = value.trim();
  // eslint-disable-next-line no-control-regex
  return code.length >= 4 && code.length <= 4096 && /^[\x21-\x7e]+$/u.test(code);
}

/** Hosts an "open the page" action may reach, https only (`openableUrl`). */
const OPENABLE_HOSTS = new Set(['claude.com', 'claude.ai', 'platform.claude.com', 'api.anthropic.com', 'auth.openai.com', 'chatgpt.com', 'chat.openai.com']);

export function openableUrl(value: unknown): string | undefined {
  try {
    const url = new URL(String(value));
    if (url.protocol !== 'https:') return undefined;
    if (!OPENABLE_HOSTS.has(url.hostname.toLowerCase())) return undefined;
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * Remove credential-shaped text from a diagnostic before it can reach a log,
 * a status message or a stored document (`redactDiagnostic`).
 */
export function redactDiagnostic(text: unknown, max = 400): string {
  if (typeof text !== 'string') return '';
  const redacted = text
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gu, 'Bearer [redacted]')
    .replace(/\boc_sk_[A-Za-z0-9_-]{6,}/gu, '[redacted]')
    .replace(/server password\s+\S+/giu, 'server password [redacted]')
    .replace(/sk-ant-[A-Za-z0-9_-]{6,}/gu, '[redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}\b/gu, '[redacted]')
    .replace(/\b(?:rt|oc|sk)-[A-Za-z0-9_-]{12,}/gu, '[redacted]')
    .replace(/\bgh[pousr]_[A-Za-z0-9]{10,}/gu, '[redacted]')
    .replace(/https:\/\/\S+/gu, '[url]');
  return redacted.length > max ? `${redacted.slice(0, max)}…` : redacted;
}

function page(title: string, detail = ''): string {
  const body = detail === '' ? '' : `<p>${escapeHtml(detail)}</p>`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title></head><body style="font-family:system-ui,sans-serif;padding:40px"><h1 style="font-size:18px">${escapeHtml(title)}</h1>${body}</body></html>`;
}

function escapeHtml(text: string): string {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export interface CallbackServer {
  /** `http://<host>:<port><path>` the provider redirects to. */
  redirectUri: string;
  /** Resolves with the authorization code, rejects on a provider error or state mismatch. */
  wait: () => Promise<string>;
  close: () => void;
}

export class CallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CallbackError';
  }
}

/**
 * One-shot loopback listener on `host:port` serving `path`.
 *
 * `state` is mandatory: the callback is refused unless the query carries the
 * same value (pi-ai's rule — Anthropic reuses the verifier as the state, Codex
 * its 16-byte hex).
 */
export async function startCallbackServer(options: {
  providerName: string;
  host: string;
  port: number;
  path: string;
  state: string;
  redirectHost?: string;
  timeoutMs?: number;
}): Promise<CallbackServer> {
  let resolveWait: (code: string) => void = () => {};
  let rejectWait: (error: Error) => void = () => {};
  const waitPromise = new Promise<string>((resolve, reject) => {
    resolveWait = resolve;
    rejectWait = reject;
  });
  waitPromise.catch(() => undefined);

  let claimed = false;
  let settled = false;
  let timer: NodeJS.Timeout | undefined;

  const finish = (outcome: { code: string } | { error: Error }) => {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if ('error' in outcome) rejectWait(outcome.error);
    else resolveWait(outcome.code);
  };

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const send = (status: number, html: string) => {
      response.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      response.end(html);
    };
    const url = new URL(request.url ?? '/', 'http://localhost');
    if (request.method !== 'GET' || url.pathname !== options.path) {
      send(404, page('Not found'));
      return;
    }
    if (url.searchParams.get('state') !== options.state) {
      send(400, page('State mismatch', 'This sign-in link does not belong to the flow this window started.'));
      return;
    }
    if (claimed || settled) {
      send(409, page('Already handled'));
      return;
    }
    const error = url.searchParams.get('error');
    if (error) {
      const description = url.searchParams.get('error_description') ?? error;
      send(400, page(`${options.providerName} sign-in failed`, description));
      finish({ error: new CallbackError(`${options.providerName} authorization failed: ${redactDiagnostic(description)}`) });
      return;
    }
    const code = url.searchParams.get('code');
    if (!code) {
      send(400, page('Missing authorization code'));
      return;
    }
    claimed = true;
    send(200, page(`Signed in to ${options.providerName}`, 'You may close this page and return to VS Code.'));
    finish({ code });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port, options.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new CallbackError('callback server did not bind to TCP');
  }
  server.on('error', (error) => finish({ error }));
  if (options.timeoutMs !== undefined && options.timeoutMs > 0) {
    timer = setTimeout(() => finish({ error: new CallbackError(`${options.providerName} sign-in timed out`) }), options.timeoutMs);
    timer.unref?.();
  }
  const hostForUri = options.redirectHost ?? options.host;
  return {
    redirectUri: `http://${hostForUri.includes(':') ? `[${hostForUri}]` : hostForUri}:${address.port}${options.path}`,
    wait: () => waitPromise,
    close: () => {
      finish({ error: new CallbackError('callback server closed') });
      server.close();
    },
  };
}

/**
 * Bind the preferred port, or an ephemeral one when it is taken (Anthropic
 * accepts any loopback port; Codex needs 1455 or a pasted redirect URL).
 */
export async function startCallbackServerWithFallback(
  options: Parameters<typeof startCallbackServer>[0],
  fallbacks: Array<number | undefined>,
): Promise<CallbackServer | undefined> {
  for (const port of [options.port, ...fallbacks]) {
    if (port === undefined) return undefined;
    try {
      return await startCallbackServer({ ...options, port });
    } catch {
      continue;
    }
  }
  return undefined;
}
