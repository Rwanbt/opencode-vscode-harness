# OpenCode Desktop v2 (2.5.1) — exhaustive user-facing feature inventory

Purpose: list every user-facing feature of the OpenCode Desktop app that a VS Code webview panel should
expose, with the exact server API each one uses, where its state lives, and whether this extension has it.

Status: reference inventory. Read-only analysis; the only file written is this document.

---

## 0. Sources, method, and how to reproduce

| Source | Path | What it gave |
| --- | --- | --- |
| Desktop renderer bundle | `/tmp/ocd/x/out/renderer/assets/*.js` (+ `.css`, `*.js.map`) | The app. The `.js.map` files carry **full original TypeScript in `sourcesContent`**, so the analysis below quotes real source, not minified names. |
| Live server | `opencode-cli serve --hostname 127.0.0.1 --port 47555` (v2.5.1), in `~/.local/share/opencode-harness/server` | `GET /openapi.json` (171 paths, 571 KB), plus live payloads for every endpoint quoted below. |
| This repo | `src/webview/protocol.ts`, `src/webview/protocolQuota.ts`, `src/chatView.ts`, `src/core/**` | Current implementation status. |

**Extracting the desktop sources** (repeatable):

```bash
cd /tmp/ocd/x/out/renderer/assets
python3 - <<'PY'
import json, glob, os
root = "/tmp/ocsrc"
for f in glob.glob("*.map"):
    try: d = json.load(open(f))
    except Exception: continue
    for i, src in enumerate(d.get("sources") or []):
        content = (d.get("sourcesContent") or [])[i:i+1]
        if not content or not content[0] or "/node_modules" in src or src.startswith("node_modules"): continue
        p = os.path.normpath(src.replace("../../../../", ""))
        dest = os.path.join(root, "_ext", p.lstrip("./").replace("..", "_")) if p.startswith("..") else os.path.join(root, p)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        open(dest, "w").write(content[0])
PY
# 2333 first-party files under /tmp/ocsrc/{app,ui,session-ui,gui-plugins,client,protocol,schema,util}/
```

**Running the server** (extension auth = HTTP Basic, user `opencode`, password from `OPENCODE_PASSWORD`):

```bash
cd ~/.local/share/opencode-harness/server
env -u ELECTRON_RUN_AS_NODE OPENCODE_PASSWORD=x \
  ~/.config/ai.opencode.desktop/cli/2.5.1-x64/opencode-cli serve --hostname 127.0.0.1 --port 47555
curl -s -u opencode:x http://127.0.0.1:47555/api/info          # {"version":"2.5.1","paths":{"tmp":...},...}
curl -s -u opencode:x -o /tmp/openapi.json http://127.0.0.1:47555/openapi.json
```

This matches `src/core/opencodeClient.ts` (`BASIC_USER = 'opencode'`, `authorization: Basic base64(opencode:<password>)`)
and `src/core/serverManager.ts` (spawns with `OPENCODE_PASSWORD=<random>`, `ELECTRON_*` stripped from the env).
Every JSON call is location-scoped: `?location[directory]=<abs path>`; responses are `{ location, data }`.

**Wire conventions used throughout:**

- Errors: `{ _tag, message, ... }` with the HTTP status (`400 InvalidRequest`, `401 Unauthorized`,
  `404 *NotFound`, `409 *Busy/Conflict`, `503 ServiceUnavailable`).
- Events: `GET /api/event` (SSE); each event is `{ id, type, created, location, data }`. The desktop data layer
  dispatches on `type` (`client/src/solid/data.ts`). ~100 event types are enumerable from the OpenAPI `types`
  query enum (`session.*`, `permission.*`, `credential.*`, `mcp.status.changed`, `form.*`, `pty.*`, `shell.*`, …).
- Prompts: `POST /api/session/:id/prompt { text, files?, agents?, skills?, metadata?, delivery?, resume?, id? }` —
  returns `{ data: Session.Inbox.User }` **when queued**, not when the agent finishes.

---

## 1. Application shell (what the panel has to mirror)

Settings pages (`app/src/settings/pages.ts`): **General, Appearance, Notifications, Shortcuts, Projects,
Workspaces, Providers, Models, Roles (agents), Secrets, Extensions, Servers, Experimental, About**.

Shell chrome: title bar with tabs, a left session sidebar (inbox / home / projects), a right **review panel**
(`#review-panel`, plugin-hosted side region: review, files, terminal, browser…), a bottom panel, a command
palette, and the composer (prompt editor with `@` mentions, `/` commands, model chip, agent chip, todo pill,
background-activity pill, queue panel).

Persistence for everything desktop-local is one localStorage store, **`opencode.global.dat`**, holding one JSON
value per key (`app/src/runtime/persistence/storage.ts`):

| key | content |
| --- | --- |
| `opencode.global.dat:model` | `ModelState` — see §2.5 |
| `opencode.global.dat:settings.v3` | settings (general, permissions, keybinds, …) |
| `opencode.global.dat:language` | UI language |
| `opencode.global.dat:review-panel-v2` | side-panel tabs |
| `opencode.global.dat:<serverScope>:<key>` | per-server values (tabs, drafts, `session:<id>:<key>`, `workspace:<key>`) |
| `opencode-theme-id`, `opencode-color-scheme`, `opencode-theme-css-*` | theme (preloaded by an inline script in `index.html`) |

Server-side state (shared with the TUI) lives in config documents (`GET /api/config`, highest precedence last),
the credential store (`/api/credential`), and the session database. **The split matters for us**: anything the
desktop keeps in localStorage must be re-implemented in the extension (workspaceState / globalState / SecretStorage);
anything it keeps on the server comes for free.

---

## 2. Model picker

### 2.1 Where it is and how it opens

- Launched from the composer's model chip, `⌘'` (`model.choose`, `mod+'`), `/model`, the command palette, or the
  "experimental favorite-models menu" (`settings.general.modelPresets !== "off"`) which replaces the dialog with
  a preset menu (`app/src/composer/commands.tsx`, `app/src/providers/models/preset-menu.tsx`, 1384 lines).
- `DialogSelectModel` (`app/src/providers/models/select-dialog.tsx`, 1360 lines) — a search dialog with
  collapsed/expanded provider sections and a **variants flyout** pinned beside the highlighted row
  (`select-dialog-machine.ts`: 100 ms open delay, 300 ms "safe triangle" aim, 300 ms warm window, 100 ms
  keyboard delay, 160 px flyout).

### 2.2 Layout and grouping

Section order (`picker-sections.ts: pickerSections`):

1. **Favorites** (only while not searching) — models are *removed* from their provider group.
2. **Recent** (only while not searching) — same removal; favorites win over recent.
3. One section **per provider**, ordered by `popularProviders` first (`app/src/providers/catalog/order.ts`):
   `opencode-go, opencode, google-ai-plan, openai, anthropic, claude-agent, github-copilot, google, openrouter,
   vercel`, then by provider name.
4. **Free** — OpenCode's free models pulled into their own group, always last
   (`isFreeModel` = `provider.id === "opencode" && cost.input === 0`).

Within a section the models are sorted by name; the free split keeps its own collapsed state
(`FREE_GROUP_KEY = "free:opencode"`). While **searching**, favorites/recent disappear and every section expands.

### 2.3 Search

`matchesModelSearch(query, [name, id, provider.name])` (`search.ts`): lowercase, every non-letter/number run
becomes a space, then substring match on the normalized string **and** on a space-stripped variant
(`gpt-5.5` matches `gpt55`).

### 2.4 Row content and the variants flyout ("reasoning effort")

- Row = model name (with `(latest)` stripped and a `latest` badge), provider icon, a usage label
  ("$X left" / "reached", §7), the free/promotion badge.
- The flyout (`menuOptions`) is: **Default**, then every **variant** of the model, then a separator and
  **Favorite / Unfavorite** (`⌘F` toggles the favorite of the highlighted row).
- Variants are the model's *reasoning efforts / thinking levels*: `GET /api/model` returns
  `Model.Info.variants: [{ id, settings?, headers?, body? }]` (schema `schema/src/model.ts`). Live example:

  ```json
  { "id": "muse-ember-1.1-free", "providerID": "opencode-go",
    "variants": [ {"id":"minimal","settings":{"reasoningEffort":"minimal","reasoningSummary":"auto","include":["reasoning.encrypted_content"]}},
                  {"id":"low"},{"id":"medium"},{"id":"high"},{"id":"xhigh"},{"id":"max"} ] }
  ```

  Clients do not interpret the settings; they present the variant ids. The preset menu orders them by
  `EFFORT_ORDER = ["none","thinking","minimal","low","medium","high","xhigh","max"]` then alphabetically
  (`presets.ts: effortScale`), and `⌘⇧D` (`model.variant.cycle`) steps one level (`cycleModelVariant`).
  "Default" means no variant; the server also records `"default"` as a sentinel (`variant.ts: normalizeVariant`).

### 2.5 State: what is server-side, what is desktop-local

**Per-session selection (server):**

- `POST /api/session/:id/model { model: { id, providerID, variant? } }` — 204. `Model.Ref` accepts
  `"provider/model#variant"` parsing in the SDK.
- `POST /api/session/:id/agent { agent }` — 204.
- The composer only sends one when it differs from the session's current values (`submit.ts: applySelection`),
  settles a staged revert first (`POST .../revert/commit`), and echoes arrive as `session.model.selected` /
  `session.agent.selected`.
- `Session.Info` carries `agent`, `model`, `revert`, `permissions` and is updated by those events.

**Global picker preferences (desktop localStorage `opencode.global.dat:model`, schema `ModelState` in
`app/src/runtime/server/persistence.ts`):**

```ts
{ user:     [{ providerID, modelID, visibility: "show"|"hide", favorite? }],
  recent:   [{ providerID, modelID }],      // RECENT_LIMIT = 5, newest first, unique
  favorite: [{ providerID, modelID }],      // newest first
  variant:  { "providerID/modelID": string | undefined },  // "default" sentinel allowed
  speed:    { "providerID/modelID": string | undefined } }
```

**Visibility rule** (`models.tsx: visible`) — the "manage models" semantics:

1. an explicit `user[].visibility` wins (`show` or `hide`);
2. else `show` if the model is the **newest of its family per provider**
   (`latestModels`: group by `provider`, then by `family + isFree`, keep the greatest `release_date`; models
   released > 6 months ago drop out, using `sixMonths = 6*30.436875` days);
3. else `show` if it is **free** (`isFreeModel`);
4. else `show` if `release_date` is missing/unparseable.

Per-agent model defaults are **server config**, not localStorage: settings › Roles writes
`PATCH /api/experimental/config { agents: { <id>: { model: "provider/model#variant" | null } } }`
(`settings/roles/agent-models.ts`), and reads them back from `GET /api/config` → `Config.Entry[]`
(`type: "document"`, `info.agents[id].model`). `Agent.Info.model` / `Agent.Info.variant` on `GET /api/agent`
give the effective per-agent model.

### 2.6 "Manage models" panel

`DialogManageModels` (`manage.tsx`) — a search dialog listing *all* models grouped by provider with a switch per
model and a tri-state switch per provider (`setProviderVisibility` writes `show`/`hide` for every model of that
provider with the same free/non-free class). Same `visible()` rule; writes `ModelState.user`. Opened from the
picker footer ("Manage models") and from Settings › Models (`settings/models/models.tsx`).

### 2.7 Model sizes / speeds

`Model.Info.experimental.speed = { base, id, faster }` marks a model that is another model served fast/slower
(e.g. `gpt-5.5-fast`). The picker hides such rows (`models.tsx: listed`) and exposes them as a **speed**
submenu; `⌥F` / `/fast` toggles fast, `/speed` cycles (`cycleModelSpeed`). Price multiple is computed from
`cost.input`. This is orthogonal to variants.

### 2.8 Status in this extension

| Item | Status |
| --- | --- |
| Flat model list from `GET /api/model`, group by provider name, select | **done** (`refreshCatalog`, `ModelOption`, `catalog.providers`) but flat — no sections/collapse |
| Search | **missing** |
| Favorites / recents | **missing** (no `ModelState` equivalent; `opencode.model` is a single global string) |
| Newest-per-family + free visibility | **missing** |
| Manage models panel | **missing** |
| Variants / reasoning effort | **missing** end-to-end: `types.ts ModelInfo` has no `variants`, `setSessionModel` sends `{ model: { id, providerID } }` only |
| Per-agent model | **partial**: `POST /api/session/:id/agent` is sent (`selectAgent`), but no per-agent model config UI |
| Speeds | **missing** |

---

## 3. Providers / integrations panel

### 3.1 UI

`SettingsProviders` (`app/src/settings/providers/providers.tsx`, 26 KB) has three sections:

1. **Connected** — one row per *active provider* from `GET /api/provider`, with a **source tag** derived from the
   integration (`source()`): `env` (env var connection), `api` (key credential), `account` (OAuth credential),
   `config` (integration known but no connection), `custom` (fallback). Rows carry: icon, name, account name,
   model count, the Go meter (§7) on the OpenCode Go row, a "Manage accounts" menu (activate / rename / remove),
   and **Disconnect**.
   > Desktop normalization sets `source: "custom"` for *every* provider coming from `GET /api/provider`
   > (`global-sync/utils.ts: normalizeProviderList`), so in practice the tag reads the integration first.
2. **Popular** — the ten `popularProviders` that can be connected (`GET /api/integration` filtered), each with a
   **Connect** button; `opencode` and `opencode-go` get a "Recommended" badge; rows carry notes
   (`dialog.provider.<id>.note`). "View all" opens the full connect dialog.
3. **Connect dialog** (`DialogConnectProvider`, `providers/connect/dialog.tsx` + `controller.ts`): a two-pane
   searchable list of all integrations → method picker → per-method step.

Connect methods come from `Integration.Info.methods` (`schema/src/integration.ts`, OpenAPI
`Integration.Method` union):

| method | UI step | API |
| --- | --- | --- |
| `key` | secret input (+ optional `form` fields) | `POST /api/integration/:id/connect/key { key, answer?, label? }` |
| `oauth` | open browser at returned URL, poll every 1 s (500 ms for Console/command); optional paste field | `POST …/connect/oauth { methodID, answer?, label? }` → `{ attemptID, url, instructions? }`; `GET …/connect/oauth/:attemptID` (poll); `POST …/connect/oauth/:attemptID/complete { code }` (paste); `DELETE …/connect/oauth/:attemptID` (cancel) |
| `command` | runs the integration's CLI, streams output, polls every 500 ms | `POST …/connect/command { methodID }` → `{ attemptID, command, ... }`; `GET …/connect/command/:attemptID`; `DELETE …` |
| `external` | a form (e.g. AWS profile) | `POST …/connect/external { methodID, answer }` |
| `env` | read-only hint (env var names) | — |

Form steps are driven by `Form.Fields` (`Integration.*Method.form`): `string` (with `pattern`, `placeholder`,
`options[]`, `custom` → "type your own answer"), `number`, `integer`, `boolean`, `multiselect`, `external`
(a URL the user must open, e.g. a browser device flow). Answers are `Record<fieldKey, string|number|boolean|string[]>`
and are sent as `answer` to the connect endpoint.

**Disconnect** (`providers.tsx`): `GET /api/integration/:id` → take `connections.filter(type === "credential")`
→ `DELETE /api/credential/:credentialID` for each. Integrations that have no credential connection cannot be
disconnected (only `env`/`config` sourced). Console sign-out removes every provider the Console sign-in brought.

**Accounts** (`settings/providers/account-actions.ts`): activate a credential (`POST /api/credential/:id/activate`),
rename (`PATCH /api/credential/:id { label }`), remove. The picker also exposes an account switcher in the
OpenCode section header (`picker-sections.ts: signInAccounts`) — OAuth accounts only, API keys stay in Settings.

### 3.2 Custom provider / API (OpenAI-compatible base URL)

There is **no dedicated "custom provider" form** in v2.5.1. What exists:

- `opencode.jsonc`-level config: `Config.Provider.Info` (`schema/src/config/provider.ts`) =
  `{ canonical?, name?, env?, package?, compatibility?, settings?, headers?, body?, identity?, models? }` where a
  model config is `{ modelID?, name?, family?, releaseDate?, package?, settings?, headers?, body?,
  capabilities? ({ input, output, tools, reasoning { supported, toggle, effort[], budget } }), variants?,
  cost?, limit?, disabled? }`. A local OpenAI-compatible endpoint is `{"type":"local", "url": ...}`-style
  provider packages plus `settings.baseURL` (live example: the `local`/`local-qwen4`/`bonsai-local` providers in
  this machine's `GET /api/provider` all use `@opencode/ai/providers/openai-compatible` with
  `settings: { baseURL }`).
- Panel-facing read paths: `GET /api/config` (the documents and their `info.providers`), `GET /api/provider`,
  `GET /api/provider/:id`.
- Writes: the only config write endpoint is `PATCH /api/experimental/config` and it accepts just
  `{ shell?, agents? { <id>: { model } }, experimental? { mcp_apps, env_secrets } }` (`Config.Patch`) — it
  **cannot** add a provider. `PUT /api/experimental/mcp/:server { config }` is the only "add at runtime" route.
- Consequence for us: a "Custom provider" UI must edit `opencode.json`/`opencode.jsonc` on disk (find it via
  `GET /api/config` entries' `path`), then `POST /api/location/reload`.
- The only *runtime* provider-ish additions are: `/connect` (integrations), `/secret` (env secrets, §6.7), and
  MCP servers (`PUT /api/experimental/mcp/:server`).

### 3.3 Status in this extension

**done / partial**: `core/providers.ts` implements the catalog + `key`/`oauth`/`command`/`external`/`env`
connect flow and disconnect-by-credential-removal (`refreshProviders`, `connect-provider`, `set-api-key`,
`provider-oauth-code`, `disconnect-provider`); `providers` message carries `methods: AuthMethodOption[]`.
**Missing**: per-integration account list (activate/rename/remove — `POST /api/credential/:id/activate`,
`PATCH /api/credential/:id`, `DELETE`), the Connected/Popular split with source tags, the "Recommended" badge and
notes, env-var hint rows, a **custom provider** editor, and the Console/OpenCode-Go special rows.

---

## 4. Slash commands

Two families. **Server commands** are whatever `GET /api/command` returns for the location (built-ins such as
`init`, `review`, `automation`, plus user commands from `~/.config/opencode/commands/*.md` and
`.opencode/commands/*.md`); they are *prompts* and run through `POST /api/session/:id/command { name, text, files?,
agents?, skills?, delivery? }` → 204. **Client commands** exist only in the client and are dispatched locally
(`command-source` = palette | keybind | slash). The composer merges both (`composer/model.ts: slashCommands`);
`parseClientSlashCommand` sends to the server only when the typed slash names a non-argument server command.

Full client-side list (id, slash, keybind, action and the API it calls):

| Command (id / slash) | Keybind | What it does | API |
| --- | --- | --- | --- |
| `session.new` `/new` | — | new session | `POST /api/session` |
| `session.undo` `/undo` | — | rewind to the previous user message + restore its prompt in the composer | `POST …/interrupt`, `POST /api/experimental/session/:id/wait`, `POST …/revert/stage { messageID }` (see §6.5) |
| `session.redo` `/redo` | — | un-revert everything | `POST …/revert/clear` |
| `session.compact` `/compact` | — | summarize to shrink context | `POST …/compact { id?, delivery? }` (steers by default; emits `session.compaction.*`) |
| `session.fork` `/fork` | — | fork dialog: full or "from before message N" | `POST …/fork { before? }` |
| `session.export` `/export` | — | export transcript JSON to disk | `GET …/session/:id`, `GET …/message?limit=200&order=asc&cursor=…` (all pages) — or server-side `GET /api/experimental/session/:id/export?sanitize=` |
| `session.rename` `/rename` (arguments) | `ctrl+r` | set title; empty title = regenerate | `PATCH /api/session/:id { title }` |
| `session.title.generate` | — | AI title from conversation | `PATCH /api/session/:id { title: "" }` and the server re-titles |
| `session.delete` | — | delete session (confirm) | `DELETE /api/session/:id` |
| `session.archive` / `unarchive` | — | archive toggle | `PATCH /api/session/:id { archived: true\|false }` |
| `session.copyID`, `project.copyID` | — | clipboard | — |
| `session.jumpToMessage` | `⌘⌥G` | search sent prompts | client |
| `message.previous` / `next` | `⌘⌥[` / `⌘⌥]` | scroll to previous/next user message | client |
| `session.background` | `ctrl+b` | move blocking tools to background | `POST /api/session/:id/background` |
| `session.location.cycle` | `⌘⌥L` | pick worktree | `GET /api/worktree?projectID=` |
| `file.open` `/open` | — | file palette | `GET /api/fs/find` |
| `context.addSelection` | `⌘⇧L` | add editor selection to the prompt | client |
| `review.toggle` | `⌘⇧R` | open review panel | `GET /api/session/:id/diff`, `GET /api/vcs/diff` |
| `bottom.toggle`, `input.focus` | `⌘J`, `ctrl+L` | panels | client |
| `mcp.toggle` `/mcp` | `⌘;` | MCP dialog (§5) | `GET /api/mcp`, `POST /api/experimental/mcp/:name/connect|disconnect` |
| `permissions.autoaccept` | `⌘⇧A` | toggle auto-accept (project-scoped) | localStorage only (§6.2) |
| `model.choose` `/model` | `⌘'` | model dialog | §2 |
| `model.variant.cycle` | `⌘⇧D` | next reasoning effort | `POST /api/session/:id/model` with `variant` |
| `model.speed.cycle` `/speed`, `model.speed.fast` `/fast` | — | speeds | same endpoint |
| `agent.cycle` `/agent`, `agent.cycle.reverse` | `⌘.` / `⌘⇧.` | next/previous primary agent | `POST /api/session/:id/agent` |
| `usage.view` `/usage` | — | usage dialog (§7) | `GET /api/experimental/usage/limits` |
| `provider.connect` `/connect` | — | connect dialog (§3) | `/api/integration/**` |
| `secret.set` `/secret <NAME>` | — | set an env secret for shell commands | `PUT /api/experimental/secret` (feature-flagged `env_secrets`) |
| `config.reload` `/reload` | — | reload config/agents/commands/MCP | `POST /api/location/reload` |
| `command.palette` `/commands` etc. | `⌘K ⌘⇧P` (chord) | palette | client |
| plugin commands | — | `PUT /api/plugin/**`, `POST /api/rpc/:rpcID/:method` for plugin-run actions | — |

Deliberately **absent from the desktop client** (they are TUI-only): `/init`, `/review`, `/share`, `/themes`,
`/models`, `/agents`, `/editor`, `/help`, `/exit`, `/sessions`. `/init` and `/review` only work if the server's
command list actually contains them — on this machine `GET /api/command` does not, so typing `/review` is sent as
a normal prompt (`chatView.send` sends unknown slashes as text; the desktop does the same).

**Shell mode (`!`)**: typing `!` as the first character switches the composer to shell mode
(`composer/suggestions/machine.ts`: `mode: "shell"` + `draft.setText: ""`, mono font, model chip disabled);
Enter posts `POST /api/session/:id/shell { id?, command }` (`composer/submit.ts: sendShell`). `⌘!`/"Toggle shell
mode" does the same. There is no `/shell` slash command.

### 4.1 Status in this extension

**done**: `GET /api/command` → `commands` message; known server commands go to `POST …/command`; unknown ones go
to `…/prompt` (`chatView.send`, `parseSlashCommand`).
**missing**: every client-side command above (new/compact/fork/export/undo/redo/rename/delete/archive,
`/mcp`, `/connect` is present only as a panel message, `/usage`, `/secret`, `/reload`, `/agent` cycling,
variant/speed cycles, shell mode `!` → `POST …/shell`).

---

## 5. MCP servers

- **List**: `GET /api/mcp?location[directory]` → `{ data: Mcp.Server[] }`,
  `Mcp.Server = { name, status: {status: "connected"|"pending"|"disabled"|"failed"|"needs_auth", error?},
  title?, integrationID? }` (`schema/src/mcp.ts`). Live: `browse`, `obsidian`, `obsidian-ostravon`, `rea` — all
  `connected`. Status changes stream as `mcp.status.changed`; resources as `mcp.resources.changed`.
- **Enable / disable** (`providers/connect/mcp.tsx`): the switch calls, in order,
  `POST /api/experimental/mcp/:server/disconnect` (disable — removes tools at runtime until reconnected) or
  `POST /api/experimental/mcp/:server/connect` (enable); it reads the server back from `GET /api/mcp` and, when
  `status.status === "needs_auth"` and `integrationID` is set, starts OAuth:
  `GET /api/integration/:integrationID` → first `oauth` method **without a form** →
  `POST /api/integration/:integrationID/connect/oauth { methodID }` → open URL → poll
  `GET …/connect/oauth/:attemptID`. Servers with an interactive form are refused with "requires an interactive
  authentication form" (the TUI does the same).
- **Add / remove at runtime**: `PUT /api/experimental/mcp/:server { config }` (Mcp.ServerConfig:
  `local { command[], cwd?, environment?, disabled?, timeout?, protocol?, codemode?, pool? }` or
  `remote { url, headers?, oauth? {client_id, client_secret, scope, callback_port, redirect_uri,
  auth_server_metadata_url} | false, identity?, disabled?, timeout?, protocol?, pool? }`),
  `DELETE /api/experimental/mcp/:server`.
- **Resources**: `GET /api/mcp/resource`. MCP Apps (tool UIs) use `/api/experimental/mcp/:server/app/call`
  and `/app/resource`.
- UI: the `/mcp` dialog (`⌘;`) is a fuzzy-searchable list with a status dot per server, per-row switches, an error
  detail view, and a "Sign in" action for `needs_auth` rows; Settings › Extensions shows the same servers.
  Disabled servers exist only as `disabled: true` in config — the runtime list then reports `disabled`.

**Status in this extension: missing entirely** (no `mcp` module, no message types; `GET /api/mcp` never called).

---

## 6. Sessions

### 6.1 List / open / new / delete / archive

`GET /api/session?limit&order=asc|desc&search&parentID&id&archived&directory&project&subpath&cursor`
→ `{ data: Session.Info[], cursor }` (title search is case-insensitive, `%`/`_` are wildcards). Session list
UI groups root sessions by project; subagent sessions are reached from their parent. Create:
`POST /api/session { id?, parentID?, title?, agent?, model?, location? }`. Delete: `DELETE /api/session/:id`
(also deletes child sessions). Archive: `PATCH /api/session/:id { archived }`.

### 6.2 Permissions, modes, auto-accept

- A permission request is `Permission.Request` created by the server; pending ones come from
  `GET /api/permission/request` (location) / `GET /api/session/:id/permission`, events `permission.asked` /
  `permission.replied`, and are answered with
  `POST /api/session/:id/permission/:requestID/reply { decision: "once"|"always"|"reject", message? }`.
- Rules live on the agent (`Agent.Info.permissions: { action, resource, effect: "allow"|"deny"|"ask" }[]`,
  last match wins, `resource` is a glob) and can be overridden per session (`Session.Info.permissions`,
  `PATCH /api/session/:id { permissions }`). Saved "always" decisions are first-class:
  `GET /api/permission/saved?projectID`, `PATCH /api/permission/saved/:id { action?, resource? }`,
  `DELETE /api/permission/saved/:id`.
- **Auto-accept** in the desktop is a *client* preference, not a server setting: `settings.permissions` in
  `settings.v3` with a default and per-project overrides; `⌘⇧A` toggles it for the current project
  (`use-session-commands.tsx: toggleAutoAccept`). It makes the client answer `once`/`always` automatically.

### 6.3 Rename, regenerate title

`PATCH /api/session/:id { title }`. Renaming to `""` asks the server to regenerate the title from the
conversation. Title editing is inline in the session header and available from `/rename` and `ctrl+r`.

### 6.4 Fork

`POST /api/session/:id/fork { before?: messageID }` → new `Session.Info` (child with `fork: { sessionID,
boundary }`). The dialog offers "Full session" (no `before`) or "from before message N" (the message picker);

per-message "Fork from here" in the transcript uses the same call. After a fork the client navigates to the new
session and, for a partial fork, restores the prompt into the composer.

### 6.5 Undo / redo (revert) and rewind

Server model (`schema/src/session-revert.ts`): `Session.Info.revert = { messageID, snapshot?, files?: FileDiff.Info[] }`
is the *staged* revert boundary; events `session.revert.staged|cleared|committed`.

- **Rewind to message M** (`session.revert.to`): `POST …/interrupt`, `POST /api/experimental/session/:id/wait`
  (staging on a busy session 409s), then `POST /api/session/:id/revert/stage { messageID: M }`
  (optional `files: false` to leave the working tree alone). The transcript hides everything at/after the boundary,
  the message's prompt is restored into the composer, and a toast offers **Undo** — which stages the previous
  boundary again (`POST …/revert/stage { messageID: priorReverted }`) or, with none, `POST …/revert/clear`.
- **Commit** the staged revert (discard the hidden messages): `POST /api/session/:id/revert/commit`.
  Sending any prompt while a revert is staged commits it first.
- **Redo**: `POST /api/session/:id/revert/clear` restores all reverted messages at once and leaves the composer
  untouched ("Like the TUI, redo restores every reverted message at once").
- `/undo` = rewind one user message back; `/redo` = `revert/clear`. Per-message menu: "Revert to here" on any user
  message, "Undo" on the newest. Stop-after-interrupt takes an unanswered prompt back with
  `POST …/revert/stage { messageID, files: false }` + `POST …/revert/commit`.

### 6.6 Compaction and context

`POST /api/session/:id/compact { id?, delivery? }` queues a summary (steers by default). Progress:
`session.compaction.started|delta|ended|failed`. Context: `GET /api/session/:id/context` (active messages after
the last compaction), `GET /api/experimental/session/:id/context/usage`
(`SessionContextUsage.Info`: `window {measured, limit, compactionTrigger, reserve, lastOutput, lastReasoning,
model}`, per-bucket breakdown `codemode|files|shell|agents|media|compaction|notices|skills|agents_global|
agents_local|mcp|cm_catalog|baseline|reasoning|chat`, cache stats), and `GET /api/experimental/session/:id/context/raw`.
The composer shows a context meter from the last assistant step's tokens (`client/src/solid/usage.ts:
lastAssistantWithUsage` — latest assistant message with tokens after the last completed compaction and before
the revert boundary).

### 6.7 Attachments (images, files, drag & drop, paste)

From `app/src/composer/attachments/*`:

- The prompt carries `files: PromptInput.FileAttachment[] = { uri, source?, name?, description?, mention? }`.
  `uri` is a `file:` URL on the server (optionally `?start=N&end=M`), a `data:` URL, or a `media:` ref. Cap 20 MB.
- **Native media** (png/jpeg/gif/webp, and pdf when the model declares `capabilities.input` pdf) up to 20 MB are
  sent **inline** as `data:` URLs (blob refs stored in the draft).
- Everything else (text, binary, oversized media) is sent as a **path**: when the server shares the filesystem
  (local server), the absolute path (`file:` URL); otherwise the file is uploaded with
  `POST /api/experimental/fs/write { location, path: "<tmp>/uploads/<uuid>/<name>", payload }` (binary body,
  `GET /api/info` → `paths.tmp`) and the returned `data.path` is attached. Drag & drop, paste (clipboard image),
  and the file picker all funnel here; text files dropped become `@path` mentions instead.
- Quoting editor text adds a `source: { type: "file", path, start, end }` attachment.

### 6.8 Todo list

No server endpoint: `todowrite` is a tool call, and the list is **the input of the latest completed `todowrite`
tool call before the revert boundary** (`app/src/session/composer/todos.ts: sessionTodos`) — i.e. derivable from
`GET /api/session/:id/message` (`assistant.content[].type === "tool" && name === "todowrite" && state.status ===
"completed"` → `state.input.todos: [{content, status: pending|in_progress|completed|cancelled}]`). UI: a capsule
in the composer lane reading "N of M todos done", opening a popover with the full list.

### 6.9 Diff / review and file changes

- **Per-turn diffs**: `GET /api/session/:id/diff?from?&to?` → `FileDiff.Info[] { file, patch, additions,
  deletions, status: added|deleted|modified, more? }` (first snapshot of the turn vs the last, or vs the working
  copy while running). The review panel's "Session" mode uses this.
- **Working tree**: `GET /api/vcs/diff?mode=working|branch|committed&base?&context?&untracked=files|folders`,
  `GET /api/vcs/status` (`Vcs.FileStatus[]`), `GET /api/vcs` (provider + branch), `GET /api/vcs/base`
  (`{ name, ref, source }`), `GET /api/vcs/branch?search&limit`, `POST /api/vcs/init`. Live on this repo:
  `vcs` → `{provider:"git", branch:{current:"main", default:"main"}}`, `vcs/base` → `origin/main`.
- The review panel is a side panel with tabs **Review | Files | …** (`review.toggle`, `⌘⇧R`); the review tab lists
  changed files with additions/deletions and renders unified patches (`@pierre/diffs`). The session details view
  shows a "changes" row from `vcs.diff{mode:"working"}`.

### 6.10 Sharing

No share API exists in 2.5.1 (`/share` was a TUI v1 command; there is no `/share` or `/unshare` route in the 201
OpenAPI paths). The closest is **export**: `GET /api/experimental/session/:id/export?sanitize=true|false` →
`SessionTransfer.Data { info, messages }`, or client-side assembly from `session.get` + paged `message.list`
(the desktop's `/export` does the latter and saves via the native save dialog).

### 6.11 Other session features a panel may want

`POST /api/session/:id/synthetic { text, description? }` (a note in the transcript), `POST
/api/session/:id/interrupt`, `GET /api/session/:id/inbox` + `DELETE … /inbox/:inboxID` (withdraw a queued
prompt) + `PATCH … /inbox/:inboxID`, `POST /api/session/:id/move { directory, delivery }`,
`POST /api/experimental/session/:id/skill { id, resume? }`, `POST /api/session/:id/view { idle }` (telemetry
for inbox), `GET /api/experimental/session/:id/log`, `POST /api/experimental/session/import`,
`GET /api/experimental/session/stats`, forms (`GET/POST /api/session/:id/form`, `…/:formID/reply` — the
`ask`/`question` tool), and the "move follow-up to queue / steer" delivery toggle (`delivery: "queue"|"steer"`
on prompt/command/compact).

### 6.12 Status in this extension

| Item | Status |
| --- | --- |
| list / create / delete sessions | list+create+delete exist in `core/opencodeClient.ts` (`listSessions`, `createSession`, `deleteSession`); the view only lists and switches (`sessions` message) |
| rename / regenerate title | **missing** (`PATCH /api/session/:id`) |
| fork | **missing** |
| archive | **missing** |
| undo / redo (revert) | **missing** (no revert calls; `SessionInfo` type has no `revert`) |
| compaction | **missing** (`POST …/compact` never called; no context usage) |
| attachments (images, pdf, drag&drop, paste) | **partial**: editor-selection → `pendingContext` files, `buildAttachments` produces `{uri,name,mention}`; no inline 20 MB media, no blob upload via `fs/write`, no clipboard paste |
| shell mode `!` | **missing** |
| todo list | **missing** |
| diff / review | **missing** (no `session.diff` / `vcs.diff` calls) |
| export | **missing** |
| permissions (ask/reply) | **done** (`permission`/`permission-reply`, `respondPermission`, sync of pending) |
| auto-accept setting | **missing** |
| `@` mentions (files/agents) | **done** (`mentions.ts`, `GET /api/fs/find`, `GET /api/agent`) |
| subagent child sessions | **partial** (`childSessionID` on tool cards, `listChildSessions`) |

---

## 7. Agents and settings

### 7.1 Agents

`GET /api/agent` → `Agent.Info[]`: `{ id, name, model?, request { settings, headers, body }, system?,
instructions?, description?, mode: "primary"|"subagent"|"all", hidden, color?, steps?, permissions }`.
Live: 15 agents — `build, plan, auto` (primary), `general, explore, anti-debt, oxydian-*` (subagent),
`compaction, title, summary, cloud-lean` (primary + `hidden: true`).

UI: the composer's agent chip cycles primary, non-hidden agents (`⌘.` / `⌘⇧.` / `/agent`); subagents are
@-mentionable; Settings › Roles lists the default model **and a model per subagent** (§2.5).

Switch: `POST /api/session/:id/agent { agent }` (204). Attach by mention:
`agents: [{ name, mention }]` in the prompt body.

### 7.2 Settings worth exposing

| Setting | Scope | Storage | API |
| --- | --- | --- | --- |
| default model / per-agent & per-subagent model | server | config doc | `PATCH /api/experimental/config { agents }`, read `GET /api/config` |
| agent variants (effort) | server | config `agents.<id>.model` as `"p/m#variant"` | same |
| MCP servers | server | config `mcp` | `/api/mcp`, `PUT/DELETE /api/experimental/mcp/:srv` |
| env secrets | server | secret store | `GET/PUT/DELETE /api/experimental/secret` (flag `env_secrets`) |
| default shell | server | config `shell` | `GET /api/config/shell`, `PATCH /api/experimental/config { shell }` |
| auto-accept permissions | desktop | `settings.v3.permissions` (+ per-project) | — |
| follow-up behavior (queue vs steer) | desktop | settings | affects `delivery` on prompt |
| model presets menu on/off | desktop | `settings.v3.general.modelPresets` ("off"\|"group") | — |
| show custom agents, fold messages, UI/timeline density, language | desktop | `settings.v3` | — |
| keybinds | desktop | `settings.v3.keybinds` (chords, e.g. palette `mod+k,mod+shift+p`) | — |
| notifications & sounds (agent done, permission, question, errors) | desktop | settings | — |
| theme / color scheme | desktop | `opencode-theme-id`, `opencode-color-scheme`, `opencode-theme-css-*` | — |
| telemetry/experimental toggles (MCP Apps, env secrets, presets) | desktop | settings | — |

**Theme NA**: in VS Code the panel must follow the editor theme (`--vscode-*` variables); exposing OpenCode's
theme picker would fight the host. `product.theme` in our `package.json`/CSS is the right lever.

### 7.3 Status in this extension

Agent list + selection: **done** (`listAgents`, `select-agent`, `AgentOption.mode`). Settings: **missing**
(only the extension's own `opencode.model` / `opencode.agent` settings exist, which is a divergence from the
desktop's per-session model semantics).

---

## 8. Quotas and usage (OpenCode Go, Console budgets)

### 8.1 The endpoint the desktop uses

`GET /api/experimental/usage/limits?location[directory]=…` (`protocol/src/groups/usage.ts`, OpenAPI id
`experimental.usage.limits`) returns `{ location, data: UsageLimits.Info | null }`. `null` = that location is not
signed in to an OpenCode Console workspace. Shape (`schema/src/usage-limits.ts`):

```ts
Info = {
  workspace: { id: string; name?: string; usageURL: string },
  go?: { rolling: Meter; weekly: Meter; monthly: Meter },      // Meter = { percent 0..100, limited: bool, resetsAt: ms }
  budgets: Array<{ id; limit: USD; spent: USD; scope: "each"|"combined"; per: "set"|"model";
                   coverage: "all"|"models"; models: [{ providerID, modelID, name, spent? }];
                   vendors: string[]; inputPriceAtLeast?: USD/1M; picked: bool; shared: bool; resetsAt: ms }>
}
```

Live on this machine (no Console sign-in): `{"data": null}`.

**"go-meter-popover"** data source found — `app/src/usage/go-meter.tsx` renders a `Menu.Content`
`data-slot="go-meter-popover"` from `UsageLimitsGo` (`data.location.usage.limits(location)?.go`), i.e. exactly
the `go` field above. It is mounted in two places: the model picker's **OpenCode Go** provider-section header and
the Settings › Providers "connected OpenCode Go" row (`settings/providers/go-usage.tsx`). Bars: the 5-hour window
as 7 dashes (2 px on, 2 px off, 26 px total), the weekly window as a solid 2 px line; label = `Math.max(...)`
percent, or "Resets HH:mm" when any window is `limited` (`usage/limits.ts: goMeter`, `goRows`). The dialog
(`app/src/usage/dialog.tsx`) shows Workspace budgets sorted by least room left, callouts for a blocking `all`
budget ("credits" when a step failed with 402), "runs out first" ranking, and "resets in …". Budget labels use
`vendors`, `inputPriceAtLeast`, `models`, `per` and `scope`.

**Refresh rules** (`client/src/solid/data.ts`): reload after any `session.step.failed` whose
`error.type === "provider.budget-limit" | "provider.model-budget-limit"`, on selected side effects (location
switch, reload) for locations already loaded, and on dialog open (15 s timeout → "Try again"). Spend changes with
each request but is **not** polled.

Other subscription usages the desktop shows:

| Subscription | Source | Notes |
| --- | --- | --- |
| OpenCode Go | `GET /api/experimental/usage/limits` → `data.go` | server-side; no token handling in the client |
| OpenCode Console budgets/credits | same endpoint → `data.budgets`, 402 on a step | `usageURL` links to Console |
| ChatGPT plan | **no API**: `dialog.model.chatgptPlan` → "Manage usage" opens `https://chatgpt.com/settings/usage`; a limit dialog explains a `chatgpt-usage-limit` error | external link only |
| Anthropic / Copilot / Z.ai / MiniMax / OpenRouter / Moonshot | **not shown** by the desktop | — |

### 8.2 How *we* get the Go key

The Go key is **not** in `~/.local/share/opencode/auth.json`; it is in the server credential store, and
`GET /api/credential` **returns secret values in clear**:

```
GET /api/credential →
{ "data": [
  { "id": "cred_…", "integrationID": "opencode", "label": "OpenCode", "active": true,
    "value": { "type": "key", "key": "oc_sk_…" } },
  { "id": "cred_…", "integrationID": "openai", "label": "…", "active": true,
    "value": { "type": "oauth", "methodID": "chatgpt-token-sharing", "refresh": "…", "access": "…", "expires": …, "metadata": {...} } },
  { "id": "cred_…", "integrationID": "anthropic", … "value": { "type": "oauth", … } } ] }
```

Backed on disk by `~/.local/share/opencode-harness/credentials.json` (`byIntegration` map + `updated`). The entry
with `integrationID === "opencode"` and `active: true` is the key the OpenCode/Go gateway accepts. Client-side
`GET /api/credential` is unscoped (no location), so it works from any session.

That key can then be used two ways:

1. **Gateways the desktop uses** — `https://opencode.ai/inference/go/v1/usage` with
   `authorization: Bearer <key>`, `x-api-key: <key>`, `anthropic-version: 2023-06-01`, `accept: application/json`
   (this is what this repo's `core/quota/adapters.ts: opencodeGoQuota` does, retrying without
   `x-opencode-session` on `MissingSession`).
2. **The server endpoint** — `GET /api/experimental/usage/limits` with just the server password, no key needed;
   it returns `go` plus Console budgets and is the *only* source for `limited`/`resetsAt`/budgets.

Recommended order: (a) `usage/limits`; (b) if `data === null` (no Console sign-in) fall back to the credential key
+ `/inference/go/v1/usage` (fills `rolling/weekly/monthly` percentages but not `limited`).

### 8.3 Status in this extension

| Item | Status |
| --- | --- |
| Quota framework (ring, `quota` message, 8 families, adapters, accounts sign-in) | **done** (`protocolQuota.ts`, `core/quota/**`) |
| OpenCode Go percentage | **partial**: adapter hits `opencode.ai/inference/go/v1/usage` with a key from
  SecretStorage / env (`OPENCODE_API_KEY`, `OPENCODE_GO_API_KEY`) — it does **not** read `GET /api/credential` |
| `usage/limits` (Go `limited`/`resetsAt`, Console budgets, workspace name, `usageURL`) | **missing** |
| Go meter in picker/provider rows | **missing** (no `go-meter-popover` equivalent UI) |
| ChatGPT plan link / 402 handling | **missing** |

---

## 9. Prioritized implementation plan

### P0 — correctness/blockers

**HOST**

1. `usage-limits` — new `core/usageLimits.ts`:
   `GET /api/experimental/usage/limits` (location) → host message `{ type: 'usage-limits', info: … | null,
   readAt }`. Refresh on open, on `session.step.failed` with `provider.budget-limit|model-budget-limit`, and on
   `session.execution.succeeded` (throttled 10 s).
2. `credential-go-key` — `core/opencodeClient.ts`: `listCredentials(): Promise<CredentialEntry[]>` for
   `GET /api/credential`; pick `integrationID === 'opencode' && active` (`value.type === 'key'`). Feed it to the
   quota collector **before** SecretStorage/env (never log it, keep it in memory only).
3. Session mutation methods on `OpenCodeClient`: `patchSession(id, { title?, archived?, permissions? })`,
   `forkSession(id, before?)`, `clearFolder`, `deleteSession` exists; `compactSession(id, body)`,
   `stageRevert(id, { messageID, files? })`, `commitRevert(id, { id?, delivery? })`, `clearRevert(id)`,
   `waitSession(id)`, `runShell(id, { command })`, `sessionDiff(id)`, `vcsDiff({ mode, untracked })`,
   `exportSession(id, sanitize?)`, `reloadLocation()`.
4. Protocol additions (`src/webview/protocol.ts`):
   ```ts
   // host → webview
   | { type: 'models'; models: ModelOptionDTO[] }            // +variants[], +free, +latest, +releaseDate,
                                                             // +capabilities.input, +speed, +cost
   | { type: 'model-prefs'; favorites: ModelRefDTO[]; recent: ModelRefDTO[]; visibility: Record<string, 'show'|'hide'> }
   | { type: 'usage-limits'; info: UsageLimitsDTO | null; readAt: number }   // go{rolling,weekly,monthly}, budgets[]
   | { type: 'mcp'; servers: Array<{ name; status; error?; integrationID? }> }
   | { type: 'todos'; sessionID: string; items: Array<{ content; status }> }
   | { type: 'diff'; sessionID: string; files: FileDiffDTO[] }
   | { type: 'revert'; sessionID: string; messageID?: string; files?: FileDiffDTO[] }
   // webview → host
   | { type: 'toggle-favorite'; providerID: string; modelID: string }
   | { type: 'set-model-visibility'; models: Array<{ providerID; modelID; visible: boolean }> }
   | { type: 'rename-session'; sessionID: string; title: string }         // '' = regenerate
   | { type: 'archive-session'; sessionID: string; archived: boolean }
   | { type: 'delete-session'; sessionID: string }
   | { type: 'fork-session'; sessionID: string; before?: string }
   | { type: 'compact-session'; sessionID: string }
   | { type: 'revert'; sessionID: string; messageID: string; files?: boolean }
   | { type: 'redo'; sessionID: string }
   | { type: 'run-shell'; sessionID?: string; command: string }
   | { type: 'refresh-diff'; sessionID?: string; mode?: 'turn' | 'working' }
   | { type: 'export-session'; sessionID: string }
   | { type: 'mcp-toggle'; server: string; enabled: boolean }
   | { type: 'mcp-signin'; server: string }
   | { type: 'open-usage' }
   | { type: 'set-variant'; providerID: string; modelID: string; variant?: string }
   ```
   `select-model` gains `variant?: string`; `ModelRef` in `types.ts` gains `variant`.
5. `ModelInfo` type: add `variants: { id: string; settings?: Record<string, unknown> }[]`, `cost: Cost[]`,
   `family?`, `time: { released: number }`, `capabilities.input`, `experimental.speed?`, `experimental.promotion?`.
6. Persistence: `ModelState` in `context.globalState` under `opencode.modelState` (favorites ≤ 50, recent ≤ 5,
   visibility map); auto-accept default in settings, per-project override in `workspaceState` keyed by directory.
7. Delta events: subscribe to `session.model.selected`, `session.agent.selected`, `session.reverted*`,
   `session.compaction.*`, `mcp.status.changed`, `credential.updated|switched`, `session.archived`,
   `session.renamed` and push the matching host messages.

**UI**

8. Model picker: Favorites → Recent → providers (popular order) → Free sections; `⌘'`; search per §2.3;
   flyout with Default + variants + Favorite; `⌘F` favorite; footer "Manage models".
9. Manage models panel: provider groups with tri-state switches, search, `show`/`hide` writes.
10. Usage: ring in the session header (reuse `protocolQuota`), Go meter (dashes+line) in the picker's Go header,
    `/usage` dialog with Go rows + budgets, ChatGPT plan link.
11. Session header menu: Rename / Regenerate title / Archive / Delete / Export / Fork.
12. Undo/Redo buttons in the composer + "Revert to here" in the user-message menu + "Reverted — Undo" toast.

### P1

**HOST**

13. Slash commands with client actions: host intercepts `/new /compact /fork /undo /redo /rename <t> /export
    /mcp /reload /usage /secret <NAME> /agent /connect` before `POST …/command`, emits a `client-command`
    message or performs it; extend `commands` message with `{ name, description, kind: 'server'|'client' }`.
14. Shell mode: `{ type: 'send', mode: 'shell' }` → `POST /api/session/:id/shell`; `!` prefix handling in the UI.
15. Todos: derive from message list (latest completed `todowrite` before the revert boundary) in
    `eventReducer`/`chatView`; `todos` message.
16. Diff/review: `diff` message from `GET /api/session/:id/diff` and `GET /api/vcs/diff{mode:'working',
    untracked:'folders'}`; open files in the VS Code diff editor (`vscode.diff` virtual-doc provider from
    `patch`), plus a tree with +/- counts.
17. MCP panel: `mcp` message from `GET /api/mcp`; toggles via connect/disconnect; sign-in via the existing
    integration OAuth flow carried in the `provider-auth` message (reuse, don't duplicate).
18. Attachments: paste (clipboard image), drag & drop into the webview, 20 MB inline data URLs for
    png/jpeg/gif/webp/pdf where `capabilities.input` allows, otherwise upload through
    `POST /api/experimental/fs/write` into `<GET /api/info>.paths.tmp/uploads/<uuid>/`.
19. Credentials/accounts UI: list `GET /api/credential` (labels only, never values) with activate/rename/remove.

**UI**

20. Attachments tray with progress, remove, and inline thumbnails.
21. Todo pill + popover; MCP panel; review panel tab; commands palette (`⌘K`) mixing client+server commands.
22. Settings surface: model defaults, auto-accept, follow-up delivery, show custom agents — mapped to
    `package.json` `contributes.configuration` and the host's `PATCH /api/experimental/config` writer for
    agent models.

### P2

**HOST**

23. Context usage (`GET /api/experimental/session/:id/context/usage`) → context meter with bucket breakdown.
24. Worktree/location cycle (`GET /api/worktree`), session search (`GET /api/session?search=`), inbox/queue panel
    (`GET /api/session/:id/inbox`, withdraw/redeliver), plans/forms (`/api/session/:id/form` → `question` tool UI).
25. Custom provider editor: read `GET /api/config` documents (`path` + `info.providers`), edit the JSON,
    `POST /api/location/reload`; OpenAI-compatible template `{ package: "@opencode/ai/providers/openai-compatible",
    settings: { baseURL }, models: { "<id>": { name } } }`.
26. Speeds submenu (`experimental.speed`) and preset menu (`favorites` with effort+speed, `⌥1..9`).
27. Per-subagent model editor (`PATCH /api/experimental/config { agents }`).

**UI**

28. Context meter + compaction affordance; worktree picker; inbox; forms; provider editor form; speeds.

---

## 10. Appendix — evidence index

| Claim | Source |
| --- | --- |
| Usage endpoint + shape | `protocol/src/groups/usage.ts`, `schema/src/usage-limits.ts` |
| go-meter-popover data | `app/src/usage/go-meter.tsx`, `settings/providers/go-usage.tsx`, `usage/limits.ts` |
| Credentials in clear | live `GET /api/credential`; `schema/src/credential.ts` |
| ModelState persistence | `app/src/runtime/server/persistence.ts`, `runtime/server/runtime.tsx` (`Persisted.global("model")`) |
| Visibility rule | `app/src/providers/models/models.tsx` |
| Picker sections | `app/src/providers/models/picker-sections.ts`, `select-dialog.tsx` |
| Variants | `GET /api/model` live; `schema/src/model.ts`, `providers/models/variant.ts`, `presets.ts` |
| Per-agent model | `app/src/settings/roles/agent-models.ts` |
| Provider connect | `app/src/providers/connect/controller.ts`, `schema/src/integration.ts` |
| Disconnect | `app/src/settings/providers/providers.tsx` (`effect.type === "disconnect.run"`) |
| Commands | `app/src/session/commands/use-session-commands.tsx`, `composer/commands.tsx`, `new-session/commands.tsx`, `session/timeline/message-timeline.tsx` |
| Shell mode | `app/src/composer/suggestions/machine.ts`, `composer/submit.ts` (`sendShell`) |
| Revert | `app/src/session/revert.ts`, `schema/src/session-revert.ts` |
| MCP | `app/src/providers/connect/mcp.tsx`, `mcp-dialog.tsx`, `schema/src/mcp.ts` |
| Attachments | `app/src/composer/attachments/attachments.ts`, `destination.ts` |
| Todos | `app/src/session/composer/todos.ts`, `todo-pill.tsx` |
| Diff/review | `gui-plugins/src/review/model.ts`, live `/api/vcs/*` |
| Fork | `app/src/session/fork.ts`, `session/commands/fork-dialog.tsx` |
| Export | `app/src/session/commands/export.ts` |
| Keybinds | `shell/commands/command.tsx`, `shell/commands/keymap.ts` |
| Event types | OpenAPI `GET /api/event` `types` enum |
