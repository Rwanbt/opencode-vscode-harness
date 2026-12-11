/**
 * Reads the URL (and password, when the server publishes one) out of an
 * `opencode serve` banner.
 *
 * Every build prints `server listening on http://127.0.0.1:<port>`, but only the
 * builds that generate the password themselves also print
 * `server password <secret>`. Builds that read the password from
 * `OPENCODE_PASSWORD` (2.5.x) stay silent about it, so the password passed in
 * the environment is used instead.
 *
 * Deliberately free of `vscode` imports so it stays unit-testable with plain
 * `node --test`.
 */
export function parseServerBanner(
  output: string,
  fallbackPassword?: string,
): { url: string; password?: string } | undefined {
  const urlMatch = /server listening on\s+(https?:\/\/\S+)/i.exec(output);
  if (!urlMatch) {
    return undefined;
  }
  const passwordMatch = /server password\s+(\S+)/i.exec(output);
  return {
    url: urlMatch[1].replace(/\/+$/, ''),
    password: passwordMatch?.[1] ?? fallbackPassword,
  };
}
