import Foundation
import OSLog

/// Lightweight DEBUG-only performance logger using `Logger` and `OSSignposter`
/// (`subsystem: "com.lxe.superharness", category: "perf"`). Compiles to no-ops in Release builds.
@MainActor
public enum PerfLogger {
    #if DEBUG
    private static let logger = Logger(subsystem: "com.lxe.superharness", category: "perf")
    private static let signposter = OSSignposter(logger: logger)

    private static var lastSendAtBySessionId: [String: CFAbsoluteTime] = [:]
    private static var loggedFirstAssistantForSend: Set<String> = []
    private static var micTapAt: CFAbsoluteTime?
    private static var stopTapAt: CFAbsoluteTime?
    #endif

    public static func markSendTapped(sessionId: String) {
        #if DEBUG
        lastSendAtBySessionId[sessionId] = CFAbsoluteTimeGetCurrent()
        loggedFirstAssistantForSend.remove(sessionId)
        signposter.emitEvent("send_tapped", "\(sessionId, privacy: .public)")
        logger.debug("PERF mark=send_tapped session=\(sessionId, privacy: .public)")
        #endif
    }

    public static func markPendingBubbleRendered(sessionId: String, messageId: String) {
        #if DEBUG
        let elapsedMs = elapsedSinceSendMs(sessionId: sessionId)
        signposter.emitEvent("pending_bubble_rendered", "\(messageId, privacy: .public) elapsed_ms=\(elapsedMs)")
        logger.debug("PERF mark=pending_bubble_rendered session=\(sessionId, privacy: .public) id=\(messageId, privacy: .public) elapsed_ms=\(elapsedMs)")
        #endif
    }

    public static func markFirstTranscriptPushWithUserMessage(sessionId: String, pendingId: String) {
        #if DEBUG
        let elapsedMs = elapsedSinceSendMs(sessionId: sessionId)
        signposter.emitEvent("first_transcript_user_message", "\(pendingId, privacy: .public) elapsed_ms=\(elapsedMs)")
        logger.debug("PERF mark=first_transcript_user_message session=\(sessionId, privacy: .public) pending=\(pendingId, privacy: .public) elapsed_ms=\(elapsedMs)")
        #endif
    }

    public static func markFirstAssistantContentIfNeeded(sessionId: String) {
        #if DEBUG
        guard lastSendAtBySessionId[sessionId] != nil,
              !loggedFirstAssistantForSend.contains(sessionId) else {
            return
        }
        loggedFirstAssistantForSend.insert(sessionId)
        let elapsedMs = elapsedSinceSendMs(sessionId: sessionId)
        signposter.emitEvent("first_assistant_content", "\(sessionId, privacy: .public) elapsed_ms=\(elapsedMs)")
        logger.debug("PERF mark=first_assistant_content session=\(sessionId, privacy: .public) elapsed_ms=\(elapsedMs)")
        #endif
    }

    public static func markMicTapped() {
        #if DEBUG
        micTapAt = CFAbsoluteTimeGetCurrent()
        signposter.emitEvent("mic_tapped")
        logger.debug("PERF mark=mic_tapped")
        #endif
    }

    public static func markRecordingStarted() {
        #if DEBUG
        let elapsedMs = micTapAt.map { Int(((CFAbsoluteTimeGetCurrent() - $0) * 1000.0).rounded()) } ?? 0
        signposter.emitEvent("recording_started", "elapsed_ms=\(elapsedMs)")
        logger.debug("PERF mark=recording_started elapsed_ms=\(elapsedMs)")
        #endif
    }

    public static func markStopTapped() {
        #if DEBUG
        stopTapAt = CFAbsoluteTimeGetCurrent()
        signposter.emitEvent("stop_tapped")
        logger.debug("PERF mark=stop_tapped")
        #endif
    }

    public static func markTranscriptionReturned(charCount: Int) {
        #if DEBUG
        let elapsedMs = stopTapAt.map { Int(((CFAbsoluteTimeGetCurrent() - $0) * 1000.0).rounded()) } ?? 0
        signposter.emitEvent("transcription_returned", "elapsed_ms=\(elapsedMs) chars=\(charCount)")
        logger.debug("PERF mark=transcription_returned elapsed_ms=\(elapsedMs) chars=\(charCount)")
        #endif
    }

    #if DEBUG
    private static func elapsedSinceSendMs(sessionId: String) -> Int {
        guard let start = lastSendAtBySessionId[sessionId] else { return 0 }
        return max(0, Int(((CFAbsoluteTimeGetCurrent() - start) * 1000.0).rounded()))
    }
    #endif
}

/// Compact mobile sync telemetry rollup posted periodically to `POST /api/metrics/client`
/// (Release-safe, bounded memory, silently ignored by older desktops that return 404).
public struct ClientSyncMetricsPayload: Codable, Sendable, Equatable {
    public var clientId: String
    public var appVersion: String?
    public var transport: String
    public var restCount: Int
    public var restP50Ms: Double
    public var restP95Ms: Double
    public var decodeP50Ms: Double
    public var decodeP95Ms: Double
    public var sseFrames: Int
    public var sseChunks: Int
    public var sseBytes: Int
    public var sseReconnects: Int
    public var deltaApplied: Int
    public var deltaFallback: Int

    public init(
        clientId: String,
        appVersion: String? = nil,
        transport: String,
        restCount: Int,
        restP50Ms: Double,
        restP95Ms: Double,
        decodeP50Ms: Double,
        decodeP95Ms: Double,
        sseFrames: Int,
        sseChunks: Int,
        sseBytes: Int,
        sseReconnects: Int,
        deltaApplied: Int,
        deltaFallback: Int
    ) {
        self.clientId = clientId
        self.appVersion = appVersion
        self.transport = transport
        self.restCount = restCount
        self.restP50Ms = restP50Ms
        self.restP95Ms = restP95Ms
        self.decodeP50Ms = decodeP50Ms
        self.decodeP95Ms = decodeP95Ms
        self.sseFrames = sseFrames
        self.sseChunks = sseChunks
        self.sseBytes = sseBytes
        self.sseReconnects = sseReconnects
        self.deltaApplied = deltaApplied
        self.deltaFallback = deltaFallback
    }
}

/// Thread-safe, Release-safe rolling collector for iOS mobile sync performance metrics.
public final class SyncMetricsRecorder: @unchecked Sendable {
    public static let shared = SyncMetricsRecorder()

    private static let maxSamples = 120
    private let lock = NSLock()
    private var restCount = 0
    private var restRttSamples: [Double] = []
    private var restRttCursor = 0
    private var decodeSamples: [Double] = []
    private var decodeCursor = 0
    private var sseFrames = 0
    private var sseChunks = 0
    private var sseBytes = 0
    private var sseReconnects = 0
    private var deltaApplied = 0
    private var deltaFallback = 0
    private var lastFlushAt: CFAbsoluteTime = 0
    private var lastFlushActivityCount = 0

    public init() {}

    public func recordRest(rttMs: Double, decodeMs: Double) {
        lock.lock()
        defer { lock.unlock() }
        restCount += 1
        appendSample(max(0, rttMs), into: &restRttSamples, cursor: &restRttCursor)
        appendSample(max(0, decodeMs), into: &decodeSamples, cursor: &decodeCursor)
    }

    public func recordDecode(decodeMs: Double) {
        lock.lock()
        defer { lock.unlock() }
        appendSample(max(0, decodeMs), into: &decodeSamples, cursor: &decodeCursor)
    }

    public func recordSseChunk(bytes: Int, frames: Int) {
        lock.lock()
        defer { lock.unlock() }
        sseChunks += 1
        sseBytes += max(0, bytes)
        sseFrames += max(0, frames)
    }

    public func recordSseReconnect() {
        lock.lock()
        defer { lock.unlock() }
        sseReconnects += 1
    }

    public func recordDeltaApplied() {
        lock.lock()
        defer { lock.unlock() }
        deltaApplied += 1
    }

    public func recordDeltaFallback() {
        lock.lock()
        defer { lock.unlock() }
        deltaFallback += 1
    }

    /// Returns a snapshot and reserves the flush slot when enough time and new activity have elapsed.
    public func claimSnapshotIfDue(
        clientId: String,
        transport: String,
        appVersion: String? = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String,
        minIntervalSeconds: TimeInterval = 60
    ) -> ClientSyncMetricsPayload? {
        lock.lock()
        defer { lock.unlock() }
        let activity = restCount + sseFrames + deltaApplied + deltaFallback
        guard activity > lastFlushActivityCount else { return nil }
        let now = CFAbsoluteTimeGetCurrent()
        if lastFlushAt > 0, now - lastFlushAt < minIntervalSeconds {
            return nil
        }
        lastFlushAt = now
        lastFlushActivityCount = activity
        return buildSnapshotLocked(clientId: clientId, transport: transport, appVersion: appVersion)
    }

    public func snapshot(
        clientId: String,
        transport: String,
        appVersion: String? = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
    ) -> ClientSyncMetricsPayload {
        lock.lock()
        defer { lock.unlock() }
        return buildSnapshotLocked(clientId: clientId, transport: transport, appVersion: appVersion)
    }

    public func reset() {
        lock.lock()
        defer { lock.unlock() }
        restCount = 0
        restRttSamples.removeAll(keepingCapacity: false)
        restRttCursor = 0
        decodeSamples.removeAll(keepingCapacity: false)
        decodeCursor = 0
        sseFrames = 0
        sseChunks = 0
        sseBytes = 0
        sseReconnects = 0
        deltaApplied = 0
        deltaFallback = 0
        lastFlushAt = 0
        lastFlushActivityCount = 0
    }

    private func buildSnapshotLocked(
        clientId: String,
        transport: String,
        appVersion: String?
    ) -> ClientSyncMetricsPayload {
        ClientSyncMetricsPayload(
            clientId: clientId,
            appVersion: appVersion,
            transport: transport,
            restCount: restCount,
            restP50Ms: Self.percentile(restRttSamples, 50),
            restP95Ms: Self.percentile(restRttSamples, 95),
            decodeP50Ms: Self.percentile(decodeSamples, 50),
            decodeP95Ms: Self.percentile(decodeSamples, 95),
            sseFrames: sseFrames,
            sseChunks: sseChunks,
            sseBytes: sseBytes,
            sseReconnects: sseReconnects,
            deltaApplied: deltaApplied,
            deltaFallback: deltaFallback
        )
    }

    private func appendSample(_ value: Double, into buf: inout [Double], cursor: inout Int) {
        if buf.count < Self.maxSamples {
            buf.append(value)
        } else {
            buf[cursor] = value
            cursor = (cursor + 1) % Self.maxSamples
        }
    }

    private static func percentile(_ samples: [Double], _ pct: Double) -> Double {
        guard !samples.isEmpty else { return 0 }
        let sorted = samples.sorted()
        let rank = Int(ceil((pct / 100.0) * Double(sorted.count))) - 1
        let idx = min(sorted.count - 1, max(0, rank))
        return (sorted[idx] * 10.0).rounded() / 10.0
    }
}
