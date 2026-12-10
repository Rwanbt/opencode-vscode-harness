/**
 * The minimal filesystem seam both features use.
 *
 * Quota adapters need to read credential files; the account manager needs to
 * read *and* atomically rewrite them. Everything is injected so the unit tests
 * run against an in-memory tree and never touch a real credential file.
 *
 * File contents are never logged by this module.
 */

import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

export interface FileSystemLike {
  /** File contents, or `undefined` when the file is absent/unreadable. */
  read(path: string): Promise<string | undefined>;
  /** Write atomically (`<path>.tmp` + rename), `mode 0o600`, creating parents. */
  writeAtomic(path: string, text: string): Promise<void>;
  /** Remove a file; a missing file is not an error. */
  remove(path: string): Promise<void>;
}

/** The real filesystem, with the credential-safe write rules from the DSH plugins. */
export const nodeFileSystem: FileSystemLike = {
  async read(path) {
    try {
      return await readFile(path, 'utf8');
    } catch {
      return undefined;
    }
  },
  async writeAtomic(path, text) {
    await mkdir(dirname(path), { recursive: true });
    // `.tmp` + rename keeps a torn write from destroying a still-valid grant.
    const temporary = `${path}.tmp`;
    await writeFile(temporary, text, { encoding: 'utf8', mode: 0o600 });
    await rename(temporary, path);
  },
  async remove(path) {
    try {
      await (await import('node:fs/promises')).unlink(path);
    } catch {
      // already gone
    }
  },
};

/** A filesystem backed by a plain map, for tests. */
export class MemoryFileSystem implements FileSystemLike {
  readonly files = new Map<string, string>();
  readonly writes: string[] = [];

  constructor(initial: Record<string, string> = {}) {
    for (const [path, text] of Object.entries(initial)) this.files.set(path, text);
  }

  async read(path: string): Promise<string | undefined> {
    return this.files.get(path);
  }

  async writeAtomic(path: string, text: string): Promise<void> {
    this.writes.push(path);
    this.files.set(path, text);
  }

  async remove(path: string): Promise<void> {
    this.files.delete(path);
  }
}

/** Parse JSON, or `undefined` when the text is absent/invalid. */
export function parseJson(text: string | undefined): unknown {
  if (typeof text !== 'string' || text.trim() === '') return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** JSON document of `text`, or `undefined` when it is not a JSON object. */
export function readJsonObject(text: string | undefined): Record<string, unknown> | undefined {
  const value = parseJson(text);
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}
