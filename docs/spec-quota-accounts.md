# Spec — Subscription quotas & account sign-in (reproducing DSH plugins)

Status: reference spec for the VS Code extension (`opencode-vscode-harness`).
Sources analysed (read-only):

| Source | Version | Role |
| --- | --- | --- |
| `~/.local/share/dsh/plugins/dsh-model-quota-panel` | 1.9.0 | Quota ring meter + floating quota panel |
| `~/.local/share/dsh/plugins/dsh-anthropic-account` | 1.2.2 | `anthropic-account` provider (Claude Pro/Max OAuth) + Codex grant repair + in-app sign-in |
| `~/.local/share/dsh-tauri/dependencies/dsh/deepseek-harness-pkg-linux.asar` (Electron ASAR, one file) | install | `@deepseek-ai/dsh-llm-pi-ai` (adapter) and `@earendil-works/pi-ai` (providers, OAuth, wire shape) |
| `~/.local/share/dsh/plugins/dsh-opencode-session` | 1.1.0 | `x-opencode-session` header for OpenCode Go routes |
| `~/.config/ai.opencode.desktop/cli/2.5.1-x64/opencode-cli` | v2.5.1 | OpenCode CLI: OAuth constants + credential store |
| `~/.local/share/opencode/auth.json`, `~/.codex/auth.json`, `~/.claude/.credentials.json` | local | Credential files (field names only below; no values) |

No secret value appears in this document; only paths, field names, URL shapes and header names.

---

## 1. Architecture in DSH (what to reproduce)

Three independent layers, which the extension must keep as separate modules:

1. **Account/provisioning** (`dsh-anthropic-account`, `logic.js`): reads credentials that *already exist*
   on the machine, mirrors them into a provider route, repairs the Codex OAuth record, and offers an
   in-app sign-in that merely *drives the official vendor CLIs* (`claude auth login`,
   `codex login --device-auth`). It never speaks OAuth itself.
2. **OAuth provider layer** (`@earendil-works/pi-ai`, `dist/auth/oauth/*`): real OAuth flows (PKCE,
   loopback callback server, device code), refresh with 5-minute skew, wire-shape switching for
   subscription tokens, and grant storage in a credential store addressed by `llm-pi-ai/<provider id>`.
3. **Quota layer** (`dsh-model-quota-panel`): a host half polling vendor usage endpoints every 20 s into
   a JSON snapshot, and a client half rendering a 14 px progress ring + an anchored floating panel.

Key rule observed everywhere: **credentials are never copied into configuration**; only a *reference
name* is stored in the profile and the secret stays in the credential plane.

---

## 2. OAuth flows

> **Secrets policy for this document.** The OAuth `client_id` values quoted below are *public* application
> identifiers (RFC 6749 §2.2): they identify the app, they carry no authority, and they are already present in
> the shipped `dist/extension.js` and in third-party CLI binaries, so writing them here leaks nothing. A
> `client_secret` for a public/native client is likewise non-confidential by design. **Tokens are different.**
> No `access_token`, `refresh_token`, `id_token`, authorization `code`, PKCE `code_verifier`, session cookie or
> machine-specific tunnel route may ever be committed: this document describes their *shapes* only, and
> `scripts/check-no-secrets.mjs` fails the build if a real one appears. See `SECURITY.md`.

### 2.1 Anthropic / Claude (Pro/Max subscription)

Two independent implementations exist; they differ in the authorize host and redirect URI.

| | pi-ai (`auth/oauth/anthropic.js`) | Claude Code CLI (driven by `dsh-anthropic-account`) |
| --- | --- | --- |
| client_id | same UUID (`9d1c250a-…f5e`), stored base64-encoded in the bundle | `9d1c250a-e61b-44d9-88ed-5944d1962f5e` |
| authorize URL | `https://claude.ai/oauth/authorize` | `https://claude.com/cai/oauth/authorize` (alternate `https://platform.claude.com/oauth/authorize`) |
| redirect URI | `http://localhost:53692/callback` (loopback server; falls back to an ephemeral port, then to manual paste) | `https://platform.claude.com/oauth/code/callback` (copy/paste of `code#state`) |
| scopes | `org:create_api_key user:profile user:inference user:sessions:claude_code user:mcp_servers user:file_upload` | owned by the CLI |
| PKCE | S256; verifier = base64url(32 random bytes) from WebCrypto; `state` = the *verifier* | owned by the CLI |
| token endpoint | `POST https://platform.claude.com/v1/oauth/token` (JSON body) | same URL; refresh also accepted at `https://claude.ai/v1/oauth/token` (form-encoded) |
| exchange body | `{grant_type:"authorization_code", client_id, code, state, redirect_uri, code_verifier}` | n/a |
| refresh body | `{grant_type:"refresh_token", client_id, refresh_token}` | form: `grant_type, client_id, refresh_token` |
| token prefix | access token starts with `sk-ant-oat` (subscription); API keys are `sk-ant-api…` | same |
| expiry | `Date.now() + expires_in*1000 - 5 min` | `grantFromTokenResponse`: absolute `expires_at` (s or ms) else `now + (expires_in ?? 10 h)*1000 - 60 s` |

Authorize query (pi-ai): `?code=true&client_id=…&response_type=code&redirect_uri=…&scope=…&code_challenge=…&code_challenge_method=S256&state=<verifier>`.

Paste parser (`parseAuthorizationInput`): accepts a full redirect URL (`code`, `state` query params), a
`code#state` string, a `code=…&state=…` string, or a bare code. State mismatch is fatal.

```pseudo
login(interaction):
  {verifier, challenge} = PKCE      # 32 random bytes b64url, sha256
  server = startCallbackServer(host=127.0.0.1, port=53692, path="/callback", state=verifier)
           .catch(() => startCallbackServer(port=0)).catch(() => none)
  redirect = server?.redirectUri ?? DEFAULT_REDIRECT
  notify auth_url(authorizeURL + query{code:true, client_id, response_type:code,
                                        redirect_uri, scope, code_challenge, S256, state:verifier})
  result = await callback OR manual paste (race)
  if result.state && result.state != verifier -> throw "state mismatch"
  token = POST tokenURL {authorization_code, client_id, code, state, redirect_uri, code_verifier}
  store {type:"oauth", access, refresh, expires: now+expires_in*1000-5min}
```

### 2.2 OpenAI Codex (ChatGPT Plus/Pro)

| | value |
| --- | --- |
| client_id | `app_EMoamEEZ73f0CkXaXp7hrann` (same id appears in the OpenCode CLI binary) |
| authorize | `https://auth.openai.com/oauth/authorize` |
| redirect URI | `http://localhost:1455/auth/callback` (shared with the Codex CLI; loopback server on `127.0.0.1:1455`; if busy, manual paste) |
| scopes | `openid profile email offline_access` |
| extra query | `id_token_add_organizations=true`, `codex_cli_simplified_flow=true`, `originator=<app name>` |
| PKCE | S256; `state` = 16 random bytes hex (no reuse as verifier) |
| token | `POST https://auth.openai.com/oauth/token`, form-encoded; exchange `{authorization_code, client_id, code, code_verifier, redirect_uri}`, refresh `{refresh_token, client_id}` |
| account id | JWT claim `"https://api.openai.com/auth".chatgpt_account_id` — extracted client-side; login fails without it |
| device code (headless) | `POST https://auth.openai.com/api/accounts/deviceauth/usercode` `{client_id}` → `device_auth_id`, `user_code`, `interval`; poll `POST …/deviceauth/token` `{device_auth_id, user_code}`; 403/404 or `deviceauth_authorization_pending` = pending, `slow_down` backs off; success returns `authorization_code` + `code_verifier`, exchanged with `redirect_uri = https://auth.openai.com/deviceauth/callback`; user goes to `https://auth.openai.com/codex/device`; 15 min timeout |
| inference base | `https://chatgpt.com/backend-api` → `POST …/codex/responses` (Responses API, SSE) |
| inference headers | `authorization: Bearer <access>`, `chatgpt-account-id: <accountId>`, `OpenAI-Beta: responses=experimental`, `accept: text/event-stream`, `originator: pi`, `session-id`, `x-client-request-id`, body `store:false`, `prompt_cache_key`, `instructions:<system text>` |

Storage: pi-ai keeps the grant in the harness credential record `llm-pi-ai/openai-codex` as
`{kind:"grant", payload:{type:"oauth", access, refresh, expires, accountId}}`; the Codex CLI keeps its
own copy in `~/.codex/auth.json` (`tokens.access_token`, `tokens.refresh_token`, `tokens.account_id`,
plus `OPENAI_API_KEY`, `auth_mode`, `last_refresh`). **Refresh tokens rotate**, so after pi-ai owns the
grant the CLI file is stale — "freshest wins" logic (§3.2).

### 2.3 Refresh & locking (pi-ai `auth/resolve.js`)

```pseudo
resolveAuth(provider):
  stored = credentials.read(provider.id)          # one credential per provider id
  if stored?.type == "oauth" and provider.auth.oauth:
     if now + 5min >= stored.expires:            # optimistic check
        credentials.modify(provider.id, current =>
            if not current or not needsRefresh(current): return undefined   # someone refreshed
            return oauth.refresh(current, timeout 15s))                     # re-check under lock
     return {apiKey: stored.access}               # -> sent as Bearer
```

`needsRefresh` margin is 5 min (pi-ai) / 10 min (`REFRESH_MARGIN_MS` in `dsh-anthropic-account` for the
Claude Code file). A locked, double-checked refresh under the store's cross-process lock is mandatory:
never refresh outside the lock, never persist a refresh result without the lock.

---

## 3. Credentials read from local stores

### 3.1 Where

| Store | Path | Format (fields only) |
| --- | --- | --- |
| Claude Code | `$CLAUDE_CONFIG_DIR/.credentials.json` or `~/.claude/.credentials.json`; macOS Keychain generic-password service `Claude Code-credentials` (and `…-<sha256(configDir)[0:8]>`) | `{claudeAiOauth:{accessToken, refreshToken, expiresAt, scopes[], subscriptionType, rateLimitTier, accountUuid, organizationUuid, refreshTokenExpiresAt}, mcpOAuth:{…}}`; a flat legacy shape (no wrapper) is also accepted; `mcpOAuth`-only blobs are rejected |
| Codex CLI | `~/.codex/auth.json` | `{OPENAI_API_KEY, auth_mode, last_refresh, tokens:{access_token, refresh_token, id_token, account_id, login_owner_id, oauth_provenance}}` |
| DSH credential plane | `<DSH_HOME>/.credentials.yaml` (`DSH_HOME` or `~/.dsh`) | YAML: `refs:` flat `NAME: <secret>` map; `records:` per key `llm-pi-ai/<provider>` → `kind: grant|api-key` + payload scalars (`access`, `refresh`, `expires`, `accountId`, `key`, `env`) |
| OpenCode CLI | `$XDG_DATA_HOME/opencode/auth.json` → `~/.local/share/opencode/auth.json` (macOS: `~/Library/Application Support/opencode/auth.json`) | `{ <providerId>: {type:"oauth", access, refresh, expires, accountId} | {type:"api", key} }` |
| DSH status doc | `<DSH_HOME>/anthropic-account-status.json` | redacted diagnostics: `provider{id,ref,provisioned}`, `claude{ok,store,source,expiresAt,refreshed}`, `codex{ok,imported}`, `models{ok,count,ids}` |

Rule: `parseClaudeDocument` requires a non-empty `accessToken`; only `sk-ant-oat…` tokens may act as a
subscription credential; writes to the credential files use `mode 0o600` + atomic rename (`.tmp`).

### 3.2 Codex grant repair (`repairCodexGrant`)

```pseudo
doc = readJSON(~/.codex/auth.json)                 # absent -> {ok:false, reason:"no ~/.codex/auth.json"}
grant = {type:"oauth", access: tokens.access_token,
         refresh?: tokens.refresh_token, expires: jwtExp(tokens.access_token) ?? now+1h,
         accountId?: tokens.account_id}
current = credentials.readRecord("llm-pi-ai/openai-codex")
if current.payload.access == grant.access       -> {imported:false}
if !force and current.expires > now + 5min      -> {imported:false, reason:"a newer stored grant is valid"}
credentials.modifyRecord(key, () => {kind:"grant", payload: grant})
```

It runs at bootstrap (`SETTLE_MS` 1.5 s delay after activation), after a successful in-app Codex login
(`force:true`), and is switchable by config `repairCodex`.

### 3.3 Claude token mirror (`mirrorClaudeToken`, every 60 s)

```pseudo
store = readClaudeStore()                 # keychain on darwin, else .credentials.json
if needsRefresh(store.oauth) or force:
    try  next = refreshClaudeToken(store.oauth.refreshToken)   # claude.ai form-encoded first,
         oauth = {...store.oauth, ...next}; writeClaudeStore(store, oauth)  # platform JSON fallback
    catch e: if still needs refresh -> fail; else keep using the current access token
if not oauth.accessToken.startsWith("sk-ant-oat") -> fail "not a subscription token"
if oauth.accessToken != lastMirrored: credentials.set("ANTHROPIC_ACCOUNT_OAUTH", oauth.accessToken)
```

The JSON endpoint tried first is `https://claude.ai/v1/oauth/token` with
`content-type: application/x-www-form-urlencoded`; fallback `https://platform.claude.com/v1/oauth/token`
with JSON. `400 invalid_grant` is terminal (do not fall back).

---

## 4. Provider route & request wire shape

### 4.1 The `anthropic-account` profile (written into the profile / settings namespace `llm-pi-ai`)

```yaml
providers:
  anthropic-account:
    displayName: "Anthropic-account"
    api: anthropic-messages
    baseURL: https://api.anthropic.com
    apiKeyEnv: ANTHROPIC_ACCOUNT_OAUTH     # reference name, never the secret
    defaultInput: [text, image]
    models: [...]                           # discovered from GET /v1/models
```

If `apiKeyEnv` is already set to another reference, the plugin leaves it alone (reports a warning).
Writes use `settings.mutate('llm-pi-ai', [{op:'set', path:[...], value}])`, retried up to 8 times every
2.5 s while the HMR transaction is still settling, then `configEditor.edit()` as fallback.

### 4.2 Anthropic subscription wire shape (pi-ai `api/anthropic-messages.js`)

Triggered automatically when the key contains `sk-ant-oat`:

- `authToken` (Bearer) instead of `x-api-key`; headers `accept: application/json`,
  `anthropic-dangerous-direct-browser-access: true`, `user-agent: claude-cli/<version>`, `x-app: cli`.
- `anthropic-beta` defaults to `claude-code-20250219,oauth-2025-04-20`, plus optional feature betas.
- Body `system` becomes an **array**: `[{type:"text", text:"You are Claude Code, Anthropic's official CLI for Claude."}, {type:"text", text:<harness system prompt>}]`.
- Model list discovery: `GET https://api.anthropic.com/v1/models?limit=1000[&after_id=…]` with
  `authorization: Bearer`, `anthropic-version: 2023-06-01`, `anthropic-beta: claude-code-20250219,oauth-2025-04-20`,
  `user-agent: claude-cli/<version>`, `x-app: cli` (pagination via `has_more`/`last_id`, ≤5 pages).
- Catalog mapping: `id`, `display_name`, `max_input_tokens`→contextWindow, `max_tokens`,
  `capabilities.image_input.supported`→`image`, `capabilities.effort.*`/`thinking.types.*`→reasoning
  levels (`off` declared **only** if `thinking.types.disabled.supported`; otherwise omit, or
  compaction requests fail with 400). Keep newest `perFamily` (default 1) generations, skip
  `lifecycle: deprecated|retired`, ≤60 models; a fallback list is used until first discovery.

The `dsh-anthropic-account` plugin itself hard-codes a static UA (`claude-cli/2.1.280 (external, sdk-cli)`)
only because it uses `fetch` directly; reproducing exactly means delegating inference to a layer that
sets `x-app: cli` and the CLI user-agent.

### 4.3 OpenCode Go

- Inference base `https://opencode.ai/zen/go/v1` (`api: openai-completions`, effort sent as
  `reasoning_effort`); shipped pi-ai provider ids `opencode` / `opencode-go` read `OPENCODE_API_KEY`.
- **Mandatory header** `x-opencode-session: <sessionId>` on every request; the gateway answers
  `400 MissingSessionID` otherwise. `dsh-opencode-session` injects it through the
  `llm-pi-ai/request-headers` waterfall with a stable process fallback `dsh-<uuid>` for auxiliary calls
  (title generation, compaction). Non-header-safe ids fall back too. Config: `headerName`,
  `providers` allowlist, `fallbackSessionId`.
- A second subscription is a hand-declared route (`opencode-go-2`, `apiKeyEnv: OPENCODE_GO_2_API_KEY`)
  and does *not* inherit the catalog: `models[].reasoningEfforts` must be declared per model.

---

## 5. Quota endpoints (host half, `index.js` + `lib/map.js`)

All requests: `GET`, 12 s timeout, JSON body required, error text = `HTTP <status> — <body.error.message|msg|message>`.

| kind (family) | URL | Headers | Response fields used | Percent / plan |
| --- | --- | --- | --- | --- |
| `opencode-go` | `https://opencode.ai/inference/go/v1/usage` | `authorization: Bearer`, `x-api-key`, `anthropic-version: 2023-06-01` | `usage.rolling/ weekly/ monthly: {percent, resetsAt, status}` | `usedPct = round(clamp(percent))`; plan `"Go"`; 3 windows |
| `openai-codex` | `https://chatgpt.com/backend-api/wham/usage` | `authorization: Bearer`, `chatgpt-account-id` | `rate_limit.primary_window/secondary_window: {used_percent, limit_window_seconds, reset_at}`, `plan_type` | consumed %; label from window seconds (`≥7d`→week, `≥1d`, `≥1h`→"N h", else minutes); key `weekly`/`short`; plan from `plan_type` |
| `anthropic` | `https://api.anthropic.com/api/oauth/usage` | `authorization: Bearer`, `anthropic-beta: oauth-2025-04-20` | `five_hour: {utilization, resets_at}`, `seven_day: {…}` | `utilization` clamped; keys `fiveHour`/`weekly`; API key (`sk-ant-api…`) → status `unavailable` |
| `github-copilot` | `https://api.github.com/copilot_internal/v2/token` then `…/copilot_internal/user` | 1st: `authorization: token <oauth>`, `user-agent: GitHubCopilotChat/0.26.7`; 2nd: `Bearer <short-lived token>` | `quota_snapshots.{chat,completions,premium_interactions}.{percent_remaining, quota_reset_at}`, `copilot_plan` | `usedPct = 100 - percent_remaining` |
| `zai` | `https://api.z.ai/api/monitor/usage/quota/limit` | `authorization: Bearer`, `accept: application/json` | `success`, `msg`, `data.limits[]: {name/type, used/usage, total/limit, resetTime/reset_at}` | `used/total*100`, skip `total<=0`; `success:false` → unavailable + `msg` |
| `minimax` | `https://api.minimax.io/v1/coding_plan/remains` | `authorization: Bearer`, `accept` | `base_resp.status_code/status_msg`, `model_remains[0]: {model, current_interval_usage_count/…_total_count, current_weekly_usage_count/…_total_count, end_time, weekly_end_time}` | interval + weekly %, plan = `model`; non-zero status → no plan |
| `openrouter` | `https://openrouter.ai/api/v1/key` | `authorization: Bearer` | `data.limit`, `data.usage` | `usage/limit*100`, no reset |
| `moonshot` | `https://api.moonshot.cn/v1/users/me/balance` | `authorization: Bearer` | `data.available_balance` | no percentage: `reason = "Solde : ¥<x.xx>"`, status `unavailable` |

Normalisation (`lib/format.js`): `pct` = round + clamp 0..100 (non-number → null); `toIso` accepts Date,
Unix s/ms (value > 1e12 ⇒ ms), ISO string; `windowLabel` from seconds; `worstPercent` = max `usedPct`
of a provider's windows.

### 5.1 Credential resolution per instance

```pseudo
key = refs[config.apiKeyEnv]                    # .credentials.yaml refs:
   ?? process.env[config.apiKeyEnv]
   ?? opencodeStore[instanceId]?.key ?? opencodeStore[instance.kind]?.key
anthropic: key ?? records["llm-pi-ai/anthropic"].access ?? opencodeStore.anthropic.key
codex:     freshest of records["llm-pi-ai/openai-codex"] (expires) and jwtExp(~/.codex/auth.json access_token);
           stored grant wins ties; accountId from the same source
```

An instance with no key is not published at all.

### 5.2 Caching, polling, staleness

- Publish loop `20 s` (host timer) **and** client refetch every `20 s` (`?t=<now>` cache-buster).
- Anthropic refreshed at most every `4 min` (`ANTHROPIC_REFRESH_MS`) — the endpoint rate-limits hard.
- Last good reading per instance id kept; a failed poll serves the cached entry with `stale: true`
  for up to `20 min` (`STALE_MAX_MS`). The snapshot is re-seeded from `quotas.json` at startup so cards
  survive a restart.
- Visibility: publish providers with `status:"ok"`; if none, publish `status:"error"` ones so the panel
  can explain why the panel is empty.
- Sort: active first, then label (`localeCompare`).

### 5.3 Snapshot document (`quotas.json`)

```json
{ "ok": bool, "generatedAt": ISO, "active": {"provider": id|null, "model": str|null},
  "providers": [{ "id", "kind", "provider", "label", "plan", "status": "ok|error|unavailable",
                  "reason", "active": bool, "stale": bool, "updatedAt",
                  "windows": [{"label","key","params?":{"count"},"usedPct","resetsAt"}] }],
  "messages": { locale: {key: template} }, "locale", "currency", "localeSource",
  "prices": {kind: {model: {input,output,cacheRead,cacheWrite}}},
  "fx": {"base":"USD","rates":{},"at":ISO},
  "session": {"id","updatedAt","models":[{provider,model,tokens...,priced,costUsd}],"totalUsd","unpricedModels"} }
```

Locales shipped: `en, fr, es, de, zh`; `window.*`, `panel.*`, `reset.*`, `duration.*`, `reason.*` keys.

### 5.4 Session cost (extra panel section)

The host reads the 4 newest `<DSH_HOME>/sessions/**/*.jsonl.zstd` logs, splitting concatenated zstd
frames at the magic `28 b5 2f fd` (falling back to a whole-buffer decode). Events: `model/selection` and
`request/context` set the current provider/model; `assistant/attempt` (sum of `chunk.type==="usage"`
chunks) and `assistant/message` both describe one `turn/step`, so usage is keyed by `turn/step` and the
last reading wins (never summed twice). USD→local currency via `https://api.frankfurter.app/latest?from=USD`
cached 6 h.

---

## 6. UI

### 6.1 Circle meter (composer dock)

- Slot `conversation.composer.dock`, `id: model-quota-meter`, `order: 50`; the bundle sets CSS `order: 1`
  so it renders immediately right of the built-in context meter.
- Geometry copied from `ContextMeter.module.css`: 14×14 SVG, `viewBox 0 0 14 14`, centre `(7,7)`,
  `r = 5.5`, stroke width 2, round caps, rotated `-90 7 7`; fill length =
  `2πr × pct/100` via `strokeDasharray`.
- Track stroke `--dsw-alias-border-l3`, fill `--dsw-alias-label-tertiary`; button text
  `--dsw-alias-label-tertiary`, hover/expanded `--dsw-alias-interactive-bg-hover` +
  `--dsw-alias-label-secondary`; `font-variant-numeric: tabular-nums`; `padding 1px 8px; gap 6px`.
- **No color thresholds** exist: the ring never turns red/amber; urgency is conveyed only by the number.
- **Value shown** = `worstPercent(activeProvider)` rounded, rendered `"NN %"` (or `"—"`), plus the title
  and `aria-label`; empty state title = "No quota data available".
- Which provider: the model of the *conversation currently shown* — read from
  `localStorage["dsh.sessions.current"].sessionId` → `sessions.binding(id).session.projections
  .faceOf('modelSelection')` (polled every 2 s). Match: exact `provider`/`id` first, then
  `kindOfModelProvider(provider)` family, then the entry flagged `active`, then the first card with a
  numeric window.
- Family classification by substring on `"<id> <displayName> <baseURL>"`: `opencode`→opencode-go,
  `anthropic|claude`, `codex`, `minimax`, `zai|z.ai|glm`, `copilot`, `openrouter`, `moonshot|kimi`;
  fallback `api === "anthropic-messages"` → anthropic.

### 6.2 Floating panel

- Slot `shell.overlay` (frame-wide overlay layer so the composer cannot clip it), `id: model-quota-meter-panel`, `order: 500`.
- `position: fixed`, `z-index: 1100`, width `264 px` (or `100vw - 24 px`), `max-height: min(70vh, 460px)`,
  scrollable, `padding 12px`, `border-radius: var(--dsw-radius-lg)`, background `var(--dsw-specific-menu)`,
  `backdrop-filter: var(--dsw-menu-backdrop-filter)`, `box-shadow: var(--dsw-elevation-prominent)`,
  12 px/20 px text. Anchored: `left = clamp(8, window.innerWidth-264-8, anchor.right-264)`;
  above the trigger (`bottom = innerHeight - anchor.top + 8`) when `anchor.top > 260`, else below
  (`top = anchor.bottom + 8`). Closes on Escape, outside pointerdown, or a second click; `role="dialog"`.
- Rows: first section is the **active** provider (headline `label … NN % used` + segmented bar
  where each window is a segment of width `usedPct %`, tints `#6b7280-ish neutral`, `#a78bfa` violet,
  `--dsw-static-blue-450`); following sections show `label`, plan badge (uppercase 10 px), `NN %`.
  Per window: swatch + translated window label (`window.fiveHour` = "5-hour window", `window.weekly`,
  `window.short`, `window.rolling`, `window.monthly`, …) and `NN % · <countdown>`; the countdown (`dd`, `hh`, `mm`)
  is compact (`"4 h 58 min"`) and it becomes `"—"` once `resetsAt` is null; a tooltip holds "resets in …",
  and stale cards get `"Read at HH:MM"`.
- No-quota providers render a `State` row with `reason`; `status:"error"` adds a note line with the HTTP
  message. Empty panel: "No quota data available" or "Quota data unavailable : <error>".
- **No refresh button**: freshness is the 20 s poll + the stale tooltip. Last section = session cost
  (total + per-model rows).
- Data sources tried in order by the client: `plugins/dsh-model-quota-panel/assets/quotas.svg`
  (plugin-asset route, relative URL), `api/file?path=<injected>`, `api/model-quota` (connection fetch route).

### 6.3 Account connections card (sign-in UI)

Slot `settings.models.footer`, `order: 20`, id `anthropic-account`. Two cards "Claude (Pro/Max)" and
"ChatGPT (Codex)" with a status dot (connected / error / idle), `Connected · <plan>`, a hint of the command
run, and, while a flow is live, the URL + "Open the page", the device code + Copy, numbered steps, a code
input + Validate (Claude), Cancel, and "Sign in again".

Routes (connection fetch, JSON, `no-store`): `GET /api/anthropic-account/status`,
`POST …/claude/start`, `POST …/claude/code {code}`, `POST …/codex/start`,
`POST …/cancel {provider}`, `POST …/open {url}` (host allowlist: `claude.com`, `platform.claude.com`,
`api.anthropic.com`, `auth.openai.com`, `chatgpt.com`, `chat.openai.com`, https only). Every response is
the full status snapshot:

```json
{ "ok": true,
  "claude": {"connected", "plan", "state": "idle|starting|awaiting-code|awaiting-approval|finishing|connected|error", "url", "code", "error", "startedAt"},
  "codex":  {"connected", ...same},
  "available": {"signIn": bool} }
```

CLI driving: `which -a claude|codex` then `--version` probe (`/claude code/i`, `/codex(-cli)?\s+\d/i`),
cached 5 min; spawn `claude auth login` or `codex login --device-auth` with piped stdio (64 KiB cap each
stream, 3 s grace), poll output every 400 ms (ANSI stripped), 15 min deadline; Claude code is written to
stdin as `<code>\n`; a non-zero exit → last 3 meaningful lines, redacted. Diagnostics are redacted
(`sk-ant-(oat|ort)…`, `eyJ…` JWT, `gh[pousr]_…`, `AKIA…`, URLs → `[url]`).

---

## 7. What OpenCode (v2.5.1) already provides — reuse surface

`~/.config/ai.opencode.desktop/cli/2.5.1-x64/opencode-cli` is a 274 MB single-file Bun binary; its
embedded JS/strings expose the same flows, so the extension can delegate instead of re-implementing:

- **Credential store** `~/.local/share/opencode/auth.json` (or `$XDG_DATA_HOME/opencode/auth.json`),
  shape `{ <id>: {type:"oauth", access, refresh, expires, accountId} | {type:"api", key} }`, written
  `mode 0o600`. Present keys on this machine: `openai` (oauth), `google`, `mistral`, `nvidia`,
  `minimax-coding-plan` (api). No `anthropic` key today → Claude must be read from `~/.claude/.credentials.json`.
- **OpenAI ChatGPT**: same `app_EMoamEEZ73f0CkXaXp7hrann`, `openid profile email offline_access`,
  `codex_cli_simplified_flow`, `id_token_add_organizations`, `originator`, device endpoints
  `/api/accounts/deviceauth/usercode` + `/codex/device`, backend `https://chatgpt.com/backend-api/codex`,
  headers `chatgpt-account-id`, `chatgpt-agent-host-id`, `x-codex-beta-features`. A "headless" login
  variant (`chatgpt-headless`) and an `@opencode/OpenAI/CallbackBindRetryDelay` hint exist.
- **Anthropic/Claude Code**: `CLIENT_ID 9d1c250a-e61b-44d9-88ed-5944d1962f5e`, authorize
  `https://claude.com/cai/oauth/authorize` (+ `platform.claude.com/oauth/authorize`), token
  `https://platform.claude.com/v1/oauth/token`, paste redirect `…/oauth/code/callback`,
  success `…/oauth/code/success?app=claude-code`, betas handled by the bundled Claude Code agent
  (`context-1m-2025-08-07` seen). `CLAUDE_CODE_CUSTOM_OAUTH_URL` is restricted to an allowlist.
- **Inference gateways**: `https://opencode.ai/inference/{anthropic,openai,google,xai,minimax}/v1`;
  quota/usage endpoints are **not** implemented in the CLI → the extension must call
  `https://opencode.ai/inference/go/v1/usage` itself for the OpenCode Go card.

Recommended reuse: (1) read `opencode/auth.json` for `openai` before `~/.codex/auth.json`;
(2) drive `opencode auth login`/the CLI's own flows for sign-in and only read the store afterwards;
(3) reuse the CLI's `reasoningEfforts`/`x-opencode-session` semantics for Go routes.

---

## 8. Pseudocode — the essential end-to-end loop

```pseudo
# host, every 20 s
async collect():
  conf      = providers map (settings form or profile patch)
  refs,recs = parseCredentials(dshHome/.credentials.yaml)
  oc        = firstExisting(opencodeAuthPaths)
  active    = currentDefaultSelection()            # provider + model
  entries   = []
  for inst in conf where classify(inst) != null:
     if kind == anthropic and cachedFor(inst).age < 4min: entries += staleCopy(cached); continue
     r = await adapter[kind](inst, {refs, recs, oc})
     if r.ok: remember(inst.id, r); entries += r
     else:    entries += cachedWithin(inst.id, 20min) ?? r
  if no configured codex: maybe add CLI codex card   # only if ~/.codex/auth.json exists
  if no configured anthropic: maybe add Claude Code card
  publish(seedFrom(quotas.json))                   # ok-first filter, active-first sort
```

```pseudo
# client
setInterval(20s): data = fetchFirstAvailable(sources)      # plugin asset -> api/file -> api/model-quota
setInterval(2s):  selection = readSessionModelSelection()
active = exactMatch(selection.provider) ?? familyMatch(kindOf(selection)) ?? data.active ?? worst
ring(worstPercent(active)); panel(data.providers ordered active-first)
```

---

## 9. Behavioural gotchas to reproduce (and avoid)

- Anthropic's usage endpoint is aggressively rate-limited → 4-minute server cache, stale cards up to 20 min.
- Refresh tokens rotate; the Codex CLI file goes stale once pi-ai/OpenCode refreshes the grant. Compare
  `expires` (JWT `exp`) rather than trusting either file; prefer the stored grant on ties.
- Never store a secret in configuration; only `apiKeyEnv` reference names. Redact before writing any status.
- `x-opencode-session` is required on *every* OpenCode Go request, including hand-declared second routes
  and auxiliary calls (title generation, compaction).
- Subscription-mode Anthropic requests without the `You are Claude Code …` system prefix and the
  `x-app: cli`/cli user-agent are likely to be rejected; keep both when re-implementing.
- The `.asar` in this install is a plain file (not a directory): inspect it with an ASAR header parser,
  and it contains 25 057 entries — the relevant ones are
  `node_modules/@earendil-works/pi-ai/dist/{auth/oauth/*,api/anthropic-messages.js,api/openai-codex-responses.js,providers/openai-codex.js}`
  and `node_modules/@deepseek-ai/dsh-llm-pi-ai/lib/index.js`.
