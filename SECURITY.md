# Security policy

OpenCode V2 (`rwanbt.opencode-harness`) is a VS Code extension that drives a
local OpenCode agent server. An agent that can run commands and edit files is a
privileged component, so this document states plainly what the extension does,
what leaves your machine, and how to report a problem.

- **Report a vulnerability privately**: use GitHub's [private vulnerability
  reporting](https://github.com/Rwanbt/opencode-vscode-harness/security/advisories/new)
  on this repository. Please do not open a public issue for an unfixed
  vulnerability, and never paste a token, cookie or pairing code into an issue.
- **Supported versions**: the latest release on the Marketplace / Open VSX.
  Older versions receive fixes only when the issue is trivial.
- **What to include**: extension version, VS Code version, OS, and the smallest
  reproduction you can manage. Redact credentials.

---

## 1. What the extension can do on your machine

| Capability | Detail |
| --- | --- |
| Start a local server | Spawns `opencode serve --hostname 127.0.0.1 --port 0`, bound to **loopback only**. The port is chosen by the OS. |
| Authenticate to that server | A fresh 32-byte random password per spawn, passed through `OPENCODE_PASSWORD`, never logged and never written to settings. |
| Talk to an existing server | The desktop app's background service, discovered from its registration file or by process/port lookup. Its password is read from your own desktop state file. |
| Run agent turns | The agent runs **inside the OpenCode server**, as you. Its file edits and shell commands are governed by OpenCode's own permission model and by the `opencode.autoApprove` setting (default `reject`). |
| Read credentials | Only to show quota/usage cards — see §3. Values are never sent to the webview, logged, or written anywhere. |
| Open a tunnel | Only when *you* press the phone/pairing button, and it is the **OpenCode server** that opens the tunnel, not this extension. See §5. |

## 2. Workspace trust

`capabilities.untrustedWorkspaces.supported` is `false`. The extension does not
activate in an untrusted workspace, because:

- the agent can run arbitrary shell commands and edit files in the workspace;
- it reads credentials from your home directory (§3);
- it can send your code and prompts to model providers.

There is no "restricted mode" that makes any of those safe, so there is no
partial mode to offer. `opencode.serverPassword`, `opencode.binaryPath` and
`opencode.serverUrl` are therefore not settings an untrusted workspace can
influence: nothing runs at all.

Virtual workspaces are unsupported for the same reason: the server needs a real
directory as its working directory.

## 3. Credential handling

**Sources read** (existing files on your machine, never created by this extension):

| File | Used for |
| --- | --- |
| `$XDG_DATA_HOME`/`~/.local/share/opencode/auth.json` (also the macOS location) | which providers you are signed in to |
| `$CODEX_HOME` or `~/.codex/auth.json` | Codex usage |
| `$CLAUDE_CONFIG_DIR` / `~/.claude/.credentials.json` | Claude usage |
| `$DSH_HOME` or `~/.dsh/.credentials.yaml` | DSH usage |
| VS Code `SecretStorage` | provider keys you enter in the UI |
| The desktop service state file | the local server password |

**Rules the code follows** (enforced in `src/core/quota/*` and `src/core/accounts/*`):

1. Credentials are used to sign **outbound requests only**. They are never
   forwarded to the webview, never written to `settings.json`, and never
   included in a quota message.
2. The webview receives *derived numbers* (percentages, reset times) and a
   provider label — see `src/webview/protocol.ts` for the DTO, where every secret
   field is absent by construction.
3. `redactDiagnostic()` (`src/core/accounts/pkce.ts:93`) scrubs `sk-ant-…` JWTs,
   `rt-`/`oc-`/`sk-` tokens, `gh[pousr]_…` tokens and full URLs from anything
   that may reach a message.
4. Errors shown to the user carry the server's own `error.message`, not request
   headers, so an `Authorization` value cannot ride along.

## 4. Network egress — the complete list

Every host the extension can contact. Nothing else is contacted; there is no
telemetry, no analytics, no crash reporting, and no update check.

| Host | When | What is sent | Auth |
| --- | --- | --- | --- |
| `127.0.0.1` / `[::1]` (loopback) | always | the protocol (`/api/…`), prompts, file contents | local server password |
| `auth.openai.com` | you sign in to OpenAI/Codex | OAuth authorize/token/device-code requests | PKCE |
| `chatgpt.com` | you sign in to ChatGPT/Codex | OAuth callback | PKCE |
| `platform.claude.com`, `claude.ai`, `claude.com` | you sign in to Claude, or view Claude quota | OAuth + usage requests | OAuth bearer |
| `api.anthropic.com` | Claude usage | `GET …/api/oauth/usage` | OAuth bearer |
| `api.openai.com` | OpenAI usage | usage request | bearer |
| `opencode.ai` | OpenCode Go quota | `GET https://opencode.ai/inference/go/v1/usage` | account key |
| `openrouter.ai` | OpenRouter quota | `GET /api/v1/key` | bearer |
| `api.moonshot.cn` | Moonshot quota | `GET /v1/users/me/balance` | bearer |
| `api.z.ai` | z.ai quota | usage request | bearer |
| `api.minimax.io` | MiniMax quota | usage request | bearer |
| `api.github.com` | GitHub Copilot quota | `copilot_internal/v2/token`, `copilot_internal/user` | GitHub token |
| *(the model provider the agent uses)* | each agent turn | prompts + context | whatever the OpenCode server holds |
| `opentunnel.xyz` relay | **only** after you turn on remote access | see §5 | tunnel certificate |

The **OpenTunnel relay is not contacted by this extension**. The extension only
flips the OpenCode server's `remote` setting (`opencode service set remote true`)
or reads the address the server advertises; the *server* holds the bridge
WebSocket. Turning remote access off (`remote false`) makes the server stop the
tunnel.

Requests are made with injected `fetch` calls whose target URLs are module-level
constants (see the table above); no URL is assembled from server- or
workspace-supplied data, so a workspace cannot redirect your credentials to a
third host except through the explicit `opencode.serverUrl` setting.

## 5. Remote access (phone pairing) — the highest-risk feature

Enabling "Connect your phone" exposes the agent to the network:

- The server publishes an HTTPS address `https://<route>.<tunnel-id>.opentunnel.xyz`
  through a third-party relay. Anyone who has that URL reaches a server that can
  run commands as you.
- The pairing QR code contains a **single-use code valid for 5 minutes**, not the
  password directly.
- The relay terminates TLS with a certificate it issues; the tunnel is blind-TLS
  forwarded to your machine.

**Recommendations**: turn it off when you are done; never screenshot the QR code
or paste the tunnel URL anywhere; treat the pairing code as a password. Route
values and tunnel ids are machine-specific identifiers — they must never be
committed (see §7), and `docs/tunnel.md` documents the feature with them
redacted.

## 6. Data stored by the extension

| Location | Content | Sensitivity |
| --- | --- | --- |
| VS Code `globalState` | model favourites/recent/visibility; auto-accept preference | low |
| VS Code `workspaceState` | per-workspace preferences | low |
| VS Code `SecretStorage` | provider keys you enter | **secret**, OS keychain |
| `~/.local/share/opencode-harness/` | server working directory, credential *index* (names only, mode `0600`) | low |
| The configured `opencode.serverPassword` | **stored in settings.json in plain text by VS Code** | **secret** — avoid |

There is no database, no cloud sync, and no local HTTP server owned by the
extension.

## 7. Repository and release hygiene

- `scripts/check-no-secrets.mjs` scans the working tree **and the entire git
  history** for provider keys, private keys, JWTs, `Bearer` tokens, literal
  credential assignments, absolute home paths, emails and tunnel routes. CI runs
  it on every push and pull request; a hit fails the build.
- `scripts/verify-package.mjs` asserts the `.vsix` contains only
  `dist/`, `media/`, `package.json`, `README`, `LICENSE` and the four
  user-facing docs, and then scans that payload for secrets. Tests, fixtures,
  logs, artifacts, `.env`, `src/` and these maintainer documents never ship
  (`.vscodeignore` denies everything by default).
- OAuth `client_id` values quoted in `docs/spec-quota-accounts.md` are **public**
  application identifiers (RFC 6749 §2.2) and are already present in the shipped
  bundle and in third-party CLIs; they carry no authority. Tokens are never
  documented with real values.
- `pnpm-lock.yaml` pins every transitive dependency; Dependabot/`pnpm audit`
  should be watched, since the extension bundles no `node_modules` into the VSIX.

## 8. Known limitations

Adversaries worth naming, with what this extension does and does not protect
against. Full detail, with file:line and severity, is in
[`docs/SECURITY-AUDIT.md`](docs/SECURITY-AUDIT.md).

1. **The log is trusted once written.** Server stdout reaching the output
   channel is not redacted, so a hypothetical server banner that printed a
   password would land in a log file users share when filing issues. Reported to
   the source owner; do not attach logs to public issues unread.
2. **`opencode.serverPassword` is plain text in settings.** Prefer the desktop
   service, which supplies its own password.
3. **Remote access is only as safe as the relay and the 5-minute code.** Treat
   the tunnel URL as a credential.
4. **A malicious workspace can influence the agent's prompt**, as with any
   coding agent. Workspace trust is the boundary; the extension adds none.
5. **The extension runs model-generated commands through the OpenCode server.**
   `opencode.autoApprove` defaults to `reject`.
