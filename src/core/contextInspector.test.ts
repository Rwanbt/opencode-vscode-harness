import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  bucketLabel,
  inspectContext,
  MAX_MESSAGES,
  messageText,
  messagesOf,
  modelOf,
  parseToolDefinitions,
  PREVIEW_CHARS,
  previewOf,
  promptTokensOf,
  reconstructedSystemPrompt,
  systemPromptOf,
  systemSlicesOf,
  toolSourceOf,
  toolsOf,
  truncateJson,
  usageOf,
} from './contextInspector';
import type { AgentInfo, SessionMessage } from './types';

// Shapes below are copied from a live 2.5.1 answer (session ses_d9f3…, docs/host-protocol.md §12).
const RAW = {
  sessionID: 'ses_1',
  throughSeq: 20,
  source: 'live',
  model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
  measuredPrompt: 32465,
  parts: [
    { index: 0, slot: 'system', wire: 'system[0]', role: 'system', category: 'baseline', title: 'Base harness prompt', chars: 40, tokens: 10, offsetTokens: 0, ref: { kind: 'system', source: 'core/system' }, text: 'You are an AI agent running in OpenCode.' },
    { index: 1, slot: 'system', wire: 'system[1] · core/skill-guidance', role: 'system', category: 'skills', title: 'skill-guidance', chars: 12, tokens: 3, offsetTokens: 10, ref: { kind: 'instruction', source: 'core/skill-guidance' }, text: 'Skills provide…' },
    {
      index: 2,
      slot: 'tools',
      wire: 'tools',
      role: 'tools',
      category: 'cm_catalog',
      title: '2 tools',
      chars: 100,
      tokens: 20,
      offsetTokens: 13,
      ref: { kind: 'tools', source: 'core/tools' },
      text: JSON.stringify([
        { name: 'read', description: 'Read a file from disk.', inputSchema: { type: 'object', properties: { path: { type: 'string' } } } },
        { name: 'browse_search', description: 'Search the web.', inputSchema: { type: 'object', properties: {} } },
      ]),
    },
    { index: 3, slot: 'messages', wire: 'messages[0]', role: 'user', category: 'chat', title: 'hey', chars: 3, tokens: 1, offsetTokens: 33, ref: { kind: 'message', messageID: 'msg_u1' } },
  ],
};

const USAGE = {
  sessionID: 'ses_1',
  window: { measured: 32465, limit: 1000000, compactionTrigger: 850000, reserve: 150000, lastOutput: 229 },
  prompt: {
    source: 'live',
    system: [{ label: 'Base harness prompt', source: 'core/system', chars: 40, tokens: 10 }],
    tools: [
      { label: 'browse_search', source: 'tool/browse_search', chars: 30, tokens: 8 },
      { label: 'read', source: 'tool/read', chars: 313, tokens: 89 },
    ],
  },
  buckets: [
    { id: 'files', tokens: 11922, count: 3, items: [] },
    { id: 'skills', tokens: 10502, count: 1, items: [] },
    { id: 'chat', tokens: 0, count: 0, items: [] },
  ],
  steps: [],
};

const TRANSCRIPT: SessionMessage[] = [
  { id: 'msg_u1', type: 'user', time: { created: 1 }, text: 'hey' },
  {
    id: 'msg_a1',
    type: 'assistant',
    time: { created: 2 },
    agent: 'build',
    model: { id: 'deepseek-v4.1-flash', providerID: 'opencode-go' },
    content: [
      { type: 'text', text: 'Hello! How can I help?' },
      { type: 'tool', id: 'call_1', name: 'read' },
    ],
    tokens: { input: 19360, output: 147, reasoning: 0, cache: { read: 768, write: 0 } },
  },
  { id: 'msg_i1', type: 'idle', outcome: 'succeeded' } as unknown as SessionMessage,
  { id: 'msg_s1', type: 'synthetic', text: 'A background command finished.' } as unknown as SessionMessage,
];

describe('previews and truncation never carry bulk', () => {
  it('flattens to one line and truncates to the budget, ellipsis included', () => {
    assert.equal(previewOf('  hello \n\n world  '), 'hello world');
    const long = previewOf('x'.repeat(500));
    assert.equal(long.length, PREVIEW_CHARS);
    assert.ok(long.endsWith('…'));
    assert.equal(previewOf(undefined), '');
  });

  it('stringifies JSON for display and bounds it', () => {
    assert.equal(truncateJson({ a: 1 }), '{"a":1}');
    assert.equal(truncateJson('already a string'), 'already a string');
    assert.equal(truncateJson(undefined), undefined);
    const long = truncateJson({ a: 'y'.repeat(5000) });
    assert.equal(long?.length, 2000);
    assert.ok(long?.endsWith('…'));
    const circular: Record<string, unknown> = {};
    circular.self = circular;
    assert.equal(truncateJson(circular), undefined);
  });
});

describe('system prompt slices', () => {
  it('reads the wire-order system parts, skipping the tools/messages parts', () => {
    const slices = systemSlicesOf(RAW);
    assert.deepEqual(
      slices.map((slice) => [slice.label, slice.source, slice.tokens]),
      [
        ['Base harness prompt', 'core/system', 10],
        ['skill-guidance', 'core/skill-guidance', 3],
      ],
    );
    assert.equal(systemPromptOf(slices), '# Base harness prompt\nYou are an AI agent running in OpenCode.\n\n# skill-guidance\nSkills provide…');
  });

  it('deduplicates identical slices and tolerates a missing index', () => {
    const repeated = { parts: [{ slot: 'system', text: 'same', title: 'a' }, { slot: 'system', text: 'same', title: 'b' }] };
    assert.equal(systemSlicesOf(repeated).length, 1);
    assert.deepEqual(systemSlicesOf(undefined), []);
    assert.equal(systemPromptOf([]), undefined);
  });
});

describe('tool definitions', () => {
  it('parses the tools part and classifies the source', () => {
    const tools = toolsOf({ raw: RAW });
    assert.deepEqual(tools.map((tool) => tool.name), ['browse_search', 'read']);
    assert.equal(tools.every((tool) => tool.source === 'builtin'), true);
    assert.ok(tools[1].inputSchema?.includes('"path"'));
    assert.equal(tools[1].description, 'Read a file from disk.');
  });

  it('falls back to the usage endpoint labels when there is no raw index', () => {
    const tools = toolsOf({ usage: USAGE });
    assert.deepEqual(tools.map((tool) => tool.name), ['browse_search', 'read']);
    assert.equal(tools.every((tool) => tool.inputSchema === undefined), true);
    assert.deepEqual(toolsOf({}), []);
  });

  it('classifies plugin and MCP sources', () => {
    assert.equal(toolSourceOf('tool/read'), 'builtin');
    assert.equal(toolSourceOf(undefined), 'builtin');
    assert.equal(toolSourceOf('mcp/browse/search'), 'mcp');
    assert.equal(toolSourceOf('plugin/my-plugin/thing'), 'custom');
    assert.equal(toolSourceOf('custom/thing'), 'custom');
  });

  it('skips malformed definitions instead of throwing', () => {
    assert.deepEqual(parseToolDefinitions('not json'), []);
    assert.deepEqual(parseToolDefinitions(undefined), []);
    assert.deepEqual(parseToolDefinitions('[{"name":"ok"},{"description":"no name"},null]').map((tool) => tool.name), ['ok']);
    assert.deepEqual(parseToolDefinitions(JSON.stringify({ tools: [{ name: 'wrapped' }] })).map((tool) => tool.name), ['wrapped']);
  });
});

describe('messages', () => {
  it('keeps user/assistant/system rows and drops idle and tool traffic', () => {
    const rows = messagesOf(TRANSCRIPT);
    assert.deepEqual(rows.map((row) => row.role), ['user', 'assistant', 'system']);
    assert.equal(rows[0].preview, 'hey');
    assert.equal(rows[1].preview, 'Hello! How can I help? [read]');
    assert.equal(rows[1].tokens, 19360 + 768 + 0);
    assert.equal(rows[2].preview, 'A background command finished.');
    assert.equal(rows[0].tokens, undefined);
  });

  it('maps the other server message types to roles', () => {
    assert.equal(messageText({ type: 'shell', text: 'ls' }), 'ls');
    assert.equal(messageText({ type: 'assistant', content: [{ type: 'reasoning' }] }), '[reasoning]');
    assert.equal(messageText({ type: 'synthetic', description: 'note' }), 'note');
    assert.equal(promptTokensOf({ type: 'user' }), undefined);
  });

  it('caps the list, keeping the newest rows', () => {
    const many = Array.from({ length: MAX_MESSAGES + 20 }, (_, index) => ({ id: `m${index}`, type: 'user', text: `t${index}` }));
    const rows = messagesOf(many);
    assert.equal(rows.length, MAX_MESSAGES);
    assert.equal(rows[rows.length - 1].id, `m${MAX_MESSAGES + 19}`);
  });
});

describe('usage and model', () => {
  it('reports the window, percent per bucket, biggest first, non-zero only', () => {
    const usage = usageOf(USAGE);
    assert.equal(usage.tokens, 32465);
    assert.equal(usage.limit, 1000000);
    assert.deepEqual(usage.buckets?.map((bucket) => bucket.label), ['Files', 'Skills']);
    assert.deepEqual(usage.buckets?.map((bucket) => bucket.percent), [1.2, 1.1]);
    assert.equal(bucketLabel('agents_global'), 'Global instructions');
    assert.equal(bucketLabel('something_new'), 'something_new');
  });

  it('classifies wire sizes without adding bucket or transcript totals', () => {
    const usage = usageOf(USAGE, TRANSCRIPT, RAW);
    assert.deepEqual(usage.breakdown, { system: 13, tools: 20, messages: 1 });
    assert.equal(usage.tokens, 32465);
  });

  it('uses the raw total or estimate when the measured window is unavailable', () => {
    assert.equal(usageOf(undefined, TRANSCRIPT, RAW).tokens, RAW.measuredPrompt);
    assert.equal(usageOf({ window: { measured: 0 }, estimatedTotal: 10 }).tokens, 10);
    assert.equal(usageOf({ window: { measured: 0 } }).tokens, 0);
  });

  it('does not present a partial wire breakdown when a part has no valid count', () => {
    assert.equal(usageOf(USAGE, TRANSCRIPT, { parts: [...RAW.parts, { slot: 'messages', tokens: -4 }] }).breakdown, undefined);
  });

  it('falls back to the last assistant message when there is no usage endpoint', () => {
    const usage = usageOf(undefined, TRANSCRIPT);
    assert.deepEqual(usage, { tokens: 20128 });
    assert.deepEqual(usageOf(undefined, []), {});
  });

  it('takes the model from the raw index, else the last assistant message', () => {
    assert.equal(modelOf(RAW, [], undefined), 'opencode-go/deepseek-v4.1-flash');
    assert.equal(modelOf(undefined, TRANSCRIPT), 'opencode-go/deepseek-v4.1-flash');
    assert.equal(modelOf(undefined, [], 'opencode-go/muse'), 'opencode-go/muse');
    assert.equal(modelOf(undefined, []), undefined);
  });
});

describe('reconstructed system prompt (servers without the raw index)', () => {
  const agents = [
    { id: 'build', name: 'Build', mode: 'primary', hidden: false, system: 'You are build.' },
    { id: 'plan', name: 'Plan', mode: 'primary', hidden: false, system: 'You are plan.', instructions: { selected: '<plan-file>', unselected: '' } },
    { id: 'silent', name: 'Silent', mode: 'primary', hidden: false },
  ] as unknown as AgentInfo[];

  it('picks the agent the transcript ran with, adds its selected instruction', () => {
    assert.equal(reconstructedSystemPrompt(agents, 'plan', 'build'), 'You are plan.\n\n<plan-file>');
    assert.equal(reconstructedSystemPrompt(agents, undefined, 'plan'), 'You are plan.\n\n<plan-file>');
    assert.equal(reconstructedSystemPrompt(agents, 'unknown', undefined), 'You are build.');
    assert.equal(reconstructedSystemPrompt([], undefined, undefined), undefined);
    assert.equal(reconstructedSystemPrompt(undefined, 'build', undefined), undefined);
  });
});

describe('inspectContext — assembly and its note', () => {
  it('uses the raw index and the usage endpoint when both answer', async () => {
    const message = await inspectContext('ses_1', {
      raw: async () => RAW,
      usage: async () => USAGE,
      messages: async () => TRANSCRIPT,
      agents: async () => [],
    });
    assert.equal(message.sessionID, 'ses_1');
    assert.equal(message.model, 'opencode-go/deepseek-v4.1-flash');
    assert.ok(message.systemPrompt?.startsWith('# Base harness prompt'));
    assert.deepEqual(message.tools.map((tool) => tool.name), ['browse_search', 'read']);
    assert.equal(message.messages.length, 3);
    assert.equal(message.usage.tokens, 32465);
    assert.equal(message.usage.limit, 1000000);
    assert.match(message.note ?? '', /wire prompt index/);
    assert.match(message.note ?? '', /3 messages in the transcript/);
    // Nothing bulk crosses the boundary.
    assert.ok(message.messages.every((row) => row.preview.length <= PREVIEW_CHARS));
  });

  it('degrades to the transcript and says so when the server has no context endpoints', async () => {
    const message = await inspectContext('ses_1', {
      raw: async () => {
        throw new Error('404');
      },
      usage: async () => {
        throw new Error('404');
      },
      messages: async () => TRANSCRIPT,
      agents: async () => [{ id: 'build', name: 'Build', mode: 'primary', hidden: false, system: 'You are build.' }],
    });
    assert.equal(message.systemPrompt, 'You are build.');
    assert.match(message.note ?? '', /no prompt endpoint/);
    assert.match(message.note ?? '', /last assistant message/);
    assert.deepEqual(message.tools, []);
    assert.equal(message.usage.tokens, 20128);
  });

  it('flags the usage endpoint as estimated', async () => {
    const message = await inspectContext('ses_1', {
      raw: async () => RAW,
      usage: async () => ({ ...USAGE, prompt: { ...USAGE.prompt, source: 'estimated' } }),
      messages: async () => TRANSCRIPT,
    });
    assert.match(message.note ?? '', /estimated/);
  });

  it('says when nothing exposes the system prompt', async () => {
    const message = await inspectContext('ses_1', {
      messages: async () => TRANSCRIPT,
      agents: async () => [],
    });
    assert.equal(message.systemPrompt, undefined);
    assert.match(message.note ?? '', /no system prompt/);
  });

  it('throws only when no read answered at all', async () => {
    await assert.rejects(inspectContext('ses_1', {}), /none of the context reads/);
    await assert.rejects(
      inspectContext('ses_1', {
        raw: async () => undefined,
        messages: async () => {
          throw new Error('404');
        },
      }),
      /none of the context reads/,
    );
  });
});
