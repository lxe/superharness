import CryptoKit
import Foundation
@testable import TailcatKit
import XCTest

/// Live end-to-end integration tests against a real Go `tailcat v0.8.0 serve` server.
/// Activated when `TAILCAT_E2E_ADDR` (and optional `TAILCAT_E2E_PORT`) are present in environment.
final class LiveTailcatE2ETests: XCTestCase {
    struct StdoutLogger: LogSink {
        func log(_ message: String) {
            fputs("[TailcatKit] \(message)\n", stderr)
            fflush(stderr)
        }
    }

    func testLiveHTTPGetPostLargeDownloadSSEAndConcurrency() async throws {
        guard let rawAddr = ProcessInfo.processInfo.environment["TAILCAT_E2E_ADDR"], !rawAddr.isEmpty else {
            return // Offline unit test run
        }
        let port = UInt16(ProcessInfo.processInfo.environment["TAILCAT_E2E_PORT"] ?? "18899") ?? 18899
        let addr = try XCTUnwrap(TailcatAddress(rawValue: rawAddr))
        let client = try TailcatClient(address: addr, logger: StdoutLogger())
        defer {
            Task { await client.close() }
        }

        // 1. Meow ping
        fputs("[E2E] 1. ping...\n", stderr); fflush(stderr)
        let rtt = try await client.ping(timeout: .seconds(15))
        fputs("[E2E] 1. ping OK rtt=\(rtt)\n", stderr); fflush(stderr)
        XCTAssertGreaterThanOrEqual(rtt, .zero)

        // 2. Simple HTTP GET /health
        fputs("[E2E] 2. GET /health...\n", stderr); fflush(stderr)
        let healthResp = try await Self.httpExchange(
            client: client,
            port: port,
            request: Data("GET /health HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".utf8)
        )
        fputs("[E2E] 2. GET /health OK (\(healthResp.count) bytes)\n", stderr); fflush(stderr)
        let healthText = String(decoding: healthResp, as: UTF8.self)
        XCTAssertTrue(healthText.contains("200 OK"), "unexpected response: \(healthText.prefix(200))")
        XCTAssertTrue(healthText.contains("\"ok\":true"), "unexpected body: \(healthText)")

        // 3. HTTP POST /echo with 256 KB binary payload
        fputs("[E2E] 3. POST /echo 256KB...\n", stderr); fflush(stderr)
        var postBody = Data(count: 256 * 1024)
        for i in 0..<postBody.count { postBody[i] = UInt8((i &* 131 &+ 17) & 0xFF) }
        let expectedPostHash = SHA256.hash(data: postBody).compactMap { String(format: "%02x", $0) }.joined()
        var postReq = Data("POST /echo HTTP/1.1\r\nHost: localhost\r\nContent-Length: \(postBody.count)\r\nConnection: close\r\n\r\n".utf8)
        postReq.append(postBody)
        let postResp = try await Self.httpExchange(client: client, port: port, request: postReq)
        fputs("[E2E] 3. POST /echo OK (\(postResp.count) bytes)\n", stderr); fflush(stderr)
        let postRespBody = try XCTUnwrap(splitHTTPBody(postResp))
        let gotPostHash = SHA256.hash(data: postRespBody).compactMap { String(format: "%02x", $0) }.joined()
        XCTAssertEqual(postRespBody.count, postBody.count)
        XCTAssertEqual(gotPostHash, expectedPostHash)

        // 4. Large 2 MB HTTP GET /large download
        fputs("[E2E] 4. GET /large 2MB...\n", stderr); fflush(stderr)
        let largeResp = try await Self.httpExchange(
            client: client,
            port: port,
            request: Data("GET /large HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".utf8)
        )
        fputs("[E2E] 4. GET /large OK (\(largeResp.count) bytes)\n", stderr); fflush(stderr)
        let largeBody = try XCTUnwrap(splitHTTPBody(largeResp))
        XCTAssertEqual(largeBody.count, 2 * 1024 * 1024)
        var expectedLarge = Data(count: 2 * 1024 * 1024)
        for i in 0..<expectedLarge.count { expectedLarge[i] = UInt8((i &* 73 &+ 19) & 0xFF) }
        XCTAssertEqual(largeBody, expectedLarge)

        // 5. Streaming SSE GET /sse (5 incremental events)
        fputs("[E2E] 5. GET /sse...\n", stderr); fflush(stderr)
        let sseResp = try await Self.httpExchange(
            client: client,
            port: port,
            request: Data("GET /sse HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".utf8)
        )
        fputs("[E2E] 5. GET /sse OK (\(sseResp.count) bytes)\n", stderr); fflush(stderr)
        let sseText = String(decoding: sseResp, as: UTF8.self)
        for idx in 1...5 {
            XCTAssertTrue(sseText.contains("data: tick-\(idx)"), "missing tick-\(idx) in SSE stream")
        }

        // 6. 6 concurrent connections over the same TailcatClient
        fputs("[E2E] 6. 6 concurrent GETs...\n", stderr); fflush(stderr)
        try await withThrowingTaskGroup(of: Int.self) { group in
            for idx in 1...6 {
                group.addTask {
                    let resp = try await Self.httpExchange(
                        client: client,
                        port: port,
                        request: Data("GET /health?n=\(idx) HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n".utf8)
                    )
                    let txt = String(decoding: resp, as: UTF8.self)
                    XCTAssertTrue(txt.contains("\"ok\":true"))
                    return idx
                }
            }
            var seen = Set<Int>()
            for try await idx in group { seen.insert(idx) }
            XCTAssertEqual(seen.count, 6)
        }
        fputs("[E2E] 6. 6 concurrent GETs OK!\n", stderr); fflush(stderr)

        // 7. Report transport path (Direct UDP or DERP)
        let pathInfo = try await client.path(timeout: .seconds(5))
        fputs("[E2E] 7. PATH: isDirect=\(pathInfo.isDirect) endpoint=\(pathInfo.endpoint ?? "nil") relay=\(pathInfo.relayRegionCode ?? "nil") rtt=\(pathInfo.latency)\n", stderr); fflush(stderr)
    }

    private static func httpExchange(client: TailcatClient, port: UInt16, request: Data) async throws -> Data {
        let conn = try await client.connect(port: port, timeout: .seconds(15))
        defer { Task { await conn.close() } }
        try await conn.send(request, timeout: .seconds(20))
        var out = Data()
        for try await chunk in conn.incoming {
            out.append(chunk)
        }
        return out
    }

    private func splitHTTPBody(_ raw: Data) -> Data? {
        let sep = Data("\r\n\r\n".utf8)
        guard let range = raw.range(of: sep) else { return nil }
        return Data(raw[range.upperBound...])
    }
}
