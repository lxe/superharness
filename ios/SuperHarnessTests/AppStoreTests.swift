import AVFoundation
import Foundation
import XCTest
#if canImport(UserNotifications)
import UserNotifications
#endif
@testable import SuperHarness

@MainActor
final class AppStoreTests: XCTestCase {
    private func makeStore() async -> AppStore {
        let suiteName = "AppStoreTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let keychain = InMemoryKeychainStore()
        let store = AppStore(client: MockSuperHarnessClient(), keychain: keychain, defaults: defaults)
        await store.bootstrap()
        return store
    }

    func testDisablingHarnessRemovesItFromDockAndClearsItsFilter() async throws {
        let store = await makeStore()
        XCTAssertTrue(store.dockHarnesses.contains(.pi))
        store.selectedHarnessFilter = .pi

        await store.setHarnessEnabled(.pi, enabled: false)

        XCTAssertFalse(store.dockHarnesses.contains(.pi))
        XCTAssertEqual(store.dockHarnesses, store.harnessOrder.filter { $0 != .pi })
        XCTAssertNil(store.selectedHarnessFilter)
    }

    func testDraftsSurviveRelaunchUntilSentOrDeleted() async throws {
        let directory = FileManager.default.temporaryDirectory
            .appendingPathComponent("AppStoreTests-drafts-\(UUID().uuidString)", isDirectory: true)
        defer { try? FileManager.default.removeItem(at: directory) }

        let first = await makeStore()
        first.enableDraftPersistence(directory: directory)
        let sessionId = try XCTUnwrap(first.sessions.first(where: { !$0.isMaster })?.id)
        let photo = ImageAttachment(name: "photo-1.jpg", previewDataUrl: "data:image/jpeg;base64,AAAA")

        first.draftInputs[sessionId] = "half-typed reply"
        first.draftInputs[AppStore.newThreadDraftKey] = "new thread idea"
        first.draftAttachments[AppStore.newThreadDraftKey] = [photo]
        first.newThreadConfig = NewThreadDraftConfig(
            harness: .claudeTmux, projectPath: "/tmp/project", modelId: "opus", reasoning: "medium", remoteControl: true
        )
        first.flushDrafts()
        first.stopEventStream()

        // A fresh store (app relaunch) restores text, attachments and the New Chat setup.
        let second = await makeStore()
        defer { second.stopEventStream() }
        second.enableDraftPersistence(directory: directory)
        XCTAssertEqual(second.draftInputs[sessionId], "half-typed reply")
        XCTAssertEqual(second.draftInputs[AppStore.newThreadDraftKey], "new thread idea")
        XCTAssertEqual(second.draftAttachments[AppStore.newThreadDraftKey], [photo])
        XCTAssertEqual(second.newThreadConfig.harness, .claudeTmux)
        XCTAssertEqual(second.newThreadConfig.modelId, "opus")
        XCTAssertTrue(second.newThreadConfig.remoteControl)

        // Leaving the New Chat page and reopening it keeps the draft and the chosen harness.
        second.openDraftChat()
        second.clearDetailRoute()
        second.openDraftChat()
        XCTAssertEqual(second.detailRoute, .draft(.claudeTmux))
        XCTAssertEqual(second.draftInputs[AppStore.newThreadDraftKey], "new thread idea")

        // Opening it for a specific harness switches harness but keeps the message.
        second.openDraftChat(for: .codex)
        XCTAssertEqual(second.detailRoute, .draft(.codex))
        XCTAssertEqual(second.draftInputs[AppStore.newThreadDraftKey], "new thread idea")

        // Starting the session is what clears the New Chat draft; the session draft is untouched.
        second.clearNewThreadDraft()
        second.flushDrafts()
        let saved = DraftPersistence(directory: directory).load()
        XCTAssertNil(saved.inputs[AppStore.newThreadDraftKey])
        XCTAssertNil(saved.attachments[AppStore.newThreadDraftKey])
        XCTAssertEqual(saved.inputs[sessionId], "half-typed reply")
    }

    func testBootstrapLoadsDemoFixturesAndFiltersCorrectly() async {
        let store = await makeStore()
        defer { store.stopEventStream() }

        XCTAssertNotNil(store.masterSession)
        XCTAssertEqual(store.harnesses.count, 5)
        XCTAssertTrue(store.harnesses.contains(where: { $0.id == .muse }))
        XCTAssertTrue(store.harnesses.contains(where: { $0.id == .pi }))
        XCTAssertNotNil(store.usage)
        XCTAssertNotNil(store.usage?.muse)
        XCTAssertEqual(store.usage?.pi?.spend24hUsd, 1.2)
        XCTAssertNotNil(store.catalog)
        XCTAssertFalse(store.pinnedToTopSessions.isEmpty)

        // Filter by Muse
        store.selectedHarnessFilter = .muse
        let museOnly = store.filteredNonMasterSessions
        XCTAssertFalse(museOnly.isEmpty)
        XCTAssertTrue(museOnly.allSatisfy { $0.harness.harnessGroup == .muse })

        // Filter by Codex
        store.selectedHarnessFilter = .codex
        let codexOnly = store.filteredNonMasterSessions
        XCTAssertFalse(codexOnly.isEmpty)
        XCTAssertTrue(codexOnly.allSatisfy { $0.harness.harnessGroup == .codex })

        // Search query
        store.selectedHarnessFilter = nil
        store.searchQuery = "tailscale"
        let matches = store.filteredNonMasterSessions
        XCTAssertEqual(matches.count, 1)
        XCTAssertEqual(matches.first?.id, "codex:cx-control-server")
    }

    func testPinPinToTopHideAndArchiveActions() async {
        let store = await makeStore()
        defer { store.stopEventStream() }

        guard let target = store.sessions.first(where: { $0.id == "claude-tmux:cc-usage-redesign" }) else {
            return XCTFail("Expected demo session")
        }
        XCTAssertFalse(target.pinned)
        XCTAssertFalse(target.pinnedToTop)

        await store.togglePin(target)
        XCTAssertTrue(store.sessions.first(where: { $0.id == target.id })?.pinned == true)

        if let updated = store.sessions.first(where: { $0.id == target.id }) {
            await store.togglePinToTop(updated)
        }
        XCTAssertTrue(store.pinnedToTopSessions.contains(where: { $0.id == target.id }))

        if let updated = store.sessions.first(where: { $0.id == target.id }) {
            await store.toggleHideSession(updated)
        }
        XCTAssertFalse(store.filteredNonMasterSessions.contains(where: { $0.id == target.id }))

        if let updated = store.sessions.first(where: { $0.id == target.id }) {
            await store.archiveSession(updated)
        }
        XCTAssertEqual(store.sessions.first(where: { $0.id == target.id })?.status, .archived)
    }

    func testDemoQueueWhenBusyAndAbortStopsRun() async {
        let store = await makeStore()
        defer { store.stopEventStream() }

        // antigravity:agy-ios-companion starts in working state in MockSuperHarnessClient
        let busyId = "antigravity:agy-ios-companion"
        await store.loadTranscript(for: busyId)
        XCTAssertTrue(store.isSessionBusy(busyId))
        let initialQueuedCount = store.liveActivity(for: busyId)?.queuedMessages?.count ?? 0

        // Sending while busy should queue the follow-up message
        await store.sendMessage(for: busyId, text: "Queued follow-up test")
        await store.loadTranscript(for: busyId)
        let afterQueuedCount = store.liveActivity(for: busyId)?.queuedMessages?.count ?? 0
        XCTAssertEqual(afterQueuedCount, initialQueuedCount + 1)

        // Aborting should mark session idle
        await store.abortRun(for: busyId)
        XCTAssertFalse(store.isSessionBusy(busyId))
    }

    func testDemoSendStartsStreamingAndProducesAssistantReply() async {
        let store = await makeStore()
        defer { store.stopEventStream() }

        let sessionId = "claude-tmux:cc-usage-redesign"
        await store.loadTranscript(for: sessionId)
        let beforeCount = store.messages(for: sessionId).count

        await store.sendMessage(for: sessionId, text: "Verify hero window math")
        // Give MockSuperHarnessClient brief time to process simulated reply
        try? await Task.sleep(nanoseconds: 1_900_000_000)
        await store.loadTranscript(for: sessionId)

        let afterMessages = store.messages(for: sessionId)
        XCTAssertGreaterThanOrEqual(afterMessages.count, beforeCount + 2)
        XCTAssertFalse(store.isSessionBusy(sessionId))
    }

    func testEnvironmentOverridesConfigureLiveHostWhenNoClientInjected() {
        let suiteName = "AppStoreEnvTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let keychain = InMemoryKeychainStore()

        let store = AppStore(
            client: nil,
            keychain: keychain,
            defaults: defaults,
            environment: [
                "SH_HOST_URL": "http://100.64.0.10:47890",
                "SH_BEARER_TOKEN": "secret-token-xyz",
                "SH_CONNECTION_MODE": "live",
            ]
        )

        XCTAssertEqual(store.hostURLString, "http://100.64.0.10:47890")
        XCTAssertEqual(store.bearerToken, "secret-token-xyz")
        XCTAssertEqual(store.connectionMode, .live)
        XCTAssertEqual(store.connectionHealth, .connecting)
        XCTAssertEqual(defaults.string(forKey: "sh.hostURL"), "http://100.64.0.10:47890")
        XCTAssertEqual(defaults.string(forKey: "sh.connectionMode"), "live")
        XCTAssertEqual(keychain.loadToken(for: "desktop-control-server"), "secret-token-xyz")
    }

    func testSelectSessionCallsWatchSessionAndResyncRequiredTriggersBootstrap() async {
        let suiteName = "AppStoreSyncV1Tests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let keychain = InMemoryKeychainStore()
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: keychain, defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()
        XCTAssertEqual(store.protocolVersion, 1)
        let initialBootstraps = await mock.bootstrapCallCount
        XCTAssertEqual(initialBootstraps, 1)

        // Selecting a session calls watchSession with its ID
        store.selectSession("codex:cx-control-server")
        try? await Task.sleep(nanoseconds: 120_000_000)
        let watchedAfterSelect = await mock.watchedSessions
        XCTAssertTrue(watchedAfterSelect.contains("codex:cx-control-server"))

        // Emitting resync_required over SSE triggers a lightweight resync()
        await mock.emitServerEventForTesting(.resyncRequired)
        try? await Task.sleep(nanoseconds: 180_000_000)
        let afterResyncBootstraps = await mock.bootstrapCallCount
        XCTAssertGreaterThan(afterResyncBootstraps, initialBootstraps)

        // loadMediaData fetches and caches media bytes
        let firstBytes = await store.loadMediaData(path: "/tmp/sample.png")
        XCTAssertNotNil(firstBytes)
        XCTAssertFalse(firstBytes?.isEmpty ?? true)
    }

    func testInitialSessionIdEnvVarAndSessionRowSubtitleFormatting() async {
        let suiteName = "AppStoreInitialSessionTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let keychain = InMemoryKeychainStore()
        let store = AppStore(
            client: MockSuperHarnessClient(),
            keychain: keychain,
            defaults: defaults,
            environment: ["SH_INITIAL_SESSION_ID": "codex:cx-control-server"]
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        XCTAssertEqual(store.selectedSessionId, "codex:cx-control-server")
        XCTAssertEqual(store.pendingInitialSessionId, "codex:cx-control-server")

        // Subtitle formatting suppresses redundant harness names and duplicate previews
        let duplicateSession = UnifiedSession(
            id: "antigravity:dup",
            harness: .antigravity,
            title: "Blue Bubbles Native Project",
            preview: "  blue bubbles   native project  ",
            projectName: "Antigravity"
        )
        XCTAssertNil(SessionRowFormatting.cleanPreview(for: duplicateSession))
        XCTAssertNil(SessionRowFormatting.cleanProjectName(for: duplicateSession))

        let distinctSession = UnifiedSession(
            id: "codex:real",
            harness: .codex,
            title: "Fix mobile SSE reconnect",
            preview: "Added Last-Event-ID replay buffer handling",
            projectName: "super-harness"
        )
        XCTAssertEqual(SessionRowFormatting.cleanPreview(for: distinctSession), "Added Last-Event-ID replay buffer handling")
        XCTAssertEqual(SessionRowFormatting.cleanProjectName(for: distinctSession), "super-harness")
    }

    func testSearchResultsFollowHostRankingAndLiftParentsByChildren() {
        let a = UnifiedSession(id: "codex:a", harness: .codex, title: "A", updatedAt: 3000)
        let b = UnifiedSession(id: "codex:b", harness: .codex, title: "B", updatedAt: 2000)
        let c = UnifiedSession(id: "codex:c", harness: .codex, title: "C", updatedAt: 1000)
        let d = UnifiedSession(id: "codex:d", harness: .codex, title: "D", updatedAt: 4000)
        let child = UnifiedSession(id: "codex:b-child", harness: .codex, title: "B child", updatedAt: 5000)
        let hits: [String: SessionSearchHit] = [
            "codex:a": SessionSearchHit(sessionId: "codex:a", score: 500, matchedIn: "title"),
            "codex:b-child": SessionSearchHit(sessionId: "codex:b-child", score: 1000, matchedIn: "title"),
            "codex:c": SessionSearchHit(sessionId: "codex:c", score: 200, matchedIn: "transcript"),
        ]
        let ranked = AppStore.rankedSearchResults([a, b, c, d], hits: hits, children: ["codex:b": [child]])
        XCTAssertEqual(ranked.map(\.id), ["codex:b", "codex:a", "codex:c", "codex:d"])
    }

    func testArchiveActiveSessionClearsRouteAndDraftRouteFlow() async {
        let suiteName = "AppStoreDraftArchiveTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let keychain = InMemoryKeychainStore()
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: keychain, defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()

        // Open inline draft chat for Codex
        store.openDraftChat(for: .codex)
        XCTAssertNil(store.selectedSessionId)
        XCTAssertEqual(store.detailRoute, .draft(.codex))

        // Starting a session transitions cleanly to .session(newId)
        let startedId = await store.startSession(
            StartSessionRequest(
                harness: .codex,
                cwd: "/Users/lxe/Developer/super-harness",
                prompt: "Run smoke check"
            )
        )
        XCTAssertNotNil(startedId)
        XCTAssertEqual(store.selectedSessionId, startedId)
        XCTAssertEqual(store.detailRoute, startedId.map { .session($0) })

        // Archiving the currently active session clears selection & detailRoute cleanly
        if let active = store.activeSession {
            await store.archiveSession(active)
        }
        XCTAssertNil(store.selectedSessionId)
        XCTAssertNil(store.detailRoute)

        // Env var SH_INITIAL_ROUTE=draft initializes directly into DraftChatView route
        let draftEnvStore = AppStore(
            client: nil,
            keychain: InMemoryKeychainStore(),
            defaults: UserDefaults(suiteName: "AppStoreDraftEnv.\(UUID().uuidString)")!,
            environment: [
                "SH_INITIAL_ROUTE": "draft",
                "SH_INITIAL_HARNESS": "claude-cli",
            ]
        )
        XCTAssertEqual(draftEnvStore.detailRoute, .draft(.claudeCli))
        XCTAssertEqual(draftEnvStore.pendingInitialRoute, .draft(.claudeCli))
    }

    func testSetSessionModelDeduplicatesTranscriptsAndFiltersProjectsPerHarness() async {
        let suiteName = "AppStorePerfDictationTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        let keychain = InMemoryKeychainStore()
        let store = AppStore(client: MockSuperHarnessClient(), keychain: keychain, defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()

        // 1. Mid-session model & effort switching
        let sid = "codex:cx-control-server"
        await store.setSessionModel(sessionId: sid, model: "gpt-6.2-astra", reasoningEffort: "medium")
        let updated = store.sessions.first(where: { $0.id == sid })
        XCTAssertEqual(updated?.model, "gpt-6.2-astra")
        XCTAssertEqual(updated?.reasoningEffort, "medium")

        // 2. Per-harness project filtering
        let codexProjects = DraftProjectFilter.projects(for: .codex, in: store.catalog)
        XCTAssertTrue(codexProjects.allSatisfy { $0.harnesses.contains(.codex) })
        XCTAssertFalse(codexProjects.contains(where: { $0.name == "obsidian-kit" }))

        let agyProjects = DraftProjectFilter.projects(for: .antigravity, in: store.catalog)
        XCTAssertTrue(agyProjects.contains(where: { $0.name == "obsidian-kit" }))
        XCTAssertFalse(agyProjects.contains(where: { $0.name == "security-playbooks" }))

        // 3. Tail-only limit default (15) & loadEarlierMessages (+25 -> 40)
        XCTAssertEqual(store.transcriptLimit(for: sid), 15)
        await store.loadEarlierMessages(for: sid)
        XCTAssertEqual(store.transcriptLimit(for: sid), 40)

        // 4. Transcript SSE deduplication
        let tr = SessionTranscriptResult(
            sessionId: sid,
            messages: [UnifiedMessage(id: "m-1", role: .assistant, timestamp: 1000, blocks: [.text(text: "Hi")])],
            totalCount: 1,
            hasMore: false,
            sourceMtimeMs: 9999,
            liveActivity: LiveActivityState(isWorking: false)
        )
        XCTAssertTrue(store.applyTranscriptUpdate(tr))
        XCTAssertFalse(store.applyTranscriptUpdate(tr))

        var trChanged = tr
        trChanged.sourceMtimeMs = 10000
        XCTAssertTrue(store.applyTranscriptUpdate(trChanged))

        // 5. Dictation status & transcription via mock
        await store.refreshDictationStatus()
        XCTAssertEqual(store.dictationStatus?.healthy, true)
        XCTAssertEqual(store.dictationStatus?.model, "whisper-large-v3-turbo")
    }

    func testColdLaunchOfflineAutoReconnectsWhenDesktopOpens() async {
        let defaults = UserDefaults(suiteName: "AppStoreReconnectCold.\(UUID().uuidString)")!
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        let mock = MockSuperHarnessClient()
        await mock.setSimulateOffline(true)

        let store = AppStore(
            client: mock,
            keychain: InMemoryKeychainStore(),
            defaults: defaults,
            reconnectIntervalNs: 40_000_000
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        XCTAssertTrue(store.sessions.isEmpty)
        XCTAssertNotNil(store.lastError)
        if case .offline = store.connectionHealth {} else {
            XCTFail("Expected .offline after failed cold bootstrap, got \(store.connectionHealth)")
        }

        // Desktop app opens
        await mock.setSimulateOffline(false)

        // Wait up to 600ms for autoReconnectLoop to recover
        for _ in 0..<20 {
            if store.connectionHealth == .connected && !store.sessions.isEmpty { break }
            try? await Task.sleep(nanoseconds: 30_000_000)
        }

        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertNil(store.lastError)
        XCTAssertFalse(store.sessions.isEmpty)
    }

    func testUndecodableReplyKeepsTheHostConnected() async {
        let defaults = UserDefaults(suiteName: "AppStoreBadReply.\(UUID().uuidString)")!
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults, reconnectIntervalNs: 5_000_000_000)
        defer { store.stopEventStream() }
        await store.bootstrap()
        XCTAssertEqual(store.connectionHealth, .connected)
        // The host answered, so a body the app cannot read is an error, not Offline.
        await mock.setSimulateBadBootstrap(true)
        await store.resync()
        XCTAssertEqual(store.connectionHealth, .connected)
        await store.refresh()
        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertFalse(store.isOfflineConfirmed)
    }

    func testForkOpensTheNewThreadWithItsMarker() async {
        let defaults = UserDefaults(suiteName: "AppStoreFork.\(UUID().uuidString)")!
        defaults.set(ConnectionMode.demo.rawValue, forKey: "sh.connectionMode")
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }
        await store.bootstrap()
        guard let source = store.sessions.first(where: { $0.id == "codex:cx-control-server" }) else {
            return XCTFail("demo session missing")
        }
        let before = store.selectedSessionId
        await store.forkSession(source)
        // The new session reaches the list through the (batched) session event stream.
        for _ in 0..<60 {
            if let id = store.selectedSessionId, id != before, store.sessions.contains(where: { $0.id == id }) { break }
            try? await Task.sleep(nanoseconds: 50_000_000)
        }
        let forkId = store.selectedSessionId
        XCTAssertNotNil(forkId)
        XCTAssertNotEqual(forkId, source.id)
        let fork = store.sessions.first(where: { $0.id == forkId })
        XCTAssertEqual(fork?.forkedFrom?.sessionId, source.id)
    }

    func testSectionsListNamedSectionsThenUngrouped() async {
        let defaults = UserDefaults(suiteName: "AppStoreSections.\(UUID().uuidString)")!
        defaults.set(ConnectionMode.demo.rawValue, forKey: "sh.connectionMode")
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }
        await store.bootstrap()
        let sections = store.availableSections(for: .codex)
        XCTAssertEqual(sections.last?.label, "Ungrouped")
        XCTAssertFalse(sections.dropLast().contains(where: { $0.label == "Ungrouped" }))
    }

    func testWarningGlyphIsNotTheSyncGlyph() {
        XCTAssertEqual(ConnectionStatusPill.glyph(health: .offline("x"), isSyncing: true, offlineConfirmed: true), .problem)
    }

    func testMidSessionDisconnectThenConnectedClearsErrorAndResyncs() async {
        let defaults = UserDefaults(suiteName: "AppStoreReconnectMid.\(UUID().uuidString)")!
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        let mock = MockSuperHarnessClient()
        let store = AppStore(
            client: mock,
            keychain: InMemoryKeychainStore(),
            defaults: defaults,
            reconnectIntervalNs: 5_000_000_000
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        try? await Task.sleep(nanoseconds: 80_000_000)
        let beforeBootstraps = await mock.bootstrapCallCount

        // Right after a successful fetch, an event-stream drop does not mean the host is gone:
        // the app stays connected while the stream reconnects.
        await mock.emitServerEventForTesting(.disconnected("Connection lost"))
        try? await Task.sleep(nanoseconds: 80_000_000)
        XCTAssertEqual(store.connectionHealth, .connected)
        await mock.emitServerEventForTesting(.connected)
        try? await Task.sleep(nanoseconds: 80_000_000)

        // With no recent fetch, failed stream reconnects in a row are a real disconnect.
        store.hostFetchFreshness = 0
        store.lastError = "Stale network error"
        for _ in 0..<3 {
            await mock.emitServerEventForTesting(.disconnected("Connection lost"))
            try? await Task.sleep(nanoseconds: 40_000_000)
        }
        try? await Task.sleep(nanoseconds: 40_000_000)
        if case .offline = store.connectionHealth {} else {
            XCTFail("Expected .offline on disconnect")
        }
        XCTAssertFalse(store.isOfflineConfirmed, "the warning waits for the grace period")

        await mock.emitServerEventForTesting(.connected)
        for _ in 0..<20 {
            let currentCount = await mock.bootstrapCallCount
            if store.connectionHealth == .connected && currentCount > beforeBootstraps { break }
            try? await Task.sleep(nanoseconds: 30_000_000)
        }

        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertNil(store.lastError)
        let afterBootstraps = await mock.bootstrapCallCount
        XCTAssertGreaterThan(afterBootstraps, beforeBootstraps)
    }

    func testSceneBecameActiveRetriesBootstrapWhenNotYetBootstrapped() async {
        let defaults = UserDefaults(suiteName: "AppStoreReconnectForeground.\(UUID().uuidString)")!
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        let mock = MockSuperHarnessClient()
        await mock.setSimulateOffline(true)

        let store = AppStore(
            client: mock,
            keychain: InMemoryKeychainStore(),
            defaults: defaults,
            reconnectIntervalNs: 60_000_000_000
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        XCTAssertTrue(store.sessions.isEmpty)
        if case .offline = store.connectionHealth {} else {
            XCTFail("Expected .offline before foreground retry")
        }

        // Simulate app going to background, Desktop opening, then returning to foreground
        await store.handleScenePhaseChanged(.background)
        await mock.setSimulateOffline(false)
        await store.handleSceneBecameActive()

        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertNil(store.lastError)
        XCTAssertFalse(store.sessions.isEmpty)
    }

    func testOptimisticPendingMessageInsertionReconciliationExpiryAndRetry() async {
        let defaults = UserDefaults(suiteName: "AppStorePending.\(UUID().uuidString)")!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()
        let sid = "muse:muse-orb-review"
        await store.loadTranscript(for: sid)

        // 1. Synchronous optimistic insertion clears draft and immediately renders pending bubble
        await mock.setSimulateSendError("Host temporarily unreachable")
        store.draftInputs[sid] = "Ship optimistic user bubbles"
        let pending = store.submitMessage(for: sid)
        XCTAssertNotNil(pending)
        XCTAssertEqual(store.draftInputs[sid], "")
        XCTAssertEqual(store.pendingOutgoingBySessionId[sid]?.count, 1)
        XCTAssertEqual(store.pendingOutgoingBySessionId[sid]?.first?.state, .sending)
        XCTAssertTrue(store.messages(for: sid).contains(where: { $0.id == pending?.messageId && $0.role == .user }))

        // 2. Send failure keeps the bubble in .failed state
        try? await Task.sleep(nanoseconds: 120_000_000)
        if case .failed(let err) = store.pendingOutgoingBySessionId[sid]?.first?.state {
            XCTAssertEqual(err, "Host temporarily unreachable")
        } else {
            XCTFail("Expected failed delivery state")
        }
        XCTAssertTrue(store.messages(for: sid).contains(where: { $0.id == pending?.messageId }))

        // 3. Retry clears error and reconciles away once transcript echoes the user message
        await mock.setSimulateSendError(nil)
        if let messageId = pending?.messageId {
            store.retryPendingMessage(for: sid, messageId: messageId)
        }
        try? await Task.sleep(nanoseconds: 150_000_000)
        XCTAssertTrue(store.pendingOutgoingBySessionId[sid]?.isEmpty ?? true)

        // 4. Direct reconciliation matches text within timestamp >= createdAt - 10s & expires .sent after 90s
        let baseTs = 1_732_500_000_000.0
        store.pendingOutgoingBySessionId[sid] = [
            PendingOutgoingMessage(id: "p-match", text: "Check pace bar", createdAt: baseTs, state: .sent),
            PendingOutgoingMessage(id: "p-expired", text: "Old message", createdAt: baseTs - 95_000, state: .sent),
            PendingOutgoingMessage(id: "p-keep", text: "Still in flight", createdAt: baseTs, state: .sending),
        ]
        let echoed = SessionTranscriptResult(
            sessionId: sid,
            messages: [
                UnifiedMessage(
                    id: "u-echo",
                    role: .user,
                    timestamp: baseTs - 5_000,
                    blocks: [.text(text: "Check pace bar")]
                ),
            ],
            sourceMtimeMs: baseTs
        )
        store.reconcilePendingOutgoing(for: sid, transcript: echoed, nowMs: baseTs)
        XCTAssertEqual(store.pendingOutgoingBySessionId[sid]?.map(\.id), ["p-keep"])
    }

    func testUnchangedSessionsAndActivityUpdatesDoNotMutateObservedProperties() async {
        final class FlagBox: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func set() { lock.lock(); value = true; lock.unlock() }
            func get() -> Bool { lock.lock(); defer { lock.unlock() }; return value }
        }

        let defaults = UserDefaults(suiteName: "AppStoreNoopDiff.\(UUID().uuidString)")!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()
        try? await Task.sleep(nanoseconds: 80_000_000)

        let sessionsChanged = FlagBox()
        let harnessesChanged = FlagBox()
        let workingChanged = FlagBox()

        withObservationTracking {
            _ = store.sessions
        } onChange: {
            sessionsChanged.set()
        }
        withObservationTracking {
            _ = store.harnesses
        } onChange: {
            harnessesChanged.set()
        }
        withObservationTracking {
            _ = store.hostWorkingSessionIds
        } onChange: {
            workingChanged.set()
        }

        // Emit identical sessions + harnesses + activity -> none of the tracked properties should fire onChange
        await mock.emitServerEventForTesting(
            .sessions(
                harnesses: store.harnesses,
                sessions: store.sessions,
                workingSessionIds: Array(store.hostWorkingSessionIds)
            )
        )
        await mock.emitServerEventForTesting(.activity(Array(store.hostWorkingSessionIds)))
        try? await Task.sleep(nanoseconds: 100_000_000)

        XCTAssertFalse(sessionsChanged.get())
        XCTAssertFalse(harnessesChanged.get())
        XCTAssertFalse(workingChanged.get())
    }

    func testActivityEventMirrorsHostWorkingSpinnersAndMasterStaysIdle() async {
        let defaults = UserDefaults(suiteName: "AppStoreActivity.\(UUID().uuidString)")!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()
        try? await Task.sleep(nanoseconds: 80_000_000)

        // Initial bootstrap mirrors activeWorkingSessionIds from host
        XCTAssertTrue(store.hostWorkingSessionIds.contains("antigravity:agy-ios-companion"))
        XCTAssertFalse(store.isSessionBusy("master:root"))

        // Emit SSE event: activity with codex + muse working
        await mock.emitServerEventForTesting(.activity(["codex:cx-control-server", "muse:muse-orb-review"]))
        try? await Task.sleep(nanoseconds: 100_000_000)

        XCTAssertEqual(store.hostWorkingSessionIds, Set(["codex:cx-control-server", "muse:muse-orb-review"]))
        XCTAssertTrue(store.isSessionBusy("codex:cx-control-server"))
        XCTAssertTrue(store.isSessionBusy("muse:muse-orb-review"))
        XCTAssertTrue(store.isAnyWorking(for: .codex))
        XCTAssertTrue(store.isAnyWorking(for: .muse))
        XCTAssertFalse(store.isSessionBusy("master:root"))

        // Clearing activity stops spinners on idle sessions
        await mock.emitServerEventForTesting(.activity([]))
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertTrue(store.hostWorkingSessionIds.isEmpty)
        XCTAssertFalse(store.isSessionBusy("codex:cx-control-server"))
        XCTAssertFalse(store.isSessionBusy("muse:muse-orb-review"))
    }

    /// Regression: right after a send, the host's working list lags the open chat's transcript.
    /// A lagging list must not wipe the open chat's working state (the Running row flashed).
    func testLaggingActivityListDoesNotClearOpenChatWorkingState() async {
        let defaults = UserDefaults(suiteName: "AppStoreLag.\(UUID().uuidString)")!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }
        await store.bootstrap()
        try? await Task.sleep(nanoseconds: 80_000_000)

        let sid = "codex:cx-control-server"
        store.selectedSessionId = sid
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [UnifiedMessage(id: "m1", role: .user, timestamp: 1000, blocks: [.text(text: "hi")])],
            hasMore: false,
            sourceMtimeMs: 1000,
            liveActivity: LiveActivityState(isWorking: true)
        ))

        // The host's list has not caught up with the new turn yet.
        await mock.emitServerEventForTesting(.activity([]))
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(store.transcriptsBySessionId[sid]?.liveActivity?.isWorking, true)

        // Once the chat is no longer open, the host's list is trusted again.
        store.selectedSessionId = nil
        await mock.emitServerEventForTesting(.activity(["muse:muse-orb-review"]))
        try? await Task.sleep(nanoseconds: 100_000_000)
        XCTAssertEqual(store.transcriptsBySessionId[sid]?.liveActivity?.isWorking, false)
    }

    func testProtocolV2SessionsDeltaUpsertsRemovesReordersAndSkipsNoOp() async {
        final class FlagBox: @unchecked Sendable {
            private let lock = NSLock()
            private var value = false
            func set() { lock.lock(); value = true; lock.unlock() }
            func get() -> Bool { lock.lock(); defer { lock.unlock() }; return value }
        }

        let defaults = UserDefaults(suiteName: "AppStoreDelta.\(UUID().uuidString)")!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { store.stopEventStream() }

        await store.bootstrap()
        try? await Task.sleep(nanoseconds: 80_000_000)

        let existingCount = store.sessions.count
        guard var updatedCodex = store.sessions.first(where: { $0.id == "codex:cx-control-server" }) else {
            return XCTFail("Expected codex session")
        }
        updatedCodex.title = "Protocol v2 Delta Updated Title"

        let brandNew = UnifiedSession(
            id: "muse:delta-new",
            harness: .muse,
            title: "Fresh Delta Session",
            updatedAt: Date().timeIntervalSince1970 * 1000.0
        )

        let delta = SessionsDeltaEnvelope(
            upserts: [updatedCodex, brandNew],
            removedIds: ["codex:cx-test-harness"],
            order: ["muse:delta-new", "codex:cx-control-server"],
            harnesses: nil,
            activeWorkingSessionIds: ["muse:delta-new"]
        )
        await mock.emitServerEventForTesting(.sessionsDelta(delta))
        try? await Task.sleep(nanoseconds: 100_000_000)

        XCTAssertEqual(store.sessions.count, existingCount) // +1 added, -1 removed
        XCTAssertFalse(store.sessions.contains(where: { $0.id == "codex:cx-test-harness" }))
        XCTAssertEqual(store.sessions.first?.id, "muse:delta-new")
        XCTAssertEqual(store.sessions[1].id, "codex:cx-control-server")
        XCTAssertEqual(store.sessions[1].title, "Protocol v2 Delta Updated Title")
        XCTAssertEqual(store.hostWorkingSessionIds, Set(["muse:delta-new"]))
        XCTAssertTrue(store.isSessionBusy("muse:delta-new"))

        // Re-applying an identical no-op delta must NOT trigger observation mutation on store.sessions
        let sessionsMutated = FlagBox()
        withObservationTracking {
            _ = store.sessions
        } onChange: {
            sessionsMutated.set()
        }
        let noopDelta = SessionsDeltaEnvelope(
            upserts: [updatedCodex],
            removedIds: [],
            order: nil,
            harnesses: nil,
            activeWorkingSessionIds: ["muse:delta-new"]
        )
        store.applySessionsDelta(noopDelta)
        XCTAssertFalse(sessionsMutated.get())
    }

    @MainActor
    func testStreamOverlayDeduplicatesPersistedMultiToolClaudeTurn() {
        let sid = "claude:multi-tool-test"
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: .init(suiteName: UUID().uuidString)!)

        // Initial persisted transcript before the turn starts
        let initialUser = UnifiedMessage(id: "u-1", role: .user, timestamp: 1000, blocks: [.text(text: "check omnara")])
        let prevAssistant = UnifiedMessage(id: "a-1", role: .assistant, timestamp: 1001, blocks: [.text(text: "previous reply")])
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [initialUser, prevAssistant],
            totalCount: 2,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: false)
        ))

        // 1. Stream starts -> captures baseline (a-1, 1 block); empty streaming bubble is NOT shown
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .start))
        XCTAssertEqual(store.messages(for: sid).count, 2, "Empty start stream event should not render a blank duplicate bubble")

        // 2. Before persistence catches up, live stream blocks & text SHOULD render
        let cmd1 = UnifiedBlock.command(command: "ls -la", cwd: nil, output: nil, exitCode: nil, durationMs: nil, status: "running")
        let cmd2 = UnifiedBlock.command(command: "git status", cwd: nil, output: nil, exitCode: nil, durationMs: nil, status: "running")
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd1))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd2))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .delta, text: "Omnara is already on the page, but without its X handle."))

        let prePersistMsgs = store.messages(for: sid)
        XCTAssertEqual(prePersistMsgs.count, 3)
        XCTAssertEqual(prePersistMsgs.last?.id, "stream-r-1")
        XCTAssertEqual(prePersistMsgs.last?.blocks.count, 3)

        // 3. LiveSync pushes persisted active assistant turn with those exact commands + text + 2 more commands
        let cmd3 = UnifiedBlock.command(command: "python3 fix.py", cwd: nil, output: "ok", exitCode: 0, durationMs: 50, status: "completed")
        let cmd4 = UnifiedBlock.command(command: "git diff", cwd: nil, output: nil, exitCode: nil, durationMs: nil, status: "running")
        let persistedTurn = UnifiedMessage(
            id: "a-2",
            role: .assistant,
            timestamp: 2000,
            blocks: [cmd1, cmd2, .text(text: "Omnara is already on the page, but without its X handle."), cmd3, cmd4]
        )
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd3))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd4))
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [initialUser, prevAssistant, persistedTurn],
            totalCount: 3,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: true, focus: "Running Bash")
        ))

        // Duplicate streaming bubble MUST be completely suppressed!
        let dedupedMsgs = store.messages(for: sid)
        XCTAssertEqual(dedupedMsgs.count, 3, "Must NOT show duplicate streaming bubble once persisted turn contains active assistant message")
        XCTAssertEqual(dedupedMsgs.last?.id, "a-2")
        XCTAssertTrue(store.isSessionBusy(sid), "Session must remain busy while streaming")

        // 4. If a brand-new unpersisted trailing paragraph streams in, show ONLY that new text (zero duplicate blocks)
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .delta, text: "\n\nAdded @omnara and pushed."))
        let withTrailing = store.messages(for: sid)
        XCTAssertEqual(withTrailing.count, 4)
        XCTAssertEqual(withTrailing.last?.id, "stream-r-1")
        XCTAssertEqual(withTrailing.last?.blocks, [.text(text: "Added @omnara and pushed.")])
    }

    @MainActor
    func testPendingMessageNeverDisappearsOnQueuedOrSyntheticEcho() {
        let sid = "antigravity:test-no-thrash"
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: .init(suiteName: UUID().uuidString)!)
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [], totalCount: 0, hasMore: false))

        let pending = store.submitMessage(for: sid, text: "keep this bubble steady", attachments: [])
        XCTAssertNotNil(pending)
        XCTAssertEqual(store.messages(for: sid).count, 1)

        // 1. Host sends transient queuedMessages before disk flush -> pending bubble MUST stay visible!
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [],
            totalCount: 0,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: true, queuedMessages: [QueuedMessageItem(text: "keep this bubble steady")])
        ))
        XCTAssertEqual(store.messages(for: sid).count, 1, "Message must NEVER vanish when temporarily echoed in queuedMessages")

        // 2. Synthetic mobile-opt-* message must NOT drop pending either!
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [UnifiedMessage(id: "mobile-opt-123", role: .user, timestamp: Date().timeIntervalSince1970 * 1000.0, blocks: [.text(text: "keep this bubble steady")])],
            totalCount: 1,
            hasMore: false
        ))
        XCTAssertFalse(store.pendingOutgoingBySessionId[sid]?.isEmpty ?? true, "Synthetic mobile-opt-* must not clear pending outgoing state")

        // 3. Real persisted user message arrives -> atomically swaps with zero gap and zero duplication!
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [UnifiedMessage(id: "agy-u-1", role: .user, timestamp: Date().timeIntervalSince1970 * 1000.0, blocks: [.text(text: "keep this bubble steady")])],
            totalCount: 1,
            hasMore: false
        ))
        XCTAssertTrue(store.pendingOutgoingBySessionId[sid]?.isEmpty ?? true)
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["agy-u-1"])
    }

    @MainActor
    func testAwaitingReplyCoversTheGapAfterSending() {
        let sid = "codex:test-awaiting-reply"
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: .init(suiteName: UUID().uuidString)!)
        let now = Date().timeIntervalSince1970 * 1000.0
        let reply = UnifiedMessage(id: "a-1", role: .assistant, timestamp: now, blocks: [.text(text: "Done.")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [reply], totalCount: 1, hasMore: false))
        XCTAssertFalse(store.isAwaitingReply(sid), "An idle thread shows no working row")

        XCTAssertNotNil(store.submitMessage(for: sid, text: "Thinking level?", attachments: []))
        XCTAssertTrue(store.isAwaitingReply(sid), "The working row shows as soon as the message is sent")

        // The host saves the user message and reports the turn; the transcript's own activity takes over.
        let user = UnifiedMessage(id: "u-1", role: .user, timestamp: now, blocks: [.text(text: "Thinking level?")])
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid, messages: [reply, user], totalCount: 2, hasMore: false,
            liveActivity: LiveActivityState(isWorking: true)
        ))
        XCTAssertTrue(store.isAwaitingReply(sid))

        let answer = UnifiedMessage(id: "a-2", role: .assistant, timestamp: now, blocks: [.text(text: "Medium.")])
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid, messages: [reply, user, answer], totalCount: 3, hasMore: false,
            liveActivity: LiveActivityState(isWorking: false)
        ))
        XCTAssertFalse(store.isAwaitingReply(sid), "The row goes away once the reply has arrived")
    }

    func testColdLaunchHydratesSynchronouslyFromDiskSnapshot() async throws {
        let suite = "sh.test.snapshot.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.set("live", forKey: "sh.connectionMode")
        defaults.set("http://127.0.0.1:47890", forKey: "sh.hostURL")
        let snapURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("sh-test-snap-\(UUID().uuidString).json")
        defer { try? FileManager.default.removeItem(at: snapURL) }

        let mock = MockSuperHarnessClient()
        let firstStore = AppStore(client: mock, defaults: defaults, environment: [:], snapshotFileURL: snapURL)
        await firstStore.bootstrap(quiet: true)
        await firstStore.loadTranscript(for: "codex:cx-control-server")
        firstStore.persistSnapshotNow()

        let coldStore = AppStore(client: mock, defaults: defaults, environment: [:], snapshotFileURL: snapURL)
        XCTAssertTrue(coldStore.hasCompletedBootstrap)
        XCTAssertFalse(coldStore.sessions.isEmpty)
        XCTAssertNotNil(coldStore.transcriptsBySessionId["codex:cx-control-server"])
        XCTAssertFalse(coldStore.messages(for: "codex:cx-control-server").isEmpty)
    }

    func testUnwatchedIdleSessionDoesNotStaySpinningFromStaleTranscriptLiveActivity() async throws {
        let suite = "sh.test.idle.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.set("live", forKey: "sh.connectionMode")
        defaults.set("http://127.0.0.1:47890", forKey: "sh.hostURL")
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, defaults: defaults, environment: [:])
        await store.bootstrap(quiet: true)

        let sid = "codex:cx-control-server"
        // Simulate visiting the session while it was actively running
        store.selectedSessionId = sid
        let workingTr = SessionTranscriptResult(
            sessionId: sid,
            messages: [UnifiedMessage(id: "m1", role: .user, timestamp: 1000, blocks: [.text(text: "hi")])],
            hasMore: false,
            sourceMtimeMs: 1000,
            liveActivity: LiveActivityState(isWorking: true, focus: "Running tests")
        )
        store.applyTranscriptUpdate(workingTr)
        XCTAssertTrue(store.isSessionBusy(sid))

        // Navigate back to the session list (unwatched) and receive host activity = [] (idle)
        store.selectedSessionId = nil
        store.hostWorkingSessionIds = []
        await store.bootstrap(quiet: true)
        XCTAssertFalse(store.isSessionBusy(sid), "Unwatched idle session must never stay spinning from stale cached transcript liveActivity")
        XCTAssertEqual(store.transcriptsBySessionId[sid]?.liveActivity?.isWorking, false)
    }

    func testFolderGroupingCrudAndSettingsSync() async throws {
        let suite = "sh.test.folders.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, defaults: defaults, environment: [:])
        await store.bootstrap(quiet: true)

        await store.setGroupBy(.folders)
        XCTAssertEqual(store.groupBy, .folders)
        XCTAssertEqual(store.settings.sidebarGroupBy, .folders)

        let target = try XCTUnwrap(store.sessions.first(where: { !$0.isMaster && !$0.pinnedToTop }))
        let targetSessionId = target.id
        await store.createFolderAndAssign(sessionId: targetSessionId, name: "Release Squad", color: "#22C55E")
        let created = try XCTUnwrap(store.folders.first(where: { $0.name == "Release Squad" }))
        XCTAssertEqual(store.sessions.first(where: { $0.id == targetSessionId })?.folderId, created.id)

        let sections = store.groupedSections
        let shSection = try XCTUnwrap(sections.first(where: { $0.folderId == created.id }))
        XCTAssertEqual(shSection.title, "Release Squad")
        XCTAssertEqual(shSection.accentHex, "#22C55E")
        XCTAssertTrue(shSection.sessions.contains(where: { $0.id == targetSessionId }))
        XCTAssertTrue(sections.contains(where: { $0.id == "folder-unfiled" && $0.title == "Unfiled" }))

        await store.renameFolder(id: created.id, name: "Core Platform")
        XCTAssertEqual(store.folders.first(where: { $0.id == created.id })?.name, "Core Platform")

        await store.deleteFolder(id: created.id)
        XCTAssertFalse(store.folders.contains(where: { $0.id == created.id }))
        XCTAssertNil(store.sessions.first(where: { $0.id == targetSessionId })?.folderId)
    }

    /// lxe's Codex turn: text, commands, text, commands, text. The phone glued the texts into
    /// one paragraph ("…yet.ADU EAP is…") and showed the last one twice.
    func testTextBetweenStepsStaysSeparateParagraphsAndIsNotShownTwice() async {
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: UserDefaults(suiteName: "sh.tests.stream.\(UUID().uuidString)")!, environment: [:])
        defer { store.stopEventStream() }
        let sid = "codex:periodic-check"
        let user = UnifiedMessage(id: "u-1", role: .user, timestamp: 1000, blocks: [.text(text: "update the pi host")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user], totalCount: 1, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))

        func cmd(_ c: String) -> UnifiedBlock { .command(command: c, cwd: nil, output: nil, exitCode: 0, durationMs: 5, status: "completed") }
        let t1 = "I haven't started the gateway update yet."
        let t2 = "ADU EAP is back on 1.5.6 and reachable."
        let t3 = "All six devices are Connected again."

        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .start))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .delta, text: t1))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd("ping eap")))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .delta, text: t2))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd("check devices")))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .delta, text: t3))

        // Before anything is saved: the stream shows text and steps in the order they arrived.
        let streamed = store.messages(for: sid).last
        XCTAssertEqual(streamed?.id, "stream-r-1")
        XCTAssertEqual(streamed?.blocks, [.text(text: t1), cmd("ping eap"), .text(text: t2), cmd("check devices"), .text(text: t3)])

        // The host saves the turn while the stream is still open: nothing is shown twice.
        let saved = UnifiedMessage(id: "a-1", role: .assistant, timestamp: 2000, blocks: [.text(text: t1), cmd("ping eap"), .text(text: t2), cmd("check devices"), .text(text: t3)])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user, saved], totalCount: 2, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))
        let afterSave = store.messages(for: sid)
        XCTAssertEqual(afterSave.map(\.id), ["u-1", "a-1"], "the saved turn replaces the stream; no merged paragraph beside it")

        // A text the host has not saved yet still shows, once, as its own paragraph.
        let t4 = "Next I will restart the gateway."
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .block, block: cmd("uptime")))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r-1", kind: .delta, text: t4))
        XCTAssertEqual(store.messages(for: sid).last?.blocks, [.text(text: t4)])

        XCTAssertEqual(AppStore.endingStreamParagraph("abc"), "abc\n\n")
        XCTAssertEqual(AppStore.endingStreamParagraph("abc\n\n"), "abc\n\n")
        XCTAssertEqual(AppStore.endingStreamParagraph(""), "")
    }

    /// A persisted steer can split a single live turn into multiple assistant messages.
    func testSteeredTurnDoesNotReplayEarlierAssistantParagraphs() async {
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: UserDefaults(suiteName: "sh.tests.stream.\(UUID().uuidString)")!, environment: [:])
        defer { store.stopEventStream() }
        let sid = "codex:steered-turn"
        let user = UnifiedMessage(id: "u1", role: .user, timestamp: 1000, blocks: [.text(text: "go")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user], totalCount: 1, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .start))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .delta, text: "First commentary.", itemId: "i1"))
        let first = UnifiedMessage(id: "a1", role: .assistant, timestamp: 1001, blocks: [.text(text: "First commentary.")])
        let steer = UnifiedMessage(id: "u2", role: .user, timestamp: 1002, blocks: [.text(text: "change direction")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user, first, steer], totalCount: 3, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["u1", "a1", "u2"])
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .delta, text: "Second commentary.", itemId: "i2"))
        XCTAssertEqual(store.messages(for: sid).last?.blocks, [.text(text: "Second commentary.")])
        let second = UnifiedMessage(id: "a2", role: .assistant, timestamp: 1003, blocks: [.text(text: "Second commentary.")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user, first, steer, second], totalCount: 4, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["u1", "a1", "u2", "a2"])
    }

    /// Two text items with no step between them: only the delta's item id tells them apart.
    func testADeltaFromANewTextItemStartsANewParagraph() async {
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: UserDefaults(suiteName: "sh.tests.stream.\(UUID().uuidString)")!, environment: [:])
        defer { store.stopEventStream() }
        let sid = "codex:two-items"
        let user = UnifiedMessage(id: "u-1", role: .user, timestamp: 1000, blocks: [.text(text: "go")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user], totalCount: 1, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))

        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .start))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .delta, text: "First ", itemId: "i1"))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .delta, text: "item.", itemId: "i1"))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .delta, text: "Second item.", itemId: "i2"))
        XCTAssertEqual(store.messages(for: sid).last?.blocks, [.text(text: "First item."), .text(text: "Second item.")])

        // Once the host saves both, neither is shown again.
        let saved = UnifiedMessage(id: "a-1", role: .assistant, timestamp: 2000, blocks: [.text(text: "First item."), .text(text: "Second item.")])
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: sid, messages: [user, saved], totalCount: 2, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["u-1", "a-1"])

        // A harness that sends no item id keeps appending to the same paragraph.
        let other = "claude:no-item-id"
        store.applyTranscriptUpdate(SessionTranscriptResult(sessionId: other, messages: [user], totalCount: 1, hasMore: false, liveActivity: LiveActivityState(isWorking: true)))
        store.applyStreamEvent(StreamEvent(sessionId: other, runId: "r2", kind: .start))
        store.applyStreamEvent(StreamEvent(sessionId: other, runId: "r2", kind: .delta, text: "One "))
        store.applyStreamEvent(StreamEvent(sessionId: other, runId: "r2", kind: .delta, text: "paragraph."))
        XCTAssertEqual(store.messages(for: other).last?.blocks, [.text(text: "One paragraph.")])

        let decoded = try? JSONDecoder().decode(StreamEvent.self, from: Data(#"{"sessionId":"s","runId":"r","kind":"delta","text":"x","itemId":"i9"}"#.utf8))
        XCTAssertEqual(decoded?.itemId, "i9")
    }

    /// A harness error during a turn belongs in that session's thread, not in the list banner.
    func testAStreamErrorShowsInItsSessionAndClearsWhenANewTurnStarts() async {
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: UserDefaults(suiteName: "sh.tests.notice.\(UUID().uuidString)")!, environment: [:])
        defer { store.stopEventStream() }
        let sid = "pi:model-down"
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .start))
        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r", kind: .error, error: "Pi could not reach its model server at 127.0.0.1:8080"))
        XCTAssertEqual(store.sessionNotices[sid]?.message, "Pi could not reach its model server at 127.0.0.1:8080")
        XCTAssertNil(store.lastError, "no list banner for a problem inside one session")
        XCTAssertFalse(store.isSessionBusy(sid), "the session no longer looks busy")

        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r2", kind: .start))
        XCTAssertNil(store.sessionNotices[sid], "a new turn clears the old problem")

        store.applyStreamEvent(StreamEvent(sessionId: sid, runId: "r2", kind: .error, error: "again"))
        store.dismissSessionNotice(for: sid)
        XCTAssertNil(store.sessionNotices[sid])
    }

    func testAppIconBadgeIsOptInAndCountsVisibleUnreadSessions() {
        let suite = "sh.tests.badge.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }

        let now = Date().timeIntervalSince1970 * 1000
        store.sessions = [
            UnifiedSession(id: "claude:1", harness: .claudeCli, harnessGroup: .claude, title: "One", status: .idle, createdAt: now, updatedAt: now, unread: true),
            UnifiedSession(id: "muse:2", harness: .muse, harnessGroup: .muse, title: "Two", status: .idle, createdAt: now, updatedAt: now, unread: true),
            UnifiedSession(id: "codex:3", harness: .codex, harnessGroup: .codex, title: "Read", status: .idle, createdAt: now, updatedAt: now, unread: false),
            UnifiedSession(id: "claude:arch", harness: .claudeCli, harnessGroup: .claude, title: "Archived", status: .archived, createdAt: now, updatedAt: now, unread: true),
            UnifiedSession(id: "master:root", harness: .master, harnessGroup: .master, title: "Master", status: .idle, createdAt: now, updatedAt: now, unread: true),
        ]

        XCTAssertFalse(store.appIconBadgeEnabled)
        XCTAssertEqual(store.unreadSessionCount, 2)
        XCTAssertEqual(store.effectiveAppIconBadgeCount, 0)

        store.setAppIconBadgeEnabled(true)
        XCTAssertTrue(store.appIconBadgeEnabled)
        XCTAssertEqual(store.effectiveAppIconBadgeCount, 2)

        store.setAppIconBadgeEnabled(false)
        XCTAssertEqual(store.effectiveAppIconBadgeCount, 0)
    }

    func testOpenSessionFromNotificationHandlesColdLaunchAndWarmResume() {
        let suite = "sh.tests.notif.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }

        // Cold launch: sessions not loaded yet -> queues pendingInitialSessionId and dismisses sheets
        store.isHostSettingsSheetPresented = true
        store.openSessionFromNotification("antigravity:abc-123")
        XCTAssertFalse(store.isHostSettingsSheetPresented)
        XCTAssertEqual(store.pendingInitialSessionId, "antigravity:abc-123")

        // Warm resume: session already loaded -> opens detailRoute immediately and clears unread
        let now = Date().timeIntervalSince1970 * 1000
        store.sessions = [
            UnifiedSession(id: "antigravity:abc-123", harness: .antigravity, harnessGroup: .antigravity, title: "Thread", status: .idle, createdAt: now, updatedAt: now, unread: true),
        ]
        store.isUsageSheetPresented = true
        store.openSessionFromNotification("antigravity:abc-123")
        XCTAssertFalse(store.isUsageSheetPresented)
        XCTAssertNil(store.pendingInitialSessionId)
        XCTAssertEqual(store.selectedSessionId, "antigravity:abc-123")
        XCTAssertEqual(store.detailRoute, .session("antigravity:abc-123"))
        XCTAssertFalse(store.sessions[0].isUnread)
    }

    #if canImport(UIKit) && canImport(UserNotifications)
    /// Regression test for the Swift 6 UNUserNotificationCenterDelegate crash:
    /// implementing the bridged `async` delegate methods ran Apple's `completionHandler`
    /// off the main thread (`onMain == false`), crashing iOS on every notification tap.
    func testNotificationDelegateCallbacksCompleteOnMainThreadAndRouteTap() {
        final class StubContent: NSObject {
            @objc let userInfo: [AnyHashable: Any] = ["sessionId": "antigravity:tap-regression-1"]
            @objc let threadIdentifier: String = "antigravity:tap-regression-1"
        }
        final class StubRequest: NSObject {
            @objc let content = StubContent()
        }
        final class StubNotification: NSObject {
            @objc let request = StubRequest()
        }
        final class StubResponse: NSObject {
            @objc let notification = StubNotification()
        }

        let suite = "sh.tests.notif.delegate.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer {
            store.stopEventStream()
            PushNotificationCoordinator.shared.store = nil
        }

        let now = Date().timeIntervalSince1970 * 1000
        store.sessions = [
            UnifiedSession(id: "antigravity:tap-regression-1", harness: .antigravity, harnessGroup: .antigravity, title: "Target", status: .idle, createdAt: now, updatedAt: now, unread: true),
        ]
        PushNotificationCoordinator.shared.configure(store: store)

        let delegate = PushNotificationCoordinator.notificationDelegate
        XCTAssertTrue(UNUserNotificationCenter.current().delegate === delegate)

        // 1. didReceive invoked via ObjC selector on main thread completes synchronously on main thread and navigates.
        let didReceiveSel = NSSelectorFromString("userNotificationCenter:didReceiveNotificationResponse:withCompletionHandler:")
        XCTAssertTrue((delegate as AnyObject).responds(to: didReceiveSel))
        typealias DidReceiveIMP = @convention(c) (AnyObject, Selector, UNUserNotificationCenter, AnyObject, @escaping @convention(block) () -> Void) -> Void
        let didReceiveFn = unsafeBitCast(class_getMethodImplementation(type(of: delegate as AnyObject), didReceiveSel)!, to: DidReceiveIMP.self)

        var didReceiveOnMain = false
        var didReceiveCompleted = false
        didReceiveFn(delegate as AnyObject, didReceiveSel, UNUserNotificationCenter.current(), StubResponse()) {
            didReceiveOnMain = Thread.isMainThread
            didReceiveCompleted = true
        }
        XCTAssertTrue(didReceiveCompleted)
        XCTAssertTrue(didReceiveOnMain, "didReceive completionHandler must execute on the main thread")
        XCTAssertEqual(store.detailRoute, .session("antigravity:tap-regression-1"))

        // 2. didReceive invoked from a background queue still hops completionHandler onto the main thread.
        final class BoolBox: @unchecked Sendable { var value = false }
        let bgExp = expectation(description: "didReceive from background queue")
        let bgOnMain = BoolBox()
        let bgResponse = StubResponse()
        DispatchQueue.global(qos: .userInitiated).async {
            didReceiveFn(delegate as AnyObject, didReceiveSel, UNUserNotificationCenter.current(), bgResponse) {
                bgOnMain.value = Thread.isMainThread
                bgExp.fulfill()
            }
        }
        wait(for: [bgExp], timeout: 3)
        XCTAssertTrue(bgOnMain.value, "didReceive completionHandler must hop to main thread even if called off-main")

        // 3. willPresent completes on main thread with banner + sound + badge.
        let willPresentSel = NSSelectorFromString("userNotificationCenter:willPresentNotification:withCompletionHandler:")
        XCTAssertTrue((delegate as AnyObject).responds(to: willPresentSel))
        typealias WillPresentIMP = @convention(c) (AnyObject, Selector, UNUserNotificationCenter, AnyObject, @escaping @convention(block) (UNNotificationPresentationOptions) -> Void) -> Void
        let willPresentFn = unsafeBitCast(class_getMethodImplementation(type(of: delegate as AnyObject), willPresentSel)!, to: WillPresentIMP.self)

        var willPresentOnMain = false
        var presentedOptions: UNNotificationPresentationOptions = []
        willPresentFn(delegate as AnyObject, willPresentSel, UNUserNotificationCenter.current(), StubNotification()) { opts in
            willPresentOnMain = Thread.isMainThread
            presentedOptions = opts
        }
        XCTAssertTrue(willPresentOnMain)
        XCTAssertEqual(presentedOptions, [.banner, .sound, .badge])
    }
    #endif

    func testDoneSummaryFormattingAndOrchestratorModelLabels() {
        let now = Date().timeIntervalSince1970 * 1000
        let doneSession = UnifiedSession(
            id: "claude:done",
            harness: .claudeCli,
            harnessGroup: .claude,
            title: "Build",
            status: .idle,
            createdAt: now,
            updatedAt: now,
            summary: "Done: fixed notification tap crash"
        )
        let formattedDone = SessionRowFormatting.formattedSubtitle(for: doneSession)
        XCTAssertEqual(formattedDone, .init(isDone: true, text: "fixed notification tap crash"))

        let waitingSession = UnifiedSession(
            id: "claude:wait",
            harness: .claudeCli,
            harnessGroup: .claude,
            title: "Review",
            status: .idle,
            createdAt: now,
            updatedAt: now,
            summary: "Waiting: approval to deploy"
        )
        XCTAssertEqual(
            SessionRowFormatting.formattedSubtitle(for: waitingSession),
            .init(isDone: false, text: "Waiting: approval to deploy")
        )

        // Plain user text starting with "Done:" should not be misclassified as a summarizer completion badge
        let plainUserSession = UnifiedSession(
            id: "claude:user",
            harness: .claudeCli,
            harnessGroup: .claude,
            title: "Chat",
            status: .idle,
            createdAt: now,
            updatedAt: now,
            lastUserText: "Done: please check this"
        )
        XCTAssertEqual(
            SessionRowFormatting.formattedSubtitle(for: plainUserSession),
            .init(isDone: false, text: "Done: please check this")
        )

        // Antigravity Orchestrator variant names stay distinct while effort suffixes are stripped
        XCTAssertEqual(ComposerView.cleanBaseDisplayLabel("Orchestrator (Neon)"), "Orchestrator (Neon)")
        XCTAssertEqual(ComposerView.cleanBaseDisplayLabel("Orchestrator (Carbon)"), "Orchestrator (Carbon)")
        XCTAssertEqual(ComposerView.cleanBaseDisplayLabel("Orchestrator (Argon)"), "Orchestrator (Argon)")
        XCTAssertEqual(ComposerView.cleanBaseDisplayLabel("Gemini 4 Neon (High)"), "Gemini 4 Neon")
        XCTAssertEqual(ComposerView.cleanBaseDisplayLabel("GPT-OSS 120B (Medium)"), "GPT-OSS 120B")
    }

    func testProjectSectionCarriesProjectPathAndOpensDraftWithPreselectedProject() {
        let suite = "sh.tests.projectdraft.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }

        let now = Date().timeIntervalSince1970 * 1000
        store.groupBy = .project
        store.sessions = [
            UnifiedSession(
                id: "claude:dsx-1",
                harness: .claudeTmux,
                harnessGroup: .claude,
                title: "DSX on .102",
                cwd: "/home/lxe/DSX",
                projectName: "DSX",
                status: .idle,
                createdAt: now,
                updatedAt: now
            ),
            UnifiedSession(
                id: "codex:sh-1",
                harness: .codex,
                harnessGroup: .codex,
                title: "Superharness",
                cwd: "/home/lxe/super-harness",
                projectName: "super-harness",
                status: .idle,
                createdAt: now - 1000,
                updatedAt: now - 1000
            ),
        ]

        let dsxSection = store.groupedSections.first(where: { $0.title == "DSX" })
        XCTAssertNotNil(dsxSection)
        XCTAssertEqual(dsxSection?.isProjectOrSectionGroup, true)
        XCTAssertEqual(dsxSection?.projectPath, "/home/lxe/DSX")
        XCTAssertNil(dsxSection?.harnessGroup)

        store.openDraftChat(for: dsxSection?.harnessGroup, projectPath: dsxSection?.projectPath)
        XCTAssertEqual(store.newThreadConfig.projectPath, "/home/lxe/DSX")
        if case .draft = store.detailRoute {
            // expected
        } else {
            XCTFail("Expected detailRoute to be .draft, got \(String(describing: store.detailRoute))")
        }
    }

    func testThinkingSliderLabelsSitUnderTheirDots() {
        // Row 300 wide, dots at 16, 105.33, 194.67, 284.
        let leading = { (i: Int, x: CGFloat, w: CGFloat) in
            SHThinkingEffortSlider.stopLabelLeading(index: i, count: 4, stopX: x, labelWidth: w, rowWidth: 300)
        }
        XCTAssertEqual(leading(0, 16, 24), 0)                       // first label flush left
        XCTAssertEqual(leading(3, 284, 36), 264)                    // last label flush right
        XCTAssertEqual(leading(1, 105.33, 24), 93.33, accuracy: 0.01) // centred under its dot
        XCTAssertEqual(leading(2, 290, 40), 260)                    // pulled in rather than past the end
    }

    func testThinkingSliderStopsAndCoalescedModelEffortResolution() {
        // Discrete stop snapping & clamping
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: -10, trackWidth: 200, count: 4), 0)
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: 0, trackWidth: 200, count: 4), 0)
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: 68, trackWidth: 200, count: 4), 1)
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: 132, trackWidth: 200, count: 4), 2)
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: 200, trackWidth: 200, count: 4), 3)
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: 250, trackWidth: 200, count: 4), 3)
        XCTAssertEqual(SHThinkingEffortSlider.nearestStopIndex(x: 50, trackWidth: 200, count: 1), 0)

        XCTAssertEqual(SHThinkingEffortSlider.displayName(for: "none"), "Off")
        XCTAssertEqual(SHThinkingEffortSlider.displayName(for: "xhigh"), "XHigh")
        XCTAssertEqual(SHThinkingEffortSlider.compactStopLabel(for: "medium", totalStops: 4), "Med")
        XCTAssertEqual(SHThinkingEffortSlider.compactStopLabel(for: "medium", totalStops: 3), "Medium")

        // Antigravity sibling slug switching + Orchestrator (no effort levels)
        let agyModels = [
            HarnessModelOption(id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)", reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoningLevel: "low"),
            HarnessModelOption(id: "gemini-4-neon-medium", label: "Gemini 4 Neon (Medium)", reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoningLevel: "medium"),
            HarnessModelOption(id: "gemini-4-neon-high", label: "Gemini 4 Neon (High)", reasoningLevels: ["low", "medium", "high", "xhigh"], defaultReasoningLevel: "high"),
            HarnessModelOption(id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)"),
        ]

        let switchedEffort = ComposerView.resolveEffortSelection(
            effort: "medium",
            currentModel: "gemini-4-neon-high",
            availableModels: agyModels
        )
        XCTAssertEqual(switchedEffort.modelId, "gemini-4-neon-medium")
        XCTAssertEqual(switchedEffort.effort, "medium")

        let pickedNeonWithExistingEffort = ComposerView.resolveModelSelection(
            picked: agyModels[2],
            currentEffort: "low",
            availableModels: agyModels,
            allowExtreme: false
        )
        XCTAssertEqual(pickedNeonWithExistingEffort.modelId, "gemini-4-neon-low")
        XCTAssertEqual(pickedNeonWithExistingEffort.effort, "low")

        let pickedOrch = ComposerView.resolveModelSelection(
            picked: agyModels[3],
            currentEffort: "high",
            availableModels: agyModels,
            allowExtreme: false
        )
        XCTAssertEqual(pickedOrch.modelId, "gemini-pro-orchestrator-neon")
        XCTAssertNil(pickedOrch.effort)
    }

    func testHomeDirectoryAndUsernameProjectsCoalesce() {
        XCTAssertEqual(AppStore.homeUsername(fromPath: "/home/alice"), "alice")
        XCTAssertEqual(AppStore.homeUsername(fromPath: "/Users/bob/"), "bob")
        XCTAssertEqual(AppStore.homeUsername(fromPath: "C:\\Users\\carol"), "carol")
        XCTAssertNil(AppStore.homeUsername(fromPath: "/home/alice/my-repo"))
        XCTAssertTrue(AppStore.isHomeProjectLabel("alice", cwd: "/home/alice"))
        XCTAssertTrue(AppStore.isHomeProjectLabel("~ (Home)", cwd: "~"))
        XCTAssertTrue(AppStore.isHomeProjectLabel("Home (~)", cwd: "/home/alice"))
        XCTAssertFalse(AppStore.isHomeProjectLabel("DSX", cwd: "/home/alice"))

        let suite = "sh.tests.homecoalesce.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }

        let now = Date().timeIntervalSince1970 * 1000
        store.groupBy = .project
        store.sessions = [
            UnifiedSession(
                id: "codex:user-home",
                harness: .codex,
                harnessGroup: .codex,
                title: "Upgrade packages",
                cwd: "/home/alice",
                projectName: "alice",
                status: .idle,
                createdAt: now,
                updatedAt: now,
                nativeSection: "alice"
            ),
            UnifiedSession(
                id: "claude:tilde-home",
                harness: .claudeCli,
                harnessGroup: .claude,
                title: "Home task",
                cwd: "/home/alice",
                projectName: "Home (~)",
                status: .idle,
                createdAt: now - 1000,
                updatedAt: now - 1000,
                nativeSection: "Ungrouped"
            ),
            UnifiedSession(
                id: "pi:legacy-home",
                harness: .pi,
                harnessGroup: .pi,
                title: "Tilde task",
                cwd: "~",
                projectName: "~ (Home)",
                status: .idle,
                createdAt: now - 2000,
                updatedAt: now - 2000
            ),
            UnifiedSession(
                id: "claude:dsx",
                harness: .claudeCli,
                harnessGroup: .claude,
                title: "DSX task",
                cwd: "/home/alice",
                projectName: "Home (~)",
                status: .idle,
                createdAt: now - 3000,
                updatedAt: now - 3000,
                nativeSection: "DSX"
            ),
            UnifiedSession(
                id: "codex:subrepo",
                harness: .codex,
                harnessGroup: .codex,
                title: "Repo work",
                cwd: "/home/alice/my-repo",
                projectName: "my-repo",
                status: .idle,
                createdAt: now - 4000,
                updatedAt: now - 4000
            ),
        ]

        let sections = store.groupedSections
        let homeSections = sections.filter {
            $0.title == "Home (~)" || $0.title.lowercased() == "alice" || $0.title.contains("~")
        }
        XCTAssertEqual(homeSections.count, 1)
        XCTAssertEqual(homeSections.first?.title, "Home (~)")
        XCTAssertEqual(
            homeSections.first?.sessions.map(\.id),
            ["codex:user-home", "claude:tilde-home", "pi:legacy-home"]
        )
        XCTAssertEqual(sections.first(where: { $0.title == "DSX" })?.sessions.map(\.id), ["claude:dsx"])
        XCTAssertEqual(sections.first(where: { $0.title == "my-repo" })?.sessions.map(\.id), ["codex:subrepo"])
    }

    func testModelEffortMenuDefersCommitUntilDismissAndDeduplicatesNoOps() {
        // Open and close without changing anything -> no commit
        XCTAssertNil(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "gemini-4-neon",
                pickedModelId: nil,
                initialEffort: "high",
                draftEffort: "high"
            )
        )

        // Tap already-selected model without changing effort -> no commit
        XCTAssertNil(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "gemini-4-neon",
                pickedModelId: "gemini-4-neon",
                initialEffort: "high",
                draftEffort: "HIGH"
            )
        )

        // Slide effort and tap outside -> single effortOnly commit
        XCTAssertEqual(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "gemini-4-neon",
                pickedModelId: nil,
                initialEffort: "high",
                draftEffort: "low"
            ),
            .effortOnly("low")
        )

        // Slide effort and tap the already-selected model -> single effortOnly commit
        XCTAssertEqual(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "gemini-4-neon",
                pickedModelId: "gemini-4-neon",
                initialEffort: "high",
                draftEffort: "medium"
            ),
            .effortOnly("medium")
        )

        // Slide effort AND pick a different model -> single atomic modelAndEffort commit
        XCTAssertEqual(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "gemini-4-neon",
                pickedModelId: "gemini-4-carbon",
                initialEffort: "high",
                draftEffort: "low"
            ),
            .modelAndEffort(modelId: "gemini-4-carbon", effort: "low")
        )

        // Switching from a thinking model to a non-thinking model commits nil effort
        XCTAssertEqual(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "alpha-think",
                pickedModelId: "fast-free",
                initialEffort: "xhigh",
                draftEffort: nil
            ),
            .modelAndEffort(modelId: "fast-free", effort: nil)
        )

        // Switching from a non-thinking model to a thinking model commits the new draft effort
        XCTAssertEqual(
            SHModelEffortMenu.resolveCommit(
                initialModelId: "fast-free",
                pickedModelId: "alpha-think",
                initialEffort: nil,
                draftEffort: "low"
            ),
            .modelAndEffort(modelId: "alpha-think", effort: "low")
        )
    }

    func testModelEffortMenuReactsPerModelToThinkingLevelsAndDraftEffort() {
        let models: [SHModelEffortMenu.ModelItem] = [
            .init(
                id: "alpha-think",
                label: "Alpha Think",
                isSelected: true,
                efforts: ["low", "medium", "high", "xhigh"],
                defaultEffort: "xhigh"
            ),
            .init(
                id: "fast-free",
                label: "Fast (free)",
                isSelected: false,
                efforts: [],
                defaultEffort: nil
            ),
            .init(
                id: "beta-balanced",
                label: "Beta Balanced",
                isSelected: false,
                efforts: ["low", "medium", "high"],
                defaultEffort: "medium"
            ),
            .init(
                id: "legacy-fallback",
                label: "Legacy Fallback",
                isSelected: false
            ),
        ]
        let fallback: [SHModelEffortMenu.EffortItem] = [
            .init(level: "low", isSelected: false),
            .init(level: "high", isSelected: true),
        ]

        // Switching to a model with no thinking levels hides the slider and clears effort
        XCTAssertEqual(
            SHModelEffortMenu.resolvedEfforts(for: "fast-free", in: models, fallbackEfforts: fallback),
            []
        )
        XCTAssertNil(
            SHModelEffortMenu.resolvedDraftEffort(
                for: "fast-free",
                in: models,
                fallbackEfforts: fallback,
                preferredEffort: "xhigh"
            )
        )

        // Switching back to the 4-level model restores the preferred effort
        XCTAssertEqual(
            SHModelEffortMenu.resolvedEfforts(for: "alpha-think", in: models, fallbackEfforts: fallback),
            ["low", "medium", "high", "xhigh"]
        )
        XCTAssertEqual(
            SHModelEffortMenu.resolvedDraftEffort(
                for: "alpha-think",
                in: models,
                fallbackEfforts: fallback,
                preferredEffort: "xhigh"
            ),
            "xhigh"
        )

        // Switching to a 3-level model when preferredEffort ("xhigh") isn't offered uses that model's default
        XCTAssertEqual(
            SHModelEffortMenu.resolvedEfforts(for: "beta-balanced", in: models, fallbackEfforts: fallback),
            ["low", "medium", "high"]
        )
        XCTAssertEqual(
            SHModelEffortMenu.resolvedDraftEffort(
                for: "beta-balanced",
                in: models,
                fallbackEfforts: fallback,
                preferredEffort: "xhigh"
            ),
            "medium"
        )

        // Switching to a 3-level model when preferredEffort ("low") IS offered preserves it
        XCTAssertEqual(
            SHModelEffortMenu.resolvedDraftEffort(
                for: "beta-balanced",
                in: models,
                fallbackEfforts: fallback,
                preferredEffort: "low"
            ),
            "low"
        )

        // Starting from a non-thinking model (preferredEffort == nil) and picking a thinking model picks its default
        XCTAssertEqual(
            SHModelEffortMenu.resolvedDraftEffort(
                for: "alpha-think",
                in: models,
                fallbackEfforts: fallback,
                preferredEffort: nil
            ),
            "xhigh"
        )

        // A ModelItem without explicit per-model efforts falls back to the menu's top-level efforts
        XCTAssertEqual(
            SHModelEffortMenu.resolvedEfforts(for: "legacy-fallback", in: models, fallbackEfforts: fallback),
            ["low", "high"]
        )
    }

    func testRecentPhotosLoaderNormalizesFilenamesToJPEG() {
        XCTAssertEqual(SHRecentPhotosLoader.jpegFilename(from: "IMG_4821.PNG"), "IMG_4821.jpg")
        XCTAssertEqual(SHRecentPhotosLoader.jpegFilename(from: "IMG_0012.HEIC"), "IMG_0012.jpg")
        XCTAssertEqual(SHRecentPhotosLoader.jpegFilename(from: "Screenshot"), "Screenshot.jpg")
        XCTAssertEqual(SHRecentPhotosLoader.jpegFilename(from: nil), "recent-photo.jpg")
        XCTAssertEqual(SHRecentPhotosLoader.jpegFilename(from: "   "), "recent-photo.jpg")

        let mp4 = SHRecentPhotosLoader.videoFilenameAndMime(from: "RPReplay_1234.MP4")
        XCTAssertEqual(mp4.filename, "RPReplay_1234.mp4")
        XCTAssertEqual(mp4.mimeType, "video/mp4")

        let mov = SHRecentPhotosLoader.videoFilenameAndMime(from: "IMG_9999.MOV")
        XCTAssertEqual(mov.filename, "IMG_9999.mov")
        XCTAssertEqual(mov.mimeType, "video/quicktime")

        let fallback = SHRecentPhotosLoader.videoFilenameAndMime(from: nil)
        XCTAssertEqual(fallback.filename, "recent-video.mov")
        XCTAssertEqual(fallback.mimeType, "video/quicktime")
    }

    func testAttachPopoverPreferredSizes() {
        let withPhotos = SHAttachPopoverBody.preferredSize(accessState: .authorized, recentPhotoCount: 3)
        let withPrompt = SHAttachPopoverBody.preferredSize(accessState: .notDetermined, recentPhotoCount: 0)
        let denied = SHAttachPopoverBody.preferredSize(accessState: .denied, recentPhotoCount: 0)
        let emptyAuthorized = SHAttachPopoverBody.preferredSize(accessState: .authorized, recentPhotoCount: 0)

        XCTAssertEqual(withPhotos.width, SHAttachPopoverBody.popoverWidth)
        XCTAssertEqual(withPhotos.height, 190)
        XCTAssertEqual(withPrompt.height, 162)
        XCTAssertEqual(denied.height, 102)
        XCTAssertEqual(emptyAuthorized.height, denied.height)
    }

    func testQueuedMessagesTrayMatchesComposerSquircleRadius() {
        XCTAssertEqual(QueuedMessagesTrayView.cornerRadius, SHRadius.panel)
    }

    func testCommitSessionModelProtectsAgainstStalePollsAndClearsOnServerEcho() async {
        let suite = "sh.tests.modelreconcile.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }

        let now = Date().timeIntervalSince1970 * 1000
        let staleSession = UnifiedSession(
            id: "antigravity:reconcile-1",
            harness: .antigravity,
            harnessGroup: .antigravity,
            title: "Reconcile test",
            cwd: "/home/alice",
            projectName: "Home (~)",
            model: "gemini-4-neon-high",
            reasoningEffort: "high",
            status: .idle,
            createdAt: now,
            updatedAt: now
        )
        store.sessions = [staleSession]

        // 1. commitSessionModel updates optimistically synchronously before any network await
        let syncTask = store.commitSessionModel(
            sessionId: staleSession.id,
            model: "gemini-4-neon-low",
            reasoningEffort: "low"
        )
        XCTAssertEqual(store.sessions.first?.model, "gemini-4-neon-low")
        XCTAssertEqual(store.sessions.first?.reasoningEffort, "low")
        XCTAssertNotNil(store.pendingModelOverrides[staleSession.id])

        // 2. A stale SSE delta arriving while request is in flight must NOT flash back to "high"
        store.applySessionsDelta(SessionsDeltaEnvelope(upserts: [staleSession]))
        XCTAssertEqual(store.sessions.first?.model, "gemini-4-neon-low")
        XCTAssertEqual(store.sessions.first?.reasoningEffort, "low")

        // 3. Wait for organize acknowledgement; stale snapshots within grace window still don't revert
        await syncTask.value
        XCTAssertEqual(store.pendingModelOverrides[staleSession.id]?.serverAcknowledged, true)
        store.applySessionsDelta(SessionsDeltaEnvelope(upserts: [staleSession]))
        XCTAssertEqual(store.sessions.first?.model, "gemini-4-neon-low")
        XCTAssertEqual(store.sessions.first?.reasoningEffort, "low")

        // 4. Once the server echoes the matching model/effort, the override clears cleanly
        var echoed = staleSession
        echoed.model = "gemini-4-neon-low"
        echoed.reasoningEffort = "low"
        store.applySessionsDelta(SessionsDeltaEnvelope(upserts: [echoed]))
        XCTAssertNil(store.pendingModelOverrides[staleSession.id])

        // 5. Subsequent external updates (e.g. Desktop switches to medium) now flow through normally
        var externalChange = echoed
        externalChange.model = "gemini-4-neon-medium"
        externalChange.reasoningEffort = "medium"
        store.applySessionsDelta(SessionsDeltaEnvelope(upserts: [externalChange]))
        XCTAssertEqual(store.sessions.first?.model, "gemini-4-neon-medium")
        XCTAssertEqual(store.sessions.first?.reasoningEffort, "medium")

        // 6. Rapid back-to-back commits always settle on the newest value without reverting
        _ = store.commitSessionModel(sessionId: staleSession.id, model: "gemini-4-neon-low", reasoningEffort: "low")
        let finalTask = store.commitSessionModel(sessionId: staleSession.id, model: "gemini-4-neon-xhigh", reasoningEffort: "xhigh")
        await finalTask.value
        XCTAssertEqual(store.sessions.first?.model, "gemini-4-neon-xhigh")
        XCTAssertEqual(store.sessions.first?.reasoningEffort, "xhigh")
    }

    /// The checked row in the model menu is the model the pill names, in every case the pill
    /// can name one: by stem, by alias, and by the harness default when the session reports none.
    func testSelectedModelStemFollowsThePillLabel() {
        let models = [
            HarnessModelOption(id: "claude-opus-5-5", label: "Opus 5.5", isDefault: true, aliases: ["opus"]),
            HarnessModelOption(id: "claude-fable-5-2", label: "Fable 5.2", aliases: ["fable"]),
            HarnessModelOption(id: "gemini-4-neon-low", label: "Gemini 4 Neon (Low)"),
        ]
        XCTAssertEqual(ComposerView.selectedModelStem(model: "claude-fable-5-2", availableModels: models), "claude-fable-5-2")
        XCTAssertEqual(ComposerView.selectedModelStem(model: "fable", availableModels: models), "claude-fable-5-2")
        XCTAssertEqual(ComposerView.selectedModelStem(model: "Opus 5.5", availableModels: models), "claude-opus-5-5")
        XCTAssertEqual(ComposerView.selectedModelStem(model: "gemini-4-neon-high", availableModels: models), "gemini-4-neon")
        XCTAssertEqual(ComposerView.selectedModelStem(model: nil, availableModels: models), "claude-opus-5-5")
        XCTAssertEqual(ComposerView.selectedModelStem(model: "", availableModels: models), "claude-opus-5-5")
        XCTAssertNil(ComposerView.selectedModelStem(model: "unknown-model", availableModels: models))
    }

    func testArchiveSessionResistsStalePollsUntilHostConfirmsRemoval() async {
        let suite = "sh.tests.archivereconcile.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let store = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }

        let now = Date().timeIntervalSince1970 * 1000
        let target = UnifiedSession(
            id: "claude:test-archive-1",
            harness: .claudeTmux,
            harnessGroup: .claude,
            title: "Test session",
            cwd: "/home/alice",
            projectName: "Home (~)",
            status: .idle,
            isLive: true,
            createdAt: now,
            updatedAt: now
        )
        store.sessions = [target]

        await store.archiveSession(target)
        XCTAssertEqual(store.sessions.first?.status, .archived)
        XCTAssertEqual(store.sessions.first?.hidden, true)
        XCTAssertEqual(store.pendingArchivedSessionIds[target.id]?.serverAcknowledged, true)
        XCTAssertTrue(store.groupedSections.isEmpty, "Archived session must disappear from groupedSections")

        // A stale SSE delta arriving right after archive must NOT resurrect the session
        store.applySessionsDelta(SessionsDeltaEnvelope(upserts: [target]))
        XCTAssertEqual(store.sessions.first?.status, .archived)
        XCTAssertEqual(store.sessions.first?.hidden, true)
        XCTAssertTrue(store.groupedSections.isEmpty, "Stale SSE upsert must not resurrect archived session")

        // Once the host removes the session via removedIds, the pending archive guard clears cleanly
        store.applySessionsDelta(SessionsDeltaEnvelope(removedIds: [target.id]))
        XCTAssertNil(store.pendingArchivedSessionIds[target.id])
        XCTAssertTrue(store.sessions.isEmpty)
    }

    func testScrollBottomMetricsDetectsOvershootPastBottom() {
        // Normal resting at bottom: content 2000pt in 800pt viewport -> maxOffsetY = 1200
        let normal = SessionDetailView.scrollBottomMetrics(
            contentHeight: 2000,
            containerHeight: 800,
            contentOffsetY: 1200,
            visibleMaxY: 2000,
            topInset: 0,
            bottomInset: 0
        )
        XCTAssertEqual(normal.distanceFromBottom, 0, accuracy: 0.01)
        XCTAssertEqual(normal.overshootPastBottom, 0, accuracy: 0.01)

        // Scrolled up reading older messages
        let scrolledUp = SessionDetailView.scrollBottomMetrics(
            contentHeight: 2000,
            containerHeight: 800,
            contentOffsetY: 600,
            visibleMaxY: 1400,
            topInset: 0,
            bottomInset: 0
        )
        XCTAssertEqual(scrolledUp.distanceFromBottom, 600, accuracy: 0.01)
        XCTAssertEqual(scrolledUp.overshootPastBottom, 0, accuracy: 0.01)

        // Overshoot past bottom (viewport stranded in empty void below contentSize.height)
        let overshot = SessionDetailView.scrollBottomMetrics(
            contentHeight: 2000,
            containerHeight: 800,
            contentOffsetY: 2100,
            visibleMaxY: 2900,
            topInset: 0,
            bottomInset: 0
        )
        XCTAssertEqual(overshot.distanceFromBottom, 0, accuracy: 0.01)
        XCTAssertEqual(overshot.overshootPastBottom, 900, accuracy: 0.01)

        // Short transcript (content shorter than viewport, topInset 100): maxOffsetY = -100
        let shortOvershot = SessionDetailView.scrollBottomMetrics(
            contentHeight: 400,
            containerHeight: 800,
            contentOffsetY: 300,
            visibleMaxY: 1100,
            topInset: 100,
            bottomInset: 0
        )
        XCTAssertEqual(shortOvershot.overshootPastBottom, 400, accuracy: 0.01)
    }

    func testFilePreviewTargetParsingAndOpenFileLink() async throws {
        let plain = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "file:///tmp/demo/SessionDetailView.swift")!))
        XCTAssertEqual(plain.path, "/tmp/demo/SessionDetailView.swift")
        XCTAssertEqual(plain.fileName, "SessionDetailView.swift")
        XCTAssertNil(plain.startLine)
        XCTAssertNil(plain.endLine)

        let singleLine = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "file:///tmp/demo/SessionDetailView.swift#L42")!))
        XCTAssertEqual(singleLine.path, "/tmp/demo/SessionDetailView.swift")
        XCTAssertEqual(singleLine.startLine, 42)
        XCTAssertNil(singleLine.endLine)

        let rangeLine = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "file:///tmp/demo/SessionDetailView.swift#L42-L88")!))
        XCTAssertEqual(rangeLine.startLine, 42)
        XCTAssertEqual(rangeLine.endLine, 88)

        XCTAssertNil(FilePreviewTarget.parse(from: URL(string: "https://example.com/file.swift")!))

        // Codex links files with bare absolute paths, often with a `:line` suffix.
        let bare = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "/home/lxe/h3/prompts/video-refiner.md")!))
        XCTAssertEqual(bare.path, "/home/lxe/h3/prompts/video-refiner.md")
        XCTAssertNil(bare.startLine)
        let bareLine = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "/home/lxe/h3/server/refiner/index.ts:36")!))
        XCTAssertEqual(bareLine.path, "/home/lxe/h3/server/refiner/index.ts")
        XCTAssertEqual(bareLine.startLine, 36)
        let bareColumn = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "/repo/a.swift:36:5")!))
        XCTAssertEqual(bareColumn.path, "/repo/a.swift")
        XCTAssertEqual(bareColumn.startLine, 36)
        let bareRange = try XCTUnwrap(FilePreviewTarget.parse(from: URL(string: "/repo/a.swift:36-40")!))
        XCTAssertEqual(bareRange.startLine, 36)
        XCTAssertEqual(bareRange.endLine, 40)
        XCTAssertNil(FilePreviewTarget.parse(from: URL(string: "prompts/video-refiner.md")!))
        XCTAssertNil(FilePreviewTarget.parse(from: URL(string: "//example.com/a.swift")!))

        let store = AppStore(client: MockSuperHarnessClient())
        XCTAssertTrue(store.openFileLink(URL(string: "file:///tmp/demo/README.md#L10-L20")!))
        XCTAssertEqual(store.filePreviewTarget?.path, "/tmp/demo/README.md")
        XCTAssertEqual(store.filePreviewTarget?.startLine, 10)
        XCTAssertEqual(store.filePreviewTarget?.endLine, 20)

        let preview = try await store.fetchFilePreview(path: "/tmp/demo/README.md", startLine: 10, endLine: 20)
        XCTAssertEqual(preview.kind, "markdown")
        XCTAssertEqual(preview.startLine, 10)
        XCTAssertEqual(preview.endLine, 20)
    }

    func testPendingQuestionReplyReconcilesAndNeverRendersBelowNewerTurns() {
        let store = AppStore(client: MockSuperHarnessClient())
        let sid = "claude:test-question-order"
        let questionText = "Should I keep the current look or go bolder?"
        let baseTs: Double = 1_795_971_900_000

        // 1. Assistant asks an unanswered question.
        let unansweredAssistant = UnifiedMessage(
            id: "a-q",
            role: .assistant,
            timestamp: baseTs,
            blocks: [
                .text(text: "One quick question:"),
                .question(
                    questions: [QuestionItem(question: questionText, options: ["Refine app's look", "New bolder look"], answer: nil)],
                    answered: false
                )
            ]
        )
        store.transcriptsBySessionId[sid] = SessionTranscriptResult(
            sessionId: sid,
            messages: [unansweredAssistant],
            totalCount: 1,
            hasMore: false
        )

        // User sends a dictated reply while the question is open.
        store.pendingOutgoingBySessionId[sid] = [
            PendingOutgoingMessage(
                id: "p1",
                text: "Refine the look, or bolder is fine too.",
                createdAt: baseTs + 5_000,
                state: .sent,
                baselineLastPersistedId: "a-q",
                baselineHadUnansweredQuestion: true,
                handledByQuestionPicker: false
            )
        ]
        XCTAssertEqual(store.messages(for: sid).count, 2)

        // 2. Question transitions to answered with matching custom text: pending reconciles cleanly.
        let answeredCustom = UnifiedMessage(
            id: "a-q",
            role: .assistant,
            timestamp: baseTs + 6_000,
            blocks: [
                .text(text: "One quick question:"),
                .question(
                    questions: [QuestionItem(question: questionText, options: ["Refine app's look", "New bolder look"], answer: "Refine the look, or bolder is fine too.")],
                    answered: true
                )
            ]
        )
        let trCustom = SessionTranscriptResult(sessionId: sid, messages: [answeredCustom], totalCount: 1, hasMore: false)
        store.transcriptsBySessionId[sid] = trCustom
        store.reconcilePendingOutgoing(for: sid, transcript: trCustom, nowMs: baseTs + 7_000)
        XCTAssertNil(store.pendingOutgoingBySessionId[sid])
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["a-q"])

        // 3. Even if an older `.sent` pending turn never matched (e.g. swallowed by picker),
        // a subsequent persisted user turn MUST NEVER appear above it.
        store.pendingOutgoingBySessionId[sid] = [
            PendingOutgoingMessage(
                id: "p-older",
                text: "Regenerate screenshots with smaller text density",
                createdAt: baseTs + 10_000,
                state: .sent,
                baselineLastPersistedId: "a-q",
                baselineHadUnansweredQuestion: true
            )
        ]
        let nextTurn = UnifiedMessage(
            id: "u-next",
            role: .user,
            timestamp: baseTs + 25_000,
            blocks: [.text(text: "Oh yeah, refine the look.")]
        )
        let trAfterNext = SessionTranscriptResult(
            sessionId: sid,
            messages: [answeredCustom, nextTurn],
            totalCount: 2,
            hasMore: false
        )
        store.transcriptsBySessionId[sid] = trAfterNext
        // Even before explicit reconciliation, messages(for:) must never place p-older below u-next.
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["a-q", "u-next"])
        store.reconcilePendingOutgoing(for: sid, transcript: trAfterNext, nowMs: baseTs + 26_000)
        XCTAssertNil(store.pendingOutgoingBySessionId[sid])

        // 4. Rapid double-send (P1 then P2 on same baseline): when P1 lands first, P2 stays visible!
        store.pendingOutgoingBySessionId[sid] = [
            PendingOutgoingMessage(
                id: "p-first",
                text: "First rapid message",
                createdAt: baseTs + 30_000,
                state: .sent,
                baselineLastPersistedId: "u-next"
            ),
            PendingOutgoingMessage(
                id: "p-second",
                text: "Second rapid message",
                createdAt: baseTs + 31_000,
                state: .sent,
                baselineLastPersistedId: "u-next"
            )
        ]
        let persistedFirst = UnifiedMessage(
            id: "u-first",
            role: .user,
            timestamp: baseTs + 30_500,
            blocks: [.text(text: "First rapid message")]
        )
        let trFirstLanded = SessionTranscriptResult(
            sessionId: sid,
            messages: [answeredCustom, nextTurn, persistedFirst],
            totalCount: 3,
            hasMore: false
        )
        store.transcriptsBySessionId[sid] = trFirstLanded
        store.reconcilePendingOutgoing(for: sid, transcript: trFirstLanded, nowMs: baseTs + 31_500)
        XCTAssertEqual(store.pendingOutgoingBySessionId[sid]?.map(\.id), ["p-second"])
        XCTAssertEqual(store.messages(for: sid).map(\.id), ["a-q", "u-next", "u-first", "pending-p-second"])

        // 5. Ephemeral live tmux question (`claude-tmux-q:<hash1>`) retires as soon as the wizard
        //    advances to the next tab (`claude-tmux-q:<hash2>`), so Tab 2's card isn't blocked.
        let tab1Question = UnifiedMessage(
            id: "claude-tmux-q:aaa111",
            role: .assistant,
            timestamp: baseTs + 40_000,
            blocks: [.question(questions: [QuestionItem(question: "Audience?", options: ["Devs", "Founders"], multiSelect: false)], answered: false)]
        )
        let tab2Question = UnifiedMessage(
            id: "claude-tmux-q:bbb222",
            role: .assistant,
            timestamp: baseTs + 42_000,
            blocks: [.question(questions: [QuestionItem(question: "Commitments?", options: ["Keep tagline", "No constraints"], multiSelect: true)], answered: false)]
        )
        store.pendingOutgoingBySessionId[sid] = [
            PendingOutgoingMessage(
                id: "p-tab1",
                text: "Audience?: Devs",
                createdAt: baseTs + 41_000,
                state: .sent,
                baselineLastPersistedId: "claude-tmux-q:aaa111",
                baselineHadUnansweredQuestion: true,
                handledByQuestionPicker: true
            )
        ]
        let trTab1StillOpen = SessionTranscriptResult(sessionId: sid, messages: [tab1Question], totalCount: 1, hasMore: false)
        store.transcriptsBySessionId[sid] = trTab1StillOpen
        store.reconcilePendingOutgoing(for: sid, transcript: trTab1StillOpen, nowMs: baseTs + 41_200)
        XCTAssertEqual(store.pendingOutgoingBySessionId[sid]?.map(\.id), ["p-tab1"])

        let trTab2Open = SessionTranscriptResult(sessionId: sid, messages: [tab2Question], totalCount: 1, hasMore: false)
        store.transcriptsBySessionId[sid] = trTab2Open
        store.reconcilePendingOutgoing(for: sid, transcript: trTab2Open, nowMs: baseTs + 42_200)
        XCTAssertNil(store.pendingOutgoingBySessionId[sid])
        XCTAssertEqual(
            SessionDetailView.extractActivePendingQuestion(from: store.messages(for: sid))?.messageId,
            "claude-tmux-q:bbb222"
        )
    }

    @MainActor
    func testBottomWorkingRowAlwaysMatchesBusyStateAndFormatsRunningTasks() {
        // 1. Even when liveActivity.isWorking is false (or nil) after an interim assistant message,
        //    isBusy == true (top-right spinner / Stop button active) MUST show a working bottom row.
        let fromNil = SessionDetailView.resolvedActivity(
            liveActivity: nil,
            isBusy: true,
            isAwaitingReply: false
        )
        XCTAssertEqual(fromNil?.isWorking, true)

        let staleIdle = LiveActivityState(isWorking: false, focus: "Stale focus")
        let upgraded = SessionDetailView.resolvedActivity(
            liveActivity: staleIdle,
            isBusy: true,
            isAwaitingReply: false
        )
        XCTAssertEqual(upgraded?.isWorking, true)
        XCTAssertNil(upgraded?.focus, "Upgrading an idle activity to working must not revive a stale focus")

        // When neither busy nor awaiting reply and no steps/tasks remain, the row hides.
        XCTAssertNil(
            SessionDetailView.resolvedActivity(
                liveActivity: LiveActivityState(isWorking: false),
                isBusy: false,
                isAwaitingReply: false
            )
        )

        // 2. LiveStepsBarView separates foreground turn working state from background running tasks
        //    so entering a turn while a background task is active ALWAYS shows a working indicator.
        let bgTasks = [
            RunningTaskItem(id: "a1", summary: "Design system review"),
            RunningTaskItem(id: "a2", summary: "Mobile/desktop parity review"),
            RunningTaskItem(id: "a3", summary: "Harness abstraction review"),
            RunningTaskItem(id: "a4", summary: "Client performance review"),
        ]
        let workingWithFourBg = LiveActivityState(isWorking: true, runningTasks: bgTasks)
        XCTAssertTrue(LiveStepsBarView.showsForegroundRow(for: workingWithFourBg))
        XCTAssertEqual(LiveStepsBarView.resolvedForegroundTitle(for: workingWithFourBg), "Working")
        XCTAssertNil(LiveStepsBarView.resolvedStepsBadge(for: workingWithFourBg))
        XCTAssertEqual(LiveStepsBarView.resolvedTasksTitle(for: bgTasks), "4 tasks running")
        XCTAssertTrue(LiveStepsBarView.canExpandTasks(for: bgTasks))

        // Entering a turn while 1 background listener runs: foreground "Working" row MUST appear alongside it.
        let oneBgListener = [
            RunningTaskItem(
                id: "b2",
                summary: "Listen in chat room until a message arrives",
                command: "until cli wait --timeout 600; do sleep 1; done"
            )
        ]
        let activeTurnWithBgListener = LiveActivityState(isWorking: true, runningTasks: oneBgListener)
        XCTAssertTrue(LiveStepsBarView.showsForegroundRow(for: activeTurnWithBgListener))
        XCTAssertEqual(LiveStepsBarView.resolvedForegroundTitle(for: activeTurnWithBgListener), "Working")
        XCTAssertEqual(LiveStepsBarView.resolvedTasksTitle(for: oneBgListener), "Listen in chat room until a message arrives")
        XCTAssertTrue(LiveStepsBarView.canExpandTasks(for: oneBgListener))

        // Idle with only a background task hides the foreground working row and shows only the task row.
        let idleWithBgListener = LiveActivityState(isWorking: false, runningTasks: oneBgListener)
        XCTAssertFalse(LiveStepsBarView.showsForegroundRow(for: idleWithBgListener))

        // Single background task with no extra command (or duplicate command) does not show a redundant chevron.
        let oneAgentOnly = [RunningTaskItem(id: "a3", summary: "Harness abstraction review")]
        XCTAssertEqual(LiveStepsBarView.resolvedTasksTitle(for: oneAgentOnly), "Harness abstraction review")
        XCTAssertFalse(LiveStepsBarView.canExpandTasks(for: oneAgentOnly))

        let oneTaskDuplicateCmd = [
            RunningTaskItem(
                id: "b1",
                summary: "Wait in background until site serves",
                command: "Wait in background until site serves"
            )
        ]
        XCTAssertEqual(LiveStepsBarView.resolvedTasksTitle(for: oneTaskDuplicateCmd), "Wait in background until site serves")
        XCTAssertFalse(LiveStepsBarView.canExpandTasks(for: oneTaskDuplicateCmd))

        // Foreground focus + background tasks shows focus on the foreground row while tasks keep their own row.
        let focusPlusTasks = LiveActivityState(
            isWorking: true,
            focus: "Running Bash",
            runningTasks: bgTasks
        )
        XCTAssertTrue(LiveStepsBarView.showsForegroundRow(for: focusPlusTasks))
        XCTAssertEqual(LiveStepsBarView.resolvedForegroundTitle(for: focusPlusTasks), "Running Bash")
        XCTAssertEqual(LiveStepsBarView.resolvedTasksTitle(for: bgTasks), "4 tasks running")

        // Plain busy state with no details shows "Working" without a tasks row.
        let plainBusy = LiveActivityState(isWorking: true)
        XCTAssertTrue(LiveStepsBarView.showsForegroundRow(for: plainBusy))
        XCTAssertEqual(LiveStepsBarView.resolvedForegroundTitle(for: plainBusy), "Working")
        XCTAssertNil(LiveStepsBarView.resolvedStepsBadge(for: plainBusy))

        // Tracked steps show active step title and progress badge on the foreground row.
        let withSteps = LiveActivityState(
            isWorking: true,
            steps: [
                LiveStepItem(title: "Inspect logs", status: .done),
                LiveStepItem(title: "Apply fix", status: .inProgress),
            ]
        )
        XCTAssertEqual(LiveStepsBarView.resolvedForegroundTitle(for: withSteps), "Apply fix")
        XCTAssertEqual(LiveStepsBarView.resolvedStepsBadge(for: withSteps), "1/2")
    }

    @MainActor
    func testInteractivePopKeyboardInsetFreezePreventsDownwardScroll() {
        // Keyboard open (336pt) above 34pt home indicator -> captures 336pt keyboard inset.
        let captured = SessionDetailView.capturedKeyboardInset(totalBottomSafeArea: 370, homeIndicatorInset: 34)
        XCTAssertEqual(captured, 336, accuracy: 0.01)

        // Keyboard closed -> never negative even if safeArea lags slightly below home indicator.
        XCTAssertEqual(SessionDetailView.capturedKeyboardInset(totalBottomSafeArea: 34, homeIndicatorInset: 34), 0)
        XCTAssertEqual(SessionDetailView.capturedKeyboardInset(totalBottomSafeArea: 0, homeIndicatorInset: 34), 0)

        // Padding is applied only while an interactive pop gesture is active.
        XCTAssertEqual(
            SessionDetailView.interactivePopBottomPadding(isInteractivePopActive: false, frozenKeyboardInset: 336),
            0
        )
        XCTAssertEqual(
            SessionDetailView.interactivePopBottomPadding(isInteractivePopActive: true, frozenKeyboardInset: 336),
            336,
            accuracy: 0.01
        )
    }

    func testCodeSyntaxHighlighterTokenizesAndHandlesMultilineAndUTF8() {
        XCTAssertEqual(SHCodeSyntaxHighlighter.Language.detect(fileName: "SessionDetailView.swift"), .swift)
        XCTAssertEqual(SHCodeSyntaxHighlighter.Language.detect(fileName: "dispatcher.ts"), .typescript)
        XCTAssertEqual(SHCodeSyntaxHighlighter.Language.detect(fileName: "package.json"), .json)
        XCTAssertEqual(SHCodeSyntaxHighlighter.Language.detect(fileName: "script.py"), .python)
        XCTAssertEqual(SHCodeSyntaxHighlighter.Language.detect(fileName: "Makefile"), .shell)

        let swiftSource = """
        @MainActor
        /* multi-line
           block comment 🚀 */
        public struct DemoView {
            let count = 42
            let title = "Hello 👋 \\(count)" // inline note
        }
        """
        let doc = SHCodeSyntaxHighlighter.highlight(content: swiftSource, fileName: "DemoView.swift")
        XCTAssertEqual(doc.language, .swift)
        XCTAssertEqual(doc.lines.count, 7)

        // Line 0: @MainActor attribute
        XCTAssertTrue(doc.tokensByLine[0].contains(where: { $0.kind == .attribute }))
        // Lines 1 and 2: multi-line block comment spans both lines cleanly with UTF-8 emoji
        XCTAssertTrue(doc.tokensByLine[1].contains(where: { $0.kind == .comment }))
        XCTAssertTrue(doc.tokensByLine[2].contains(where: { $0.kind == .comment }))
        XCTAssertTrue(doc.lines[2].contains("🚀"))
        // Line 3: keywords + PascalCase type
        XCTAssertTrue(doc.tokensByLine[3].contains(where: { $0.kind == .keyword }))
        XCTAssertTrue(doc.tokensByLine[3].contains(where: { $0.kind == .type }))
        // Line 4: number literal
        XCTAssertTrue(doc.tokensByLine[4].contains(where: { $0.kind == .number }))
        // Line 5: string + inline comment
        XCTAssertTrue(doc.tokensByLine[5].contains(where: { $0.kind == .string }))
        XCTAssertTrue(doc.tokensByLine[5].contains(where: { $0.kind == .comment }))

        // AttributedString materialization preserves exact line text including UTF-8 emoji & tabs.
        for idx in doc.lines.indices {
            let attr = doc.attributedLine(at: idx)
            XCTAssertEqual(String(attr.characters), doc.lines[idx])
        }

        // Tab expansion + maxLineLength calculation
        let tabbed = SHCodeSyntaxHighlighter.highlight(content: "\tlet x = 1\nshort", fileName: "a.swift")
        XCTAssertEqual(tabbed.lines[0], "    let x = 1")
        XCTAssertEqual(tabbed.maxLineLength, 13)
    }

    func testFilePreviewLayoutMetricsBoundsUnwrappedWidth() {
        let narrowGutter = FilePreviewLayoutMetrics.gutterWidth(lineCount: 99)
        let wideGutter = FilePreviewLayoutMetrics.gutterWidth(lineCount: 2500)
        XCTAssertGreaterThan(wideGutter, narrowGutter)

        // Short file fills at least viewportWidth so horizontal drag never collapses or drifts.
        let shortWidth = FilePreviewLayoutMetrics.unwrappedContentWidth(
            viewportWidth: 393,
            gutterWidth: narrowGutter,
            maxLineChars: 10
        )
        XCTAssertEqual(shortWidth, 393, accuracy: 0.01)

        // Wide lines expand strictly beyond viewportWidth for smooth bounded horizontal scrolling.
        let wideWidth = FilePreviewLayoutMetrics.unwrappedContentWidth(
            viewportWidth: 393,
            gutterWidth: wideGutter,
            maxLineChars: 140
        )
        XCTAssertGreaterThan(wideWidth, 393)
    }

    @MainActor
    func testMobileQueueForLaterHoldsInTrayWithoutChatBubbleAndReconciles() async {
        let mock = MockSuperHarnessClient()
        let store = AppStore(
            client: mock,
            keychain: InMemoryKeychainStore(),
            defaults: UserDefaults(suiteName: "sh.test.queue.\(UUID().uuidString)")!,
            environment: [:]
        )
        defer { store.stopEventStream() }

        let sid = "antigravity:agy-ios-companion"
        let oldTime = Date().timeIntervalSince1970 * 1000.0 - 60_000
        let oldUser = UnifiedMessage(id: "u-old", role: .user, timestamp: oldTime, blocks: [.text(text: "continue")])
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [oldUser],
            totalCount: 1,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: true)
        ))
        XCTAssertTrue(store.isSessionBusy(sid))

        // 1. Tapping Queue for Later while busy puts the item in queuedMessages(for:) — NOT as a user chat bubble!
        // Even when the same text ("continue") appeared earlier in history, it must NOT be hidden.
        await store.sendMessage(for: sid, text: "continue", attachments: [], mode: .queue)
        XCTAssertEqual(store.messages(for: sid).count, 1, "Queued message must not render as a premature user bubble")
        XCTAssertEqual(store.queuedMessages(for: sid).map(\.text), ["continue"])

        // 2. Host echoes the held item with source: "super-harness" AND a transient source: "native" item.
        // Only one "continue" appears (deduped), and the native steering echo stays hidden.
        let now = Date().timeIntervalSince1970 * 1000.0
        let hostHeld = QueuedMessageItem(id: "sh-held-1", text: "continue", createdAt: now, source: "super-harness")
        let nativeEcho = QueuedMessageItem(id: "agy-q-1", text: "transient steer", createdAt: now, source: "native")
        let imgOnly = QueuedMessageItem(
            id: "sh-held-2",
            text: "",
            attachments: [ImageAttachment(name: "shot.jpg", path: "/tmp/shot.jpg", mimeType: "image/jpeg")],
            createdAt: now + 10,
            source: "super-harness"
        )
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [oldUser],
            totalCount: 1,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: true, queuedMessages: [hostHeld, nativeEcho, imgOnly])
        ))
        XCTAssertEqual(store.queuedMessages(for: sid).map(\.id), ["sh-held-1", "sh-held-2"])
        XCTAssertNil(store.optimisticQueuedBySessionId[sid], "Optimistic entry hands off cleanly to host super-harness queue")

        // 3. Once the queued message is dequeued and persisted after createdAt, it disappears from the tray.
        let delivered = UnifiedMessage(id: "u-new", role: .user, timestamp: now + 500, blocks: [.text(text: "continue")])
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [oldUser, delivered],
            totalCount: 2,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: true, queuedMessages: [imgOnly])
        ))
        XCTAssertEqual(store.queuedMessages(for: sid).map(\.id), ["sh-held-2"])

        // 4. On an idle session, .queue sends immediately into the chat lane rather than holding in the tray.
        let idleSid = "antigravity:idle-queue-test"
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: idleSid,
            messages: [],
            totalCount: 0,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: false)
        ))
        let pendingIdle = store.submitMessage(for: idleSid, text: "immediate on idle", attachments: [], mode: .queue)
        XCTAssertNotNil(pendingIdle)
        XCTAssertTrue(store.queuedMessages(for: idleSid).isEmpty)
        XCTAssertEqual(store.messages(for: idleSid).count, 1)
    }

    func testDictationAudioSessionPlanHandlesCarPlayAndPreservesAirPodsA2DP() {
        // 1. Standalone iPhone: uses .record with empty options.
        let phonePlan = DictationAudioSessionPlan.resolve(
            outputPorts: [.builtInSpeaker],
            inputPorts: [.builtInMic],
            availableInputPorts: [.builtInMic]
        )
        XCTAssertFalse(phonePlan.isCarPlay)
        XCTAssertEqual(phonePlan.category, .record)
        XCTAssertEqual(phonePlan.options, [])

        // 2. AirPods over A2DP: MUST stay on .record with empty options so AirPods never drop into HFP call mode.
        let airPodsPlan = DictationAudioSessionPlan.resolve(
            outputPorts: [.bluetoothA2DP],
            inputPorts: [],
            availableInputPorts: [.builtInMic]
        )
        XCTAssertFalse(airPodsPlan.isCarPlay)
        XCTAssertEqual(airPodsPlan.category, .record)
        XCTAssertEqual(airPodsPlan.options, [])

        // 3. CarPlay active (detected from outputs even before .playAndRecord exposes .carAudio in availableInputs).
        let carPlayPlan = DictationAudioSessionPlan.resolve(
            outputPorts: [.carAudio],
            inputPorts: [],
            availableInputPorts: [.builtInMic]
        )
        XCTAssertTrue(carPlayPlan.isCarPlay)
        XCTAssertEqual(carPlayPlan.category, .playAndRecord)
        XCTAssertTrue(carPlayPlan.options.contains(.allowBluetoothHFP))
        XCTAssertTrue(carPlayPlan.options.contains(.allowBluetoothA2DP))
        XCTAssertTrue(carPlayPlan.options.contains(.defaultToSpeaker))

        // 4. Preferred input fallback when CarPlay is connected but currentRoute.inputs is empty.
        XCTAssertEqual(
            DictationAudioSessionPlan.preferredInputPortType(
                isCarPlay: true,
                currentInputPorts: [],
                availableInputPorts: [.builtInMic, .carAudio]
            ),
            .carAudio
        )
        XCTAssertEqual(
            DictationAudioSessionPlan.preferredInputPortType(
                isCarPlay: true,
                currentInputPorts: [],
                availableInputPorts: [.builtInMic]
            ),
            .builtInMic
        )
        // If CarPlay already bound an active input, don't fight the head unit's route.
        XCTAssertNil(
            DictationAudioSessionPlan.preferredInputPortType(
                isCarPlay: true,
                currentInputPorts: [.carAudio],
                availableInputPorts: [.builtInMic, .carAudio]
            )
        )
        // Never force a preferred input outside CarPlay.
        XCTAssertNil(
            DictationAudioSessionPlan.preferredInputPortType(
                isCarPlay: false,
                currentInputPorts: [],
                availableInputPorts: [.builtInMic]
            )
        )
    }

    func testDictationIdleTimerGuardRefCountsAndReleasesOnDeinit() async {
        var transitions: [Bool] = []
        let guardObj = DictationIdleTimerGuard { disabled in
            transitions.append(disabled)
        }
        XCTAssertFalse(guardObj.isKeepingScreenAwake)

        let hold1 = guardObj.acquireHold()
        let hold2 = guardObj.acquireHold()
        XCTAssertTrue(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true])

        // Releasing once while a second hold exists keeps the screen awake; double release is a no-op.
        guardObj.releaseHold(hold1)
        guardObj.releaseHold(hold1)
        XCTAssertTrue(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true])

        guardObj.releaseHold(hold2)
        XCTAssertFalse(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true, false])

        // Dropping a hold via deinit automatically restores normal auto-lock without leaking.
        var ephemeral: DictationIdleTimerHold? = guardObj.acquireHold()
        XCTAssertTrue(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true, false, true])
        ephemeral = nil
        _ = ephemeral
        for _ in 0..<20 where guardObj.isKeepingScreenAwake {
            await Task.yield()
        }
        XCTAssertFalse(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true, false, true, false])
    }

    func testDictationControllerKeepsScreenAwakeDuringTranscriptionAndRestoresOnFinishOrCancel() async {
        var transitions: [Bool] = []
        let guardObj = DictationIdleTimerGuard { disabled in
            transitions.append(disabled)
        }
        let controller = DictationController(idleTimerGuard: guardObj)

        let text = await controller.runBufferedTranscription(wavData: Data(repeating: 1, count: 256)) { _, onProgress in
            let awakeDuringRun = await MainActor.run { guardObj.isKeepingScreenAwake }
            XCTAssertTrue(awakeDuringRun)
            onProgress(1.0)
            return "hello world"
        }
        XCTAssertEqual(text, "hello world")
        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true, false])

        // Also restores normal auto-lock when cancelled mid-flight.
        let cancelTask = Task {
            await controller.runBufferedTranscription(wavData: Data(repeating: 2, count: 256)) { _, _ in
                try await Task.sleep(nanoseconds: 5_000_000_000)
                return "never"
            }
        }
        for _ in 0..<40 where controller.state != .transcribing {
            await Task.yield()
        }
        XCTAssertTrue(guardObj.isKeepingScreenAwake)
        controller.cancel()
        _ = await cancelTask.value
        XCTAssertEqual(controller.state, .idle)
        XCTAssertFalse(guardObj.isKeepingScreenAwake)
        XCTAssertEqual(transitions, [true, false, true, false])
    }

    func testInfoPlistEnablesBackgroundAudioForDictation() {
        let modes = Bundle.main.object(forInfoDictionaryKey: "UIBackgroundModes") as? [String] ?? []
        XCTAssertTrue(modes.contains("audio"), "Expected UIBackgroundModes to contain 'audio' so speech recording survives screen lock")
    }

    func testSpeculativeWarmResumeSocketRaceBeatsBlackholedKeepAliveAndSkipsFreshOnHealthyLink() async throws {
        // 1. Blackholed pooled socket stalls; fresh socket wins quickly after the grace window.
        let blackholedCfg = URLSessionConfiguration.ephemeral
        blackholedCfg.protocolClasses = [BlackholedTestURLProtocol.self]
        let blackholedSession = URLSession(configuration: blackholedCfg)

        let freshFactoryCalls = LockedCounterBox()
        let freshFactory: @Sendable () -> URLSession = {
            freshFactoryCalls.increment()
            let cfg = URLSessionConfiguration.ephemeral
            cfg.protocolClasses = [FastBootstrapTestURLProtocol.self]
            return URLSession(configuration: cfg)
        }

        let racedClient = LiveSuperHarnessClient(
            baseURL: URL(string: "http://100.64.0.10:47890")!,
            token: "test-tok",
            transport: .tailscale,
            session: blackholedSession,
            clientId: "race-test-1",
            freshSessionFactory: freshFactory,
            speculativeRaceGraceNs: 40_000_000
        )

        let start = Date()
        let payload = try await racedClient.fetchBootstrap(
            lite: true,
            watchSessionId: "codex:s1",
            transcriptLimit: 40,
            sinceTailId: "m4",
            raceFreshSocket: true
        )
        let elapsed = Date().timeIntervalSince(start)
        XCTAssertLessThan(elapsed, 1.5, "Fresh socket should beat blackholed pooled keep-alive quickly")
        XCTAssertEqual(freshFactoryCalls.get(), 1)
        XCTAssertEqual(payload.seq, 42)
        XCTAssertEqual(payload.watchedTranscriptDelta?.baseTailId, "m4")

        // 2. Healthy fast pooled socket finishes before grace delay -> fresh socket is NEVER opened.
        let fastCfg = URLSessionConfiguration.ephemeral
        fastCfg.protocolClasses = [FastBootstrapTestURLProtocol.self]
        let fastSession = URLSession(configuration: fastCfg)
        let unusedFreshCalls = LockedCounterBox()

        let healthyClient = LiveSuperHarnessClient(
            baseURL: URL(string: "http://100.64.0.10:47890")!,
            token: "test-tok",
            transport: .tailscale,
            session: fastSession,
            clientId: "race-test-2",
            freshSessionFactory: {
                unusedFreshCalls.increment()
                let cfg = URLSessionConfiguration.ephemeral
                cfg.protocolClasses = [FastBootstrapTestURLProtocol.self]
                return URLSession(configuration: cfg)
            },
            speculativeRaceGraceNs: 350_000_000
        )
        let payload2 = try await healthyClient.fetchBootstrap(
            lite: true,
            watchSessionId: nil,
            transcriptLimit: nil,
            sinceTailId: nil,
            raceFreshSocket: true
        )
        XCTAssertEqual(payload2.seq, 42)
        XCTAssertEqual(unusedFreshCalls.get(), 0, "Healthy pooled socket should win before opening a fresh socket")
    }

    func testTranscriptFetchResultDecodesDeltaFullAndLegacyRawFormats() throws {
        let decoder = JSONDecoder()

        let deltaJSON = """
        {"kind":"delta","delta":{"sessionId":"codex:s1","keepCount":3,"baseTailId":"m3","appendMessages":[{"id":"m4","role":"assistant","timestamp":2000,"blocks":[{"type":"text","text":"new"}]}],"totalCount":4,"hasMore":false,"sourceMtimeMs":2000}}
        """.data(using: .utf8)!
        if case .delta(let d) = try decoder.decode(TranscriptFetchResult.self, from: deltaJSON) {
            XCTAssertEqual(d.baseTailId, "m3")
            XCTAssertEqual(d.appendMessages.map(\.id), ["m4"])
        } else {
            XCTFail("Expected .delta")
        }

        let fullJSON = """
        {"kind":"full","transcript":{"sessionId":"codex:s1","messages":[{"id":"m1","role":"user","timestamp":1000,"blocks":[{"type":"text","text":"hi"}]}],"totalCount":1,"hasMore":false,"sourceMtimeMs":1000}}
        """.data(using: .utf8)!
        if case .full(let tr) = try decoder.decode(TranscriptFetchResult.self, from: fullJSON) {
            XCTAssertEqual(tr.messages.map(\.id), ["m1"])
        } else {
            XCTFail("Expected .full")
        }

        // Legacy host ignoring ?delta=1 returns raw SessionTranscriptResult without `kind`.
        let legacyJSON = """
        {"sessionId":"codex:s1","messages":[{"id":"m1","role":"user","timestamp":1000,"blocks":[{"type":"text","text":"legacy"}]}],"totalCount":1,"hasMore":false,"sourceMtimeMs":1000}
        """.data(using: .utf8)!
        if case .full(let tr) = try decoder.decode(TranscriptFetchResult.self, from: legacyJSON) {
            XCTAssertEqual(tr.messages.map(\.id), ["m1"])
        } else {
            XCTFail("Expected legacy .full")
        }
    }

    func testResyncAppliesInlineBootstrapTranscriptDeltaWithoutExtraRoundTrips() async throws {
        let session = UnifiedSession(
            id: "codex:s1",
            nativeId: "s1",
            harness: .codex,
            harnessGroup: .codex,
            title: "Perf Thread",
            preview: "hi",
            cwd: "/tmp/proj",
            projectName: "proj",
            status: .idle,
            isLive: true,
            createdAt: 1000,
            updatedAt: 2000
        )
        let baseMsgs = (1...4).map { idx in
            UnifiedMessage(id: "m\(idx)", role: .assistant, timestamp: Double(idx * 1000), blocks: [.text(text: "msg \(idx)")])
        }
        let baseTr = SessionTranscriptResult(
            sessionId: "codex:s1",
            messages: baseMsgs,
            totalCount: 4,
            hasMore: false,
            sourceMtimeMs: 4000
        )
        let inlineDelta = TranscriptDeltaEnvelope(
            sessionId: "codex:s1",
            keepCount: 4,
            baseTailId: "m4",
            appendMessages: [
                UnifiedMessage(id: "m5", role: .assistant, timestamp: 5000, blocks: [.text(text: "pipelined reply")])
            ],
            totalCount: 5,
            hasMore: false,
            sourceMtimeMs: 5000
        )
        let mock = InlineBootstrapDeltaMockClient(session: session, initialTranscript: baseTr, inlineDelta: inlineDelta)
        let defaults = UserDefaults(suiteName: "InlineResyncTest.\(UUID().uuidString)")!
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        await store.bootstrap()
        store.selectSession("codex:s1")
        await store.loadTranscript(for: "codex:s1")

        let watchBefore = await mock.watchCount
        let fetchBefore = await mock.transcriptFetchCount
        await store.resync(raceFreshSocket: true)
        let watchAfter = await mock.watchCount
        let fetchAfter = await mock.transcriptFetchCount
        let sawRace = await mock.sawRaceFreshSocket
        let sawTailAnchor = await mock.lastSinceTailId

        XCTAssertTrue(sawRace)
        XCTAssertEqual(sawTailAnchor, "m4")
        XCTAssertEqual(watchAfter, watchBefore, "1-RTT inline bootstrap should not fire a separate POST /api/watch")
        XCTAssertEqual(fetchAfter, fetchBefore, "1-RTT inline bootstrap should not fire a separate GET /api/transcript")
        let renderedIds = store.messages(for: "codex:s1").map { $0.id }
        XCTAssertEqual(renderedIds, ["m1", "m2", "m3", "m4", "m5"])
        store.stopEventStream()
    }

    func testHostConnectionSheetNeverShowsContradictingTestResultAndHealth() {
        let okRes = ConnectionTestResult(ok: true, latencyMs: 1700, harnessCount: 6, message: "Connected (1700ms) · 6 harnesses")
        let failRes = ConnectionTestResult(ok: false, latencyMs: 0, harnessCount: 0, message: "Timed out")

        // Stale green "Connected" must be suppressed when live status is Offline
        let staleGreen = HostConnectionSheet.resolvedDetail(
            isActive: true,
            isTesting: false,
            connectionMode: .live,
            connectionHealth: .offline("Lost network"),
            testResult: okRes,
            fallbackAddress: "100.64.0.10:47890"
        )
        XCTAssertEqual(staleGreen.text, "100.64.0.10:47890")

        // Stale red error must be suppressed once live status recovers to Connected
        let staleRed = HostConnectionSheet.resolvedDetail(
            isActive: true,
            isTesting: false,
            connectionMode: .live,
            connectionHealth: .connected,
            testResult: failRes,
            fallbackAddress: "100.64.0.10:47890"
        )
        XCTAssertEqual(staleRed.text, "100.64.0.10:47890")

        // Consistent green result shows when live status is Connected
        let matchingGreen = HostConnectionSheet.resolvedDetail(
            isActive: true,
            isTesting: false,
            connectionMode: .live,
            connectionHealth: .connected,
            testResult: okRes,
            fallbackAddress: "100.64.0.10:47890"
        )
        XCTAssertEqual(matchingGreen.text, okRes.message)
    }

    func testActiveConnectionPromotesOfflineLiveStoreToConnectedOnSuccess() async {
        let session = UnifiedSession(
            id: "codex:s1",
            nativeId: "s1",
            harness: .codex,
            harnessGroup: .codex,
            title: "Test",
            preview: "hi",
            cwd: "/tmp/proj",
            projectName: "proj",
            status: .idle,
            isLive: true,
            createdAt: 1000,
            updatedAt: 2000
        )
        let baseTr = SessionTranscriptResult(sessionId: "codex:s1", messages: [], totalCount: 0, hasMore: false)
        let delta = TranscriptDeltaEnvelope(sessionId: "codex:s1", keepCount: 0, baseTailId: "", appendMessages: [], totalCount: 0, hasMore: false)
        let mock = InlineBootstrapDeltaMockClient(session: session, initialTranscript: baseTr, inlineDelta: delta)
        let defaults = UserDefaults(suiteName: "TestActiveConn.\(UUID().uuidString)")!
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        store.connectionMode = .live
        store.connectionHealth = .offline("Stale tunnel")

        let res = await store.testActiveConnection()
        XCTAssertTrue(res.ok)
        XCTAssertEqual(store.connectionHealth, .connected)
        store.stopEventStream()
    }

    func testSandboxURIsResolveForInlineImagesAndFilePreviewLinks() {
        // Inline Markdown images with OpenAI/Codex sandbox: scheme
        XCTAssertEqual(
            SHMarkdownMediaResolver.resolve("sandbox:/tmp/cards/01-summary.png"),
            .localPath("/tmp/cards/01-summary.png")
        )
        XCTAssertEqual(
            SHMarkdownMediaResolver.resolve("sandbox:///tmp/cards/02%20fox.png"),
            .localPath("/tmp/cards/02 fox.png")
        )

        // Clickable file & download links with sandbox: scheme
        let pngTarget = FilePreviewTarget.parse(from: URL(string: "sandbox:/tmp/cards/01-summary.png")!)
        XCTAssertEqual(pngTarget?.path, "/tmp/cards/01-summary.png")

        let zipTarget = FilePreviewTarget.parse(from: URL(string: "sandbox:/tmp/cards/all.zip")!)
        XCTAssertEqual(zipTarget?.path, "/tmp/cards/all.zip")

        let doubleSlashTarget = FilePreviewTarget.parse(from: URL(string: "sandbox://tmp/cards/notes.md#L10-L20")!)
        XCTAssertEqual(doubleSlashTarget?.path, "/tmp/cards/notes.md")
        XCTAssertEqual(doubleSlashTarget?.startLine, 10)
        XCTAssertEqual(doubleSlashTarget?.endLine, 20)
    }

    func testComposerStopButtonPolicyDebouncesReturnToSendWithoutFlashing() {
        let t0 = Date(timeIntervalSince1970: 1_000)

        // 1. Turning busy switches to Stop immediately (cancelling any return timer).
        XCTAssertEqual(
            ComposerStopButtonPolicy.nextAction(
                currentlyShowingStop: false,
                rawWantsStop: true,
                hasContentOrDictating: false,
                now: t0,
                postSendHoldUntil: .distantPast
            ),
            .holdStop
        )

        // 2. Right after Send, a brief false blip debounces for at least the remaining post-send hold (3.0s).
        let holdUntil = t0.addingTimeInterval(ComposerStopButtonPolicy.postSendHoldSeconds)
        if case .debounceBackToSend(let delay) = ComposerStopButtonPolicy.nextAction(
            currentlyShowingStop: true,
            rawWantsStop: false,
            hasContentOrDictating: false,
            now: t0.addingTimeInterval(0.2),
            postSendHoldUntil: holdUntil
        ) {
            XCTAssertEqual(delay, 2.8, accuracy: 0.01)
        } else {
            XCTFail("Expected debounceBackToSend during post-send hold window")
        }

        // 3. When busy returns mid-debounce, stays on Stop cleanly (.holdStop cancels timer).
        XCTAssertEqual(
            ComposerStopButtonPolicy.nextAction(
                currentlyShowingStop: true,
                rawWantsStop: true,
                hasContentOrDictating: false,
                now: t0.addingTimeInterval(0.5),
                postSendHoldUntil: holdUntil
            ),
            .holdStop
        )

        // 4. After the post-send window passes, going idle still debounces for idleDebounceSeconds (1.4s).
        XCTAssertEqual(
            ComposerStopButtonPolicy.nextAction(
                currentlyShowingStop: true,
                rawWantsStop: false,
                hasContentOrDictating: false,
                now: t0.addingTimeInterval(10.0),
                postSendHoldUntil: holdUntil
            ),
            .debounceBackToSend(delay: ComposerStopButtonPolicy.idleDebounceSeconds)
        )

        // 5. Typing text, attaching media, or starting dictation returns to Send immediately.
        XCTAssertEqual(
            ComposerStopButtonPolicy.nextAction(
                currentlyShowingStop: true,
                rawWantsStop: true,
                hasContentOrDictating: true,
                now: t0.addingTimeInterval(0.3),
                postSendHoldUntil: holdUntil
            ),
            .showSendImmediately
        )

        // 6. Unified menu card spacing matches the main Settings menu metrics.
        XCTAssertEqual(SHCardMetrics.rowVerticalPadding, 15)
        XCTAssertEqual(SHCardMetrics.labelInset, SHCardMetrics.rowInset + SHCardMetrics.iconColumn + SHCardMetrics.iconGap)
    }

    func testNewClaudeChatAlwaysEnablesRemoteControlByDefault() {
        XCTAssertTrue(NewThreadDraftConfig().remoteControl)

        let legacyDisabledClaude = NewThreadDraftConfig(
            harness: .claudeTmux,
            projectPath: "/tmp/project",
            modelId: "opus",
            reasoning: "high",
            remoteControl: false
        )
        let claudeReq = DraftChatView.makeStartRequest(
            config: legacyDisabledClaude,
            defaultCwd: "~",
            prompt: "Hello"
        )
        XCTAssertEqual(claudeReq.remoteControl, true)
        XCTAssertEqual(claudeReq.cwd, "/tmp/project")

        let codexConfig = NewThreadDraftConfig(
            harness: .codex,
            projectPath: "",
            modelId: "gpt-5.4",
            reasoning: "high",
            remoteControl: true
        )
        let codexReq = DraftChatView.makeStartRequest(
            config: codexConfig,
            defaultCwd: "/tmp/default",
            prompt: "Hi"
        )
        XCTAssertNil(codexReq.remoteControl)
        XCTAssertEqual(codexReq.cwd, "/tmp/default")
    }

    func testAntigravitySubagentsNestAsChildThreads() {
        let store = AppStore(client: MockSuperHarnessClient())
        let parent = UnifiedSession(
            id: "antigravity:parent-1",
            nativeId: "parent-1",
            harness: .antigravity,
            title: "Agent Browser Setup and Metadata",
            preview: "Fixing Helium attach fallback",
            cwd: "/home/lxe/agent-browser",
            projectName: "agent-browser",
            status: .idle,
            isLive: true,
            updatedAt: 5000
        )
        let runningChild = UnifiedSession(
            id: "antigravity:child-1",
            nativeId: "child-1",
            harness: .antigravity,
            title: "Handoff Relay Engineer",
            preview: "Build a human handoff relay",
            cwd: "/home/lxe/agent-browser",
            projectName: "agent-browser",
            status: .running,
            isLive: true,
            createdAt: 2000,
            updatedAt: 4000,
            isSubagent: true,
            parentSessionId: parent.id
        )
        let idleChild = UnifiedSession(
            id: "antigravity:child-2",
            nativeId: "child-2",
            harness: .antigravity,
            title: "Storybook UI Verifier",
            preview: "Check dark obsidian surfaces",
            cwd: "/home/lxe/agent-browser",
            projectName: "agent-browser",
            status: .idle,
            isLive: false,
            createdAt: 1000,
            updatedAt: 6000,
            isSubagent: true,
            parentSessionId: parent.id
        )

        store.sessions = [parent, runningChild, idleChild]

        // Subagents must not appear as top-level rows or inflate top-level counts.
        XCTAssertEqual(store.filteredNonMasterSessions.map(\.id), [parent.id])
        XCTAssertEqual(store.activeCount(for: .antigravity), 1)

        // Child threads nest under their parent in stable creation order (never rearranging on busy/sort).
        let children = store.childSessions(for: parent.id)
        XCTAssertEqual(children.map(\.id), [idleChild.id, runningChild.id])
        XCTAssertEqual(store.parentSession(for: runningChild)?.id, parent.id)

        // Section working shimmer propagates when a nested child thread is busy.
        let sections = store.groupedSections
        XCTAssertEqual(sections.count, 1)
        XCTAssertTrue(store.isAnyWorking(in: sections[0]))

        // Searching for a child title keeps its parent visible so the child stays reachable.
        store.searchQuery = "Handoff Relay"
        XCTAssertEqual(store.filteredNonMasterSessions.map(\.id), [parent.id])
    }

    func testTopPinnedRowMappingTranslatesFlatDragToParentIndices() {
        // Layout: [P0, C0a, C0b, P1, P2, C2a]
        let flags = [true, false, false, true, true, false]

        // Move P0 (flat 0) after P1 (flat 4) -> parent [0] to parent dest 2
        let m1 = TopPinnedRowMapping.parentMove(isParentFlags: flags, fromOffsets: IndexSet(integer: 0), toOffset: 4)
        XCTAssertEqual(m1.fromOffsets, IndexSet(integer: 0))
        XCTAssertEqual(m1.toOffset, 2)

        // Move P2 (flat 4) to top (flat 0) -> parent [2] to parent dest 0
        let m2 = TopPinnedRowMapping.parentMove(isParentFlags: flags, fromOffsets: IndexSet(integer: 4), toOffset: 0)
        XCTAssertEqual(m2.fromOffsets, IndexSet(integer: 2))
        XCTAssertEqual(m2.toOffset, 0)

        // Drop P2 (flat 4) inside P0's children (flat 2) -> lands cleanly right after P0 (parent dest 1)
        let m3 = TopPinnedRowMapping.parentMove(isParentFlags: flags, fromOffsets: IndexSet(integer: 4), toOffset: 2)
        XCTAssertEqual(m3.fromOffsets, IndexSet(integer: 2))
        XCTAssertEqual(m3.toOffset, 1)

        // Move P0 (flat 0) to bottom (flat 6) -> parent [0] to parent dest 3
        let m4 = TopPinnedRowMapping.parentMove(isParentFlags: flags, fromOffsets: IndexSet(integer: 0), toOffset: 6)
        XCTAssertEqual(m4.fromOffsets, IndexSet(integer: 0))
        XCTAssertEqual(m4.toOffset, 3)
    }

    func testSwitchMachinePreservesPerMachineMemoryAndDiskCaches() async throws {
        let suite = "sh.test.machinecache.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sh-machine-cache-\(UUID().uuidString)", isDirectory: true)
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let baseSnapURL = tempDir.appendingPathComponent("snapshot.json")

        let machineA = PairedMachine(id: "host-a", name: "Archlinux", urlString: "http://100.64.0.10:47890")
        let machineB = PairedMachine(id: "host-b", name: "MacBook", urlString: "http://100.64.0.11:47890")
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("tok-a", for: machineA.tokenAccount)
        try keychain.saveToken("tok-b", for: machineB.tokenAccount)
        try keychain.saveToken("tok-a", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machineA.urlString, forKey: "sh.hostURL")
        defaults.set(machineA.name, forKey: "sh.pairedHostName")
        defaults.set(machineA.id, forKey: "sh.pairedHostId")
        defaults.set(PairedMachines.encode([machineA, machineB]), forKey: "sh.machines")
        defaults.set(machineA.id, forKey: "sh.activeMachineId")

        let pngA = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=")!
        let pngB = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR42mP8z8AAAAMBAQAY3Y2wAAAAAElFTkSuQmCC")!

        let sessionA = UnifiedSession(
            id: "codex:a-1",
            nativeId: "a-1",
            harness: .codex,
            title: "Arch Kernel Build",
            status: .idle,
            updatedAt: 5000
        )
        let sessionB = UnifiedSession(
            id: "claude:b-1",
            nativeId: "b-1",
            harness: .claudeTmux,
            title: "Mac SwiftUI Polish",
            status: .idle,
            updatedAt: 6000
        )
        let transcriptA = SessionTranscriptResult(
            sessionId: sessionA.id,
            messages: [UnifiedMessage(id: "ma-1", role: .assistant, timestamp: 5000, blocks: [.text(text: "Linux ready")])],
            hasMore: false
        )
        let transcriptB = SessionTranscriptResult(
            sessionId: sessionB.id,
            messages: [UnifiedMessage(id: "mb-1", role: .assistant, timestamp: 6000, blocks: [.text(text: "macOS ready")])],
            hasMore: false
        )

        let clientA = MachineCacheSpyClient(
            sessions: [sessionA],
            harnesses: [HarnessDetection(id: .codex, name: "Codex", installed: true, activeSessionCount: 1)],
            folders: [SessionFolder(id: "fa", name: "Linux Ops", color: "#22C55E", order: 0)],
            transcripts: [sessionA.id: transcriptA],
            mediaByPath: ["/shared/preview.png": pngA],
            dictation: DictationStatusResponse(ok: true, configured: true, healthy: true)
        )
        let clientB = MachineCacheSpyClient(
            sessions: [sessionB],
            harnesses: [HarnessDetection(id: .claude, name: "Claude", installed: true, activeSessionCount: 1)],
            folders: [SessionFolder(id: "fb", name: "Apple Apps", color: "#60A5FA", order: 0)],
            transcripts: [sessionB.id: transcriptB],
            mediaByPath: ["/shared/preview.png": pngB],
            dictation: DictationStatusResponse(ok: true, configured: false, healthy: false)
        )

        let factory: @MainActor (PairedMachine, String) -> SuperHarnessClientProtocol = { machine, _ in
            machine.id == "host-a" ? clientA : clientB
        }

        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            snapshotFileURL: baseSnapURL,
            pairingService: MockPairingService(),
            clientFactory: factory
        )
        defer { store.stopEventStream() }

        // 1. Bootstrap Machine A, load its transcript and media.
        await store.bootstrap()
        await store.loadTranscript(for: sessionA.id)
        let loadedA = await store.loadMediaData(path: "/shared/preview.png")
        XCTAssertEqual(loadedA, pngA)
        XCTAssertEqual(store.sessions.map(\.id), [sessionA.id])
        XCTAssertEqual(store.folders.map(\.name), ["Linux Ops"])
        let initialMediaCountA = await clientA.mediaFetchCount
        let initialTranscriptFetchesA = await clientA.transcriptFetchCount[sessionA.id] ?? 0

        // 2. Switch A -> B: B loads fresh without leaking A, and A's snapshot stays on disk.
        await store.switchMachine(to: machineB.id)
        await store.loadTranscript(for: sessionB.id)
        let loadedB = await store.loadMediaData(path: "/shared/preview.png")
        XCTAssertEqual(loadedB, pngB, "Identical media path must stay isolated per machine")
        XCTAssertEqual(store.sessions.map(\.id), [sessionB.id])
        XCTAssertEqual(store.folders.map(\.name), ["Apple Apps"])

        // 3. Switch B -> A while A's network bootstrap is paused:
        //    A must hydrate instantaneously from memory with zero skeleton flash.
        await clientA.pauseNextBootstrap()
        let switchBackTask = Task { await store.switchMachine(to: machineA.id) }
        await clientA.waitUntilBootstrapPaused()

        XCTAssertEqual(store.activeMachineId, machineA.id)
        XCTAssertTrue(store.hasCompletedBootstrap, "Memory-cached machine must stay bootstrapped during switch")
        XCTAssertFalse(store.isBootstrapping, "Switching to a cached machine must not flash skeleton loader")
        XCTAssertEqual(store.sessions.map(\.id), [sessionA.id])
        XCTAssertEqual(store.folders.map(\.name), ["Linux Ops"])
        XCTAssertEqual(store.transcriptsBySessionId[sessionA.id]?.messages.first?.id, "ma-1")
        XCTAssertEqual(store.dictationStatus?.configured, true)
        let cachedMediaA = await store.loadMediaData(path: "/shared/preview.png")
        XCTAssertEqual(cachedMediaA, pngA)
        let mediaCountAfterSwitch = await clientA.mediaFetchCount
        XCTAssertEqual(mediaCountAfterSwitch, initialMediaCountA, "Media cache must survive machine round-trip without re-downloading")

        await clientA.resumeBootstrap()
        await switchBackTask.value

        let liteFlagsA = await clientA.recordedLiteFlags
        XCTAssertEqual(liteFlagsA.last, true, "Returning to a memory-cached machine should use lite bootstrap")
        // Allow any background prefetch task a moment to settle, then verify A's cached transcript was not re-fetched.
        try? await Task.sleep(for: .milliseconds(50))
        let transcriptFetchesA = await clientA.transcriptFetchCount[sessionA.id] ?? 0
        XCTAssertEqual(transcriptFetchesA, initialTranscriptFetchesA, "Switching back to a cached machine must not re-fetch already cached transcripts")

        // 4. Cold launch: a brand-new AppStore with empty memory hydrates A synchronously from disk,
        //    then switching to B hydrates B synchronously from its own per-machine disk snapshot!
        store.persistSnapshotNow()
        let snapAURL = try XCTUnwrap(store.snapshotURL(for: machineA.id))
        let snapBURL = try XCTUnwrap(store.snapshotURL(for: machineB.id))
        XCTAssertNotEqual(snapAURL, snapBURL)
        XCTAssertTrue(FileManager.default.fileExists(atPath: snapAURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: snapBURL.path))

        let coldStore = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            snapshotFileURL: baseSnapURL,
            pairingService: MockPairingService(),
            clientFactory: factory
        )
        defer { coldStore.stopEventStream() }
        XCTAssertTrue(coldStore.hasCompletedBootstrap)
        XCTAssertEqual(coldStore.sessions.map(\.id), [sessionA.id])
        XCTAssertEqual(coldStore.transcriptsBySessionId[sessionA.id]?.messages.first?.id, "ma-1")

        await clientB.pauseNextBootstrap()
        let coldSwitchToB = Task { await coldStore.switchMachine(to: machineB.id) }
        await clientB.waitUntilBootstrapPaused()

        XCTAssertEqual(coldStore.activeMachineId, machineB.id)
        XCTAssertTrue(coldStore.hasCompletedBootstrap, "Cold-launched switch to B must hydrate from B's disk snapshot")
        XCTAssertFalse(coldStore.isBootstrapping)
        XCTAssertEqual(coldStore.sessions.map(\.id), [sessionB.id])
        XCTAssertEqual(coldStore.transcriptsBySessionId[sessionB.id]?.messages.first?.id, "mb-1")
        XCTAssertTrue(FileManager.default.fileExists(atPath: snapAURL.path), "Switching to B must never delete A's disk snapshot")

        await clientB.resumeBootstrap()
        await coldSwitchToB.value

        // 5. Unpairing A removes A's disk snapshot while preserving B's snapshot.
        await coldStore.unpairMachine(machineA.id)
        XCTAssertFalse(FileManager.default.fileExists(atPath: snapAURL.path))
        XCTAssertTrue(FileManager.default.fileExists(atPath: snapBURL.path))
    }

    func testRapidMachineSwitchDropsStaleInFlightBootstrapResponse() async throws {
        let suite = "sh.test.machinerace.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let machineA = PairedMachine(id: "host-a", name: "Archlinux", urlString: "http://100.64.0.10:47890")
        let machineB = PairedMachine(id: "host-b", name: "MacBook", urlString: "http://100.64.0.11:47890")
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("tok-a", for: machineA.tokenAccount)
        try keychain.saveToken("tok-b", for: machineB.tokenAccount)
        try keychain.saveToken("tok-a", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machineA.urlString, forKey: "sh.hostURL")
        defaults.set(PairedMachines.encode([machineA, machineB]), forKey: "sh.machines")
        defaults.set(machineA.id, forKey: "sh.activeMachineId")

        let sessionA = UnifiedSession(id: "codex:a-only", nativeId: "a-only", harness: .codex, title: "A Thread", status: .idle, updatedAt: 1000)
        let sessionB = UnifiedSession(id: "claude:b-only", nativeId: "b-only", harness: .claudeTmux, title: "B Thread", status: .idle, updatedAt: 2000)

        let clientA = MachineCacheSpyClient(sessions: [sessionA], harnesses: [], folders: [], transcripts: [:], mediaByPath: [:], dictation: nil)
        let clientB = MachineCacheSpyClient(sessions: [sessionB], harnesses: [], folders: [], transcripts: [:], mediaByPath: [:], dictation: nil)

        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            pairingService: MockPairingService(),
            clientFactory: { machine, _ in machine.id == "host-a" ? clientA : clientB }
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        XCTAssertEqual(store.sessions.map(\.id), [sessionA.id])

        // Start switching to slow Machine B, then immediately switch back to Machine A.
        await clientB.pauseNextBootstrap()
        let switchToB = Task { await store.switchMachine(to: machineB.id) }
        await clientB.waitUntilBootstrapPaused()

        await store.switchMachine(to: machineA.id)
        XCTAssertEqual(store.activeMachineId, machineA.id)
        XCTAssertEqual(store.sessions.map(\.id), [sessionA.id])

        // Now release Machine B's stale bootstrap response; it must be ignored.
        await clientB.resumeBootstrap()
        await switchToB.value

        XCTAssertEqual(store.activeMachineId, machineA.id)
        XCTAssertEqual(store.sessions.map(\.id), [sessionA.id], "Stale bootstrap from previous machine must never overwrite the active machine")
    }

    func testPickableStartHarnessesHidesUnavailableDisabledAndLoggedOut() async {
        let store = await makeStore()
        defer { store.stopEventStream() }

        store.harnesses = [
            HarnessDetection(
                id: .claude,
                name: "Claude Code",
                installed: true,
                binaryPath: "/usr/local/bin/claude",
                capabilities: HarnessCapabilities(canStartNew: true),
                auth: HarnessAuthStatus(loggedIn: false, message: "Claude is not signed in.", loginCommand: "claude")
            ),
            HarnessDetection(
                id: .codex,
                name: "Codex",
                installed: true,
                binaryPath: "/usr/local/bin/codex",
                capabilities: HarnessCapabilities(canStartNew: true),
                auth: HarnessAuthStatus(loggedIn: true)
            ),
            HarnessDetection(
                id: .antigravity,
                name: "Antigravity",
                installed: false,
                binaryPath: nil,
                capabilities: HarnessCapabilities(canStartNew: true)
            ),
            HarnessDetection(
                id: .muse,
                name: "Muse",
                installed: true,
                binaryPath: "/usr/local/bin/muse",
                capabilities: HarnessCapabilities(canStartNew: true),
                auth: HarnessAuthStatus(loggedIn: true)
            ),
            HarnessDetection(
                id: .pi,
                name: "Pi",
                installed: true,
                binaryPath: "/usr/local/bin/pi",
                capabilities: HarnessCapabilities(canStartNew: false),
                auth: HarnessAuthStatus(loggedIn: true)
            ),
        ]
        store.settings.enabledHarnesses = [
            "muse": false,
            "claude": true,
            "codex": true,
            "antigravity": true,
            "pi": true,
        ]

        // Only Codex is enabled, installed, startable, and signed in.
        XCTAssertEqual(store.pickableStartHarnesses, [.codex])
        XCTAssertFalse(store.isHarnessAvailableToStart(.claude))
        XCTAssertFalse(store.isHarnessAvailableToStart(.antigravity))
        XCTAssertFalse(store.isHarnessAvailableToStart(.muse))
        XCTAssertFalse(store.isHarnessAvailableToStart(.pi))
        XCTAssertTrue(store.isHarnessAvailableToStart(.codex))

        // Only Claude should prompt for terminal sign-in.
        XCTAssertEqual(store.harnessesNeedingLogin.map(\.id), [.claude])
        // Draft tiles show ready harnesses first, followed by enabled installed startable
        // harnesses needing desktop sign-in (rendered disabled), while hiding disabled/uninstalled ones.
        XCTAssertEqual(store.draftDisplayHarnesses, [.codex, .claudeTmux])
        XCTAssertNil(store.signInRequiredDetection(for: .codex))
        XCTAssertEqual(store.signInRequiredDetection(for: .claude)?.id, .claude)
        XCTAssertNil(store.signInRequiredDetection(for: .muse))

        // Opening New Chat with a disabled/logged-out preference falls back to Codex.
        store.newThreadConfig.harness = .claudeTmux
        store.openDraftChat(for: .claude)
        XCTAssertEqual(store.newThreadConfig.harness, .codex)
        XCTAssertEqual(store.detailRoute, .draft(.codex))

        store.openDraftChat(for: .muse)
        XCTAssertEqual(store.newThreadConfig.harness, .codex)
        XCTAssertEqual(store.detailRoute, .draft(.codex))
    }

    func testHarnessAuthDecodingAndOpenLoginTerminalControlAction() async throws {
        let json = """
        {
          "id": "claude",
          "name": "Claude Code",
          "installed": true,
          "binaryPath": "/usr/local/bin/claude",
          "capabilities": { "canStartNew": true },
          "auth": {
            "loggedIn": false,
            "message": "Claude is not signed in.",
            "loginCommand": "claude"
          }
        }
        """
        let decoded = try JSONDecoder().decode(HarnessDetection.self, from: Data(json.utf8))
        XCTAssertEqual(decoded.id, .claude)
        XCTAssertEqual(decoded.auth?.loggedIn, false)
        XCTAssertEqual(decoded.auth?.loginCommand, "claude")
        XCTAssertEqual(HarnessControlAction.openLoginTerminal.rawValue, "open_login_terminal")

        let mock = MockSuperHarnessClient()
        let response = try await mock.controlHarness(harness: .claude, action: .openLoginTerminal)
        XCTAssertTrue(response.ok)
        XCTAssertTrue((response.output ?? "").localizedCaseInsensitiveContains("terminal"))

        let store = await makeStore()
        defer { store.stopEventStream() }
        store.lastError = nil
        await store.controlHarness(.claude, action: .openLoginTerminal)
        XCTAssertNil(store.lastError)
    }

    @MainActor
    func testTranscriptDeltaStitchesTailPreservesOlderHistoryAndSelfHealsOnMismatch() async {
        let sid = "codex:delta-test"
        let msgs = (1...6).map { idx in
            UnifiedMessage(id: "m\(idx)", role: .assistant, timestamp: Double(idx * 1000), blocks: [.text(text: "msg-\(idx)")])
        }
        let spy = MachineCacheSpyClient(
            sessions: [],
            harnesses: [],
            folders: [],
            transcripts: [
                sid: SessionTranscriptResult(
                    sessionId: sid,
                    messages: msgs,
                    totalCount: 6,
                    hasMore: false,
                    sourceMtimeMs: 9000
                )
            ],
            mediaByPath: [:],
            dictation: nil
        )
        let store = AppStore(client: spy)
        defer { store.stopEventStream() }

        // Seed 6 messages (simulating user loaded older history m1..m3 above a 3-message SSE tail window m4..m6)
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: msgs,
            totalCount: 6,
            hasMore: false,
            sourceMtimeMs: 1000,
            liveActivity: LiveActivityState(isWorking: true)
        ))

        // 1. Delta anchored at m5 with keepCount = 3 (host's 4-message window m3..m6 -> m3..m5 + m6')
        // Must preserve older history m1..m5 AND preserve existing.hasMore == false!
        let updatedTail = UnifiedMessage(id: "m6", role: .assistant, timestamp: 6000, blocks: [.text(text: "msg-6-updated")])
        let delta = TranscriptDeltaEnvelope(
            sessionId: sid,
            keepCount: 3,
            baseTailId: "m5",
            appendMessages: [updatedTail],
            totalCount: 6,
            hasMore: true,
            sourceMtimeMs: 2000,
            liveActivity: LiveActivityState(isWorking: true)
        )
        XCTAssertTrue(store.applyTranscriptDelta(delta))
        guard let after1 = store.transcriptsBySessionId[sid] else {
            return XCTFail("Expected stitched transcript")
        }
        XCTAssertEqual(after1.messages.map(\.id), ["m1", "m2", "m3", "m4", "m5", "m6"])
        XCTAssertEqual(after1.hasMore, false, "Older loaded history hasMore=false must be preserved across tail deltas")
        if case .text(let txt) = after1.messages.last?.blocks.first {
            XCTAssertEqual(txt, "msg-6-updated")
        } else {
            XCTFail("Expected updated tail text block")
        }

        // 2. LiveActivity-only delta (appendMessages empty) transitions isWorking -> false without re-sending messages
        let activityDelta = TranscriptDeltaEnvelope(
            sessionId: sid,
            keepCount: 4,
            baseTailId: "m6",
            appendMessages: [],
            totalCount: 6,
            hasMore: true,
            sourceMtimeMs: 3000,
            liveActivity: LiveActivityState(isWorking: false)
        )
        XCTAssertTrue(store.applyTranscriptDelta(activityDelta))
        XCTAssertEqual(store.transcriptsBySessionId[sid]?.liveActivity?.isWorking, false)
        XCTAssertEqual(store.transcriptsBySessionId[sid]?.messages.count, 6)

        // 3. Mismatched baseTailId self-heals by triggering a full loadTranscript fetch
        let beforeFetches = await spy.transcriptFetchCount[sid] ?? 0
        let mismatch = TranscriptDeltaEnvelope(
            sessionId: sid,
            keepCount: 4,
            baseTailId: "m-nonexistent",
            appendMessages: [updatedTail],
            totalCount: 6,
            hasMore: false,
            sourceMtimeMs: 4000
        )
        XCTAssertFalse(store.applyTranscriptDelta(mismatch))
        try? await Task.sleep(nanoseconds: 80_000_000)
        let afterFetches = await spy.transcriptFetchCount[sid] ?? 0
        XCTAssertGreaterThan(afterFetches, beforeFetches, "Delta mismatch must self-heal via full transcript fetch")
    }

    @MainActor
    func testQueuedMessagesActionsSendEditRemoveAndNativeCodexVisibility() async {
        let store = await makeStore()
        defer { store.stopEventStream() }
        let sid = "codex:queue-actions-test"
        let now = Date().timeIntervalSince1970 * 1000.0
        let att = ImageAttachment(name: "diagram.png", path: "/tmp/diagram.png", mimeType: "image/png")

        let shItem = QueuedMessageItem(id: "sh-q-1", text: "first queued", attachments: [att], createdAt: now, source: "super-harness")
        let codexNative = QueuedMessageItem(id: "codex-q-99", text: "native codex item", createdAt: now + 10, source: "native")
        let agyEcho = QueuedMessageItem(id: "agy-q-1", text: "transient echo", createdAt: now + 20, source: "native")

        // Visibility: super-harness + codex-q-* appear; agy-q-* stays hidden
        let resolved = AppStore.resolveQueuedMessages(
            hostQueued: [shItem, codexNative, agyEcho],
            optimisticQueued: [],
            persistedMessages: []
        )
        XCTAssertEqual(resolved.map(\.id), ["sh-q-1", "codex-q-99"])
        XCTAssertTrue(QueuedMessagesTrayView.isEditable(shItem))
        XCTAssertFalse(QueuedMessagesTrayView.isEditable(codexNative))
        XCTAssertTrue(QueuedMessagesTrayView.isEditable(codexNative, canManageNative: true))
        XCTAssertTrue(QueuedMessagesTrayView.isActionable(codexNative, canManageNative: true))
        XCTAssertFalse(QueuedMessagesTrayView.isActionable(codexNative, canManageNative: false))

        // Seed host mock transcript via live busy queue and exercise Edit, Remove, and Send Now
        store.applyTranscriptUpdate(SessionTranscriptResult(
            sessionId: sid,
            messages: [],
            totalCount: 0,
            hasMore: false,
            liveActivity: LiveActivityState(isWorking: true)
        ))
        // Optimistic queue item -> Edit restores text & attachment into composer draft
        store.optimisticQueuedBySessionId[sid] = [shItem]
        let edited = await store.editQueuedMessage(for: sid, id: "sh-q-1")
        XCTAssertTrue(edited)
        XCTAssertTrue(store.queuedMessages(for: sid).isEmpty)
        XCTAssertEqual(store.draftInputs[sid], "first queued")
        XCTAssertEqual(store.draftAttachments[sid]?.map(\.name), ["diagram.png"])

        // Optimistic queue item -> Remove deletes cleanly
        store.optimisticQueuedBySessionId[sid] = [shItem]
        let removed = await store.removeQueuedMessage(for: sid, id: "sh-q-1")
        XCTAssertTrue(removed)
        XCTAssertTrue(store.queuedMessages(for: sid).isEmpty)

        // Host queued item via MockSuperHarnessClient -> Send Now dispatches immediately and prunes tray
        let mockBusyId = "claude:tmux-demo"
        await store.loadTranscript(for: mockBusyId)
        if let firstHostQueueId = store.queuedMessages(for: mockBusyId).first?.id {
            let sent = await store.sendQueuedMessageNow(for: mockBusyId, id: firstHostQueueId)
            XCTAssertTrue(sent)
            XCTAssertFalse(store.queuedMessages(for: mockBusyId).contains(where: { $0.id == firstHostQueueId }))
        }
    }

    func testDictationMachineSelectionRoutesAcrossPairedMachinesPersistsAndClearsOnUnpair() async throws {
        let suite = "sh.test.dictationhost.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        defer { defaults.removePersistentDomain(forName: suite) }

        let machineA = PairedMachine(id: "host-gpu", name: "GPU Host", urlString: "http://100.64.0.10:47890")
        let machineB = PairedMachine(id: "host-laptop", name: "Laptop", urlString: "http://100.64.0.11:47890")
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("tok-a", for: machineA.tokenAccount)
        try keychain.saveToken("tok-b", for: machineB.tokenAccount)
        try keychain.saveToken("tok-b", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machineB.urlString, forKey: "sh.hostURL")
        defaults.set(PairedMachines.encode([machineA, machineB]), forKey: "sh.machines")
        defaults.set(machineB.id, forKey: "sh.activeMachineId")

        let clientA = MachineCacheSpyClient(
            sessions: [],
            harnesses: [],
            folders: [],
            transcripts: [:],
            mediaByPath: [:],
            dictation: DictationStatusResponse(ok: true, configured: true, healthy: true, model: "large-v3-turbo"),
            dictationReply: "transcribed on GPU Host"
        )
        let clientB = MachineCacheSpyClient(
            sessions: [],
            harnesses: [],
            folders: [],
            transcripts: [:],
            mediaByPath: [:],
            dictation: DictationStatusResponse(ok: true, configured: false, healthy: false),
            dictationReply: "transcribed on Laptop"
        )
        let factory: @MainActor (PairedMachine, String) -> SuperHarnessClientProtocol = { machine, _ in
            machine.id == machineA.id ? clientA : clientB
        }

        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            pairingService: MockPairingService(),
            clientFactory: factory
        )
        defer { store.stopEventStream() }

        // 1. Default ("Active Machine"): dictation targets active machine B (unconfigured).
        await store.bootstrap()
        await store.refreshDictationStatus()
        XCTAssertNil(store.dictationMachineId)
        XCTAssertEqual(store.dictationMachineSelectionLabel, "Active Machine")
        XCTAssertEqual(store.dictationUnavailableReason, AppStore.dictationSetupMessage)

        let fromDefault = try await store.transcribeDictation(wavData: Data([1, 2, 3]))
        XCTAssertEqual(fromDefault, "transcribed on Laptop")

        // 2. Pin dictation to machine A while machine B stays active.
        await store.setDictationMachine(machineA.id)
        XCTAssertEqual(store.dictationMachineId, machineA.id)
        XCTAssertTrue(store.isUsingDedicatedDictationMachine)
        XCTAssertEqual(store.dictationMachineSelectionLabel, "GPU Host")
        XCTAssertNil(store.dictationUnavailableReason)
        XCTAssertEqual(store.dictationStatus?.model, "large-v3-turbo")

        let fromPinned = try await store.transcribeDictation(wavData: Data([4, 5, 6]))
        XCTAssertEqual(fromPinned, "transcribed on GPU Host")
        let aTranscribes = await clientA.transcribeCount
        let bTranscribes = await clientB.transcribeCount
        XCTAssertEqual(aTranscribes, 1)
        XCTAssertEqual(bTranscribes, 1)

        // 3. Selection persists across AppStore relaunch.
        let relaunched = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            pairingService: MockPairingService(),
            clientFactory: factory
        )
        defer { relaunched.stopEventStream() }
        XCTAssertEqual(relaunched.dictationMachineId, machineA.id)
        XCTAssertTrue(relaunched.isUsingDedicatedDictationMachine)
        let afterRelaunch = try await relaunched.transcribeDictation(wavData: Data([7, 8]))
        XCTAssertEqual(afterRelaunch, "transcribed on GPU Host")

        // 4. Unpairing the pinned dictation machine falls back cleanly to Active Machine.
        await relaunched.unpairMachine(machineA.id)
        XCTAssertNil(relaunched.dictationMachineId)
        XCTAssertFalse(relaunched.isUsingDedicatedDictationMachine)
        XCTAssertEqual(relaunched.dictationMachineSelectionLabel, "Active Machine")
    }

    func testLoadMediaDataRevalidatesWithETagAndRefreshesWhenFileOverwrittenInPlace() async {
        let pngV1 = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=")!
        let pngV2 = Data(base64Encoded: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR42mP8z8AARAwMBgAJ/wH9/9mF0wAAAABJRU5ErkJggg==")!
        let spy = ConditionalMediaSpyClient(initialData: pngV1, initialETag: "\"v1\"")
        let store = AppStore(
            client: spy,
            keychain: InMemoryKeychainStore(),
            defaults: UserDefaults(suiteName: "sh-media-etag-\(UUID().uuidString)")!,
            environment: [:],
            pairingService: MockPairingService()
        )
        let imgPath = "/tmp/ferrite-benchmark-tweet.png"

        // 1. Initial load fetches v1 and caches it with its ETag.
        let first = await store.loadMediaData(path: imgPath, maxWidth: 320)
        XCTAssertEqual(first, pngV1)

        // 2. Forced revalidation while unchanged sends If-None-Match="v1" and gets 304 -> reuses v1.
        let unchanged = await store.loadMediaData(path: imgPath, maxWidth: 320, forceRevalidate: true)
        XCTAssertEqual(unchanged, pngV1)
        let lastSentETag1 = await spy.lastIfNoneMatch
        XCTAssertEqual(lastSentETag1, "\"v1\"")

        // 3. Overwrite file in place at the exact same path -> revalidation receives 200 with v2.
        await spy.replaceMedia(data: pngV2, etag: "\"v2\"")
        let updated = await store.loadMediaData(path: imgPath, maxWidth: 320, forceRevalidate: true)
        XCTAssertEqual(updated, pngV2, "Overwriting an image at the same path must refresh cached media bytes")
        let lastSentETag2 = await spy.lastIfNoneMatch
        XCTAssertEqual(lastSentETag2, "\"v1\"")

        // 4. Subsequent revalidation uses the new ETag "v2" and stays on v2.
        let afterUpdate = await store.loadMediaData(path: imgPath, maxWidth: 320, forceRevalidate: true)
        XCTAssertEqual(afterUpdate, pngV2)
        let lastSentETag3 = await spy.lastIfNoneMatch
        XCTAssertEqual(lastSentETag3, "\"v2\"")
    }

    func testForegroundPushSuppressedOnlyWhenActivelyViewingSameThread() async {
        let suiteName = "sh.test.fgpush.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let store = AppStore(
            client: MockSuperHarnessClient(),
            keychain: InMemoryKeychainStore(),
            defaults: defaults
        )
        await store.bootstrap()
        guard let first = store.sessions.first(where: { $0.id != "master:root" }),
              let second = store.sessions.first(where: { $0.id != "master:root" && $0.id != first.id }) else {
            XCTFail("Expected at least two non-master mock sessions")
            return
        }

        // Open `first` in foreground -> activeForegroundSessionId matches `first.id`
        store.selectSession(first.id)
        XCTAssertEqual(store.activeForegroundSessionId, first.id)

        // Push for the currently viewed thread is completely suppressed
        XCTAssertEqual(
            PushNotificationCoordinator.foregroundPresentationOptions(
                incomingSessionId: first.id,
                activeForegroundSessionId: store.activeForegroundSessionId,
                isAppActive: true
            ),
            []
        )

        // Push for a DIFFERENT thread still alerts normally
        XCTAssertEqual(
            PushNotificationCoordinator.foregroundPresentationOptions(
                incomingSessionId: second.id,
                activeForegroundSessionId: store.activeForegroundSessionId,
                isAppActive: true
            ),
            [.banner, .sound, .badge]
        )

        // When the app becomes inactive (e.g. Lock Screen / Notification Center) or backgrounded,
        // activeForegroundSessionId clears so pushes are never suppressed
        await store.handleScenePhaseChanged(.inactive)
        XCTAssertNil(store.activeForegroundSessionId)
        XCTAssertEqual(
            PushNotificationCoordinator.foregroundPresentationOptions(
                incomingSessionId: first.id,
                activeForegroundSessionId: store.activeForegroundSessionId,
                isAppActive: false
            ),
            [.banner, .sound, .badge]
        )

        // Returning to active while still on `first` restores suppression; navigating back to list clears it
        await store.handleScenePhaseChanged(.active)
        XCTAssertEqual(store.activeForegroundSessionId, first.id)
        store.clearDetailRoute()
        XCTAssertNil(store.activeForegroundSessionId)
        XCTAssertEqual(
            PushNotificationCoordinator.foregroundPresentationOptions(
                incomingSessionId: first.id,
                activeForegroundSessionId: store.activeForegroundSessionId,
                isAppActive: true
            ),
            [.banner, .sound, .badge]
        )
    }

    func testRefreshCatalogRefreshesWhenStaleEvenWhenModelsAlreadyPresent() async {
        let suiteName = "sh.test.catrefresh.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        await store.bootstrap()

        // Seed an old (10m ago) catalog missing GPT-6.3-Astra
        let staleMs = (Date().timeIntervalSince1970 - 600) * 1000.0
        store.catalog = HarnessCatalog(
            models: [.codex: [HarnessModelOption(id: "gpt-6.2-sol", label: "GPT-6.2-Sol")]],
            projects: [],
            updatedAt: staleMs
        )

        await store.refreshCatalogIfNeeded(for: .codex)
        XCTAssertGreaterThan(store.catalog?.updatedAt ?? 0, staleMs, "Stale catalog must refresh even when non-empty")
    }
}

private actor ConditionalMediaSpyClient: SuperHarnessClientProtocol {
    private let base = MockSuperHarnessClient()
    private var currentData: Data
    private var currentETag: String
    private(set) var lastIfNoneMatch: String?

    init(initialData: Data, initialETag: String) {
        self.currentData = initialData
        self.currentETag = initialETag
    }

    func replaceMedia(data: Data, etag: String) {
        self.currentData = data
        self.currentETag = etag
    }

    func fetchMedia(path: String) async throws -> Data { currentData }
    func fetchMediaConditional(
        path: String,
        maxWidth: Int?,
        ifNoneMatch: String?,
        ignoreLocalCache: Bool
    ) async throws -> MediaFetchResult {
        lastIfNoneMatch = ifNoneMatch
        if ifNoneMatch == currentETag {
            return .notModified
        }
        return .modified(currentData, etag: currentETag)
    }

    func fetchBootstrap() async throws -> BootstrapPayload { try await base.fetchBootstrap() }
    func fetchSessions(query: String?, harness: HarnessGroup?, liveOnly: Bool) async throws -> [UnifiedSession] { [] }
    func fetchHarnesses() async throws -> [HarnessDetection] { [] }
    func fetchTranscript(sessionId: String, limit: Int) async throws -> SessionTranscriptResult {
        try await base.fetchTranscript(sessionId: sessionId, limit: limit)
    }
    func fetchUsage(force: Bool) async throws -> UsageSnapshot? { nil }
    func fetchCatalog(force: Bool) async throws -> HarnessCatalog? { nil }
    func watchSession(sessionId: String?, limit: Int) async {}
    func fetchDictationStatus() async -> DictationStatusResponse? { nil }
    func transcribeAudio(wavData: Data) async throws -> String { "" }
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment]) async throws -> SendMessageResult {
        try await base.sendMessage(sessionId: sessionId, message: message, attachments: attachments)
    }
    func abortRun(sessionId: String) async throws -> Bool { false }
    func startSession(_ request: StartSessionRequest) async throws -> StartSessionResponse {
        try await base.startSession(request)
    }
    func organize(actions: [OrganizeAction]) async throws -> OrganizeResponse {
        try await base.organize(actions: actions)
    }
    func archiveSession(sessionId: String, killTmux: Bool) async throws -> ArchiveResponse {
        try await base.archiveSession(sessionId: sessionId, killTmux: killTmux)
    }
    func forkSession(sessionId: String) async throws -> ForkSessionResult {
        try await base.forkSession(sessionId: sessionId)
    }
    func setSessionUnread(sessionId: String, unread: Bool) async throws {}
    func controlHarness(harness: HarnessGroup, action: HarnessControlAction) async throws -> ControlHarnessResponse {
        try await base.controlHarness(harness: harness, action: action)
    }
    func uploadAttachment(dataUrl: String, filename: String?) async throws -> ImageAttachment {
        try await base.uploadAttachment(dataUrl: dataUrl, filename: filename)
    }
    func testConnection() async throws -> ConnectionTestResult {
        ConnectionTestResult(ok: true, latencyMs: 5, harnessCount: 0, message: "ok")
    }
    nonisolated func eventStream() -> AsyncStream<SuperHarnessServerEvent> {
        AsyncStream { _ in }
    }
}

private actor MachineCacheSpyClient: SuperHarnessClientProtocol {
    private let base = MockSuperHarnessClient()
    private let sessions: [UnifiedSession]
    private let harnesses: [HarnessDetection]
    private let folders: [SessionFolder]
    private let transcripts: [String: SessionTranscriptResult]
    private let mediaByPath: [String: Data]
    private let dictation: DictationStatusResponse?
    private let dictationReply: String

    private(set) var recordedLiteFlags: [Bool] = []
    private(set) var transcriptFetchCount: [String: Int] = [:]
    private(set) var mediaFetchCount: Int = 0
    private(set) var transcribeCount: Int = 0

    private var shouldPauseBootstrap = false
    private var pausedBootstrapContinuation: CheckedContinuation<Void, Never>?
    private var pauseWaiterContinuation: CheckedContinuation<Void, Never>?

    init(
        sessions: [UnifiedSession],
        harnesses: [HarnessDetection],
        folders: [SessionFolder],
        transcripts: [String: SessionTranscriptResult],
        mediaByPath: [String: Data],
        dictation: DictationStatusResponse?,
        dictationReply: String = ""
    ) {
        self.sessions = sessions
        self.harnesses = harnesses
        self.folders = folders
        self.transcripts = transcripts
        self.mediaByPath = mediaByPath
        self.dictation = dictation
        self.dictationReply = dictationReply
    }

    func pauseNextBootstrap() {
        shouldPauseBootstrap = true
    }

    func waitUntilBootstrapPaused() async {
        if pausedBootstrapContinuation != nil { return }
        await withCheckedContinuation { cont in
            pauseWaiterContinuation = cont
        }
    }

    func resumeBootstrap() {
        shouldPauseBootstrap = false
        let cont = pausedBootstrapContinuation
        pausedBootstrapContinuation = nil
        cont?.resume()
    }

    func fetchBootstrap() async throws -> BootstrapPayload {
        try await fetchBootstrap(lite: false)
    }

    func fetchBootstrap(lite: Bool) async throws -> BootstrapPayload {
        recordedLiteFlags.append(lite)
        if shouldPauseBootstrap {
            shouldPauseBootstrap = false
            await withCheckedContinuation { cont in
                pausedBootstrapContinuation = cont
                let waiter = pauseWaiterContinuation
                pauseWaiterContinuation = nil
                waiter?.resume()
            }
        }
        let usage: UsageSnapshot? = lite ? nil : (try? await base.fetchUsage(force: false))
        let catalog: HarnessCatalog? = lite ? nil : HarnessCatalog(models: [:], projects: [])
        return BootstrapPayload(
            protocolVersion: 1,
            seq: 1,
            harnesses: harnesses,
            sessions: sessions,
            activeWorkingSessionIds: [],
            state: SuperHarnessState(settings: SuperHarnessSettings(), folders: folders),
            usage: usage,
            catalog: catalog
        )
    }

    func fetchSessions(query: String?, harness: HarnessGroup?, liveOnly: Bool) async throws -> [UnifiedSession] {
        sessions
    }
    func fetchHarnesses() async throws -> [HarnessDetection] { harnesses }
    func fetchTranscript(sessionId: String, limit: Int) async throws -> SessionTranscriptResult {
        transcriptFetchCount[sessionId, default: 0] += 1
        return transcripts[sessionId] ?? SessionTranscriptResult(sessionId: sessionId, messages: [], hasMore: false)
    }
    func fetchUsage(force: Bool) async throws -> UsageSnapshot? { nil }
    func fetchCatalog(force: Bool) async throws -> HarnessCatalog? { nil }
    func watchSession(sessionId: String?, limit: Int) async {}
    func fetchMedia(path: String) async throws -> Data {
        mediaFetchCount += 1
        return mediaByPath[path] ?? Data()
    }
    func fetchDictationStatus() async -> DictationStatusResponse? { dictation }
    func transcribeAudio(wavData: Data) async throws -> String {
        transcribeCount += 1
        return dictationReply
    }
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment]) async throws -> SendMessageResult {
        try await base.sendMessage(sessionId: sessionId, message: message, attachments: attachments)
    }
    func abortRun(sessionId: String) async throws -> Bool { false }
    func startSession(_ request: StartSessionRequest) async throws -> StartSessionResponse {
        try await base.startSession(request)
    }
    func organize(actions: [OrganizeAction]) async throws -> OrganizeResponse {
        try await base.organize(actions: actions)
    }
    func archiveSession(sessionId: String, killTmux: Bool) async throws -> ArchiveResponse {
        try await base.archiveSession(sessionId: sessionId, killTmux: killTmux)
    }
    func forkSession(sessionId: String) async throws -> ForkSessionResult {
        try await base.forkSession(sessionId: sessionId)
    }
    func setSessionUnread(sessionId: String, unread: Bool) async throws {}
    func controlHarness(harness: HarnessGroup, action: HarnessControlAction) async throws -> ControlHarnessResponse {
        try await base.controlHarness(harness: harness, action: action)
    }
    func uploadAttachment(dataUrl: String, filename: String?) async throws -> ImageAttachment {
        try await base.uploadAttachment(dataUrl: dataUrl, filename: filename)
    }
    func testConnection() async throws -> ConnectionTestResult {
        ConnectionTestResult(ok: true, latencyMs: 5, harnessCount: harnesses.count, message: "ok")
    }
    nonisolated func eventStream() -> AsyncStream<SuperHarnessServerEvent> {
        AsyncStream { _ in }
    }
}

private final class LockedCounterBox: @unchecked Sendable {
    private let lock = NSLock()
    private var count = 0
    func increment() {
        lock.lock()
        count += 1
        lock.unlock()
    }
    func get() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return count
    }
}

/// Simulates a half-open blackholed cellular/Tailscale keep-alive socket that never answers.
private final class BlackholedTestURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        // Intentionally hang until cancelled by the speculative fresh-socket racer.
    }
    override func stopLoading() {}
}

/// Simulates a healthy fresh TCP socket replying immediately with a 1-RTT pipelined bootstrap delta.
private final class FastBootstrapTestURLProtocol: URLProtocol, @unchecked Sendable {
    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }
    override func startLoading() {
        let url = request.url ?? URL(string: "http://100.64.0.10:47890/api/bootstrap")!
        let comps = URLComponents(url: url, resolvingAgainstBaseURL: false)
        let sinceTail = comps?.queryItems?.first(where: { $0.name == "sinceTailId" })?.value
        let deltaFragment: String = sinceTail.map {
            """
            ,"watchedTranscriptDelta":{"sessionId":"codex:s1","keepCount":4,"baseTailId":"\($0)","appendMessages":[{"id":"m5","role":"assistant","timestamp":5000,"blocks":[{"type":"text","text":"raced ok"}]}],"totalCount":5,"hasMore":false,"sourceMtimeMs":5000}
            """
        } ?? ""
        let body = """
        {"protocolVersion":1,"seq":42,"harnesses":[],"sessions":[]\(deltaFragment)}
        """.data(using: .utf8)!
        let resp = HTTPURLResponse(
            url: url,
            statusCode: 200,
            httpVersion: "HTTP/1.1",
            headerFields: ["Content-Type": "application/json"]
        )!
        client?.urlProtocol(self, didReceive: resp, cacheStoragePolicy: .notAllowed)
        client?.urlProtocol(self, didLoad: body)
        client?.urlProtocolDidFinishLoading(self)
    }
    override func stopLoading() {}
}

private actor InlineBootstrapDeltaMockClient: SuperHarnessClientProtocol {
    private let base = MockSuperHarnessClient()
    private let session: UnifiedSession
    private let initialTranscript: SessionTranscriptResult
    private let inlineDelta: TranscriptDeltaEnvelope
    private(set) var watchCount = 0
    private(set) var transcriptFetchCount = 0
    private(set) var sawRaceFreshSocket = false
    private(set) var lastSinceTailId: String?

    init(
        session: UnifiedSession,
        initialTranscript: SessionTranscriptResult,
        inlineDelta: TranscriptDeltaEnvelope
    ) {
        self.session = session
        self.initialTranscript = initialTranscript
        self.inlineDelta = inlineDelta
    }

    func fetchBootstrap() async throws -> BootstrapPayload {
        BootstrapPayload(protocolVersion: 1, seq: 1, harnesses: [], sessions: [session], state: SuperHarnessState())
    }

    func fetchBootstrap(
        lite: Bool,
        watchSessionId: String?,
        transcriptLimit: Int?,
        sinceTailId: String?,
        raceFreshSocket: Bool
    ) async throws -> BootstrapPayload {
        if raceFreshSocket { sawRaceFreshSocket = true }
        lastSinceTailId = sinceTailId
        let useDelta = watchSessionId == session.id && sinceTailId == inlineDelta.baseTailId
        return BootstrapPayload(
            protocolVersion: 1,
            seq: 2,
            harnesses: [],
            sessions: [session],
            state: SuperHarnessState(),
            watchedTranscriptDelta: useDelta ? inlineDelta : nil
        )
    }

    func fetchSessions(query: String?, harness: HarnessGroup?, liveOnly: Bool) async throws -> [UnifiedSession] { [session] }
    func fetchHarnesses() async throws -> [HarnessDetection] { [] }
    func fetchTranscript(sessionId: String, limit: Int) async throws -> SessionTranscriptResult {
        transcriptFetchCount += 1
        return initialTranscript
    }
    func fetchUsage(force: Bool) async throws -> UsageSnapshot? { nil }
    func fetchCatalog(force: Bool) async throws -> HarnessCatalog? { nil }
    func watchSession(sessionId: String?, limit: Int) async { watchCount += 1 }
    func fetchMedia(path: String) async throws -> Data { Data() }
    func fetchDictationStatus() async -> DictationStatusResponse? { nil }
    func transcribeAudio(wavData: Data) async throws -> String { "" }
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment]) async throws -> SendMessageResult {
        try await base.sendMessage(sessionId: sessionId, message: message, attachments: attachments)
    }
    func abortRun(sessionId: String) async throws -> Bool { false }
    func startSession(_ request: StartSessionRequest) async throws -> StartSessionResponse {
        try await base.startSession(request)
    }
    func organize(actions: [OrganizeAction]) async throws -> OrganizeResponse {
        try await base.organize(actions: actions)
    }
    func archiveSession(sessionId: String, killTmux: Bool) async throws -> ArchiveResponse {
        try await base.archiveSession(sessionId: sessionId, killTmux: killTmux)
    }
    func forkSession(sessionId: String) async throws -> ForkSessionResult {
        try await base.forkSession(sessionId: sessionId)
    }
    func setSessionUnread(sessionId: String, unread: Bool) async throws {}
    func controlHarness(harness: HarnessGroup, action: HarnessControlAction) async throws -> ControlHarnessResponse {
        try await base.controlHarness(harness: harness, action: action)
    }
    func uploadAttachment(dataUrl: String, filename: String?) async throws -> ImageAttachment {
        try await base.uploadAttachment(dataUrl: dataUrl, filename: filename)
    }
    func testConnection() async throws -> ConnectionTestResult {
        ConnectionTestResult(ok: true, latencyMs: 5, harnessCount: 0, message: "ok")
    }
    nonisolated func eventStream() -> AsyncStream<SuperHarnessServerEvent> {
        AsyncStream { _ in }
    }
}

extension AppStoreTests {
    /// The phone talks plain HTTP to the desktop at LAN and Tailscale IPs. NSAllowsLocalNetworking
    /// or NSExceptionDomains next to NSAllowsArbitraryLoads makes iOS ignore it and block those
    /// loads (attachment uploads failed with an App Transport Security error).
    func testTransportPolicyAllowsPlainHTTPToTheDesktop() throws {
        let policy = try XCTUnwrap(Bundle.main.object(forInfoDictionaryKey: "NSAppTransportSecurity") as? [String: Any])
        XCTAssertEqual(policy["NSAllowsArbitraryLoads"] as? Bool, true)
        XCTAssertNil(policy["NSAllowsLocalNetworking"])
        XCTAssertNil(policy["NSAllowsArbitraryLoadsInWebContent"])
        XCTAssertNil(policy["NSAllowsArbitraryLoadsForMedia"])
    }

    func testMasterEngineConfigDecodingAndPickerResolution() async throws {
        let json = """
        {
          "sidebarGroupBy": "native",
          "showArchived": false,
          "showHidden": false,
          "defaultNewSessionCwd": "/home/lxe",
          "master": {
            "harness": "antigravity",
            "model": "gemini-4-neon-medium",
            "cwd": "/home/lxe",
            "autoApplyActions": true
          }
        }
        """.data(using: .utf8)!
        let decoded = try JSONDecoder().decode(SuperHarnessSettings.self, from: json)
        XCTAssertEqual(decoded.master?.harness, "antigravity")
        XCTAssertEqual(decoded.master?.model, "gemini-4-neon-medium")
        XCTAssertEqual(decoded.master?.harnessGroup, .antigravity)

        let agyModels = [
            HarnessModelOption(id: "gemini-4-neon-low", label: "Gemini Neon (Low)"),
            HarnessModelOption(id: "gemini-4-neon-medium", label: "Gemini Neon (Medium)"),
            HarnessModelOption(id: "gemini-4-neon-high", label: "Gemini Neon (High)"),
            HarnessModelOption(id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)"),
        ]
        let codexModels = [
            HarnessModelOption(id: "gpt-6.2-sol", label: "GPT-6.2-Sol"),
        ]
        let cfg = MasterEnginePickerConfig(
            activeHarness: .antigravity,
            activeModel: "gemini-4-neon-medium",
            availableHarnesses: [.claude, .codex, .antigravity, .muse],
            modelsByHarness: [.antigravity: agyModels, .codex: codexModels],
            allowExtremeReasoning: false
        )

        let grouped = SHMasterEngineMenu.groupedModels(
            for: .antigravity,
            in: cfg,
            activeModelId: "gemini-4-neon-medium"
        )
        XCTAssertEqual(grouped.count, 2)
        XCTAssertEqual(grouped[0].id, "gemini-4-neon")
        XCTAssertEqual(grouped[0].label, "Gemini Neon")
        XCTAssertEqual(grouped[0].siblingEfforts, ["low", "medium", "high"])
        XCTAssertEqual(grouped[1].id, "gemini-pro-orchestrator-neon")
        XCTAssertEqual(grouped[1].siblingEfforts, [])

        XCTAssertEqual(
            SHMasterEngineMenu.resolvedModelId(harness: .antigravity, stem: "gemini-4-neon", effort: "medium", in: cfg),
            "gemini-4-neon-medium"
        )
        XCTAssertEqual(
            SHMasterEngineMenu.resolvedModelId(harness: .codex, stem: "", effort: nil, in: cfg),
            ""
        )

        let agyDisplay = SHMasterEngineMenu.pillDisplay(harness: .antigravity, modelId: "gemini-4-neon-medium", in: cfg)
        XCTAssertEqual(agyDisplay.title, "Gemini Neon")
        XCTAssertEqual(agyDisplay.effort, "Medium")

        let defaultDisplay = SHMasterEngineMenu.pillDisplay(harness: .codex, modelId: "", in: cfg)
        XCTAssertEqual(defaultDisplay.title, "Codex · Default")
        XCTAssertNil(defaultDisplay.effort)

        let suite = "sh.tests.masterengine.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suite)!
        let mock = MockSuperHarnessClient()
        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults, environment: [:])
        defer { store.stopEventStream() }
        await store.refresh()

        await store.setMasterEngine(harness: .antigravity, model: "gemini-4-neon-medium")
        XCTAssertEqual(store.settings.master?.harness, "antigravity")
        XCTAssertEqual(store.settings.master?.model, "gemini-4-neon-medium")
        XCTAssertEqual(store.effectiveMasterEngine.harness, .antigravity)
        XCTAssertEqual(store.effectiveMasterEngine.model, "gemini-4-neon-medium")
        XCTAssertEqual(store.sessions.first(where: { $0.isMaster })?.model, "gemini-4-neon-medium")
    }

    func testPDFPathDetectionSupportsUnicodeCaseAndQueryStrings() {
        XCTAssertTrue(SHPDFPreviewSupport.isPDFPath("/home/lxe/Documents/Разговор с папой.pdf"))
        XCTAssertTrue(SHPDFPreviewSupport.isPDFPath("/tmp/REPORT.PDF"))
        XCTAssertTrue(SHPDFPreviewSupport.isPDFPath("/tmp/report.pdf?download=1#page=2"))
        XCTAssertTrue(SHPDFPreviewSupport.isPDFPath("  /tmp/invoice.Pdf  "))

        XCTAssertFalse(SHPDFPreviewSupport.isPDFPath(nil))
        XCTAssertFalse(SHPDFPreviewSupport.isPDFPath(""))
        XCTAssertFalse(SHPDFPreviewSupport.isPDFPath("/tmp/notes.pdf.txt"))
        XCTAssertFalse(SHPDFPreviewSupport.isPDFPath("/tmp/recording.mp4"))
        XCTAssertFalse(SHPDFPreviewSupport.isPDFPath("/tmp/photo.png"))
    }

    func testHTMLAndSVGPathDetectionAndCanvasHTML() {
        XCTAssertTrue(SHWebPreviewSupport.isHTMLPath("/tmp/12-year-chart.html"))
        XCTAssertTrue(SHWebPreviewSupport.isHTMLPath("/tmp/REPORT.HTM?v=2#section"))
        XCTAssertFalse(SHWebPreviewSupport.isHTMLPath("/tmp/chart.html.bak"))
        XCTAssertFalse(SHWebPreviewSupport.isHTMLPath("/tmp/chart.svg"))

        XCTAssertTrue(SHWebPreviewSupport.isSVGPath("/tmp/chart.svg"))
        XCTAssertTrue(SHWebPreviewSupport.isSVGPath("/tmp/DIAGRAM.SVG#zoom"))
        XCTAssertFalse(SHWebPreviewSupport.isSVGPath("/tmp/chart.svg.gz"))
        XCTAssertFalse(SHWebPreviewSupport.isSVGPath("/tmp/chart.html"))

        let svgData = Data("<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>".utf8)
        let lightHtml = SHWebPreviewSupport.svgCanvasHTML(svgData: svgData, backdrop: .light)
        XCTAssertTrue(lightHtml.contains("data:image/svg+xml;base64,\(svgData.base64EncodedString())"))
        XCTAssertTrue(lightHtml.contains("#ffffff"))

        let darkHtml = SHWebPreviewSupport.svgCanvasHTML(svgData: svgData, backdrop: .dark)
        XCTAssertTrue(darkHtml.contains("#121318"))
    }

    func testFolderShareZipFileName() {
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "v009", isDirectory: true), "v009.zip")
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "v009/", isDirectory: true), "v009.zip")
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "bundle.zip", isDirectory: true), "bundle.zip")
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "/", isDirectory: true), "folder.zip")
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "", isDirectory: true), "folder.zip")
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "README.md", isDirectory: false), "README.md")
        XCTAssertEqual(SHFileShareSupport.downloadFileName(targetName: "", isDirectory: false), "download")
    }

    func testTurnOutputCopyExtractsOnlyProseTextBlocks() {
        let blocks: [UnifiedBlock] = [
            .thinking(text: "internal thoughts", summary: nil),
            .text(text: "First paragraph."),
            .command(command: "ls -la", cwd: nil, output: "ok", exitCode: 0, durationMs: nil, status: "completed"),
            .image(path: "/tmp/chart.png", name: "chart.png", dataUrl: nil),
            .text(text: "  Second paragraph. \n"),
        ]
        XCTAssertEqual(SHMessageCopySupport.turnOutputText(from: blocks), "First paragraph.\n\nSecond paragraph.")

        let traceOnly: [UnifiedBlock] = [
            .thinking(text: "only thinking", summary: nil),
            .text(text: "   \n  "),
        ]
        XCTAssertEqual(SHMessageCopySupport.turnOutputText(from: traceOnly), "")

        XCTAssertEqual(
            SHTraceCopySupport.formatToolCallCopyText(
                name: "read_board",
                server: "swarm",
                args: "{\"limit\": 10}",
                output: "3 messages"
            ),
            "swarm · read_board\n\n{\"limit\": 10}\n\n3 messages"
        )
        XCTAssertEqual(
            SHTraceCopySupport.formatCommandCopyText(command: "pytest -q", output: "10 passed"),
            "$ pytest -q\n\n10 passed"
        )
    }

    func testAgentEmbedParsingIgnoresCodeAndInjectsThemeRuntime() {
        let md = """
        Here is the chart:

        <agent-embed src="file:///home/lxe/.gemini/antigravity/brain/conv1/hill_climb_inline.html"></agent-embed>

        Example in code stays untouched: `<agent-embed src="file:///tmp/ignored.html"></agent-embed>`

        ```html
        <agent-embed src="file:///tmp/fenced.html"></agent-embed>
        ```
        """
        let segs = SHAgentEmbedSupport.split(md)
        XCTAssertEqual(segs.count, 3)
        if case .markdown(let first) = segs[0] {
            XCTAssertTrue(first.contains("Here is the chart:"))
        } else {
            XCTFail("Expected leading markdown segment")
        }
        XCTAssertEqual(
            segs[1],
            .embed(
                filePath: "/home/lxe/.gemini/antigravity/brain/conv1/hill_climb_inline.html",
                title: "hill_climb_inline.html"
            )
        )
        if case .markdown(let tail) = segs[2] {
            XCTAssertTrue(tail.contains("ignored.html"))
            XCTAssertTrue(tail.contains("fenced.html"))
        } else {
            XCTFail("Expected trailing markdown segment")
        }

        let injected = SHAgentEmbedSupport.injectEmbedRuntime(html: "<html><head><title>Hi</title></head><body><div>Chart</div></body></html>")
        XCTAssertTrue(injected.contains("data-sh-embed-theme"))
        XCTAssertTrue(injected.contains("window.webkit.messageHandlers.shEmbed"))
        XCTAssertTrue(injected.contains("--chart-1:"))
    }

    func testSVGDataSupportDetectsAndSizesInlineSVGs() {
        let svg = Data(#"<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 960 440" width="960" height="440"><rect width="100%" height="100%"/></svg>"#.utf8)
        XCTAssertTrue(SHSVGDataSupport.isSVGData(svg))
        let xmlSvg = Data(#"<?xml version="1.0" encoding="UTF-8"?><svg width="800" height="400"></svg>"#.utf8)
        XCTAssertTrue(SHSVGDataSupport.isSVGData(xmlSvg))
        XCTAssertFalse(SHSVGDataSupport.isSVGData(Data([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])))

        let ratio = SHSVGDataSupport.aspectRatio(for: svg) ?? 0
        XCTAssertEqual(ratio, CGFloat(960.0 / 440.0), accuracy: 0.01)
        let xmlRatio = SHSVGDataSupport.aspectRatio(for: xmlSvg) ?? 0
        XCTAssertEqual(xmlRatio, 2.0, accuracy: 0.01)

        let html = SHSVGDataSupport.inlineHTML(svgData: svg)
        XCTAssertTrue(html.contains("data:image/svg+xml;base64,"))
    }

    func testChildThreadExpandCollapseStatePreservedAcrossNavigationAndRelaunch() async {
        let suiteName = "AppStoreTests.childExpand.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!

        let parent = UnifiedSession(id: "antigravity:parent-1", harness: .antigravity, title: "Parent")
        let childA = UnifiedSession(
            id: "antigravity:child-a",
            harness: .antigravity,
            title: "Child A",
            isSubagent: true,
            parentSessionId: parent.id
        )
        let childB = UnifiedSession(
            id: "antigravity:child-b",
            harness: .antigravity,
            title: "Child B",
            isSubagent: true,
            parentSessionId: parent.id
        )

        let bigParent = UnifiedSession(id: "antigravity:parent-big", harness: .antigravity, title: "Big Parent")
        let bigChildren = (0..<4).map { idx in
            UnifiedSession(
                id: "antigravity:big-child-\(idx)",
                harness: .antigravity,
                title: "Worker \(idx)",
                isSubagent: true,
                parentSessionId: bigParent.id,
                unread: idx == 0
            )
        }

        let first = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { first.stopEventStream() }
        first.sessions = [parent, childA, childB, bigParent] + bigChildren

        // Default: <=3 children expanded; manually collapsing persists across navigation to child and back.
        XCTAssertTrue(first.shouldExpandChildThreads(for: parent.id))
        first.setChildThreadsExpanded(false, for: parent.id)
        XCTAssertFalse(first.shouldExpandChildThreads(for: parent.id))

        first.selectSession(childA.id)
        XCTAssertFalse(first.shouldExpandChildThreads(for: parent.id))
        first.clearDetailRoute()
        XCTAssertFalse(first.shouldExpandChildThreads(for: parent.id))

        // Search temporarily reveals children without overwriting the collapsed preference.
        first.searchQuery = "Child A"
        XCTAssertTrue(first.shouldExpandChildThreads(for: parent.id))
        first.searchQuery = ""
        XCTAssertFalse(first.shouldExpandChildThreads(for: parent.id))

        // Auto-expanded >3-child parent (due to unread child) stays expanded after reading that child and navigating back.
        XCTAssertTrue(first.shouldExpandChildThreads(for: bigParent.id))
        first.selectSession(bigChildren[0].id)
        first.clearDetailRoute()
        XCTAssertTrue(first.shouldExpandChildThreads(for: bigParent.id))

        // Relaunch / fresh store restores both persisted overrides from UserDefaults.
        let second = AppStore(client: MockSuperHarnessClient(), keychain: InMemoryKeychainStore(), defaults: defaults)
        defer { second.stopEventStream() }
        second.sessions = [parent, childA, childB, bigParent] + bigChildren.map { c in
            var copy = c
            copy.unread = false
            return copy
        }
        XCTAssertFalse(second.shouldExpandChildThreads(for: parent.id))
        XCTAssertTrue(second.shouldExpandChildThreads(for: bigParent.id))
    }

    func testAllowsUpTo25ImageAndVideoAttachmentsAndRejects26th() async {
        XCTAssertEqual(AppStore.maxAttachmentsPerMessage, 25)
        XCTAssertEqual(ComposerView.remainingPhotoSelectionLimit(existingCount: 0), 25)
        XCTAssertEqual(ComposerView.remainingPhotoSelectionLimit(existingCount: 10), 15)
        XCTAssertEqual(ComposerView.remainingPhotoSelectionLimit(existingCount: 25), 1)
        XCTAssertEqual(ComposerView.remainingPhotoSelectionLimit(existingCount: 30), 1)

        let store = await makeStore()
        defer { store.stopEventStream() }
        let sid = "codex:attach-25-test"
        let tinyBytes = Data([0xFF, 0xD8, 0xFF, 0xD9])

        for idx in 1...25 {
            let isVideo = idx % 5 == 0
            await store.addFileAttachment(
                for: sid,
                data: tinyBytes,
                mimeType: isVideo ? "video/mp4" : "image/jpeg",
                filename: isVideo ? "clip-\(idx).mp4" : "photo-\(idx).jpg"
            )
        }

        XCTAssertEqual(store.draftAttachments[sid]?.count, 25)
        XCTAssertNil(store.attachmentNotice)

        // 26th attachment is rejected with a clear notice
        await store.addFileAttachment(
            for: sid,
            data: tinyBytes,
            mimeType: "image/jpeg",
            filename: "photo-26.jpg"
        )
        XCTAssertEqual(store.draftAttachments[sid]?.count, 25)
        XCTAssertEqual(store.attachmentNotice, AppStore.tooManyAttachmentsMessage())
    }

    func testResolveQueuedMessagesMergesOptimisticAttachmentsInsteadOfDuplicating() {
        let hostItemWithoutImage = QueuedMessageItem(
            id: "codex-q-01a2bf26",
            text: "There's a bug that happens very often when the thumbstick gets stuck.",
            attachments: nil,
            createdAt: 1_798_503_306_000,
            source: "native"
        )
        let att = ImageAttachment(
            id: "att-1",
            name: "photo-1.jpg",
            path: "/home/lxe/.config/super-harness/attachments/photo-1.jpg",
            mimeType: "image/jpeg"
        )
        let optimisticItemWithImage = QueuedMessageItem(
            id: "pending-local-1",
            text: "There's a bug that happens very often when the thumbstick gets stuck.",
            attachments: [att],
            createdAt: 1_798_503_305_000,
            source: "superharness"
        )

        let resolved = AppStore.resolveQueuedMessages(
            hostQueued: [hostItemWithoutImage],
            optimisticQueued: [optimisticItemWithImage],
            persistedMessages: []
        )
        XCTAssertEqual(resolved.count, 1)
        XCTAssertEqual(resolved.first?.id, "codex-q-01a2bf26")
        XCTAssertEqual(resolved.first?.attachments?.count, 1)
        XCTAssertEqual(resolved.first?.attachments?.first?.id, "att-1")
    }
}
