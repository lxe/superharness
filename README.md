<div align="center">
  <img src="./resources/icon.png" alt="Superharness" width="104" height="104" />
  <h1>Superharness</h1>
  <p><strong>All your coding agents in one superapp.</strong></p>
  <p><a href="https://superharness.tech">superharness.tech</a></p>
</div>

<p align="center">
  <img src="./docs/screenshots/desktop-app.png" alt="Superharness Desktop App (2-pane Split View)" width="100%" />
</p>

> [!WARNING]
> **Alpha software.** Expect rough edges and breaking changes.

## iPhone and iPad app

<p align="center">
  <img src="./docs/screenshots/ios-sessions-demo.png" alt="Superharness iOS Session List (Demo Mode)" width="34%" />
  &nbsp;&nbsp;&nbsp;&nbsp;
  <img src="./docs/screenshots/ios-chat-demo.png" alt="Superharness iOS Chat Transcript (Demo Mode)" width="34%" />
</p>

<p align="center"><a href="https://apps.apple.com/app/id6839728222">Download on the App Store</a></p>

## Supported harnesses

Superharness takes over the sessions you already have. Each harness keeps its own transcripts, sign-in and sandboxes; Superharness reads them, and sends your messages through the harness's own app, server or CLI.

| Harness | What Superharness sees and drives |
|---|---|
| **OpenAI Codex** | Desktop app, CLI and app-server threads, plus Codex threads on your other machines |
| **Claude** | Claude Desktop, Claude Code in `tmux` or headless, and Claude sessions on remote SSH hosts |
| **Google Antigravity** | Desktop app and `agy` CLI, locally and on remote SSH hosts |
| **Meta Muse** | Terminal and headless Muse sessions, with usage quotas |
| **Pi** | Token counts and latest context usage. Send `/compact` or `/compact keep the design decisions` in an idle RPC session. |
| **OpenCode** | Sessions on OpenCode's background server |
| **Grok Build** | xAI's `grok` CLI sessions |
| **Custom ACP agents** | Configured stdio agents and the capabilities each advertises |

## Features

- **Unified transcripts**: thinking, shell commands, file changes, tool calls, questions and attachments render the same way for every harness.
- **Split view and live `tmux`**: two chats side by side, and any `tmux`-backed Claude chat as a live terminal.
- **Master Orchestrator**: a built-in chat that can read your sessions, send prompts to any harness and organize the workspace.
- **Fork a chat** with the harness's own fork (Codex, Claude, Muse, Pi, OpenCode, Grok, Antigravity and compatible ACP agents) from the right-click or long-press menu. The fork opens right away and marks where it split off; forks made in the harness itself show up the same way.
- **Message queueing**: queue follow-ups while an agent works; edit, reorder or send them now.
- **What the agent is doing**: the working row names the current step ("Editing App.tsx", "Running npm test"), and a chat whose turn ended but still runs a background task shows a clock.
- **Summaries and telemetry**: one-line summaries per thread (optionally under each desktop row), how long ago each thread changed, context use, tokens and estimated cost.
- **Quota gauges**: usage rings for every harness, with spend history and pace.
- **Shared organization**: pins, folders, harness sections and order, synced between desktop and phone. Move a chat to another folder or to one of its harness's own sections.
- **Voice dictation** on desktop and iOS, with push to talk (Caps Lock by default). It runs locally through [`whisperd`](https://github.com/lxe/whisperd), a Whisper server built for Superharness (CUDA, Vulkan, Metal or CPU; about 50–80 ms end to end on an RTX 5090, [benchmarks](https://github.com/lxe/whisperd#benchmarks)), or through any OpenAI-compatible server.
- **Notifications**: desktop notifications while the window is in the background, and phone pushes when an agent finishes or needs input. Phone pushes can wait while you're at the computer.
- **iPhone and iPad app**: a full client, not a viewer. Live transcripts, replies, new chats, forks, attachments, dictation (including CarPlay), quota gauges, several paired computers, and a demo mode that works offline. Pair by QR code, nearby list or address; the built-in Tailcat tunnel reaches your computer from anywhere without a VPN account.
- **Remote machines**: Claude and Antigravity sessions on SSH hosts, and Codex threads on your other computers, appear in the sidebar and on the phone.
- **Command line and MCP**: the `superharness` command lists, reads, sends to and starts chats from any terminal; the bundled MCP server gives any harness the same control.

## Getting started

### Desktop app

Download an installer for **macOS** (Apple silicon and Intel, signed and notarized), **Linux** (`.AppImage`, `.deb`) or **Windows** (`.exe`) from [GitHub Releases](https://github.com/lxe/superharness/releases/latest).

Or run from source with Node.js 22 and at least one supported harness installed:

```bash
git clone https://github.com/lxe/superharness.git
cd superharness
npm install
npm start
```

`npm run typecheck` and `npm test` are what CI runs on branch pushes and pull requests, and before release packaging.

### iPhone and iPad

Install [Superharness from the App Store](https://apps.apple.com/app/id6839728222), then in the desktop app open **Settings → Mobile** and scan the pairing code. Choose Tailscale or Tailcat for encrypted transport. Direct LAN HTTP sends credentials and chat content in plaintext. To build it yourself, open `ios/SuperHarness.xcodeproj` (generated from `ios/project.yml` by XcodeGen) in Xcode 26, pick your signing team and run. **Settings → General → Demo Mode** shows the app with sample data and no computer.

### Command line

From a source checkout, `npm run build:main && npm link` puts `superharness` on your PATH. With the desktop app running:

```bash
superharness sessions [query]           # list chats across every harness
superharness read <sessionId>           # print a chat's recent messages
superharness send <sessionId> "message" # reply (reads stdin when no message)
superharness start claude-tmux "prompt" --cwd ~/project
```

The app writes its local API address and token to `~/.config/super-harness/control.json` (readable only by you) while it runs.

For how it fits together, see [ARCHITECTURE.md](./ARCHITECTURE.md); for the iOS app, [ios/IOS_ARCHITECTURE.md](./ios/IOS_ARCHITECTURE.md).

## License

MIT
