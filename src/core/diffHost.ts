/**
 * Diff viewing (§6.9, §9.16 "open files in the VS Code diff editor").
 *
 * `open-diff { path }` opens the native diff editor for one changed file. The
 * server's unified patch is the only source the extension has for the
 * *original* content, so it is converted into a virtual document:
 *
 * - `opencode-diff:/<before|after>/<path>` is served from an in-memory map
 *   filled by `DiffDocuments.set(path, patch)`;
 * - the original side is `undefined` for an added file (VS Code then renders
 *   the right side only), the modified side `undefined` for a deleted file.
 *
 * Nothing here touches the real file: the working-tree side is the file on
 * disk (`file:` URI when it still exists).
 */

import { existsSync } from 'node:fs';
import * as vscode from 'vscode';
import type { FileDiffDTO } from '../webview/protocol';

const SCHEME = 'opencode-diff';

export class DiffDocumentProvider implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = SCHEME;
  private readonly contents = new Map<string, string>();
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();

  readonly onDidChange = this.changed.event;

  /** `uri.path` is `/<side>/<workspace-relative path>`. */
  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.contents.get(uri.path) ?? '';
  }

  /** Stores the before/after text of one file and returns their URIs. */
  set(relativePath: string, before: string | undefined, after: string | undefined): { before?: vscode.Uri; after?: vscode.Uri } {
    const result: { before?: vscode.Uri; after?: vscode.Uri } = {};
    for (const [side, text] of [
      ['before', before],
      ['after', after],
    ] as const) {
      if (text === undefined) continue;
      const key = `/${side}/${relativePath}`;
      this.contents.set(key, text);
      const uri = vscode.Uri.from({ scheme: SCHEME, path: key });
      result[side] = uri;
    }
    return result;
  }

  /** Re-parses one open document (after a fresh `diff` message). */
  refresh(path: string): void {
    for (const side of ['before', 'after']) {
      const key = `/${side}/${path}`;
      if (!this.contents.has(key)) continue;
      this.changed.fire(vscode.Uri.from({ scheme: SCHEME, path: key }));
    }
  }

  dispose(): void {
    this.contents.clear();
    this.changed.dispose();
  }
}

/** The file title shown by the diff editor. */
function fileNameOf(path: string): string {
  return path.split('/').pop() ?? path;
}

/**
 * Opens the diff editor of one changed file.
 *
 * The original side is the virtual document built from the patch; the modified
 * side is the real file when it exists on disk (working tree / turn diff), else
 * the virtual "after" document (a deleted file). A file with no patch text
 * falls back to the plain editor.
 *
 * @returns a status line for the output channel.
 */
export async function openDiff(
  provider: Pick<DiffDocumentProvider, 'set'>,
  directory: string,
  entry: { file?: string; path?: string; patch?: string; status?: FileDiffDTO['status'] } | undefined,
  before: string | undefined,
  after: string | undefined,
): Promise<string> {
  const relative = (entry?.file ?? entry?.path ?? '').replace(/^\/+/, '');
  if (relative === '') {
    return 'no file selected';
  }
  const onDisk = vscode.Uri.joinPath(vscode.Uri.file(directory), relative);
  const exists = existsSync(onDisk.fsPath);
  const virtual = provider.set(relative, before, after);
  if (!virtual.before && exists) {
    // No patch (binary, truncated, untracked): the file itself is the answer.
    await vscode.commands.executeCommand('vscode.open', onDisk);
    return `${relative}: opened (no textual diff)`;
  }
  const left = virtual.before ?? vscode.Uri.parse(`${SCHEME}:/empty/${relative}`);
  const right = exists ? onDisk : virtual.after ?? left;
  await vscode.commands.executeCommand('vscode.diff', left, right, `${fileNameOf(relative)} (OpenCode)`);
  return `${relative}: diff opened`;
}
