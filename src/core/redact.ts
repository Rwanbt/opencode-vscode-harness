/**
 * Removes credential-shaped text before anything is written to a log, a status
 * message, a stored document or the output channel.
 *
 * The server prints its own password (`server password <pw>`) on stdout for
 * some versions, and child processes may echo tokens; nothing that leaves a
 * process through a diagnostic path may carry one. This module is dependency
 * free so every layer can use it.
 */

type Rule = [RegExp, string];

const RULES: Rule[] = [
  // The server's own banner — the most likely place a password appears.
  [/(server password\s+)\S+/giu, '$1[redacted]'],
  [/\bAuthorization:\s*\S+(?:\s+\S+)?/giu, 'Authorization: [redacted]'],
  [/\bBearer\s+[A-Za-z0-9._~+/=-]+/gu, 'Bearer [redacted]'],
  [/\bsk-ant-[A-Za-z0-9_-]{6,}/gu, '[redacted]'],
  [/\boc_sk_[A-Za-z0-9_-]{6,}/gu, '[redacted]'],
  [/\bsk-[A-Za-z0-9_-]{16,}/gu, '[redacted]'],
  [/\beyJ[A-Za-z0-9_-]{8,}(?:\.[A-Za-z0-9_-]+){1,2}\b/gu, '[redacted]'],
  [/\bgh[pousr]_[A-Za-z0-9]{10,}/gu, '[redacted]'],
  [/\bgithub_pat_[A-Za-z0-9_]{10,}/gu, '[redacted]'],
  [/\bAKIA[0-9A-Z]{12,}/gu, '[redacted]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/gu, '[redacted]'],
  // `password=…`, `token: …`, `api_key = …` and friends.
  [/\b(password|passwd|secret|token|api[_-]?key)(\s*[=:]\s*)\S+/giu, '$1$2[redacted]'],
];

/** Returns `text` with every credential-shaped run replaced by `[redacted]`. */
export function redactSecrets(text: unknown, max = 0): string {
  if (typeof text !== 'string' || text === '') return '';
  let out = text;
  for (const [pattern, replacement] of RULES) {
    out = out.replace(pattern, replacement);
  }
  return max > 0 && out.length > max ? `${out.slice(0, max)}…` : out;
}

/** True when `text` still contains something that looks like a credential. */
export function looksSecret(text: string): boolean {
  return redactSecrets(text) !== text;
}
