/**
 * "Connect your phone" — OpenCode Desktop v2's *Pair a device* feature, reproduced for the VS Code
 * extension (findings: `docs/tunnel.md`).
 *
 * How the desktop does it, in one paragraph: the pairing QR code does not carry a tunnel URL. It carries
 * `{"code","urls"}` — a one-time pairing code minted by the OpenCode server (`POST /api/pair`, 5-minute
 * TTL, single use) plus the server's own URLs, one of which is its *remote access* HTTPS address. That
 * address exists only while the server is exposed through **OpenTunnel** (`@opentunnel/client`, the relay at
 * `opentunnel.xyz`): the server opens a bridge WebSocket and serves blind-TLS traffic for
 * `https://<route>.<tunnel-host>` while the phone speaks HTTPS to it. The desktop only flips the background
 * service's `remote` setting (`opencode service set remote true`), which restarts `opencode serve --service`
 * and lets *that* process start the tunnel. The phone scans the code, opens `https://…/auth/connect/<code>`,
 * and receives the server password as a session cookie (browser) or token (JSON).
 *
 * The extension does the same, with one difference in ownership: its server may be the desktop's background
 * service (the tunnel already exists; switching `remote` restarts the desktop's server, which the desktop
 * application would then reconnect to), or a server it spawned itself (which, like the service, starts its
 * own tunnel from its own `remote` setting). Both paths end in the same place — a `/api/info` whose `urls`
 * contain exactly one `https:` origin — and that origin is what this module puts in the QR code.
 *
 * Everything in this file is vscode-free so it can be unit-tested; the VS Code plumbing lives in `chatView.ts`.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { renderSvg } from './qr';

/** `TunnelState.status` — mirrors the webview's `TunnelState` (`src/webview/mobile.ts`). */
export type TunnelStatus = 'off' | 'starting' | 'on' | 'error';

/** A device the tunnel currently serves. */
export interface TunnelDevice {
  name: string;
  /** Epoch ms. */
  connectedAt: number;
}

/**
 * The `tunnel` message (host → webview). `qrSvg` is generated locally and contains only `<rect>` and
 * `<path>`; `qrPayload` is the raw JSON the code encodes (it is not a secret: the code is single-use and
 * expires, and the URL is public — the server still requires the password it hands out on redemption).
 */
export interface TunnelState {
  status: TunnelStatus;
  /** The remote HTTPS origin (no trailing slash), i.e. the desktop's `remoteAddress(urls)`. */
  url?: string;
  qrSvg?: string;
  /** `{"code":"…","urls":["https://…"]}` — the same JSON Desktop puts in its QR code. */
  qrPayload?: string;
  /** Epoch ms at which the pairing code (or, absent one, the tunnel) stops being useful. */
  expiresAt?: number;
  message?: string;
  /**
   * Always empty for now: neither OpenTunnel's bridge API (`tunnel.connect` → `getUrls`, `onRenewed`,
   * route conflicts; no per-device events) nor the OpenCode server exposes connected devices, so the
   * desktop cannot show them either. Kept in the protocol so the UI row stays.
   */
  devices?: TunnelDevice[];
}

/** How long `POST /api/pair` codes live (`ServerPairing` cache TTL in 2.5.1). */
export const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
/** Desktop refresh threshold: it replaces a code this close to expiry (`machine.ts` `TUNNEL_RETRIES`-adjacent rule). */
export const PAIRING_CODE_REFRESH_MS = 20 * 1000;
/** `opencode pair --remote` waits this long for `/api/info` to advertise the tunnel (`No({duration:"3 minutes"})`). */
export const TUNNEL_READY_TIMEOUT_MS = 3 * 60 * 1000;
/** How often that wait asks again (the CLI: `M$({schedule: be("1 second")})`). */
export const TUNNEL_READY_POLL_MS = 1000;
/** `POST /api/pair` and `GET /api/info` answer immediately; anything slower is a broken server. */
export const PAIR_REQUEST_TIMEOUT_MS = 15 * 1000;

// ---------------------------------------------------------------------------
// URLs and payloads (pure)
// ---------------------------------------------------------------------------

/**
 * The origin another device opens, or undefined while the server advertises none — the desktop's
 * `remoteAddress(urls)` in `gui-plugins/src/pairing/remote.ts`. The server itself listens over plain HTTP,
 * so the HTTPS entry among its URLs is its remote-access tunnel.
 */
export function remoteAddress(urls: readonly string[] | undefined): string | undefined {
  if (!urls) return undefined;
  for (const value of urls) {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      continue;
    }
    if (url.protocol === 'https:') return url.origin;
  }
  return undefined;
}

/**
 * The JSON a pairing QR code encodes: `{"code","urls"}`. `urls` are the plain-HTTP addresses another
 * device can use directly (LAN), exactly as `opencode pair` filters them (`!isLoopback(hostname)`); a
 * loopback-only server is paired through its tunnel URL instead, which the caller passes in `remote`.
 */
export function pairingPayload(code: string, urls: readonly string[], remote?: string): string {
  const deviceURLs = urls.filter((value) => !isLoopbackURL(value));
  const targets = deviceURLs.length > 0 ? deviceURLs : remote ? [remote] : [];
  return JSON.stringify({ code, urls: targets });
}

/** `http://localhost`-style hosts that only reach the machine itself (`opencode pair`'s `I2`). */
export function isLoopbackURL(value: string): boolean {
  let hostname: string;
  try {
    hostname = new URL(value).hostname.toLowerCase();
  } catch {
    return false;
  }
  const bare = hostname.replace(/^\[|\]$/g, '');
  return (
    bare === 'localhost' ||
    bare.endsWith('.localhost') ||
    bare === '::1' ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(bare)
  );
}

/**
 * The one-time pairing URL the code stands for (`/auth/connect/:code`), against the address the phone will
 * use. Opening it in a browser receives a session cookie and a redirect to the web app; the phone app scans
 * the QR code instead and redeems the code itself.
 */
export function pairingConnectURL(base: string, code: string): string {
  return new URL(`/auth/connect/${encodeURIComponent(code)}`, base).href;
}

/**
 * The link behind the QR code, for the "copy link" button: the tunnel origin when there is one (it works
 * from anywhere), else the first address the payload lists.
 */
export function pairingLink(base: string, code: string): string {
  return pairingConnectURL(base.replace(/\/+$/, ''), code);
}

/** Remaining milliseconds of a code read at `loadedAt`, never negative. */
export function remainingMs(expiresAt: number, now: number): number {
  return Math.max(0, expiresAt - now);
}

/** `4:05`-style countdown, as the desktop's dialog renders it. */
export function countdown(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// Service configuration (`~/.config/opencode/service.json`)
// ---------------------------------------------------------------------------

/**
 * `$XDG_CONFIG_HOME/opencode/service.json` — the *service configuration* the `opencode-cli` commands read
 * and write (`cli.service-config.read`): `{ disabled?, remote?: { route }, remoteAccepted?, hostname?,
 * port?, password?, cors?, env? }`. Hot-reloading services watch it; a change restarts the background
 * service, which is how the desktop turns remote access on.
 */
export function serviceConfigFile(env: NodeJS.ProcessEnv = process.env): string {
  const configHome = env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== '' ? env.XDG_CONFIG_HOME : join(homedir(), '.config');
  return join(configHome, 'opencode', 'service.json');
}

/** `$XDG_STATE_HOME/opencode/service.json` — the *registration* of the running service (url, pid, password). */
export function serviceStateFile(env: NodeJS.ProcessEnv = process.env): string {
  const stateHome = env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== '' ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
  return join(stateHome, 'opencode', 'service.json');
}

export interface ServiceConfigRemote {
  route: string;
}

/** The route a running service serves its tunnel on: `<route>.<tunnel-host>`. */
export function serviceRoute(config: Record<string, unknown> | undefined): string | undefined {
  const remote = config?.remote as { route?: unknown } | undefined;
  return remote && typeof remote.route === 'string' && remote.route.trim() !== '' ? remote.route : undefined;
}

/**
 * Writes `remote` into the service configuration exactly as `opencode service set remote true` does
 * (`cli.service-config.read` → `y` in the CLI): a fresh 8-byte hex route when enabling, atomically replaced
 * and mode 0600, every other key preserved. Exported for tests and tooling; the service itself always goes
 * through the CLI, so the running service is restarted by its owner.
 */
export function writeServiceRemote(
  file: string,
  enabled: boolean,
  options: { route?: string; random?: () => string } = {},
): Record<string, unknown> {
  const current = readServiceConfigFile(file);
  const next: Record<string, unknown> = { ...current };
  if (enabled) {
    next.remote = { route: options.route ?? (options.random ?? (() => randomBytes(8).toString('hex')))() };
  } else {
    delete next.remote;
  }
  mkdirSync(dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(temporary, file);
  return next;
}

/** Reads the service configuration, tolerating a missing or malformed file (the CLI refuses to run then). */
export function readServiceConfigFile(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  const text = readFileSync(file, 'utf8');
  if (text.trim() === '') return {};
  const parsed: unknown = JSON.parse(text);
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Invalid service config at ${file}`);
  }
  return parsed as Record<string, unknown>;
}

// ---------------------------------------------------------------------------
// The CLI (`opencode-cli` / `opencode`)
// ---------------------------------------------------------------------------

export interface CliRunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Runs `<cli> <args…>` to completion. Outputs are returned; nothing is logged by the caller. */
export function runCli(cli: string, args: string[], timeoutMs = 30_000): Promise<CliRunResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(cli, args, { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
    let stdout = '';
    let stderr = '';
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      resolve({ code: null, stdout, stderr: `${stderr}\n(timed out after ${timeoutMs} ms)` });
    }, timeoutMs);
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

/** `opencode service status` prints the service URL on its first non-empty line, or nothing. */
export function parseServiceStatus(stdout: string): string | undefined {
  const line = stdout.split(/\r?\n/).map((value) => value.trim()).find((value) => value !== '');
  return line && /^https?:\/\//i.test(line) ? line.replace(/\/+$/, '') : undefined;
}

/**
 * Turns remote access on or off the way the desktop's main process does, through the CLI:
 * `service set remote true|false` (the setting the desktop's "Remote access" switch flips, contract.ts),
 * then `service restart` for a service that was already running — restarting stops and starts the managed
 * server, and the restarted `serve --service` is what opens the tunnel.
 */
export async function applyServiceRemote(
  cli: string,
  enabled: boolean,
  options: { restart?: boolean; run?: typeof runCli } = {},
): Promise<{ changed: boolean; detail?: string }> {
  const run = options.run ?? runCli;
  const before = await run(cli, ['service', 'status'], 15_000).catch((error: unknown) => ({
    code: null,
    stdout: '',
    stderr: String(error),
  }));
  const running = parseServiceStatus(before.stdout) !== undefined;
  const set = await run(cli, ['service', 'set', 'remote', enabled ? 'true' : 'false'], 20_000);
  if (set.code !== 0) {
    return { changed: false, detail: firstLine(set.stderr) || firstLine(set.stdout) || `exit ${set.code}` };
  }
  if (running && (options.restart ?? enabled)) {
    const restart = await run(cli, ['service', 'restart'], 60_000);
    if (restart.code !== 0) {
      return { changed: false, detail: firstLine(restart.stderr) || `restart exit ${restart.code}` };
    }
  }
  return { changed: true };
}

function firstLine(text: string): string {
  return text.split(/\r?\n/).map((value) => value.trim()).find((value) => value !== '') ?? '';
}

// ---------------------------------------------------------------------------
// The tunnel state machine
// ---------------------------------------------------------------------------

/** Everything the service needs from its surroundings; tests replace it wholesale. */
export interface TunnelDeps {
  /** The server the view talks to (`/api/info`, `/api/pair`, `/auth/connect`). */
  request<T>(
    method: 'GET' | 'POST',
    path: string,
    options?: { query?: Record<string, string | undefined>; timeoutMs?: number },
  ): Promise<T>;
  /** The origin serving this server. */
  serverOrigin(): Promise<string>;
  /** The server password, when the host knows it (never logged, never posted). */
  serverPassword(): string | undefined;
  /** `opencode-cli` (Desktop's bundled CLI) or `opencode`, for the service commands. Absent when neither exists. */
  cli(): string | undefined;
  /**
   * Re-opens the extension's own server process. A `serve` reads the service configuration once, at
   * startup — unlike the desktop's `serve --service`, which restarts itself when the setting changes — so a
   * server this extension spawned only picks up `remote` after being opened again (which is exactly what
   * `opencode pair --remote` makes the CLI do for its standalone servers). Absent when the extension does
   * not own its server.
   */
  restartServer(): Promise<void>;
  readServiceConfig(file: string): Record<string, unknown>;
  runCli: typeof runCli;
  log(message: string): void;
  /** Called on every state change (the host posts it). */
  onState(state: TunnelState): void;
  now(): number;
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  loadPairing(): string | undefined;
  savePairing(value: string): void;
  clearPairing(): void;
}

export interface TunnelInfo {
  version?: string;
  urls?: string[];
  hostname?: string;
}

export interface PairingCode {
  code: string;
  expires_in: number;
}

/** The desktop's `tmux`-style pairing address: the tunnel URL a phone uses. */
export interface TunnelServiceOptions {
  /** Waits before asking `/api/info` again while the tunnel is starting (tests shorten it). */
  readyPollMs?: number;
  readyTimeoutMs?: number;
}

/**
 * Owns the tunnel: turns remote access on, waits for the server to advertise its HTTPS address, keeps a
 * row of valid pairing codes in front of the user, and turns remote access off again on stop. One instance
 * per view.
 *
 * States map to the webview's `TunnelState`: `off` (nothing running), `starting` (remote access being
 * enabled or the tunnel not advertised yet), `on` (QR code + URL), `error` (with `message`). A failure
 * leaves the tunnel off so a retry is a clean start.
 */
export class TunnelService {
  private state: TunnelState = { status: 'off' };
  private codeTimer: NodeJS.Timeout | undefined;
  private refreshTimer: NodeJS.Timeout | undefined;
  private run: AbortController | undefined;
  private closed = false;
  /** Set while remote access was enabled by this service, so `stop()` only undoes our own change. */
  private enabledHere = false;
  private readonly readyPollMs: number;
  private readonly readyTimeoutMs: number;

  constructor(
    private readonly deps: TunnelDeps,
    options: TunnelServiceOptions = {},
  ) {
    this.readyPollMs = options.readyPollMs ?? TUNNEL_READY_POLL_MS;
    this.readyTimeoutMs = options.readyTimeoutMs ?? TUNNEL_READY_TIMEOUT_MS;
  }

  get current(): TunnelState {
    return this.state;
  }

  /** Re-sends the current state (a webview that just became `ready`). Does not touch the tunnel. */
  publish(): void {
    this.deps.onState(this.state);
  }

  /**
   * `tunnel-status`: answer with what is true now. When nothing is running, ask the server once so a tunnel
   * turned on elsewhere (the desktop's own switch, `opencode pair --remote`) is adopted instead of hidden.
   */
  async status(): Promise<void> {
    if (this.state.status === 'starting' || this.state.status === 'on') {
      this.publish();
      return;
    }
    try {
      const info = await this.deps.request<TunnelInfo>('GET', '/api/info', { timeoutMs: PAIR_REQUEST_TIMEOUT_MS });
      const remote = remoteAddress(info.urls);
      if (remote) {
        this.enabledHere = false;
        await this.enterOn(remote, info);
        return;
      }
    } catch {
      // A server that cannot answer is a server whose tunnel we cannot use; `off` is the honest answer.
    }
    this.deps.onState({ ...this.state, status: 'off', url: undefined, qrSvg: undefined, qrPayload: undefined, expiresAt: undefined, devices: [] });
  }

  /** `tunnel-start`: enable remote access (if needed), wait for the tunnel, and publish a pairing QR code. */
  async start(): Promise<void> {
    if (this.state.status === 'starting' || this.state.status === 'on') {
      this.publish();
      return;
    }
    this.deps.clearPairing();
    const run = new AbortController();
    this.run?.abort();
    this.run = run;
    this.setState({ status: 'starting', devices: [] });
    try {
      const info = await this.deps.request<TunnelInfo>('GET', '/api/info', { timeoutMs: PAIR_REQUEST_TIMEOUT_MS });
      let remote = remoteAddress(info.urls);
      if (remote) {
        this.deps.log(`[tunnel] already advertised at ${remote}`);
      } else {
        this.setState({ status: 'starting', message: 'Setting up remote access… this can take a minute.', devices: [] });
        await this.enableRemote(run.signal);
        remote = await this.waitForTunnel(run.signal);
      }
      await this.enterOn(remote, undefined);
    } catch (error) {
      if (this.closed || run.signal.aborted) return;
      const message = describe(error);
      this.deps.log(`[tunnel] start failed: ${message}`);
      this.enabledHere = false;
      this.clearTimers();
      this.setState({ status: 'error', message });
    }
  }

  /** `tunnel-stop`: turn remote access off again and forget the codes. */
  async stop(): Promise<void> {
    this.run?.abort();
    this.run = undefined;
    this.clearTimers();
    this.clearPairingNow();
    const wasOurs = this.enabledHere;
    this.enabledHere = false;
    this.setState({ status: 'off', devices: [] });
    if (!wasOurs) {
      // The tunnel belongs to the desktop (or the user's own `opencode pair --remote`); we do not switch
      // someone else's server off, and say so instead of pretending the URL is gone.
      try {
        const info = await this.deps.request<TunnelInfo>('GET', '/api/info', { timeoutMs: PAIR_REQUEST_TIMEOUT_MS });
        if (remoteAddress(info.urls)) {
          this.setState({ status: 'off', message: 'Remote access was already on for this OpenCode server; turn it off in OpenCode Desktop or with `opencode service set remote false`.' });
        }
      } catch {
        // Ignore: the message is a courtesy.
      }
      return;
    }
    try {
      await this.setRemote(false);
    } catch (error) {
      this.deps.log(`[tunnel] could not turn remote access off: ${describe(error)}`);
    }
  }

  /** Extension shutdown: best effort, and never leaves a timer behind. */
  async dispose(): Promise<void> {
    this.closed = true;
    this.run?.abort();
    this.run = undefined;
    this.clearTimers();
    this.clearPairingNow();
  }

  // --- internals -----------------------------------------------------------

  private async enterOn(remote: string, info: TunnelInfo | undefined): Promise<void> {
    const code = await this.mintCode();
    this.setState({ status: 'on', url: remote, ...this.codeFields(code, info, remote) });
    this.scheduleRefresh(code);
  }

  private codeFields(
    code: PairingCode,
    info: TunnelInfo | undefined,
    remote: string | undefined,
  ): Pick<TunnelState, 'qrSvg' | 'qrPayload' | 'expiresAt'> {
    const urls = info?.urls ?? [];
    const payload = pairingPayload(code.code, urls, remote);
    const now = this.deps.now();
    return {
      qrSvg: renderSvg(payload, { border: 4 }),
      qrPayload: payload,
      expiresAt: now + code.expires_in * 1000,
    };
  }

  private async mintCode(): Promise<PairingCode> {
    const code = await this.deps.request<PairingCode>('POST', '/api/pair', { timeoutMs: PAIR_REQUEST_TIMEOUT_MS });
    if (!code || typeof code.code !== 'string' || code.code === '') {
      throw new Error('The server did not return a pairing code.');
    }
    if (!Number.isFinite(code.expires_in)) code.expires_in = PAIRING_CODE_TTL_MS / 1000;
    return code;
  }

  private scheduleRefresh(code: PairingCode): void {
    this.clearTimers();
    const expiresIn = code.expires_in * 1000;
    const refreshIn = Math.max(1_000, expiresIn - PAIRING_CODE_REFRESH_MS);
    this.refreshTimer = setTimeout(() => void this.refresh(code), refreshIn);
    this.refreshTimer.unref?.();
    this.codeTimer = setTimeout(() => void this.refresh(code), expiresIn);
    this.codeTimer.unref?.();
  }

  /** A new code while the current one is still shown; a failure keeps the old one and tries again later. */
  private async refresh(previous: PairingCode): Promise<void> {
    if (this.closed || this.state.status !== 'on') return;
    try {
      const code = await this.mintCode();
      if (this.closed || this.state.status !== 'on') return;
      const info = await this.deps.request<TunnelInfo>('GET', '/api/info', { timeoutMs: PAIR_REQUEST_TIMEOUT_MS }).catch(() => undefined);
      this.setState({ ...this.state, ...this.codeFields(code, info, this.state.url) });
      this.scheduleRefresh(code);
    } catch (error) {
      this.deps.log(`[tunnel] could not refresh the pairing code: ${describe(error)}`);
      this.scheduleRefresh({ ...previous, expires_in: PAIRING_CODE_REFRESH_MS / 1000 });
    }
  }

  private clearTimers(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (this.codeTimer) clearTimeout(this.codeTimer);
    this.refreshTimer = undefined;
    this.codeTimer = undefined;
  }

  private clearPairingNow(): void {
    try {
      this.deps.clearPairing();
    } catch {
      // SecretStorage failures must not keep the tunnel on.
    }
  }

  /**
   * Turns remote access on the way the desktop's main process does, `opencode service set remote true`,
   * then waits for a server that reads the setting. Two servers exist in practice:
   *  a) the desktop's background service (`serve --service`) re-reads the configuration and restarts
   *     itself in place, so the same URL answers again with the tunnel advertised;
   *  b) a `serve` this extension spawned reads the file only once, so the host re-opens it first.
   * Whichever it is, the wait that follows only succeeds on a `/api/info` advertising `https://…`.
   */
  private async enableRemote(signal: AbortSignal): Promise<void> {
    const cli = this.deps.cli();
    if (!cli) {
      throw new Error(
        'Remote access needs the OpenCode CLI (`opencode` or the one bundled with OpenCode Desktop) so the extension can run `opencode service set remote true`.',
      );
    }
    const hadRemote = serviceRoute(this.safeReadConfig(serviceConfigFile())) !== undefined;
    this.deps.savePairing(JSON.stringify({ hadRemote }));
    const result = await applyServiceRemote(cli, true, { run: this.deps.runCli });
    if (!result.changed) {
      throw new Error(result.detail ?? 'Could not turn remote access on.');
    }
    this.enabledHere = true;
    this.deps.log('[tunnel] remote access enabled (`opencode service set remote true`)');
    if (signal.aborted) throw new Error('cancelled');
    // If the server we talk to did not restart itself, open it again so it reads the setting.
    await this.deps.restartServer().catch((error: unknown) => {
      this.deps.log(`[tunnel] could not re-open the server: ${describe(error)}`);
    });
  }

  private async setRemote(enabled: boolean): Promise<void> {
    const stored = this.parsePairing();
    if (!enabled && stored?.hadRemote) {
      // Remote access was already on before the request: the desktop (or the user) owns it, leave it on.
      this.deps.clearPairing();
      return;
    }
    const cli = this.deps.cli();
    if (!cli) throw new Error('Remote access needs the OpenCode CLI.');
    const result = await applyServiceRemote(cli, enabled, { run: this.deps.runCli });
    if (!result.changed) throw new Error(result.detail ?? 'Could not change remote access.');
    await this.deps.restartServer().catch((error: unknown) => {
      this.deps.log(`[tunnel] could not re-open the server: ${describe(error)}`);
    });
    this.deps.clearPairing();
  }

  private parsePairing(): { hadRemote?: boolean } | undefined {
    try {
      const raw = this.deps.loadPairing();
      return raw ? (JSON.parse(raw) as { hadRemote?: boolean }) : undefined;
    } catch {
      return undefined;
    }
  }

  private safeReadConfig(file: string): Record<string, unknown> {
    try {
      return this.deps.readServiceConfig(file);
    } catch {
      return {};
    }
  }

  /** Waits until `/api/info` advertises `https://…`, exactly as `opencode pair --remote` does. */
  private async waitForTunnel(signal: AbortSignal): Promise<string> {
    const deadline = this.deps.now() + this.readyTimeoutMs;
    let lastError: unknown;
    while (!signal.aborted) {
      try {
        const info = await this.deps.request<TunnelInfo>('GET', '/api/info', { timeoutMs: PAIR_REQUEST_TIMEOUT_MS });
        const remote = remoteAddress(info.urls);
        if (remote) return remote;
      } catch (error) {
        lastError = error;
      }
      if (this.deps.now() >= deadline) break;
      await this.deps.sleep(this.readyPollMs, signal);
    }
    if (signal.aborted) throw new Error('cancelled');
    // The CLI's own words for this case (`Timed out waiting for the remote tunnel…`).
    throw new Error(
      'Timed out waiting for the remote tunnel; run `opencode pair --remote` in a terminal to retry. Behind an HTTP proxy, give the background service its address with `opencode service set env HTTPS_PROXY <url>` (and `NO_PROXY` for hosts to reach directly).' +
        (lastError ? ` (${firstLine(describe(lastError))})` : ''),
    );
  }

  // --- state ---------------------------------------------------------------

  private setState(state: TunnelState): void {
    if (this.closed) return;
    this.state = state;
    this.deps.onState(state);
  }
}

/**
 * The address a phone ends up opening: for a tunnel, `https://<route>.<host>`. Re-exported so the host can
 * log it without importing the URL helpers twice.
 */
export function tunnelHost(origin: string): string {
  try {
    return new URL(origin).host;
  } catch {
    return origin;
  }
}

function describe(error: unknown): string {
  if (error instanceof Error) return error.message;
  return String(error);
}
