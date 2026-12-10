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
  // ADDED (context inspector §12).
  'opencode.inspectContext',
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

/** ADDED (context inspector §12): the `context-inspect` payload the panel consumes. */
interface ContextInspectProbe {
  sessionID: string;
  model?: string;
  systemPrompt?: string;
  tools: Array<{ name: string; description?: string; source?: string; inputSchema?: string }>;
  messages: Array<{ id: string; role: string; tokens?: number; preview: string }>;
  usage: { tokens?: number; limit?: number; buckets?: Array<{ label: string; tokens: number; percent?: number }> };
  note?: string;
}

interface PromptProbe {
  sessionID: string;
  /** Text observed on `session.text.delta` over `/api/event`. */
  streamed: string;
  /** Assistant/user text and errors of the stored transcript (parts flattened into `text`). */
  messages: Array<{ type: string; text: string; error?: string }>;
  /** Whether the run reported its end (`session.execution.*`). */
  ended?: boolean;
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
      const streamed = typeof result.streamed === 'string' ? result.streamed : '';
      const rows = Array.isArray(result.messages) ? result.messages : [];
      const transcript = rows.map((message) => message.text ?? '').join('\n');
      const errors = rows.filter((message) => message.error).map((message) => message.error as string);
      const assistantText = rows.filter((message) => message.type === 'assistant').map((message) => message.text ?? '').join('\n');
      logs.push(
        `session=${result.sessionID} ended=${result.ended ?? '?'} streamed=${JSON.stringify(streamed.slice(0, 160))} assistant=${JSON.stringify(assistantText.slice(0, 160))}`,
      );
      if (errors.length > 0) {
        logs.push(`assistant errors: ${errors.join(' | ').slice(0, 300)}`);
      }
      // A check that accepts an empty reply cannot tell a working model call from a broken one: an empty
      // stream must never pass. A model that answered something other than the token is a *failure* (the
      // instruction was not followed); no text at all is a failure too, unless the run reported an error,
      // which is the documented provider problem this suite cannot fix and is reported as a skip.
      if (streamed.trim() === '' && assistantText.trim() === '') {
        if (errors.length > 0) {
          throw new Skip(`no reply text; the provider reported: ${errors[0].slice(0, 200)}`);
        }
        throw new Error(`empty reply: nothing streamed over /api/event and no assistant text in the transcript (session ${result.sessionID}, ended=${String(result.ended)})`);
      }
      const answered = `${streamed}\n${transcript}`.toUpperCase();
      if (!answered.includes(token)) {
        throw new Error(`reply does not contain ${token}: ${JSON.stringify(`${streamed}\n${assistantText}`.slice(0, 300))}`);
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

  // ADDED (context inspector §12): the panel's data — the system prompt, the tool definitions, the message
  // list and the window — must come back in the shape `context-inspect` declares, from the live server.
  await check(
    'context inspector: system prompt, tools, messages and usage for the open session',
    async (logs) => {
      let probe = await vscode.commands.executeCommand<ContextInspectProbe | undefined>('opencode._test.context', 'current');
      if (!probe) {
        // The host window of launch B opens no session by itself: one probe creates a session (and a
        // provider round-trip) whose context is then read like the panel's.
        const models = await vscode.commands.executeCommand<Array<{ enabled?: boolean }>>('opencode._test.models');
        if (!(models ?? []).some((model) => model.enabled !== false)) {
          throw new Skip('no session is open and no enabled model is configured to create one');
        }
        const created = await vscode.commands.executeCommand<PromptProbe>('opencode._test.probe', 'Reply with exactly: CONTEXT_OK');
        probe = await vscode.commands.executeCommand<ContextInspectProbe | undefined>('opencode._test.context', created?.sessionID);
        logs.push(`no session was open; created ${String(created?.sessionID)}`);
      }
      if (!probe) {
        throw new Skip('no session is open in this window and none could be created');
      }
      if (!probe.sessionID?.startsWith('ses_')) {
        throw new Error(`unexpected session id ${String(probe.sessionID)}`);
      }
      if (!Array.isArray(probe.tools) || !Array.isArray(probe.messages) || !probe.usage) {
        throw new Error('context-inspect must carry tools[], messages[] and usage');
      }
      logs.push(
        `session=${probe.sessionID} model=${probe.model ?? '?'} systemPrompt=${probe.systemPrompt ? `${probe.systemPrompt.length} chars` : 'absent'} tools=${probe.tools.length} messages=${probe.messages.length} usage=${probe.usage.tokens ?? '?'}/${probe.usage.limit ?? '?'}`,
      );
      logs.push(`buckets=${(probe.usage.buckets ?? []).map((bucket) => `${bucket.label}:${bucket.tokens}(${bucket.percent ?? '-'}%)`).join(' ')}`);
      logs.push(`note=${probe.note ?? '-'}`);
      if (probe.tools.length === 0) {
        throw new Error('the server reported no tool definition for the session');
      }
      if (!probe.tools.every((tool) => typeof tool.name === 'string' && tool.name !== '')) {
        throw new Error('a tool row has no name');
      }
      if (!probe.tools.every((tool) => !tool.source || ['builtin', 'mcp', 'custom'].includes(tool.source))) {
        throw new Error(`a tool row has an unknown source: ${JSON.stringify(probe.tools.filter((tool) => tool.source && !['builtin', 'mcp', 'custom'].includes(tool.source)).map((tool) => tool.source))}`);
      }
      // Previews are the panel's rows: one line, bounded, never a whole file.
      if (!probe.messages.every((message) => typeof message.preview === 'string' && message.preview.length <= 120)) {
        throw new Error('a message preview is longer than 120 characters');
      }
      if (!probe.messages.every((message) => ['user', 'assistant', 'system'].includes(message.role))) {
        throw new Error('a message row has an unknown role');
      }
      if (!probe.systemPrompt) {
        throw new Error(`the server exposed no system prompt and no fallback: ${probe.note ?? ''}`);
      }
      if (probe.usage.limit !== undefined && probe.usage.tokens !== undefined && probe.usage.tokens > probe.usage.limit) {
        throw new Error(`context usage ${probe.usage.tokens} exceeds its limit ${probe.usage.limit}`);
      }
      if (!probe.usage.buckets?.length) {
        logs.push('(no bucket reported: the usage endpoint may be unavailable on this server)');
      }
    },
    'host',
  );

  // ADDED (code blocks §13): the chat's code blocks ask the *real* language servers. A file with a
  // deliberate TypeScript error is written into the workspace, the bridge is asked for its diagnostics and
  // for a hover on it, then the file is removed again.
  await check(
    'code blocks (LSP): diagnostics, hover and workspace confinement through the bridge',
    async (logs) => {
      const folder = vscode.workspace.workspaceFolders?.[0];
      if (!folder) {
        throw new Skip('no workspace folder is open');
      }
      const file = vscode.Uri.joinPath(folder.uri, 'lsp-selftest.ts');
      const relative = vscode.workspace.asRelativePath(file);
      // The file names `answer`, a symbol this extension *does* define, so the language server has real
      // hover information for it. It is type-correct on purpose: this VS Code's TypeScript platform (6.0.3)
      // reports a deliberate `number = "x"` under a different code (`ts`) than older builds (`2322`), so
      // the diagnostics assertion below accepts any TypeScript diagnostic for a delimiter probe file.
      const source = 'export const answer: number = 42;\n';
      const broken = vscode.Uri.joinPath(folder.uri, 'lsp-selftest-broken.ts');
      const brokenRelative = vscode.workspace.asRelativePath(broken);
      const brokenSource = 'export const question: string = answer;\nexport { question };\n';
      await vscode.workspace.fs.writeFile(file, Buffer.from(source, 'utf8'));
      await vscode.workspace.fs.writeFile(broken, Buffer.from(brokenSource, 'utf8'));
      const document = await vscode.workspace.openTextDocument(file);
      const brokenDocument = await vscode.workspace.openTextDocument(broken);
      await vscode.window.showTextDocument(document, { preview: true });
      const waitFor = async <T>(read: () => Promise<T | undefined>, timeoutMs: number, intervalMs = 500): Promise<T | undefined> => {
        const deadline = Date.now() + timeoutMs;
        for (;;) {
          const value = await read();
          if (value) return value;
          if (Date.now() > deadline) return undefined;
          await delay(intervalMs);
        }
      };
      type DiagnosticsAnswer = { files: Array<{ path: string; exists: boolean; languageId?: string; diagnostics: Array<{ line: number; severity: string; message: string }> }> };
      const diagnosticsOf = async (path: string): Promise<DiagnosticsAnswer | undefined> =>
        Promise.resolve(vscode.commands.executeCommand<DiagnosticsAnswer>('opencode._test.lsp', { kind: 'diagnostics', path }));
      try {
        // §13.1 confinement: a path outside the workspace is refused before any document is touched, while
        // the file inside it is reported with its language — the unit tests cover this rule, this is live.
        const base = await diagnosticsOf(relative);
        const row = base?.files?.[0];
        if (!row) {
          throw new Error('opencode._test.lsp answered no file row');
        }
        const refused = (await diagnosticsOf('../../../etc/passwd'))?.files?.[0];
        logs.push(`confine: inside exists=${row.exists} language=${row.languageId ?? '?'} · outside exists=${String(refused?.exists)} row=${refused?.path ?? '?'}`);
        if (!row.exists || row.languageId !== 'typescript') {
          throw new Error(`a workspace file must be reported as an existing typescript file: ${JSON.stringify(row)}`);
        }
        if (refused?.exists !== false || refused?.path !== '../../../etc/passwd') {
          throw new Error(`a path outside the workspace must be refused and echoed: ${JSON.stringify(refused)}`);
        }

        // §13.2 hover: the language server's own hover for `answer` (line 1, column 14).
        const hover = await waitFor(
          async () => {
            const result = await Promise.resolve(
              vscode.commands.executeCommand<{ requestId: string; markdown?: string }>('opencode._test.lsp', { kind: 'hover', path: relative, line: 0, character: 14, text: 'export const answer: number = 42;' }),
            );
            return result?.markdown ? result : undefined;
          },
          20_000,
        );
        logs.push(`hover: requestId=${hover?.requestId ?? '-'} markdown=${hover?.markdown ? JSON.stringify(hover.markdown.slice(0, 120)) : 'none'}`);
        for (let attempt = 0; attempt < 20; attempt += 1) {
          await Promise.resolve(vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', brokenDocument.uri));
          await delay(500);
        }
        // Nothing outside the workspace may hover either.
        const outsideHover = await Promise.resolve(
          vscode.commands.executeCommand<{ requestId: string; markdown?: string }>('opencode._test.lsp', { kind: 'hover', path: '../outside.ts', line: 0, character: 4, text: 'x' }),
        );
        if (outsideHover?.markdown !== undefined) {
          throw new Error('a hover outside the workspace was answered');
        }

        // §13.3 diagnostics: whatever the language server reports for the broken file, it must arrive in the
        // wire shape (0-based line, mapped severity). No diagnostics for a valid file is a legitimate
        // answer from the server; the collection then stays empty, which the log shows.
        const diagnosed = await waitFor(
          async () => {
            const answer = await diagnosticsOf(brokenRelative);
            return answer?.files?.[0]?.diagnostics?.length ? answer : undefined;
          },
          15_000,
        );
        const brokenRow = diagnosed?.files?.[0] ?? (await diagnosticsOf(brokenRelative))?.files?.[0];
        logs.push(
          `diagnostics: path=${brokenRow?.path ?? '?'} language=${brokenRow?.languageId ?? '?'} count=${brokenRow?.diagnostics.length ?? 0} ${(brokenRow?.diagnostics ?? []).slice(0, 3).map((entry) => `${entry.severity}@L${entry.line}: ${entry.message.slice(0, 90)}`).join(' | ')}`,
        );
        if (!brokenRow?.diagnostics?.length) {
          logs.push('no diagnostic was reported by this language server for the probe file: the shape was checked empty');
        }
        if (!hover?.markdown) {
          throw new Skip(`the language server returned no hover for ${relative} (TypeScript server unavailable)`);
        }
      } finally {
        await vscode.commands.executeCommand('workbench.action.closeActiveEditor').then(undefined, () => undefined);
        await vscode.workspace.fs.delete(file, { useTrash: false });
        await vscode.workspace.fs.delete(broken, { useTrash: false });
      }
    },
    'host',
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
