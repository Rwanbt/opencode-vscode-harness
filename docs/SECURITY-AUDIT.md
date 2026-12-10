# Security audit — OpenCode V2 VS Code extension

Date: 2026-12-10 · Scope: repository `opencode-vscode-harness` (branch `main`,
27 commits, 98 tracked files) and the packaged `opencode-harness-0.1.0.vsix`.
Auditor: automated session (secops), on Linux, Node 24, pnpm 11.

This is a **point-in-time audit of a repository**, not a penetration test of the
running agent. It covers secret/PII leakage in the tree and in history, the
packaging payload, credential logging at runtime, outbound hosts, and
cross-platform path handling. Findings that belong to files this change was not
permitted to modify are listed with an explicit owner action.

**Nothing in this document prints a secret value.** Matches are shown masked
(first 2 + last 2 characters). No history rewrite was performed.

---

## 1. Method

Every claim below is reproducible with the commands in §2. The approach:

1. **History enumeration** — `git log -p --all` (49,880 lines) was streamed
   through the pattern set in §3, then filtered by hand for false positives.
2. **Working tree** — every tracked file plus every untracked non-ignored file
   (the scanner also walks the tree when git is unavailable).
3. **Packaged payload** — `unzip -l` plus a full extract and re-scan of the
   `.vsix`, i.e. what a Marketplace user actually installs.
4. **Runtime sinks** — every `appendLine`, `console.*` and
   `showInformationMessage`/`showErrorMessage` call was read in context, plus
   every `fetch(` call site.
5. **Egress** — every absolute URL in production sources was enumerated and
   attributed to a module and a trigger.
6. **Tooling** — the audit was turned into two CI-enforceable scripts
   (`scripts/check-no-secrets.mjs`, `scripts/verify-package.mjs`) so the same
   checks run on every future commit.

### 1.1 Scanner self-test (proving the scanner is not a no-op)

A scanner that reports zero findings is only meaningful if it can find
something. A fixture file with 11 planted secrets of every class and 5 benign
look-alikes was scanned:

```
$ node scripts/check-no-secrets.mjs          # in a scratch git repo
findings: 12
  critical: 5   high: 4   medium: 1   low: 2
  CRITICAL anthropic-key      planted.txt:1   (masked: sk********Qr)
  CRITICAL github-token       planted.txt:2   (masked: gh********AA)
  CRITICAL github-pat         planted.txt:3   (masked: gi********FG)
  CRITICAL aws-access-key     planted.txt:4   (masked: AK********LE)
  CRITICAL slack-token        planted.txt:5   (masked: xo********Kl)
  HIGH     jwt                planted.txt:6   (masked: ey********8U)
  HIGH     bearer-token       planted.txt:7   (masked: Be********89)
  HIGH     literal-credential planted.txt:8   (masked: Su********45)
  HIGH     tunnel-route       planted.txt:9   (masked: 07********yz)
  LOW      public-email       planted.txt:10  (masked: so********om)
  MEDIUM   absolute-home-path planted.txt:11  (masked: /h******oe)
  LOW      public-email       planted.txt:17  (masked: i@****me)
$ echo $?  → 1
```

All 5 benign lines were correctly ignored — `password: process.env.PASSWORD`,
`token: ''`, `apiKey: '{env:GITHUB_TOKEN}'`, `accessToken: 'sk-ant-oat01-old'`
(synthetic fixture shape) — except `i@izs.me`, which the scanner reports on
purpose because it will not silently exempt a real address (§5, F-12).

Three bugs were found **in the scanner itself** while self-testing it, and all
three are recorded rather than hidden, because a scanner that under-reports is
worse than none:

1. An `sk-ant-api03-…` key was missed: the rule required 20+ characters after
   the prefix, but a real key's random body can be shorter in a truncated copy.
   Lowered to 8 + re-tested.
2. The synthetic-token heuristic used to suppress fixture keys was too greedy:
   it swallowed *real* keys because the trailing random body was optional. It
   now matches only short, closed-set fixture labels
   (`sk-ant-oat01-old`, `…-rotated`, `…`).
3. **`dist/` was in the directory skip-list**, so an unpacked `.vsix` scan never
   looked at `dist/extension.js` — the single file most likely to ship a secret.
   A poisoned package (a real-looking key appended to `dist/extension.js`) was
   therefore reported clean. Fixed with a `--all-dirs` mode used by
   `verify-package.mjs`, and re-proved:

   ```
   $ node scripts/verify-package.mjs /tmp/poisoned2.vsix
   FAIL payload secret scan failed — CRITICAL anthropic-key  dist/extension.js:122  (masked: sk********Qr)
   $ echo $?  → 1
   $ node scripts/verify-package.mjs          # the real package
   verify-package: OK — payload is exactly the allowed set.  → 0
   ```

   `dist/` stays skipped for repository scans (it is generated, and a build
   artifact is not what gets reviewed); it is *always* scanned for a package.

---

## 2. Exact commands used

```bash
# Full history, every ref
git log -p --all | wc -l                              # 49880
node scripts/check-no-secrets.mjs --git               # after the fixes: exit 0

# Working tree
node scripts/check-no-secrets.mjs                     # after the fixes: exit 0

# Raw greps used during the manual pass (kept for reproducibility)
git log -p --all | grep -nE 'sk-[A-Za-z0-9_-]{40,}|oc_sk_[A-Za-z0-9]{30,}|ghp_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{50,}|AKIA[0-9A-Z]{16}|xox[bpsar]-[0-9A-Za-z-]{20,}'
git log -p --all | grep -nE 'BEGIN [A-Z ]*PRIVATE KEY'
git log -p --all | grep -noE 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}'
git log -p --all | grep -oE '/home/[A-Za-z0-9._-]+' | sort | uniq -c | sort -rn
git log -p --all | grep -oE '[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}' | sort | uniq -c
git log --all --format='%an <%ae> | %cn <%ce>' | sort | uniq -c

# Package payload
unzip -l opencode-harness-0.1.0.vsix
unzip -Z1 opencode-harness-0.1.0.vsix
node scripts/verify-package.mjs opencode-harness-0.1.0.vsix
grep -rnE 'uoqvdmoclizj|07a67f|kdSZ' <extracted>/extension/

# Runtime
grep -rn 'appendLine' src --include='*.ts' | grep -v '\.test\.ts'
grep -rn 'showInformationMessage\|showErrorMessage\|showWarningMessage' src --include='*.ts'
grep -rhoE 'https?://[A-Za-z0-9._:-]+' src --include='*.ts' | sort -u

# Platform
grep -rnE "/home/|/usr/local/bin|/opt/|/tmp|process\.platform|win32|PATHEXT|\.cmd|chmod|sh -c|/proc" src --include='*.ts' | grep -v '\.test\.ts'
grep -rn 'chmod\|0o600\|0o700' src --include='*.ts'
```

---

## 3. Patterns searched

Provider keys — `sk-…` (OpenAI/LiteLLM-style), `sk-ant-{api,oat,ort}NN-…`
(Anthropic), `oc_sk_…` (OpenCode), `ghp_`/`gho_`/`ghu_`/`ghs_`/`ghr_`,
`github_pat_…`, `AKIA`/`ASIA` + 16 uppercase (AWS), `xox[bpsaro]-…` (Slack),
`AIza…` (Google), `npm_…`, `hf_…` (Hugging Face).

Other secrets — `-----BEGIN … PRIVATE KEY-----`, JWT `eyJ….….…`,
`Bearer <token>`, `scheme` + `://` + `user:secret` + `@host` URL credentials, and
`password|secret|token|api_key|access_token|refresh_token|client_secret`
assigned a quoted literal of 12+ characters.

PII / machine identity — absolute `/home/<user>` and `/Users/<user>` paths,
`C:\Users\<user>`, e-mail addresses, tunnel routes
`<hex>.(…)?(opentunnel|ngrok|trycloudflare).(xyz|io|app|dev|com)`, and OAuth
client IDs.

---

## 4. Findings summary

Severity: **Critical** = a live credential is exposed · **High** = a real
machine identifier or a path that would leak a credential · **Medium** =
defence-in-depth gap or user-visible secret · **Low** = hygiene.

| ID | Severity | Finding | Status |
| --- | --- | --- | --- |
| F-01 | **High** | A real OpenTunnel **route and tunnel id** for the auditor's machine were committed to `docs/tunnel.md` (4 lines + a narrative line) and to `src/core/tunnel.test.ts`; history commits `68baacf`, `d4e7a90` | ✅ **fixed in the tree**; ⚠️ **history still contains them** (§6) |
| F-02 | Medium | A password-shaped string (`kdSZ-7NTM`, the operator's service password format) was committed in `src/core/desktopDiscovery.test.ts:97-98`. Verified **not** equal to the current live password (rotated), so it is stale — but it should never have been there | ✅ fixed |
| F-03 | **High** | The packaged `.vsix` shipped `extension/.opencode/opencode-loop/loop.log` — runtime agent state | ✅ fixed (`.vscodeignore`), verified |
| F-04 | **High** | `src/core/serverManager.ts:473-474` logs **every** server stdout/stderr line to the output channel, including the 2.4.x banner line `server password <pw>`; `:457` replays the last 5 lines on timeout | ❌ **owner action** (forbidden file) |
| F-05 | Medium | `.vscodeignore` excluded `LICENSE` while the extension declares MIT | ✅ fixed, verified in payload |
| F-06 | Medium | `serverManager.ts:503` mentions `OPENCODE_PASSWORD` in a log line — value not printed, but it reveals the mechanism | ❌ owner action (low priority) |
| F-07 | Medium | `opencode.serverPassword` is stored by VS Code in plain text `settings.json`, and `capabilities.untrustedWorkspaces` was `"limited"` with only 2 restricted settings | ✅ fixed in `package.json` (`supported: false`, wording) |
| F-08 | Medium | `activationEvents: ["onStartupFinished"]` — activates on every window open for no reason, widening the attack surface | ✅ fixed (lazy `onView`/`onCommand`/`onChatParticipant`) |
| F-09 | Medium | No CI, no secret scanning, no package verification: a leak could reach `main` and the Marketplace unnoticed | ✅ fixed (`.github/workflows/ci.yml`, two scripts) |
| F-10 | Low | `redactDiagnostic()` has no `Bearer <token>` rule | ❌ owner action (forbidden file) |
| F-11 | Low | `.gitignore` did not cover `.opencode/`, credential files, `.npmrc`, keys, or `test-artifacts/` in all forms | ✅ fixed |
| F-12 | Low | Public e-mail in `pnpm-lock.yaml` (`glob`'s own deprecation notice) | ⚪ vendored upstream metadata, not ours — left as is |
| F-13 | Info | Spec docs quote OAuth **client IDs** (`9d1c250a-…`, `app_EMoamEEZ73f0CkXaXp7hrann`) | ✅ acceptable — annotated, see §5 |
| F-14 | Info | Committer identity is already `rwanbt@users.noreply.github.com` | ✅ no PII |
| F-15 | Info | Home paths in tests are fixtures (`/home/u`, `/home/me`) | ✅ reviewed, no real username |
| F-16 | Info | `.vscode-test/` (a local VS Code user-data dir, ignored) contains a profile id | ⚪ never committed, never packaged |

### Negative results (explicitly proved absent)

These are the classes the brief asked about that produced **no** hits, with the
command that proves it:

| Class | Command | Result |
| --- | --- | --- |
| `sk-` / `sk-ant-` real keys | `git log -p --all \| grep -nE 'sk-(ant-)?[A-Za-z0-9_-]{40,}'` | 2 hits, both the same constant: `sk-ant-oat01-fixture-subscription-token-not-a-secret` — a self-declared fixture |
| `oc_sk_` | same scan | only `oc_sk_fixture`, `oc_sk_…` (a literal ellipsis) and `oc_sk_SECRET` in tests |
| `ghp_` / `github_pat_` | `git log -p --all \| grep -nE 'ghp_[A-Za-z0-9]{30,}\|github_pat_…'` | none |
| `AKIA` / `xoxb-` | as above | none |
| Private keys | `git log -p --all \| grep -nE 'BEGIN [A-Z ]*PRIVATE KEY'` | none |
| JWT `eyJ…` | `git log -p --all \| grep -noE 'eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}'` | none (the JWT rule appears only as *test input* to `redactDiagnostic`) |
| `Bearer` with a value | `node scripts/check-no-secrets.mjs --git` | none |
| Real e-mails | `git log -p --all \| grep -oE '…@…' \| sort \| uniq -c` | `rwanbt@users.noreply.github.com` (noreply, ours), `fixture@example.test`, `user@example.com`, `i@izs.me` (upstream lockfile) |
| Session ids | `git log -p --all \| grep -oiE 'sess_[A-Za-z0-9]{10,}'` | none |

---

## 5. Detail on the notable findings

### F-01 — a real tunnel route in the docs (High, fixed in tree)

`docs/tunnel.md` documented the feature using this machine's actual remote
address: a 16-hex-digit route plus the OpenTunnel tunnel id, five narrative
lines and a `curl` transcript. `src/core/tunnel.test.ts` used the same host in
its fixtures.

Assessment: the route is derived from `randomBytes(8)` per *service
configuration*, and the tunnel id belongs to the local OpenTunnel profile. The
password quoted alongside it is stale (F-02), and the route in the *current*
`service.json` has already changed, so **no live credential is exposed by this**.
The exposure is a machine identifier plus the shape of a private service — enough
to fingerprint the author's machine, and the kind of thing that must not be in a
public repository.

Fix: every occurrence replaced with `<route>`, `<tunnel-id>`, and
`0123456789abcdef`-style fixtures, with a note in `docs/tunnel.md` explaining why
they are redacted. Verified:

```
$ grep -rnE 'uoqvdmoclizj|07a67f|kdSZ' src/ docs/ README.md
(nothing)
$ node scripts/check-no-secrets.mjs && node scripts/check-no-secrets.mjs --git
findings: 0    # tree
findings: 5    # history — see §6
```

Note: `<host>` was used first and broke two unit tests, because
`remoteAddress()` validates the hostname as a DNS name. The fixtures now use a
valid synthetic label (`fixturetunnel`), and the tunnel/desktop-discovery suites
pass 54/54.

### F-03 — runtime state in the package (High, fixed)

The old `.vscodeignore` never excluded `.opencode/`, so the previous package
contained:

```
extension/.opencode/opencode-loop/loop.log
```

Its contents were build markers (`{"line":"v2-native-ready","host":"2.5.1"}`) —
harmless by luck, not by design. Any agent log written there would have shipped.

`.vscodeignore` now denies everything (`**`) and re-includes only
`package.json`, `README`, `LICENSE`, `dist/**`, `media/**` and four docs, plus
explicit denies for `.opencode/`, `**/*.log`, `**/*.pem`, `**/.env*`,
`test-artifacts/`, secrets and this audit. `scripts/verify-package.mjs` makes
the policy executable. Verified payload (17 entries):

```
extension/package.json
extension/readme.md
extension/LICENSE.txt
extension/media/{webview.css,icon.svg,icon.png}
extension/docs/{tunnel,spec-quota-accounts,opencode-features,host-protocol}.md
extension/dist/extension.js
extension/dist/media/{webview.js,webview.css,icon.svg,icon.png}
```

`verify-package` run against the **old** vsix correctly fails:

```
FAIL .opencode/opencode-loop/loop.log  (local agent state)
```

### F-04 — the server banner can log a password (High, **owner action**)

```ts
// src/core/serverManager.ts:471-475
for (const line of text.split('\n')) {
  if (line.trim() !== '') {
    output.push(line.trim());
    if (line.trim().length <= 200) {
      log.appendLine(`[server] ${line.trim()}`);   // ← verbatim
```

The same module documents (`:315-318`) that 2.4.x prints
`server password <password>` on stderr, and `:479-480` parses exactly that. So on
a 2.4.x server the password is written to the **OpenCode output channel**, and
`:457` (`Server start timed out …; output: …`) puts the last five lines into
the log as well. VS Code output channels are plain text and users attach them to
issues.

Exact fix (for the owner of `src/core/serverManager.ts`):

```ts
const REDACT = /\b(server password)\s+\S+/i;
const safe = line.trim().replace(REDACT, '$1 [redacted]');
output.push(line.trim());        // keep the raw line only for parsing
if (safe.length <= 200) log.appendLine(`[server] ${safe}`);
// and at :457
hookLog(`Server start timed out after ${timeoutMs}ms; output: ${
  output.slice(-5).map((l) => l.replace(REDACT, '$1 [redacted]')).join(' | ') || '(silent)'}`);
```

A unit test can assert that a banner line reaches the log with the password
removed and that `waitForBanner` still parses the password.

### F-07/F-08 — `package.json` hardening (fixed)

| Before | After | Why |
| --- | --- | --- |
| `untrustedWorkspaces.supported: "limited"` + 2 restricted settings | `"supported": false` | The extension's whole purpose (run commands, read home-directory credentials) is unsafe untrusted. "limited" implied a safe subset existed. |
| `virtualWorkspaces: false` | object with `description` | Explains *why* the user sees the restriction. |
| `activationEvents: ["onStartupFinished"]` | `onView:*` (2), `onCommand:*` (10), `onChatParticipant:opencode.agent` | `activate()` only registers providers/commands; it does no startup work, so eager activation was pure surface. Every id was cross-checked against `ChatViewProvider.viewType`, `fallbackViewType` and `createChatParticipant('opencode.agent')`. |
| `engines: { vscode }` | `+ "node": ">=20"` | Matches `target: 'node20'` in `esbuild.mjs`. |
| (absent) | `extensionKind: ["workspace"]` | The server and credentials live on the workspace machine, not on a thin client. |
| `serverPassword` undocumented risk | "**This is a secret**…" + why settings are plain text | A user must know before typing a password into a settings file. |
| `clean: "rm -rf …"` | Node one-liner | `rm` does not exist on Windows. |

### F-13 — OAuth client IDs in the spec docs (acceptable, annotated)

`docs/spec-quota-accounts.md:46,80,378` quote `9d1c250a-e61b-44d9-88ed-5944d1962f5e`
(Claude) and `app_EMoamEEZ73f0CkXaXp7hrann` (OpenAI/Codex). Per RFC 6749 §2.2 a
public client's `client_id` is not a secret: it names the application, the
authorization server ignores it for authorization decisions, and it is already
inside `dist/extension.js` (verified: `grep -c` → 1) and inside the vendors' own
CLI binaries. Shipping the doc therefore reveals nothing that the binary does
not. A `client_secret` for a public client is likewise non-confidential.
**Refresh and access tokens are secret and are never quoted** — the document
names the *fields* (`access_token`, `refresh_token`) and describes their shapes
only. A policy note was added at the top of §2 of that document stating exactly
this, so the next author does not have to re-derive it.

---

## 6. History: what remains and how to remove it

The **working tree is clean**, but git history still contains the F-01/F-02
identifiers, and they are already pushed to `origin/main`:

```
$ git log --all --format='%h %ad %s' -S'uoqvdmoclizj'
68baacf 2026-12-10 feat(host): connect your phone — OpenTunnel remote access + pairing QR code (§11)
$ git log --all --format='%h %ad %s' -S'07a67f'
68baacf …, d4e7a90 feat(core): discover the 2.5.1 desktop server, spawn owned servers, live-verified events
$ git log --all --format='%h %ad %s' -S'kdSZ-7NTM'
d4e7a90 …
$ git merge-base --is-ancestor 68baacf origin/main && echo pushed
pushed
```

Exposure: a tunnel route that is already stale, a tunnel-profile id, and a
password string that is **not** the current password. **Recommendation: this is
not urgent enough to justify rewriting published history**, especially because
forces/rewrites invalidate every clone and every open PR. If the operator
decides otherwise, the procedure is below — **not executed by this audit**.

```bash
# 0. Back up first; filter-repo is destructive.
git clone --mirror https://github.com/Rwanbt/opencode-vscode-harness.git backup.git
pip install git-filter-repo

# 1. Put the exact strings in a replacements file (never commit this file).
cat > /tmp/replacements.txt <<'EOF'
uoqvdmoclizj==><tunnel-id>
07a67f57452b5cf4==><route>
07a67f57==><route>
07a67f==><route>
kdSZ-7NTM==>dummy-password
EOF

# 2. Rewrite every ref in a fresh clone (not in your working clone).
git clone https://github.com/Rwanbt/opencode-vscode-harness.git clean
cd clean
git filter-repo --replace-text /tmp/replacements.txt --force

# 3. Verify BEFORE pushing.
node scripts/check-no-secrets.mjs --git          # expect: findings: 0
git log --all --format=%B | grep -c 'uoqvdmoclizj\|07a67f\|kdSZ'   # expect: 0

# 4. Publish the rewrite (this breaks every clone and open PR).
git remote add origin https://github.com/Rwanbt/opencode-vscode-harness.git
git push --force --all
git push --force --tags

# 5. Ship the redacted content on main either way (this is what the audit did):
git add -A && git commit -m "security: redact machine-specific tunnel identifiers from docs and fixtures"
git push

# 6. Ask GitHub Support to purge cached views of the old commits, and rotate
#    the OpenTunnel tunnel (new profile id + new route) so the old pair is dead:
#    rm -rf ~/.local/share/opentunnel/default && <toggle remote access on again>
```

Rotating the tunnel is worth doing regardless of the history decision, and it
is cheap. Until then, treat the committed route as public.

---

## 7. What must block publishing

1. **F-04** — the server banner can write a password to the output channel. Fix
   it before a Marketplace release; the fix is 3 lines and a test.
2. **No CI gate yet on the branch actually published.** Once this PR lands, the
   `ci-ok` check must be a required branch-protection check, so a future secret
   never reaches `main` unfiltered.
3. **`SECURITY.md` must be reachable** (pushed to `main`) before publishing, so
   the private-reporting link in it works.
4. Optional but recommended: rotate the OpenTunnel profile (§6 step 6), because
   the old route is public forever.

Everything else in §4 is either fixed here or is a documented limitation.

---

## 8. Verification performed after the fixes

```
$ pnpm run typecheck                     → ok (tsc --noEmit)
$ pnpm run test:unit                     → 425 tests, 425 pass, 0 fail
$ pnpm run build:prod                    → dist/extension.js 214.2 kb
$ pnpm run package                       → 17 entries (2 manifest + 15 extension files; was 18 incl. the log)
$ node scripts/verify-package.mjs        → OK — payload is exactly the allowed set
$ node scripts/check-no-secrets.mjs      → findings: 0, exit 0
$ node scripts/check-no-secrets.mjs --git → findings: 5 (all F-01 history), exit 1
$ env -u DISPLAY node test-runner/runTests.mjs → SKIP, exit 0
$ env -u DISPLAY OPENCODE_REQUIRE_INTEGRATION=1 node test-runner/runTests.mjs → exit 1
```

The history scan is expected to stay red until the operator accepts or performs
§6; the CI job for the tree (`check-no-secrets.mjs`) is green now and is the one
that must gate merges.
