import { existsSync, readdirSync, readFileSync, readlinkSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Discovery of the OpenCode Desktop v2 server (and of a `serve` process that is
 * not published anywhere).
 *
 * Two files matter on Linux, and they are **not** the same file:
 *
 * 1. `$XDG_STATE_HOME/opencode/service.json` (`~/.local/state/opencode/`).
 *    Written by a `opencode-cli serve --service` instance once it is ready:
 *
 *      { id, version, url: "http://127.0.0.1:<port>", pid, password }
 *
 *    It is the registration the CLI's own `service discover` / `service
 *    incumbent` helpers read. The Desktop app also keeps one in its userData
 *    directory (`~/.config/ai.opencode.desktop/service.json`), which is what the
 *    Electron renderer reads.
 * 2. `$XDG_CONFIG_HOME/opencode/service.json` (`~/.config/opencode/`), the
 *    *service configuration*: `{ disabled?, hostname?, port?, password?, cors?,
 *    remote? }`. The password configured here is injected into the server
 *    (`ServerAuthConfig`), so it is the credential a client needs even when the
 *    registration file is missing or unreadable.
 *
 * A plain `opencode-cli serve --hostname … --port 0` (not started by the
 * desktop app) can expose neither password safely nor be matched by pid
 * without root, therefore it is only used when it answers without auth.
 */

export interface ServiceState {
  id?: string;
  version?: string;
  url: string;
  pid: number;
  password: string;
  /** File the registration was read from. */
  source?: string;
}

export interface DesktopInstall {
  /** Path of the `opencode-cli` shipped with OpenCode Desktop. */
  cliPath: string;
  /** Version directory name, e.g. `2.5.1-x64`. */
  versionDir: string;
  /** Version string extracted from the directory, e.g. `2.5.1`. */
  version: string;
}

export interface ServerProcess {
  pid: number;
  /** Encoded argv exactly as found in `/proc/<pid>/cmdline`. */
  args: string;
}

export interface PortListener {
  pid: number;
  port: number;
  address: string;
}

/** `true` when running on Windows (kept as a function so tests can inject it). */
export const isWindows = (env: NodeJS.ProcessEnv = process.env): boolean => (env.OS ?? process.platform) === 'win32';

/**
 * Where OpenCode keeps its *state* (`service.json`, opt-out markers).
 * Linux/macOS use XDG, Windows uses `%LOCALAPPDATA%\opencode`; a legacy
 * `~/.local/state` is still honoured when it exists.
 */
export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== '') return env.XDG_STATE_HOME;
  if (isWindows(env)) {
    const local = env.LOCALAPPDATA ?? env.APPDATA;
    if (local && local.trim() !== '') return join(local, 'opencode');
  }
  return join(homedir(), '.local', 'state');
}

/**
 * Where OpenCode keeps its *configuration* (`service.json` for the desktop
 * client, `auth.json`, `opencode.json`). Windows uses `%APPDATA%\opencode`.
 */
export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  if (env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== '') return env.XDG_CONFIG_HOME;
  if (isWindows(env)) {
    const roaming = env.APPDATA ?? env.LOCALAPPDATA;
    if (roaming && roaming.trim() !== '') return join(roaming, 'opencode');
  }
  return join(homedir(), '.config');
}

/** The client binary name for this platform (`opencode-cli` / `opencode-cli.exe`). */
export const cliBinaryNames = (env: NodeJS.ProcessEnv = process.env): string[] =>
  isWindows(env) ? ['opencode-cli.exe', 'opencode-cli.cmd', 'opencode-cli'] : ['opencode-cli'];

/** `~/.local/state/opencode/service.json` — the CLI service registration. */
export function serviceStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateHome(env), 'opencode', 'service.json');
}

/** `~/.config/opencode/service.json` — the service *configuration* (password, port). */
export function serviceConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), 'opencode', 'service.json');
}

/** `~/.config/ai.opencode.desktop` — the Electron `userData` directory of the desktop app. */
export function desktopUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), 'ai.opencode.desktop');
}

/** Every place a service registration is published, most authoritative first. */
export function serviceStateCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const candidates = [serviceStatePath(env), join(desktopUserDataDir(env), 'service.json')];
  return [...new Set(candidates)];
}

/**
 * Parses and validates a service registration. Returns `undefined` when the
 * payload is malformed, so a corrupt file never crashes activation.
 */
export function parseServiceState(raw: string): ServiceState | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  if (typeof record.url !== 'string' || !/^https?:\/\//.test(record.url.trim())) {
    return undefined;
  }
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid < 0) {
    return undefined;
  }
  const version = typeof record.version === 'string' ? record.version : undefined;
  // The registration is only valid if it names a version *and* a password (the
  // `Health` schema in the CLI requires both).
  const password = typeof record.password === 'string' ? record.password : undefined;
  if (!version || !password) {
    return undefined;
  }
  return {
    id: typeof record.id === 'string' ? record.id : undefined,
    version,
    url: record.url.trim().replace(/\/+$/, ''),
    pid: record.pid,
    password,
    source: undefined,
  };
}

export function readServiceState(path: string): ServiceState | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    const state = parseServiceState(readFileSync(path, 'utf8'));
    return state ? { ...state, source: path } : undefined;
  } catch {
    return undefined;
  }
}

/** Reads the first usable registration among `serviceStateCandidates()`. */
export function discoverService(env: NodeJS.ProcessEnv = process.env): ServiceState | undefined {
  for (const candidate of serviceStateCandidates(env)) {
    const state = readServiceState(candidate);
    if (state) {
      return state;
    }
  }
  return undefined;
}

export interface ServiceConfig {
  disabled?: boolean;
  hostname?: string;
  port?: number;
  password?: string;
  env?: Record<string, string>;
}

/** Parses `~/.config/opencode/service.json`; unknown keys are ignored. */
export function parseServiceConfig(raw: string): ServiceConfig | undefined {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!value || typeof value !== 'object') {
    return undefined;
  }
  const record = value as Record<string, unknown>;
  const config: ServiceConfig = {};
  if (typeof record.disabled === 'boolean') {
    config.disabled = record.disabled;
  }
  if (typeof record.hostname === 'string' && record.hostname !== '') {
    config.hostname = record.hostname;
  }
  if (typeof record.port === 'number' && Number.isInteger(record.port) && record.port > 0 && record.port < 65536) {
    config.port = record.port;
  }
  if (typeof record.password === 'string' && record.password !== '') {
    config.password = record.password;
  }
  if (record.env && typeof record.env === 'object') {
    config.env = record.env as Record<string, string>;
  }
  return config;
}

export function readServiceConfig(path: string = serviceConfigPath()): ServiceConfig | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return parseServiceConfig(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

/** True when `pid` is alive (signal 0 probe). */
export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means the process exists but belongs to another user.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Extracts `2.5.1` out of `2.5.1-x64`. */
export function versionFromDirName(dirName: string): string {
  const match = /^(\d+\.\d+\.\d+)/.exec(dirName);
  return match ? match[1] : dirName;
}

/**
 * Lists the `opencode-cli` binaries bundled with OpenCode Desktop, newest
 * version first. Layout: `~/.config/ai.opencode.desktop/cli/<version>-<arch>/opencode-cli`.
 */
export function findDesktopClis(userDataDir: string = desktopUserDataDir()): DesktopInstall[] {
  const cliRoot = join(userDataDir, 'cli');
  if (!existsSync(cliRoot)) {
    return [];
  }
  const installs: DesktopInstall[] = [];
  try {
    for (const entry of readdirSync(cliRoot)) {
      const cliPath = cliBinaryNames().map((name) => join(cliRoot, entry, name)).find((candidate) => {
        try {
          return statSync(candidate).isFile();
        } catch {
          return false;
        }
      });
      try {
        if (!cliPath || !statSync(cliPath).isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      installs.push({ cliPath: cliPath as string, versionDir: entry, version: versionFromDirName(entry) });
    }
  } catch {
    return [];
  }
  return installs.sort((a, b) => compareVersions(b.version, a.version) || b.versionDir.localeCompare(a.versionDir));
}

/** Numeric semver-ish comparison; missing segments count as 0. */
export function compareVersions(a: string, b: string): number {
  const parse = (value: string): number[] => value.split('.').map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0);
    if (delta !== 0) {
      return delta;
    }
  }
  return 0;
}

/**
 * Lists live `opencode-cli serve` processes by reading `/proc`.
 *
 * Matches the executable path (`opencode-cli`, or `opencode` when the legacy
 * CLI is used) whose arguments contain `serve`. Processes owned by other users
 * are skipped: their arguments are unreadable, so we would only guess.
 */
export function listServerProcesses(procRoot = '/proc'): ServerProcess[] {
  if (!existsSync(procRoot)) {
    return [];
  }
  const processes: ServerProcess[] = [];
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    const pid = Number(entry);
    if (pid === process.pid) {
      continue;
    }
    let argv: string[];
    try {
      const raw = readFileSync(join(procRoot, entry, 'cmdline'), 'utf8');
      argv = raw.split('\0').filter((part) => part !== '');
    } catch {
      continue;
    }
    if (argv.length < 2) {
      continue;
    }
    const executable = (argv[0].split(/[\\/]/u).pop() ?? '').replace(/\.(exe|cmd|bat)$/iu, '');
    if (executable !== 'opencode-cli' && executable !== 'opencode') {
      continue;
    }
    if (!argv.slice(1).includes('serve')) {
      continue;
    }
    processes.push({ pid, args: argv.join(' ') });
  }
  return processes;
}

/** True when a `serve` argv belongs to the desktop background service. */
export function isServiceProcess(argv: string): boolean {
  return argv.includes('--service');
}

/** Parses `/proc/net/tcp{,6}` + `/proc/<pid>/fd` to find who listens on a port. */
export function listeningPids(port: number, procRoot = '/proc'): number[] {
  const inodes = new Set<string>();
  for (const file of ['tcp', 'tcp6']) {
    let content: string;
    try {
      content = readFileSync(join(procRoot, 'net', file), 'utf8');
    } catch {
      continue;
    }
    for (const line of content.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10) {
        continue;
      }
      const local = columns[1];
      const state = columns[3];
      if (state !== '0A') {
        continue; // 0A = LISTEN
      }
      const localPort = Number.parseInt(local.split(':')[1] ?? '', 16);
      if (localPort === port) {
        inodes.add(columns[9]);
      }
    }
  }
  if (inodes.size === 0) {
    return [];
  }
  const pids: number[] = [];
  let entries: string[];
  try {
    entries = readdirSync(procRoot);
  } catch {
    return [];
  }
  for (const entry of entries) {
    if (!/^\d+$/.test(entry)) {
      continue;
    }
    let fds: string[];
    try {
      fds = readdirSync(join(procRoot, entry, 'fd'));
    } catch {
      continue;
    }
    for (const fd of fds) {
      let target: string;
      try {
        target = readlinkSync(join(procRoot, entry, 'fd', fd));
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && inodes.has(match[1])) {
        pids.push(Number(entry));
        break;
      }
    }
  }
  return pids;
}

/** Candidate paths of the desktop application launcher / bundle. */
export function desktopAppCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const candidates = [
    // The launcher in ~/.local/bin is frequently stale (it pins an old AppImage
    // path), so the installed bundle is tried first when it exists.
    '/opt/OpenCode/ai.opencode',
    '/opt/OpenCode/opencode',
    '/opt/opencode-desktop/opencode-desktop',
    '/usr/bin/opencode-desktop',
    '/usr/local/bin/opencode-desktop',
    join(home, '.local', 'bin', 'opencode-desktop'),
    '/Applications/OpenCode.app',
    join(env.LOCALAPPDATA ?? '', 'OpenCode', 'OpenCode.exe'),
  ];
  return candidates.filter((candidate) => candidate !== '' && existsSync(candidate));
}

/** True when a launcher path resolves to a file that actually exists. */
export function launcherTarget(path: string): string | undefined {
  try {
    const info = statSync(path);
    return info.isFile() ? path : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Builds the deep link that opens one session in the desktop app.
 *
 * The desktop renderer's routes are `/`, `/automations`, `/settings`,
 * `/new-session` and `/server/:serverKey/session/:id`. A session that lives on
 * this machine's own server uses the reserved key `local`; any other server is
 * addressed by its id, base64url-encoded. The app registers the `opencode:`
 * protocol handler and forwards `opencode://` URLs to its router.
 */
export function buildDeepLink(sessionID: string, serverID: string | undefined): string {
  const serverKey = encodeBase64Url(serverID && serverID !== '' ? serverID : 'local');
  return `opencode:///server/${serverKey}/session/${encodeURIComponent(sessionID)}`;
}

export function encodeBase64Url(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function decodeBase64Url(value: string): string | undefined {
  try {
    return Buffer.from(value.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
  } catch {
    return undefined;
  }
}
