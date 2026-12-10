import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { decodeDataUrl, MAX_ATTACHMENT_BYTES, mimeOf, modelAccepts, planAttachment, safeFileName, uploadPathOf } from './attachments';
import { commandRows, routeSlashCommand, shellCommandOf } from './commands';
import {
  afterContentOf,
  beforeContentOf,
  contextUsageOf,
  countPatch,
  diffFilesOf,
  epochMs,
  opencodeGoCard,
  todosOf,
  usageLimitsDTO,
  visibleMessages,
} from './modelCatalog';
import { isBudgetLimitFailure, UsageLimitsStore } from './usageLimits';
import type { FileDiffInfo, SessionMessage, UsageLimitsInfo } from './types';

const PNG = `data:image/png;base64,${Buffer.from('png-bytes').toString('base64')}`;
const PDF = `data:application/pdf;base64,${Buffer.from('pdf-bytes').toString('base64')}`;
const TXT = `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`;

describe('attachments (§6.7, §9.18)', () => {
  it('decodes data: URLs and infers a MIME from the extension', () => {
    assert.deepEqual(Array.from(decodeDataUrl(PNG)!.bytes), Array.from(Buffer.from('png-bytes')));
    assert.equal(mimeOf({ name: 'shot.PNG', dataUrl: PNG }), 'image/png');
    assert.equal(mimeOf({ name: 'x', mime: 'application/json', dataUrl: TXT }), 'application/json');
  });

  it('inlines native media the model accepts and uploads the rest', () => {
    assert.deepEqual(planAttachment({ name: 'a.png', mime: 'image/png', dataUrl: PNG }).kind, 'inline');
    assert.deepEqual(planAttachment({ name: 'a.pdf', mime: 'application/pdf', dataUrl: PDF }, { inputModalities: ['text', 'image', 'pdf'] }).kind, 'inline');
    assert.deepEqual(planAttachment({ name: 'a.pdf', mime: 'application/pdf', dataUrl: PDF }, { inputModalities: ['text', 'image'] }).kind, 'upload');
    assert.deepEqual(planAttachment({ name: 'a.txt', mime: 'text/plain', dataUrl: TXT }).kind, 'upload');
  });

  it('refuses an attachment over 20 MB and a non-data URL', () => {
    const big = `data:image/png;base64,${'A'.repeat(Math.ceil((MAX_ATTACHMENT_BYTES + 1024) / 3) * 4)}`;
    const plan = planAttachment({ name: 'big.png', mime: 'image/png', dataUrl: big });
    assert.equal(plan.kind, 'rejected');
    assert.match((plan as { reason: string }).reason, /20 MB/);
    assert.equal(planAttachment({ name: 'x', mime: 'image/png', dataUrl: 'file:///x.png' }).kind, 'rejected');
  });

  it('builds <tmp>/uploads/<uuid>/<name> with a safe file name', () => {
    assert.equal(uploadPathOf('/tmp/oc', 'my shot.png', 'uuid'), '/tmp/oc/uploads/uuid/my_shot.png');
    assert.equal(safeFileName('../etc/passwd'), 'passwd');
    assert.equal(safeFileName(''), 'attachment');
    assert.equal(modelAccepts(undefined, 'image/png'), true);
    assert.equal(modelAccepts(['text'], 'image/png'), false);
  });
});

describe('slash command routing (§4, §9.13)', () => {
  const server = [{ name: 'init' }, { name: 'review' }];

  it('sends the server’s own commands to the server endpoint', () => {
    assert.deepEqual(routeSlashCommand('/init', server), { kind: 'server', name: 'init', args: '' });
    assert.deepEqual(routeSlashCommand('/review the diff', server), { kind: 'server', name: 'review', args: 'the diff' });
  });

  it('performs host commands itself and hands visual ones to the UI', () => {
    assert.deepEqual(routeSlashCommand('/undo', server), { kind: 'host', name: 'undo', args: '', action: 'session.undo' });
    assert.deepEqual(routeSlashCommand('/redo', server), { kind: 'host', name: 'redo', args: '', action: 'session.redo' });
    assert.deepEqual(routeSlashCommand('/fork 2', server), { kind: 'host', name: 'fork', args: '2', action: 'session.fork' });
    assert.deepEqual(routeSlashCommand('/rename My title', server), { kind: 'host', name: 'rename', args: 'My title', action: 'session.rename' });
    assert.deepEqual(routeSlashCommand('/usage', server), { kind: 'client', name: 'usage', args: '', action: 'usage.view' });
    assert.equal(routeSlashCommand('/model', server)?.kind, 'client');
    assert.equal(routeSlashCommand('/nonsense', server)?.kind, 'server', 'unknown slashes stay prompts');
    assert.equal(routeSlashCommand('hello', server), undefined);
  });

  it('lists server rows first, then client ones, without duplicates', () => {
    const rows = commandRows([{ name: 'init', description: 'Init' }, { name: 'model' }]);
    assert.equal(rows[0].kind, 'server');
    assert.equal(rows.filter((row) => row.name === 'model').length, 1);
    const undo = rows.find((row) => row.name === 'undo');
    assert.equal(undo?.action, 'session.undo');
    assert.ok(rows.every((row) => row.kind === 'server' || row.kind === 'client'));
  });

  it('reads shell mode text', () => {
    assert.equal(shellCommandOf('!git status'), 'git status');
    assert.equal(shellCommandOf('hello'), undefined);
  });
});

describe('usage-limits normalization (§9.1)', () => {
  const info: UsageLimitsInfo = {
    workspace: { id: 'wrk_1', name: 'Work', usageURL: 'https://opencode.ai/console' },
    go: {
      rolling: { percent: 41.6, limited: false, resetsAt: 1_797_000_000_000 },
      weekly: { percent: 9, limited: true, resetsAt: 1_797_500_000 },
      monthly: { percent: 2, limited: false },
    },
    budgets: [
      {
        id: 'b1',
        limit: 50,
        spent: 12.5,
        scope: 'combined',
        per: 'set',
        coverage: 'models',
        models: [{ providerID: 'openai', modelID: 'gpt-5' }],
        vendors: ['openai'],
        picked: true,
        shared: false,
        resetsAt: 1_797_900_000_000,
      },
    ],
  };

  it('passes the Go windows and budgets through, in epoch ms', () => {
    const message = usageLimitsDTO(info, 1_797_000_000_000);
    assert.equal(message.type, 'usage-limits');
    assert.equal(message.readAt, 1_797_000_000_000);
    assert.equal(message.info?.go?.rolling?.percent, 41.6);
    assert.equal(message.info?.go?.weekly?.resetsAt, 1_797_500_000_000, 'seconds are scaled');
    assert.equal(message.info?.go?.weekly?.limited, true);
    assert.equal(message.info?.go?.monthly?.resetsAt, undefined);
    assert.equal(message.info?.workspace?.name, 'Work');
    assert.equal(message.info?.budgets[0].spent, 12.5);
    assert.equal(message.info?.budgets[0].models[0].name, 'gpt-5');
  });

  it('keeps null ("not signed in") and still stamps readAt', () => {
    const message = usageLimitsDTO(null, 42);
    assert.equal(message.info, null);
    assert.equal(message.readAt, 42);
  });

  it('builds the OpenCode Go quota card from the same reading', () => {
    const card = opencodeGoCard(info, 1_797_000_000_000);
    assert.equal(card?.id, 'opencode-go');
    assert.deepEqual(
      card?.windows.map((window) => [window.key, window.usedPct]),
      [
        ['rolling', 42],
        ['weekly', 100],
        ['monthly', 2],
      ],
    );
    assert.equal(card?.limited, true);
    assert.equal(card?.budgets.length, 1);
    assert.equal(opencodeGoCard(null, 0), undefined);
    assert.equal(opencodeGoCard({}, 0), undefined);
  });

  it('parses seconds, milliseconds and ISO dates', () => {
    assert.equal(epochMs(1_797_000_000), 1_797_000_000_000);
    assert.equal(epochMs(1_797_000_000_000), 1_797_000_000_000);
    assert.equal(epochMs('2026-12-10T14:00:00.000Z'), Date.UTC(2026, 11, 10, 14));
    assert.equal(epochMs('nope'), undefined);
  });
});

describe('usage-limits refresh rules (§8.1)', () => {
  it('recognises the budget-limit failure types', () => {
    assert.equal(isBudgetLimitFailure({ error: { type: 'provider.budget-limit' } }), true);
    assert.equal(isBudgetLimitFailure({ error: { type: 'provider.model-budget-limit' } }), true);
    assert.equal(isBudgetLimitFailure({ error: { type: 'something-else' } }), false);
    assert.equal(isBudgetLimitFailure(undefined), false);
  });

  it('refreshes on open, on a budget failure, and throttles successful runs', async () => {
    let now = 1_000_000;
    let loads = 0;
    const posted: unknown[] = [];
    const store = new UsageLimitsStore({
      load: async () => {
        loads += 1;
        return { go: { rolling: { percent: loads, limited: false } } };
      },
      onSnapshot: (snapshot) => posted.push(snapshot),
      now: () => now,
    });
    await store.refresh();
    assert.equal(loads, 1);
    assert.deepEqual(posted[0], { info: { go: { rolling: { percent: 1, limited: false } } }, readAt: now });
    now += 1_000;
    assert.equal(store.onExecutionSucceeded(), false, 'throttled: last read is younger than 10 s');
    assert.equal(loads, 1);
    now += 10_000;
    assert.equal(store.onExecutionSucceeded(), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(loads, 2);
    assert.equal(store.onStepFailed({ error: { type: 'provider.budget-limit' } }), true);
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(loads, 3);
    assert.equal(store.onStepFailed({ error: { type: 'nope' } }), false);
  });

  it('keeps the previous snapshot when the read fails', async () => {
    const posted: unknown[] = [];
    const store = new UsageLimitsStore({
      load: async () => {
        throw new Error('offline');
      },
      onSnapshot: (snapshot) => posted.push(snapshot),
    });
    const snapshot = await store.refresh();
    assert.equal(snapshot.info, null);
    assert.deepEqual(posted, []);
  });
});

describe('sessions: todos, diff, revert, context (§6.5, §6.8, §6.9, §6.23)', () => {
  const messages = [
    { id: 'm1', type: 'user', time: { created: 1 }, text: 'hi' },
    {
      id: 'm2',
      type: 'assistant',
      time: { created: 2 },
      content: [
        {
          type: 'tool',
          id: 't1',
          name: 'todowrite',
          state: { status: 'completed', input: { todos: [{ content: 'Write code', status: 'in_progress' }, { content: 'Test', status: 'pending' }] } },
        },
      ],
    },
    { id: 'm3', type: 'user', time: { created: 3 }, text: 'more' },
  ] as unknown as SessionMessage[];

  it('derives the todo list from the latest completed todowrite before the boundary', () => {
    assert.deepEqual(todosOf(messages), [
      { content: 'Write code', status: 'in_progress' },
      { content: 'Test', status: 'pending' },
    ]);
    assert.deepEqual(todosOf(messages, { messageID: 'm2' }), [], 'the boundary hides the tool call');
    assert.deepEqual(todosOf([]), []);
  });

  it('hides everything at or after the revert boundary', () => {
    assert.deepEqual(visibleMessages(messages, { messageID: 'm3' }).map((message) => message.id), ['m1', 'm2']);
    assert.deepEqual(visibleMessages(messages, null).map((message) => message.id), ['m1', 'm2', 'm3']);
  });

  it('counts a unified patch and rebuilds both sides', () => {
    const patch = ['--- a/x.ts', '+++ b/x.ts', '@@ -1,3 +1,3 @@', ' keep', '-old line', '+new line', ' tail'].join('\n');
    assert.equal(countPatch(patch, '+'), 1);
    assert.equal(countPatch(patch, '-'), 1);
    assert.equal(beforeContentOf(patch), 'keep\nold line\ntail\n');
    assert.equal(afterContentOf(patch), 'keep\nnew line\ntail\n');
    assert.equal(beforeContentOf(undefined), undefined);
  });

  it('normalises FileDiff.Info into the diff payload', () => {
    const files = diffFilesOf([
      { file: 'src/a.ts', patch: '@@ -1 +1 @@\n-a\n+b\n+c', status: 'modified' },
      { path: 'b.ts', additions: 3, deletions: 1, status: 'added' } as unknown as FileDiffInfo,
    ]);
    assert.deepEqual(
      files.map((file) => [file.file, file.additions, file.deletions, file.status]),
      [
        ['src/a.ts', 2, 1, 'modified'],
        ['b.ts', 3, 1, 'added'],
      ],
    );
    assert.deepEqual(diffFilesOf(undefined), []);
  });

  it('flattens the context usage of both server shapes', () => {
    const documented = contextUsageOf('ses_1', {
      window: { measured: 1000, limit: 200000, compactionTrigger: 180000, reserve: 20000, lastOutput: 300, model: 'opencode-go/x' },
      compacted: false,
    });
    assert.equal(documented.usage.window.limit, 200000);
    assert.equal(documented.usage.window.compactionTrigger, 180000);
    assert.equal(documented.usage.window.model, 'opencode-go/x');
    assert.deepEqual(documented.usage.buckets, []);

    const rich = contextUsageOf('ses_2', {
      estimatedTotal: 20059,
      window: { measured: 0, limit: 0, lastOutput: 0, lastReasoning: 0 },
      cache: { last: { input: 10, cacheRead: 20, cacheWrite: 5 }, session: {} },
      prompt: { source: 'live', system: [{ label: 'Base harness prompt', tokens: 452 }, { label: 'codemode', tokens: 878 }], tools: [{ label: 'read', tokens: 120 }] },
      compactionCount: 2,
    });
    assert.equal(rich.usage.window.measured, 20059, 'falls back to estimatedTotal');
    assert.deepEqual(rich.usage.buckets.slice(0, 2), [
      { label: 'system · codemode', tokens: 878 },
      { label: 'system · Base harness prompt', tokens: 452 },
    ]);
    assert.deepEqual(rich.usage.cache, { input: 10, cacheRead: 20, cacheWrite: 5 });
    assert.equal(rich.usage.compactionCount, 2);
  });
});
