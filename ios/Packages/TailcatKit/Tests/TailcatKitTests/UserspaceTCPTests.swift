import Foundation
@testable import TailcatKit
import XCTest

final class UserspaceTCPTests: XCTestCase {

    func testIPv6TCPCodecAndChecksum() {
        let src = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0x11, count: 32))
        let dst = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0x22, count: 32))

        let seg = TCPSegment(
            srcPort: 41234,
            dstPort: 47890,
            seq: 0xFFFF_FFFE,
            ack: 0x0000_0042,
            flags: TCPSegment.flagSYN | TCPSegment.flagACK,
            window: 32768,
            mssOption: 1220,
            windowScaleOption: 4,
            payload: Data("hello tailcat".utf8)
        )
        let pkt = seg.encodeIPv6Packet(srcIP: src, dstIP: dst)
        let decoded = TCPSegment.decodeIPv6Packet(pkt, expectedSrcIP: src, expectedDstIP: dst)
        XCTAssertNotNil(decoded)
        XCTAssertEqual(decoded?.srcPort, 41234)
        XCTAssertEqual(decoded?.dstPort, 47890)
        XCTAssertEqual(decoded?.seq, 0xFFFF_FFFE)
        XCTAssertEqual(decoded?.ack, 0x0000_0042)
        XCTAssertEqual(decoded?.mssOption, 1220)
        XCTAssertEqual(decoded?.windowScaleOption, 4)
        XCTAssertEqual(decoded?.payload, Data("hello tailcat".utf8))

        // Corrupted bit must fail checksum verification
        var corrupted = pkt
        corrupted[pkt.count - 1] ^= 0x80
        XCTAssertNil(TCPSegment.decodeIPv6Packet(corrupted, expectedSrcIP: src, expectedDstIP: dst))
    }

    /// Simulates a remote TCP echo server over raw IPv6 packets with deliberate out-of-order
    /// delivery and packet drops to exercise reassembly, fast retransmit, RTO, and half-close.
    func testSimulatedTCPEchoWithReorderingAndLoss() async throws {
        let clientIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0xAA, count: 32))
        let serverIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0xBB, count: 32))

        let peer = MockEchoTCPPeer(serverIP: serverIP, clientIP: clientIP, dropEveryNthFromClient: 17, reorderServerSegments: true)
        let stack = UserspaceTCPStack(localIP: clientIP, remoteIP: serverIP) { pkt in
            peer.onPacketFromClient(pkt)
        }
        peer.deliverToClient = { pkt in
            stack.receiveIPPacket(pkt)
        }
        defer { stack.closeAll() }

        let handle = try await stack.connect(remotePort: 47890, timeout: .seconds(5))
        let conn = Connection(stream: handle)

        // Send 128 KB payload (spans >100 MSS segments, exercises sliding window + loss recovery + OOO reassembly)
        var mutablePayload = Data(count: 128 * 1024)
        for i in 0..<mutablePayload.count { mutablePayload[i] = UInt8((i &* 31 &+ 7) & 0xFF) }
        let payload = mutablePayload

        async let writeTask: Void = {
            try await conn.send(payload, timeout: .seconds(15))
            try await conn.closeWrite(timeout: .seconds(5))
        }()

        var received = Data()
        for try await chunk in conn.incoming {
            received.append(chunk)
        }
        try await writeTask

        XCTAssertEqual(received.count, payload.count)
        XCTAssertEqual(received, payload)
        await conn.close()
    }

    func testConnectionRefusedOnRST() async {
        let clientIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0xCC, count: 32))
        let serverIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0xDD, count: 32))

        final class Box: @unchecked Sendable { var stack: UserspaceTCPStack? }
        let box = Box()
        let stack = UserspaceTCPStack(localIP: clientIP, remoteIP: serverIP) { pkt in
            guard let seg = TCPSegment.decodeIPv6Packet(pkt, expectedSrcIP: clientIP, expectedDstIP: serverIP),
                  seg.isSYN else { return }
            let rst = TCPSegment(
                srcPort: seg.dstPort,
                dstPort: seg.srcPort,
                seq: 0,
                ack: seg.seq &+ 1,
                flags: TCPSegment.flagRST | TCPSegment.flagACK,
                window: 0,
                mssOption: nil,
                windowScaleOption: nil,
                payload: Data()
            )
            box.stack?.receiveIPPacket(rst.encodeIPv6Packet(srcIP: serverIP, dstIP: clientIP))
        }
        box.stack = stack
        defer { stack.closeAll() }

        do {
            _ = try await stack.connect(remotePort: 9999, timeout: .seconds(2))
            XCTFail("expected connection refused")
        } catch let err as TailcatError {
            guard case .networkError = err else {
                return XCTFail("expected networkError, got \(err)")
            }
        } catch {
            XCTFail("unexpected error \(error)")
        }
    }

    /// Verifies RFC 6298 initial RTO (>= 1.0s) and `notePeerRTT(_:)` prevent spurious SYN
    /// retransmissions on high-RTT links such as satellite plane Wi-Fi (~650ms RTT).
    func testHighRTTPeerDoesNotSpuriouslyRetransmitSYN() async throws {
        let clientIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0x33, count: 32))
        let serverIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: Data(repeating: 0x44, count: 32))

        final class Counter: @unchecked Sendable {
            private let lock = NSLock()
            var synCount = 0
            var stack: UserspaceTCPStack?
            func recordSYN() -> Int {
                lock.lock()
                defer { lock.unlock() }
                synCount += 1
                return synCount
            }
        }
        let counter = Counter()
        let peerQueue = DispatchQueue(label: "test.highrtt.peer")

        let stack = UserspaceTCPStack(localIP: clientIP, remoteIP: serverIP) { pkt in
            guard let seg = TCPSegment.decodeIPv6Packet(pkt, expectedSrcIP: clientIP, expectedDstIP: serverIP) else { return }
            if seg.isSYN && !seg.isACK {
                let count = counter.recordSYN()
                if count == 1 {
                    // Simulate a 650ms RTT link (would have triggered spurious retransmit under old 400ms RTO)
                    peerQueue.asyncAfter(deadline: .now() + .milliseconds(650)) {
                        let synAck = TCPSegment(
                            srcPort: seg.dstPort,
                            dstPort: seg.srcPort,
                            seq: 1000,
                            ack: seg.seq &+ 1,
                            flags: TCPSegment.flagSYN | TCPSegment.flagACK,
                            window: 16384,
                            mssOption: 1220,
                            windowScaleOption: 4,
                            payload: Data()
                        )
                        counter.stack?.receiveIPPacket(synAck.encodeIPv6Packet(srcIP: serverIP, dstIP: clientIP))
                    }
                }
            }
        }
        counter.stack = stack
        defer { stack.closeAll() }

        // Seed stack with observed meow RTT (~0.7s) as TailcatClient does after handshake
        stack.notePeerRTT(0.7)

        let handle = try await stack.connect(remotePort: 47890, timeout: .seconds(5))
        XCTAssertEqual(counter.synCount, 1, "SYN must not spuriously retransmit on a 650ms RTT link")
        await handle.close()
    }
}

/// Minimal in-memory TCP echo server for testing `UserspaceTCPStack` deterministically.
private final class MockEchoTCPPeer: @unchecked Sendable {
    let serverIP: [UInt8]
    let clientIP: [UInt8]
    let dropEveryNthFromClient: Int
    let reorderServerSegments: Bool
    var deliverToClient: (@Sendable (Data) -> Void)?

    private let queue = DispatchQueue(label: "mock.tcp.peer")
    private var serverISN: UInt32 = 0xFFFF_F000 // intentionally near 32-bit wraparound!
    private var serverSeq: UInt32 = 0
    private var clientNextSeq: UInt32 = 0
    private var packetCounter = 0
    private var established = false
    private var heldSegment: Data?

    init(serverIP: [UInt8], clientIP: [UInt8], dropEveryNthFromClient: Int, reorderServerSegments: Bool) {
        self.serverIP = serverIP
        self.clientIP = clientIP
        self.dropEveryNthFromClient = dropEveryNthFromClient
        self.reorderServerSegments = reorderServerSegments
    }

    func onPacketFromClient(_ pkt: Data) {
        guard let seg = TCPSegment.decodeIPv6Packet(pkt, expectedSrcIP: clientIP, expectedDstIP: serverIP) else { return }
        queue.async { [self] in
            if seg.isSYN && !established {
                established = true
                clientNextSeq = seg.seq &+ 1
                serverSeq = serverISN &+ 1
                let synAck = TCPSegment(
                    srcPort: seg.dstPort,
                    dstPort: seg.srcPort,
                    seq: serverISN,
                    ack: clientNextSeq,
                    flags: TCPSegment.flagSYN | TCPSegment.flagACK,
                    window: 16384,
                    mssOption: 1220,
                    windowScaleOption: 4,
                    payload: Data()
                )
                deliverToClient?(synAck.encodeIPv6Packet(srcIP: serverIP, dstIP: clientIP))
                return
            }

            guard established else { return }
            if !seg.payload.isEmpty {
                packetCounter += 1
                if dropEveryNthFromClient > 0 && packetCounter % dropEveryNthFromClient == 0 {
                    // Simulate packet drop; client must recover via dup-ACK or RTO!
                    return
                }
            }

            if seg.seq == clientNextSeq {
                if !seg.payload.isEmpty {
                    clientNextSeq &+= UInt32(seg.payload.count)
                    let echo = TCPSegment(
                        srcPort: seg.dstPort,
                        dstPort: seg.srcPort,
                        seq: serverSeq,
                        ack: clientNextSeq,
                        flags: TCPSegment.flagACK | TCPSegment.flagPSH,
                        window: 16384,
                        mssOption: nil,
                        windowScaleOption: nil,
                        payload: seg.payload
                    )
                    serverSeq &+= UInt32(seg.payload.count)
                    let raw = echo.encodeIPv6Packet(srcIP: serverIP, dstIP: clientIP)
                    if reorderServerSegments {
                        if let held = heldSegment {
                            heldSegment = nil
                            deliverToClient?(raw)
                            deliverToClient?(held)
                        } else {
                            heldSegment = raw
                        }
                    } else {
                        deliverToClient?(raw)
                    }
                }
                if seg.isFIN {
                    clientNextSeq &+= 1
                    if let held = heldSegment {
                        heldSegment = nil
                        deliverToClient?(held)
                    }
                    let finAck = TCPSegment(
                        srcPort: seg.dstPort,
                        dstPort: seg.srcPort,
                        seq: serverSeq,
                        ack: clientNextSeq,
                        flags: TCPSegment.flagFIN | TCPSegment.flagACK,
                        window: 16384,
                        mssOption: nil,
                        windowScaleOption: nil,
                        payload: Data()
                    )
                    serverSeq &+= 1
                    deliverToClient?(finAck.encodeIPv6Packet(srcIP: serverIP, dstIP: clientIP))
                }
            } else if !seg.payload.isEmpty {
                // Out of order from client due to our simulated drop: send dup-ACK for clientNextSeq
                if let held = heldSegment {
                    heldSegment = nil
                    deliverToClient?(held)
                }
                let dupAck = TCPSegment(
                    srcPort: seg.dstPort,
                    dstPort: seg.srcPort,
                    seq: serverSeq,
                    ack: clientNextSeq,
                    flags: TCPSegment.flagACK,
                    window: 16384,
                    mssOption: nil,
                    windowScaleOption: nil,
                    payload: Data()
                )
                deliverToClient?(dupAck.encodeIPv6Packet(srcIP: serverIP, dstIP: clientIP))
            }
        }
    }
}
