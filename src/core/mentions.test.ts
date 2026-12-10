import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  buildAttachments,
  composeMentionResults,
  fileItems,
  fileURL,
  filterCommands,
  findMention,
  matchAgents,
  mergeAttachments,
  parseSlashCommand,
  relativePath,
  symbolItems,
} from './mentions';
import { AgentInfo } from './types';

const DIRECTORY = '/work/project';

describe('mentions: slash commands', () => {
  it('parses a command at the start of the message', () => {
    assert.deepEqual(parseSlashCommand('/review HEAD~2'), { name: 'review', args: 'HEAD~2' });
    assert.deepEqual(parseSlashCommand('  /init  '), { name: 'init', args: '' });
    assert.deepEqual(parseSlashCommand('/rea:trace_crash src/a.ts'), { name: 'rea:trace_crash', args: 'src/a.ts' });
  });

  it('leaves plain prompts and mid-sentence slashes alone', () => {
    assert.equal(parseSlashCommand('explain src/main.ts'), undefined);
    assert.equal(parseSlashCommand('what is and/or here'), undefined);
    assert.equal(parseSlashCommand('// comment'), undefined);
  });

  it('filters commands by name and description', () => {
    const commands = [
      { name: 'init', description: 'guided AGENTS.md setup' },
      { name: 'review', description: 'review changes' },
    ];
    assert.deepEqual(
      filterCommands(commands, '/rev').map((command) => command.name),
      ['review'],
    );
    assert.deepEqual(
      filterCommands(commands, 'agents').map((command) => command.name),
      ['init'],
    );
    assert.equal(filterCommands(commands, '').length, 2);
  });
});

describe('mentions: files', () => {
  it('builds file: URLs with per-segment encoding', () => {
    assert.equal(fileURL('src/a b.ts', DIRECTORY), 'file:///work/project/src/a%20b.ts');
    assert.equal(fileURL('/abs/c.ts', DIRECTORY), 'file:///abs/c.ts');
    assert.equal(fileURL('file:///already.ts', DIRECTORY), 'file:///already.ts');
  });

  it('relativises paths against the workspace directory', () => {
    assert.equal(relativePath('/work/project/src/a.ts', '/work/project/'), 'src/a.ts');
    assert.equal(relativePath('/elsewhere/a.ts', '/work/project'), '/elsewhere/a.ts');
  });

  it('turns fs.find entries into mention items, dropping directories', () => {
    const items = fileItems(
      [
        { path: '/work/project/src/a.ts', type: 'file' },
        { path: '/work/project/src/dir', type: 'directory' },
      ],
      '/work/project',
    );
    assert.deepEqual(items, [{ kind: 'file', label: 'src/a.ts', detail: 'src', value: 'src/a.ts', path: 'src/a.ts' }]);
    // `fs.find` answers absolute paths; already-relative input passes through.
    assert.deepEqual(
      fileItems([{ path: 'src/b.ts', type: 'file' }], '/work/project').map((item) => item.value),
      ['src/b.ts'],
    );
  });
});

describe('mentions: agents', () => {
  const agents: AgentInfo[] = [
    { id: 'build', name: 'Build', mode: 'primary' },
    { id: 'explore', name: 'Explore', mode: 'subagent', description: 'search the codebase' },
    { id: 'compaction', name: 'Compaction', hidden: true },
  ];

  it('lists visible agents when the query is empty, subagents last', () => {
    assert.deepEqual(
      matchAgents(agents, '').map((item) => item.value).sort(),
      ['build', 'explore'],
    );
    assert.equal(matchAgents(agents, '').some((item) => item.value === 'compaction'), false, 'hidden agents are never suggested');
  });

  it('ranks an exact id above a prefix above a description match', () => {
    assert.deepEqual(
      matchAgents(agents, '@explore').map((item) => item.label),
      ['@explore'],
    );
    assert.equal(matchAgents(agents, 'codebase')[0].value, 'explore');
    assert.deepEqual(matchAgents(agents, 'zzz'), []);
  });

  it('marks subagents in the detail line', () => {
    assert.equal(matchAgents(agents, 'explore')[0].detail, 'subagent · search the codebase');
  });
});

describe('mentions: symbols from the transcript', () => {
  it('suggests paths already seen in the conversation', () => {
    const items = symbolItems(['I edited src/core/client.ts and tests/client.test.ts'], 'client');
    assert.ok(items.some((item) => item.label === 'src/core/client.ts'));
    assert.ok(items.every((item) => item.kind === 'symbol'));
  });

  it('needs at least two characters', () => {
    assert.deepEqual(symbolItems(['src/a.ts'], 'a'), []);
  });
});

describe('mentions: composing and attaching', () => {
  it('orders agents, files, then symbols and de-duplicates', () => {
    const items = composeMentionResults({
      agent: [{ kind: 'agent', label: '@explore', value: 'explore' }],
      file: [{ kind: 'file', label: 'a.ts', value: 'a.ts' }],
      symbol: [{ kind: 'symbol', label: 'b.ts', value: 'symbol:b.ts' }],
    });
    assert.deepEqual(
      items.map((item) => item.kind),
      ['agent', 'file', 'symbol'],
    );
    assert.equal(composeMentionResults({ agent: [], file: [], symbol: [] }, 5).length, 0);
  });

  it('finds a mention token from value, label or basename, last occurrence wins', () => {
    const text = 'see @src/a.ts then @src/a.ts again';
    const mention = findMention(text, { kind: 'file', value: 'src/a.ts' });
    assert.deepEqual(mention, { start: 19, end: 28, text: '@src/a.ts' });
    assert.deepEqual(findMention('see @a.ts', { kind: 'file', value: 'src/a.ts' }), { start: 4, end: 9, text: '@a.ts' });
    assert.equal(findMention('no mention', { kind: 'file', value: 'x.ts' }), undefined);
  });

  it('honours explicit offsets when the UI tracked the caret', () => {
    assert.deepEqual(findMention('hello @a', { kind: 'file', value: 'a', mention: { start: 6, end: 8 } }), { start: 6, end: 8, text: '@a' });
  });

  it('builds prompt attachments for files and agents', () => {
    const attachments = buildAttachments(
      [
        { kind: 'file', value: 'src/a.ts' },
        { kind: 'file', value: 'src/a.ts' },
        { kind: 'agent', value: 'explore' },
      ],
      '@explore check @src/a.ts',
      DIRECTORY,
    );
    assert.equal(attachments.files.length, 1);
    assert.equal(attachments.files[0].uri, 'file:///work/project/src/a.ts');
    assert.deepEqual(attachments.files[0].mention, { start: 15, end: 24, text: '@src/a.ts' });
    assert.deepEqual(attachments.agents, [{ name: 'explore', mention: { start: 0, end: 8, text: '@explore' } }]);
  });

  it('keeps context chips and drops duplicates', () => {
    const merged = mergeAttachments(
      buildAttachments([{ kind: 'file', value: 'src/a.ts' }], '', DIRECTORY),
      [
        { uri: 'file:///work/project/src/a.ts', name: 'src/a.ts' },
        { uri: 'file:///work/project/src/b.ts', name: 'src/b.ts' },
      ],
    );
    assert.deepEqual(
      merged.files.map((file) => file.uri),
      ['file:///work/project/src/a.ts', 'file:///work/project/src/b.ts'],
    );
    assert.deepEqual(merged.agents, []);
  });
});
