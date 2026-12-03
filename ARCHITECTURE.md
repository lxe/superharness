# Superharness — Architecture

## 1. Core Principles

People run several coding agents ("harnesses") at once: **OpenAI Codex**, **Claude**, **Google Antigravity**, **Meta Muse**, **Pi**, **OpenCode** and **Grok Build**. Each has its own window, transcript format and way of being driven, and nothing ties them together.

Superharness is a **non-destructive workspace and control plane** over them:
- Each harness stays the source of truth for its own transcripts, sign-in, sandboxes and daemons. Superharness reads their storage and sends messages through each harness's own server, protocol or CLI.
- Every integration sits behind one **`HarnessDriver`** interface (`src/main/adapters/types.ts`), which keeps harness-specific paths, SQLite schemas, JSONL formats, watch targets and dispatch protocols in one file per harness.
- All transcripts normalize into one **`UnifiedMessage[]` / `UnifiedBlock[]`** model and render through one design system (`src/renderer/ui/`), on desktop and on iOS.

---

## 2. Harness drivers

All seven drivers are registered in `src/main/adapters/index.ts`:

| Harness | Discovery | Transcripts | Sending and steering | Fork | Archive |
|---|---|---|---|---|---|
| **Codex** (`codexAdapter.ts`) | `~/.codex/state_5.sqlite` + global state + `ps`; other machines via `services/remoteCodex.ts` | App-server `thread/items/list` + `thread/queue/list` (SQLite/rollout JSONL as offline fallback) | App-server `turn/start` / `turn/steer` / `turn/interrupt` / `thread/queue/add` via `CodexAppServerClient` | `thread/fork` | `codex` app-server archive |
| **Claude** (`claudeAdapter.ts`) | `~/.claude/sessions/*.json` (busy/idle), Claude Desktop sessions, `~/.claude/projects/*/*.jsonl`; SSH hosts via `remoteClaude.ts` | Progressive tail-read JSONL, `queue-operation` records, `tmux capture-pane`; background tasks counted from the JSONL | Stream-json host pool (`claudeStreamClient.ts`) for headless sessions; tmux typing with transcript ack for live TUIs | `claude --resume --fork-session` | Claude Desktop `isArchived` or `tmux kill-session` |
| **Antigravity** (`antigravityAdapter.ts`) | `conversation_summaries.db` + `~/.gemini/antigravity{,-cli}/brain/*`; SSH hosts via `remoteAntigravity.ts` | Tail-read `transcript.jsonl` | Desktop hub language server (`AntigravityLsClient`); `agy acp` as cold fallback | none (no native fork) | Superharness local archive |
| **Muse** (`museAdapter.ts`) | `session-index.db` + `muse sessions --json` | MSP `session/read` via `MuseMspClient`; `session.jsonl` fallback | MSP `turn/start` on pooled `muse serve` or `muse attach --stdio`; tmux typing for terminal-held sessions | MSP `session/fork` | Superharness local archive |
| **Pi** (`piAdapter.ts`) | `~/.pi/agent/sessions` (or `PI_CODING_AGENT_SESSION_DIR`) | Session JSONL | `pi --mode rpc` worker pool (`piRpcClient.ts`): `prompt`, steer, `follow_up`, `abort` | `pi --mode rpc --fork` | Superharness local archive |
| **OpenCode** (`opencodeAdapter.ts`) | `opencode.db` in OpenCode's data dir | Server `/api/session/:id/message` (paged) | OpenCode background server (`opencode service`) v2 HTTP API + `/api/event` SSE (`opencodeClient.ts`) | `POST /api/session/:id/fork` | OpenCode `archived` flag |
| **Grok Build** (`grokAdapter.ts`) | `~/.grok/sessions/<cwd>/<id>/` + `active_sessions.json` | Tail-read `updates.jsonl` | One `grok agent stdio` ACP host (`grokAcpClient.ts`): `session/prompt`, `_x.ai/interject` to steer, `session/cancel` | `x.ai/session/fork` | Superharness local archive |

`src/shared/forking.ts` decides which sessions can fork (the desktop menu and the phone's `canFork` both use it). A fork opens immediately and shows a "Forked from" marker after the last message it shares with its source; forks made inside a harness are detected from its own metadata and shown the same way.

Because every driver implements `HarnessDriver`, the main-process coordinators stay harness-agnostic:
- **`HarnessRegistry`** (`src/main/adapters/registry.ts`): Parallel discovery, metadata override decoration, and fingerprint-keyed `TranscriptCache`.
- **`LiveSyncService`** (`src/main/services/liveSync.ts`): Inotify directory/file watching driven purely by each driver's `getGlobalWatchDirs()` and `getSessionWatchFiles()`.
- **`HarnessDispatcher`** (`src/main/services/dispatcher.ts`): Generic child-process streaming, abort/shutdown lifecycle, and native-or-local archive orchestration.

---

## 3. Performance Architecture

Switching between conversations — including 500 MB+ Claude JSONL files and multi-GB Codex SQLite databases — is engineered for sub-frame perceived latency:

1. **Progressive UTF-8-safe tail reader (`src/main/utils/tailReader.ts`)**: Reads backward from EOF in expanding byte windows (never loading whole multi-hundred-MB files into a V8 string), snapping to raw `0x0A` newline bytes before UTF-8 decoding so multi-byte characters and JSON lines never split across chunk boundaries.
2. **Pre-`JSON.parse` filtering**: Skips high-volume non-rendered telemetry/snapshot lines before calling `JSON.parse`.
3. **Pooled read-only SQLite (`src/main/utils/sqlite.ts`)**: Reuses read-only `node:sqlite` handles with idle eviction, querying Codex's `idx_thread_items_page` in reverse (`ORDER BY rollout_ordinal DESC LIMIT ?`).
4. **Two-tier LRU caching + prefetch**:
   - **Main process (`src/main/services/transcriptCache.ts`)**: Fingerprint-validated LRU (64 sessions / 40 MB budget) with concurrent in-flight request deduplication (~0.01 ms warm hit).
   - **Renderer (`src/renderer/utils/transcriptCache.ts`)**: Stale-while-revalidate LRU cache (32 sessions) for 0-flash switching, warmed by 75 ms sidebar hover prefetch and idle bootstrap prefetch.
   - **Markdown LRU (`src/renderer/utils/format.ts`)**: 600-entry LRU cache around `marked.parse` + `<script>` stripping.
   - **Off-main-thread work (`src/main/workers/`)**: The Electron main thread is also Chromium's browser UI thread, so any long synchronous task there freezes the window. Pure CPU-heavy or blocking-I/O work — Claude JSONL tail read + parse (`loadClaudeTranscript`) and model/project catalog discovery (`buildCatalog`) — runs on a small `worker_threads` pool (`offloadPool`), falling back inline when running from unbuilt `.ts` tests. `HarnessCatalogService.prewarm()` warms the catalog out-of-band on a worker thread immediately after startup discovery and uses stale-while-revalidate on TTL expiry so cold mobile `/api/bootstrap` and desktop New Chat hit warm cache (~2 ms) with zero UI contention.
   - **Mobile wire efficiency & observability (`src/main/services/controlServer.ts`, `syncMetrics.ts`)**:
     - Conditional `ETag`/`304` + async libuv gzip (`zlib.gzip`) on JSON responses `> 1 KB`, plus per-frame `Z_SYNC_FLUSH` gzip on SSE streams (`Accept-Encoding: gzip`).
     - `compactTranscriptForMobile` truncates historical command/tool/thinking outputs and `file_change.changes[].diff` entries (`1.2 KB` historical, `8 KB` cap on recent) while leaving running blocks intact.
     - Opt-in incremental tail updates (`GET /api/events?delta=1` → `event: transcript_delta`) send only changed/appended tail messages anchored by `baseTailId` + `keepCount` when a stable leading prefix matches. To keep the protocol simple and drift-proof, the server's `Last-Event-ID` ring buffer and TCP backpressure coalescer always store full `transcript` snapshots, and the iOS client self-heals via full `/api/transcript` fetch on any anchor mismatch.
     - `GET /api/metrics` exposes bounded in-memory route latency (`p50`/`p95`/`max`), `200`/`304` counts, raw vs. gzipped wire bytes, SSE delta savings, worker-thread catalog status, and periodic iOS client rollups (`POST /api/metrics/client`).
   - **Render isolation**: Memoized `Sidebar`, `SessionHeader`, `SessionComposer`, `LiveStepsBar`, `UserMessageView`, `AssistantMessageView`, and `CoalescedBlockView` prevent composer keystrokes from re-rendering message rows or the sidebar.

---

## 4. Control plane, phone and remote machines

- **Control server** (`src/main/services/controlServer.ts`): a loopback HTTP API on `127.0.0.1:<port>` with a per-launch Bearer token and an SSE event stream. With phone access on, the same server also listens for paired phones (`mobileAccess.ts`, `pairing.ts`); the phone API is described in [ios/MOBILE_API_CONTRACT.md](./ios/MOBILE_API_CONTRACT.md).
- **Reaching the phone**: Bonjour advertises the computer on the local network (`bonjourAdvertiser.ts`), and the Tailcat tunnel (`tailcatService.ts`, on by default) forwards the phone API over Tailscale's WireGuard and DERP relays without a Tailscale account, at a stable `tc…` address. Push notifications go through a small Cloudflare Worker relay to APNs ([push-relay/](./push-relay/README.md)); `desktopPresence.ts` holds phone pushes while someone is using the computer, and desktop notifications show while the window is in the background.
- **Remote machines**: Claude and Antigravity sessions on hosts in `~/.config/super-harness/remote-hosts.json` are mirrored over SSH; a host that stops answering is marked offline with backoff (`remoteHostHealth.ts`). Codex threads on other machines are found through Codex's own remote-control machine list and reached by forwarding that machine's Codex app-server socket over SSH (`remoteCodex.ts`).
- **MCP server** (`src/mcp/server.ts`): gives the Master Orchestrator, or any harness, `sh_list_harnesses`, `sh_list_folders`, `sh_list_sessions`, `sh_read_session`, `sh_send_message`, `sh_start_session`, `sh_update_session`, `sh_organize`, `sh_update_settings`, `sh_control_harness`, `sh_read_memory`, `sh_write_memory`, `sh_refresh_summaries` and `sh_restart_app`.
- **Command line** (`src/mcp/cli.ts`): `superharness sessions | read | send | start | api`. The running app writes its address and token to `~/.config/super-harness/control.json` (mode 0600); the CLI and a standalone MCP server read it when `SUPER_HARNESS_URL` / `SUPER_HARNESS_TOKEN` aren't set.
- **Dictation**: local Whisper through whisperd (`localDictation.ts`) or an OpenAI-compatible server (`dictation.ts`); push to talk reads the key from `/dev/input` on Linux when allowed (`pushToTalkMonitor.ts`), else from the window. The phone can dictate through the computer (`POST /api/dictate`).

---

## 5. Renderer Structure & Design System

- **Tokens & Primitives (`src/renderer/ui/`)**: Semantic CSS variables (`tokens.css`) and reusable components (`Button`, `IconButton`, `Badge`, `Input`, `Select`, `Textarea`, `Menu`, `PopoverSurface`, `Modal`, `Drawer`, `CollapsibleCard`, `DisclosureRow`, `ProgressBar`, `StatTile`, `SegmentedControl`, `SectionHeader`, `NavRow`, `Switch`, `SettingsGroup`, `SettingsRow`, `WorkingOrb` for the working row's current step) documented in Storybook 8.
- **Cohesive Feature Views (`src/renderer/components/`)**:
  - `Sidebar` + `SidebarContextMenu` + pure `utils/sidebarGrouping.ts`
  - `SessionPane` + `SessionHeader` + `LiveStepsBar` + `QueuedMessagesTray` + `SessionComposer`
  - `CoalescedBlockView` (`UserMessageView`, `AssistantMessageView`, `CollapsedTraceGroup`)
  - `DraftSessionPane`, `SettingsModal`, `HarnessUsageHoverCard`, `FilePreviewDrawer`, `HarnessLogo`
  - `DictationButton` + `ShortcutRecorder` (dictation and push to talk), `MobileSettingsPane` (pairing, Tailcat), `BrandGlyph` (one-color harness and Superharness logos)
