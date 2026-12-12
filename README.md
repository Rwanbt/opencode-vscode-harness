# OpenCode V2 for VS Code

**English** · [![Switch to French](https://img.shields.io/badge/Language-Fran%C3%A7ais-2563eb?style=for-the-badge)](./README_fr.md)

Use the OpenCode coding agent directly in VS Code. The extension adds a chat view in the secondary sidebar, connects to the OpenCode Desktop v2 server, and lets you continue the same server-side sessions in the editor or in OpenCode Desktop. It is not a terminal wrapper and does not bundle an AI model.

[Download the stable VSIX](https://github.com/Rwanbt/opencode-vscode-harness/releases/latest) · [Report an issue](https://github.com/Rwanbt/opencode-vscode-harness/issues)

## Requirements

- **VS Code:** the stable manifest declares version 1.94 or later in the 1.x series. The clean-profile installation check runs on VS Code 1.150.0.
- **OpenCode backend:** OpenCode Desktop v2 is recommended. You can also connect to an existing compatible server or use a compatible OpenCode CLI. The VSIX does not install OpenCode Desktop.
- **Model access:** configure a provider or subscription supported by your OpenCode server. Availability depends on the provider, your account, and the server version.

CI builds, tests, and checks the package on Linux, macOS, and Windows. It also checks installation and activation in a clean VS Code profile on Linux. That check does not exercise every feature on every OS.

## Install and start

1. Download the stable `.vsix` from [GitHub Releases](https://github.com/Rwanbt/opencode-vscode-harness/releases/latest). Do not use the proposed API build for a regular installation.
2. In the Command Palette, run **Extensions: Install from VSIX…** and select the downloaded file. Reload the window if prompted.
3. Start OpenCode Desktop, open a trusted workspace in VS Code, and run **OpenCode: Focus Chat**.
4. Open or create a session, choose a model, and send a message. If the right sidebar is hidden, reveal the secondary sidebar or set `opencode.noSecondarySidebar` to `true` to use the Activity Bar view.

You can also install from a terminal: `code --install-extension ./opencode-harness-0.1.2.vsix`. For a newer release, substitute the name of the file you downloaded.

## Screenshots

All screenshots show a demo workspace with fictional data. The example QR code cannot connect to a real server.

![OpenCode V2 chat next to a TypeScript file in VS Code](docs/screenshots/1-chat.png)

| Subscription quotas | Context inspector | Mobile pairing |
| :---: | :---: | :---: |
| ![Quota panel with fictional subscription usage](docs/screenshots/2-quotas.png) | ![Context panel with a stacked usage bar and an expanded system prompt](docs/screenshots/3-context.png) | ![Mobile pairing panel with a non-functional demo QR code](docs/screenshots/4-mobile.png) |

## Features

| Area | What you can do |
| --- | --- |
| Chat and sessions | Stream replies, inspect tool calls, interrupt runs, switch sessions, and open the current session in OpenCode Desktop. |
| Context and quotas | Hover or click the context ring to see a single stacked usage bar and expandable details for the system prompt, tools, and messages when the server exposes them. The separate quota panel shows available subscription data. |
| Models and accounts | Choose a model, set reasoning effort when supported, manage favorites and visibility, connect providers, and switch between OpenCode accounts. Claude and Codex subscription sign-in options depend on the environment. |
| Composer | Use `/` for commands and `@` for files or agents. Attach a file or editor selection to the next message. |
| Subagents | Mention an available subagent and open its child session from the tool card when the server reports one. |
| MCP and permissions | View and manage available MCP servers and respond to tool permission requests. |
| Code blocks | Open file-backed snippets and see VS Code hovers or diagnostics when a matching workspace file and language provider are available. Standalone snippets do not get language-server results. |
| Copilot Chat | Invoke `@opencode` in VS Code Chat where chat participants are supported. The stable package does not require proposed APIs. |
| Mobile pairing | Use the phone button to open the OpenTunnel pairing panel and scan the short-lived QR code with the OpenCode mobile app. See the [pairing guide](docs/tunnel.md). |

## Server connection and settings

In `auto` mode, the extension uses an explicit server URL if configured. Otherwise, it tries the running OpenCode Desktop service, then the bundled Desktop CLI, then a configured or discoverable OpenCode CLI. Reusing the running Desktop service keeps its sessions and configuration available. Compatibility with older servers varies by feature.

| Setting | Purpose |
| --- | --- |
| `opencode.serverLocation` | Select `auto`, `desktop`, `binary`, or `none`. Default: `auto`. |
| `opencode.serverUrl` | Connect to a specific server URL. Use loopback for a local service or HTTPS for a remote server. |
| `opencode.serverPassword` | Optional server authentication. Do not commit credentials in workspace settings. |
| `opencode.binaryPath`, `opencode.desktopCliPath` | Override the CLI or bundled Desktop CLI path. |
| `opencode.model`, `opencode.agent` | Set the default model (`provider/model`) and agent. |
| `opencode.autoApprove` | Set the default tool permission policy. The default is `reject`. |
| `opencode.noSecondarySidebar` | Use the Activity Bar view instead of the secondary sidebar. |
| `opencode.showDiagnostics` | Enable or disable diagnostics for file-backed chat snippets. |

Useful commands include **OpenCode: New Session**, **OpenCode: Add Selection to OpenCode Context**, **OpenCode: Inspect Context**, **OpenCode: Open in Desktop**, and **OpenCode: Show Logs**. If the server cannot be reached, check the OpenCode output channel and try **OpenCode: Restart Server** after confirming that Desktop is running or that the configured URL is correct.

## Security and privacy

Use the extension only in workspaces you trust. The OpenCode server can run tools, and messages and attachments may be sent to the configured model provider. Review permission requests before approving them. Keep pairing codes and credentials private, and disable remote access when you no longer need it. See the [security policy](SECURITY.md) for reporting and credential handling.

## Development

Use Node.js 24 and the pnpm version pinned in the manifest.

```bash
pnpm install --frozen-lockfile --ignore-scripts
pnpm run typecheck
pnpm run test:unit
pnpm run check:secrets
pnpm run check:secrets:history
pnpm run package:verified
```

The stable VSIX is written to the repository root. GUI checks are opt-in. Set `OPENCODE_ALLOW_GUI_TESTS=1` before running `pnpm run smoke:install` or `pnpm run test:integration`. The full integration suite also needs a compatible OpenCode server. See the [host protocol](docs/host-protocol.md) and [cross-platform checklist](docs/CROSS-PLATFORM.md) for maintenance details.

### Experimental native chat sessions

Native VS Code Chat Sessions are separate from the stable sidebar and `@opencode` participant. Build the experimental package with `pnpm run package:proposed`. Use a VS Code build that grants `chatSessionsProvider` to `rwanbt.opencode-harness`, launch with `--enable-proposed-api=rwanbt.opencode-harness`, and enable `opencode.experimental.agentSessions`. This variant is intended for development and can fail to activate on incompatible builds.

## Support and license

When [reporting an issue](https://github.com/Rwanbt/opencode-vscode-harness/issues), include your OS, VS Code version, extension version, and OpenCode server version if known. Remove credentials, private paths, and tunnel URLs from logs before sharing them.

Released under the [MIT License](LICENSE).
