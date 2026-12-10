import { readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { isServiceProcess, listServerProcesses, listeningPids } from './desktopDiscovery';

/**
 * `/proc` helpers for talking to an already running OpenCode server without
 * any help from that server.
 *
 * The 2.5.x `serve` never prints its address, so the port has to be read from
 * the process' listening sockets, and a desktop `--service` instance that was
 * started without a readable registration file has to be found by port. Both
 * are pure functions over `/proc`, which keeps them unit-testable.
 */

/**
 * Working directory owned by the extension, used for server processes we spawn
 * inside the user's home (where the user config lives).
 *
 * `opencode serve` evaluates the config *policy* layer for its working
 * directory; a global `mcp` entry whose local command cannot run (missing
 * binary, missing trending tap, …) then aborts the boot before the HTTP server
 * reads its password, and every request answers 401 "Authentication required".
 * Running from a neutral directory keeps the user's tiers while avoiding
 * whatever per-directory policy the workspace drags in.
 */
export function spawnDirectory(root: NodeJS.ProcessEnv = process.env): string {
  const base = root.XDG_DATA_HOME && root.XDG_DATA_HOME.trim() !== '' ? root.XDG_DATA_HOME : join(root.HOME || homedir(), '.local', 'share');
  return join(base, 'opencode-harness', 'server');
}

/** Ports the given pid listens on, according to `/proc/net/tcp{,6}`. */
export function listeningPortOf(pid: number): number | undefined {
  const sockets = new Set<string>();
  for (const file of ['tcp', 'tcp6']) {
    let content: string;
    try {
      content = readFileSync(`/proc/net/${file}`, 'utf8');
    } catch {
      continue;
    }
    for (const line of content.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length >= 10 && columns[3] === '0A') {
        sockets.add(columns[9]);
      }
    }
  }
  if (sockets.size === 0) {
    return undefined;
  }
  let fds: string[];
  try {
    fds = readdirSync(`/proc/${pid}/fd`);
  } catch {
    return undefined;
  }
  for (const fd of fds) {
    let target: string;
    try {
      target = readlinkSync(`/proc/${pid}/fd/${fd}`);
    } catch {
      continue;
    }
    const match = /^socket:\[(\d+)\]$/.exec(target);
    if (!match || !sockets.has(match[1])) {
      continue;
    }
    const port = portForSocket(match[1]);
    if (port !== undefined && port !== 0) {
      return port;
    }
  }
  return undefined;
}

function portForSocket(inode: string): number | undefined {
  for (const file of ['tcp', 'tcp6']) {
    let content: string;
    try {
      content = readFileSync(`/proc/net/${file}`, 'utf8');
    } catch {
      continue;
    }
    for (const line of content.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length >= 10 && columns[9] === inode && columns[3] === '0A') {
        return Number.parseInt((columns[1].split(':')[1] ?? ''), 16);
      }
    }
  }
  return undefined;
}

/** Finds a listening service on a fixed port (the `--service` default). */
export function findServiceByPort(port: number): { pid: number; args: string } | undefined {
  const pids = listeningPids(port);
  if (pids.length === 0) {
    return undefined;
  }
  const processes = listServerProcesses();
  const match = processes.find((serverProcess) => pids.includes(serverProcess.pid) && isServiceProcess(serverProcess.args));
  return match;
}

/** Reads `--port <n>` out of a serve argv. */
export function portFromArgs(argv: string): number | undefined {
  const parts = argv.split(' ');
  const index = parts.indexOf('--port');
  if (index === -1) {
    return undefined;
  }
  const value = Number.parseInt(parts[index + 1] ?? '', 10);
  return Number.isInteger(value) ? value : undefined;
}
