import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, describe, it } from 'node:test';
import { attachmentsFromText, parsePermissionEvent, permissionTitle } from './viewHost';
import { buildAttachments } from './mentions';
import { AgentInfo } from './types';

describe('permissions: permission.asked events', () => {
  it('parses the flat Permission.Request payload of a 2.5.x server', () => {
    const request = parsePermissionEvent({
      id: 'per_25f2',
      sessionID: 'ses_1',
      action: 'bash',
      resources: ['rm -rf build'],
      save: ['rm -rf build'],
      metadata: { command: 'rm -rf build' },
      source: { type: 'tool', messageID: 'msg_1', id: 'call_1' },
    });
    assert.deepEqual(request, {
      id: 'per_25f2',
      sessionID: 'ses_1',
      action: 'bash',
      resources: ['rm -rf build'],
      metadata: { command: 'rm -rf build' },
      source: { type: 'tool', messageID: 'msg_1', id: 'call_1' },
    });
  });

  it('also accepts a nested request payload', () => {
    const request = parsePermissionEvent({ request: { id: 'per_1', sessionID: 'ses_1', action: 'read', resources: ['*.env'], message: 'needs a key' } });
    assert.equal(request?.id, 'per_1');
    assert.equal(request?.message, 'needs a key');
  });

  it('rejects payloads without an id or a session', () => {
    assert.equal(parsePermissionEvent({ action: 'bash', resources: [] }), undefined);
    assert.equal(parsePermissionEvent({ id: 'per_1' }), undefined);
  });

  it('ignores non-string resource entries', () => {
    const request = parsePermissionEvent({ id: 'per_1', sessionID: 'ses_1', action: 'edit', resources: ['a.ts', 3, null] as unknown[] as string[] });
    assert.deepEqual(request?.resources, ['a.ts']);
  });

  it('titles the prompt with the tool and the first resource', () => {
    const request = parsePermissionEvent({ id: 'per_1', sessionID: 'ses_1', action: 'bash', resources: ['git push origin main'] })!;
    assert.equal(permissionTitle(request), 'Run a command: git push origin main');
    const read = parsePermissionEvent({ id: 'per_2', sessionID: 'ses_1', action: 'read', resources: ['.env'] })!;
    assert.equal(permissionTitle(read), 'Read .env');
    const edit = parsePermissionEvent({ id: 'per_3', sessionID: 'ses_1', action: 'edit', resources: ['src/a.ts'] })!;
    assert.equal(permissionTitle(edit), 'Edit src/a.ts');
    const custom = parsePermissionEvent({ id: 'per_4', sessionID: 'ses_1', action: 'websearch', resources: [] })!;
    assert.equal(permissionTitle(custom), 'websearch: *');
  });
});

describe('mentions: recovering @tokens from the typed text', () => {
  const agents: AgentInfo[] = [
    { id: 'explore', name: 'Explore', mode: 'subagent' },
    { id: 'compaction', name: 'Compaction', hidden: true },
  ];

  let directory: string;
  before(() => {
    directory = mkdtempSync(join(tmpdir(), 'oc-mentions-'));
    writeFileSync(join(directory, 'package.json'), '{}');
  });
  after(() => {
    rmSync(directory, { recursive: true, force: true });
  });

  it('recovers a typed @agent', () => {
    const parts = attachmentsFromText('@explore list the files', agents, '/w');
    assert.deepEqual(parts, [{ kind: 'agent', value: 'explore', label: '@explore', mention: { start: 0, end: 8 } }]);
  });

  it('recovers a typed @file that exists', () => {
    const parts = attachmentsFromText('look at @package.json, please', agents, directory);
    assert.equal(parts.length, 1);
    assert.equal(parts[0].kind, 'file');
    assert.equal(parts[0].value, 'package.json');
    assert.deepEqual(parts[0].mention, { start: 8, end: 21 });
  });

  it('recovers an @absolute path', () => {
    const path = join(directory, 'package.json');
    const text = `@${path}`;
    const parts = attachmentsFromText(text, agents, join(directory, 'other'));
    assert.deepEqual(parts, [{ kind: 'file', value: path, label: path.replace(/^\//, ''), mention: { start: 0, end: text.length } }]);
    assert.equal(buildAttachments(parts, text, directory).files[0].uri, pathToFileURL(path).href);
  });

  it('leaves unknown tokens alone and skips hidden agents', () => {
    assert.deepEqual(attachmentsFromText('mail me at user@example.com', agents, '/w'), []);
    assert.deepEqual(attachmentsFromText('@compaction run', agents, '/w'), []);
    assert.deepEqual(attachmentsFromText('@does/not/exist.ts', agents, '/w'), []);
  });
});
