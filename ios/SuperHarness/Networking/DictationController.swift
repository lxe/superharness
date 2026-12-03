import AVFoundation
import Foundation
import Observation
#if canImport(UIKit)
import UIKit
#endif

private struct UncheckedRecorderBox: @unchecked Sendable {
    let recorder: AVAudioRecorder
}

private final class LiveCaptureBox: @unchecked Sendable {
    let engine: AVAudioEngine
    let encoder: LiveADTSAACEncoder
    private let lock = NSLock()
    private var batchedADTS = Data()
    private var stopped = false

    init(engine: AVAudioEngine, encoder: LiveADTSAACEncoder) {
        self.engine = engine
        self.encoder = encoder
    }

    func appendAndTakeBatchIfReady(_ encoded: Data, threshold: Int = 700) -> Data? {
        guard !encoded.isEmpty else { return nil }
        lock.lock()
        defer { lock.unlock() }
        guard !stopped else { return nil }
        batchedADTS.append(encoded)
        guard batchedADTS.count >= threshold else { return nil }
        let out = batchedADTS
        batchedADTS = Data()
        return out
    }

    func finishAndDrain() -> Data {
        lock.lock()
        defer { lock.unlock() }
        stopped = true
        var out = batchedADTS
        batchedADTS = Data()
        out.append(encoder.flush())
        return out
    }
}

/// Real-time PCM -> 16 kHz mono 24 kbps ADTS AAC encoder for live streaming voice dictation.
/// Each 1024-sample frame (64 ms of speech) produces a self-contained ~192-byte ADTS packet
/// that can be streamed immediately over HTTP/1.1 chunked transfer while the user speaks.
public final class LiveADTSAACEncoder: @unchecked Sendable {
    public static let targetSampleRate: Double = 16_000
    public static let targetBitRate: Int = 24_000
    public static let aacFrameSamples: Int = 1024

    private let pcm16kFormat: AVAudioFormat
    private let aacFormat: AVAudioFormat
    private let resampler: AVAudioConverter?
    private let aacConverter: AVAudioConverter
    private let maxPacketSize: Int
    private var pendingSamples: [Float] = []

    /// Builds a standard 7-byte ISO/IEC 13818-7 ADTS header for one raw AAC-LC frame.
    public static func adtsHeader(payloadLength: Int, sampleRate: Int = 16_000, channels: Int = 1) -> Data {
        let frameLength = 7 + max(0, payloadLength)
        let profileMinus1 = 1 // AAC-LC (object type 2 -> profile field 1)
        let freqIdx: Int
        switch sampleRate {
        case 96_000: freqIdx = 0
        case 88_200: freqIdx = 1
        case 64_000: freqIdx = 2
        case 48_000: freqIdx = 3
        case 44_100: freqIdx = 4
        case 32_000: freqIdx = 5
        case 24_000: freqIdx = 6
        case 22_050: freqIdx = 7
        case 16_000: freqIdx = 8
        case 12_000: freqIdx = 9
        case 11_025: freqIdx = 10
        case 8_000:  freqIdx = 11
        default:     freqIdx = 8
        }
        let chanCfg = max(1, min(7, channels))
        var bytes = [UInt8](repeating: 0, count: 7)
        bytes[0] = 0xFF
        bytes[1] = 0xF1 // syncword (4b) + MPEG-4 (0) + layer (00) + no CRC (1)
        bytes[2] = UInt8(((profileMinus1 & 0x03) << 6) | ((freqIdx & 0x0F) << 2) | ((chanCfg >> 2) & 0x01))
        bytes[3] = UInt8(((chanCfg & 0x03) << 6) | ((frameLength >> 11) & 0x03))
        bytes[4] = UInt8((frameLength >> 3) & 0xFF)
        bytes[5] = UInt8(((frameLength & 0x07) << 5) | 0x1F)
        bytes[6] = 0xFC
        return Data(bytes)
    }

    /// Computes instantaneous RMS power in dBFS from a Float32 PCM buffer for the live level bars.
    public static func rmsDecibels(from buffer: AVAudioPCMBuffer) -> Float {
        let frameCount = Int(buffer.frameLength)
        guard frameCount > 0, let channelData = buffer.floatChannelData else { return -160 }
        let samples = channelData[0]
        var sumSq: Float = 0
        for i in 0..<frameCount {
            let s = samples[i]
            sumSq += s * s
        }
        let rms = sqrt(sumSq / Float(frameCount))
        guard rms > 1e-6 else { return -120 }
        return 20.0 * log10(rms)
    }

    public init?(inputFormat: AVAudioFormat) {
        guard inputFormat.sampleRate >= 8_000, inputFormat.channelCount >= 1 else { return nil }
        guard let pcm16k = AVAudioFormat(
            commonFormat: .pcmFormatFloat32,
            sampleRate: Self.targetSampleRate,
            channels: 1,
            interleaved: false
        ) else { return nil }
        let aacSettings: [String: Any] = [
            AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
            AVSampleRateKey: Self.targetSampleRate,
            AVNumberOfChannelsKey: 1,
            AVEncoderBitRateKey: Self.targetBitRate,
        ]
        guard let aacFmt = AVAudioFormat(settings: aacSettings),
              let aacConv = AVAudioConverter(from: pcm16k, to: aacFmt) else { return nil }
        aacConv.bitRate = Self.targetBitRate

        let needsResample = inputFormat.sampleRate != Self.targetSampleRate
            || inputFormat.channelCount != 1
            || inputFormat.commonFormat != .pcmFormatFloat32
            || inputFormat.isInterleaved
        let resamplerConv: AVAudioConverter?
        if needsResample {
            guard let conv = AVAudioConverter(from: inputFormat, to: pcm16k) else { return nil }
            resamplerConv = conv
        } else {
            resamplerConv = nil
        }

        self.pcm16kFormat = pcm16k
        self.aacFormat = aacFmt
        self.resampler = resamplerConv
        self.aacConverter = aacConv
        self.maxPacketSize = max(512, Int(aacConv.maximumOutputPacketSize))
        self.pendingSamples.reserveCapacity(4096)
    }

    /// Resamples and encodes any complete 1024-sample AAC frames from `inputBuffer` into ADTS packets.
    public func encode(_ inputBuffer: AVAudioPCMBuffer) -> Data {
        guard inputBuffer.frameLength > 0 else { return Data() }
        if let resampler {
            let ratio = Self.targetSampleRate / max(1, inputBuffer.format.sampleRate)
            let outCapacity = max(64, AVAudioFrameCount(ceil(Double(inputBuffer.frameLength) * ratio)) + 32)
            guard let converted = AVAudioPCMBuffer(pcmFormat: pcm16kFormat, frameCapacity: outCapacity) else {
                return Data()
            }
            var error: NSError?
            var consumed = false
            let status = resampler.convert(to: converted, error: &error) { _, outStatus in
                if consumed {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                consumed = true
                outStatus.pointee = .haveData
                return inputBuffer
            }
            if status != .error, converted.frameLength > 0, let ptr = converted.floatChannelData?[0] {
                let count = Int(converted.frameLength)
                pendingSamples.append(contentsOf: UnsafeBufferPointer(start: ptr, count: count))
            }
        } else if let ptr = inputBuffer.floatChannelData?[0] {
            let count = Int(inputBuffer.frameLength)
            pendingSamples.append(contentsOf: UnsafeBufferPointer(start: ptr, count: count))
        }
        return drainCompleteFrames()
    }

    /// Zero-pads any trailing samples (< 1024) and encodes the final AAC frame so the last syllable is preserved.
    public func flush() -> Data {
        guard !pendingSamples.isEmpty else { return Data() }
        let remainder = pendingSamples.count % Self.aacFrameSamples
        if remainder != 0 {
            pendingSamples.append(contentsOf: repeatElement(Float(0), count: Self.aacFrameSamples - remainder))
        }
        let out = drainCompleteFrames()
        pendingSamples.removeAll(keepingCapacity: false)
        return out
    }

    private func drainCompleteFrames() -> Data {
        var output = Data()
        var offset = 0
        while pendingSamples.count - offset >= Self.aacFrameSamples {
            if let packet = encodeOneFrame(startOffset: offset) {
                output.append(Self.adtsHeader(payloadLength: packet.count))
                output.append(packet)
            }
            offset += Self.aacFrameSamples
        }
        if offset > 0 {
            pendingSamples.removeFirst(offset)
        }
        return output
    }

    private func encodeOneFrame(startOffset: Int) -> Data? {
        guard let pcmBuf = AVAudioPCMBuffer(pcmFormat: pcm16kFormat, frameCapacity: AVAudioFrameCount(Self.aacFrameSamples)),
              let dst = pcmBuf.floatChannelData?[0] else {
            return nil
        }
        pcmBuf.frameLength = AVAudioFrameCount(Self.aacFrameSamples)
        for i in 0..<Self.aacFrameSamples {
            dst[i] = pendingSamples[startOffset + i]
        }

        let compressed = AVAudioCompressedBuffer(
            format: aacFormat,
            packetCapacity: 1,
            maximumPacketSize: maxPacketSize
        )
        var error: NSError?
        var provided = false
        let status = aacConverter.convert(to: compressed, error: &error) { _, outStatus in
            if provided {
                outStatus.pointee = .noDataNow
                return nil
            }
            provided = true
            outStatus.pointee = .haveData
            return pcmBuf
        }
        guard status != .error, compressed.byteLength > 0 else { return nil }
        return Data(bytes: compressed.data, count: Int(compressed.byteLength))
    }
}

/// Pure audio-session routing policy for voice dictation, testable independently of hardware.
public struct DictationAudioSessionPlan: Equatable, @unchecked Sendable {
    public let isCarPlay: Bool
    public let category: AVAudioSession.Category
    public let mode: AVAudioSession.Mode
    public let options: AVAudioSession.CategoryOptions

    public static func resolve(
        outputPorts: [AVAudioSession.Port],
        inputPorts: [AVAudioSession.Port],
        availableInputPorts: [AVAudioSession.Port]
    ) -> DictationAudioSessionPlan {
        let isCarPlay = outputPorts.contains(.carAudio)
            || inputPorts.contains(.carAudio)
            || availableInputPorts.contains(.carAudio)
        if isCarPlay {
            // CarPlay manages audio over a bidirectional `.carAudio` accessory route. Using
            // `.record` with empty options leaves the car mic inactive (capturing digital silence).
            // `.playAndRecord` with HFP + A2DP options negotiates CarPlay's hands-free mic channel
            // cleanly, pausing music during capture and resuming it on deactivation.
            return DictationAudioSessionPlan(
                isCarPlay: true,
                category: .playAndRecord,
                mode: .default,
                options: [.allowBluetoothHFP, .allowBluetoothA2DP, .defaultToSpeaker]
            )
        }
        // Outside CarPlay (including AirPods over A2DP), `.record` with empty options records
        // from the phone's built-in mic without flipping AirPods into low-fidelity HFP call mode.
        return DictationAudioSessionPlan(
            isCarPlay: false,
            category: .record,
            mode: .default,
            options: []
        )
    }

    /// Chooses an explicit fallback input when CarPlay is active but iOS didn't bind an input port.
    public static func preferredInputPortType(
        isCarPlay: Bool,
        currentInputPorts: [AVAudioSession.Port],
        availableInputPorts: [AVAudioSession.Port]
    ) -> AVAudioSession.Port? {
        guard isCarPlay, currentInputPorts.isEmpty else { return nil }
        for candidate: AVAudioSession.Port in [.carAudio, .bluetoothHFP, .builtInMic] {
            if availableInputPorts.contains(candidate) {
                return candidate
            }
        }
        return availableInputPorts.first
    }
}

/// Serializes AVAudioSession and AVAudioRecorder hardware setup off the main thread
/// so UI state updates remain instantaneous, Bluetooth AirPods never flip into HFP call mode,
/// and CarPlay routes negotiate the hands-free microphone cleanly.
private final class DictationAudioCoordinator: @unchecked Sendable {
    static let shared = DictationAudioCoordinator()

    private let queue = DispatchQueue(label: "com.lxe.superharness.dictation-audio", qos: .userInitiated)
    private var activeGeneration: UInt64 = 0

    private func configureAndActivate(_ session: AVAudioSession) throws -> DictationAudioSessionPlan {
        let plan = DictationAudioSessionPlan.resolve(
            outputPorts: session.currentRoute.outputs.map(\.portType),
            inputPorts: session.currentRoute.inputs.map(\.portType),
            availableInputPorts: (session.availableInputs ?? []).map(\.portType)
        )

        let needsCategoryUpdate = plan.isCarPlay
            || session.category != plan.category
            || session.mode != plan.mode
            || session.categoryOptions != plan.options

        if !plan.isCarPlay, session.preferredInput != nil {
            try? session.setPreferredInput(nil)
        }
        if needsCategoryUpdate {
            try session.setCategory(plan.category, mode: plan.mode, options: plan.options)
        }

        do {
            try session.setActive(true)
        } catch {
            guard plan.isCarPlay else { throw error }
            // CarPlay head units can briefly reject activation while pausing media or exiting Siri.
            // Retry once after a short settle delay, then fall back to `.record` if still blocked.
            Thread.sleep(forTimeInterval: 0.15)
            do {
                try session.setActive(true)
            } catch {
                try? session.setPreferredInput(nil)
                try session.setCategory(.record, mode: .default, options: [])
                try session.setActive(true)
                return DictationAudioSessionPlan(
                    isCarPlay: false,
                    category: .record,
                    mode: .default,
                    options: []
                )
            }
        }

        if let targetPort = DictationAudioSessionPlan.preferredInputPortType(
            isCarPlay: plan.isCarPlay,
            currentInputPorts: session.currentRoute.inputs.map(\.portType),
            availableInputPorts: (session.availableInputs ?? []).map(\.portType)
        ), let match = session.availableInputs?.first(where: { $0.portType == targetPort }) {
            try? session.setPreferredInput(match)
        }

        return plan
    }

    func startRecorder(fileURL: URL) async throws -> (UncheckedRecorderBox, UInt64) {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                self.activeGeneration &+= 1
                let generation = self.activeGeneration
                do {
                    let session = AVAudioSession.sharedInstance()
                    _ = try self.configureAndActivate(session)

                    let aacSettings: [String: Any] = [
                        AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
                        AVSampleRateKey: 16_000.0,
                        AVNumberOfChannelsKey: 1,
                        AVEncoderBitRateKey: 24_000,
                        AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
                    ]
                    let wavSettings: [String: Any] = [
                        AVFormatIDKey: Int(kAudioFormatLinearPCM),
                        AVSampleRateKey: 16_000.0,
                        AVNumberOfChannelsKey: 1,
                        AVLinearPCMBitDepthKey: 16,
                        AVLinearPCMIsBigEndianKey: false,
                        AVLinearPCMIsFloatKey: false,
                    ]

                    var startedRecorder: AVAudioRecorder?
                    if let aacRecorder = try? AVAudioRecorder(url: fileURL, settings: aacSettings) {
                        aacRecorder.isMeteringEnabled = true
                        if aacRecorder.prepareToRecord(), aacRecorder.record() {
                            startedRecorder = aacRecorder
                        }
                    }
                    if startedRecorder == nil {
                        // Fallback to 16 kHz mono WAV if AAC encoder is unavailable (e.g. simulator audio device)
                        let fallbackURL = fileURL.deletingPathExtension().appendingPathExtension("wav")
                        if let wavRecorder = try? AVAudioRecorder(url: fallbackURL, settings: wavSettings) {
                            wavRecorder.isMeteringEnabled = true
                            if wavRecorder.prepareToRecord(), wavRecorder.record() {
                                startedRecorder = wavRecorder
                            }
                        }
                        if startedRecorder == nil {
                            // Final fallback: match active hardware sample rate (e.g. 24 kHz / 48 kHz CarPlay bus)
                            let hwRate = session.sampleRate >= 8_000 ? session.sampleRate : 44_100.0
                            let hwWavSettings: [String: Any] = [
                                AVFormatIDKey: Int(kAudioFormatLinearPCM),
                                AVSampleRateKey: hwRate,
                                AVNumberOfChannelsKey: 1,
                                AVLinearPCMBitDepthKey: 16,
                                AVLinearPCMIsBigEndianKey: false,
                                AVLinearPCMIsFloatKey: false,
                            ]
                            let hwRecorder = try AVAudioRecorder(url: fallbackURL, settings: hwWavSettings)
                            hwRecorder.isMeteringEnabled = true
                            hwRecorder.prepareToRecord()
                            guard hwRecorder.record() else {
                                try? session.setActive(false, options: .notifyOthersOnDeactivation)
                                throw NSError(
                                    domain: "DictationController",
                                    code: -1,
                                    userInfo: [NSLocalizedDescriptionKey: "Unable to start audio recording."]
                                )
                            }
                            startedRecorder = hwRecorder
                        }
                    }

                    continuation.resume(returning: (UncheckedRecorderBox(recorder: startedRecorder!), generation))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func startLiveStreamCapture(
        onEncodedChunk: @escaping @Sendable (Data) -> Void,
        onLevelDb: @escaping @Sendable (Float) -> Void
    ) async throws -> (LiveCaptureBox, UInt64) {
        try await withCheckedThrowingContinuation { continuation in
            queue.async {
                self.activeGeneration &+= 1
                let generation = self.activeGeneration
                do {
                    let session = AVAudioSession.sharedInstance()
                    _ = try self.configureAndActivate(session)

                    let engine = AVAudioEngine()
                    let inputNode = engine.inputNode
                    let hwFormat = inputNode.outputFormat(forBus: 0)
                    guard hwFormat.sampleRate >= 8_000, hwFormat.channelCount >= 1,
                          let encoder = LiveADTSAACEncoder(inputFormat: hwFormat) else {
                        throw NSError(
                            domain: "DictationController",
                            code: -2,
                            userInfo: [NSLocalizedDescriptionKey: "Live AAC streaming encoder unavailable for current audio route."]
                        )
                    }

                    let box = LiveCaptureBox(engine: engine, encoder: encoder)
                    inputNode.installTap(onBus: 0, bufferSize: 2048, format: hwFormat) { buffer, _ in
                        onLevelDb(LiveADTSAACEncoder.rmsDecibels(from: buffer))
                        let encoded = box.encoder.encode(buffer)
                        if let batch = box.appendAndTakeBatchIfReady(encoded) {
                            onEncodedChunk(batch)
                        }
                    }

                    engine.prepare()
                    try engine.start()
                    continuation.resume(returning: (box, generation))
                } catch {
                    continuation.resume(throwing: error)
                }
            }
        }
    }

    func stopLiveStreamCapture(_ box: LiveCaptureBox, generation: UInt64?) async -> Data {
        await withCheckedContinuation { continuation in
            queue.async {
                box.engine.inputNode.removeTap(onBus: 0)
                box.engine.stop()
                let tail = box.finishAndDrain()
                if let generation, generation == self.activeGeneration {
                    try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
                }
                continuation.resume(returning: tail)
            }
        }
    }

    func deactivateInBackground(generation: UInt64?) {
        queue.async {
            if let generation, generation != self.activeGeneration {
                return
            }
            try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        }
    }
}

private final class LockedFloatBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Float = -120

    func set(_ next: Float) {
        lock.lock()
        value = next
        lock.unlock()
    }

    func get() -> Float {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

private final class LockedLiveUploadStats: @unchecked Sendable {
    private let lock = NSLock()
    private var backup = Data()
    private var produced: Int64 = 0
    private var uploaded: Int64 = 0

    func recordProduced(_ chunk: Data) -> (produced: Int64, uploaded: Int64) {
        lock.lock()
        backup.append(chunk)
        produced += Int64(chunk.count)
        let snapshot = (produced, uploaded)
        lock.unlock()
        return snapshot
    }

    func recordUploaded(_ totalBytesSent: Int64) -> (produced: Int64, uploaded: Int64) {
        lock.lock()
        uploaded = max(uploaded, totalBytesSent)
        let snapshot = (produced, uploaded)
        lock.unlock()
        return snapshot
    }

    func snapshot() -> (backup: Data, produced: Int64, uploaded: Int64) {
        lock.lock()
        defer { lock.unlock() }
        return (backup, produced, uploaded)
    }

    func reset() {
        lock.lock()
        backup = Data()
        produced = 0
        uploaded = 0
        lock.unlock()
    }
}

/// RAII token for an active screen-awake hold; releasing explicitly or via `deinit` is idempotent
/// and thread-safe, so `isIdleTimerDisabled` can never leak if a controller is deallocated mid-run.
final class DictationIdleTimerHold: @unchecked Sendable {
    private let lock = NSLock()
    private var released = false
    private let onAsyncDeinitRelease: @Sendable () -> Void

    init(onAsyncDeinitRelease: @escaping @Sendable () -> Void) {
        self.onAsyncDeinitRelease = onAsyncDeinitRelease
    }

    func markReleased() -> Bool {
        lock.lock()
        let shouldRelease = !released
        released = true
        lock.unlock()
        return shouldRelease
    }

    deinit {
        if markReleased() {
            onAsyncDeinitRelease()
        }
    }
}

/// Reference-counted guard that keeps the iOS screen awake (`isIdleTimerDisabled = true`)
/// while dictation is recording or transcribing — preventing iOS Low Power Mode's 30-second
/// Auto-Lock from locking the phone mid-speech — and restores normal auto-lock once idle.
@MainActor
final class DictationIdleTimerGuard {
    static let shared = DictationIdleTimerGuard()

    private var activeCount: Int = 0
    private let applyDisabled: @MainActor (Bool) -> Void

    init(applyDisabled: @escaping @MainActor (Bool) -> Void = { disabled in
        #if canImport(UIKit)
        UIApplication.shared.isIdleTimerDisabled = disabled
        #endif
    }) {
        self.applyDisabled = applyDisabled
    }

    var isKeepingScreenAwake: Bool { activeCount > 0 }

    func acquireHold() -> DictationIdleTimerHold {
        activeCount += 1
        if activeCount == 1 {
            applyDisabled(true)
        }
        return DictationIdleTimerHold { [weak self] in
            Task { @MainActor [weak self] in
                self?.decrement()
            }
        }
    }

    /// Synchronously releases the hold on `@MainActor`, restoring auto-lock immediately
    /// when the last active dictation session returns to `.idle`.
    func releaseHold(_ hold: DictationIdleTimerHold) {
        if hold.markReleased() {
            decrement()
        }
    }

    fileprivate func decrement() {
        guard activeCount > 0 else { return }
        activeCount -= 1
        if activeCount == 0 {
            applyDisabled(false)
        }
    }
}

/// Records voice dictation on iOS and streams compressed 16 kHz mono 24 kbps ADTS AAC audio
/// to the host's dictation proxy (`/api/dictate`) while the user is speaking (with automatic
/// buffered fallback and real-time upload progress + cancellation).
@MainActor
@Observable
public final class DictationController {
    public typealias TranscribeHandler = (Data, @escaping @Sendable (Double) -> Void) async throws -> String
    public typealias StreamFactory = (String, @escaping @Sendable (Int64) -> Void) -> (any DictationUploadStream)?

    public enum State: Equatable, Sendable {
        case idle
        case recording
        case transcribing
    }

    public var state: State = .idle
    public var elapsedSeconds: TimeInterval = 0
    public var normalizedLevel: CGFloat = 0
    /// Real-time audio upload fraction (`0.0 ... 1.0`), updated both during live streaming and
    /// buffered fallback uploads. Reaches `1.0` once all audio bytes have been uploaded to the host.
    public var uploadProgress: Double = 0
    /// True when the most recent dictation attempt was explicitly cancelled by the user.
    public private(set) var wasCancelled: Bool = false
    /// True while audio chunks are actively streaming to the host during recording.
    public private(set) var isStreamingUpload: Bool = false
    /// The most recent mic levels (0...1), oldest first, smoothed for the live level bars.
    public var levelHistory: [CGFloat] = DictationController.silentHistory

    public nonisolated static let levelBarCount = 7

    /// Maps raw HTTP upload progress (`0...1`) to visual progress-bar fill (`0...1`), reserving a
    /// visible leading nub at 0% and capping at ~86% until all bytes reach the host (100%).
    public nonisolated static func barFillFraction(for uploadProgress: Double) -> Double {
        let clamped = max(0, min(1, uploadProgress))
        if clamped >= 0.999 { return 1.0 }
        return 0.08 + clamped * 0.78
    }

    /// Maps recorder power (dBFS) to a 0...1 bar level. Everything quieter than -38 dB (room
    /// noise, a fan, distant talk) reads as zero, and the curve keeps low levels small so the
    /// bars move for a voice near the phone and stay nearly flat otherwise.
    public nonisolated static func displayLevel(decibels: Float) -> CGFloat {
        let floorDb: Float = -38
        let ceilingDb: Float = -6
        let linear = (max(floorDb, min(ceilingDb, decibels)) - floorDb) / (ceilingDb - floorDb)
        return CGFloat(pow(Double(linear), 1.6))
    }
    public nonisolated static let silentHistory = [CGFloat](repeating: 0, count: 7)

    /// Shifts a new mic level into the history. A rising level is followed quickly and a
    /// falling one decays slowly, the same response the YapYap keyboard's waveform uses.
    public nonisolated static func advancing(_ history: [CGFloat], with level: CGFloat) -> [CGFloat] {
        let clamped = max(0, min(1, level))
        let previous = history.last ?? 0
        let response: CGFloat = clamped > previous ? 0.78 : 0.36
        var next = Array(history.dropFirst())
        next.append(previous + (clamped - previous) * response)
        return next
    }
    public var errorMessage: String?

    private static var cachedMicPermissionGranted: Bool = false

    private var recorder: AVAudioRecorder?
    private var liveCapture: LiveCaptureBox?
    private var activeUploadStream: (any DictationUploadStream)?
    private var liveStats = LockedLiveUploadStats()
    private var liveLevelDbBox = LockedFloatBox()
    private var recordingURL: URL?
    private var activeGeneration: UInt64?
    private var activeSessionToken: UUID?
    private var transcriptionToken: UUID?
    private var startTask: Task<Bool, Never>?
    private var transcriptionTask: Task<String, Error>?
    private var startedAt: Date?
    private var meterTask: Task<Void, Never>?
    private let idleTimerGuard: DictationIdleTimerGuard
    private var idleTimerHold: DictationIdleTimerHold?

    public init() {
        self.idleTimerGuard = .shared
    }

    init(idleTimerGuard: DictationIdleTimerGuard) {
        self.idleTimerGuard = idleTimerGuard
    }

    private func keepScreenAwake() {
        if idleTimerHold == nil {
            idleTimerHold = idleTimerGuard.acquireHold()
        }
    }

    private func allowScreenSleep() {
        if let hold = idleTimerHold {
            idleTimerHold = nil
            idleTimerGuard.releaseHold(hold)
        }
    }

    public var formattedDuration: String {
        let total = max(0, Int(elapsedSeconds.rounded(.down)))
        let mins = total / 60
        let secs = total % 60
        return String(format: "%d:%02d", mins, secs)
    }

    /// Convenience overload without streaming or progress reporting.
    public func toggleRecording(
        prewarm: (@MainActor () async -> Void)? = nil,
        transcribe: @escaping (Data) async throws -> String
    ) async -> String? {
        await toggleRecording(
            prewarm: prewarm,
            streamFactory: nil,
            transcribe: { data, onProgress in
                onProgress(0.0)
                let text = try await transcribe(data)
                onProgress(1.0)
                return text
            }
        )
    }

    /// `prewarm` runs in the background the moment recording starts, so the caller can open the
    /// network path to the dictation server while the user is still speaking. When `streamFactory`
    /// is provided, compressed ADTS AAC audio streams to the host live while speaking.
    public func toggleRecording(
        prewarm: (@MainActor () async -> Void)? = nil,
        streamFactory: StreamFactory? = nil,
        transcribe: @escaping TranscribeHandler
    ) async -> String? {
        switch state {
        case .idle:
            if let prewarm {
                Task { await prewarm() }
            }
            await startRecording(streamFactory: streamFactory)
            return nil
        case .recording:
            return await stopAndTranscribe(transcribe: transcribe)
        case .transcribing:
            return nil
        }
    }

    public func startRecording(streamFactory: StreamFactory? = nil) async {
        guard state == .idle else { return }
        PerfLogger.markMicTapped()
        errorMessage = nil
        wasCancelled = false
        uploadProgress = 0
        isStreamingUpload = false
        liveStats.reset()
        liveLevelDbBox.set(-120)

        // Fast-path cached/already-granted permission check without suspending.
        if !Self.cachedMicPermissionGranted {
            switch AVAudioApplication.shared.recordPermission {
            case .granted:
                Self.cachedMicPermissionGranted = true
            case .denied:
                errorMessage = "Microphone access denied. Enable Microphone in iOS Settings."
                return
            case .undetermined:
                break
            @unknown default:
                break
            }
        }

        // Optimistically switch to recording UI immediately on tap.
        let token = UUID()
        // Must use .m4a extension so CoreAudio allows kAudioFormatMPEG4AAC instead of failing over to WAV.
        let fileURL = FileManager.default.temporaryDirectory
            .appendingPathComponent("sh-dictation-\(token.uuidString).m4a")

        activeSessionToken = token
        recordingURL = fileURL
        startedAt = Date()
        elapsedSeconds = 0
        normalizedLevel = 0
        levelHistory = Self.silentHistory
        state = .recording
        keepScreenAwake()
        startMeterLoop()

        #if DEBUG
        let hasDebugWav = !(ProcessInfo.processInfo.environment["SH_DICTATION_TEST_WAV"]?
            .trimmingCharacters(in: .whitespacesAndNewlines) ?? "").isEmpty
        #else
        let hasDebugWav = false
        #endif

        let streamStats = liveStats
        let levelBox = liveLevelDbBox
        let reportStreamProgress: @MainActor @Sendable (Double) -> Void = { [weak self] frac in
            guard let self, self.activeSessionToken == token || self.transcriptionToken != nil else { return }
            self.uploadProgress = max(self.uploadProgress, frac)
        }
        let stream: (any DictationUploadStream)? = (!hasDebugWav ? streamFactory?("audio/aac") { totalBytesSent in
            let snap = streamStats.recordUploaded(totalBytesSent)
            guard snap.produced > 0 else { return }
            let frac = min(1.0, max(0.0, Double(snap.uploaded) / Double(snap.produced)))
            Task { @MainActor in
                reportStreamProgress(frac)
            }
        } : nil)

        let task = Task<Bool, Never> { [weak self] in
            guard let self else { return false }
            if !Self.cachedMicPermissionGranted {
                let granted = await self.requestMicrophonePermission()
                guard self.activeSessionToken == token else {
                    stream?.cancel()
                    return false
                }
                guard granted else {
                    stream?.cancel()
                    self.rollbackFailedStart(token: token, message: "Microphone access denied. Enable Microphone in iOS Settings.")
                    return false
                }
                Self.cachedMicPermissionGranted = true
            }

            // 1. Prefer live ADTS AAC streaming capture when a stream factory is available so audio
            //    begins uploading the moment the user starts speaking (~3 KB/s at 24 kbps).
            if let stream {
                if let (liveBox, generation) = try? await DictationAudioCoordinator.shared.startLiveStreamCapture(
                    onEncodedChunk: { chunk in
                        _ = streamStats.recordProduced(chunk)
                        stream.append(chunk)
                    },
                    onLevelDb: { db in
                        levelBox.set(db)
                    }
                ) {
                    guard self.activeSessionToken == token else {
                        stream.cancel()
                        _ = await DictationAudioCoordinator.shared.stopLiveStreamCapture(liveBox, generation: generation)
                        return false
                    }
                    self.liveCapture = liveBox
                    self.activeUploadStream = stream
                    self.isStreamingUpload = true
                    self.recordingURL = nil
                    self.activeGeneration = generation
                    PerfLogger.markRecordingStarted()
                    return true
                }
                // Live engine unavailable (e.g. simulator or unsupported route); cancel unused stream
                // and fall through seamlessly to AVAudioRecorder buffered capture.
                stream.cancel()
            }

            // 2. Fallback: file-backed AVAudioRecorder (.m4a AAC or .wav) uploaded on Stop with progress.
            do {
                let (box, generation) = try await DictationAudioCoordinator.shared.startRecorder(fileURL: fileURL)
                guard self.activeSessionToken == token else {
                    box.recorder.stop()
                    try? FileManager.default.removeItem(at: fileURL)
                    DictationAudioCoordinator.shared.deactivateInBackground(generation: generation)
                    return false
                }
                self.recorder = box.recorder
                self.recordingURL = box.recorder.url
                self.activeGeneration = generation
                PerfLogger.markRecordingStarted()
                return true
            } catch {
                self.rollbackFailedStart(token: token, message: error.localizedDescription)
                return false
            }
        }

        startTask = task
        _ = await task.value
    }

    public func stopAndTranscribe(transcribe: @escaping TranscribeHandler) async -> String? {
        guard state == .recording else { return nil }
        PerfLogger.markStopTapped()
        meterTask?.cancel()
        meterTask = nil

        let pendingStart = startTask
        startTask = nil
        if recorder == nil && liveCapture == nil, let pendingStart {
            _ = await pendingStart.value
        }

        // If cancel() raced while startTask was finishing, exit cleanly without transcribing.
        guard state == .recording, !wasCancelled else { return nil }

        let generation = activeGeneration
        activeGeneration = nil
        activeSessionToken = nil

        // Live streaming path: stop engine, flush last AAC frame into the open HTTP stream, and await reply.
        if let liveBox = liveCapture, let stream = activeUploadStream {
            liveCapture = nil
            activeUploadStream = nil
            let tail = await DictationAudioCoordinator.shared.stopLiveStreamCapture(liveBox, generation: generation)
            guard !wasCancelled else {
                stream.cancel()
                return nil
            }
            if !tail.isEmpty {
                _ = liveStats.recordProduced(tail)
                stream.append(tail)
            }
            let snap = liveStats.snapshot()
            guard snap.backup.count > 64 else {
                stream.cancel()
                resetToIdle()
                return nil
            }
            let initialProgress = snap.produced > 0
                ? min(1.0, max(0.0, Double(snap.uploaded) / Double(snap.produced)))
                : 0.0
            return await runStreamingTranscription(
                stream: stream,
                backupData: snap.backup,
                initialProgress: initialProgress,
                fallbackTranscribe: transcribe
            )
        }

        recorder?.stop()
        recorder = nil

        #if DEBUG
        let debugTestWavData: Data? = {
            guard let path = ProcessInfo.processInfo.environment["SH_DICTATION_TEST_WAV"]?
                .trimmingCharacters(in: .whitespacesAndNewlines),
                  !path.isEmpty,
                  let data = try? Data(contentsOf: URL(fileURLWithPath: path)),
                  data.count > 44 else {
                return nil
            }
            return data
        }()
        #else
        let debugTestWavData: Data? = nil
        #endif

        guard let fileURL = recordingURL else {
            DictationAudioCoordinator.shared.deactivateInBackground(generation: generation)
            if let debugTestWavData {
                return await runBufferedTranscription(wavData: debugTestWavData, transcribe: transcribe)
            }
            resetToIdle()
            return nil
        }

        // Read audio immediately and kick off upload while deactivating audio session in the background.
        var wavData: Data
        do {
            wavData = try Data(contentsOf: fileURL)
        } catch {
            cleanupRecordingFile()
            DictationAudioCoordinator.shared.deactivateInBackground(generation: generation)
            if let debugTestWavData {
                return await runBufferedTranscription(wavData: debugTestWavData, transcribe: transcribe)
            }
            errorMessage = "Failed to read recorded audio."
            resetToIdle()
            return nil
        }
        cleanupRecordingFile()
        DictationAudioCoordinator.shared.deactivateInBackground(generation: generation)

        if let debugTestWavData {
            wavData = debugTestWavData
        }

        guard wavData.count > 128 else {
            resetToIdle()
            return nil
        }

        return await runBufferedTranscription(wavData: wavData, transcribe: transcribe)
    }

    /// Runs a live-streamed transcription finish, falling back once to buffered upload with
    /// progress if the stream dropped mid-speech on a flaky link (e.g. plane Wi-Fi).
    private func runStreamingTranscription(
        stream: any DictationUploadStream,
        backupData: Data,
        initialProgress: Double,
        fallbackTranscribe: @escaping TranscribeHandler
    ) async -> String? {
        let runToken = UUID()
        transcriptionToken = runToken
        activeUploadStream = stream
        state = .transcribing
        normalizedLevel = 0
        uploadProgress = max(uploadProgress, initialProgress)

        let task = Task<String, Error> {
            try await stream.finishAndTranscribe()
        }
        transcriptionTask = task

        do {
            let text = try await task.value
            guard transcriptionToken == runToken, !wasCancelled else { return nil }
            uploadProgress = 1.0
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            PerfLogger.markTranscriptionReturned(charCount: trimmed.count)
            finishTranscriptionRun(token: runToken)
            if trimmed.isEmpty {
                errorMessage = "No speech detected."
                return nil
            }
            return trimmed
        } catch {
            if wasCancelled || transcriptionToken != runToken || Self.isCancellationError(error) {
                finishTranscriptionRun(token: runToken)
                return nil
            }
            // Stream failed mid-speech (e.g. plane Wi-Fi hiccup): seamlessly retry once with
            // the local ADTS AAC backup buffer so the user never loses their recording.
            activeUploadStream = nil
            transcriptionTask = nil
            isStreamingUpload = false
            uploadProgress = 0
            return await runBufferedTranscription(wavData: backupData, transcribe: fallbackTranscribe, reusingToken: runToken)
        }
    }

    /// Runs a buffered upload + transcription with real byte progress and clean cancellation.
    /// Exposed internally so unit tests can exercise upload progress and cancel directly.
    func runBufferedTranscription(
        wavData: Data,
        transcribe: @escaping TranscribeHandler,
        reusingToken: UUID? = nil
    ) async -> String? {
        let runToken = reusingToken ?? UUID()
        transcriptionToken = runToken
        state = .transcribing
        keepScreenAwake()
        normalizedLevel = 0
        uploadProgress = 0

        let reportProgress: @MainActor @Sendable (Double) -> Void = { [weak self] clamped in
            guard let self, self.transcriptionToken == runToken, !self.wasCancelled else { return }
            self.uploadProgress = max(self.uploadProgress, clamped)
        }
        let task = Task<String, Error> {
            try await transcribe(wavData) { fraction in
                let clamped = min(1.0, max(0.0, fraction))
                Task { @MainActor in
                    reportProgress(clamped)
                }
            }
        }
        transcriptionTask = task

        do {
            let text = try await task.value
            guard transcriptionToken == runToken, !wasCancelled else { return nil }
            uploadProgress = 1.0
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            PerfLogger.markTranscriptionReturned(charCount: trimmed.count)
            finishTranscriptionRun(token: runToken)
            if trimmed.isEmpty {
                errorMessage = "No speech detected."
                return nil
            }
            return trimmed
        } catch {
            let cancelled = wasCancelled || transcriptionToken != runToken || Self.isCancellationError(error)
            finishTranscriptionRun(token: runToken)
            if !cancelled {
                errorMessage = error.localizedDescription
            }
            return nil
        }
    }

    private func finishTranscriptionRun(token: UUID) {
        guard transcriptionToken == token else { return }
        transcriptionToken = nil
        transcriptionTask = nil
        activeUploadStream = nil
        liveStats.reset()
        resetToIdle()
    }

    private func resetToIdle() {
        state = .idle
        elapsedSeconds = 0
        normalizedLevel = 0
        uploadProgress = 0
        isStreamingUpload = false
        allowScreenSleep()
    }

    private static func isCancellationError(_ error: Error) -> Bool {
        if error is CancellationError { return true }
        if let urlErr = error as? URLError, urlErr.code == .cancelled { return true }
        return false
    }

    public func cancel() {
        wasCancelled = true
        errorMessage = nil
        let generation = activeGeneration
        activeGeneration = nil
        activeSessionToken = nil
        transcriptionToken = nil
        startTask?.cancel()
        startTask = nil
        meterTask?.cancel()
        meterTask = nil
        transcriptionTask?.cancel()
        transcriptionTask = nil
        activeUploadStream?.cancel()
        activeUploadStream = nil
        liveStats.reset()

        if let live = liveCapture {
            liveCapture = nil
            Task { _ = await DictationAudioCoordinator.shared.stopLiveStreamCapture(live, generation: generation) }
        } else {
            recorder?.stop()
            recorder = nil
            cleanupRecordingFile()
            DictationAudioCoordinator.shared.deactivateInBackground(generation: generation)
        }
        resetToIdle()
    }

    private func rollbackFailedStart(token: UUID, message: String) {
        guard activeSessionToken == token else { return }
        activeSessionToken = nil
        startTask = nil
        meterTask?.cancel()
        meterTask = nil
        activeUploadStream?.cancel()
        activeUploadStream = nil
        recorder?.stop()
        recorder = nil
        cleanupRecordingFile()
        errorMessage = message
        resetToIdle()
    }

    private func startMeterLoop() {
        meterTask?.cancel()
        meterTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 45_000_000)
                guard !Task.isCancelled, let self, self.state == .recording else { break }
                if let startedAt = self.startedAt {
                    self.elapsedSeconds = Date().timeIntervalSince(startedAt)
                }
                if self.liveCapture != nil {
                    self.normalizedLevel = Self.displayLevel(decibels: self.liveLevelDbBox.get())
                } else if let rec = self.recorder {
                    rec.updateMeters()
                    let db = rec.averagePower(forChannel: 0)
                    self.normalizedLevel = Self.displayLevel(decibels: db)
                }
                #if DEBUG
                // The Simulator records silence; SH_DICTATION_FAKE_LEVELS drives the bars for UI checks.
                if ProcessInfo.processInfo.environment["SH_DICTATION_FAKE_LEVELS"] != nil {
                    self.normalizedLevel = CGFloat(abs(sin(self.elapsedSeconds * 9.0)) * (0.45 + 0.55 * abs(sin(self.elapsedSeconds * 2.3))))
                }
                #endif
                self.levelHistory = Self.advancing(self.levelHistory, with: self.normalizedLevel)
            }
        }
    }

    private func cleanupRecordingFile() {
        if let url = recordingURL {
            try? FileManager.default.removeItem(at: url)
            recordingURL = nil
        }
    }

    private func requestMicrophonePermission() async -> Bool {
        await withCheckedContinuation { continuation in
            AVAudioApplication.requestRecordPermission { granted in
                continuation.resume(returning: granted)
            }
        }
    }
}
