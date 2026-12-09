import { homedir } from 'node:os';

/**
 * Expands a configured executable path: `~` becomes the home directory and a
 * relative path is resolved against the workspace directory (so a settings-sync
 * value works in any checkout).
 */
export function expandPath(value: string, directory: string, home: string = homedir()): string {
  if (value === '~') {
    return home;
  }
  if (value.startsWith('~/')) {
    return `${home}/${value.slice(2)}`;
  }
  if (value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value)) {
    return value;
  }
  return `${directory}/${value}`;
}
