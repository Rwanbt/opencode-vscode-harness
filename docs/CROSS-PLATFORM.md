# Cross-platform checklist

Status: audited on Linux on 2026-12-10. The build matrix targets Node 24 and the
pnpm version in `package.json`. Older CI runs stopped during pnpm setup; Windows
and macOS behavior remains unverified. A matrix build does not test the installed
extension or OpenCode Desktop on either of those platforms.

Legend: ✅ verified here · 🟡 fixed, needs a run on that OS · ❌ defect, owner action needed · ⚪ not applicable.

This document intentionally does **not** ship inside the `.vsix` (see
`.vscodeignore`); it is a maintainer checklist.

---

## 1. How to run the matrix

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run test:unit                     # node --test over dist-test/**/*.test.cjs
pnpm run build:prod
pnpm run package
node scripts/verify-package.mjs        # payload allow-list + secret scan of the payload
node scripts/check-no-secrets.mjs      # working tree
node scripts/check-no-secrets.mjs --git# full history
```

`pnpm run test:integration` needs a real VS Code Electron window. It **skips**
(exit 0, `::notice::` in Actions) where that is impossible, and only fails when
`OPENCODE_REQUIRE_INTEGRATION=1` is set:

| Environment | Result |
| --- | --- |
| Linux + `DISPLAY` (or an Xvfb/xvfb-run it starts) | runs |
| Linux, no `DISPLAY`, no `Xvfb`/`xvfb-run` | **skips**, exit 0 |
| Windows | **skips**, exit 0 |
| macOS runner | runs only if a VS Code Electron build resolves; otherwise **skips**, exit 0 |
| `OPENCODE_SKIP_INTEGRATION=1` | **skips**, exit 0 |
| any of the above + `OPENCODE_REQUIRE_INTEGRATION=1` | **fails**, exit 1 |

Verified on this Linux box (no `Xvfb`, `DISPLAY` unset):

```
$ env -u DISPLAY node test-runner/runTests.mjs
[runTests] SKIP: no DISPLAY and no xvfb (apt install xvfb) — headless Linux without a virtual display
$ echo $?  → 0

$ env -u DISPLAY OPENCODE_REQUIRE_INTEGRATION=1 node test-runner/runTests.mjs
[runTests] SKIP: no DISPLAY and no xvfb …
[runTests] OPENCODE_REQUIRE_INTEGRATION=1 and the environment cannot run the suite: …
$ echo $?  → 1
```

---

## 2. Paths the extension touches

| Concern | Linux | macOS | Windows | Status |
| --- | --- | --- | --- | --- |
| User config root | `$XDG_CONFIG_HOME` or `~/.config` | same (XDG honoured) | should be `%APPDATA%` | ❌ `configHome()` at `src/core/desktopDiscovery.ts:65-67` never reads `%APPDATA%`, so on Windows it looks in `C:\Users\<u>\.config\ai.opencode.desktop` |
| User state root | `$XDG_STATE_HOME` or `~/.local/state` | same | `%LOCALAPPDATA%` | ❌ same function, `stateHome()` `:62-64` |
| Server scratch dir | `$XDG_DATA_HOME` or `~/.local/share/opencode-harness/server` | same | `%LOCALAPPDATA%` | ❌ `spawnDirectory()` at `src/core/processScan.ts:28` falls back to `join(root.HOME, …)` and ignores `USERPROFILE`/`LOCALAPPDATA`; `process.env.HOME` is unset on Windows |
| Desktop data dir | `~/.config/ai.opencode.desktop` | `~/Library/Application Support/ai.opencode.desktop` | `%APPDATA%\ai.opencode.desktop` | ❌ inherits `configHome()`; macOS/Windows locations not implemented |
| Electron user data (`ExtensionHost`) | — | — | — | ⚪ only read on Linux |
| `~` expansion in settings | ✅ `expandPath()` `src/core/paths.ts:8` | ✅ | ✅ (expands for `~` only; `%VAR%` not expanded) | 🟡 document that `%APPDATA%` is not expanded in `opencode.binaryPath` |
| `/opt`, `/usr/local/bin`, `~/.local/bin` candidates | ✅ | partially (`/Applications`) | `%LOCALAPPDATA%\OpenCode\OpenCode.exe` only | 🟡 `desktopAppCandidates() `src/core/desktopDiscovery.ts:377-390`: fine as a candidate list (every entry is `existsSync`-guarded), but the list is Linux-weighted |

## 3. Process discovery

| Concern | Detail | Status |
| --- | --- | --- |
| `/proc/<pid>` scan | `listServerProcesses()` `src/core/desktopDiscovery.ts:269`, `listeningPids()` `:316`, `listeningPortOf()` `src/core/processScan.ts:36` read `/proc/net/tcp{,6}` and `/proc/<pid>/fd`. | 🟡 Reads are individually `try/catch`-guarded and degrade to "not found", so nothing throws on Windows — but **no discovery happens at all** there. `serverManager.ts:220` then falls through to spawning its own server. Acceptable fallback; flagged so it is not mistaken for support. |
| Process name match | `isServiceProcess()` `src/core/desktopDiscovery.ts:297` does `argv[0].split('/').pop()` | ❌ on Windows `argv[0]` is `C:\…\opencode-cli.exe`, so the basename keeps backslashes and never matches. Fix: split on `/[\\/]/` and strip a trailing `.exe`. |
| No `/proc` read outside a guarded block | `grep -n "/proc" src/core/*.ts` → `processScan.ts:38,54,61,81`, `desktopDiscovery.ts:269,316` | ✅ every `readFileSync`/`readdirSync`/`readlinkSync` on `/proc` is individually wrapped in `try`/`catch` that returns `undefined`/`[]`, so on win32 the discovery step quietly finds nothing instead of throwing. Verified by reading each call site. |

## 4. Launching `opencode` / the server

| Concern | Detail | Status |
| --- | --- | --- |
| `opencode` on PATH | `serverCommandCandidates()` `src/core/serverManager.ts:308` pushes bare `'opencode'` | ❌ `spawn('opencode')` on Windows does **not** go through `.cmd` resolution: npm's global bin is `opencode.cmd`, and `spawn` without `shell: true` fails with `ENOENT`. Fix: resolve `opencode`, then `opencode.cmd`, `opencode.exe`, `opencode.bat` using `PATHEXT`, and spawn `shell: true` only for `.cmd`/`.bat`. |
| Desktop CLI filename | `findDesktopClis()` `src/core/desktopDiscovery.ts:231` joins `'opencode-cli'` | ❌ on Windows the file is `opencode-cli.exe`; the `statSync` misses it. Fix: try `opencode-cli`, `opencode-cli.exe`. |
| `spawn` cwd | `serverProcessCwd()` `src/core/serverManager.ts:83` | 🟡 falls back to `homedir()`, which is correct on all platforms ✅; the failure mode is `spawnDirectory()` §2. |
| Shell usage | `grep -rn "sh -c"` in `src/` → none | ✅ the extension never shells out; only the test runner did (fixed, §7) |
| `PATH`/`PATHEXT` lookup helper | `test-runner/runTests.mjs` `which()` | 🟡 fixed: no `sh -c`; `PATHEXT`-aware on Windows |
| `readlink -f` | `test-runner/runTests.mjs` | 🟡 fixed: POSIX-only, now guarded by `process.platform !== 'win32'` |
| `chmod` / file modes | `grep -rn "chmod\|0o600\|0o700" src --include=*.ts` → `src/core/providers.ts:109-110` only | ✅ no `fs.chmod` call anywhere; the two hits are `mkdirSync(…, { mode: 0o700 })` and `writeFileSync(…, { mode: 0o600 })` for the credential index. Node ignores `mode` on Windows (relying on the default user-only ACL), so this is a no-op there rather than an error. Correct on POSIX. |
| Hardcoded `/home/`, `~/` in `src/` | `grep -rn "/home/" src --include=*.ts` → only `/home/u` and `/home/me` in `*.test.ts` (fixture HOMEs) | ✅ no production paths are hardcoded |

## 5. Shell-script and tool assumptions in `package.json`

| Script | Change | Status |
| --- | --- | --- |
| `clean` | was `rm -rf dist out dist-test *.vsix` — `rm` does not exist in PowerShell/cmd | 🟡 now a Node one-liner |
| `build`, `build:prod`, `watch`, `typecheck`, `test:unit` | pure Node | ✅ verified here |
| `package` | `vsce package` — no shell operators | ✅ verified here |
| `test:integration` | §1 skip contract | 🟡 |
| `check:secrets` / `verify:package` | new, pure Node | ✅ verified here |

## 6. Endianness / case sensitivity / line endings

- Paths are compared with `path.join`/`path.resolve` only; no string `'/'` concatenation was found outside `/proc` parsing. ✅
- No assumption that the filesystem is case-insensitive, and none that it is. ✅
- Nothing compares path strings to decide identity except `serviceStateCandidates` (a `Set` de-dupe, exact-match) — harmless. ✅
- Git: `core.autocrlf` is not constrained; sources are committed with LF, and the scanner normalises CRLF when splitting lines. ✅

## 7. Test runner

| Item | Finding | Status |
| --- | --- | --- |
| `which()` via `sh -c` | fails on Windows (`sh` absent) | 🟡 fixed (§4) |
| `execFileSync('sleep', …)` | not an executable on Windows | 🟡 fixed: in-process wait |
| `readlink -f` | GNU/BSD only | 🟡 fixed: guarded |
| `/tmp/.X11-unix` socket | Linux-only | 🟡 built with `join`, only reached on Linux |
| no display | used to `throw` → exit 1 | 🟡 fixed: skip, exit 0 |
| Windows | the runner drives a POSIX VS Code install layout | 🟡 skips by design |

## 8. Things that must be done by the code owner (not my files)

These are in files this change was not allowed to touch. Each is a real defect
on at least one platform; none is a security hole.

1. `src/core/desktopDiscovery.ts:62-67` — `stateHome()`/`configHome()` should honour
   `%APPDATA%`/`%LOCALAPPDATA%` on win32 and `~/Library/Application Support` on darwin.
2. `src/core/desktopDiscovery.ts:231` — try `opencode-cli.exe`.
3. `src/core/desktopDiscovery.ts:297` — split executable names on `[\\/]`, strip `.exe`.
4. `src/core/processScan.ts:28` — `spawnDirectory()` should use `LOCALAPPDATA` on win32.
5. `src/core/serverManager.ts:308` — `PATHEXT`-aware resolution of the `opencode` CLI,
   and `shell: true` for `.cmd`/`.bat` candidates only.

Recommended test that pins all five: a unit test that calls each function with a
fabricated `env` object (`{ APPDATA: 'C:\\Users\\u\\AppData\\Roaming' }`) and asserts
the joined path, mirroring the existing `spawnDirectory({ XDG_DATA_HOME: … })`
tests in `src/core/serverManager.test.ts:7-9`.
