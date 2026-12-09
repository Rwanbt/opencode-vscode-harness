import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { escapeHtml, renderInline, renderMarkdown, safeUrl, splitFences } from './markdown';

describe('markdown renderer', () => {
  it('escapes HTML so model output cannot inject markup', () => {
    const html = renderMarkdown('<script>alert(1)</script>');
    assert.doesNotMatch(html, /<script>/);
    assert.match(html, /&lt;script&gt;/);
  });

  it('escapes attribute-breaking characters in code blocks', () => {
    const html = renderMarkdown('```html\n<img src=x onerror="alert(1)">\n```');
    assert.doesNotMatch(html, /<img/);
    assert.match(html, /&lt;img src=x onerror=&quot;alert\(1\)&quot;&gt;/);
  });

  it('renders paragraphs, headings and lists', () => {
    const html = renderMarkdown('# Title\n\nSome **bold** text.\n\n- one\n- two\n\n1. first\n2. second');
    assert.match(html, /<h3>Title<\/h3>/);
    assert.match(html, /<strong>bold<\/strong>/);
    assert.match(html, /<ul><li>one<\/li><li>two<\/li><\/ul>/);
    assert.match(html, /<ol><li>first<\/li><li>second<\/li><\/ol>/);
  });

  it('renders inline code without interpreting its content', () => {
    const html = renderInline('use `a < b` here');
    assert.match(html, /<code>a &lt; b<\/code>/);
    assert.doesNotMatch(html, /\*<\/code>/);
  });

  it('keeps asterisks inside code spans', () => {
    const html = renderInline('`**not bold**`');
    assert.match(html, /<code>\*\*not bold\*\*<\/code>/);
    assert.doesNotMatch(html, /<strong>/);
  });

  it('only allows http(s) and mailto links', () => {
    assert.equal(safeUrl('https://example.com'), 'https://example.com');
    assert.equal(safeUrl('mailto:a@b.c'), 'mailto:a@b.c');
    assert.equal(safeUrl('javascript:alert(1)'), undefined);
    assert.equal(safeUrl('file:///etc/passwd'), undefined);
    const html = renderInline('[click](javascript:alert(1))');
    assert.doesNotMatch(html, /javascript:/);
    assert.match(html, /click/);
  });

  it('adds rel and target to links', () => {
    const html = renderInline('[docs](https://opencode.ai)');
    assert.match(html, /href="https:\/\/opencode\.ai"/);
    assert.match(html, /rel="noreferrer noopener"/);
  });

  it('splits fenced code from prose', () => {
    const segments = splitFences('intro\n```ts\nconst a = 1;\n```\noutro');
    assert.equal(segments.length, 3);
    assert.equal(segments[1].type, 'code');
    assert.equal(segments[1].lang, 'ts');
    assert.equal(segments[1].value, 'const a = 1;\n');
  });

  it('renders an unterminated fence rather than dropping text', () => {
    const html = renderMarkdown('```\npartial');
    assert.match(html, /<pre class="code-block"><code>partial<\/code><\/pre>/);
  });

  it('renders tables', () => {
    const html = renderMarkdown('| a | b |\n| --- | --- |\n| 1 | 2 |');
    assert.match(html, /<table><thead><tr><th>a<\/th><th>b<\/th><\/tr><\/thead>/);
    assert.match(html, /<td>1<\/td>/);
  });

  it('renders blockquotes', () => {
    const html = renderMarkdown('> quoted');
    assert.match(html, /<blockquote><p>quoted<\/p><\/blockquote>/);
  });

  it('escapes the five HTML-significant characters', () => {
    assert.equal(escapeHtml(`<>&"'`), '&lt;&gt;&amp;&quot;&#39;');
  });

  it('renders a tool-output sized payload quickly', () => {
    const big = 'line of output with `code` and **bold**\n'.repeat(2000);
    const started = Date.now();
    const html = renderMarkdown(big);
    assert.ok(html.length > 1000);
    assert.ok(Date.now() - started < 3000, 'renderer should stay responsive on large outputs');
  });
});
