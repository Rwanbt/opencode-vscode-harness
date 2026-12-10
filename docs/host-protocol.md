# Webview ↔ host protocol — OpenCode parity (host side)

Status of the host implementation of `docs/opencode-features.md` §9. Every message below is
declared in [`src/webview/protocol.ts`](../src/webview/protocol.ts) (quotas/accounts in
[`src/webview/protocolQuota.ts`](../src/webview/protocolQuota.ts)) and produced/consumed by
[`src/chatView.ts`](../src/chatView.ts). Nothing here carries a secret: credentials are listed by
`{ id, integrationID, label, type, active }` only, the OpenCode Go key never leaves the host, and no log
line ever includes a key or token.

Gate: every initial-state message is posted **after** `ready`; the host then pushes deltas from the server
event stream (`§9.7`).

---

## 1. Host → webview

### 1.1 Pre-existing (unchanged)

| `type` | Shape |
| --- | --- |
| `state` | `{ state: StateDTO, sessionID? }` |
| `sessions` | `{ sessions: SessionSummary[], current? }` |
| `catalog` | `{ models: ModelOption[], agents: AgentOption[], currentModel?: { providerID, modelID, variant? }, currentAgent?, server?, providers? }` |
| `context-pending` | `{ files: PromptFileAttachment[] }` |
| `connection` | `{ status: 'connecting' \| 'ready' \| 'error', detail? }` |
| `error` | `{ message }` |
| `commands` | `{ commands: Array<{ name, description?, kind?, action?, takesArgs? }> }` — **extended**, see below |
| `providers` | `{ providers: Array<{ id, name, providerIDs, connected, connections, methods }> }` |
| `mention-results` | `{ query, items[] }` |
| `provider-auth` | `{ phase, integrationID, methodID?, url?, instructions?, attemptID?, message? }` |
| `permission` | `{ id, sessionID, tool, action, title, patterns, message?, childSessionID? }` |
| `permission-dismissed` | `{ id }` |

`commands` rows gained `kind: 'server' | 'client'`, `action` (the `core/commands.ts` `ClientAction` or
`HostAction`) and `takesArgs` (`§9.13`). `catalog.currentModel.variant` is the selected effort; the
`catalog.providers[]` rows gained `subscription?: 'claude' | 'codex'` so the UI can merge the Claude/Codex
subscription accounts into the providers panel (they stay available in the unchanged `accounts` message).

### 1.2 Added

```ts
| { type: 'models'; models: ModelOptionDTO[] }
| { type: 'model-prefs'; favorites: ModelRefDTO[]; recent: ModelRefDTO[];
    visibility: Record<'p/m', 'show' | 'hide'>; variants: Record<'p/m', string> }
| { type: 'usage-limits'; info: UsageLimitsDTO | null; readAt: number }
| { type: 'mcp'; servers: Array<{ name: string; status: string; error?: string; tools?: number; integrationID?: string }> }
| { type: 'todos'; sessionID: string; items: Array<{ content: string; status: string }> }
| { type: 'diff'; sessionID: string; files: FileDiffDTO[]; mode?: 'turn' | 'working' }
| { type: 'revert'; sessionID: string; messageID?: string; files?: FileDiffDTO[] }
| { type: 'credentials'; items: Array<{ id: string; integrationID: string; label: string; type: 'key'|'oauth'|'external'|'command'|'env'; active: boolean }>;
    accounts?: Record<string, Array<{ credentialID: string; label: string; active: boolean }>> }   // §10: per-integration account switcher
| { type: 'custom-providers'; providers: Array<{ id: string; name: string; baseURL?: string; models: Array<{ id: string; name: string }> }> }
| { type: 'context-usage'; sessionID: string; usage: { window: { measured, limit, compactionTrigger?, reserve?, lastOutput?, lastReasoning?, model? },
    buckets: Array<{ label: string; tokens: number }>; estimatedTotal?: number;
    cache?: { input?, cacheRead?, cacheWrite? }; compacted?: boolean; compactionCount?: number } }
| { type: 'client-command'; name: string; args: string; action: string }   // §9.13, only for visual client commands
```

`ModelOptionDTO` = `{ providerID, modelID, name, providerName, contextLimit, variants: string[],
free: boolean, latest: boolean, releaseDate: number | null, family: string | null,
inputModalities: string[], cost: Array<{ input, output, cache?: { read, write } }>, speed?: boolean }`.

`UsageLimitsDTO` = `{ workspace?: { id, name?, usageURL? }, go?: { rolling?, weekly?, monthly? } each
{ percent, limited, resetsAt? }, budgets: Array<{ id, limit, spent, scope, per, coverage, models[],
vendors[], inputPriceAtLeast?, picked, shared, resetsAt? }> }` (`resetsAt` in epoch ms; `null` info =
the location is not signed in to an OpenCode Console workspace).

`FileDiffDTO` = `{ file, additions, deletions, status: 'added'|'deleted'|'modified'|'renamed', patch?, more? }`.

Quota messages (unchanged shapes, one addition): `quota` now carries `consoleBudgets?: ConsoleBudget[]`
(`protocolQuota.ts`), and its `opencode-go` card is built from `usage-limits` when the server reports `go`,
else from the Go key of the credential store (§9.2). `accounts` / `account-status` are unchanged.

### 1.3 When each is sent

| Message | Trigger |
| --- | --- |
| `models`, `model-prefs` | after `ready`, every catalog refresh (`provider/model/agent.updated`, `select-model`, `toggle-favorite`, `set-model-visibility`, `set-variant`, connect/disconnect, `reload-config`) |
| `usage-limits` | after `ready`, `open-usage`, `session.step.failed` with `provider.budget-limit`/`provider.model-budget-limit`, `session.execution.succeeded` (throttled 10 s) |
| `mcp` | after `ready`, `list-mcp`, `mcp-toggle`, `mcp-signin`, `reload-config`, `mcp.status.changed` |
| `todos` | after `ready`, session switch, transcript changes, `session.tool.success`, run end |
| `diff` | `refresh-diff`, session switch, run end |
| `revert` | session switch, `session.revert.staged/cleared/committed`, after `revert`/`redo` |
| `credentials` | after `ready`, `credential-*` (including `credential-activate`, §10), `credential.updated/switched`, `integration.updated`, `reload-config` |
| `custom-providers` | after `ready`, `save-custom-provider`, `reload-config` |
| `context-usage` | session switch, `session.execution.succeeded`, `session.compaction.ended` |
| `client-command` | a typed `/name` the client owns and the host does not perform |

---

## 2. Webview → host

### 2.1 Pre-existing (extended)

| `type` | Shape | Change |
| --- | --- | --- |
| `send` | `{ text, parts?, command?, mode?: 'prompt'\|'shell', attachments?: Array<{ name, mime, dataUrl }> }` | `mode` (§9.14) and `attachments` (§9.18) added |
| `select-model` | `{ providerID, modelID, variant? }` | `variant` added (§9.4) |

### 2.2 Added (`WebviewToHostParity`)

| `type` | Shape | Host does |
| --- | --- | --- |
| `toggle-favorite` | `{ providerID, modelID }` | writes `ModelState.favorite` (≤ 50, newest first), re-sends `model-prefs` |
| `set-model-visibility` | `{ models: Array<{ providerID, modelID, visible }> }` | writes `ModelState.user` (`show`/`hide`) |
| `set-variant` | `{ providerID, modelID, variant? }` | writes `ModelState.variant`; applies it to the open session when it is the current model |
| `rename-session` | `{ sessionID, title }` (`''` = regenerate) | `PATCH /api/session/:id { title }` |
| `archive-session` | `{ sessionID, archived }` | `PATCH /api/session/:id { archived }` |
| `delete-session` | `{ sessionID }` | `DELETE /api/session/:id` (children included) |
| `fork-session` | `{ sessionID, before? }` | `POST …/fork { before }`, switches to the fork |
| `compact-session` | `{ sessionID }` | `POST …/compact { delivery: 'steer' }` |
| `revert` | `{ sessionID, messageID, files? }` | interrupt → `POST …/wait` → `POST …/revert/stage { messageID, files }` |
| `redo` | `{ sessionID }` | `POST …/revert/clear` (falls back to `…/revert/commit` on 2.5.1, see §4) |
| `run-shell` | `{ sessionID?, command }` | `POST /api/session/:id/shell { command }` |
| `refresh-diff` | `{ sessionID?, mode? }` | `GET …/diff` (turn) or `GET /api/vcs/diff {mode:'working', untracked:'folders'}` |
| `open-diff` | `{ path, mode? }` | opens `vscode.diff` with the "before" rebuilt from the patch (`opencode-diff:` scheme) |
| `export-session` | `{ sessionID }` | `GET …/export?sanitize=true` → save dialog |
| `list-mcp` | `{}` | `GET /api/mcp` → `mcp` |
| `mcp-toggle` | `{ server, enabled }` | `POST /api/experimental/mcp/:server/connect\|disconnect` → `mcp` |
| `mcp-signin` | `{ server }` | first form-less OAuth method of `Mcp.Server.integrationID`, progress via `provider-auth` |
| `open-usage` | `{}` | refreshes `usage-limits` |
| `reload-config` | `{}` | `POST /api/location/reload` then every catalog message |
| `credential-activate` | `{ id, label? }` | `POST /api/credential/:id/activate`, then `credentials` + `providers`/`catalog` + a fresh `quota` (§10) |
| `credential-rename` | `{ id, label }` | `PATCH /api/credential/:id { label }` |
| `credential-remove` | `{ id, label? }` | `DELETE /api/credential/:id` |
| `save-custom-provider` | `{ id, name, baseURL, apiKey?, models: Array<{ id, name }> }` | edits the user config document (`GET /api/config` → first `document.path`), stores the key through `POST /api/credential` (`custom-<id>`) or the env-secret store, `POST /api/location/reload` |

---

## 3. Storage

| Key | Store | Content |
| --- | --- | --- |
| `opencode.modelState` | `globalState` | `ModelState` — `user[]` (`show`/`hide`, `favorite`), `recent` (≤ 5), `favorite` (≤ 50), `variant` |
| `opencode.autoAcceptByDirectory` | `workspaceState` | `{ [directory]: 'always' \| 'once' \| 'reject' }` (default: `opencode.autoApprove`) |

## 4. Server quirks found live (2.5.1)

- `POST /api/session/:id/revert/clear` (docs §6.5) does **not exist**: the OpenAPI lists `…/revert/stage`,
  `…/revert` and `…/revert/commit`; `…/revert/clear` answers `404` and `…/revert` without a body `400`.
  `clearRevert()` still tries the documented route, then settles the staged revert with `…/revert/commit`.
- `GET /api/vcs/diff` rejects an unknown `untracked` value (`400 Expected Vcs.Untracked`); the client always
  sends `files` or `folders`.
- `GET /api/experimental/usage/limits` is `null` on this machine (no Console sign-in); OpenCode Go windows then
  come from the credential key against `https://opencode.ai/inference/go/v1/usage` (percentages only, no
  `limited`/budgets).

---

## 10. Multiple OpenCode accounts (added)

The desktop credential store can hold **several OpenCode accounts at once** (`GET /api/credential`, one
credential per account; on this machine two, both `integrationID: 'opencode'`, labels `OpenCode` and
`OpenCode 2`). The host renders one quota card per account and lets the model picker switch which account the
server uses. No credential value ever leaves the host: messages carry ids, labels and flags only.

### 10.1 `quota` — one card per account

`QuotaProvider` gained one optional field (`protocolQuota.ts`):

```ts
interface QuotaAccountRef { credentialID: string; label: string; active: boolean }   // active = the key the server uses
interface QuotaProvider { …; account?: QuotaAccountRef }
```

| Card | `id` | Meaning |
| --- | --- | --- |
| Account card (one per credential) | `opencode-go:<credentialID>` (`opencode` integration) or `opencode-go:opencode-go/<credentialID>` (`opencode-go` integration) | That account's own Go windows |
| Legacy card (no account list) | `opencode-go` | Unchanged single card, `account` absent |

- Card `label`: `OpenCode Go · <credential label>`, or `OpenCode Go · ••••<4-char suffix>` when the credential
  has no label; a duplicated label gets its masked suffix appended so two cards never read the same.
- Card source: `GET /api/experimental/usage/limits` → `data.go` for the **active** account when it reports
  windows (it is also the only source of `limited`/`resetsAt`), otherwise each card is measured from **its own**
  credential key against `https://opencode.ai/inference/go/v1/usage` (the pre-existing adapter). An inactive
  account therefore shows its own percentages, not the active account's.
- `message.activeProviderID` / `message.meterPct` follow the **active credential's card** whenever the active
  model belongs to `opencode`/`opencode-go`; every other family keeps its single card and the existing
  `pickQuotaProvider` order.
- `message.consoleBudgets` stays attached to the active account card (a reading for one account never decorates
  another account's card).
- Ordering: active-family cards first, active credential first inside the OpenCode group, then by label.
- All other cards are unchanged.

Confirmed live (server 2.5.1, both cards `status: 'ok'`):

| Card id | Label | `account.active` | rolling | weekly | monthly |
| --- | --- | --- | --- | --- | --- |
| `opencode-go:cred_2098a69da001hptRPzPmI8eWh1` | `OpenCode Go · OpenCode` | `true` | 0 % | 22 % | 11 % |
| `opencode-go:cred_2098ac11b001oGW5bULGzOeCCS` | `OpenCode Go · OpenCode 2` | `false` | 0 % | 7 % | 3 % |

`activeProviderID = opencode-go:cred_2098a69da001hptRPzPmI8eWh1`, `meterPct = 22`.

### 10.2 `credentials` — the account switcher data

```ts
{ type: 'credentials',
  items: CredentialDTO[],                              // unchanged flat list (all integrations)
  accounts?: Record<string, AccountDTO[]> }            // NEW: per integration, active first, then label
type AccountDTO = { credentialID: string; label: string; active: boolean }
```

- `accounts` only contains account-bearing integrations (`opencode`, `opencode-go`) and only `key`/`env`
  credentials (an OAuth grant is a sign-in, not a switchable account). An integration with a single credential
  still appears — the UI decides whether a group needs chips.
- Sent on `ready` and after every `credential-*` request (activate, rename, remove), a `credential.updated` /
  `credential.switched` / `integration.updated` server event, and `reload-config`.
- `items` is unchanged, so the providers panel keeps working; `accounts` is purely additive.

### 10.3 Switching

`credential-activate { id }` (already in `WebviewToHostParity`) now:

1. `POST /api/credential/:id/activate` — makes the server use that key for inference,
2. re-sends `credentials` (+ `providers`), re-sends the catalog messages (`catalog`, `models`, `model-prefs`),
3. drops the collector's cached account keys and **pushes a fresh `quota` immediately** (no 20 s wait), so the
   `account.active` flags, the active card and `meterPct` follow the switch at once.

Verified live against the desktop server: activating `OpenCode 2` flips `active` to that credential in the next
`GET /api/credential`, and activating the first account flips it back.

Unit coverage: `src/core/quota/accounts.test.ts` (card-per-credential mapping, labels/ids, meter follows the
active credential, switch, legacy fallback, error handling, `usage/limits` on the active card).

---

## 11. Connect your phone (tunnel, added)

`tunnel-status` / `tunnel-start` / `tunnel-stop` (webview → host) and `tunnel` (host → webview) reproduce
OpenCode Desktop's *Pair a device* dialog: the server's OpenTunnel remote-access address, a one-time pairing
code, and a locally generated QR code. Full mechanics, findings and live evidence: **[tunnel.md](tunnel.md)**.

```ts
// webview → host
| { type: 'tunnel-status' }      // current state (adopts a tunnel the desktop already turned on)
| { type: 'tunnel-start' }       // enable remote access if needed, wait for the tunnel, mint a code
| { type: 'tunnel-stop' }        // turn remote access off if this view turned it on
// host → webview
| { type: 'tunnel'; status: 'off' | 'starting' | 'on' | 'error'; url?: string; qrSvg?: string;
    qrPayload?: string; expiresAt?: number; message?: string; devices?: Array<{ name: string; connectedAt: number }> }
```

| Message | Trigger |
| --- | --- |
| `tunnel` | after `ready` (read-only `GET /api/info`), `tunnel-start`, `tunnel-stop`, and every automatic pairing-code refresh (5-min codes, refreshed 20 s early) |

`qrPayload` is Desktop's own payload, `{"code","urls":["https://<route>.<tunnel-host>"]}`; `qrSvg` contains
`<svg>`, `<rect>` and `<path>` only. `devices` is always empty: OpenTunnel reports no connected peers. No
secret crosses this boundary — the pairing code is single-use and expires, and the server password is only
handed to the device that redeems it.

---

## 12. Context inspector (added)

The panel behind the context ring (`inspect-context` → `context-inspect`, command
`opencode.inspectContext`): the system prompt **as the model receives it**, the tool definitions in effect,
the conversation with each row's prompt-token cost, and one stacked bar for total context-window occupancy.
Like DSH, the bar's filled length is the used share of the model window. It splits that length among
system prompt, tool definitions and messages using their relative raw token sizes. Without a wire
breakdown, it uses one neutral segment rather than guessing. The granular buckets remain expandable.

```ts
// webview → host
| { type: 'inspect-context'; sessionID?: string }   // default: the open session
// host → webview
| { type: 'context-inspect'; sessionID: string; model?: string; systemPrompt?: string;
    tools: Array<{ name: string; description?: string; source?: 'builtin' | 'mcp' | 'custom'; inputSchema?: string }>;
    messages: Array<{ id: string; role: 'user' | 'assistant' | 'system'; tokens?: number; preview: string }>;
    usage: { tokens?: number; limit?: number;
      breakdown?: { system: number; tools: number; messages: number };
      buckets?: Array<{ label: string; tokens: number; percent?: number }> };
    note?: string }
| { type: 'context-inspect-error'; sessionID?: string }
```

| Message | Trigger |
| --- | --- |
| `context-inspect` | `inspect-context` (context ring hover/click) and the `opencode.inspectContext` command |

### 12.1 Where the data comes from

| Field | Source | Absent when |
| --- | --- | --- |
| `systemPrompt` | `GET /api/experimental/session/:id/context/raw?includePrompt=true` → the `slot: "system"` parts, in wire order, verbatim text, each prefixed by `# <title>` | the server has no raw endpoint → the agent's own prompt (`GET /api/agent` → `Agent.Info.system` + its `instructions.selected`), and `note` says so |
| `tools[]` | the same answer's `slot: "tools"` part: a JSON array of `{ name, description, inputSchema }`; `source` from the part's `ref.source` (`tool/*` → `builtin`, `mcp/*` → `mcp`, `plugin/*`/`custom/*`/`command/*` → `custom`); `inputSchema` is that JSON, ≤ 2000 chars | no raw endpoint → only the names of `context/usage` → `prompt.tools[]`, without schemas (and `note` says so) |
| `model` | the raw answer's `model` (`provider/model`), else the last assistant message's | never (fallback chain); omitted only when nothing reports one |
| `messages[]` | `GET /api/session/:id/message`: `user`, `assistant`, `synthetic`/`system` rows (tool traffic, `idle` and model/agent switches dropped; `synthetic`/`system` are shown as `system`); `tokens` = `tokens.input + tokens.cache.read + tokens.cache.write` of assistant rows | never, unless the transcript cannot be read |
| `usage.tokens/limit` | `GET /api/experimental/session/:id/context/usage?topItems=50` → `window.measured` / `window.limit`; raw `measuredPrompt`, `estimatedTotal` or the last assistant message can supply missing usage | the webview uses the current session/model summary if available; otherwise it does not guess the occupancy |
| `usage.breakdown` | sums sizes of raw parts by `slot` (`system`, `tools`, `messages`), used only to split the bar | no usable raw token sizes |
| `usage.buckets[]` | the same answer's `buckets[]` (`files`, `skills`, `cm_catalog`, `mcp`, `baseline`, `agents_global`, `messages`…), labelled (`Files`, `Skills`, `Tool catalogue`, …), `percent` = share of `limit` (one decimal), biggest first, zero rows dropped | server without buckets |
| `note` | always present with a short account of what answered and what did not (system prompt source, missing endpoints, `estimated` usage, transcript size) | never empty when any fallback was used |

`preview` is one line, whitespace-collapsed, **≤ 120 characters** (ellipsis included); `id` is the server's
message id. Descriptions are ≤ 240 characters, hovers/schemas ≤ 2000. No credential, header or environment
value is ever read by this path, and file content only appears where the prompt itself carries it (the
system prompt and the previews the transcript already holds).

### 12.2 Live evidence (server 2.5.1, test session)

`GET …/context/usage?topItems=3` answered `window {measured: 32465, limit: 1 000 000, compactionTrigger:
850 000, reserve: 150 000, lastOutput: 229}`, `prompt.source: "live"`, 8 system slices and 24 tools;
buckets `files 11 922 · skills 10 502 · cm_catalog 7 519 · mcp 1 089 · baseline 591 · agents_global 407 ·
reasoning 280 · shell 135 · chat 1`. `GET …/context/raw?includePrompt=true` returned 21 parts: 7 `system`
parts (each with `text`: `Base harness prompt` 1 808 chars, `Model identity`, `codemode`, `mcp-guidance`,
`skill-guidance` 42 006 chars, `AGENTS.md`, date, environment), one `tools` part (`"24 tools"`, 23 243
chars) and 13 message parts. The webview never receives those bodies: only the assembled prompt, the tool
definitions and 120-character previews.

## 13. Code blocks: LSP hover, diagnostics and open-at-location (added)

A fenced block of the chat that names a file (`src/core/lspBridge.ts`) is a window onto that file: the
host answers hovers and diagnostics from the **real** language servers and opens the file at a line.

```ts
// webview → host
| { type: 'code-hover'; requestId: string; path?: string; language?: string; line: number; character: number; text?: string }
| { type: 'code-diagnostics'; paths: string[] }
| { type: 'open-location'; path: string; line?: number; character?: number }
// host → webview
| { type: 'code-hover'; requestId: string; markdown?: string }
| { type: 'code-diagnostics'; files: Array<{ path: string; exists: boolean; languageId?: string;
    diagnostics: Array<{ line: number; character: number; endLine?: number;
      severity: 'error' | 'warning' | 'info' | 'hint'; message: string; source?: string }> }> }
```

| Message | What the host does |
| --- | --- |
| `code-hover` | resolves `path` inside the workspace root; when it is an existing file, `vscode.commands.executeCommand('vscode.executeHoverProvider', uri, position)` (the language servers' own hover, as the editor shows it) and stringifies `Hover.contents` (strings and `MarkdownString` joined with a blank line, `MarkedString` code blocks fenced, ≤ 600 chars). Not a workspace file → no hover: the answer carries only `requestId`, and the UI shows nothing (nothing is guessed from the language alone). A throwing provider is logged and answered the same way. |
| `code-diagnostics` | `vscode.languages.getDiagnostics(uri)` from the host's cache (no polling, no server start) → `vscode.DiagnosticSeverity` mapped (`0 error`, `1 warning`, `2 info`, `3 hint`, unknown → `hint`), worst first then by line, **≤ 50 per file**, **≤ 20 paths per request**. `path` is echoed exactly as sent (so a refused or missing block still finds its row); `exists: false` = outside the workspace or no such file. `line`/`character` are 0-based in the file. Gated by `opencode.showDiagnostics` (default `true`): off → `exists`/`languageId` are still reported, diagnostics are empty. |
| `open-location` | resolves the path, opens the document (`workspace.openTextDocument` + `window.showTextDocument`, preview) and selects the position (line clamped to the document, reveal in centre); a `file:` URI inside the workspace is accepted, anything else throws `Refused: … is not inside the workspace` (surfaced as `error`). |

Safety rules (`core/lspBridge.ts`, unit-tested in `core/lspBridge.test.ts`): a path is `resolve`d against
the workspace root — the same directory the OpenCode server works in — and refused unless it stays inside
it, so `../x`, `/etc/passwd`, `~/x`, another scheme (`http:`, `vscode:`, `untitled:`) and a `file:` URI
naming another host never reach a document; the root itself is refused; the sibling directory
`<root>-other` does not count as inside `<root>`. No content of a file is returned — only diagnostics and
hovers, which are what the editor itself displays.

Integration check (`code blocks (LSP): diagnostics, hover and workspace confinement through the bridge`,
`src/integrationSuite.ts`). It writes two probe files into the workspace and asks the bridge for each:

| Step | Expected | Live (VS Code 1.150, TypeScript 6.0.3) |
| --- | --- | --- |
| `code-diagnostics` for `lsp-selftest.ts` | one row, `path` echoed as sent, `exists: true`, `languageId: "typescript"` | ✔ |
| `code-diagnostics` for `../../../etc/passwd` | `exists: false` — refused before any document is opened | ✔ |
| `code-hover` at line 0, column 14 of `lsp-selftest.ts` | the language server's own hover for `answer` | ✔ `"```typescript\n(loading...) const answer: number\n```"` |
| `code-hover` for `../outside.ts` | no `markdown` | ✔ |
| `code-diagnostics` for `lsp-selftest-broken.ts` | diagnostics in the wire shape when the server has some | ⚠ `[]` — see below |

The hover proves the whole path: the request was resolved to `<workspace>/lsp-selftest.ts`, handed to
`vscode.executeHoverProvider`, and the `Hover.contents` `MarkedString` came back stringified.

**The diagnostics half is empty on this machine, and not because of a bug in the bridge:**
`vscode.languages.getDiagnostics(uri)` answers `[]` for the open `typescript` document — measured with a
throwaway probe command after a bounded `vscode.executeDocumentSymbolProvider` barrier confirmed the
TypeScript server had started — and this installation's `tsserver.js`, asked directly over its own IPC
protocol, also answers no semantic diagnostics for the same file, while `ts.createProgram` on it reports
TS2322. This VS Code's TypeScript platform (6.0.3, new `ts`-prefixed diagnostic codes) therefore exposes no
diagnostics in this offline, project-less workspace: the check records the empty collection in its log
instead of pretending it verified anything. The mapping and the cap are covered by unit tests with the VS
Code seam injected (`core/lspBridge.test.ts`).

## 14. Integration check hardening (prompt round-trip)

`prompt round-trip through the extension client streams a reply` used to pass on an empty stream
(`streamed=""` was seen live) because it accepted any transcript containing the token and treated an empty
string as harmless. `opencode._test.probe` now reports `{ sessionID, streamed, messages: [{ type, text,
error? }], ended }` — the streamed deltas, the transcript's text **including assistant `content[]` text
parts** (which the old probe never flattened), assistant errors and whether the run reported its end — and
the check fails when nothing streamed **and** no assistant text exists (an empty reply can never pass),
skips with the provider's error when the run failed for a provider reason, and fails when a non-empty
answer does not contain the token.
