import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Discovery of the OpenCode Desktop v2 background service.
 *
 * The desktop app (Electron) spawns `opencode-cli serve --service`. On startup
 * that child publishes its address and password by atomically writing
 * `$XDG_STATE_HOME/opencode/service.json`:
 *
 *   { id, version, url: "http://127.0.0.1:<port>", pid, password }
 *
 * The renderer talks to it with HTTP basic auth (`opencode` / password) on the
 * `/api/*` surface. There is no other handshake, so reading this file is the
 * only way to attach to a running desktop server.
 */

export interface ServiceState {
  id?: string;
  version?: string;
  url: string;
  pid: number;
  password: string;
}

export interface DesktopInstall {
  /** Path of the `opencode-cli` shipped with OpenCode Desktop. */
  cliPath: string;
  /** Version directory name, e.g. `2.4.6-x64`. */
  versionDir: string;
  /** Version string extracted from the directory, e.g. `2.4.6`. */
  version: string;
}

export function stateHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_STATE_HOME && env.XDG_STATE_HOME.trim() !== '' ? env.XDG_STATE_HOME : join(homedir(), '.local', 'state');
}

export function configHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.XDG_CONFIG_HOME && env.XDG_CONFIG_HOME.trim() !== '' ? env.XDG_CONFIG_HOME : join(homedir(), '.config');
}

/** `~/.local/state/opencode/service.json` — or `$XDG_STATE_HOME/opencode/service.json`. */
export function serviceStatePath(env: NodeJS.ProcessEnv = process.env): string {
  return join(stateHome(env), 'opencode', 'service.json');
}

/** `~/.config/ai.opencode.desktop` — the Electron `userData` directory of the desktop app. */
export function desktopUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  return join(configHome(env), 'ai.opencode.desktop');
}

/**
 * Parses and validates the content of `service.json`. Returns `undefined` when
 * the payload is malformed, so a corrupt file never crashes activation.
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
  if (typeof record.url !== 'string' || record.url.trim() === '') {
    return undefined;
  }
  if (typeof record.pid !== 'number' || !Number.isInteger(record.pid) || record.pid < 0) {
    return undefined;
  }
  if (typeof record.password !== 'string' || record.password === '') {
    return undefined;
  }
  return {
    id: typeof record.id === 'string' ? record.id : undefined,
    version: typeof record.version === 'string' ? record.version : undefined,
    url: record.url.replace(/\/+$/, ''),
    pid: record.pid,
    password: record.password,
  };
}

export function readServiceState(path: string): ServiceState | undefined {
  if (!existsSync(path)) {
    return undefined;
  }
  try {
    return parseServiceState(readFileSync(path, 'utf8'));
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

/** Extracts `2.4.6` out of `2.4.6-x64`. */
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
      const cliPath = join(cliRoot, entry, 'opencode-cli');
      try {
        if (!statSync(cliPath).isFile()) {
          continue;
        }
      } catch {
        continue;
      }
      installs.push({ cliPath, versionDir: entry, version: versionFromDirName(entry) });
    }
  } catch {
    return [];
  }
  return installs.sort((a, b) => compareVersions(b.version, a.version));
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

/** Candidate paths of the desktop application launcher / bundle. */
export function desktopAppCandidates(env: NodeJS.ProcessEnv = process.env): string[] {
  const home = homedir();
  const candidates = [
    join(home, '.local', 'bin', 'opencode-desktop'),
    '/opt/OpenCode/ai.opencode',
    '/usr/bin/opencode-desktop',
    '/usr/local/bin/opencode-desktop',
    '/Applications/OpenCode.app',
    join(env.LOCALAPPDATA ?? '', 'OpenCode', 'OpenCode.exe'),
  ];
  return candidates.filter((candidate) => candidate !== '' && existsSync(candidate));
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
