import AVFoundation
import Network
import SwiftUI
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

    func testADTSHeaderMatchesISO13818AndLiveEncoderProducesValidFrames() throws {
        // Verify exact 7-byte ADTS header for 16 kHz mono AAC-LC (matches ffmpeg fff16040...)
        let hdr = LiveADTSAACEncoder.adtsHeader(payloadLength: 197, sampleRate: 16_000, channels: 1)
        XCTAssertEqual(hdr.count, 7)
        XCTAssertEqual(hdr[0], 0xFF)
        XCTAssertEqual(hdr[1], 0xF1)
        XCTAssertEqual(hdr[2], 0x60)
        XCTAssertEqual(hdr[3] & 0xFC, 0x40)
        let decodedLen = ((Int(hdr[3] & 0x03)) << 11) | (Int(hdr[4]) << 3) | (Int(hdr[5] >> 5))
        XCTAssertEqual(decodedLen, 7 + 197)

        // Verify audioContentType detects WAV, ADTS AAC, and M4A accurately
        XCTAssertEqual(LiveSuperHarnessClient.audioContentType(for: Data([0x52, 0x49, 0x46, 0x46, 0x00])), "audio/wav")
        XCTAssertEqual(LiveSuperHarnessClient.audioContentType(for: hdr), "audio/aac")
        XCTAssertEqual(LiveSuperHarnessClient.audioContentType(for: Data([0x00, 0x00, 0x00, 0x20, 0x66, 0x74, 0x79, 0x70])), "audio/mp4")

        // Encode synthetic 48 kHz sine wave PCM -> 16 kHz mono ADTS AAC frames
        let inFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 48_000, channels: 1, interleaved: false)!
        let encoder = try XCTUnwrap(LiveADTSAACEncoder(inputFormat: inFormat))
        let buf = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: 9600)! // 200ms @ 48 kHz
        buf.frameLength = 9600
        let ch = buf.floatChannelData![0]
        for i in 0..<9600 {
            ch[i] = sin(2.0 * .pi * 440.0 * Float(i) / 48_000.0) * 0.4
        }

        var adts = encoder.encode(buf)
        adts.append(encoder.flush())
        XCTAssertGreaterThan(adts.count, 200, "Encoder should emit valid ADTS AAC frames")

        // Walk every ADTS frame and verify syncword + exact frame boundaries sum to adts.count
        var offset = 0
        var frameCount = 0
        while offset + 7 <= adts.count {
            XCTAssertEqual(adts[offset], 0xFF)
            XCTAssertEqual(adts[offset + 1] & 0xF0, 0xF0)
            let frameLen = ((Int(adts[offset + 3] & 0x03)) << 11) | (Int(adts[offset + 4]) << 3) | (Int(adts[offset + 5] >> 5))
            XCTAssertGreaterThan(frameLen, 7)
            offset += frameLen
            frameCount += 1
        }
        XCTAssertEqual(offset, adts.count, "ADTS stream must end cleanly on a frame boundary")
        XCTAssertGreaterThanOrEqual(frameCount, 3)
    }

    @MainActor
    func testDictationUploadProgressAndCleanCancellation() async {
        XCTAssertEqual(DictationController.barFillFraction(for: 0.0), 0.08, accuracy: 0.001)
        XCTAssertEqual(DictationController.barFillFraction(for: 0.5), 0.47, accuracy: 0.001)
        XCTAssertEqual(DictationController.barFillFraction(for: 1.0), 1.0, accuracy: 0.001)

        let controller = DictationController()
        let task = Task { @MainActor in
            await controller.runBufferedTranscription(wavData: Data(repeating: 0xAA, count: 512)) { _, onProgress in
                onProgress(0.45)
                try await Task.sleep(for: .seconds(5))
                return "should not finish"
            }
        }

        // Wait briefly for progress callback to land while in .transcribing
        for _ in 0..<20 {
            if controller.state == .transcribing && controller.uploadProgress >= 0.4 { break }
            try? await Task.sleep(for: .milliseconds(20))
        }
        XCTAssertEqual(controller.state, .transcribing)
        XCTAssertGreaterThanOrEqual(controller.uploadProgress, 0.44)

        // Cancel mid-upload: returns immediately to idle with zero error banner
        controller.cancel()
        let result = await task.value
        XCTAssertNil(result)
        XCTAssertTrue(controller.wasCancelled)
        XCTAssertEqual(controller.state, .idle)
        XCTAssertEqual(controller.uploadProgress, 0)
        XCTAssertNil(controller.errorMessage)
    }

    @MainActor
    func testCircularDictationGaugeGeometryAndLevels() {
        // 1. Audio fill floor + sensitive gain curve so normal clear speech reaches the top easily
        let quiet = SHCircularGaugeMetrics.audioFillFraction(for: 0.0)
        let conversational = SHCircularGaugeMetrics.audioFillFraction(for: 0.45)
        let clearSpeech = SHCircularGaugeMetrics.audioFillFraction(for: 0.62)
        let peak = SHCircularGaugeMetrics.audioFillFraction(for: 1.0)
        XCTAssertEqual(quiet, 0.06, accuracy: 0.001)
        XCTAssertGreaterThan(conversational, 0.75, "Normal speech should sweep past 75% of the gauge")
        XCTAssertEqual(clearSpeech, 1.0, accuracy: 0.001, "Clear speech (~-14 dB) should top out without shouting")
        XCTAssertEqual(peak, 1.0, accuracy: 0.001)
        XCTAssertEqual(SHCircularGaugeMetrics.audioFillFraction(for: -0.3), 0.06, accuracy: 0.001)

        // 2. Constant-width recessed geometry keeps clear margin inside 38pt button and around center icon
        XCTAssertEqual(SHCircularGaugeMetrics.strokeWidth, 2.1, accuracy: 0.001)
        XCTAssertEqual(SHCircularGaugeMetrics.outerInset, 4.25, accuracy: 0.001)
        XCTAssertEqual(SHCircularGaugeMetrics.sweepFraction, 0.75, accuracy: 0.001)
        let innerRadius = (ComposerView.controlSize / 2) - SHCircularGaugeMetrics.outerInset - SHCircularGaugeMetrics.strokeWidth
        XCTAssertGreaterThan(innerRadius, 12.0, "Inner radius must leave clean negative space around center icon")

        // 3. Transcribing sheen glides left-to-right across [0, 1]
        let sheenEarly = SHCircularGaugeMetrics.transcribingSheenRange(phase: 0.1)
        let sheenMid = SHCircularGaugeMetrics.transcribingSheenRange(phase: 0.5)
        let sheenLate = SHCircularGaugeMetrics.transcribingSheenRange(phase: 0.9)
        XCTAssertLessThan(sheenEarly.start, sheenMid.start)
        XCTAssertLessThan(sheenMid.start, sheenLate.start)
        XCTAssertLessThanOrEqual(sheenLate.end, 1.0)
    }

    @MainActor
    func testSynchronousPrependAnchorPreservesExactScreenPositionOnLiveScrollView() async {
        // 1. Pure math: anchor row delta wins over total contentHeight delta (immune to streaming growth below)
        let anchored = SHTranscriptPrependAnchorController.targetContentOffsetY(
            currentAnchorContentY: 260,
            armedAnchorInitialContentY: 50,
            pinnedViewportOffsetY: 164, // 50 - (-114)
            currentContentHeight: 2600, // +210 above + 390 streaming growth below
            armedContentHeight: 2000,
            armedOffsetY: -114,
            containerHeight: 844,
            adjustedTopInset: 114,
            adjustedBottomInset: 0
        )
        XCTAssertEqual(anchored ?? -999, 96, accuracy: 0.01, "Must keep anchor row at 260 - 96 == 164, ignoring bottom growth")

        #if canImport(UIKit)
        // 2. Live UIKit/SwiftUI proof on real iOS Simulator UIScrollView!
        @MainActor
        final class HarnessModel: ObservableObject {
            @Published var messages: [(id: String, height: CGFloat)] = (10...24).map { ("m\($0)", 90) }
            @Published var hasMore: Bool = true
            @Published var pinnedAnchorId: String? = nil
            @Published var isPinnedToBottom: Bool = false
            let controller = SHTranscriptPrependAnchorController()
        }

        struct HarnessView: View {
            @ObservedObject var model: HarnessModel
            @State private var scrollPosition = ScrollPosition(edge: .bottom)

            var body: some View {
                let activeAnchorId = model.pinnedAnchorId ?? model.messages.first?.id
                ScrollView {
                    VStack(alignment: .leading, spacing: 12) {
                        Color.clear.frame(height: 8)
                        if model.hasMore {
                            Text("Load earlier messages")
                                .frame(height: 28)
                        }
                        ForEach(model.messages, id: \.id) { item in
                            Color.blue.opacity(0.2)
                                .frame(height: item.height)
                                .background {
                                    if item.id == activeAnchorId {
                                        SHTranscriptAnchorRowProbe(
                                            messageId: item.id,
                                            controller: model.controller
                                        )
                                    }
                                }
                                .id(item.id)
                        }
                    }
                    .background {
                        SHTranscriptScrollViewProbe(controller: model.controller)
                    }
                    .scrollTargetLayout()
                    .transaction { $0.animation = nil }
                }
                .scrollPosition($scrollPosition)
                .defaultScrollAnchor(.bottom, for: .initialOffset)
                .defaultScrollAnchor(model.isPinnedToBottom ? .bottom : nil, for: .sizeChanges)
                .safeAreaInset(edge: .top) {
                    Color.clear.frame(height: 96)
                }
            }
        }

        let model = HarnessModel()
        let host = UIHostingController(rootView: HarnessView(model: model))
        let scene = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first
        let window: UIWindow = scene.map { UIWindow(windowScene: $0) } ?? UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
        window.frame = CGRect(x: 0, y: 0, width: 390, height: 844)
        window.rootViewController = host
        window.makeKeyAndVisible()
        defer {
            model.controller.disarm()
            window.isHidden = true
            window.rootViewController = nil
        }
        host.view.frame = window.bounds
        host.view.layoutIfNeeded()

        // Wait for initial SwiftUI layout & UIScrollView discovery
        for _ in 0..<25 {
            if model.controller.scrollView != nil, (model.controller.scrollView?.contentSize.height ?? 0) > 800 {
                break
            }
            try? await Task.sleep(for: .milliseconds(25))
            host.view.layoutIfNeeded()
        }
        guard let sv = model.controller.scrollView else {
            XCTFail("Expected SHTranscriptScrollViewProbe to find enclosing UIScrollView")
            return
        }

        // Scroll user all the way to the top (exact state before tapping "Load earlier messages")
        let topOffsetY = -sv.adjustedContentInset.top
        sv.contentOffset = CGPoint(x: 0, y: topOffsetY)
        try? await Task.sleep(for: .milliseconds(60))
        host.view.layoutIfNeeded()

        func findAnchorView(in root: UIView) -> UIView? {
            if String(describing: type(of: root)).contains("AnchorView") { return root }
            for sub in root.subviews {
                if let hit = findAnchorView(in: sub) { return hit }
            }
            return nil
        }

        guard let anchorViewBefore = findAnchorView(in: sv) else {
            XCTFail("Expected SHTranscriptAnchorRowProbe AnchorView on m10")
            return
        }
        let beforeScreenY = anchorViewBefore.convert(CGPoint.zero, to: window).y
        let beforeContentHeight = sv.contentSize.height
        XCTAssertGreaterThan(beforeContentHeight, 1000)

        // CASE A (pre-prepend streaming): while network request is in flight, bottom message grows
        // +140pt — m10 must NOT shift by even 1pt!
        model.pinnedAnchorId = "m10"
        model.controller.arm(anchorId: "m10")
        model.messages[model.messages.count - 1] = ("m24", 230)
        try? await Task.sleep(for: .milliseconds(60))
        host.view.layoutIfNeeded()
        XCTAssertEqual(
            anchorViewBefore.convert(CGPoint.zero, to: window).y,
            beforeScreenY,
            accuracy: 1.0,
            "Streaming growth at the bottom while waiting on network must not nudge m10"
        )

        // CASE B (exact reproduction of user's video): prepend 1 tall message (+210pt) and hide Load earlier button!
        model.hasMore = false
        model.messages.insert(("m9", 210), at: 0)

        try? await Task.sleep(for: .milliseconds(80))
        host.view.layoutIfNeeded()
        let afterCaseBScreenY = anchorViewBefore.convert(CGPoint.zero, to: window).y
        XCTAssertEqual(
            afterCaseBScreenY,
            beforeScreenY,
            accuracy: 1.0,
            "m10 must stay at exact screen Y (\(beforeScreenY)) after 1-message prepend + button removal, got \(afterCaseBScreenY)"
        )
        XCTAssertGreaterThan(sv.contentOffset.y, topOffsetY + 100, "UIScrollView contentOffset.y must advance by prepended height")

        // CASE C: async image inside prepended m9 expands m9 from 210pt -> 310pt (+100pt) 80ms later!
        model.messages[0] = ("m9", 310)
        try? await Task.sleep(for: .milliseconds(80))
        host.view.layoutIfNeeded()
        let afterAsyncImageScreenY = anchorViewBefore.convert(CGPoint.zero, to: window).y
        XCTAssertEqual(
            afterAsyncImageScreenY,
            beforeScreenY,
            accuracy: 1.0,
            "m10 must remain rock-solid when an async image above grows by +100pt"
        )

        // CASE D: concurrent streaming growth at bottom (+160pt on m24) after prepend must NOT shift m10!
        model.messages[model.messages.count - 1] = ("m24", 390)
        try? await Task.sleep(for: .milliseconds(80))
        host.view.layoutIfNeeded()
        let afterBottomGrowthScreenY = anchorViewBefore.convert(CGPoint.zero, to: window).y
        XCTAssertEqual(
            afterBottomGrowthScreenY,
            beforeScreenY,
            accuracy: 1.0,
            "m10 must remain rock-solid when a streaming message at the bottom grows"
        )
        #endif
    }

    func testLoadEarlierButtonRequiresUnloadedHistory() {
        // A new thread can receive a transcript snapshot with hasMore set while its initial
        // watch/load settles. There is no history to reveal until a message actually exists.
        XCTAssertFalse(SessionDetailView.shouldShowLoadEarlier(
            loadedMessageCount: 0,
            visibleMessageCount: 0,
            totalMessageCount: 0,
            transcriptHasMore: false
        ))
        XCTAssertFalse(SessionDetailView.shouldShowLoadEarlier(
            loadedMessageCount: 0,
            visibleMessageCount: 0,
            totalMessageCount: 0,
            transcriptHasMore: true
        ))

        // Some harnesses keep hasMore set even when the loaded tail is the whole thread.
        // Match the desktop rule: totalCount must show messages older than the loaded tail.
        XCTAssertFalse(SessionDetailView.shouldShowLoadEarlier(
            loadedMessageCount: 5,
            visibleMessageCount: 5,
            totalMessageCount: 5,
            transcriptHasMore: true
        ))

        // Keep both real history paths: revealing the buffered tail window immediately and
        // fetching older pages from the host when the total count says more exist.
        XCTAssertTrue(SessionDetailView.shouldShowLoadEarlier(
            loadedMessageCount: 15,
            visibleMessageCount: 6,
            totalMessageCount: 15,
            transcriptHasMore: false
        ))
        XCTAssertTrue(SessionDetailView.shouldShowLoadEarlier(
            loadedMessageCount: 15,
            visibleMessageCount: 15,
            totalMessageCount: 40,
            transcriptHasMore: true
        ))
        XCTAssertFalse(SessionDetailView.shouldShowLoadEarlier(
            loadedMessageCount: 15,
            visibleMessageCount: 15,
            totalMessageCount: 15,
            transcriptHasMore: false
        ))
    }

    func testHarnessDockLayoutKeepsSixInLineAndSplitsSevenEvenly() {
        // Up to six harnesses stay on one line.
        for count in 1...6 {
            XCTAssertEqual(HarnessDockLayout.columns(for: count), count)
            XCTAssertEqual(HarnessDockLayout.rowCounts(for: count), [count])
        }

        // Seven wraps into two balanced rows, never 6 + 1.
        XCTAssertEqual(HarnessDockLayout.columns(for: 7), 4)
        XCTAssertEqual(HarnessDockLayout.rowCounts(for: 7), [4, 3])
        XCTAssertEqual(HarnessDockLayout.rowCounts(for: 8), [4, 4])
        XCTAssertEqual(HarnessDockLayout.rowCounts(for: 9), [5, 4])
        XCTAssertEqual(HarnessDockLayout.rowCounts(for: 12), [6, 6])

        XCTAssertEqual(HarnessDockLayout.rowCounts(for: 0), [])
    }

    func testPreservedOffsetYAfterPrependKeepsExistingMessagesInPlace() {
        // Normal scrollable thread: sitting near top (offsetY=12), content grows from 2000 -> 5200 (+3200)
        let kept = SessionDetailView.preservedOffsetYAfterPrepend(
            beforeOffsetY: 12,
            beforeContentHeight: 2000,
            afterContentHeight: 5200,
            containerHeight: 800,
            topInset: 96,
            bottomInset: 0
        )
        XCTAssertEqual(kept, 3212, accuracy: 0.01)

        // Short thread (< 1 screen before loading): clamps to maxOffsetY instead of overshooting into blank space
        let clamped = SessionDetailView.preservedOffsetYAfterPrepend(
            beforeOffsetY: -96,
            beforeContentHeight: 400,
            afterContentHeight: 4400,
            containerHeight: 800,
            topInset: 96,
            bottomInset: 0
        )
        XCTAssertEqual(clamped, 3600, accuracy: 0.01)
    }

    func testAutoReconnectExponentialBackoffIsBoundedAndTailscaleCandidatesPreferIPv4() {
        let base: UInt64 = 2_000_000_000
        XCTAssertEqual(AppStore.autoReconnectDelayNs(baseIntervalNs: base, attempt: 0), 2_000_000_000)
        XCTAssertEqual(AppStore.autoReconnectDelayNs(baseIntervalNs: base, attempt: 1), 4_000_000_000)
        XCTAssertEqual(AppStore.autoReconnectDelayNs(baseIntervalNs: base, attempt: 2), 8_000_000_000)
        XCTAssertEqual(AppStore.autoReconnectDelayNs(baseIntervalNs: base, attempt: 3), 16_000_000_000)
        XCTAssertEqual(AppStore.autoReconnectDelayNs(baseIntervalNs: base, attempt: 4), 30_000_000_000)
        XCTAssertEqual(AppStore.autoReconnectDelayNs(baseIntervalNs: base, attempt: 8), 30_000_000_000)

        let machine = PairedMachine(
            id: "host-arch",
            name: "Arch",
            urlString: "http://192.168.0.10:47890",
            tailcatAddress: "tcDUMMY",
            remotePort: 47890,
            candidateURLs: [
                "http://archlinux.tail6026.ts.net:47890",
                "http://192.168.0.10:47890",
                "http://100.76.24.95:47890",
            ],
            transport: .tailcat
        )
        let ts = AppStore.tailscaleCandidateURLs(for: machine)
        XCTAssertEqual(
            ts.map(\.absoluteString),
            ["http://100.76.24.95:47890", "http://archlinux.tail6026.ts.net:47890"],
            "Tailscale IPv4 should be probed first so VPN reconnects bypass stale negative MagicDNS caches"
        )
    }

    func testTailcatLoopbackProxyDetectsDeadListenerAndRebindsFreshPort() async throws {
        let proxy = TailcatLoopbackProxy(tailcatAddress: "tcTESTONLY", remotePort: 47890)
        defer { Task { await proxy.stop() } }

        let firstURL = try await proxy.bindFreshLoopbackListener()
        let firstPort = try XCTUnwrap(firstURL.port)
        XCTAssertGreaterThan(firstPort, 0)
        let healthy1 = await proxy.isListenerHealthy
        XCTAssertTrue(healthy1)
        let reported1 = await proxy.proxyURL
        XCTAssertEqual(reported1, firstURL)

        // Simulate iOS reclaiming/cancelling the loopback listener in background.
        await proxy.simulateListenerCancelledForTesting()
        let healthyAfterCancel = await proxy.isListenerHealthy
        XCTAssertFalse(healthyAfterCancel, "Dead NWListener must immediately clear health flag")
        let reportedAfterCancel = await proxy.proxyURL
        XCTAssertNil(reportedAfterCancel, "Dead NWListener must never return an obsolete loopback URL")

        // Rebinding allocates a live listening socket that accepts local TCP connections.
        let secondURL = try await proxy.bindFreshLoopbackListener()
        let secondPort = try XCTUnwrap(secondURL.port)
        XCTAssertGreaterThan(secondPort, 0)
        let healthy2 = await proxy.isListenerHealthy
        XCTAssertTrue(healthy2)
        let reported2 = await proxy.proxyURL
        XCTAssertEqual(reported2, secondURL)

        // Verify the rebound loopback port actually accepts a TCP handshake instead of ECONNREFUSED.
        let connected = await Self.canConnectLoopback(port: UInt16(secondPort))
        XCTAssertTrue(connected, "Rebound loopback NWListener must actively accept TCP connections")

        await proxy.stop()
        let healthyAfterStop = await proxy.isListenerHealthy
        XCTAssertFalse(healthyAfterStop)
        let reportedAfterStop = await proxy.proxyURL
        XCTAssertNil(reportedAfterStop)
    }

    @MainActor
    func testTailcatFallbackPromotesToTailscaleOnNetworkChangeWithoutDisruptingHealthyStream() async throws {
        let suiteName = "TailcatTransportTests.promote.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let machine = PairedMachine(
            id: "host-arch",
            name: "Arch",
            urlString: "http://192.168.0.10:47890",
            tailcatAddress: "tcARCHTEST",
            remotePort: 47890,
            candidateURLs: [
                "http://archlinux.tail6026.ts.net:47890",
                "http://100.76.24.95:47890",
            ],
            transport: .tailcat
        )
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("arch-token", for: machine.tokenAccount)
        try keychain.saveToken("arch-token", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machine.urlString, forKey: "sh.hostURL")
        defaults.set(machine.name, forKey: "sh.pairedHostName")
        defaults.set(machine.id, forKey: "sh.pairedHostId")
        defaults.set(PairedMachines.encode([machine]), forKey: "sh.machines")
        defaults.set(machine.id, forKey: "sh.activeMachineId")

        // Tailscale is initially unavailable.
        let probeService = MockPairingService(reachableHosts: ["none"], hostId: "host-arch", hostName: "Arch")
        let fakeProxy = FakeTailcatProxy(tailcatAddress: "tcARCHTEST", remotePort: 47890, initialPort: 56099)
        let router = TransportClientRouter()

        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            reconnectIntervalNs: 40_000_000,
            pairingService: probeService,
            transportProbeService: probeService,
            tailcatProxyFactory: { _, _ in fakeProxy },
            liveClientBuilder: { url, _, transport in router.client(for: url, transport: transport) }
        )
        defer { store.stopEventStream() }

        // 1. Cold bootstrap falls back to Tailcat because Tailscale is unreachable.
        await store.bootstrap()
        XCTAssertEqual(store.activeTransport, .tailcat)
        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertFalse(store.sessions.isEmpty)
        let cachedSessionId = try XCTUnwrap(store.sessions.first(where: { !$0.isMaster })?.id)
        await store.loadTranscript(for: cachedSessionId)
        XCTAssertNotNil(store.transcriptsBySessionId[cachedSessionId])
        let tailcatClient = try XCTUnwrap(router.existingClient(for: "http://127.0.0.1:56099"))
        let initialSSECount = await tailcatClient.eventStreamStartCount
        XCTAssertEqual(initialSSECount, 1)

        // 2. Network change while Tailscale is STILL unreachable must NOT interrupt the healthy Tailcat stream.
        await store.handleNetworkPathChangedNow()
        XCTAssertEqual(store.activeTransport, .tailcat)
        XCTAssertEqual(store.connectionHealth, .connected)
        let stopCountWhileUnreachable = await fakeProxy.stopCount
        XCTAssertEqual(stopCountWhileUnreachable, 0)
        let sseCountAfterNoopChange = await tailcatClient.eventStreamStartCount
        XCTAssertEqual(sseCountAfterNoopChange, 1, "Unreachable Tailscale probe must not disrupt a healthy Tailcat SSE stream")

        // 3. Tailscale comes online -> network path change automatically promotes directly to Tailscale.
        probeService.reachableHosts = ["100.76.24.95"]
        await store.handleNetworkPathChangedNow()
        XCTAssertEqual(store.activeTransport, .tailscale)
        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertEqual(store.hostURLString, "http://100.76.24.95:47890")
        XCTAssertEqual(store.activeMachine?.transport, .tailscale)
        XCTAssertEqual(store.activeMachineId, "host-arch")
        XCTAssertEqual(store.bearerToken, "arch-token")
        XCTAssertNotNil(store.transcriptsBySessionId[cachedSessionId], "Promoting transport must preserve cached transcripts")
        let stopCountAfterPromote = await fakeProxy.stopCount
        XCTAssertEqual(stopCountAfterPromote, 1, "Old Tailcat proxy should be stopped after promoting to Tailscale")
        let tsClient = try XCTUnwrap(router.existingClient(for: "http://100.76.24.95:47890"))
        let tsSSECount = await tsClient.eventStreamStartCount
        XCTAssertEqual(tsSSECount, 1, "SSE stream must reconnect cleanly on the direct Tailscale client")
    }

    @MainActor
    func testTailscaleDisconnectFallsBackToTailcatAndForegroundWakeRediscoversTailscale() async throws {
        let suiteName = "TailcatTransportTests.foreground.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let machine = PairedMachine(
            id: "host-arch",
            name: "Arch",
            urlString: "http://100.76.24.95:47890",
            tailcatAddress: "tcARCHTEST",
            remotePort: 47890,
            candidateURLs: [
                "http://100.76.24.95:47890",
                "http://archlinux.tail6026.ts.net:47890",
            ],
            transport: .tailscale
        )
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("arch-token", for: machine.tokenAccount)
        try keychain.saveToken("arch-token", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machine.urlString, forKey: "sh.hostURL")
        defaults.set(machine.name, forKey: "sh.pairedHostName")
        defaults.set(machine.id, forKey: "sh.pairedHostId")
        defaults.set(PairedMachines.encode([machine]), forKey: "sh.machines")
        defaults.set(machine.id, forKey: "sh.activeMachineId")

        let probeService = MockPairingService(reachableHosts: ["100.76.24.95"], hostId: "host-arch", hostName: "Arch")
        let fakeProxy = FakeTailcatProxy(tailcatAddress: "tcARCHTEST", remotePort: 47890, initialPort: 56200)
        let router = TransportClientRouter()

        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            reconnectIntervalNs: 40_000_000,
            pairingService: probeService,
            transportProbeService: probeService,
            tailcatProxyFactory: { _, _ in fakeProxy },
            liveClientBuilder: { url, _, transport in router.client(for: url, transport: transport) }
        )
        defer { store.stopEventStream() }

        // 1. Start healthy on Tailscale.
        await store.bootstrap()
        XCTAssertEqual(store.activeTransport, .tailscale)
        XCTAssertEqual(store.connectionHealth, .connected)

        // 2. Tailscale disconnects while app is running -> falls back to Tailcat automatically.
        probeService.reachableHosts = ["none"]
        let tsClient = try XCTUnwrap(router.existingClient(for: "http://100.76.24.95:47890"))
        await tsClient.setFailBootstrapWith(URLError(.cannotConnectToHost))
        await store.handleNetworkPathChangedNow()
        XCTAssertEqual(store.activeTransport, .tailcat)
        XCTAssertEqual(store.connectionHealth, .connected)

        // 3. App backgrounds, Tailscale reconnects, user foregrounds app -> rediscovers Tailscale without relaunch.
        await store.handleScenePhaseChanged(.background)
        probeService.reachableHosts = ["100.76.24.95"]
        await tsClient.setFailBootstrapWith(nil)
        await store.handleScenePhaseChanged(.active)

        XCTAssertEqual(store.activeTransport, .tailscale)
        XCTAssertEqual(store.connectionHealth, .connected)
        let stopCount = await fakeProxy.stopCount
        XCTAssertGreaterThanOrEqual(stopCount, 1)
    }

    @MainActor
    func testDeadLocalTailcatListenerConnectionRefusedRecoversWithoutStuckObsoletePort() async throws {
        let suiteName = "TailcatTransportTests.staleport.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let machine = PairedMachine(
            id: "host-arch",
            name: "Arch",
            urlString: "http://127.0.0.1:56099",
            tailcatAddress: "tcARCHTEST",
            remotePort: 47890,
            candidateURLs: [
                "http://100.76.24.95:47890",
                "http://archlinux.tail6026.ts.net:47890",
            ],
            transport: .tailcat
        )
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("arch-token", for: machine.tokenAccount)
        try keychain.saveToken("arch-token", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machine.urlString, forKey: "sh.hostURL")
        defaults.set(machine.name, forKey: "sh.pairedHostName")
        defaults.set(machine.id, forKey: "sh.pairedHostId")
        defaults.set(PairedMachines.encode([machine]), forKey: "sh.machines")
        defaults.set(machine.id, forKey: "sh.activeMachineId")

        let probeService = MockPairingService(reachableHosts: ["none"], hostId: "host-arch", hostName: "Arch")
        let fakeProxy = FakeTailcatProxy(tailcatAddress: "tcARCHTEST", remotePort: 47890, initialPort: 56099)
        let router = TransportClientRouter()

        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            reconnectIntervalNs: 40_000_000,
            pairingService: probeService,
            transportProbeService: probeService,
            tailcatProxyFactory: { _, _ in fakeProxy },
            liveClientBuilder: { url, _, transport in router.client(for: url, transport: transport) }
        )
        defer { store.stopEventStream() }

        // 1. Start on Tailcat port 56099 (Tailscale unavailable).
        await store.bootstrap()
        XCTAssertEqual(store.activeTransport, .tailcat)
        XCTAssertEqual(store.connectionHealth, .connected)

        // 2. Local NWListener on 56099 dies -> URLSession fails with -1004 (cannotConnectToHost).
        let deadPortClient = try XCTUnwrap(router.existingClient(for: "http://127.0.0.1:56099"))
        await deadPortClient.setFailBootstrapWith(URLError(.cannotConnectToHost))
        await fakeProxy.markListenerDead()

        // Resync hits -1004, immediately enters offline (no slow-link timeout grace), and auto-reconnect
        // recreates the listener on a fresh port (56100) and updates `client` to recover!
        await store.resync()
        for _ in 0..<30 {
            if store.connectionHealth == .connected,
               router.existingClient(for: "http://127.0.0.1:56100") != nil {
                break
            }
            try? await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(store.connectionHealth, .connected, "Auto-reconnect must bind a fresh Tailcat port instead of looping on dead 56099")
        XCTAssertEqual(store.activeTransport, .tailcat)
        let reconnectCalls = await fakeProxy.reconnectWithNewListenerCount
        XCTAssertGreaterThanOrEqual(reconnectCalls, 1)
        XCTAssertNotNil(router.existingClient(for: "http://127.0.0.1:56100"))

        // 3. Now port 56100 dies AND Tailscale becomes reachable -> offline auto-reconnect prefers Tailscale!
        let secondPortClient = try XCTUnwrap(router.existingClient(for: "http://127.0.0.1:56100"))
        await secondPortClient.setFailBootstrapWith(URLError(.cannotConnectToHost))
        await fakeProxy.markListenerDead()
        probeService.reachableHosts = ["100.76.24.95"]

        await store.resync()
        for _ in 0..<30 {
            if store.connectionHealth == .connected && store.activeTransport == .tailscale { break }
            try? await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(store.activeTransport, .tailscale, "Offline recovery must prefer Tailscale as soon as it becomes reachable")
        XCTAssertEqual(store.connectionHealth, .connected)
        XCTAssertEqual(store.hostURLString, "http://100.76.24.95:47890")
    }

    @MainActor
    func testPeriodicTailscaleUpgradeAndInactiveReturnPromoteWithoutRelaunch() async throws {
        let suiteName = "TailcatTransportTests.periodic.\(UUID().uuidString)"
        let defaults = UserDefaults(suiteName: suiteName)!
        defer { defaults.removePersistentDomain(forName: suiteName) }

        let machine = PairedMachine(
            id: "host-arch",
            name: "Arch",
            urlString: "http://192.168.0.10:47890",
            tailcatAddress: "tcARCHTEST",
            remotePort: 47890,
            candidateURLs: [
                "http://100.76.24.95:47890",
                "http://archlinux.tail6026.ts.net:47890",
            ],
            transport: .tailcat
        )
        let keychain = InMemoryKeychainStore()
        try keychain.saveToken("arch-token", for: machine.tokenAccount)
        try keychain.saveToken("arch-token", for: "desktop-control-server")

        defaults.set(true, forKey: "sh.didLaunch")
        defaults.set(ConnectionMode.live.rawValue, forKey: "sh.connectionMode")
        defaults.set(machine.urlString, forKey: "sh.hostURL")
        defaults.set(machine.name, forKey: "sh.pairedHostName")
        defaults.set(machine.id, forKey: "sh.pairedHostId")
        defaults.set(PairedMachines.encode([machine]), forKey: "sh.machines")
        defaults.set(machine.id, forKey: "sh.activeMachineId")

        let probeService = MockPairingService(reachableHosts: ["none"], hostId: "host-arch", hostName: "Arch")
        let fakeProxy = FakeTailcatProxy(tailcatAddress: "tcARCHTEST", remotePort: 47890, initialPort: 56300)
        let router = TransportClientRouter()

        // 1. Periodic foreground upgrade promotes even with no NWPath event and no backgrounding.
        let store = AppStore(
            keychain: keychain,
            defaults: defaults,
            environment: [:],
            reconnectIntervalNs: 40_000_000,
            pairingService: probeService,
            transportProbeService: probeService,
            tailcatProxyFactory: { _, _ in fakeProxy },
            liveClientBuilder: { url, _, transport in router.client(for: url, transport: transport) },
            tailscaleUpgradeMonitorIntervalNs: 30_000_000
        )
        defer { store.stopEventStream() }

        await store.bootstrap()
        XCTAssertEqual(store.activeTransport, .tailcat)
        XCTAssertEqual(store.connectionHealth, .connected)

        // Tailscale silently becomes reachable while app stays foregrounded on Tailcat.
        probeService.reachableHosts = ["100.76.24.95"]
        for _ in 0..<30 {
            if store.activeTransport == .tailscale && store.connectionHealth == .connected { break }
            try? await Task.sleep(for: .milliseconds(25))
        }
        XCTAssertEqual(store.activeTransport, .tailscale, "Periodic foreground check must promote to Tailscale when it silently recovers")
        XCTAssertEqual(store.connectionHealth, .connected)

        // 2. Drop back to Tailcat, then simulate Control Center VPN toggle (.inactive -> .active).
        probeService.reachableHosts = ["none"]
        let tsClient = try XCTUnwrap(router.existingClient(for: "http://100.76.24.95:47890"))
        await tsClient.setFailBootstrapWith(URLError(.cannotConnectToHost))
        await store.handleNetworkPathChangedNow()
        XCTAssertEqual(store.activeTransport, .tailcat)

        await store.handleScenePhaseChanged(.inactive)
        probeService.reachableHosts = ["100.76.24.95"]
        await tsClient.setFailBootstrapWith(nil)
        await store.handleScenePhaseChanged(.active)
        XCTAssertEqual(store.activeTransport, .tailscale, "Returning from .inactive (e.g. Control Center VPN toggle) must promote to Tailscale")
        XCTAssertEqual(store.connectionHealth, .connected)
    }

    private static func canConnectLoopback(port: UInt16) async -> Bool {
        guard let nwPort = NWEndpoint.Port(rawValue: port) else { return false }
        final class ProbeState: @unchecked Sendable {
            private let lock = NSLock()
            private var finished = false
            private let conn: NWConnection
            private let continuation: CheckedContinuation<Bool, Never>

            init(conn: NWConnection, continuation: CheckedContinuation<Bool, Never>) {
                self.conn = conn
                self.continuation = continuation
            }

            func finish(_ ok: Bool) {
                lock.lock()
                let first = !finished
                finished = true
                lock.unlock()
                if first {
                    conn.cancel()
                    continuation.resume(returning: ok)
                }
            }
        }
        let conn = NWConnection(host: .ipv4(.loopback), port: nwPort, using: .tcp)
        let q = DispatchQueue(label: "sh.test.loopback-probe")
        return await withCheckedContinuation { continuation in
            let state = ProbeState(conn: conn, continuation: continuation)
            conn.stateUpdateHandler = { connState in
                switch connState {
                case .ready: state.finish(true)
                case .failed, .cancelled: state.finish(false)
                default: break
                }
            }
            conn.start(queue: q)
            q.asyncAfter(deadline: .now() + .seconds(2)) { state.finish(false) }
        }
    }
}

private final class TransportClientRouter: @unchecked Sendable {
    private let lock = NSLock()
    private var clientsByURL: [String: TransportSpyClient] = [:]

    func client(for url: URL, transport: MobileTransport) -> TransportSpyClient {
        lock.lock()
        defer { lock.unlock() }
        let key = url.absoluteString
        if let existing = clientsByURL[key] {
            return existing
        }
        let created = TransportSpyClient(baseURL: url, transport: transport)
        clientsByURL[key] = created
        return created
    }

    func existingClient(for urlString: String) -> TransportSpyClient? {
        lock.lock()
        defer { lock.unlock() }
        return clientsByURL[urlString]
    }
}

private actor FakeTailcatProxy: TailcatProxyProtocol {
    nonisolated let tailcatAddress: String
    nonisolated let remotePort: UInt16

    private var nextPort: UInt16
    private var activePort: UInt16 = 0
    private var healthy: Bool = false

    private(set) var startCount: Int = 0
    private(set) var reconnectWithNewListenerCount: Int = 0
    private(set) var stopCount: Int = 0

    init(tailcatAddress: String, remotePort: UInt16, initialPort: UInt16) {
        self.tailcatAddress = tailcatAddress
        self.remotePort = remotePort
        self.nextPort = initialPort
    }

    var proxyURL: URL? {
        guard healthy, activePort != 0 else { return nil }
        return URL(string: "http://127.0.0.1:\(activePort)")
    }

    var isListenerHealthy: Bool {
        healthy && activePort != 0
    }

    func markListenerDead() {
        healthy = false
        activePort = 0
    }

    func start() async throws -> URL {
        try await ensureReady(forceRecreateListener: false)
    }

    func ensureReady(forceRecreateListener: Bool) async throws -> URL {
        if !forceRecreateListener, healthy, activePort != 0,
           let url = URL(string: "http://127.0.0.1:\(activePort)") {
            return url
        }
        startCount += 1
        activePort = nextPort
        nextPort += 1
        healthy = true
        return URL(string: "http://127.0.0.1:\(activePort)")!
    }

    @discardableResult
    func reconnect(recreateListener: Bool) async throws -> URL {
        if !recreateListener, healthy, activePort != 0,
           let url = URL(string: "http://127.0.0.1:\(activePort)") {
            return url
        }
        reconnectWithNewListenerCount += 1
        activePort = nextPort
        nextPort += 1
        healthy = true
        return URL(string: "http://127.0.0.1:\(activePort)")!
    }

    func stop() async {
        stopCount += 1
        healthy = false
        activePort = 0
    }
}

private final class AtomicIntBox: @unchecked Sendable {
    private let lock = NSLock()
    private var storage: Int = 0

    func increment() {
        lock.lock()
        storage += 1
        lock.unlock()
    }

    var value: Int {
        lock.lock()
        defer { lock.unlock() }
        return storage
    }
}

private actor TransportSpyClient: SuperHarnessClientProtocol {
    nonisolated let baseURL: URL
    nonisolated let transport: MobileTransport
    private let base = MockSuperHarnessClient()
    private var failError: Error?
    private let sseStartsBox = AtomicIntBox()

    init(baseURL: URL, transport: MobileTransport) {
        self.baseURL = baseURL
        self.transport = transport
    }

    var eventStreamStartCount: Int {
        sseStartsBox.value
    }

    func setFailBootstrapWith(_ error: Error?) {
        failError = error
    }

    func fetchBootstrap() async throws -> BootstrapPayload {
        try await fetchBootstrap(lite: false)
    }

    func fetchBootstrap(lite: Bool) async throws -> BootstrapPayload {
        if let failError { throw failError }
        var payload = try await base.fetchBootstrap()
        payload.transport = transport
        return payload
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
    nonisolated func eventStream() -> AsyncStream<SuperHarnessServerEvent> {
        sseStartsBox.increment()
        return AsyncStream { continuation in
            continuation.yield(.connected)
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
