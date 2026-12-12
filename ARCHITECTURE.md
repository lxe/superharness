# Superharness architecture

Superharness is a desktop application that reads coding-agent sessions and routes user requests to the harness that owns each session. Each harness retains its own sign-in, transcript format and execution environment.

## 1. Desktop and phone clients

The desktop renderer and iOS app display normalized messages and blocks. The Electron host uses a [driver interface](src/main/adapters/types.ts) to discover sessions, load transcripts, watch files and send messages.

## 2. Harness drivers

Seven built-in harnesses and a configurable ACP driver are registered in `src/main/adapters/index.ts`:

| Harness | Discovery | Transcripts | Sending and steering | Fork | Archive |
|---|---|---|---|---|---|
| **Codex** (`codexAdapter.ts`) | `~/.codex/state_5.sqlite` + global state + `ps`; other machines via `services/remoteCodex.ts` | App-server `thread/items/list` + `thread/queue/list` (SQLite/rollout JSONL as offline fallback) | App-server `turn/start` / `turn/steer` / `turn/interrupt` / `thread/queue/add` via `CodexAppServerClient` | `thread/fork` | `codex` app-server archive |
| **Claude** (`claudeAdapter.ts`) | `~/.claude/sessions/*.json` (busy/idle), Claude Desktop sessions, `~/.claude/projects/*/*.jsonl`; SSH hosts via `remoteClaude.ts` | Progressive tail-read JSONL, `queue-operation` records, `tmux capture-pane`; background tasks counted from the JSONL | Stream-json host pool (`claudeStreamClient.ts`) for headless sessions; tmux typing with transcript ack for live TUIs | `claude --resume --fork-session` | Claude Desktop `isArchived` or `tmux kill-session` |
| **Antigravity** (`antigravityAdapter.ts`) | `conversation_summaries.db` + `~/.gemini/antigravity{,-cli}/brain/*`; SSH hosts via `remoteAntigravity.ts` | Tail-read `transcript.jsonl` | Desktop hub language server (`AntigravityLsClient`); `agy acp` as cold fallback | ACP `session/fork` | Superharness local archive |
| **Muse** (`museAdapter.ts`) | `session-index.db` + `muse sessions --json` | MSP `session/read` via `MuseMspClient`; `session.jsonl` fallback | MSP `turn/start` on pooled `muse serve` or `muse attach --stdio`; tmux typing for terminal-held sessions | MSP `session/fork` | Superharness local archive |
| **Pi** (`piAdapter.ts`) | `~/.pi/agent/sessions` (or `PI_CODING_AGENT_SESSION_DIR`) | Session JSONL | `pi --mode rpc` worker pool (`piRpcClient.ts`): `prompt`, steer, `follow_up`, `compact`, `abort` | `pi --mode rpc --fork` | Superharness local archive |
| **OpenCode** (`opencodeAdapter.ts`) | `opencode.db` in OpenCode's data dir | Server `/api/session/:id/message` (paged) | OpenCode background server (`opencode service`) v2 HTTP API + `/api/event` SSE (`opencodeClient.ts`) | `POST /api/session/:id/fork` | OpenCode `archived` flag |
| **Grok Build** (`grokAdapter.ts`) | `~/.grok/sessions/<cwd>/<id>/` + `active_sessions.json` | Tail-read `updates.jsonl` | One `grok agent stdio` ACP host (`grokAcpClient.ts`): `session/prompt`, `_x.ai/interject` to steer, `session/cancel` | `x.ai/session/fork` | Superharness local archive |
| **Custom ACP** (`acpAdapter.ts`) | Configured commands and local logs | `acp-sessions/` | ACP stdio | `session/fork` if advertised | Local archive |

`src/shared/forking.ts` decides which sessions can fork (the desktop menu and the phone's `canFork` both use it). A fork opens immediately and shows a "Forked from" marker after the last message it shares with its source; forks made inside a harness are detected from its own metadata and shown the same way.

Because every driver implements `HarnessDriver`, the main-process coordinators stay harness-agnostic:
- **`HarnessRegistry`** (`src/main/adapters/registry.ts`): Concurrent readers share a sweep and reuse its results for 250 ms. Explicit refreshes and missing sessions bypass this window. The host reports sweep counts and durations at `/api/metrics`.
- **`LiveSyncService`** (`src/main/services/liveSync.ts`): Inotify directory/file watching driven purely by each driver's `getGlobalWatchDirs()` and `getSessionWatchFiles()`.
- **`HarnessDispatcher`** (`src/main/services/dispatcher.ts`): Generic child-process streaming, abort/shutdown lifecycle, and native-or-local archive orchestration.

---

## 3. Performance Architecture

The host limits the work required to open a long conversation.

1. **Progressive UTF-8-safe tail reader (`src/main/utils/tailReader.ts`)**: Reads backward from EOF in expanding byte windows (never loading whole multi-hundred-MB files into a V8 string), snapping to raw `0x0A` newline bytes before UTF-8 decoding so multi-byte characters and JSON lines never split across chunk boundaries.
2. **Pre-`JSON.parse` filtering**: Skips high-volume non-rendered telemetry/snapshot lines before calling `JSON.parse`.
3. **Pooled read-only SQLite (`src/main/utils/sqlite.ts`)**: Reuses read-only `node:sqlite` handles with idle eviction, querying Codex's `idx_thread_items_page` in reverse (`ORDER BY rollout_ordinal DESC LIMIT ?`).
4. **Two-tier LRU caching + prefetch**:
   - **Main process (`src/main/services/transcriptCache.ts`)**: Fingerprint-validated LRU (64 sessions / 40 MB budget) with concurrent in-flight request deduplication (~0.01 ms warm hit).
   - **Renderer (`src/renderer/utils/transcriptCache.ts`)**: Stale-while-revalidate LRU cache (32 sessions) for 0-flash switching, warmed by 75 ms sidebar hover prefetch and idle bootstrap prefetch.
   - **Markdown LRU (`src/renderer/utils/format.ts`)**: The renderer treats transcript content as untrusted. It sanitizes parsed Markdown with DOMPurify, inserts KaTeX output with trust disabled, then caches up to 600 results. Production pages apply a Content Security Policy. Interactive HTML embeds run in a separate sandboxed iframe with an opaque origin.
   - **Off-main-thread work (`src/main/workers/`)**: The Electron main thread is also Chromium's browser UI thread, so any long synchronous task there freezes the window. Pure CPU-heavy or blocking-I/O work — Claude JSONL tail read + parse (`loadClaudeTranscript`) and model/project catalog discovery (`buildCatalog`) — runs on a small `worker_threads` pool (`offloadPool`), falling back inline when running from unbuilt `.ts` tests. `HarnessCatalogService.prewarm()` warms the catalog out-of-band on a worker thread immediately after startup discovery and uses stale-while-revalidate on TTL expiry so cold mobile `/api/bootstrap` and desktop New Chat hit warm cache (~2 ms) with zero UI contention.
   - **Mobile wire efficiency & observability (`src/main/services/controlServer.ts`, `syncMetrics.ts`)**:
     - Conditional `ETag`/`304` + async libuv gzip (`zlib.gzip`) on JSON responses `> 1 KB`, plus per-frame `Z_SYNC_FLUSH` gzip on SSE streams (`Accept-Encoding: gzip`).
     - `compactTranscriptForMobile` truncates historical command/tool/thinking outputs and `file_change.changes[].diff` entries (`1.2 KB` historical, `8 KB` cap on recent) while leaving running blocks intact.
     - Opt-in incremental tail updates (`GET /api/events?delta=1` → `event: transcript_delta`) send only changed/appended tail messages anchored by `baseTailId` + `keepCount` when a stable leading prefix matches. To keep the protocol simple and drift-proof, the server's `Last-Event-ID` ring buffer and TCP backpressure coalescer always store full `transcript` snapshots, and the iOS client self-heals via full `/api/transcript` fetch on any anchor mismatch.
     - `GET /api/metrics` exposes bounded in-memory route latency (`p50`/`p95`/`max`), `200`/`304` counts, raw vs. gzipped wire bytes, SSE delta savings, worker-thread catalog status, and periodic iOS client rollups (`POST /api/metrics/client`).
   - **Render isolation**: Memoized `Sidebar`, `SessionHeader`, `SessionComposer`, `LiveStepsBar`, `UserMessageView`, `AssistantMessageView`, and `CoalescedBlockView` prevent composer keystrokes from re-rendering message rows or the sidebar.

---

## 4. Listeners, clients and external services

The Electron main process owns discovery, settings, credentials and dispatch. A renderer sends IPC requests through the preload bridge. The main process routes a message to the driver for that session and returns normalized transcripts and activity events to interested clients. Processes running as the desktop user can read local credentials and control the host. Treat access to that account, a web sign-in link or a paired phone as permission to operate coding agents on the host.

| Listener or connection | Caller, destination and data |
|---|---|
| Control API | `controlServer.ts` listens on an ephemeral port on 127.0.0.1. The CLI, Master and stdio MCP server use the per-launch bearer to read sessions, send prompts and change settings. MCP does not open a separate TCP port. |
| Mobile API | Settings → Mobile enables an HTTP listener, by default on all interfaces at port 47890. Bonjour advertises `_superharness._tcp`. A one-time code exchanges for a device token. Phones fetch a bootstrap snapshot, subscribe to server-sent events and use the [mobile routes](ios/MOBILE_API_CONTRACT.md) for messages, files, audio and controls. Revoking a device closes its sockets and removes its push registration. |
| Mobile transports | Plain LAN HTTP exposes requests, including credentials, to network observers. Prefer direct Tailscale or the optional Tailcat tunnel. Tailcat forwards the phone’s loopback proxy through an encrypted tunnel to the desktop, using direct UDP or a DERP relay. The phone can renegotiate transport on reconnect. |
| Web mode | Setting `SUPER_HARNESS_WEB_PORT` starts `webServer.ts` on `SUPER_HARNESS_WEB_HOST` (default 127.0.0.1). A sign-in URL establishes an HTTP-only cookie. The web bridge maps allowed IPC calls to HTTP and events to SSE. Use an HTTPS reverse proxy for remote access. |
| Local harnesses | Codex uses its app-server Unix socket, OpenCode its authenticated HTTP service, and Antigravity its desktop hub or the detached ACP daemon at `run/agy-acp-*.sock`. Pi, Claude, Muse, Grok and custom agents can use subprocess pipes. Harnesses contact their own providers with the user’s configured accounts. |
| Remote hosts | Claude and Antigravity use SSH hosts listed in `remote-hosts.json`. Codex discovers machines through the ChatGPT remote-control service and forwards their app-server sockets over SSH. Prompts and attachments sent to those sessions reach the remote machine. |
| Push notifications | The phone registers with the [Cloudflare Worker](push-relay/README.md). The desktop signs notifications with a key derived from the phone token. The Worker handles registration data in KV and forwards notification content, including previews when present, to Apple Push Notification service. Both services process that content. |
| Voice and summaries | Desktop and phone audio goes through the desktop to a loopback whisperd process or the selected external transcription URL. The local helper runs llama-server on a dynamic loopback port. Summaries use that helper or send conversation excerpts through Claude CLI. |
| Downloads and usage | Model downloads use Hugging Face. Tailcat and whisperd binaries use GitHub releases. Harness checks and updates use npm, GitHub, Meta and the tools’ own update commands. Claude quota refreshes contact Anthropic. Remote Markdown images can cause the client to contact the image host. |
| Development | Vite serves the development renderer on port 5179. Storybook uses port 6006. Neither runs as part of the packaged app. |

### State and credentials

Unless otherwise noted, desktop paths below are relative to `~/.config/super-harness/`. Persistent host JSON uses owner-only permissions on POSIX, same-directory rename and one recovery snapshot. The backup is sensitive too. The desktop redacts mobile verifiers, signing keys and the dictation API key before sending settings to clients.

| Location | Contents and owner |
|---|---|
| `state.json` | Settings, folders, overrides, read marks, Master history, per-device token hashes, optional shared-token verifier and relay key, retirement hash and external dictation key. Existing dictation configurations may be imported from `~/.config/yapyap/config.toml`. Settings → Mobile can permanently retire the shared token. |
| `control.json`, `web.json` | The first holds a per-process URL and bearer and has no backup. The CLI also accepts `SUPER_HARNESS_URL` and `SUPER_HARNESS_TOKEN`. The second holds the browser sign-in URL and token. Web mode can take its token from `SUPER_HARNESS_WEB_TOKEN`. Rotate it with `superharness web-token --rotate`. |
| `push-devices.json`, `tailcat/server.private.json` | Device registrations and push signing material, and Tailcat’s stable private identity. The relay stores its APNs signing key in the Worker secret `APNS_KEY`. |
| `acp-agents.json`, `acp-models.json`, `acp-sessions/` | Configured commands, arguments and environment, model cache and agent transcripts. Arguments and environment may contain secrets. Protect SSH keys and agent access separately in the local SSH configuration. |
| `summaries.json`, `summaries-usage.json`, `usage-cache.json` | Conversation digests and usage history. The renderer also caches sidebar and transcript snapshots in local storage. These can contain private text. |
| iOS | Keychain holds each machine’s bearer. UserDefaults stores machine metadata. The app stores a cached session snapshot and drafts in its container. |
| Codex and Claude | `~/.codex/auth.json`, `~/.claude/.credentials.json` and the respective macOS Keychain entries. Their CLIs manage sign-in and refresh. |
| Antigravity, Muse and Grok | Antigravity reads local hub metadata including CSRF credentials under `~/.gemini/antigravity/daemon/`. Login detection also checks `~/.gemini/oauth_creds.json`. Muse and Grok use `auth.json` under their XDG config folders or `~/.muse/` and `~/.grok/`. Muse also checks macOS Application Support. |
| Pi and OpenCode | Pi resolves provider keys through its agent directory (normally `~/.pi/agent/auth.json` and `models.json`), environment or extensions. OpenCode v2 stores provider credentials in its data directory’s `opencode.db` and local service credentials in `$XDG_STATE_HOME/opencode/service.json`. |

### Integration contracts and platform support

The driver table describes what Superharness does. The following distinctions matter when upstream versions change.

| Driver | Interface to maintain |
|---|---|
| Codex | Documented app-server methods plus internal SQLite schemas, rollout files and remote-control discovery. |
| Claude | Official CLI and stream-json mode, terminal automation for tmux, and internal Desktop and session files. |
| Antigravity | Reverse-engineered hub protocol and native indexes, plus the CLI’s ACP interface. |
| Muse | CLI discovery, internal MSP messages and local indexes, with terminal automation for held sessions. |
| Pi | Documented JSONL session tree and RPC commands. Live terminal sessions use tmux. |
| OpenCode | Local service HTTP API and event stream plus internal SQLite tables and service metadata. |
| Grok | CLI over ACP, vendor-specific methods and internal session files. |
| Custom ACP | Standard Agent Client Protocol over stdio. Resume, load and fork depend on the capabilities the agent advertises. |

| Platform | Distribution and verification scope |
|---|---|
| Linux x64 | First-class desktop target. AppImage and Debian installers. Global Linux key monitoring requires input-device permission. Without it, use the focused window. |
| macOS arm64 and x64 | First-class desktop target. DMG and ZIP installers. Apple silicon can use Metal. Intel runtime behavior needs separate verification. Tailcat may require a locally installed binary or Go. |
| Windows | Installer and portable EXE. Packaging is automated. Unix sockets, tmux, Linux key monitoring and SSH workflows lack equivalent Windows test coverage. |
| iPhone and iPad | Companion app distributed through the App Store and TestFlight. A paired desktop runs the agents. Simulator tests do not cover physical-device background delivery, CarPlay or push delivery. |

Branch and pull-request CI runs the Node 22 typecheck and desktop tests. The release matrix requires the same job before building any installer. The iOS project has a separate Xcode test suite.

## 5. Renderer Structure & Design System

- **Tokens & Primitives (`src/renderer/ui/`)**: Semantic CSS variables (`tokens.css`) and reusable components (`Button`, `IconButton`, `Badge`, `Input`, `Select`, `Textarea`, `Menu`, `PopoverSurface`, `Modal`, `Drawer`, `CollapsibleCard`, `DisclosureRow`, `ProgressBar`, `StatTile`, `SegmentedControl`, `SectionHeader`, `NavRow`, `Switch`, `SettingsGroup`, `SettingsRow`, `WorkingOrb` for the working row's current step) documented in Storybook 8.
- **Cohesive Feature Views (`src/renderer/components/`)**:
  - `Sidebar` + `SidebarContextMenu` + pure `utils/sidebarGrouping.ts`
  - `SessionPane` + `SessionHeader` + `LiveStepsBar` + `QueuedMessagesTray` + `SessionComposer`
  - `CoalescedBlockView` (`UserMessageView`, `AssistantMessageView`, `CollapsedTraceGroup`)
  - `DraftSessionPane`, `SettingsModal`, `HarnessUsageHoverCard`, `FilePreviewDrawer`, `HarnessLogo`
  - `DictationButton` + `ShortcutRecorder` (dictation and push to talk), `MobileSettingsPane` (pairing, Tailcat), `BrandGlyph` (one-color harness and Superharness logos)
