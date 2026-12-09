import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable as NodeReadable } from 'node:stream';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import * as vscode from 'vscode';
import {
  ServiceState,
  desktopAppCandidates,
  findDesktopClis,
  isProcessAlive,
  readServiceState,
  serviceStatePath,
} from '../core/desktopDiscovery';
import { OpenCodeClient, ServerInfo } from '../core/opencodeClient';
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
}

export interface Hooks {
  log: (message: string) => void;
  /** Called when a server we did not start disappears. */
  onServerLost?: () => void;
}

const PROBE_TIMEOUT_MS = 2000;
const STARTUP_TIMEOUT_MS = 30000;
const STARTUP_POLL_INTERVAL_MS = 250;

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
 * Owns the connection to an OpenCode server.
 *
 * Resolution order (setting `opencode.serverLocation`):
 * 1. `configured`  — `opencode.serverUrl` is set: attach to it.
 * 2. `desktop`     — the OpenCode Desktop app's background service
 *                    (`~/.local/state/opencode/service.json`, or a live
 *                    `opencode-cli serve --service` process).
 * 3. `desktop-cli` — `opencode serve` spawned from the `opencode-cli` bundled
 *                    with OpenCode Desktop (same server build as the app).
 * 4. `cli`         — last resort, `opencode serve` from `opencode.binaryPath`
 *                    or `opencode` on PATH.
 */
export class ServerManager {
  private server: RunningServer | undefined;
  private pending: Promise<RunningServer> | undefined;
  private child: ServerProcess | undefined;
  private childOutput: string[] = [];
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly log: vscode.OutputChannel,
    private readonly hooks: Hooks,
  ) {
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((event) => {
        if (event.affectsConfiguration('opencode.serverUrl') || event.affectsConfiguration('opencode.serverLocation') || event.affectsConfiguration('opencode.binaryPath') || event.affectsConfiguration('opencode.serverPassword') || event.affectsConfiguration('opencode.desktopCliPath')) {
          this.hooks.log('Server settings changed; restarting the connection on next use.');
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
      return this.commit({ client, baseUrl: client.baseUrl, password: settings.serverPassword || undefined, origin: 'configured', pid: info?.pid, version: info?.version });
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

  /** Attaches to the desktop app's service if one is running and reachable. */
  private async tryDesktop(directory: string): Promise<RunningServer | undefined> {
    const state = readServiceState(serviceStatePath());
    if (!state) {
      this.hooks.log('No OpenCode Desktop service state file found.');
      return undefined;
    }
    if (!isProcessAlive(state.pid)) {
      this.hooks.log(`Desktop service state is stale (pid ${state.pid} is gone).`);
      return undefined;
    }
    return this.attachDesktop(state, directory);
  }

  private async attachDesktop(state: ServiceState, directory: string): Promise<RunningServer | undefined> {
    const client = new OpenCodeClient({ baseUrl: state.url, password: state.password, directory });
    const info = await probe(client).catch(() => undefined);
    if (!info) {
      this.hooks.log(`Desktop service at ${state.url} (pid ${state.pid}) is not answering; falling back.`);
      return undefined;
    }
    this.hooks.log(`Attached to OpenCode Desktop service ${state.url} (pid ${state.pid}, version ${info.version ?? state.version ?? 'unknown'}).`);
    this.watchDesktopExit(state.pid);
    return this.commit({
      client,
      baseUrl: state.url,
      password: state.password,
      origin: 'desktop',
      pid: state.pid,
      version: info.version ?? state.version,
    });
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

  private desktopWatchTimer: NodeJS.Timeout | undefined;

  /**
   * Starts `opencode serve` on a free port. Prefers the `opencode-cli` shipped
   * with OpenCode Desktop (identical server build to the app), then
   * `opencode.binaryPath`, then `opencode` from PATH.
   */
  private async spawnServer(settings: Settings, directory: string): Promise<RunningServer | undefined> {
    const candidates = this.serverCommandCandidates(settings, directory);
    for (const candidate of candidates) {
      this.hooks.log(`Starting server: ${candidate.command} ${candidate.args.join(' ')} (cwd ${directory})`);
      const started = await this.startProcess(candidate.command, candidate.args, directory, candidate.origin).catch((error: unknown) => {
        this.hooks.log(`Failed to start ${candidate.command}: ${errorMessage(error)}`);
        return undefined;
      });
      if (started) {
        return started;
      }
    }
    return undefined;
  }

  private serverCommandCandidates(settings: Settings, _directory: string): Array<{ command: string; args: string[]; origin: 'desktop-cli' | 'cli' }> {
    const candidates: Array<{ command: string; args: string[]; origin: 'desktop-cli' | 'cli' }> = [];
    const desktopClis = settings.desktopCliPath !== '' ? [{ cliPath: settings.desktopCliPath }] : findDesktopClis();
    for (const install of desktopClis) {
      if (existsSync(install.cliPath)) {
        candidates.push({ command: install.cliPath, args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], origin: 'desktop-cli' });
      }
    }
    if (settings.binaryPath !== '') {
      candidates.push({ command: expandPath(settings.binaryPath, _directory || homedir()), args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], origin: 'cli' });
    }
    candidates.push({ command: 'opencode', args: ['serve', '--hostname', '127.0.0.1', '--port', '0'], origin: 'cli' });
    return candidates;
  }

  /**
   * Spawns the server and learns its port + password from its stderr banner.
   * `opencode serve` prints:
   *   server listening on http://127.0.0.1:<port>
   *   server password <password>
   */
  private async startProcess(command: string, args: string[], cwd: string, origin: 'desktop-cli' | 'cli'): Promise<RunningServer | undefined> {
    const child: ServerProcess = spawn(command, args, {
      cwd,
      env: { ...process.env, OPENCODE_CLIENT: 'opencode-harness', BROWSER: 'none' },
      stdio: ['ignore', 'pipe', 'pipe'] as const,
    });
    this.child = child;
    this.childOutput = [];

    const banner = await new Promise<{ url: string; password?: string }>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out after ${STARTUP_TIMEOUT_MS}ms; output: ${this.childOutput.slice(-5).join(' | ')}`)), STARTUP_TIMEOUT_MS);
      let buffer = '';
      let resolvedUrl: string | undefined;
      const handle = (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        this.childOutput.push(chunk.toString('utf8').trim());
        if (this.childOutput.length > 50) {
          this.childOutput.shift();
        }
        for (const line of buffer.split('\n')) {
          if (/^server listening on/i.test(line.trim())) {
            const match = /(https?:\/\/[^\s]+)/.exec(line);
            if (match) {
              resolvedUrl = match[1].replace(/\/+$/, '');
              this.log.appendLine(`[server] ${line.trim()}`);
            }
          }
          if (/^server password/i.test(line.trim())) {
            this.log.appendLine('[server] password received');
          }
        }
        const passwordMatch = /server password ([^\s]+)/.exec(buffer);
        if (resolvedUrl && passwordMatch) {
          clearTimeout(timer);
          resolve({ url: resolvedUrl, password: passwordMatch[1] });
        }
      };
      child.stdout.on('data', handle);
      child.stderr.on('data', handle);
      child.once('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`Server exited with code ${code}`));
      });
    }).catch((error: unknown) => {
      this.hooks.log(errorMessage(error));
      this.killChild(child);
      this.child = undefined;
      return undefined;
    });

    if (!banner) {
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

    const client = new OpenCodeClient({ baseUrl: banner.url, password: banner.password, directory: cwd });
    // The banner can precede full readiness; probe before handing it out.
    const info = await waitForServer(client);
    this.hooks.log(`Server ready at ${banner.url} (version ${info?.version ?? 'unknown'}, origin ${origin}).`);
    return this.commit({ client, baseUrl: banner.url, password: banner.password, origin, pid: child.pid, version: info?.version });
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
    if (child.exitCode !== null || child.killed) {
      return;
    }
    this.hooks.log(`Stopping server process ${child.pid}.`);
    child.kill('SIGTERM');
    const timer = setTimeout(() => {
      if (child.exitCode === null) {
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
    }
    if (this.child) {
      this.killChild(this.child);
      this.child = undefined;
    }
  }

  /** Path of the desktop application, used by the *Open in Desktop* command. */
  static desktopApp(configured: string): string | undefined {
    if (configured.trim() !== '') {
      return configured.trim();
    }
    return desktopAppCandidates()[0];
  }
}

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

