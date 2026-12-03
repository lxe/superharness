# Superharness — Mobile HTTP & SSE API Contract (Sync Protocol v2)

The iOS app (`ios/`) talks to the desktop app's `src/main/services/controlServer.ts` (`MOBILE_PROTOCOL_VERSION = 2`) over the local network or the Tailcat tunnel.

Every request except pairing sends `Authorization: Bearer <token>` (the per-phone token issued at pairing) and `Accept: application/json` (except SSE `text/event-stream` and `/api/media` binary streams).

## 1. Endpoints

| Method & Path | Purpose | Request / Response |
|---|---|---|
| `GET /api/health` | Fast health & protocol probe | `{ ok, protocolVersion: 2, seq, uptimeMs }` |
| `GET /api/bootstrap` | Cold-start & resync snapshot (`?lite=1` omits `catalog` & `usage`) | `{ protocolVersion: 2, seq, harnesses, sessions, state, usage?, catalog? }` |
| `GET /api/events?clientId=<id>&delta=1` | Real-time SSE stream (supports `Accept-Encoding: gzip` with `Z_SYNC_FLUSH`) | Accepts `Last-Event-ID: <seq>` (or `?lastEventId=`) for replay from server 200-event ring buffer; emits `id: <seq>` on every frame, `: ping` keepalives every 15s, opt-in `transcript_delta` frames when `delta=1`, and cleans up `mobile:<clientId>` watch binding on disconnect |
| `POST /api/watch` | Bind active phone thread to desktop `inotify` watcher (~65ms) | Body `{ clientId, sessionId: string \| null, limit?: 20 }` -> `{ ok, paneId, sessionId }` |
| `GET /api/media?path=<encoded>` | Authenticated local screenshot/video streaming | Streams `.png/.jpg/.webp/.gif/.svg/.mp4/.m4v/.webm/.mov` with `Content-Type` and `Cache-Control: private, max-age=300` |
| `GET /api/harnesses` | List detected harnesses | `{ harnesses: HarnessDetection[] }` |
| `GET /api/sessions?q=&harness=&live=&includeMaster=` | List unified sessions | `{ count, harnesses, sessions: UnifiedSession[] }` |
| `GET /api/transcript?sessionId=&limit=40&compact=1` | Fetch session transcript (`compact=1` compacts historical tool/command/thinking/`file_change.changes[].diff` blocks) | `SessionTranscriptResult` (includes `liveActivity`) |
| `GET /api/usage?force=false` | Fetch quota & spend telemetry | `UsageSnapshot` |
| `GET /api/catalog?force=false` | Fetch models, reasoning effort, and projects (warmed out-of-band on a worker thread) | `HarnessCatalog` |
| `POST /api/send` | Send/steer (`mode: "steer"`) or queue (`mode: "queue"`) message | Body `{ sessionId, message, attachments?, mode?, force? }` -> `SendMessageResult` |
| `POST /api/queue/manage` | Send/steer now (`action: "send"`) or delete (`action: "remove"`) a queued message | Body `{ sessionId, id, action: "send" \| "remove" }` -> `SendMessageResult` |
| `POST /api/abort` | Abort active run | Body `{ sessionId }` -> `{ ok: boolean }` |
| `POST /api/start` | Start new session | Body `StartSessionRequest` -> `{ ok, sessionId?, error? }` |
| `POST /api/organize` | Pin, pin top, folder, move to section, reorder, rename, tag, hide | Body `{ actions: OrganizeAction[] }` -> `{ ok, folders }` |
| `POST /api/archive` | Archive session | Body `{ sessionId, killTmux? }` -> `{ ok, method?, error? }` |
| `POST /api/settings` | Patch settings | Body `Partial<SuperHarnessSettings>` |
| `POST /api/control-harness` | Start/stop remote control | Body `{ harness, action }` |
| `POST /api/attachments` | Upload base64 image attachment | Body `{ dataUrl, filename? }` -> `ImageAttachment` |
| `GET /api/files/preview?path=&startLine=&endLine=` | Preview workspace file | `FilePreviewData` |
| `GET /api/pair/info`, `POST /api/pair` | Pairing (no token; phone listener only) | Pairing code in, per-phone token out |
| `POST /api/unpair` | Phone unpairs itself | Same as Revoke on the desktop |
| `POST /api/fork` | Fork a chat with its harness's own fork | Body `{ sessionId }` -> `ForkSessionResult` |
| `POST /api/session-config` | Change a chat's model, effort or permission mode | Body `{ sessionId, model?, reasoningEffort?, permissionMode? }` |
| `POST /api/sessions/read` | Mark a chat read or unread | Body `{ sessionId, unread }` |
| `GET /api/folders` | List folders | `{ folders }` |
| `GET /api/summaries`, `POST /api/summaries/refresh` | One-line thread summaries | Body `{ sessionIds?, force? }` |
| `GET /api/harnesses/updates` | Installed vs latest harness versions | Per-harness update status |
| `POST /api/dictate`, `GET /api/dictate/status` | Transcribe phone audio on the computer | Audio in, text out |
| `POST /api/push/register`, `POST /api/push/test` | Register the phone for push; send a test push | Device token via the push relay |
| `GET/POST /api/orchestrator/memory` | Master Orchestrator memory | Read or replace |
| `POST /api/client-log` | Phone connection diagnostics, one line per state change | Written to the desktop's `restart.log` |
| `GET /api/metrics` | Rolling host + mobile sync telemetry | Per-route `p50`/`p95`/`max` latency, `200`/`304`, raw vs gzipped wire bytes, SSE delta stats, worker-thread catalog status, and recent phone rollups |
| `POST /api/metrics/client` | Periodic compact mobile sync perf rollup (every 60s while active) | `{ clientId, transport, restP50Ms, restP95Ms, decodeP50Ms, decodeP95Ms, sseFrames, sseChunks, sseBytes, sseReconnects, deltaApplied, deltaFallback }` |
| `POST /api/restart` | Restart the desktop app | |

## 2. SSE Events & Replay Semantics (`GET /api/events`)

- **Chunked gzip streaming**: `SSEClient.swift` sets `Accept-Encoding: gzip` and reads whole `Data` chunks via a per-task `URLSessionDataDelegate` (`SSEChunkDecoder`), avoiding per-byte async suspensions while `ControlServer` flushes each SSE frame with `Z_SYNC_FLUSH`.
- **Monotonic sequence IDs**: Every broadcast includes `id: <seq>` (`eventSeq`). The iOS `SSEClient` persists the latest received `id` across reconnects (seeded from `/api/bootstrap.seq`) and sends `Last-Event-ID: <seq>` on reconnect.
- **Replay & `resync_required`**:
  - If `lastSeq` is within the server's 200-event buffer, missed frames (`seq > lastSeq`) are replayed in order immediately after `connected` (deduplicating replaceable snapshots). Replay frames are always full `transcript` snapshots, never partial deltas.
  - If `lastSeq + 1 < oldestBufferedSeq` (buffer gap), the server emits `event: resync_required` with `{ reason: "buffer_gap", lastSeq, currentSeq }`.
  - On `resync_required` or when iOS returns to foreground (`scenePhase == .active`), `AppStore.resync()` refreshes `/api/bootstrap?lite=1`, reloads the active transcript, and re-registers `POST /api/watch`.
- **Incremental tail updates (`transcript_delta`, opt-in via `?delta=1`)**:
  - After delivering a baseline `transcript` frame on a `delta=1` SSE connection, subsequent updates whose leading prefix is byte-identical (`keepCount >= 3` and `keepCount > messages.length / 2`) emit `event: transcript_delta` (`{ sessionId, keepCount, baseTailId, appendMessages, totalCount, hasMore, sourceMtimeMs, liveActivity?, stats? }`) instead of re-sending unchanged history.
  - Under TCP backpressure (`> 16 KB` queued), the server coalesces a full `transcript` snapshot rather than a delta, and switching `/api/watch` clears the per-connection baseline.
  - On iOS, `AppStore.applyTranscriptDelta` anchors on `baseTailId` (preserving older loaded history and `hasMore` above the 20-message SSE tail window) and self-heals via full `GET /api/transcript` fetch on any mismatch.
- **Event types**:
  - `connected`: `{ ok: true, protocolVersion: 2, seq }`
  - `resync_required`: `{ reason, lastSeq, currentSeq }`
  - `stream`: `StreamEvent`
  - `transcript`: `SessionTranscriptResult`
  - `transcript_delta`: `TranscriptDeltaEnvelope` (only when `?delta=1`)
  - `sessions`: `{ harnesses, sessions }`
  - `sessions_delta`: `SessionsDeltaEnvelope`
  - `activity`: `{ workingSessionIds }`
  - `usage`: `UsageSnapshot`
  - `state`: `SuperHarnessState`
  - `harness_update`: `HarnessUpdateJob`

## 3. Older desktops
The iOS app still works with desktops that predate these endpoints:
- `GET /api/health` 404 falls back to `GET /api/harnesses`
- `GET /api/bootstrap` 404 falls back to `GET /api/harnesses` + `GET /api/sessions`
- Features new desktops announce per session are hidden when the field is missing (for example, Fork shows only when a session has `canFork: true`).
- A response the app can't decode is logged and skipped; it never marks the computer offline.
