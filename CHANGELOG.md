# Changelog

All notable changes to this extension are documented here. Releases are also
published on the [GitHub releases page](https://github.com/Rwanbt/opencode-vscode-harness/releases),
which carries the packaged `.vsix`.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and
the project uses [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.1.3] - 2026-12-11

### Fixed

- Detect a spawned `opencode serve` on Windows. Builds that read the password
  from `OPENCODE_PASSWORD` (2.5.x) print `server listening on <url>` but never
  publish `server password <secret>`, and the port fallback parses `/proc`,
  which does not exist on Windows. The two conditions made every spawn hit the
  30 s startup timeout and surface
  `No OpenCode server available. Install OpenCode Desktop, or set opencode.binaryPath.`
  The banner is now accepted on the URL alone, falling back to the password
  passed in the environment, so a spawned server is ready in under a second.
- Move the banner parsing into the pure `parseServerBanner` helper and cover the
  URL-only, published-password and trailing-slash cases with unit tests.

## [0.1.2] - 2026-12-11

Initial packaged release. See the
[v0.1.2 release notes](https://github.com/Rwanbt/opencode-vscode-harness/releases/tag/v0.1.2).
