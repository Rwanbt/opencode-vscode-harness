/**
 * ADDED — Language features for the code blocks of the chat (`code-hover`, `code-diagnostics`,
 * `open-location`).
 *
 * A fenced code block that carries a file path is treated as a window onto that file: hovering a line asks
 * the language servers (through VS Code's own hover command), the block is decorated with the file's real
 * diagnostics, and clicking the path opens the file at that line.
 *
 * Everything VS Code-specific is behind `LspDeps`, so the rules that matter — workspace-relative path
 * resolution, the refusal outside the workspace, line/character normalisation, severity mapping and the
 * `MarkdownString`/`Hover` stringification — are unit-testable without an extension host
 * (`src/core/lspBridge.test.ts`).
 *
 * Safety rules (§13 of `docs/host-protocol.md`):
 * - nothing outside the workspace root is read: a path is resolved against the root with
 *   `path.resolve` and refused unless it stays inside it (a `..` cannot escape, a symlink target is not
 *   followed by the resolver, only the literal path is checked);
 * - diagnostics are capped per file (`MAX_DIAGNOSTICS_PER_FILE`, errors first);
 * - no polling: diagnostics are read once per request, from the cache VS Code already keeps;
 * - `file:` URIs from a block are accepted only when they are *inside* the root.
 */
import { isAbsolute, normalize, parse, resolve, sep } from 'node:path';

/** Cap on the diagnostics one file may report. */
export const MAX_DIAGNOSTICS_PER_FILE = 50;
/** Cap on the paths one `code-diagnostics` request may name. */
export const MAX_DIAGNOSTICS_PATHS = 20;
/** Cap on the characters of one hover's markdown. */
export const MAX_HOVER_CHARS = 600;

export type DiagnosticSeverityName = 'error' | 'warning' | 'info' | 'hint';

export interface LocationDiagnostic {
  line: number;
  character: number;
  endLine?: number;
  severity: DiagnosticSeverityName;
  message: string;
  source?: string;
}

export interface FileDiagnostics {
  path: string;
  exists: boolean;
  languageId?: string;
  diagnostics: LocationDiagnostic[];
}

/**
 * `vscode.DiagnosticSeverity` value → name. The enum is `Error = 0, Warning = 1, Information = 2,
 * Hint = 3`; anything unexpected is reported as `hint` rather than dropped.
 */
export function severityName(value: unknown): DiagnosticSeverityName {
  switch (value) {
    case 0:
      return 'error';
    case 1:
      return 'warning';
    case 2:
      return 'info';
    default:
      return 'hint';
  }
}

/**
 * Resolves a path from a code block to an absolute path inside `root`.
 *
 * Accepts `file:` URIs, absolute paths and workspace-relative ones (either separator). Returns `undefined`
 * — refused — for anything that is not inside the workspace: `../x`, `..\\x`, `~/x`, a URL of another
 * scheme, an empty path, or `root` itself (a directory cannot be hovered).
 */
export function resolveInsideWorkspace(root: string, input: string | undefined): string | undefined {
  if (typeof input !== 'string') {
    return undefined;
  }
  const raw = input.trim();
  if (raw === '') {
    return undefined;
  }
  const boundary = normalizePath(resolve(root));
  let candidate: string;
  if (!isAbsolute(raw) && /^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    // Only `file:` URIs are files we may open; anything else (`http:`, `vscode:`, `untitled:`) is refused.
    if (!/^file:/i.test(raw)) {
      return undefined;
    }
    const decoded = fileUriToPath(raw);
    if (decoded === undefined) {
      return undefined;
    }
    candidate = decoded;
  } else if (raw.startsWith('~')) {
    return undefined;
  } else {
    const expanded = stripFragment(raw);
    candidate = isAbsolute(expanded) ? expanded : resolve(root, expanded);
  }
  const normalised = normalizePath(resolve(candidate));
  if (normalised === boundary || !isInside(boundary, normalised)) {
    return undefined;
  }
  return normalised;
}

/** `file:///a/b` → `/a/b`; `undefined` for a URI that is not a local file (a host, a query on a non-file). */
export function fileUriToPath(uri: string): string | undefined {
  const match = /^file:(?:\/\/)?([^/?#]*)([^?#]*)/i.exec(uri);
  if (!match) {
    return undefined;
  }
  const host = match[1] ?? '';
  if (host !== '' && host.toLowerCase() !== 'localhost') {
    return undefined;
  }
  const path = match[2] ?? '';
  // `file:///` is the filesystem root: no file can live there.
  if (path === '' || path === '/') {
    return undefined;
  }
  // A Windows file URI prefixes the drive letter with a URL separator.
  const localPath = process.platform === 'win32' && /^\/[a-z]:\//i.test(path) ? path.slice(1) : path;
  try {
    return decodeURIComponent(localPath);
  } catch {
    return localPath;
  }
}

/** Drops `#L12` / `?line=12` fragments a block may append to a path. */
function stripFragment(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

/** Native separators, with no trailing separator except on a filesystem root. */
export function normalizePath(value: string): string {
  const normalised = normalize(value);
  const root = parse(normalised).root;
  const trimmed = normalised.replace(/[\\/]+$/, '');
  return trimmed.length < root.length ? root : trimmed;
}

/** True when `candidate` is `root` or below it; both are already normalised. */
export function isInside(root: string, candidate: string): boolean {
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return candidate === root || candidate.startsWith(prefix);
}

/** Clamps a position the webview computed from rendered text to a non-negative integer. */
export function clampPosition(line: unknown, character: unknown): { line: number; character: number } {
  return { line: integer(line), character: integer(character) };
}

function integer(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** `vscode.Diagnostic`-shaped input → the wire row. */
export interface RawDiagnostic {
  range: { start: { line: number; character: number }; end: { line: number; character: number } };
  severity?: number;
  message?: string;
  source?: string;
}

/** Marks one file's diagnostics for the wire: capped, errors first, then by position. */
export function diagnosticsOf(raw: readonly RawDiagnostic[] | undefined): LocationDiagnostic[] {
  const rows: Array<LocationDiagnostic & { rank: number }> = [];
  for (const entry of raw ?? []) {
    if (!entry || !entry.range) continue;
    const row: LocationDiagnostic & { rank: number } = {
      line: integer(entry.range.start?.line),
      character: integer(entry.range.start?.character),
      endLine: integer(entry.range.end?.line),
      severity: severityName(entry.severity),
      message: typeof entry.message === 'string' ? entry.message : String(entry.message ?? ''),
      rank: 0,
    };
    if (typeof entry.source === 'string' && entry.source !== '') row.source = entry.source;
    rows.push(row);
  }
  const order: Record<DiagnosticSeverityName, number> = { error: 0, warning: 1, info: 2, hint: 3 };
  rows.sort((left, right) => order[left.severity] - order[right.severity] || left.line - right.line || left.character - right.character);
  return rows.slice(0, MAX_DIAGNOSTICS_PER_FILE).map(({ rank: _rank, ...row }) => row);
}

// ---------------------------------------------------------------------------
// hover stringification

/** What `Hover.contents` can hold, as VS Code reports it (`MarkdownString` or a value with `value`). */
export type HoverContent = string | Array<string | { value: string; isTrusted?: boolean } | { language?: string; value: string }> | undefined;

/**
 * `Hover.contents` → markdown.
 *
 * `MarkdownString` and strings are joined with a blank line; a `MarkedString` code block
 * (`{ language, value }`, no `isTrusted`) becomes a fenced block. The result is bounded to
 * `MAX_HOVER_CHARS` so a giant doc comment cannot flood the webview, and trusted markdown is kept as
 * text (the webview renders hovers as plain text, so nothing is executed).
 */
export function hoverMarkdownOf(contents: HoverContent, limit = MAX_HOVER_CHARS): string | undefined {
  const pieces: string[] = [];
  if (typeof contents === 'string') {
    pieces.push(contents);
  } else if (Array.isArray(contents)) {
    for (const entry of contents) {
      if (typeof entry === 'string') {
        pieces.push(entry);
        continue;
      }
      if (!entry || typeof entry !== 'object' || typeof (entry as { value?: unknown }).value !== 'string') {
        continue;
      }
      const record = entry as { value: string; language?: unknown; isTrusted?: unknown };
      const value = record.value;
      pieces.push(typeof record.language === 'string' && record.language !== '' && record.isTrusted === undefined ? `\`\`\`${record.language}\n${value}\n\`\`\`` : value);
    }
  } else if (contents && typeof contents === 'object') {
    const value = (contents as { value?: unknown }).value;
    if (typeof value === 'string') pieces.push(value);
  }
  const text = pieces
    .map((piece) => piece.trim())
    .filter((piece) => piece !== '')
    .join('\n\n');
  if (text === '') {
    return undefined;
  }
  return text.length <= limit ? text : `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/** `vscode.Hover`-shaped input (or a `Hover[]`) → markdown. */
export function hoverOf(value: unknown): string | undefined {
  const first = Array.isArray(value) ? value[0] : value;
  if (!first || typeof first !== 'object') {
    return undefined;
  }
  const contents = (first as { contents?: HoverContent }).contents;
  return hoverMarkdownOf(contents);
}

/**
 * Last resort when the path is unknown or outside the workspace: a language-only answer. There is no
 * language server for a code block that is not a file, and guessing would be wrong, so this returns
 * nothing — the UI simply shows no hover. Kept as an explicit seam so the behaviour is tested.
 */
export function languageOnlyHover(_language: string | undefined, _text: string | undefined): string | undefined {
  return undefined;
}

// ---------------------------------------------------------------------------
// VS Code seam

/** Everything this module needs from VS Code; `chatView.ts` supplies the real implementation. */
export interface LspDeps {
  /** Workspace root absolute path (the same directory the server works in). */
  root(): string | undefined;
  /** `vscode.Uri.file`. */
  fileUri(path: string): unknown;
  /** `vscode.commands.executeCommand('vscode.executeHoverProvider', uri, position)` → `Hover[]`. */
  executeHover(uri: unknown, position: { line: number; character: number }): Promise<unknown>;
  /** `vscode.languages.getDiagnostics(uri)` → `[uri, Diagnostic[]][]`. */
  getDiagnostics(uri: unknown): Array<[unknown, RawDiagnostic[]]>;
  /** A file's language id, or `undefined` when it does not exist / is not in the index. */
  languageIdOf(uri: unknown): string | undefined;
  /** Does the path exist (a file, not a directory)? */
  exists(path: string): boolean;
  /** Diagnostics are only computed for open/enabled documents (the `opencode.showDiagnostics` gate). */
  diagnosticsEnabled(): boolean;
}

export interface LspService {
  hover(request: { requestId?: string; path?: string; language?: string; line: unknown; character: unknown; text?: string }): Promise<{ requestId?: string; markdown?: string }>;
  diagnostics(request: { paths: unknown }): { files: FileDiagnostics[] };
  /** Opens a file at a position; returns a short status line for the output channel. */
  openLocation(request: { path?: string; line?: unknown; character?: unknown }): Promise<string>;
  /** The workspace root as last seen (for tests). */
  readonly root: string | undefined;
}

/** Builds the service from the seam. */
export function createLspService(deps: LspDeps, options: { log?: (line: string) => void; open?: (path: string, line: number, character: number) => Promise<boolean> } = {}): LspService {
  const log = options.log ?? (() => undefined);
  const root = (): string | undefined => deps.root();

  const service: LspService = {
    get root() {
      return root();
    },

    async hover(request) {
      const answer: { requestId?: string; markdown?: string } = {};
      if (typeof request?.requestId === 'string') answer.requestId = request.requestId;
      const position = clampPosition(request?.line, request?.character);
      const base = root();
      const file = base === undefined ? undefined : resolveInsideWorkspace(base, request?.path);
      if (file !== undefined && deps.exists(file)) {
        try {
          const uri = deps.fileUri(file);
          const hovers = await deps.executeHover(uri, position);
          const markdown = hoverOf(hovers);
          if (markdown !== undefined) return { ...answer, markdown };
        } catch (error) {
          log(`[lsp] hover failed for ${file}:${position.line + 1}:${position.character + 1}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const fallback = languageOnlyHover(request?.language, request?.text);
      return fallback === undefined ? answer : { ...answer, markdown: fallback };
    },

    diagnostics(request) {
      const base = root();
      const requested = Array.isArray(request?.paths) ? request.paths.filter((entry): entry is string => typeof entry === 'string') : [];
      const enabled = deps.diagnosticsEnabled();
      const files: FileDiagnostics[] = [];
      for (const raw of requested.slice(0, MAX_DIAGNOSTICS_PATHS)) {
        const file = base === undefined ? undefined : resolveInsideWorkspace(base, raw);
        // The answer is keyed by what the webview sent, so the block finds its row even when refused.
        const row: FileDiagnostics = { path: raw, exists: false, diagnostics: [] };
        if (file !== undefined && deps.exists(file)) {
          row.exists = true;
          const uri = deps.fileUri(file);
          const languageId = deps.languageIdOf(uri);
          if (languageId !== undefined) row.languageId = languageId;
          if (enabled) {
            const entries = deps.getDiagnostics(uri);
            const own = entries.find(([candidate]) => candidate === uri)?.[1] ?? entries[0]?.[1] ?? [];
            row.diagnostics = diagnosticsOf(own);
          }
        }
        files.push(row);
      }
      return { files };
    },

    async openLocation(request) {
      const base = root();
      const file = base === undefined ? undefined : resolveInsideWorkspace(base, request?.path);
      if (file === undefined) {
        throw new Error(`Refused: ${String(request?.path)} is not inside the workspace.`);
      }
      const position = clampPosition(request?.line, request?.character);
      if (options.open) {
        const opened = await options.open(file, position.line, position.character);
        if (!opened) {
          throw new Error(`Could not open ${file} at ${position.line + 1}:${position.character + 1}.`);
        }
      }
      return `${file}:${position.line + 1}:${position.character + 1}`;
    },
  };
  return service;
}
