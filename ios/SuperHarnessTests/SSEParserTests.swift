import XCTest
@testable import SuperHarness

final class SSEParserTests: XCTestCase {
    func testParsesEventTypeAndMultilineDataAndIgnoresComments() {
        var parser = SSEParser()
        let raw = """
        : keep-alive heartbeat
        event: stream
        id: evt-42
        retry: 3000
        data: {"line":1}
        data: {"line":2}

        """

        let frames = parser.feed(chunk: raw)
        XCTAssertEqual(frames.count, 1)
        XCTAssertEqual(frames[0].event, "stream")
        XCTAssertEqual(frames[0].id, "evt-42")
        XCTAssertEqual(frames[0].retry, 3000)
        XCTAssertEqual(frames[0].data, "{\"line\":1}\n{\"line\":2}")
    }

    func testHandlesCRLFAndDefaultMessageEvent() {
        var parser = SSEParser()
        XCTAssertNil(parser.feed(line: "data: hello\r"))
        XCTAssertNil(parser.feed(line: "data: world\r"))
        let frame = parser.feed(line: "\r")
        XCTAssertEqual(frame, SSEFrame(event: "message", data: "hello\nworld"))
    }

    func testMultipleSequentialEventsResetStateProperly() {
        var parser = SSEParser()
        let chunk = "event: connected\ndata: {\"ok\":true}\n\n: comment\ndata: second\n\n"
        let frames = parser.feed(chunk: chunk)
        XCTAssertEqual(frames.count, 2)
        XCTAssertEqual(frames[0], SSEFrame(event: "connected", data: "{\"ok\":true}"))
        XCTAssertEqual(frames[1], SSEFrame(event: "message", data: "second"))
    }

    func testFlushEmitsTrailingEventWithoutBlankLine() {
        var parser = SSEParser()
        _ = parser.feed(line: "event: usage")
        _ = parser.feed(line: "data: {\"ok\":1}")
        let frame = parser.flush()
        XCTAssertEqual(frame, SSEFrame(event: "usage", data: "{\"ok\":1}"))
        XCTAssertNil(parser.flush())
    }

    func testTracksLastEventIdAcrossFramesAndParsesResyncRequired() {
        var parser = SSEParser()
        let chunk = """
        id: 101
        event: connected
        data: {"ok":true,"protocolVersion":1,"seq":101}

        id: 250
        event: resync_required
        data: {"reason":"buffer_gap","lastSeq":101,"currentSeq":250}

        event: sessions
        data: {"sessions":[]}

        """
        let frames = parser.feed(chunk: chunk)
        XCTAssertEqual(frames.count, 3)
        XCTAssertEqual(frames[0].id, "101")
        XCTAssertEqual(frames[1].event, "resync_required")
        XCTAssertEqual(frames[1].id, "250")
        // Per SSE spec, frames without an id field preserve the last seen event ID
        XCTAssertEqual(frames[2].id, "250")
        XCTAssertEqual(parser.lastEventId, "250")

        let url = URL(string: "http://100.64.0.10:47890/api/events?clientId=abc")!
        let req = SSEClient.makeRequest(
            url: url,
            bearerToken: "tok",
            lastEventId: parser.lastEventId,
            additionalHeaders: ["X-SuperHarness-Transport": "tailcat"]
        )
        XCTAssertEqual(req.value(forHTTPHeaderField: "Last-Event-ID"), "250")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Authorization"), "Bearer tok")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Accept"), "text/event-stream")
        XCTAssertEqual(req.value(forHTTPHeaderField: "Accept-Encoding"), "gzip")
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-SuperHarness-Transport"), "tailcat")
    }

    func testChunkDecoderHandlesSplitLinesAndMultiByteUTF8AcrossChunks() {
        var decoder = SSEChunkDecoder()
        let full = Data("id: 7\nevent: transcript_delta\ndata: {\"text\":\"rocket 🚀 日本語\"}\n\n".utf8)
        // Split right inside the 4-byte UTF-8 rocket emoji!
        let splitIdx = full.firstIndex(of: 0xF0)! + 2
        let part1 = full.subdata(in: 0..<splitIdx)
        let part2 = full.subdata(in: splitIdx..<full.count)

        XCTAssertTrue(decoder.feed(part1).isEmpty)
        let frames = decoder.feed(part2)
        XCTAssertEqual(frames.count, 1)
        XCTAssertEqual(frames[0].id, "7")
        XCTAssertEqual(frames[0].event, "transcript_delta")
        XCTAssertEqual(frames[0].data, "{\"text\":\"rocket 🚀 日本語\"}")
    }

    func testSSEClientStreamsChunkedFramesEndToEndViaMockProtocol() async {
        final class MockSSEProtocol: URLProtocol {
            nonisolated(unsafe) static var capturedAcceptEncoding: String?

            override class func canInit(with request: URLRequest) -> Bool { true }
            override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

            override func startLoading() {
                Self.capturedAcceptEncoding = request.value(forHTTPHeaderField: "Accept-Encoding")
                let response = HTTPURLResponse(
                    url: request.url!,
                    statusCode: 200,
                    httpVersion: "HTTP/1.1",
                    headerFields: ["Content-Type": "text/event-stream"]
                )!
                client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
                client?.urlProtocol(self, didLoad: Data("id: 1\nevent: connected\ndata: {\"ok\":true}\n\nid: 2\nevent: ".utf8))
                client?.urlProtocol(self, didLoad: Data("transcript_delta\ndata: {\"sessionId\":\"s1\"}\n\n".utf8))
                client?.urlProtocolDidFinishLoading(self)
            }

            override func stopLoading() {}
        }

        let cfg = URLSessionConfiguration.ephemeral
        cfg.protocolClasses = [MockSSEProtocol.self]
        let session = URLSession(configuration: cfg)
        let client = SSEClient(session: session)
        let url = URL(string: "http://127.0.0.1:47890/api/events?clientId=test&delta=1")!

        let received = LockedFramesBox()
        let stream = client.stream(
            url: url,
            bearerToken: "secret",
            onChunk: { bytes, frames in
                received.recordChunk(bytes: bytes, frames: frames)
            }
        )

        var collected: [SSEFrame] = []
        for await frame in stream {
            collected.append(frame)
            if collected.count == 2 { break }
        }

        XCTAssertEqual(MockSSEProtocol.capturedAcceptEncoding, "gzip")
        XCTAssertEqual(collected.count, 2)
        XCTAssertEqual(collected[0].event, "connected")
        XCTAssertEqual(collected[1].event, "transcript_delta")
        XCTAssertEqual(collected[1].id, "2")
        // URLSession delivers whole Data chunks (1 or 2 chunks, never 1-byte-at-a-time).
        XCTAssertGreaterThanOrEqual(received.chunkCount, 1)
        XCTAssertLessThanOrEqual(received.chunkCount, 2)
        XCTAssertGreaterThan(received.totalBytes, 80)
    }

    func testSyncMetricsRecorderComputesPercentilesAndThrottlesFlushes() {
        let recorder = SyncMetricsRecorder()
        for ms in [10.0, 20.0, 30.0, 40.0, 100.0] {
            recorder.recordRest(rttMs: ms, decodeMs: ms / 10.0)
        }
        recorder.recordSseChunk(bytes: 4096, frames: 3)
        recorder.recordDeltaApplied()
        recorder.recordDeltaApplied()
        recorder.recordDeltaFallback()

        let snap = recorder.snapshot(clientId: "phone-1", transport: "tailcat", appVersion: "0.1.12")
        XCTAssertEqual(snap.restCount, 5)
        XCTAssertEqual(snap.restP50Ms, 30.0)
        XCTAssertEqual(snap.restP95Ms, 100.0)
        XCTAssertEqual(snap.decodeP50Ms, 3.0)
        XCTAssertEqual(snap.sseChunks, 1)
        XCTAssertEqual(snap.sseFrames, 3)
        XCTAssertEqual(snap.sseBytes, 4096)
        XCTAssertEqual(snap.deltaApplied, 2)
        XCTAssertEqual(snap.deltaFallback, 1)

        // First claim succeeds, immediate second claim is throttled by minIntervalSeconds
        XCTAssertNotNil(recorder.claimSnapshotIfDue(clientId: "phone-1", transport: "tailcat", minIntervalSeconds: 60))
        recorder.recordDeltaApplied()
        XCTAssertNil(recorder.claimSnapshotIfDue(clientId: "phone-1", transport: "tailcat", minIntervalSeconds: 60))
    }
}

private final class LockedFramesBox: @unchecked Sendable {
    private let lock = NSLock()
    private var chunks = 0
    private var bytes = 0

    var chunkCount: Int {
        lock.lock()
        defer { lock.unlock() }
        return chunks
    }

    var totalBytes: Int {
        lock.lock()
        defer { lock.unlock() }
        return bytes
    }

    func recordChunk(bytes: Int, frames: Int) {
        lock.lock()
        chunks += 1
        self.bytes += bytes
        lock.unlock()
    }
}
