import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';

import {
  clampPosition,
  createLspService,
  diagnosticsOf,
  fileUriToPath,
  hoverMarkdownOf,
  hoverOf,
  isInside,
  languageOnlyHover,
  MAX_DIAGNOSTICS_PER_FILE,
  normalizePath,
  resolveInsideWorkspace,
  severityName,
  type LspDeps,
  type RawDiagnostic,
} from './lspBridge';

const ROOT = '/work/project';

describe('resolveInsideWorkspace — workspace-relative paths, no escape', () => {
  it('resolves relative, absolute and file: paths inside the root', () => {
    assert.equal(resolveInsideWorkspace(ROOT, 'src/a.ts'), '/work/project/src/a.ts');
    assert.equal(resolveInsideWorkspace(ROOT, './src/a.ts'), '/work/project/src/a.ts');
    assert.equal(resolveInsideWorkspace(ROOT, '/work/project/src/a.ts'), '/work/project/src/a.ts');
    assert.equal(resolveInsideWorkspace(ROOT, 'file:///work/project/src/a.ts'), '/work/project/src/a.ts');
    assert.equal(resolveInsideWorkspace(ROOT, 'file:///work/project/src/a.ts#L12'), '/work/project/src/a.ts');
    assert.equal(resolveInsideWorkspace(ROOT, 'src/a.ts:12'), '/work/project/src/a.ts:12');
  });

  it('refuses anything that is not inside the root', () => {
    for (const path of [
      '../secret.ts',
      'src/../../secret.ts',
      '/etc/passwd',
      '~/secret.ts',
      '',
      '   ',
      '/work/project',
      '..',
      'https://example.com/a.ts',
      'vscode://file/work/project/a.ts',
      'untitled:Untitled-1',
      'file://remotehost/work/project/a.ts',
    ]) {
      assert.equal(resolveInsideWorkspace(ROOT, path), undefined, `expected refusal for ${JSON.stringify(path)}`);
    }
    assert.equal(resolveInsideWorkspace(ROOT, undefined), undefined);
  });

  it('accepts a sibling whose name only shares a prefix', () => {
    assert.equal(resolveInsideWorkspace(ROOT, 'project-other/a.ts'), '/work/project/project-other/a.ts');
    assert.equal(isInside(ROOT, '/work/project-other/a.ts'), false);
    assert.equal(isInside(ROOT, '/work/project/a.ts'), true);
  });

  it('decodes file URIs and tolerates malformed escapes', () => {
    assert.equal(fileUriToPath('file:///a/b%20c.ts'), '/a/b c.ts');
    assert.equal(fileUriToPath('file:///a/%E0%A4%A.ts'), '/a/%E0%A4%A.ts');
    assert.equal(fileUriToPath('http://x/a'), undefined);
    assert.equal(fileUriToPath('file:///'), undefined);
  });

  it('normalises trailing separators (the filesystem root keeps its separator)', () => {
    assert.equal(normalizePath('/work/project/'), '/work/project');
    assert.equal(normalizePath('/work/project///'), '/work/project');
    assert.equal(normalizePath('/work/project'), '/work/project');
    assert.equal(normalizePath('/'), '/');
  });

  it('clamps positions and rejects negatives/NaN', () => {
    assert.deepEqual(clampPosition(3.7, -2), { line: 3, character: 0 });
    assert.deepEqual(clampPosition('5', 'x'), { line: 5, character: 0 });
    assert.deepEqual(clampPosition(undefined, Infinity), { line: 0, character: 0 });
  });
});

describe('severity mapping and the per-file cap', () => {
  it('maps the vscode.DiagnosticSeverity values, hint as the fallback', () => {
    assert.equal(severityName(0), 'error');
    assert.equal(severityName(1), 'warning');
    assert.equal(severityName(2), 'info');
    assert.equal(severityName(3), 'hint');
    assert.equal(severityName(9), 'hint');
    assert.equal(severityName(undefined), 'hint');
  });

  const diagnostic = (line: number, severity = 0, message = `line ${line}`): RawDiagnostic => ({
    range: { start: { line, character: 2 }, end: { line, character: 9 } },
    severity,
    message,
    source: 'ts',
  });

  it('caps at 50 per file, errors first then by position', () => {
    // Severity cycles with the line number, so the errors are spread out and sorting matters.
    const rows = diagnosticsOf(Array.from({ length: 80 }, (_, index) => diagnostic(index, index % 3)));
    assert.equal(rows.length, MAX_DIAGNOSTICS_PER_FILE);
    assert.equal(rows[0].severity, 'error');
    assert.ok(rows.every((row, index) => index === 0 || rows[index - 1].line <= row.line || rows[index - 1].severity !== row.severity));
    assert.deepEqual(rows[0], { line: 0, character: 2, endLine: 0, severity: 'error', message: 'line 0', source: 'ts' });
  });

  it('keeps an empty list empty and drops rows without a range', () => {
    assert.deepEqual(diagnosticsOf([]), []);
    assert.deepEqual(diagnosticsOf(undefined), []);
    assert.deepEqual(diagnosticsOf([{ message: 'x' } as unknown as RawDiagnostic]), []);
  });
});

describe('hover stringification', () => {
  it('joins MarkdownString contents with a blank line', () => {
    assert.equal(hoverMarkdownOf([{ value: '`answer`' }, { value: 'the answer' }]), '`answer`\n\nthe answer');
    assert.equal(hoverMarkdownOf('plain'), 'plain');
    assert.equal(hoverMarkdownOf([{ value: 'a' }, 'b']), 'a\n\nb');
  });

  it('fences a MarkedString code block and keeps trusted markdown as text', () => {
    assert.equal(hoverMarkdownOf([{ language: 'typescript', value: 'const a = 1;' }]), '```typescript\nconst a = 1;\n```');
    assert.equal(hoverMarkdownOf([{ value: '**bold**', isTrusted: true }]), '**bold**');
  });

  it('answers undefined for empty or malformed hovers', () => {
    assert.equal(hoverMarkdownOf(undefined), undefined);
    assert.equal(hoverMarkdownOf([]), undefined);
    assert.equal(hoverMarkdownOf([{ value: '   ' }]), undefined);
    assert.equal(hoverMarkdownOf([{ nope: 1 } as unknown as { value: string }]), undefined);
    assert.equal(hoverOf(undefined), undefined);
    assert.equal(hoverOf([]), undefined);
    assert.equal(hoverOf({ contents: { value: 'first' } }), 'first');
  });

  it('bounds the result to the hover budget', () => {
    const long = hoverMarkdownOf('x'.repeat(5000));
    assert.equal(long?.length, 600);
    assert.ok(long?.endsWith('…'));
  });

  it('has no language-only answer (nothing is guessed without a file)', () => {
    assert.equal(languageOnlyHover('typescript', 'const a = 1'), undefined);
  });
});

describe('createLspService — seam-injected behaviour', () => {
  let root: string;
  let deps: LspDeps;
  let hoverCalls: Array<{ path: string; line: number; character: number }>;

  before(() => {
    root = mkdtempSync(join(tmpdir(), 'lsp-bridge-'));
    mkdirSync(join(root, 'src'), { recursive: true });
    writeFileSync(join(root, 'src', 'a.ts'), 'export const answer = 42;\nconst broken: number = "x";\n');
    writeFileSync(join(root, 'outside.ts'), 'export const outside = 1;\n');
  });

  after(() => {
    rmSync(root, { recursive: true, force: true });
  });

  const setup = (options: { enabled?: boolean; hover?: unknown } = {}): LspDeps => {
    hoverCalls = [];
    const fileUris = new Map<string, { path: string }>();
    return {
      root: () => root,
      fileUri: (path) => {
        const uri = fileUris.get(path) ?? { path };
        fileUris.set(path, uri);
        return uri;
      },
      executeHover: async (uri, position) => {
        hoverCalls.push({ path: (uri as { path: string }).path, ...position });
        return options.hover;
      },
      getDiagnostics: (uri) => {
        const path = (uri as { path: string }).path;
        if (!path.endsWith('a.ts')) return [];
        return [
          [
            uri,
            [
              { range: { start: { line: 1, character: 24 }, end: { line: 1, character: 27 } }, severity: 0, message: "Type 'string' is not assignable to type 'number'.", source: 'ts' },
              { range: { start: { line: 0, character: 13 }, end: { line: 0, character: 19 } }, severity: 2, message: 'Unused.', source: 'ts' },
            ],
          ],
        ];
      },
      languageIdOf: (uri) => ((uri as { path: string }).path.endsWith('.ts') ? 'typescript' : undefined),
      exists: (path) => path.endsWith('a.ts') || path.endsWith('outside.ts'),
      diagnosticsEnabled: () => options.enabled ?? true,
    };
  };

  it('asks the real hover provider for a file inside the workspace', async () => {
    deps = setup({ hover: [{ contents: { value: 'const answer: 42' } }] });
    const service = createLspService(deps);
    const answer = await service.hover({ requestId: 'h1', path: 'src/a.ts', line: 0, character: 13, text: 'export const answer = 42;' });
    assert.deepEqual(answer, { requestId: 'h1', markdown: 'const answer: 42' });
    assert.deepEqual(hoverCalls, [{ path: join(root, 'src', 'a.ts'), line: 0, character: 13 }]);
  });

  it('never calls the provider for a path outside the workspace, a missing file or no path', async () => {
    deps = setup({ hover: [{ contents: 'should not be used' }] });
    const service = createLspService(deps);
    for (const request of [
      { requestId: 'r1', path: '../../etc/passwd', line: 0, character: 0, text: 'root:x:0' },
      { requestId: 'r2', path: 'src/missing.ts', line: 0, character: 0, text: 'x' },
      { requestId: 'r3', language: 'typescript', line: 0, character: 0, text: 'x' },
    ]) {
      assert.deepEqual(await service.hover(request), { requestId: request.requestId });
    }
    assert.deepEqual(hoverCalls, []);
  });

  it('answers an empty object when the provider throws', async () => {
    deps = setup();
    const service = createLspService(
      { ...deps, executeHover: async () => Promise.reject(new Error('no server')) },
      { log: () => undefined },
    );
    assert.deepEqual(await service.hover({ requestId: 'h2', path: 'src/a.ts', line: 1, character: 1, text: '' }), { requestId: 'h2' });
  });

  it('reports diagnostics for the key the UI sent, capped and mapped', () => {
    deps = setup();
    const service = createLspService(deps);
    const { files } = service.diagnostics({ paths: ['src/a.ts', '../outside.ts', 'src/missing.ts', 7] });
    assert.equal(files.length, 3);
    assert.equal(files[0].path, 'src/a.ts');
    assert.equal(files[0].exists, true);
    assert.equal(files[0].languageId, 'typescript');
    assert.deepEqual(files[0].diagnostics.map((row) => row.severity), ['error', 'info']);
    assert.deepEqual(files[1], { path: '../outside.ts', exists: false, diagnostics: [] });
    assert.deepEqual(files[2], { path: 'src/missing.ts', exists: false, diagnostics: [] });
  });

  it('reports existence but no diagnostics when the setting is off', () => {
    deps = setup({ enabled: false });
    const service = createLspService(deps);
    const { files } = service.diagnostics({ paths: ['src/a.ts'] });
    assert.equal(files[0].exists, true);
    assert.deepEqual(files[0].diagnostics, []);
  });

  it('caps the number of files one request may name', () => {
    deps = setup();
    const service = createLspService(deps);
    const { files } = service.diagnostics({ paths: Array.from({ length: 40 }, (_, index) => `src/f${index}.ts`) });
    assert.equal(files.length, 20);
  });

  it('opens inside the workspace only', async () => {
    deps = setup();
    const opened: Array<[string, number, number]> = [];
    const service = createLspService(deps, { open: async (path, line, character) => (opened.push([path, line, character]), true) });
    assert.equal(await service.openLocation({ path: 'src/a.ts', line: 1, character: 4 }), `${join(root, 'src', 'a.ts')}:2:5`);
    assert.deepEqual(opened, [[join(root, 'src', 'a.ts'), 1, 4]]);
    await assert.rejects(service.openLocation({ path: '../../etc/passwd' }), /not inside the workspace/);
    assert.equal(opened.length, 1);
  });

  it('reports a refusal instead of throwing from diagnostics without a workspace', () => {
    deps = { ...setup(), root: () => undefined };
    const service = createLspService(deps);
    assert.deepEqual(service.diagnostics({ paths: ['src/a.ts'] }), { files: [{ path: 'src/a.ts', exists: false, diagnostics: [] }] });
  });
});
