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
