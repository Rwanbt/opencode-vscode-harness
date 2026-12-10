# Connect your phone — OpenTunnel remote access + pairing QR code

Reproduction of OpenCode **Desktop v2 → Settings → Pairing → "Pair a device"** for the VS Code extension: a
QR code that lets the OpenCode mobile app (or any browser) reach *the OpenCode session the extension is
talking to* from anywhere over the internet.

The desktop's own dialog is built from these renderer sources (extracted from the desktop `.js.map`
`sourcesContent` into `/tmp/ocsrc`): `gui-plugins/src/pairing/{page.tsx,machine.ts,remote.ts,contract.ts}`.
Everything below was read there, in the `opencode-cli` binary (Bun-compiled, with `@opentunnel/client`
0.6.2 and the server inlined), and confirmed live against the local OpenCode Desktop 2.5.1 server.

---

## 1. How the desktop does it (findings)

### 1.1 The QR code does **not** contain a tunnel URL

`pairing/page.tsx` encodes this JSON, and nothing else:

```json
{"code":"<pairing code>","urls":["https://<route>.<tunnel-host>"]}
```

- Rendered with the desktop's own encoder (`packages/util/src/qr.ts`, byte mode, EC level **L**,
  `renderSVG(payload, { border: 4 })`, black on white regardless of theme — a dark theme made the Android
  scanner fail).
- The same JSON is what `opencode pair [--remote]` prints as a QR code
  (`yV(JSON.stringify({code:c.code, urls:p}))` in `cli.pair`), where `p` is the server's URLs whose hostname
  is not local ("`p=l.filter((i)=>!I2(new URL(i).hostname))`"). Desktop does **not** apply that filter: it
  uses the HTTPS origin among `urls` (`remoteAddress()`), or an address the user typed
  (`opencode pair --url https://…`, HTTPS only, no credentials/query/fragment).
- `code` comes from the server: `POST /api/pair` → `{ code, expires_in }`, a 16-byte `base64url` token
  stored in a cache with **`KN = 5` minutes** TTL (`ServerPairing` in the server: `Ap(16).toString("base64url")`,
  `expires_in: JL(KN)`), **single use** (`ahH(H, A, …)` invalidates on consume). `opencode pair` prints
  "Links work once and expire in 5 minutes."
- The link itself is `https://<tunnel-host>/auth/connect/<code>` (`new URL('/auth/connect/'+code, url)`).
  Redeeming it: a browser (`Accept: text/html`) gets a **session cookie** (`HttpOnly`, `SameSite=Lax`,
  `Max-Age` = the server session lifetime) and a redirect to `/`; a JSON client gets `{ token }` to use as
  the server password (Basic auth, user `opencode`). An expired/reused code answers `401
  "Pairing link expired or already used"`.
- So the QR code is **not** a credential leak: the code is short-lived and single-use, and the URL itself
  still requires the server password which is only handed over when the code is redeemed.

### 1.2 The tunnel is *OpenTunnel*, started by the OpenCode **server**, not by the GUI

- The HTTPS URL in `urls` exists only while the server serves **remote access**. The server's `serve`
  command does, after it is listening (`chunk` `serve`):

  ```js
  if (serviceRegistered && config.remote !== undefined && addressIsNotLoopback(address)) {
    const route = config.remote.route;
    const target = `127.0.0.1:<port>`;          // 0.0.0.0 / :: bind → 127.0.0.1 plus the ephemeral port
    const tunnel = OpenTunnelClient.tunnel.connect({ routes: { [route]: target } });
    onURL(`https://${route}.${tunnel.tunnel.hostname}`);
    await tunnel.closed;
  }
  ```

  with retry 1 s → 30 s ("remote access tunnel unavailable; retrying"), and a terminal state
  "remote access tunnel stopped; run `opencode service set remote true` to retry". Only a service
  registration (`serve --service`) starts it — a plain standalone `serve` does not, which is why
  `opencode pair --remote` first makes the CLI run the server as the background service.
- Provider: **`@opentunnel/client` 0.6.2** ("OpenTunnel SDK for Bun: expose local services through a blind
  TLS tunnel", `git+https://github.com/anomalyco/opentunnel.git`), API `https://opentunnel.xyz`
  (overridable with `OPENTUNNEL_API`). The bridge is a **WebSocket** to `/api/tunnel/:id/connect`
  ("This endpoint upgrades to the opentunnel WebSocket protocol", `opentunnel` / `tunnel.ws.v1`). The relay
  (not this machine — nothing local listens on 443) terminates TLS with a certificate it issues for
  `<route>.<tunnel-host>` and forwards the plain stream over that WebSocket to the local target. Hostnames
  seen live: `<route>.<tunnel-id>.opentunnel.xyz`, where `<tunnel-id>` is this profile's tunnel id and
  `<route>` is this machine's per-session route (`~/.local/share/opentunnel/default/tunnel.json`:
  `{ id, hostname, certificateExpiry }`). Both are machine-specific and are redacted here — never commit
  a real pair.
- Identity files (persisted by `OpenTunnelStorage.xdg()`): `tunnel.json`, `token`, `private-key.pem`,
  `certificate.pem`, `chain.pem` in `~/.local/share/opentunnel/default/` (mode 0700/0600) — a **profile
  `default`** created once by
  `tunnel.ensure()` (create tunnel → ECDSA P-256 key + CSR → `tunnel.bindCertificate` → poll
  `tunnel.getCertificate` every 2 s), reused afterwards. That is why the first enable "can take a minute".
- Client events: `created`/`connecting`/`attached`/`reconnecting`/`stopped`, `connection-opened`,
  `connection-closed`, `routes-changed`, `route-conflict`, `certificate-renewed`. **There is no
  per-device event**: neither the desktop nor anyone else can list "connected devices".

### 1.3 How it is turned on and off

- Desktop main (pairing contract, `contract.ts`): `remote()` → "Whether remote access is on: the background
  service serves an OpenTunnel address", `setRemote(bool)` → "Turns remote access on or off, **then starts
  the background service again**". Its implementation configures the service with the CLI, i.e.
  `opencode service set remote true|false`.
- `opencode-cli service set remote true` (`cli.service-config.write`) writes
  `$XDG_CONFIG_HOME/opencode/service.json`:

  ```json
  { "remote": { "route": "<16 hex chars>" }, … }
  ```

  where `route = randomBytes(8).toString("hex")`, and every other key is preserved (`disabled`, `hostname`,
  `port`, `password`, `cors`, `env`). `service get` shows `{ "remote": {} }` when unset. The managed
  service **re-reads the configuration and restarts itself**, which is what starts the tunnel.
- `opencode pair --remote [--yes]` does the same dance from the CLI: consent → `service set remote true` →
  `service ensure` → poll `GET /api/info` once per second for up to **3 minutes** until a URL whose hostname
  is `<route>.<tunnel host>` appears ("Timed out waiting for the remote tunnel; run `opencode pair --remote`
  again to retry. Behind an HTTP proxy, give the background service its address with `opencode service set
  env HTTPS_PROXY <url>` …") → `POST /api/pair` → print links + QR code.
- Turned off with `service set remote false` (the desktop switch) — the restarted service does not start a
  tunnel and paired devices lose the address.

### 1.4 Status and pairing code lifetime

- Status = the server's own `/api/info`:

  ```json
  { "version": "2.5.1", "urls": ["http://127.0.0.1:49374", "https://<route>.<tunnel-id>.opentunnel.xyz"], … }
  ```

  The HTTPS entry **is** the tunnel (`remote/src/remoteAddress`). Desktop polls it (`TUNNEL_RETRIES = 180`, one
  second apart, 10 s timeout each, i.e. 3 minutes) while the dialog says "Setting up remote access… This can
  take a minute."
- Pairing codes: 5 minutes, single use. Desktop replaces the code before it expires (dialog countdown
  "Expires in m:ss", `Refresh` button, `tick` event so a sleeping window replaces an expired code at once).
- Displayed link: the tunnel origin (or the chosen address); "Copy link" copies it.

### 1.5 Server endpoints involved (2.5.1)

| Endpoint | Meaning |
| --- | --- |
| `GET /api/info` | `{ version, pid, hostname?, urls, paths, capabilities? }` — `urls` includes the tunnel while it is up (Basic auth when a password is configured) |
| `POST /api/pair` | → `{ code, expires_in }` (5 min, single use); `403` when the server withholds pairing |
| `GET /auth/connect/:code` | redeem: browser → cookie + redirect, JSON → `{ token }` (`401` once used/expired) |
| `GET /api/experimental/browser/tunnel` | **unrelated**: the WebSocket tunnel for the desktop's embedded browsers (per-attachment tickets) |

No `/openapi.json` endpoint starts, stops or reports the tunnel: it is not a server feature but the
*process's* behaviour driven by `service.json`. `~/.config/opencode/service.json` on this machine already
had `remote.route = <16 hex chars>`, and live checks confirm the shape above:

```
$ curl -s -u opencode:*** $URL/api/info | jq .urls
["http://127.0.0.1:49374","https://<route>.<tunnel-id>.opentunnel.xyz"]
$ curl -o /dev/null -w '%{http_code}' https://<route>.<tunnel-id>.opentunnel.xyz/        # 200
$ curl -o /dev/null -w '%{http_code}' https://<route>.<tunnel-id>.opentunnel.xyz/api/info # 401 (password required)
```

---

## 2. How the extension reproduces it

`src/core/tunnel.ts` (vscode-free, unit-tested) + wiring in `src/chatView.ts` / `src/extension.ts`;
QR encoder in `src/core/qr.ts` (port of the desktop's encoder, no dependency, so both sides draw the same
modules; verified by round-tripping through an independent decoder).

### 2.1 Same mechanism, whichever server we use

The extension talks to **the desktop's background service** (usual case) or to **a `serve` process it
spawned**. Remote access is a property of that server, so:

1. `tunnel-start` asks the server: `GET /api/info`.
   - HTTPS URL present → the tunnel already exists (the desktop's own switch is on): adopt it, mint a code.
   - otherwise → run the CLI the way the desktop's main process does:
     `opencode-cli service set remote true` (bundled desktop CLI, else `opencode.binaryPath`, else `opencode`
     on `PATH`), then `service restart` when a service was already running.
2. A spawned `serve` reads `service.json` only at startup (unlike `serve --service`, which restarts itself),
   so the host re-opens its own server (the `opencode.restartServer` path) before waiting. (The CLI's
   `pair --remote` instead insists on the background service, which restarts itself.)
3. Wait for `GET /api/info` to advertise `https://…` — 1 s interval, **3 minutes** (the CLI's own numbers).
4. `POST /api/pair` → build `{"code","urls"}` (desktop rule: LAN URLs if any, else the tunnel), render the QR
   code with `renderSvg(payload, { border: 4 })`, post `tunnel` `on`.
5. Refresh the code 20 s before it expires (and replace it if the window slept through the expiry).
6. `tunnel-stop` → `opencode-cli service set remote false` **only if this view turned it on**; a tunnel the
   desktop turned on is left alone and the message says how to turn it off.
7. `deactivate` / view dispose → same stop, best effort.

Consent: `opencode service set remote true` — the command the desktop's own switch uses — does **not** ask
(only `opencode pair --remote` does, with its "This will expose your OpenCode server to the internet…"
prompt and `--yes`, and it writes the same key). Exposing the server is therefore the user's explicit click
on **Start phone access** in the phone panel, and the panel says so before it acts. (`opencode pair
--remote` records `remoteAccepted: true` in `service.json`; the extension does not pretend to, so
`service get` keeps showing only `remote: {}`.)

Policy and proxies: a configuration policy denying `experimental.server.pair` makes `opencode pair` refuse
with "Blocked by configuration policy: remote access is turned off"; the extension surfaces any such CLI
error text verbatim in `tunnel.message` instead of guessing. Behind a proxy, the
service needs `opencode service set env HTTPS_PROXY <url>` (the CLI's own hint is surfaced on timeout).

### 2.2 How the phone connects

1. Phone has the **OpenCode** app (Android/iOS) or any browser.
2. In VS Code: click the phone button → **Start phone access** → scan the QR code with the app
   (or copy the link and open it in the phone's browser).
3. The app reads `{"code","urls"}`, picks a URL, and opens `https://<route>.<host>/auth/connect/<code>` with
   `Accept: application/json` — the server answers `{ token }`, the app keeps it as the connection password.
   A browser instead receives the session cookie and lands on the web app.
4. The phone then talks to that HTTPS origin like any OpenCode client; the session created by VS Code is in
   the same server, so it continues the same conversation.
5. The link is good for **one device, 5 minutes**; the panel replaces it automatically. Turning phone access
   off (`Stop phone access`, closing the window, or disabling the extension) runs `service set remote false`:
   the address disappears and already-paired devices cannot reconnect until a new code is redeemed.

Limits: the tunnel exposes **the whole OpenCode server** (all sessions of that server, not just this
window's), protected by the server password; per-device information is not available from OpenTunnel (no
route to list connected peers), so `devices` is always empty — the desktop cannot show it either.

---

## 3. Protocol

Declared in `src/webview/protocol.ts` (add-only).

### 3.1 Webview → host

| `type` | Payload | Host does |
| --- | --- | --- |
| `tunnel-status` | `{}` | replies with the current `tunnel` state; when nothing is running and the server advertises an HTTPS URL (tunnel turned on by the desktop), adopts it and mints a code |
| `tunnel-start` | `{}` | enable remote access if needed (see §2.1), wait for the tunnel, mint a pairing code → `tunnel` `on` |
| `tunnel-stop` | `{}` | turn remote access off **if this view turned it on**, clear the code → `tunnel` `off` |

### 3.2 Host → webview

```ts
{ type: 'tunnel',
  status: 'off' | 'starting' | 'on' | 'error',
  url?: string,          // https://<route>.<tunnel-host>, no trailing slash
  qrSvg?: string,        // <svg xmlns=… viewBox=…><rect fill="white"/><path fill="black" d="…"/></svg>
  qrPayload?: string,    // '{"code":"<base64url>","urls":["https://…"]}' — exactly what the QR encodes
  expiresAt?: number,    // epoch ms, code minted at TTL 5 min
  message?: string,      // 'starting': "Setting up remote access…"; 'error': the cause; 'off': why a tunnel stays
  devices?: Array<{ name: string; connectedAt: number }> }   // always [] today (see §2.2)
```

Sent after `ready` (the host asks the server once, read-only) and on every change: `starting` → `on` →
`off`/`error`, and again on each automatic code refresh (`on`, new `qrPayload`/`qrSvg`/`expiresAt`).

The SVG contains `<svg>`, `<rect>` and `<path>` only (no script, style, `href` or event attributes), which is
what the webview's sanitiser (`mobile.ts` `safeSvg`) keeps. Being the complete graphic, its `viewBox` scales
with the container.

### 3.3 Secrets

- The pairing code is short-lived and single-use; the server password is **never** in `tunnel`, the payload,
  the QR code, the logs or `opencode._test.tunnel`.
- `service.json` is written by the CLI (mode 0600), never by the extension in normal operation.

---

## 4. Tests

- `src/core/tunnel.test.ts` (unit): URL/HTTPS-origin selection, payload building and loopback filtering,
  `/auth/connect` links, countdown, `service.json` read/write (`remote.route` like the CLI), `service status`
  parsing, the `service set` + `restart` sequence, and the `TunnelService` state machine (adopt an existing
  tunnel, enable through the CLI then stop, leave a desktop-owned tunnel alone, CLI refusal → `error`, wait
  timeout with the CLI's guidance, code refresh, `tunnel-status` adoption, idempotent start).
- QR: round-tripped through `jsQR` (an independent decoder) at versions 1–6; readable at every payload size
  used here (v5 for the standard tunnel payload at the time of writing).
- `src/integrationSuite.ts` "tunnel: phone-access state and pairing payload shape": read-only check of the
  probe `opencode._test.tunnel` (never turns remote access on), verifying `status ∈ {off,starting,on,error}`,
  the `{"code","urls"}` payload, and that no password is in it. Live run: `status=on
  url=https://<route>.<host> qr=12903 chars` — 13 passed, 0 failed.
- Live end-to-end run (this machine, `opencode-cli service set remote true|false` exactly as the host does
  it): tunnel advertised 1 s after the service restart; through it, `POST /api/pair` → code redeemed at
  `GET /auth/connect/<code>` answered **200** once and **401** the second time (single use confirmed);
  memory of the same URL without credentials → **401**; after `service set remote false` the service stopped
  and the tunnel URL stopped answering (connection refused, status `000`). Everything was restored afterwards
  (`service set remote true`, `service start`).
- Live run of **this module** against that service (`TunnelService` + `pairingConnectURL`, no CLI involved
  because the tunnel was already advertised): `status: on`, payload `{"code":"<22 chars>",
  "urls":["https://<route>.<host>"]}`, `expiresAt − now = 299 993 ms` (the server's 5 minutes); the generated
  SVG decoded **back to exactly that payload** by jsQR; `https://<tunnel>/auth/connect/<code>` answered
  **200 with a 54-character token**, the same link a second time **401**; `stop()` left the desktop-owned
  tunnel alone and said so. (No tunnel is left behind: the desktop's own setting still has it on, which is
  the state we found.)
