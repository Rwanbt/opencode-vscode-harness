/**
 * Client-side preferences the desktop keeps in `settings.v3` (docs §6.2, §7.2)
 * and this extension therefore keeps in VS Code storage instead.
 *
 * - **Auto-accept** (`⌘⇧A`, `permissions.autoaccept`): answer permission
 *   requests automatically. The desktop has a default plus a per-project
 *   override; §9.6 asks for the same split — the default is the
 *   `opencode.autoApprove` setting, the per-project override goes to
 *   `workspaceState` under `opencode[<directory>].autoAccept`.
 *
 * Everything here is pure: the caller supplies the stored map and the
 * directory, and writes back what `setAutoAccept` returns.
 */

/** `always` = grant the request, `once` = allow this call, `reject` = deny. */
export type AutoAcceptDecision = 'always' | 'once' | 'reject';

/** `workspaceState` key: a map from location directory to decision. */
export const AUTO_ACCEPT_KEY = 'opencode.autoAcceptByDirectory';

export interface AutoAcceptMap {
  [directory: string]: AutoAcceptDecision;
}

/** Normalises `/a/b/` and `/a/b` to one key (`core/catalog.ts` owns the same rule). */
function directoryKey(directory: string): string {
  const trimmed = directory.replace(/\/+$/, '');
  return trimmed === '' ? '/' : trimmed;
}

/** The map as stored (tolerating an older or hand-edited value). */
export function parseAutoAccept(value: unknown): AutoAcceptMap {
  const map: AutoAcceptMap = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return map;
  }
  for (const [directory, decision] of Object.entries(value as Record<string, unknown>)) {
    if (decision === 'always' || decision === 'once' || decision === 'reject') {
      map[directoryKey(directory)] = decision;
    }
  }
  return map;
}

/** The decision to use in `directory`: the project override, else the default. */
export function autoAcceptFor(map: AutoAcceptMap, directory: string, fallback: AutoAcceptDecision = 'reject'): AutoAcceptDecision {
  return map[directoryKey(directory)] ?? fallback;
}

/** Records (or, with `undefined`, clears) the override of one directory. */
export function setAutoAccept(map: AutoAcceptMap, directory: string, decision: AutoAcceptDecision | undefined): AutoAcceptMap {
  const next: AutoAcceptMap = { ...map };
  if (decision === undefined) {
    delete next[directoryKey(directory)];
  } else {
    next[directoryKey(directory)] = decision;
  }
  return next;
}

/** `⌘⇧A` / `/autoaccept`: cycles reject → once → always → (cleared) reject. */
export function cycleAutoAccept(current: AutoAcceptDecision): AutoAcceptDecision | undefined {
  switch (current) {
    case 'reject':
      return 'once';
    case 'once':
      return 'always';
    default:
      return undefined;
  }
}
