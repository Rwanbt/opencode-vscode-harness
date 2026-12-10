#!/usr/bin/env node
/**
 * End-to-end check against a **real** OpenCode server.
 *
 * It reuses exactly what the extension uses — `desktopDiscovery` to find the
 * desktop service and `ServerManager`'s spawn path for a private server — then
 * creates a session, sends a prompt and collects the streamed answer.
 *
 *   1. the running OpenCode Desktop v2 service (registration or service config);
 *   2. otherwise a private `opencode-cli serve` that this script owns and always
 *      kills (SIGTERM, then SIGKILL). It runs in `~/.local/share/opencode-harness/server`
 *      exactly like the extension's spawn path: the per-directory config policy
 *      of a random scratch directory can block the server before it reads its
 *      password (every request then answers 401).
 *
 * It never signals a process it did not spawn itself.
 *
 * Usage: node scripts/e2e-live.mjs [--prompt "…"] [--json]
 * Exit code 0 = the desktop path produced a streamed reply.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, readlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? fallback : args[index + 1];
};
const PROMPT = flag('prompt', 'Reply with exactly: PROBE_OK');
const REPLY_TOKEN = 'PROBE_OK';
const JSON_OUTPUT = args.includes('--json');
const SAVE_EVENTS = args.includes('--save-events');
const STARTUP_TIMEOUT_MS = 60_000;

const stateHome = process.env.XDG_STATE_HOME || join(homedir(), '.local', 'state');
const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), '.config');
const desktopUserData = join(configHome, 'ai.opencode.desktop');

function log(message) {
  if (!JSON_OUTPUT) console.log(message);
}

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
}

function serviceRegistrations() {
  return [join(stateHome, 'opencode', 'service.json'), join(desktopUserData, 'service.json')]
    .map((path) => ({ path, value: readJson(path) }))
    .filter(({ value }) => value && typeof value.url === 'string' && typeof value.password === 'string' && Number.isInteger(value.pid));
}

function serviceConfig() {
  const value = readJson(join(configHome, 'opencode', 'service.json'));
  return value && typeof value.password === 'string' ? value : undefined;
}

function listServeProcesses() {
  const processes = [];
  for (const entry of readdirSync('/proc')) {
    if (!/^\d+$/.test(entry)) continue;
    let argv;
    try {
      argv = readFileSync(`/proc/${entry}/cmdline`, 'utf8').split('\0').filter(Boolean);
    } catch {
      continue;
    }
    const exe = (argv[0] ?? '').split('/').pop();
    if (exe !== 'opencode-cli' && exe !== 'opencode') continue;
    if (!argv.slice(1).includes('serve')) continue;
    processes.push({ pid: Number(entry), argv, service: argv.includes('--service') });
  }
  return processes;
}

/** Ports a pid listens on, from /proc/net/tcp{,6} and its fd table. */
function listeningPorts(pid) {
  const listen = new Map();
  for (const file of ['tcp', 'tcp6']) {
    let content;
    try {
      content = readFileSync(`/proc/net/${file}`, 'utf8');
    } catch {
      continue;
    }
    for (const line of content.split('\n').slice(1)) {
      const columns = line.trim().split(/\s+/);
      if (columns.length < 10 || columns[3] !== '0A') continue;
      listen.set(columns[9], Number.parseInt(columns[1].split(':')[1], 16));
    }
  }
  const ports = [];
  try {
    for (const fd of readdirSync(`/proc/${pid}/fd`)) {
      let target;
      try {
        target = readlinkSync(`/proc/${pid}/fd/${fd}`);
      } catch {
        continue;
      }
      const match = /^socket:\[(\d+)\]$/.exec(target);
      if (match && listen.has(match[1]) && !ports.includes(listen.get(match[1]))) ports.push(listen.get(match[1]));
    }
  } catch {
    // process table unavailable
  }
  return ports;
}

async function probe(baseUrl, password) {
  log(`    probe ${baseUrl} (password ${password ? `${password.slice(0, 6)}… (${password.length} chars)` : 'none'})`);
  const headers = password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } : {};
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2000);
  try {
    const response = await fetch(`${baseUrl}/api/info`, { headers, signal: controller.signal });
    if (!response.ok) return undefined;
    return await response.json();
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

/** Candidate desktop endpoints, most precise first. */
async function findDesktop() {
  const tried = [];
  for (const { path, value } of serviceRegistrations()) {
    const url = value.url.replace(/\/+$/, '');
    const info = await probe(url, value.password);
    tried.push({ url, source: path, ok: Boolean(info) });
    if (info) return { url, password: value.password, pid: value.pid, version: info.version ?? value.version, source: path, mode: 'registration' };
  }
  const config = serviceConfig();
  for (const process of listServeProcesses().filter((entry) => entry.service)) {
    const ports = listeningPorts(process.pid);
    for (const port of ports) {
      const url = `http://127.0.0.1:${port}`;
      const info = await probe(url, config?.password);
      tried.push({ url, source: `pid ${process.pid}`, ok: Boolean(info) });
      if (info) {
        return { url, password: config?.password, pid: process.pid, version: info.version, source: `${join(configHome, 'opencode', 'service.json')} + /proc/${process.pid}`, mode: 'service-process' };
      }
    }
  }
  return { candidate: undefined, tried };
}

function desktopCli() {
  const root = join(desktopUserData, 'cli');
  let entries;
  try {
    entries = readdirSync(root);
  } catch {
    return undefined;
  }
  const versions = entries
    .filter((entry) => existsSync(join(root, entry, 'opencode-cli')))
    .map((entry) => ({ entry, version: /^(\d+\.\d+\.\d+)/.exec(entry)?.[1] ?? entry }))
    .sort((a, b) => {
      const left = a.version.split('.').map(Number);
      const right = b.version.split('.').map(Number);
      for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
        const delta = (right[index] ?? 0) - (left[index] ?? 0);
        if (delta !== 0) return delta;
      }
      return 0;
    });
  return versions[0] ? { path: join(root, versions[0].entry, 'opencode-cli'), version: versions[0].version } : undefined;
}

/** Starts a private server this script owns; always terminated in `finally`. */
/**
 * The CLI is a Bun-compiled binary; inheriting ELECTRON_RUN_AS_NODE (set in
 * Electron/VS Code-launched shells) makes it boot as a half-initialised Node
 * process whose HTTP server answers 401 for every request. Strip it, like any
 * other Electron-only variable.
 */
function withoutElectronNode() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.ELECTRON_NO_ATTACH_CONSOLE;
  return env;
}

function startPrivateServer(cli, cwd) {
  mkdirSync(cwd, { recursive: true });
  // 2.5.x reads the password from the environment and never publishes it.
  const spawnPassword = randomBytes(32).toString('base64url');
  const child = spawn(cli.path, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
    cwd,
    env: { ...withoutElectronNode(), OPENCODE_CLIENT: 'opencode-harness-e2e', OPENCODE_PASSWORD: spawnPassword, BROWSER: 'none' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const output = [];
  let buffer = '';
  const onData = (chunk) => {
    const text = chunk.toString('utf8');
    buffer += text;
    output.push(text.trim());
  };
  child.stdout.on('data', onData);
  child.stderr.on('data', onData);
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer;
    let poll;
    const finish = (value, error) => {
      if (settled) return;
      settled = true;
      clearInterval(poll);
      clearTimeout(timer);
      if (error) reject(error);
      else resolve(value);
    };
    timer = setTimeout(() => finish(undefined, new Error(`private server did not start in ${STARTUP_TIMEOUT_MS}ms: ${output.slice(-3).join(' | ')}`)), STARTUP_TIMEOUT_MS);
    // The banner (2.4.x) and the socket table (2.5.x) can both lag, so a probe
    // that fails is retried rather than latching onto a wrong port.
    poll = setInterval(async () => {
      const urlMatch = /server listening on\s+(https?:\/\/\S+)/i.exec(buffer);
      const passwordMatch = /server password\s+(\S+)/.exec(buffer);
      const bannerPort = urlMatch ? Number(new URL(urlMatch[1]).port) : undefined;
      const sockets = listeningPorts(child.pid);
      // The socket table can list a half-bound socket during boot; prefer the
      // banner port and probe every candidate before settling.
      const ports = bannerPort ? [bannerPort, ...sockets.filter((port) => port !== bannerPort)] : sockets;
      if (ports.length === 0) return;
      const bannerPassword = passwordMatch?.[1]?.trim();
      const credential = bannerPassword || spawnPassword;
      for (const port of ports) {
        const url = `http://127.0.0.1:${port}`;
        const info = await probe(url, credential);
        if (info) {
          finish({ url, password: credential, pid: child.pid, version: info.version, child });
          return;
        }
      }
    }, 300);
    poll.unref?.();
    child.once('exit', (code) => finish(undefined, new Error(`private server exited with code ${code}`)));
  });
}

function sessionClient(baseUrl, password, directory) {
  const auth = password ? { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` } : {};
  const call = async (method, path, body) => {
    const url = new URL(`${baseUrl}${path}`);
    url.searchParams.set('location[directory]', directory);
    const response = await fetch(url, {
      method,
      headers: { ...auth, accept: 'application/json', ...(body ? { 'content-type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const text = await response.text();
    if (!response.ok) throw new Error(`${method} ${path} → ${response.status} ${text.slice(0, 200)}`);
    return text.trim() === '' ? undefined : JSON.parse(text);
  };
  return { call, auth };
}

async function runPrompt(target, directory) {
  const { call, auth } = sessionClient(target.url, target.password, directory);
  const info = await call('GET', '/api/info');
  log(`  /api/info: ${JSON.stringify(info).slice(0, 160)}`);
  const created = await call('POST', '/api/session', { title: 'opencode-harness e2e', agent: 'build', location: { directory } });
  const sessionID = created.data.id;
  log(`  session: ${sessionID}`);

  const events = [];
  const rawEvents = [];
  const deltas = [];
  const toolNames = new Set();
  const controller = new AbortController();
  const finished = new Promise((resolve) => {
    const timer = setTimeout(() => resolve(false), 180_000);
    const stream = (async () => {
      const response = await fetch(`${target.url}/api/event`, { headers: { ...auth, accept: 'text/event-stream' }, signal: controller.signal });
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary !== -1) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const data = frame
            .split('\n')
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trim())
            .join('\n');
          if (data) {
            try {
              const event = JSON.parse(data);
              if (event.data?.sessionID === sessionID) {
                events.push(event.type);
                rawEvents.push(event);
                if (event.type === 'session.text.delta' && typeof event.data.delta === 'string') deltas.push(event.data.delta);
                if (event.type === 'session.tool.called' && event.data?.id) toolNames.add(String(event.data.id));
                if (/^session\.execution\.(succeeded|failed|interrupted)$/.test(event.type)) {
                  clearTimeout(timer);
                  resolve(true);
                }
              }
            } catch {
              // ignore malformed frame
            }
          }
          boundary = buffer.indexOf('\n\n');
        }
      }
    })().catch(() => undefined);
    void stream;
  });

  const started = Date.now();
  await call('POST', `/api/session/${sessionID}/prompt`, { text: PROMPT, delivery: 'steer' });
  const completed = await finished;
  controller.abort();
  const elapsedMs = Date.now() - started;
  const history = await call('GET', `/api/session/${sessionID}/message`);
  const transcript = (history.data ?? []).map((message) => ({ type: message.type, text: message.text ?? (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('') }));
  const streamed = deltas.join('');
  const answer = transcript.filter((message) => message.type === 'assistant').at(-1)?.text ?? '';
  return { sessionID, completed, elapsedMs, streamed, answer, transcript, events, tools: [...toolNames], rawEvents };
}

/** Removes content the fixture does not need (keeps the shapes the reducer reads). */
function redact(data) {
  if (!data || typeof data !== 'object') return data;
  const copy = { ...data };
  for (const key of ['instructions', 'system', 'env', 'skills', 'agents']) {
    if (key in copy) copy[key] = '[redacted]';
  }
  return copy;
}

async function main() {
  const report = { startedAt: new Date().toISOString(), mode: undefined, target: undefined, prompt: PROMPT };
  const workspace = mkdtempSync(join(tmpdir(), 'opencode-harness-e2e-'));
  let privateServer;
  try {
    const desktop = await findDesktop();
    log(`[e2e] desktop candidates tried: ${JSON.stringify(desktop.tried)}`);
    if (desktop.candidate) {
      report.mode = 'desktop';
      report.target = { url: desktop.candidate.url, version: desktop.candidate.version, pid: desktop.candidate.pid, source: desktop.candidate.source, attachment: desktop.candidate.mode };
      log(`[e2e] using the running OpenCode Desktop service ${desktop.candidate.url} (pid ${desktop.candidate.pid}, version ${desktop.candidate.version})`);
    } else {
      const cli = desktopCli();
      if (!cli) throw new Error('no OpenCode Desktop CLI found and no reachable desktop service');
      log(`[e2e] no reachable desktop service; starting a private server from ${cli.path} (owned by this script)`);
      // Same neutral cwd the extension uses: the per-directory config policy of
      // a random scratch dir can block the server before it reads its password.
      privateServer = await startPrivateServer(cli, process.env.OPENCODE_SERVER_CWD || join(process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share'), 'opencode-harness', 'server'));
      process.on('exit', () => {
        if (privateServer?.child.exitCode === null && privateServer?.child.signalCode === null) privateServer.child.kill('SIGKILL');
      });
      report.mode = 'spawned';
      report.target = { url: privateServer.url, password: privateServer.password, version: privateServer.version, pid: privateServer.pid, source: cli.path, attachment: 'spawned --port 0' };
    }

    log(`[e2e] prompting: ${JSON.stringify(PROMPT)}`);
    const result = await runPrompt(report.target, workspace);
    report.result = result;
    report.sessionID = result.sessionID;
    report.streamed = result.streamed;
    report.answer = result.answer;
    report.elapsedMs = result.elapsedMs;
    report.ok = result.completed && `${result.streamed}\n${result.answer}`.toUpperCase().includes(REPLY_TOKEN);
    log(`[e2e] events: ${[...new Set(result.events)].join(', ') || '(none)'}`);
    log(`[e2e] streamed (${result.streamed.length} chars): ${JSON.stringify(result.streamed.slice(0, 300))}`);
    log(`[e2e] transcript assistant text: ${JSON.stringify(result.answer.slice(0, 300))}`);
    log(`[e2e] completed=${result.completed} elapsed=${result.elapsedMs}ms`);
    if (SAVE_EVENTS) {
      const target = join(process.cwd(), 'test', 'fixtures', 'live-events.json');
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, `${JSON.stringify({ capturedAt: new Date().toISOString(), serverVersion: report.target.version, prompt: PROMPT, events: result.rawEvents.map((event) => ({ type: event.type, data: redact(event.data) })), transcript: result.transcript }, null, 2)}\n`);
      log(`[e2e] event fixtures written to ${target}`);
    }
  } catch (error) {
    report.ok = false;
    report.error = error instanceof Error ? `${error.message}` : String(error);
    log(`[e2e] ERROR: ${report.error}`);
  } finally {
    if (privateServer) {
      log(`[e2e] stopping the private server pid ${privateServer.pid}`);
      privateServer.child.kill('SIGTERM');
      await new Promise((resolve) => setTimeout(resolve, 1500));
      if (privateServer.child.exitCode === null && privateServer.child.signalCode === null) privateServer.child.kill('SIGKILL');
    }
    rmSync(workspace, { recursive: true, force: true });
    report.finishedAt = new Date().toISOString();
    if (JSON_OUTPUT) console.log(JSON.stringify(report, null, 2));
  }
  process.exit(report.ok ? 0 : 1);
}

main();
