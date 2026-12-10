import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { redactSecrets } from './redact';
import type { Readable as NodeReadable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import {
  desktopAppCandidates,
  discoverService,
  findDesktopClis,
  isProcessAlive,
  isServiceProcess,
  listServerProcesses,
  readServiceConfig,
} from '../core/desktopDiscovery';
import { OpenCodeClient, ServerInfo } from '../core/opencodeClient';
import { findServiceByPort, listeningPortOf, portFromArgs, spawnDirectory } from '../core/processScan';
import { expandPath } from '../core/paths';

/** stdout/stderr are piped; stdin is ignored. */
type ServerProcess = ChildProcessByStdio<null, NodeReadable, NodeReadable>;

export interface RunningServer {
  client: OpenCodeClient;
  baseUrl: string;
  password?: string;
  /** How this server was obtained. */
  origin: 'configured' | 'desktop' | 'desktop-cli' | 'cli';
  pid?: number;
  version?: string;
  /** True when this extension spawned the process (and therefore owns it). */
  owned: boolean;
}

export interface Hooks {
  log: (message: string) => void;
  /** Called when a server we did not start disappears. */
  onServerLost?: () => void;
}

const PROBE_TIMEOUT_MS = 2000;
const STARTUP_TIMEOUT_MS = 30000;
const STARTUP_POLL_INTERVAL_MS = 250;
/** `--service` finds its own free port (49374 for `latest`, else a derived one). */
const SERVICE_PORT = 49374;

interface Settings {
  binaryPath: string;
  serverUrl: string;
  serverPassword: string;
  serverLocation: 'auto' | 'desktop' | 'binary' | 'none';
  desktopCliPath: string;
}

function readSettings(): Settings {
  const config = vscode.workspace.getConfiguration('opencode');
  return {
    binaryPath: config.get<string>('binaryPath', '').trim(),
    serverUrl: config.get<string>('serverUrl', '').trim(),
    serverPassword: config.get<string>('serverPassword', '').trim(),
    serverLocation: config.get<'auto' | 'desktop' | 'binary' | 'none'>('serverLocation', 'auto'),
    desktopCliPath: config.get<string>('desktopCliPath', '').trim(),
  };
}

/**
 * Environment for the server process.
 *
 * `opencode-cli` is a Bun-compiled binary; an inherited `ELECTRON_RUN_AS_NODE`
 * (present when VS Code itself was started from an Electron shell or a test
 * harness) makes it boot as a half-initialised Node process whose HTTP server
 * answers 401 for every request. Electron-only switches are removed.
 */
export function sanitizedEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const copy: NodeJS.ProcessEnv = { ...env };
  for (const name of ['ELECTRON_RUN_AS_NODE', 'ELECTRON_NO_ATTACH_CONSOLE', 'ELECTRON_ENABLE_LOGGING']) {
    delete copy[name];
  }
  return copy;
}

function serverProcessCwd(): string {
  return ensureDirectory(process.env.OPENCODE_SERVER_CWD ?? spawnDirectory()) ?? homedir();
}

function ensureDirectory(path: string): string | undefined {
  try {
    mkdirSync(path, { recursive: true });
    return path;
  } catch {
    return undefined;
  }
}

/**
 * Owns the connection to an OpenCode server (the OpenCode Desktop v2 one
 * whenever possible).
 *
 * Resolution order (setting `opencode.serverLocation`):
 * 1. `configured`  — `opencode.serverUrl` is set: attach to it.
 * 2. `desktop`     — a `opencode-cli serve --service` instance:
 *                    a. its registration (`~/.local/state/opencode/service.json`
 *                       or the desktop userData copy) + password;
 *                    b. the service port (49374) or the port the process
 *                       listens on, using the configured password from
 *                       `~/.config/opencode/service.json`.
 * 3. `desktop-cli` — `opencode serve` spawned from the newest `opencode-cli`
 *                    bundled with OpenCode Desktop (same server build as the
 *                    app), on a free port, owned (and killed) by us.
 * 4. `cli`         — last resort, `opencode serve` from `opencode.binaryPath`
 *                    or `opencode` on PATH.
 *
 * A server started with `--port 0` by somebody else can be attached to, but its
 * password is not readable without root: it is only used when it answers
 * without auth.
 */
export class ServerManager {
  private server: RunningServer | undefined;
  private pending: Promise<RunningServer> | undefined;
  private child: ServerProcess | undefined;
  private childOutput: string[] = [];
  private desktopWatchTimer: NodeJS.Timeout | undefined;
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly log: vscode.OutputChannel,
    private readonly hooks: Hooks,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (
          event.affectsConfiguration('opencode.serverUrl') ||
          event.affectsConfiguration('opencode.serverLocation') ||
          event.affectsConfiguration('opencode.binaryPath') ||
          event.affectsConfiguration('opencode.serverPassword') ||
          event.affectsConfiguration('opencode.desktopCliPath')
        ) {
          this.hooks.log('Server settings changed; the connection will be re-resolved on next use.');
          void this.stop();
        }
      }),
    );
  }

  get current(): RunningServer | undefined {
    return this.server;
  }

  async ensure(directory: string): Promise<RunningServer> {
    if (this.server) {
      return this.server;
    }
    if (this.pending) {
      return this.pending;
    }
    this.pending = this.resolve(directory).finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async resolve(directory: string): Promise<RunningServer> {
    const settings = readSettings();

    if (settings.serverUrl !== '') {
      this.hooks.log(`Using configured server ${settings.serverUrl}`);
      const client = new OpenCodeClient({ baseUrl: settings.serverUrl, password: settings.serverPassword || undefined, directory });
      const info = await probe(client).catch((error: unknown) => {
        throw new Error(`Configured server ${settings.serverUrl} is unreachable: ${errorMessage(error)}`);
      });
      return this.commit({ client, baseUrl: client.baseUrl, password: settings.serverPassword || undefined, origin: 'configured', pid: info?.pid, version: info?.version, owned: false });
    }

    if (settings.serverLocation === 'none') {
      throw new Error('No OpenCode server: set opencode.serverUrl, or opencode.serverLocation to "auto".');
    }

    if (settings.serverLocation === 'auto' || settings.serverLocation === 'desktop') {
      const desktop = await this.tryDesktop(directory);
      if (desktop) {
        return desktop;
      }
      if (settings.serverLocation === 'desktop') {
        throw new Error('No OpenCode Desktop server found. Start the OpenCode app, or set opencode.serverLocation to "auto".');
      }
    }

    if (settings.serverLocation === 'auto' || settings.serverLocation === 'binary') {
      const spawned = await this.spawnServer(settings, directory);
      if (spawned) {
        return spawned;
      }
      if (settings.serverLocation === 'binary') {
        throw new Error('Could not start `opencode serve`; check opencode.binaryPath.');
      }
    }

    throw new Error('No OpenCode server available. Install OpenCode Desktop, or set opencode.binaryPath.');
  }

  // ---------------------------------------------------------------------------
  // Desktop service

  /** Attaches to a desktop `--service` instance, in the order described above. */
  private async tryDesktop(directory: string): Promise<RunningServer | undefined> {
    const config = readServiceConfig();
    const registration = discoverService();
    if (registration) {
      this.hooks.log(`Desktop service registration: ${registration.url} (pid ${registration.pid}, version ${registration.version}, ${registration.source ?? 'unknown file'}).`);
      const attached = await this.attach(directory, registration.url, registration.password, registration.pid, registration.version);
      if (attached) {
        return attached;
      }
    } else {
      this.hooks.log('No readable OpenCode Desktop service registration found.');
    }

    // The registration file can be missing (older builds), owned by another
    // user, or stale; ask the process instead.
    const serviceProcess = listServerProcesses().find((serverProcess) => isServiceProcess(serverProcess.args));
    const service = serviceProcess ?? findServiceByPort(SERVICE_PORT);
    if (!service) {
      return undefined;
    }
    if (!config?.password) {
      this.hooks.log('A desktop service is running but no password is configured in ~/.config/opencode/service.json (set opencode.serverPassword or configure the service).');
      return undefined;
    }
    const port = portFromArgs(service.args) ?? SERVICE_PORT;
    const url = `http://127.0.0.1:${port}`;
    this.hooks.log(`Desktop service process ${service.pid}; using ${url} with the configured service password.`);
    return this.attach(directory, url, config.password, service.pid, undefined);
  }

  /** Probes a candidate and commits it when it answers with the given credentials. */
  private async attach(directory: string, url: string, password: string, pid: number, version: string | undefined): Promise<RunningServer | undefined> {
    if (!isProcessAlive(pid)) {
      this.hooks.log(`Desktop service ${url} is stale (pid ${pid} is gone).`);
      return undefined;
    }
    const client = new OpenCodeClient({ baseUrl: url, password, directory });
    const info = await probe(client).catch(() => undefined);
    if (!info) {
      this.hooks.log(`Desktop service at ${url} (pid ${pid}) is not answering with the available credentials; falling back.`);
      return undefined;
    }
    this.hooks.log(`Attached to OpenCode Desktop service ${url} (pid ${pid}, version ${info.version ?? version ?? 'unknown'}).`);
    this.watchDesktopExit(pid);
    return this.commit({ client, baseUrl: url, password, origin: 'desktop', pid, version: info.version ?? version, owned: false });
  }

  /** Polls the desktop process; if it dies, re-resolve on next use. */
  private watchDesktopExit(pid: number): void {
    if (this.desktopWatchTimer) {
      clearInterval(this.desktopWatchTimer);
    }
    this.desktopWatchTimer = setInterval(() => {
      if (this.server?.origin !== 'desktop') {
        return;
      }
      if (!isProcessAlive(pid)) {
        this.hooks.log(`OpenCode Desktop service (pid ${pid}) exited.`);
        this.server = undefined;
        if (this.desktopWatchTimer) {
          clearInterval(this.desktopWatchTimer);
          this.desktopWatchTimer = undefined;
        }
        this.hooks.onServerLost?.();
      }
    }, 5000);
    this.desktopWatchTimer.unref?.();
  }

  // ---------------------------------------------------------------------------
  // Spawning

  /**
   * Starts `opencode serve` on a free port. Prefers the newest `opencode-cli`
   * shipped with OpenCode Desktop (identical server build to the app), then
   * `opencode.binaryPath`, then `opencode` from PATH.
   */
  private async spawnServer(settings: Settings, directory: string): Promise<RunningServer | undefined> {
    const candidates = this.serverCommandCandidates(settings);
    for (const candidate of candidates) {
      this.hooks.log(`Starting server: ${candidate.command} ${candidate.args.join(' ')} (cwd ${directory})`);
      const started = await this.startProcess(candidate.command, candidate.args, serverProcessCwd(), candidate.origin, directory).catch((error: unknown) => {
        this.hooks.log(`Failed to start ${candidate.command}: ${errorMessage(error)}`);
        return undefined;
      });
      if (started) {
        return started;
      }
    }
    return undefined;
  }

  private serverCommandCandidates(settings: Settings): Array<{ command: string; args: string[]; origin: 'desktop-cli' | 'cli' }> {
    const candidates: Array<{ command: string; args: string[]; origin: 'desktop-cli' | 'cli' }> = [];
    const desktopClis = settings.desktopCliPath !== '' ? [{ cliPath: expandPath(settings.desktopCliPath, homedir()) }] : findDesktopClis();
    for (const install of desktopClis) {
      if (existsSync(install.cliPath)) {
        candidates.push({ command: install.cliPath, args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], origin: 'desktop-cli' });
      }
    }
    if (settings.binaryPath !== '') {
      candidates.push({ command: expandPath(settings.binaryPath, homedir()), args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], origin: 'cli' });
    }
    candidates.push({ command: 'opencode', args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], origin: 'cli' });
    return candidates;
  }

  /**
   * Spawns the server and learns its port + password.
   *
   * Some builds (2.4.x) print a banner on stderr:
   *   server listening on http://127.0.0.1:<port>
   *   server password <password>
   * Others (2.5.x) print nothing at all: they read the password from
   * `OPENCODE_PASSWORD`/`OPENCODE_SERVER_PASSWORD` and never publish it, so a
   * fresh random password is passed in the environment and the port is taken
   * from the listening socket (`/proc/net/tcp` + `/proc/<pid>/fd`). If neither
   * works the process is killed and the next candidate is tried.
   */
  private async startProcess(command: string, args: string[], cwd: string, origin: 'desktop-cli' | 'cli', sessionDirectory?: string): Promise<RunningServer | undefined> {
    // The 2.5.x server takes its password from these variables (falling back to a
  // random one it never prints). 2.4.x ignores them and prints a banner instead,
  // which is why both paths are handled.
  const password = randomBytes(32).toString('base64url');
    // `OPENCODE_SERVER_CWD` lets the integration harness point the spawned
    // server at a scratch directory; by default it is a directory we own.
    const workingDirectory = serverProcessCwd() ?? cwd;
    this.hooks.log(`Spawning ${command} in ${workingDirectory}.`);
    // On Windows the global `opencode` is a `.cmd` shim: Node cannot spawn that
    // without a shell, so the bare command (and anything resolved from PATH) is
    // spawned through `cmd.exe`. Absolute paths stay direct to keep arguments
    // quoted exactly as given.
    const bare = !command.includes('/') && !command.includes('\\');
    const child: ServerProcess = spawn(command, args, {
      cwd: workingDirectory,
      env: {
        ...sanitizedEnv(),
        OPENCODE_CLIENT: 'opencode-harness',
        OPENCODE_PASSWORD: password,
        BROWSER: 'none',
      },
      stdio: ['ignore', 'pipe', 'pipe'] as const,
      shell: process.platform === 'win32' && bare,
      windowsHide: true,
    });
    this.child = child;
    this.childOutput = [];

    const banner = await waitForBanner(child, this.childOutput, this.log, this.hooks.log, STARTUP_TIMEOUT_MS, password);
    if (!banner) {
      this.killChild(child);
      this.child = undefined;
      return undefined;
    }

    child.on('exit', (code, signal) => {
      if (this.child === child) {
        this.hooks.log(`Server process exited (code ${code}, signal ${signal}).`);
        this.child = undefined;
        this.server = undefined;
        this.hooks.onServerLost?.();
      }
    });

    // The process cwd is independent from the directory sessions are bound to.
    const client = new OpenCodeClient({ baseUrl: banner.url, password: banner.password, directory: sessionDirectory ?? cwd });
    // The banner can precede full readiness; probe before handing it out.
    const info = await waitForServer(client);
    if (!info) {
      this.hooks.log(`Server at ${banner.url} never answered /api/info; stopping it.`);
      this.killChild(child);
      this.child = undefined;
      return undefined;
    }
    this.hooks.log(`Server ready at ${banner.url} (version ${info?.version ?? 'unknown'}, origin ${origin}, pid ${child.pid}).`);
    return this.commit({ client, baseUrl: banner.url, password: banner.password, origin, pid: child.pid, version: info?.version, owned: true });
  }

  private commit(server: RunningServer): RunningServer {
    this.server = server;
    return server;
  }

  async restart(directory: string): Promise<RunningServer> {
    await this.stop();
    return this.ensure(directory);
  }

  async stop(): Promise<void> {
    if (this.desktopWatchTimer) {
      clearInterval(this.desktopWatchTimer);
      this.desktopWatchTimer = undefined;
    }
    if (this.child) {
      this.killChild(this.child);
      this.child = undefined;
    }
    this.server = undefined;
  }

  private killChild(child: ServerProcess): void {
    if (child.exitCode !== null || child.signalCode !== null) {
      return;
    }
    this.hooks.log(`Stopping server process ${child.pid}.`);
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill('SIGKILL');
      }
    }, 3000);
    timer.unref?.();
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    if (this.desktopWatchTimer) {
      clearInterval(this.desktopWatchTimer);
      this.desktopWatchTimer = undefined;
    }
    void this.stop();
  }

  /** Path of the desktop application, used by the *Open in Desktop* command. */
  static desktopApp(configured: string): string | undefined {
    if (configured.trim() !== '') {
      return configured.trim();
    }
    return desktopAppCandidates()[0];
  }
}

/**
 * Waits for either the legacy banner (url + password) or a listening socket.
 * Returns `undefined` after `STARTUP_TIMEOUT_MS` or if the process dies.
 */
export async function waitForBanner(
  child: ServerProcess,
  output: string[],
  log: vscode.OutputChannel,
  hookLog: (message: string) => void,
  timeoutMs = STARTUP_TIMEOUT_MS,
  fallbackPassword?: string,
): Promise<{ url: string; password?: string } | undefined> {
  return new Promise<{ url: string; password?: string } | undefined>((resolve) => {
    let buffer = '';
    let settled = false;
    let poll: NodeJS.Timeout | undefined;
    const finish = (value: { url: string; password?: string } | undefined) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      if (poll) {
        clearInterval(poll);
      }
      resolve(value);
    };
    const timer = setTimeout(() => {
      hookLog(`Server start timed out after ${timeoutMs}ms; output: ${redactSecrets(output.slice(-5).join(' | ')) || '(silent)'}`);
      finish(undefined);
    }, timeoutMs);
    timer.unref?.();

    const handle = (chunk: Buffer) => {
      const text = chunk.toString('utf8');
      buffer += text;
      for (const line of text.split('\n')) {
        if (line.trim() !== '') {
          output.push(line.trim());
          if (line.trim().length <= 200) {
            log.appendLine(`[server] ${redactSecrets(line.trim())}`);
          }
        }
      }
      if (output.length > 50) {
        output.splice(0, output.length - 50);
      }
      const urlMatch = /server listening on\s+(https?:\/\/\S+)/i.exec(buffer);
      const passwordMatch = /server password\s+(\S+)/.exec(buffer);
      if (urlMatch && passwordMatch) {
        finish({ url: urlMatch[1].replace(/\/+$/, ''), password: passwordMatch[1] });
      }
    };
    child.stdout?.on('data', handle);
    child.stderr?.on('data', handle);
    child.once('error', (error) => {
      hookLog(`Server process error: ${error.message}`);
      finish(undefined);
    });
    child.once('exit', (code) => {
      hookLog(`Server exited with code ${code}`);
      finish(undefined);
    });

    // Silent builds: discover the port from the socket table instead.
    poll = setInterval(() => {
      if (settled || child.pid === undefined) {
        return;
      }
      const port = listeningPortOf(child.pid);
      if (port !== undefined) {
        hookLog(`Server pid ${child.pid} is listening on port ${port}${fallbackPassword ? ' (password from OPENCODE_PASSWORD)' : ' (no password configured)'}.`);
        finish({ url: `http://127.0.0.1:${port}`, password: fallbackPassword });
      }
    }, STARTUP_POLL_INTERVAL_MS);
    poll.unref?.();
  });
}


/** Ports the given pid listens on, according to `/proc/net/tcp{,6}`. */
async function probe(client: OpenCodeClient): Promise<ServerInfo | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    return await client.info({ signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForServer(client: OpenCodeClient, timeoutMs = STARTUP_TIMEOUT_MS): Promise<ServerInfo | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      return await probe(client);
    } catch {
      if (Date.now() > deadline) {
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, STARTUP_POLL_INTERVAL_MS));
    }
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
