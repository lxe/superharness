import XCTest
@testable import SuperHarness

final class TailcatTransportTests: XCTestCase {

    func testPairingLinkParsesTailcatAddressWithHosts() throws {
        let raw = "superharness://pair?v=1&name=Workstation&id=host-123&port=47890&code=654321&hosts=100.76.24.95,192.168.0.10&tc=tcABC123XYZ"
        let link = try PairingLink.parse(raw).get()
        XCTAssertEqual(link.hostId, "host-123")
        XCTAssertEqual(link.hostName, "Workstation")
        XCTAssertEqual(link.port, 47890)
        XCTAssertEqual(link.code, "654321")
        XCTAssertEqual(link.hosts, ["100.76.24.95", "192.168.0.10"])
        XCTAssertEqual(link.tailcatAddress, "tcABC123XYZ")
    }

    func testPairingLinkAcceptsTailcatOnlyWithoutDirectHosts() throws {
        let raw = "superharness://pair?v=1&name=Workstation&id=host-123&port=47890&code=654321&hosts=&tc=tcONLY999"
        let link = try PairingLink.parse(raw).get()
        XCTAssertTrue(link.hosts.isEmpty)
        XCTAssertEqual(link.tailcatAddress, "tcONLY999")
    }

    func testMobileTransportClassifiesTailscaleLoopbackAndLan() {
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://100.76.24.95:47890")!), .tailscale)
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://workstation.tail1234.ts.net:47890")!), .tailscale)
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://127.0.0.1:51234")!), .tailcat)
        XCTAssertEqual(MobileTransport.classify(url: URL(string: "http://192.168.0.10:47890")!), .lan)
        XCTAssertEqual(MobileTransport.tailscale.label, "Tailscale")
        XCTAssertEqual(MobileTransport.tailcat.label, "Tailcat")
        XCTAssertEqual(MobileTransport.lan.label, "LAN")
    }

    func testPairedMachineDefaultsToTailcatWhenConfiguredAndRoundTripsCodable() throws {
        let machine = PairedMachine(
            id: "host-1",
            name: "Arch Box",
            urlString: "http://192.168.0.10:47890",
            tailcatAddress: "tcDEMOADDRESS",
            remotePort: 47890,
            candidateURLs: ["http://100.76.24.95:47890", "http://192.168.0.10:47890"],
            transport: .tailcat
        )
        XCTAssertEqual(machine.effectiveTransport, .tailcat)
        XCTAssertEqual(machine.address, "Tailcat encrypted tunnel")

        let encoded = PairedMachines.encode([machine])
        let decoded = PairedMachines.decode(encoded)
        XCTAssertEqual(decoded, [machine])

        let tsMachine = PairedMachine(
            id: "host-2",
            name: "MacBook",
            urlString: "http://100.102.186.121:47890",
            tailcatAddress: "tcMACADDRESS",
            remotePort: 47890,
            transport: .tailscale
        )
        XCTAssertEqual(tsMachine.effectiveTransport, .tailscale)
        XCTAssertEqual(tsMachine.address, "100.102.186.121:47890")
    }

    func testLiveTailcatLoopbackProxyWhenEnvProvided() async throws {
        guard let tcAddr = ProcessInfo.processInfo.environment["SH_E2E_TAILCAT_ADDR"], !tcAddr.isEmpty else {
            return
        }
        let port = UInt16(ProcessInfo.processInfo.environment["SH_E2E_TAILCAT_PORT"] ?? "47890") ?? 47890
        let proxy = TailcatLoopbackProxy(tailcatAddress: tcAddr, remotePort: port)
        let localURL = try await proxy.start()
        defer {
            Task { await proxy.stop() }
        }

        let service = HTTPPairingService(infoTimeout: 15)
        let info = try await service.info(baseURL: localURL)
        XCTAssertTrue(info.ok)
        XCTAssertEqual(info.detectedTransport, .tailcat)
        XCTAssertFalse((info.hostId ?? "").isEmpty)
    }

    @MainActor
    func testColdLaunchPushTapBeforeTransportNegotiationDoesNotFlashHostError() async throws {
        let suiteName = "TailcatTransportTests.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let sessionId = "antigravity:push-cold-launch-test"
        let cachedSession = UnifiedSession(
            id: sessionId,
            nativeId: "push-cold-launch-test",
            harness: .antigravity,
            title: "Push Thread",
            status: .idle,
            updatedAt: Date().timeIntervalSince1970 * 1000
        )
        let machine = PairedMachine(
            id: "host-tc",
            name: "Arch Box",
            urlString: "http://127.0.0.1:9", // Unreachable dead port (simulates stale loopback URL on cold launch)
            tailcatAddress: "tcDUMMY",
            remotePort: 47890,
            transport: .tailcat
        )
        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machine.urlString, forKey: "sh.hostURL")
        defaults.set(PairedMachines.encode([machine]), forKey: "sh.machines")
        defaults.set(machine.id, forKey: "sh.activeMachineId")

        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("test-token", for: "desktop-control-server")

        let store = AppStore(client: nil, keychain: keychain, defaults: defaults)
        store.sessions = [cachedSession]
        XCTAssertTrue(store.needsInitialTransportNegotiation)

        // Simulate PushNotificationCoordinator.configure() firing BEFORE bootstrap() starts Tailcat.
        store.openSessionFromNotification(sessionId)
        XCTAssertEqual(store.selectedSessionId, sessionId)
        XCTAssertEqual(store.detailRoute, .session(sessionId))

        // Allow any erroneously spawned Task to settle; no host-unreachable notice should appear.
        try? await Task.sleep(for: .milliseconds(150))
        XCTAssertNil(store.sessionNotices[sessionId], "Cold-launch push tap must not hit dead pre-negotiation URL")
        XCTAssertNil(store.lastError)
    }

    @MainActor
    func testBootstrapLoadsSelectedPushTranscriptAndClearsSessionNotice() async throws {
        let mock = MockSuperHarnessClient()
        let sessionId = "antigravity:agy-ios-companion"
        let suiteName = "TailcatTransportTests.bootstrap.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let store = AppStore(client: mock, keychain: InMemoryKeychainStore(), defaults: defaults)
        store.selectSession(sessionId)
        store.reportSessionError("Could not connect to the server.", sessionId: sessionId)
        XCTAssertNotNil(store.sessionNotices[sessionId])

        await store.bootstrap()
        XCTAssertNil(store.sessionNotices[sessionId], "Successful bootstrap should clear stale session notice for the open thread")
        XCTAssertNotNil(store.transcriptsBySessionId[sessionId], "Bootstrap should immediately load transcript for the push-opened thread")
    }

    func testRetryableTransportErrorClassification() {
        XCTAssertTrue(LiveSuperHarnessClient.isRetryableTransportError(URLError(.timedOut)))
        XCTAssertTrue(LiveSuperHarnessClient.isRetryableTransportError(URLError(.networkConnectionLost)))
        XCTAssertTrue(LiveSuperHarnessClient.isRetryableTransportError(URLError(.cannotConnectToHost)))
        XCTAssertTrue(LiveSuperHarnessClient.isRetryableTransportError(URLError(.cannotFindHost)))
        XCTAssertTrue(LiveSuperHarnessClient.isRetryableTransportError(URLError(.dnsLookupFailed)))
        XCTAssertFalse(LiveSuperHarnessClient.isRetryableTransportError(URLError(.cancelled)))
        XCTAssertFalse(LiveSuperHarnessClient.isRetryableTransportError(URLError(.badServerResponse)))
        XCTAssertFalse(LiveSuperHarnessClient.isRetryableTransportError(SuperHarnessAPIError.unauthorized))
    }

    @MainActor
    func testResyncStaysConnectedOnSingleTransientTimeoutWhileSSEIsLive() async {
        let suiteName = "TailcatTransportTests.slownet.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let spy = SlowNetSpyClient()
        let store = AppStore(
            client: spy,
            keychain: InMemoryKeychainStore(),
            defaults: defaults,
            reconnectIntervalNs: 60_000_000_000
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        await spy.emit(.connected)
        try? await Task.sleep(for: .milliseconds(50))
        XCTAssertEqual(store.connectionHealth, .connected)
        let bootLiteFlags = await spy.recordedLiteFlags
        XCTAssertEqual(bootLiteFlags, [false])

        // First resync succeeds and uses lite=true because usage & catalog are already loaded.
        await store.resync()
        let afterResyncFlags = await spy.recordedLiteFlags
        XCTAssertEqual(afterResyncFlags, [false, true])

        // A single transient timeout during resync while SSE is connected must not flap Offline.
        await spy.setFailBootstrapWith(URLError(.timedOut))
        await store.resync()
        XCTAssertEqual(store.connectionHealth, .connected, "Single transient resync timeout while SSE is live should not flash Offline")

        // A second consecutive timeout does transition to Offline so auto-reconnect engages.
        await store.resync()
        if case .offline = store.connectionHealth {} else {
            XCTFail("Expected .offline after second consecutive timeout, got \(store.connectionHealth)")
        }
    }
}

private actor SlowNetSpyClient: SuperHarnessClientProtocol {
    private let base = MockSuperHarnessClient()
    private(set) var recordedLiteFlags: [Bool] = []
    private var failError: Error?

    func setFailBootstrapWith(_ error: Error?) {
        failError = error
    }

    func emit(_ event: SuperHarnessServerEvent) async {
        await base.emitServerEventForTesting(event)
    }

    func fetchBootstrap() async throws -> BootstrapPayload {
        try await fetchBootstrap(lite: false)
    }

    func fetchBootstrap(lite: Bool) async throws -> BootstrapPayload {
        recordedLiteFlags.append(lite)
        if let failError { throw failError }
        return try await base.fetchBootstrap()
    }

    func fetchSessions(query: String?, harness: HarnessGroup?, liveOnly: Bool) async throws -> [UnifiedSession] {
        try await base.fetchSessions(query: query, harness: harness, liveOnly: liveOnly)
    }
    func fetchHarnesses() async throws -> [HarnessDetection] { try await base.fetchHarnesses() }
    func fetchTranscript(sessionId: String, limit: Int) async throws -> SessionTranscriptResult {
        try await base.fetchTranscript(sessionId: sessionId, limit: limit)
    }
    func fetchUsage(force: Bool) async throws -> UsageSnapshot? { try await base.fetchUsage(force: force) }
    func fetchCatalog(force: Bool) async throws -> HarnessCatalog? { try await base.fetchCatalog(force: force) }
    func watchSession(sessionId: String?, limit: Int) async { await base.watchSession(sessionId: sessionId, limit: limit) }
    func fetchMedia(path: String) async throws -> Data { try await base.fetchMedia(path: path) }
    func fetchDictationStatus() async -> DictationStatusResponse? { await base.fetchDictationStatus() }
    func transcribeAudio(wavData: Data) async throws -> String { try await base.transcribeAudio(wavData: wavData) }
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment]) async throws -> SendMessageResult {
        try await base.sendMessage(sessionId: sessionId, message: message, attachments: attachments)
    }
    func abortRun(sessionId: String) async throws -> Bool { try await base.abortRun(sessionId: sessionId) }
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
    func setSessionUnread(sessionId: String, unread: Bool) async throws {
        try await base.setSessionUnread(sessionId: sessionId, unread: unread)
    }
    func controlHarness(harness: HarnessGroup, action: HarnessControlAction) async throws -> ControlHarnessResponse {
        try await base.controlHarness(harness: harness, action: action)
    }
    func uploadAttachment(dataUrl: String, filename: String?) async throws -> ImageAttachment {
        try await base.uploadAttachment(dataUrl: dataUrl, filename: filename)
    }
    func testConnection() async throws -> ConnectionTestResult { try await base.testConnection() }
    nonisolated func eventStream() -> AsyncStream<SuperHarnessServerEvent> { base.eventStream() }
}
