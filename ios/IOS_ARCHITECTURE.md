# Superharness — iOS App Architecture (`ios/`)

The iPhone and iPad app (`com.lxe.superharness`, iOS 18+) is a native SwiftUI client for the desktop app. It is a full client, not a viewer: it reads and replies to chats, starts and forks them, organizes them, dictates, and shows usage, for one or more paired computers. It is on the [App Store](https://apps.apple.com/app/id6839728222).

The desktop app stays the source of truth. The phone never talks to a harness directly; everything goes through the desktop's phone API, described in [MOBILE_API_CONTRACT.md](./MOBILE_API_CONTRACT.md). Shared data types mirror `src/shared/types.ts` in `Models/UnifiedModels.swift`; decoding is lenient, so a newer desktop's extra fields never break an older app.

## Connecting to a computer

- **Pairing** (`Views/Pairing/PairingView.swift`, `Networking/PairingClient.swift`): scan the QR code from desktop **Settings → Mobile**, pick a computer from the nearby list (Bonjour, `Networking/DesktopBrowser.swift`), or type an address, then enter the 6-digit code the desktop shows. Pairing returns a per-phone token, kept in the Keychain (`Networking/KeychainStore.swift`).
- **Several computers** (`Models/PairedMachine.swift`): each paired computer is remembered with its token and addresses; the list switches between them.
- **Transport**: Tailscale when the phone is on the same tailnet, else the Tailcat tunnel (the default), else the local network. Tailcat runs through `Networking/TailcatTunnel.swift` on top of `Packages/TailcatKit`, a pure-Swift implementation of the Tailcat v0.8.0 client protocol (CBOR addresses, DERP v2 over TLS, Disco direct UDP upgrade, WireGuard `Noise_IKpsk2` via CryptoKit, and a lightweight userspace IPv6/TCP stack — zero Go runtime or gVisor netstack), reaching the computer over Tailscale's relays or direct UDP without a Tailscale account.
- **Live updates** (`Networking/SSEClient.swift`): one server-sent event stream with sequence IDs and replay; a gap triggers a full resync from `/api/bootstrap`. A dropped stream or an undecodable response is logged (and sent to the desktop's log through `/api/client-log`) but doesn't mark the computer offline.
- **Push** (`Networking/PushManager.swift`): the app registers its APNs token with the desktop, which notifies it through the push relay when an agent finishes or needs input.

## App structure

| Area | Files | What it does |
|---|---|---|
| State | `State/AppStore.swift` | One observable store: sessions, transcripts, usage, settings, connection state; every action the views call |
| Networking | `Networking/SuperHarnessClient.swift`, `MockSuperHarnessClient.swift` | HTTP client for the phone API; the mock backs Demo Mode and UI tests |
| Chat list | `Views/SessionListView.swift` | Harness bar (a centered pill, wrapping into rows past five harnesses), sections, pins, folders, search, swipe and long-press menus (pin, move to folder or section, fork, archive), working shimmer and background-task clock |
| Chat | `Views/SessionDetailView.swift`, `Blocks/CoalescedBlockViews.swift`, `LiveStepsBarView.swift`, `QueuedMessagesTrayView.swift` | Transcript blocks (text, images, thinking, commands, diffs, tool calls, questions, notices), live activity, queued messages, fork marker |
| Composer | `Views/ComposerView.swift`, `Networking/DictationController.swift` | Text, photo and file attachments, dictation (also in CarPlay), send, queue and stop in one button |
| New chat | `Views/Draft/NewSessionSheet.swift`, `DraftChatView.swift` | Harness, folder, model and effort pickers |
| Usage | `Views/Usage/UsageSheetView.swift` | Quota gauges, pace and 7-day spend |
| Settings | `Views/Settings/HostConnectionSheet.swift` | Connections, Harnesses, Appearance, General (notifications, Demo Mode, developer) |
| Design | `Theme/DesignTokens.swift`, `DesignSystem/` | Colors and type from the desktop's `src/renderer/ui/tokens.css`, shared primitives, Markdown renderer |

## Building and testing

`project.yml` generates `SuperHarness.xcodeproj` with XcodeGen. Bump the version in `MARKETING_VERSION` there and in the generated project.

- `SuperHarnessTests/`: models, SSE parsing, pairing, Tailcat transport, Markdown, store logic.
- `SuperHarnessUITests/`: screenshot tests for the website and menus (Demo Mode), plus `LiveE2ETests` against a running desktop.
- `scripts/publish-ota.sh`: ad-hoc build published for over-the-air install; `scripts/install-device.sh`: build and run on a connected iPhone; `scripts/sync-from-linux.sh`: copy the desktop sources to a Mac checkout without touching `ios/`.
