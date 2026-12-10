/**
 * Integration test suite, executed **inside a real installed VS Code**.
 *
 * It is deliberately dependency-free apart from `vscode`: the same module is
 * loaded by the mocha adapter (`--extensionTestsPath`) and by the extension-host
 * runner (`integrationRunner.ts`), which is what VS Code 1.150 needs because it
 * accepts `--extensionTestsPath` but never runs it.
 */

import * as vscode from 'vscode';

export const EXTENSION_ID = 'rwanbt.opencode-harness';

/** Commands contributed by package.json. */
export const EXPECTED_COMMANDS = [
  'opencode.newSession',
  'opencode.focus',
  'opencode.addSelection',
  'opencode.restartServer',
  'opencode.openInDesktop',
  'opencode.showLogs',
  'opencode.selectModel',
  'opencode.selectAgent',
  'opencode.connectProvider',
  'opencode.disconnectProvider',
];

export interface TestResult {
  name: string;
  status: 'passed' | 'failed' | 'skipped';
  durationMs?: number;
  message?: string;
  logs?: string[];
}

export interface SuiteReport {
  extension: string;
  startedAt: number;
  finishedAt: number;
  passed: number;
  failed: number;
  skipped: number;
  tests: TestResult[];
  status?: unknown;
}

export interface SuiteHooks {
  log: (line: string) => void;
  /** Lines VS Code (or the extension) printed to the console so far. */
  output?: () => string[];
}

interface ExtensionStatus {
  server?: { origin: string; baseUrl: string; version?: string; pid?: number; owned?: boolean };
  sessionID?: string;
  agentSessions: { registered: boolean; reason?: string };
  chatApi: boolean;
  desktop: { serviceState?: { url: string; pid: number }; clis: number; serviceConfig?: boolean };
}

interface ProviderSnapshot {
  server?: string;
  providers: Array<{ id: string; name: string; connected: boolean; methods: string[]; credentials: number }>;
  providerDefs: number;
  integrations: number;
  models: number;
  modelsByProvider: Record<string, number>;
}

/** `opencode._test.parity` (host parity §9). */
interface HostParity {
  commands: Array<{ name: string; kind: 'server' | 'client'; action?: string }>;
  credentials: Array<{ id: string; integrationID: string; label: string; type: string; active: boolean }>;
  /** ADDED (multi-account §10): the switcher rows (no keys). */
  accounts?: Array<{ credentialID: string; integrationID: string; label: string; active: boolean }>;
  hasGoKey: boolean;
  mcp: Array<{ name: string; status: { status: string; error?: string } }>;
  customProviders: Array<{ id: string; name: string; baseURL?: string; models: Array<{ id: string }> }>;
  configDocuments: Array<{ path?: string }>;
  usageLimits: unknown;
  models: number;
  modelsWithVariants: number;
  sampleVariants: Array<{ key: string; variants: string[] }>;
  modelState?: { favorite: unknown[]; recent: unknown[]; visibility: unknown; variants: unknown };
}

interface PromptProbe {
  sessionID: string;
  streamed: string;
  messages: Array<{ type: string; text: string }>;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until<T>(probe: () => T | Promise<T | undefined>, timeoutMs: number, intervalMs = 250): Promise<T | undefined> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await probe();
    if (value !== undefined) {
      return value;
    }
    if (Date.now() > deadline) {
      return undefined;
    }
    await delay(intervalMs);
  }
}

/** The webview contribution, as declared in package.json. */
interface ViewContribution {
  id: string;
  type: string;
}

/** The read-only tunnel probe behind `opencode._test.tunnel`. */
export interface TunnelProbe {
  status: string;
  url?: string;
  qrPayload?: string;
  qrSvgLength?: number;
  expiresAt?: number;
  message?: string;
}

/**
 * Runs every check. Never throws: a failing check is recorded and the rest
 * still run, so one report shows the whole picture.
 */
export async function runSuite(extensionId = EXTENSION_ID, hooks: SuiteHooks = { log: () => undefined }): Promise<SuiteReport> {
  const startedAt = Date.now();
  const tests: TestResult[] = [];
  const extension = vscode.extensions.getExtension(extensionId);
  const skipSections = new Set((process.env.OPENCODE_SKIP_SECTIONS ?? '').split(/[\s,]+/).filter(Boolean));

  const check = async (name: string, body: (logs: string[]) => Promise<void>, section?: string) => {
    if (section && skipSections.has(section)) {
      tests.push({ name, status: 'skipped', message: `section "${section}" skipped by OPENCODE_SKIP_SECTIONS`, logs: [] });
      hooks.log(`SKIP ${name}`);
      return;
    }
    const logs: string[] = [];
    const started = Date.now();
    try {
      await body(logs);
      tests.push({ name, status: 'passed', durationMs: Date.now() - started, logs });
      hooks.log(`PASS ${name} (${Date.now() - started}ms)`);
    } catch (error) {
      if (error instanceof Skip) {
        tests.push({ name, status: 'skipped', durationMs: Date.now() - started, message: error.message, logs });
        hooks.log(`SKIP ${name}: ${error.message}`);
        return;
      }
      const message = error instanceof Error ? (error.stack ?? error.message) : String(error);
      tests.push({ name, status: 'failed', durationMs: Date.now() - started, message, logs });
      hooks.log(`FAIL ${name}: ${message.split('\n')[0]}`);
    }
  };

  const status = await (async (): Promise<ExtensionStatus | undefined> => {
    if (!extension) {
      return undefined;
    }
    await extension.activate();
    return vscode.commands.executeCommand<ExtensionStatus>('opencode._test.status');
  })().catch(() => undefined);

  await check('extension activates', async () => {
    if (!extension) {
      throw new Error(`${extensionId} is not installed in this host`);
    }
    await extension.activate();
    if (!extension.isActive) {
      throw new Error('extension did not become active');
    }
  });

  await check('commands are registered', async (logs) => {
    const registered = await vscode.commands.getCommands(true);
    const missing = EXPECTED_COMMANDS.filter((command) => !registered.includes(command));
    logs.push(`${EXPECTED_COMMANDS.length - missing.length}/${EXPECTED_COMMANDS.length} commands present`);
    if (missing.length > 0) {
      throw new Error(`missing commands: ${missing.join(', ')}`);
    }
  });

  await check('secondary-sidebar webview view is contributed', async (logs) => {
    const contributes = extension?.packageJSON?.contributes ?? {};
    const containers = contributes.viewsContainers ?? {};
    const secondary = (containers.secondarySidebar ?? []).find((entry: { id: string }) => entry.id === 'opencodeSecondary');
    const activity = (containers.activitybar ?? []).find((entry: { id: string }) => entry.id === 'opencodeActivityBar');
    if (!secondary) {
      throw new Error('viewsContainers.secondarySidebar entry opencodeSecondary is missing');
    }
    if (!activity) {
      throw new Error('activitybar fallback opencodeActivityBar is missing');
    }
    const views = (contributes.views ?? {}) as Record<string, ViewContribution[]>;
    const view = views.opencodeSecondary?.find((entry) => entry.id === 'opencode.chatView');
    if (!view || view.type !== 'webview') {
      throw new Error('views.opencodeSecondary must contain the webview opencode.chatView');
    }
    logs.push(`containers=${secondary.id}+${activity.id} view=${view.id}:${view.type}`);
    // The view provider only exists once a webview host is present; focusing it
    // must not throw even when the panel is collapsed.
    await vscode.commands.executeCommand('opencode.chatView.focus');
  });

  await check('chat participant @opencode is contributed and registered', async (logs) => {
    const participant = (extension?.packageJSON?.contributes?.chatParticipants ?? []).find((entry: { id: string }) => entry.id === 'opencode.agent');
    if (!participant) {
      throw new Error('chatParticipants contribution opencode.agent is missing');
    }
    if (participant.name !== 'opencode') {
      throw new Error(`participant name is ${participant.name}, expected "opencode"`);
    }
    if (typeof vscode.chat?.createChatParticipant !== 'function') {
      throw new Error('vscode.chat.createChatParticipant is unavailable in this host');
    }
    // Participant registration is deferred to the renderer, so a failure only
    // shows up in the console logs. Observe them while forcing every path that
    // can fail: the declared id must register cleanly and an undeclared id must
    // be refused by the host.
    const baseline = (hooks.output?.() ?? []).length;
    const declared = vscode.chat.createChatParticipant(participant.id, () => undefined);
    declared.dispose();
    try {
      vscode.chat.createChatParticipant('opencode.undeclared.selftest', () => undefined).dispose();
    } catch {
      // documented: post-1.91 hosts throw synchronously for undeclared ids
    }
    await new Promise((resolve) => setTimeout(resolve, 1500));
    const consoleErrors = (hooks.output?.() ?? []).slice(baseline);
    const rejected = (id: string) => consoleErrors.some((line) => line.includes('must be declared in package.json') && line.includes(id));
    const alreadyRegistered = consoleErrors.some((line) => line.includes('Agent already has implementation') && line.includes(participant.id));
    if (rejected(participant.id) || alreadyRegistered) {
      throw new Error(`the host rejected the registered participant ${participant.id}: ${consoleErrors.filter((line) => line.includes(participant.id)).join(' ')}`);
    }
    logs.push(
      `participant=${participant.id} name=@${participant.name} registeredWithoutError=true undeclaredIdRefused=${rejected('opencode.undeclared.selftest')} commands=${(participant.commands ?? []).map((command: { name: string }) => `/${command.name}`).join(',')}`,
    );
  });

  await check('experimental chatSessions layer reports its state', async (logs) => {
    if (!status) {
      throw new Error('opencode._test.status did not answer');
    }
    logs.push(`registered=${status.agentSessions.registered} reason=${status.agentSessions.reason ?? '-'} proposedApiPresent=${status.chatApi}`);
    if (status.chatApi && !status.agentSessions.registered) {
      const reason = status.agentSessions.reason ?? 'unknown';
      if (!reason.startsWith('setting') && !reason.startsWith('chat participant')) {
        throw new Error(`agent sessions layer failed unexpectedly: ${reason}`);
      }
    }
  });

  await check('server is discovered and reachable', async (logs) => {
    if (!status) {
      throw new Error('opencode._test.status did not answer');
    }
    const server = await until(() => status.server, 45_000);
    if (!server) {
      throw new Error('the extension did not connect to a server (see the OpenCode output channel)');
    }
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(server.baseUrl)) {
      throw new Error(`unexpected server url ${server.baseUrl}`);
    }
    if (!['desktop', 'desktop-cli', 'cli', 'configured'].includes(server.origin)) {
      throw new Error(`unexpected origin ${server.origin}`);
    }
    logs.push(`origin=${server.origin} url=${server.baseUrl} version=${server.version ?? '?'} owned=${server.owned ?? '?'} desktopClis=${status.desktop.clis}`);
  });

  await check(
    'model catalog is served',
    async (logs) => {
      const models = await vscode.commands.executeCommand<Array<{ id?: string; providerID?: string; enabled?: boolean }>>('opencode._test.models');
      if (!Array.isArray(models)) {
        throw new Error('opencode._test.models did not return a list');
      }
      logs.push(`${models.length} model(s), ${models.filter((model) => model.enabled !== false).length} enabled`);
    },
    'model',
  );

  // Parity: the panel's model/provider menu is driven by these commands.
  // They must answer with the *full* catalog even when the location was never
  // booted before (a fresh location answers 0 models on its first call).
  await check(
    'provider catalog (parity): models per provider, connections and auth methods',
    async (logs) => {
      const snapshot = await vscode.commands.executeCommand<ProviderSnapshot>('opencode._test.providers');
      if (!snapshot || typeof snapshot.models !== 'number') {
        throw new Error('opencode._test.providers did not return a snapshot');
      }
      const counts = Object.entries(snapshot.modelsByProvider ?? {}).sort((left, right) => right[1] - left[1]);
      logs.push(`server=${snapshot.server ?? '?'} models=${snapshot.models} providers=${snapshot.providerDefs} integrations=${snapshot.integrations}`);
      logs.push(`models by provider: ${counts.map(([provider, count]) => `${provider}=${count}`).join(' ')}`);
      logs.push(`auth methods: ${(snapshot.providers ?? []).map((entry) => `${entry.id}(${entry.connected ? 'on' : 'off'}:${entry.methods.join('|')})`).join(' ')}`);
      if (snapshot.models === 0) {
        throw new Skip('no provider is configured for this workspace');
      }
    },
    'model',
  );

  await check(
    'slash commands (parity): built-in and custom commands are listed',
    async (logs) => {
      const commands = await vscode.commands.executeCommand<Array<{ name: string; description?: string }>>('opencode._test.commands');
      if (!Array.isArray(commands) || commands.length === 0) {
        throw new Error('opencode._test.commands returned no commands');
      }
      logs.push(`${commands.length} command(s): ${commands.slice(0, 8).map((command) => command.name).join(', ')}`);
      if (!commands.some((command) => command.name === 'init')) {
        throw new Error('the built-in /init command is missing');
      }
    },
    'command',
  );

  await check(
    'mentions (parity): file search and subagents are reachable',
    async (logs) => {
      // The query must match something in *any* workspace: the sandbox opens a
      // scratch folder, so looking for a repository file would be brittle.
      const result = await vscode.commands.executeCommand<{ files: Array<{ path: string }>; agents: Array<{ id: string; mode?: string }> }>('opencode._test.mention', 'makefile');
      const files = result?.files ?? [];
      const agents = result?.agents ?? [];
      logs.push(`files=${files.slice(0, 4).map((file) => file.path).join(', ')} agents=${agents.map((agent) => `${agent.id}${agent.mode === 'subagent' ? '(sub)' : ''}`).join(', ')}`);
      if (!Array.isArray(files)) {
        throw new Error('opencode._test.mention did not return a file list');
      }
      if (!agents.some((agent) => agent.mode === 'subagent')) {
        throw new Error('no subagent is listed for @ mentions');
      }
    },
    'command',
  );

  await check(
    'prompt round-trip through the extension client streams a reply',
    async (logs) => {
      const models = await vscode.commands.executeCommand<Array<{ enabled?: boolean }>>('opencode._test.models');
      if (!(models ?? []).some((model) => model.enabled !== false)) {
        throw new Skip('no enabled model is configured in OpenCode');
      }
      const token = 'PROBE_OK';
      const result = await vscode.commands.executeCommand<PromptProbe>('opencode._test.probe', `Reply with exactly: ${token}`);
      if (!result?.sessionID?.startsWith('ses_')) {
        throw new Error(`unexpected session id ${String(result?.sessionID)}`);
      }
      logs.push(`session=${result.sessionID} streamed=${JSON.stringify(result.streamed.slice(0, 160))}`);
      const transcript = result.messages.map((message) => message.text).join('\n');
      const answered = `${result.streamed}\n${transcript}`.toUpperCase();
      if (!answered.includes(token)) {
        throw new Error(`reply does not contain ${token}: ${answered.slice(0, 300)}`);
      }
    },
    'model',
  );

  // ADDED (host parity §9): the messages and endpoints the panel now relies on.
  await check(
    'host parity: model rows with variants, model-prefs, credentials, MCP, usage limits',
    async (logs) => {
      const parity = await vscode.commands.executeCommand<HostParity>('opencode._test.parity');
      if (!parity) {
        throw new Error('opencode._test.parity did not answer');
      }
      logs.push(`models=${parity.models} withVariants=${parity.modelsWithVariants} sample=${JSON.stringify(parity.sampleVariants)}`);
      logs.push(
        `credentials=${parity.credentials.map((entry) => `${entry.integrationID}:${entry.type}${entry.active ? '*' : ''}`).join(',')} goKey=${parity.hasGoKey ? 'present' : 'absent'}`,
      );
      logs.push(`mcp=${parity.mcp.map((server) => `${server.name}:${server.status.status}`).join(',')}`);
      logs.push(`customProviders=${parity.customProviders.map((provider) => provider.id).join(',')} documents=${JSON.stringify(parity.configDocuments)}`);
      logs.push(`usageLimits=${parity.usageLimits === null ? 'null (no Console sign-in)' : 'info'}`);
      logs.push(`client commands=${parity.commands.filter((command) => command.kind === 'client').length}/${parity.commands.length}`);
      if (parity.models === 0) {
        throw new Skip('no provider is configured for this workspace');
      }
      if (parity.modelsWithVariants === 0) {
        throw new Error('the server reports no model variants, the reasoning-effort flyout would be empty');
      }
      if (!parity.credentials.every((entry) => !('value' in entry) && !('key' in entry) && !('access' in entry))) {
        throw new Error('a credential value reached the summary list');
      }
      if (parity.modelState && (parity.modelState.favorite.length > 50 || parity.modelState.recent.length > 5)) {
        throw new Error(`the persisted ModelState breaks its caps: ${parity.modelState.favorite.length}/${parity.modelState.recent.length}`);
      }
      if (!Object.prototype.hasOwnProperty.call(parity, 'hasGoKey')) {
        throw new Error('opencode._test.parity does not report the Go key presence');
      }
      // ADDED (multi-account §10): the account rows the quota cards and the
      // picker chips are built from, and the quota snapshot they produce.
      const accounts = parity.accounts ?? [];
      logs.push(`accounts=${accounts.map((account) => `${account.integrationID}:${account.label}${account.active ? '*' : ''}`).join(',') || 'none'}`);
      if (!accounts.every((account) => !('key' in account) && !('value' in account))) {
        throw new Error('an account key reached the account list');
      }
      if (accounts.length > 0 && accounts.filter((account) => account.active).length !== 1) {
        throw new Error(`expected exactly one active OpenCode account, saw ${accounts.filter((account) => account.active).length}`);
      }
      const quota = await vscode.commands.executeCommand<{ providers: Array<{ id: string; account?: { credentialID: string; active: boolean } }> }>(
        'opencode._test.quota',
      );
      const accountCards = (quota?.providers ?? []).filter((card) => card.account !== undefined);
      logs.push(`quotaCards=${(quota?.providers ?? []).length} accountCards=${accountCards.map((card) => `${card.id}${card.account?.active ? '*' : ''}`).join(',') || 'none'}`);
      if (accountCards.some((card) => !card.id.startsWith('opencode-go:') || card.id !== `opencode-go:${card.account?.credentialID}`)) {
        throw new Error('an account quota card is not addressed as opencode-go:<credentialID>');
      }
      if (accounts.length >= 2 && accountCards.length !== accounts.length) {
        throw new Error(`expected one quota card per account (${accounts.length}), saw ${accountCards.length}`);
      }
    },
    'model',
  );

  // ADDED (tunnel): "Connect your phone" — the state behind the phone button. Read-only on purpose: the
  // suite never turns remote access on (that would expose the developer's machine to the internet), it
  // checks the wire shape the webview consumes and that nothing secret is in it.
  await check(
    'tunnel: phone-access state and pairing payload shape',
    async (logs) => {
      const state = await vscode.commands.executeCommand<TunnelProbe | undefined>('opencode._test.tunnel');
      if (!state) {
        throw new Error('opencode._test.tunnel did not answer');
      }
      logs.push(`status=${state.status} url=${state.url ?? '-'} qr=${state.qrSvgLength ?? 0} chars${state.message ? ` message=${JSON.stringify(state.message)}` : ''}`);
      if (!['off', 'starting', 'on', 'error'].includes(state.status)) {
        throw new Error(`unexpected tunnel status ${state.status}`);
      }
      if (state.qrPayload !== undefined) {
        const payload: unknown = JSON.parse(state.qrPayload);
        const record = payload as { code?: unknown; urls?: unknown };
        if (typeof record.code !== 'string' || record.code === '' || !Array.isArray(record.urls)) {
          throw new Error(`pairing payload is not {"code","urls"}: ${state.qrPayload.slice(0, 80)}`);
        }
        if (JSON.stringify(record).includes('password')) {
          throw new Error('the pairing payload must not carry the server password');
        }
        if (state.status === 'on' && (!state.url || (state.qrSvgLength ?? 0) < 200)) {
          throw new Error(`a tunnel that is on must carry its URL and a QR code (url=${String(state.url)}, qr=${String(state.qrSvgLength)})`);
        }
      }
    },
    'host',
  );

  const report: SuiteReport = {
    extension: extensionId,
    startedAt,
    finishedAt: Date.now(),
    passed: tests.filter((test) => test.status === 'passed').length,
    failed: tests.filter((test) => test.status === 'failed').length,
    skipped: tests.filter((test) => test.status === 'skipped').length,
    tests,
    status,
  };
  return report;
}

/** Thrown by a check body to mark the test as skipped instead of failed. */
export class Skip extends Error {}
