# OpenCode V2 for VS Code

**🇬🇧 English** · [🇫🇷 Français](#français)

Run [OpenCode](https://opencode.ai) — the open agent harness — from inside VS Code, driven by the **OpenCode Desktop v2** server.

Three ways to use it:

| Layer | Where | Status |
| --- | --- | --- |
| **A — Sidebar chat** | Secondary sidebar (right), activity-bar fallback | Stable |
| **B — Chat participant** | Copilot Chat / agent panel: `@opencode` | Stable API |
| **C — Agent sessions** | Native chat-sessions list | **Experimental** (proposed API) |

---

## How it connects to OpenCode

The extension does **not** re-implement an agent: it talks to the OpenCode server that OpenCode Desktop already runs.

Resolution order (setting `opencode.serverLocation`, default `auto`):

1. **`opencode.serverUrl`** — if set, attach to that server (`opencode.serverPassword` optional).
2. **OpenCode Desktop service** — the Electron app starts
   `~/.config/ai.opencode.desktop/cli/<version>-x64/opencode-cli serve --service`.
   The extension finds it in this order:
   1. its registration file — `~/.local/state/opencode/service.json` (written by
      the CLI) or `~/.config/ai.opencode.desktop/service.json` (read by the
      renderer): `{ id, version, url, pid, password }`;
   2. the `--service` process itself (port 49374, or the port it listens on),
      authenticated with the password of the service configuration
      `~/.config/opencode/service.json`.

   Nothing is spawned: desktop sessions, models and MCP servers are reused.
3. **Desktop CLI** — if no service is running, `opencode serve` is spawned from
   the **newest** `opencode-cli` bundled with OpenCode Desktop, on a free port.
   Server 2.5.x prints no banner, so the port is read from the process' listening
   socket and the password is passed in `OPENCODE_PASSWORD`. The process runs in
   `~/.local/share/opencode-harness/server` (see *Why a dedicated directory*),
   and it is **owned by the extension**: it is killed on deactivate and on
   *Restart Server*.
4. **`opencode` CLI** — last resort: `opencode.binaryPath`, then `opencode` on
   `PATH`.

Logs go to the **OpenCode** output channel.

### Notes for a 2.5.x desktop

- The two files above are **not** the same file: `~/.local/state/opencode/` holds
  the *registration* of a running service, `~/.config/opencode/` holds the
  *configuration* whose `password` the server uses.
- Only one `opencode-cli` can serve a given home at a time (`ENOSPC: no space
  left on device` from `inotify` is what the server logs when the Linux
  `fs.inotify.max_user_watches` limit is exhausted — an editor with a huge
  workspace can eat it). Closing big workspaces, or raising
  `sudo sysctl -w fs.inotify.max_user_watches=524288`, restores the desktop
  service.
- The desktop server can be unauthenticated for clients if it failed to boot
  completely; the extension then falls back to spawning its own server (origin
  `desktop-cli` in `OpenCode: Show Logs`).

### Why a dedicated directory

`opencode serve` evaluates the *config policy layer* for its working directory.
A user config that references a local MCP command that cannot run (a missing
binary, for instance) makes the boot fail before the HTTP server applies its
password — every request then answers `401 Authentication required`. The
extension therefore runs its own server from `~/.local/share/opencode-harness/server`
(created on demand), and it strips `ELECTRON_RUN_AS_NODE` from the child
environment: the CLI is a Bun binary and misbehaves when it inherits that
Electron switch.

### About the API surface

OpenCode Desktop v2 serves one HTTP API under **`/api/*`**, protected by HTTP
basic auth. `/v2/**` is only the SPA route namespace of the desktop web client
and returns HTML — it is **not** an API prefix. `@opencode-ai/sdk` targets the
older 2.2.x routes, so the extension ships a small typed `fetch` + SSE client
(`src/core/opencodeClient.ts`). Endpoints used:

```
GET  /api/info                        liveness + version
GET  /api/session                     list sessions
POST /api/session                     create (body carries location.directory)
GET  /api/session/:id/message         transcript
POST /api/session/:id/prompt          send (text, files, delivery: steer|queue)
POST /api/session/:id/interrupt       stop
POST /api/session/:id/model           { model: { providerID, id } }
POST /api/session/:id/agent           { agent }
GET  /api/model, /api/agent           model & agent pickers
GET  /api/event                       SSE: session.text.*, session.tool.*, session.execution.*, session.usage.updated
POST /api/session/:id/permission/:p   answer tool permission requests
```

`test/fixtures/live-events.json` is an event sequence captured from a live
2.5.1 server; the reducer is unit tested against it.

## Features

- **Streaming answers** with a small, safe Markdown renderer (everything is
  escaped before any tag is emitted; links are restricted to http/https/mailto).
- **Tool-call cards** with live status and collapsible input/output.
- **Context meter**: tokens of the last assistant turn (input, output, cache
  reads/writes) against the model's context limit.
- **Session list + New session**, persisted by the server (visible in the
  desktop app too).
- **Model and agent pickers** (`/api/model`, `/api/agent`).
- **Stop** button wired to `/api/session/:id/interrupt`.
- **Add context**: the sidebar button or the editor context menu
  (*OpenCode: Add Selection to OpenCode Context*) attaches the current file or
  selection to the next message.
- **Theme-native UI** built on `--vscode-*` variables, CSP with a per-load nonce.
- **Copilot Chat participant** `@opencode` with `/new`, `/plan`, `/build`; one
  OpenCode session per chat thread; cancelling interrupts the run.
- **Connect your phone**: the phone button in the header opens a popover that
  turns on OpenCode's remote access (OpenTunnel), shows the pairing QR code the
  official OpenCode app scans, and turns it off again — exactly what OpenCode
  Desktop's *Pair a device* does. See [docs/tunnel.md](docs/tunnel.md).

## Commands

| Command | Description |
| --- | --- |
| `OpenCode: Focus Chat` | Reveal the sidebar |
| `OpenCode: New Session` | Create a session |
| `OpenCode: Add Selection to OpenCode Context` | Attach file/selection |
| `OpenCode: Restart Server` | Forget and re-resolve the server |
| `OpenCode: Open in Desktop` | Open the current session in OpenCode Desktop |
| `OpenCode: Select Model` / `Select Agent` | Change defaults |
| `OpenCode: Show Logs` | Output channel |

## Open in Desktop

OpenCode Desktop registers the `opencode:` protocol; its router uses
`/server/:serverKey/session/:id`. The extension builds
`opencode:///server/<base64url(serverId)>/session/<sessionId>` — the reserved key
`local` (`bG9jYWw`) for this machine's server — and opens it with `xdg-open`
(Linux), `openExternal`, or by launching the app bundle directly (`/opt/OpenCode`
first, since `~/.local/bin/opencode-desktop` is often stale). The link is copied
to the clipboard when no method is available.

## Experimental: agent sessions (Layer C)

OpenCode sessions can appear as native chat sessions. That needs a **proposed
API**, which VS Code only grants to an extension that *declares* it — and an
extension that declares a proposal it was not granted is refused at startup.

That is why the published package declares no proposal: it installs and runs
everywhere. To try Layer C, build the experimental variant instead:

```bash
pnpm run package:proposed   # opencode-harness-proposed.vsix
code --install-extension opencode-harness-proposed.vsix --force
```

1. Command Palette → *Preferences: Configure Runtime Arguments*
   (`~/.vscode/argv.json`), then add:

   ```jsonc
   {
     // …existing settings…
     "enable-proposed-api": ["rwanbt.opencode-harness"]
   }
   ```

2. Enable the setting `opencode.experimental.agentSessions`.
3. **Reload** the window. OpenCode sessions then show up under *Chat Sessions*.

The extension guards this layer at runtime
(`typeof vscode.chat.registerChatSessionContentProvider === 'function'` **and**
the setting). Without `argv.json` the layer simply stays off; because
`package.json` declares `enabledApiProposals: ["chatSessionsProvider"]`, a VS
Code that does not grant it may refuse to activate the extension — remove that
line (and the `chatSessions` contribution) if you need Layers A and B only.

## Settings

| Setting | Default | Description |
| --- | --- | --- |
| `opencode.serverLocation` | `auto` | `auto` \| `desktop` \| `binary` \| `none` |
| `opencode.serverUrl` | `""` | Reuse a running server |
| `opencode.serverPassword` | `""` | Basic-auth password for it |
| `opencode.binaryPath` | `""` | `opencode` CLI used as last resort |
| `opencode.desktopCliPath` | `""` | Override the bundled `opencode-cli` |
| `opencode.desktopBinaryPath` | `""` | Override the desktop app path |
| `opencode.model` | `""` | Default `provider/model` |
| `opencode.agent` | `build` | Default agent |
| `opencode.autoApprove` | `reject` | How permission requests are answered |
| `opencode.noSecondarySidebar` | `false` | Move the view to the activity bar |
| `opencode.experimental.agentSessions` | `false` | Layer C |
| `opencode.multiRootStrategy` | `firstFolder` | Working directory in multi-root |

## Development

```bash
pnpm install
pnpm run build              # esbuild bundle -> dist/
pnpm run typecheck
pnpm run test:unit          # node:test over dist-test/**/*.test.cjs
pnpm run test:e2e           # live server: prompt + streamed reply
pnpm run test:integration   # real installed VS Code (see below)
pnpm run test               # unit + integration
pnpm run check:secrets      # secret/PII scan of the working tree
pnpm run check:secrets:history  # … and of every commit in history
pnpm run package            # -> opencode-harness-<version>.vsix
pnpm run verify:package     # assert the .vsix payload is exactly the allowed set
pnpm run package:verified   # package + verify
code --install-extension opencode-harness-*.vsix --force
```

### Security and packaging checks

Two scripts keep the repository and the released artifact honest, and CI runs
both on every push and pull request (`.github/workflows/ci.yml`, matrix
ubuntu/macOS/Windows + a Linux/Xvfb integration job):

- `scripts/check-no-secrets.mjs` scans the working tree **and the whole git
  history** for provider keys (`sk-`, `sk-ant-`, `oc_sk_`, `ghp_`,
  `github_pat_`, `AKIA`, `xoxb-`), private keys, JWTs, `Bearer` tokens, literal
  credential assignments, absolute home paths, e-mail addresses and tunnel
  routes. It exits 1 on any hit and never prints the matched value (masked
  preview only). Flags: `--git` (history), `--range A..B` (one PR),
  `--json out.json` (report without previews), `--all-dirs` (include `dist/`,
  used when scanning an unpacked `.vsix`).
- `scripts/verify-package.mjs` refuses a `.vsix` that contains anything beyond
  `dist/`, `media/`, `package.json`, `README`, `LICENSE` and the four
  user-facing docs — tests, fixtures, logs, `test-artifacts/`, credentials and
  the maintainer docs are all rejected — and then secret-scans that payload,
  including `dist/extension.js`.

Both are wired into `pnpm run package:verified`. See `SECURITY.md` for the
policy, every outbound host, and credential handling; `docs/CROSS-PLATFORM.md`
for the per-platform checklist.

- `pnpm run test:e2e` runs `scripts/e2e-live.mjs`: it attaches to the running
  desktop service if it answers, otherwise spawns a private `opencode-cli serve`
  it owns and always kills, sends `Reply with exactly: PROBE_OK`, and checks the
  streamed text and the stored transcript. `--json` prints a report,
  `--save-events` regenerates `test/fixtures/live-events.json`.
- `pnpm run test:integration` launches the **installed VS Code** (the Electron
  binary behind `code`, resolved with `readlink -f`) twice through
  `@vscode/test-electron`: a plain extension-development launch and one with
  `--enable-proposed-api=rwanbt.opencode-harness` plus
  `opencode.experimental.agentSessions=true`. The checks run inside the
  extension host (`src/integrationSuite.ts`) and a JSON report is read back from
  `test-artifacts/`. Every launch is bounded by `OPENCODE_TEST_TIMEOUT` and its
  process group is killed afterwards. `--extensionTestsPath` is *not* used: on
  1.150 the module is loaded before the extension's priority chain, and
  activating the extension from it cancels the extension host
  (`test/suite/extension.test.ts` keeps a mocha adapter for hosts that run it).
  Without a display, `Xvfb` is started automatically (or `xvfb-run` is used).
  Where the suite cannot run at all (Windows, or a headless Linux box without
  Xvfb) it **skips** with exit code 0 and a GitHub `::notice::` annotation
  instead of failing CI; set `OPENCODE_REQUIRE_INTEGRATION=1` to turn that skip
  back into a failure on the job that is meant to run it, and
  `OPENCODE_SKIP_INTEGRATION=1` to skip deliberately.

## Known limitations

- The extension needs a **trusted** workspace (the agent runs shell commands and
  reads credentials from your home directory); it does not activate in a
  restricted/untrusted workspace, and there is no partial mode.
- `opencode.serverPassword` is stored by VS Code in plain text in
  `settings.json`. Prefer attaching to the desktop service, which supplies its
  own password.
- The sidebar lists sessions created for the current workspace directory.
- When it attaches to the desktop service, that server keeps its own project
  directory; sessions still carry an explicit `location.directory`.
- Attaching to the desktop service depends on reading its registration or on
  `~/.config/opencode/service.json`; with neither, the extension starts its own
  server instead (you then lose the desktop's live session state, not the data:
  sessions live in the same database).
- Layer C depends on a moving proposed API; signatures can change between VS
  Code releases.
- Tool permission requests are answered with `opencode.autoApprove` (default
  `reject`); there is no in-editor approval dialog yet.
- No file picker yet: context is the active file or selection.

---

## Français

**OpenCode dans VS Code** — l'agent [OpenCode](https://opencode.ai) directement
dans l'éditeur, alimenté par le serveur **OpenCode Desktop v2**.

### Trois façons de l'utiliser

- **A — Barre latérale** : chat en flux continu (Markdown sûr, cartes d'appels
  d'outils, liste des sessions, choix du modèle et de l'agent, bouton d'arrêt,
  compteur de contexte, ajout du fichier ou de la sélection courante).
- **B — Participant de chat** : `@opencode` dans Copilot Chat, avec `/new`,
  `/plan` et `/build` ; une session OpenCode par fil de discussion.
- **C — Sessions d'agent (expérimental)** : les sessions OpenCode apparaissent
  dans la liste native des sessions de chat.

### Connexion au serveur OpenCode

L'extension ne réimplémente pas l'agent, elle se connecte au serveur :

1. `opencode.serverUrl` si défini ;
2. sinon le **service de l'application OpenCode Desktop**
   (`opencode-cli serve --service`) : via son fichier d'enregistrement
   `~/.local/state/opencode/service.json` (ou sa copie dans
   `~/.config/ai.opencode.desktop/`), sinon en retrouvant le processus et le port
   du service et en utilisant le mot de passe de `~/.config/opencode/service.json`.
   Vos sessions, modèles et serveurs MCP sont alors partagés : rien n'est lancé ;
3. sinon, un `opencode serve` démarré depuis l'`opencode-cli` **le plus récent**
   embarqué dans OpenCode Desktop (port libre, mot de passe aléatoire, répertoire
   de travail `~/.local/share/opencode-harness/server`, processus arrêté par
   l'extension à la désactivation) ;
4. en dernier recours, `opencode.binaryPath` ou `opencode` du `PATH`.

> Sur une version 2.5.x, `~/.local/state/opencode/service.json` est
> l'**enregistrement** du service, tandis que `~/.config/opencode/service.json`
> porte la **configuration** (dont le mot de passe). Le serveur peut aussi
> refuser de démarrer en sécurité si une commande MCP locale du réglage global
> est introuvable : l'extension lance alors son propre serveur (origine
> `desktop-cli` visible dans le journal).

### Open in Desktop

L'application enregistre le protocole `opencode:` et son routeur utilise
`/server/:clé/session/:id`. L'extension construit
`opencode:///server/<base64url(serverId)>/session/<sessionId>` (clé réservée
`local` pour le serveur de cette machine) puis l'ouvre via `xdg-open`,
`openExternal`, ou en lançant directement le bundle (`/opt/OpenCode` en priorité,
le lanceur `~/.local/bin/opencode-desktop` étant souvent obsolète). Le lien est
copié dans le presse-papiers si aucune méthode n'est disponible.

### Sessions d'agent (C) — activation

Ces sessions nécessitent une API proposée, que VS Code n'accorde que si
l'extension est déclarée :

La version publiée ne déclare **aucune** API expérimentale : une extension qui
en déclare une sans l'avoir obtenue est refusée au démarrage. Pour essayer la
couche C, construire la variante expérimentale :

```bash
pnpm run package:proposed   # opencode-harness-proposed.vsix
code --install-extension opencode-harness-proposed.vsix --force
```

1. Palette de commandes → *Preferences: Configure Runtime Arguments*
   (`~/.vscode/argv.json`) et ajouter :

   ```jsonc
   {
     // … réglages existants …
     "enable-proposed-api": ["rwanbt.opencode-harness"]
   }
   ```

2. Activer le réglage `opencode.experimental.agentSessions`.
3. **Recharger** la fenêtre. Les sessions OpenCode apparaissent alors dans
   *Chat Sessions*.

La couche est protégée à l'exécution (présence de l'API proposée **et** réglage
activé) : sans `argv.json` elle reste simplement désactivée. Comme
`package.json` déclare `enabledApiProposals: ["chatSessionsProvider"]`, un
VS Code qui ne l'accorde pas peut refuser d'activer l'extension ; dans ce cas,
retirez cette ligne (et la contribution `chatSessions`) pour ne garder que les
couches A et B.

### Commandes, réglages, développement

Voir les tableaux ci-dessus (`OpenCode: …`). Réglages : `opencode.serverLocation`,
`serverUrl`, `serverPassword`, `binaryPath`, `desktopCliPath`,
`desktopBinaryPath`, `model`, `agent`, `autoApprove`, `noSecondarySidebar`,
`experimental.agentSessions`, `multiRootStrategy`.

Développement :

```bash
pnpm install
pnpm run build && pnpm run typecheck
pnpm run test:unit          # 72 tests node:test
pnpm run test:e2e           # serveur réel : envoi d'un prompt, réponse en flux
pnpm run test:integration   # VS Code réellement installé (2 lancements)
pnpm run package            # .vsix
code --install-extension opencode-harness-*.vsix --force
```

### Limites connues

- Espace de travail **de confiance** requis (l'agent exécute des commandes).
- La barre latérale liste les sessions du répertoire courant.
- Si l'extension se rattache au service desktop, celui-ci garde son propre
  répertoire de projet ; les sessions portent malgré tout un
  `location.directory` explicite.
- Sans fichier d'enregistrement ni fichier de configuration, l'extension démarre
  son propre serveur (les sessions restent dans la même base, seule l'activité en
  direct du desktop n'est plus partagée).
- La couche C dépend d'une API proposée mouvante.
- Les demandes de permission d'outils sont traitées selon `opencode.autoApprove`
  (refus par défaut) ; pas encore de dialogue d'approbation dans l'éditeur.
- Pas encore de sélecteur de fichiers : le contexte est le fichier ou la
  sélection courante.

## License

MIT © Rwanbt. OpenCode itself is © its authors and is not bundled here.
