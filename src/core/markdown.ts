/**
 * A deliberately small, safe Markdown → HTML renderer for assistant text in the
 * webview.
 *
 * Everything is escaped before any tag is produced, so raw HTML in model output
 * can never execute. Links are restricted to http(s)/mailto, and only a fixed
 * set of block/inline constructs is supported — which is enough for chat
 * answers while staying auditable.
 */

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Escapes code for use inside a `<code>` element. */
export function escapeCode(value: string): string {
  return escapeHtml(value);
}

interface Fence {
  lang: string;
  code: string;
}

/** Splits text into fenced code blocks and plain text segments. */
export function splitFences(markdown: string): Array<{ type: 'text' | 'code'; lang?: string; value: string }> {
  const segments: Array<{ type: 'text' | 'code'; lang?: string; value: string }> = [];
  const lines = markdown.split('\n');
  let textBuffer: string[] = [];
  let fence: Fence | undefined;

  for (const line of lines) {
    const fenceMatch = /^\s*```(\S*)\s*$/.exec(line);
    if (fence) {
      if (fenceMatch) {
        segments.push({ type: 'code', lang: fence.lang, value: fence.code });
        fence = undefined;
      } else {
        fence.code += `${line}\n`;
      }
      continue;
    }
    if (fenceMatch) {
      if (textBuffer.length > 0) {
        segments.push({ type: 'text', value: textBuffer.join('\n') });
        textBuffer = [];
      }
      fence = { lang: fenceMatch[1] ?? '', code: '' };
      continue;
    }
    textBuffer.push(line);
  }

  if (fence) {
    // Unterminated fence: render what we have as code rather than dropping it.
    segments.push({ type: 'code', lang: fence.lang, value: fence.code });
  }
  if (textBuffer.length > 0) {
    segments.push({ type: 'text', value: textBuffer.join('\n') });
  }
  return segments;
}

export function renderMarkdown(markdown: string): string {
  return splitFences(markdown)
    .map((segment) => {
      if (segment.type === 'code') {
        const lang = segment.lang ? ` data-lang="${escapeHtml(segment.lang)}"` : '';
        return `<pre class="code-block"${lang}><code>${escapeCode(segment.value.replace(/\n$/, ''))}</code></pre>`;
      }
      return renderBlocks(segment.value);
    })
    .join('');
}

function renderBlocks(text: string): string {
  const lines = text.split('\n');
  const html: string[] = [];
  let index = 0;
  let list: { ordered: boolean; items: string[] } | undefined;
  let paragraph: string[] = [];

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      html.push(`<p>${renderInline(paragraph.join('\n').trim())}</p>`);
      paragraph = [];
    }
  };
  const flushList = () => {
    if (list) {
      const tag = list.ordered ? 'ol' : 'ul';
      html.push(`<${tag}>${list.items.map((item) => `<li>${renderInline(item)}</li>`).join('')}</${tag}>`);
      list = undefined;
    }
  };

  while (index < lines.length) {
    const line = lines[index];
    const trimmed = line.trim();

    if (trimmed === '') {
      flushParagraph();
      flushList();
      index += 1;
      continue;
    }

    // Table: a header row followed by a separator row.
    if (trimmed.startsWith('|') && index + 1 < lines.length && /^\s*\|?[\s:-]+\|[\s:|-]*$/.test(lines[index + 1])) {
      flushParagraph();
      flushList();
      const header = splitRow(trimmed);
      const rows: string[][] = [];
      index += 2;
      while (index < lines.length && lines[index].trim().startsWith('|')) {
        rows.push(splitRow(lines[index].trim()));
        index += 1;
      }
      const head = header.map((cell) => `<th>${renderInline(cell)}</th>`).join('');
      const body = rows.map((row) => `<tr>${row.map((cell) => `<td>${renderInline(cell)}</td>`).join('')}</tr>`).join('');
      html.push(`<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`);
      continue;
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(trimmed);
    if (heading) {
      flushParagraph();
      flushList();
      const level = Math.min(heading[1].length + 2, 6);
      html.push(`<h${level}>${renderInline(heading[2])}</h${level}>`);
      index += 1;
      continue;
    }

    if (/^([-*_])\s*\1\s*\1[\s-*_]*$/.test(trimmed)) {
      flushParagraph();
      flushList();
      html.push('<hr />');
      index += 1;
      continue;
    }

    const quote = /^&gt;\s?(.*)$/.exec(escapeHtml(trimmed)) ?? /^>\s?(.*)$/.exec(trimmed);
    if (quote) {
      flushParagraph();
      flushList();
      const quoted: string[] = [];
      while (index < lines.length && /^\s*>/.test(lines[index])) {
        quoted.push(lines[index].replace(/^\s*>\s?/, ''));
        index += 1;
      }
      html.push(`<blockquote>${renderBlocks(quoted.join('\n'))}</blockquote>`);
      continue;
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(line);
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (bullet || ordered) {
      flushParagraph();
      const isOrdered = Boolean(ordered);
      if (!list || list.ordered !== isOrdered) {
        flushList();
        list = { ordered: isOrdered, items: [] };
      }
      list.items.push(bullet ? bullet[1] : ordered ? ordered![1] : '');
      index += 1;
      continue;
    }

    flushList();
    paragraph.push(trimmed);
    index += 1;
  }

  flushParagraph();
  flushList();
  return html.join('');
}

function splitRow(row: string): string[] {
  return row
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

/** Inline formatting: code spans, bold, italics, strikethrough and links. */
export function renderInline(text: string): string {
  const codeSpans: string[] = [];
  let working = text.replace(/`([^`\n]+)`/g, (_match, code: string) => {
    codeSpans.push(`<code>${escapeCode(code)}</code>`);
    return `\u0000${codeSpans.length - 1}\u0000`;
  });

  working = escapeHtml(working);

  // Links: [label](url)
  working = working.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, rawUrl: string) => {
    const url = safeUrl(rawUrl);
    if (!url) {
      return label;
    }
    return `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer noopener">${label}</a>`;
  });

  // Bare URLs.
  working = working.replace(/(^|[\s(])(https?:\/\/[^\s<)]+)/g, (match, prefix: string, url: string) => {
    if (match.includes('<a ')) {
      return match;
    }
    return `${prefix}<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer noopener">${escapeHtml(url)}</a>`;
  });

  working = working
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/(^|[^_])_([^_\n]+)_/g, '$1<em>$2</em>')
    .replace(/~~([^~]+)~~/g, '<del>$1</del>');

  working = working.replace(/\u0000(\d+)\u0000/g, (_match, index: string) => codeSpans[Number(index)] ?? '');

  return working.replace(/\n/g, '<br />');
}

/** Only http(s) and mailto links are allowed. */
export function safeUrl(url: string): string | undefined {
  const trimmed = url.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}
