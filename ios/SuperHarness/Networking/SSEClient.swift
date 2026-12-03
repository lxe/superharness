import Foundation

public struct SSEFrame: Sendable, Equatable {
    public var event: String
    public var data: String
    public var id: String?
    public var retry: Int?

    public init(event: String = "message", data: String, id: String? = nil, retry: Int? = nil) {
        self.event = event
        self.data = data
        self.id = id
        self.retry = retry
    }
}

/// Spec-compliant incremental Server-Sent Events parser.
public struct SSEParser: Sendable {
    private var currentEvent: String?
    private var dataLines: [String] = []
    private var currentId: String?
    private var currentRetry: Int?

    public var lastEventId: String? { currentId }

    public init() {}

    /// Feeds one line (with or without trailing `\r`). Returns an `SSEFrame` when a blank line terminates an event.
    public mutating func feed(line rawLine: String) -> SSEFrame? {
        let line: String
        if rawLine.hasSuffix("\r") {
            line = String(rawLine.dropLast())
        } else {
            line = rawLine
        }

        // Blank line dispatches accumulated frame
        if line.isEmpty {
            return flush()
        }

        // Comment line
        if line.hasPrefix(":") {
            return nil
        }

        let field: String
        let value: String
        if let colonIndex = line.firstIndex(of: ":") {
            field = String(line[..<colonIndex])
            var rest = line[line.index(after: colonIndex)...]
            if rest.first == " " {
                rest = rest.dropFirst()
            }
            value = String(rest)
        } else {
            field = line
            value = ""
        }

        switch field {
        case "event":
            currentEvent = value
        case "data":
            dataLines.append(value)
        case "id":
            if !value.contains("\0") {
                currentId = value
            }
        case "retry":
            if let ms = Int(value.trimmingCharacters(in: .whitespaces)), ms >= 0 {
                currentRetry = ms
            }
        default:
            break
        }
        return nil
    }

    /// Feeds a chunk containing one or more lines separated by `\n` or `\r\n`.
    public mutating func feed(chunk: String) -> [SSEFrame] {
        var frames: [SSEFrame] = []
        let lines = chunk.split(separator: "\n", omittingEmptySubsequences: false)
        for line in lines {
            if let frame = feed(line: String(line)) {
                frames.append(frame)
            }
        }
        return frames
    }

    /// Flushes any pending event buffer (e.g. at EOF).
    public mutating func flush() -> SSEFrame? {
        defer {
            currentEvent = nil
            dataLines.removeAll(keepingCapacity: true)
            currentRetry = nil
        }
        guard !dataLines.isEmpty else {
            return nil
        }
        let eventName = (currentEvent?.isEmpty == false) ? currentEvent! : "message"
        return SSEFrame(
            event: eventName,
            data: dataLines.joined(separator: "\n"),
            id: currentId,
            retry: currentRetry
        )
    }
}

/// Chunked UTF-8-safe byte splitter over `SSEParser`: scans `0x0A` (`\n`) across whole
/// `Data` chunks (preserving incomplete lines across TCP/gzip chunk boundaries so
/// multi-byte UTF-8 sequences never split) without per-byte async suspensions.
public struct SSEChunkDecoder: Sendable {
    private var parser = SSEParser()
    private var lineBuffer = Data()

    public var lastEventId: String? { parser.lastEventId }

    public init() {}

    public mutating func feed(_ chunk: Data) -> [SSEFrame] {
        guard !chunk.isEmpty else { return [] }
        var frames: [SSEFrame] = []
        var cursor = chunk.startIndex
        let end = chunk.endIndex

        while cursor < end {
            if let newlineIdx = chunk[cursor..<end].firstIndex(of: 0x0A) {
                let line: String
                if lineBuffer.isEmpty {
                    line = String(decoding: chunk[cursor..<newlineIdx], as: UTF8.self)
                } else {
                    lineBuffer.append(chunk[cursor..<newlineIdx])
                    line = String(decoding: lineBuffer, as: UTF8.self)
                    lineBuffer.removeAll(keepingCapacity: true)
                }
                if let frame = parser.feed(line: line) {
                    frames.append(frame)
                }
                cursor = chunk.index(after: newlineIdx)
            } else {
                lineBuffer.append(chunk[cursor..<end])
                break
            }
        }
        return frames
    }

    public mutating func finish() -> [SSEFrame] {
        var frames: [SSEFrame] = []
        if !lineBuffer.isEmpty {
            let trailing = String(decoding: lineBuffer, as: UTF8.self)
            lineBuffer.removeAll(keepingCapacity: false)
            if let frame = parser.feed(line: trailing) {
                frames.append(frame)
            }
        }
        if let finalFrame = parser.flush() {
            frames.append(finalFrame)
        }
        return frames
    }
}

private enum SSEChunkEvent: Sendable {
    case connected
    case chunk(Data)
}

/// Per-task `URLSessionDataDelegate` that streams whole decompressed `Data` chunks into
/// an `AsyncThrowingStream`, avoiding `URLSession.AsyncBytes`'s 1-byte-per-await overhead.
private final class ChunkedSSEDelegate: NSObject, URLSessionDataDelegate, @unchecked Sendable {
    private let lock = NSLock()
    private var finished = false
    private let continuation: AsyncThrowingStream<SSEChunkEvent, Error>.Continuation

    init(continuation: AsyncThrowingStream<SSEChunkEvent, Error>.Continuation) {
        self.continuation = continuation
    }

    private func finish(throwing error: Error? = nil) {
        lock.lock()
        guard !finished else {
            lock.unlock()
            return
        }
        finished = true
        lock.unlock()
        if let error {
            continuation.finish(throwing: error)
        } else {
            continuation.finish()
        }
    }

    func urlSession(
        _ session: URLSession,
        dataTask: URLSessionDataTask,
        didReceive response: URLResponse,
        completionHandler: @escaping @Sendable (URLSession.ResponseDisposition) -> Void
    ) {
        guard let http = response as? HTTPURLResponse else {
            finish(throwing: URLError(.badServerResponse))
            completionHandler(.cancel)
            return
        }
        guard (200..<300).contains(http.statusCode) else {
            finish(
                throwing: NSError(
                    domain: "SSEClient",
                    code: http.statusCode,
                    userInfo: [NSLocalizedDescriptionKey: "HTTP \(http.statusCode)"]
                )
            )
            completionHandler(.cancel)
            return
        }
        continuation.yield(.connected)
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        guard !data.isEmpty else { return }
        continuation.yield(.chunk(data))
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        finish(throwing: error)
    }
}

/// Async SSE client with chunked gzip-capable streaming and automatic exponential backoff reconnect.
public final class SSEClient: Sendable {
    private let session: URLSession
    private let additionalHeaders: [String: String]

    public init(session: URLSession? = nil, additionalHeaders: [String: String] = [:]) {
        self.additionalHeaders = additionalHeaders
        if let session {
            self.session = session
        } else {
            let config = URLSessionConfiguration.default
            // Desktop sends `: ping` every 15s; 50s allows two missed pings across a brief plane
            // Wi-Fi hiccup while still detecting truly dead/half-open sockets promptly.
            config.timeoutIntervalForRequest = 50
            config.timeoutIntervalForResource = 0
            config.waitsForConnectivity = false
            self.session = URLSession(configuration: config)
        }
    }

    public static func makeRequest(
        url: URL,
        bearerToken: String,
        lastEventId: String?,
        additionalHeaders: [String: String] = [:]
    ) -> URLRequest {
        var request = URLRequest(url: url)
        request.httpMethod = "GET"
        request.setValue("text/event-stream", forHTTPHeaderField: "Accept")
        request.setValue("gzip", forHTTPHeaderField: "Accept-Encoding")
        request.setValue("no-cache", forHTTPHeaderField: "Cache-Control")
        if !bearerToken.isEmpty {
            request.setValue("Bearer \(bearerToken)", forHTTPHeaderField: "Authorization")
        }
        if let lastEventId, !lastEventId.isEmpty {
            request.setValue(lastEventId, forHTTPHeaderField: "Last-Event-ID")
        }
        for (header, value) in additionalHeaders where !header.isEmpty && !value.isEmpty {
            request.setValue(value, forHTTPHeaderField: header)
        }
        return request
    }

    private func openChunkStream(for request: URLRequest) -> AsyncThrowingStream<SSEChunkEvent, Error> {
        let session = self.session
        return AsyncThrowingStream { continuation in
            let delegate = ChunkedSSEDelegate(continuation: continuation)
            let dataTask = session.dataTask(with: request)
            dataTask.delegate = delegate
            // Capture `delegate` strongly in `onTermination` because `URLSessionTask.delegate` is weak.
            continuation.onTermination = { _ in
                withExtendedLifetime(delegate) {
                    dataTask.cancel()
                }
            }
            dataTask.resume()
        }
    }

    public func stream(
        url: URL,
        bearerToken: String,
        initialLastEventId: String? = nil,
        latestEventId: (@Sendable () -> String?)? = nil,
        onStateChange: (@Sendable (Bool, String?) -> Void)? = nil,
        onEventIdUpdate: (@Sendable (String) -> Void)? = nil,
        onChunk: (@Sendable (Int, Int) -> Void)? = nil,
        onActivity: (@Sendable () -> Void)? = nil
    ) -> AsyncStream<SSEFrame> {
        AsyncStream { continuation in
            let task = Task {
                var backoffNs: UInt64 = 1_000_000_000
                let maxBackoffNs: UInt64 = 6_000_000_000
                var lastEventId: String? = initialLastEventId

                while !Task.isCancelled {
                    do {
                        // A full refresh fetched since the last frame is newer than that frame.
                        // Resuming from it stops the host replaying events the refresh covers.
                        let resumeId = latestEventId?() ?? lastEventId
                        let request = Self.makeRequest(
                            url: url,
                            bearerToken: bearerToken,
                            lastEventId: resumeId,
                            additionalHeaders: additionalHeaders
                        )

                        let events = openChunkStream(for: request)
                        var connectedAt: Date?
                        var decoder = SSEChunkDecoder()

                        defer {
                            if let connectedAt, Date().timeIntervalSince(connectedAt) >= 5 {
                                backoffNs = 1_000_000_000
                            }
                        }

                        for try await event in events {
                            if Task.isCancelled { break }
                            switch event {
                            case .connected:
                                // The retry delay resets only once a stream has stayed up a while, so a
                                // stream that connects and drops at once backs off instead of cycling.
                                connectedAt = Date()
                                onActivity?()
                                onStateChange?(true, nil)
                            case .chunk(let data):
                                onActivity?()
                                let frames = decoder.feed(data)
                                onChunk?(data.count, frames.count)
                                for frame in frames {
                                    if let id = frame.id, !id.isEmpty {
                                        lastEventId = id
                                        onEventIdUpdate?(id)
                                    }
                                    if let retryMs = frame.retry {
                                        backoffNs = UInt64(max(500, min(retryMs, 3_000))) * 1_000_000
                                    }
                                    continuation.yield(frame)
                                }
                            }
                        }

                        for finalFrame in decoder.finish() {
                            if let id = finalFrame.id, !id.isEmpty {
                                lastEventId = id
                                onEventIdUpdate?(id)
                            }
                            continuation.yield(finalFrame)
                        }
                        if !Task.isCancelled {
                            onStateChange?(false, "Stream closed")
                        }
                    } catch {
                        if Task.isCancelled { break }
                        onStateChange?(false, error.localizedDescription)
                    }

                    guard !Task.isCancelled else { break }
                    let jitterFactor = Double.random(in: 0.85...1.20)
                    let sleepNs = UInt64(Double(backoffNs) * jitterFactor)
                    try? await Task.sleep(nanoseconds: sleepNs)
                    backoffNs = min(backoffNs * 2, maxBackoffNs)
                }

                continuation.finish()
            }

            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }
}
