import Foundation

// MARK: - Modular 32-bit TCP Sequence Comparison

@inline(__always)
func seqLT(_ a: UInt32, _ b: UInt32) -> Bool { Int32(bitPattern: a &- b) < 0 }

@inline(__always)
func seqLE(_ a: UInt32, _ b: UInt32) -> Bool { Int32(bitPattern: a &- b) <= 0 }

@inline(__always)
func seqGT(_ a: UInt32, _ b: UInt32) -> Bool { Int32(bitPattern: a &- b) > 0 }

@inline(__always)
func seqGE(_ a: UInt32, _ b: UInt32) -> Bool { Int32(bitPattern: a &- b) >= 0 }

// MARK: - IPv6 + TCP Packet Codec (RFC 8200 + RFC 9293)

struct TCPSegment: Sendable {
    static let flagFIN: UInt8 = 0x01
    static let flagSYN: UInt8 = 0x02
    static let flagRST: UInt8 = 0x04
    static let flagPSH: UInt8 = 0x08
    static let flagACK: UInt8 = 0x10

    var srcPort: UInt16
    var dstPort: UInt16
    var seq: UInt32
    var ack: UInt32
    var flags: UInt8
    var window: UInt16
    var mssOption: UInt16?
    var windowScaleOption: UInt8?
    var payload: Data

    var isFIN: Bool { (flags & Self.flagFIN) != 0 }
    var isSYN: Bool { (flags & Self.flagSYN) != 0 }
    var isRST: Bool { (flags & Self.flagRST) != 0 }
    var isACK: Bool { (flags & Self.flagACK) != 0 }

    /// Computes RFC 9293 TCP checksum over IPv6 pseudo-header + TCP segment bytes (checksum field assumed zero).
    static func ipv6TCPChecksum(srcIP: [UInt8], dstIP: [UInt8], tcpBytes: [UInt8]) -> UInt16 {
        var sum: UInt32 = 0

        @inline(__always)
        func addBytes(_ b: [UInt8]) {
            var i = 0
            while i + 1 < b.count {
                sum &+= (UInt32(b[i]) << 8) | UInt32(b[i + 1])
                i += 2
            }
            if i < b.count {
                sum &+= UInt32(b[i]) << 8
            }
        }

        addBytes(srcIP)
        addBytes(dstIP)
        let len = UInt32(tcpBytes.count)
        sum &+= (len >> 16) & 0xFFFF
        sum &+= len & 0xFFFF
        sum &+= 6 // Next Header = TCP
        addBytes(tcpBytes)

        while (sum >> 16) != 0 {
            sum = (sum & 0xFFFF) &+ (sum >> 16)
        }
        return ~UInt16(truncatingIfNeeded: sum)
    }

    func encodeIPv6Packet(srcIP: [UInt8], dstIP: [UInt8]) -> Data {
        var options = [UInt8]()
        if let mss = mssOption {
            options.append(contentsOf: [2, 4, UInt8(mss >> 8), UInt8(mss & 0xFF)])
        }
        if let ws = windowScaleOption {
            options.append(contentsOf: [1, 3, 3, ws])
        }
        while options.count % 4 != 0 {
            options.append(0)
        }

        let tcpHeaderLen = 20 + options.count
        let tcpTotalLen = tcpHeaderLen + payload.count
        var tcp = [UInt8](repeating: 0, count: tcpTotalLen)

        tcp[0] = UInt8(srcPort >> 8); tcp[1] = UInt8(srcPort & 0xFF)
        tcp[2] = UInt8(dstPort >> 8); tcp[3] = UInt8(dstPort & 0xFF)
        tcp[4] = UInt8(truncatingIfNeeded: seq >> 24)
        tcp[5] = UInt8(truncatingIfNeeded: seq >> 16)
        tcp[6] = UInt8(truncatingIfNeeded: seq >> 8)
        tcp[7] = UInt8(truncatingIfNeeded: seq)
        tcp[8] = UInt8(truncatingIfNeeded: ack >> 24)
        tcp[9] = UInt8(truncatingIfNeeded: ack >> 16)
        tcp[10] = UInt8(truncatingIfNeeded: ack >> 8)
        tcp[11] = UInt8(truncatingIfNeeded: ack)
        tcp[12] = UInt8((tcpHeaderLen / 4) << 4)
        tcp[13] = flags
        tcp[14] = UInt8(window >> 8); tcp[15] = UInt8(window & 0xFF)

        if !options.isEmpty {
            tcp.replaceSubrange(20..<(20 + options.count), with: options)
        }
        if !payload.isEmpty {
            tcp.replaceSubrange(tcpHeaderLen..<tcpTotalLen, with: payload)
        }

        let checksum = Self.ipv6TCPChecksum(srcIP: srcIP, dstIP: dstIP, tcpBytes: tcp)
        tcp[16] = UInt8(checksum >> 8)
        tcp[17] = UInt8(checksum & 0xFF)

        var pkt = [UInt8](repeating: 0, count: 40 + tcpTotalLen)
        pkt[0] = 0x60 // IPv6 version 6
        pkt[4] = UInt8((tcpTotalLen >> 8) & 0xFF)
        pkt[5] = UInt8(tcpTotalLen & 0xFF)
        pkt[6] = 6 // Next Header: TCP
        pkt[7] = 64 // Hop Limit
        pkt.replaceSubrange(8..<24, with: srcIP)
        pkt.replaceSubrange(24..<40, with: dstIP)
        pkt.replaceSubrange(40..<(40 + tcpTotalLen), with: tcp)
        return Data(pkt)
    }

    static func decodeIPv6Packet(_ data: Data, expectedSrcIP: [UInt8]?, expectedDstIP: [UInt8]?) -> TCPSegment? {
        guard data.count >= 60 else { return nil }
        let bytes = [UInt8](data)
        guard (bytes[0] >> 4) == 6 else { return nil }
        let payloadLen = (Int(bytes[4]) << 8) | Int(bytes[5])
        guard bytes[6] == 6, payloadLen >= 20, 40 + payloadLen <= bytes.count else { return nil }

        let srcIP = Array(bytes[8..<24])
        let dstIP = Array(bytes[24..<40])
        if let expectedSrcIP, srcIP != expectedSrcIP { return nil }
        if let expectedDstIP, dstIP != expectedDstIP { return nil }

        var tcp = Array(bytes[40..<(40 + payloadLen)])
        let receivedChecksum = (UInt16(tcp[16]) << 8) | UInt16(tcp[17])
        tcp[16] = 0; tcp[17] = 0
        let computed = ipv6TCPChecksum(srcIP: srcIP, dstIP: dstIP, tcpBytes: tcp)
        guard receivedChecksum == computed else { return nil }

        let headerWords = Int(tcp[12] >> 4)
        let headerLen = headerWords * 4
        guard headerLen >= 20, headerLen <= tcp.count else { return nil }

        let srcPort = (UInt16(tcp[0]) << 8) | UInt16(tcp[1])
        let dstPort = (UInt16(tcp[2]) << 8) | UInt16(tcp[3])
        let seq = (UInt32(tcp[4]) << 24) | (UInt32(tcp[5]) << 16) | (UInt32(tcp[6]) << 8) | UInt32(tcp[7])
        let ack = (UInt32(tcp[8]) << 24) | (UInt32(tcp[9]) << 16) | (UInt32(tcp[10]) << 8) | UInt32(tcp[11])
        let flags = tcp[13]
        let window = (UInt16(tcp[14]) << 8) | UInt16(tcp[15])

        var mssOpt: UInt16?
        var wsOpt: UInt8?
        var optIdx = 20
        while optIdx < headerLen {
            let kind = tcp[optIdx]
            if kind == 0 { break } // EOL
            if kind == 1 { optIdx += 1; continue } // NOP
            guard optIdx + 1 < headerLen else { break }
            let optLen = Int(tcp[optIdx + 1])
            guard optLen >= 2, optIdx + optLen <= headerLen else { break }
            if kind == 2, optLen == 4 {
                mssOpt = (UInt16(tcp[optIdx + 2]) << 8) | UInt16(tcp[optIdx + 3])
            } else if kind == 3, optLen == 3 {
                wsOpt = tcp[optIdx + 2]
            }
            optIdx += optLen
        }

        let payload = headerLen < tcp.count ? Data(tcp[headerLen..<tcp.count]) : Data()
        return TCPSegment(
            srcPort: srcPort,
            dstPort: dstPort,
            seq: seq,
            ack: ack,
            flags: flags,
            window: window,
            mssOption: mssOpt,
            windowScaleOption: wsOpt,
            payload: payload
        )
    }
}

// MARK: - Userspace IPv6 + TCP Client Stack

/// Lightweight, RFC-compliant userspace IPv6+TCP client stack for Tailcat tunnels.
/// All connection state runs on a single serial `DispatchQueue` for lock-free, deterministic
/// packet ordering, zero actor reentrancy races, and minimal binary footprint.
final class UserspaceTCPStack: @unchecked Sendable {
    static let ourMSS: Int = 1220 // 1280 IPv6 MTU - 40 IPv6 - 20 TCP
    static let ourWindowScale: UInt8 = 4 // scale factor 16 -> up to 1 MiB
    static let maxReceiveBuffer: Int = 512 * 1024
    static let maxSendBuffer: Int = 512 * 1024
    static let maxOOOSegments: Int = 256
    static let maxRetransmits: Int = 12
    static let tickIntervalMs: Int = 40
    static let delayedAckInterval: TimeInterval = 0.025
    static let timeWaitDuration: TimeInterval = 2.0

    let localIP: [UInt8]
    let remoteIP: [UInt8]
    let localIPString: String
    let remoteIPString: String

    private let queue = DispatchQueue(label: "dev.tailcat.tcp", qos: .userInitiated)
    private let sendIPPacket: @Sendable (Data) -> Void
    private var connections: [UInt16: TCPControlBlock] = [:]
    private var nextEphemeralPort: UInt16
    private var timer: DispatchSourceTimer?
    private var closed = false
    /// Smoothed peer RTT shared across connections (seeded from DERP meow RTT and updated
    /// on SYN-ACK / data ACKs) so high-latency links like plane Wi-Fi never suffer spurious
    /// early SYN/data retransmissions on new connections.
    private var peerRTTEstimate: TimeInterval?

    init(
        localIP: [UInt8],
        remoteIP: [UInt8],
        sendIPPacket: @escaping @Sendable (Data) -> Void
    ) {
        self.localIP = localIP
        self.remoteIP = remoteIP
        self.localIPString = TailcatCrypto.formatIPv6(localIP)
        self.remoteIPString = TailcatCrypto.formatIPv6(remoteIP)
        self.sendIPPacket = sendIPPacket
        self.nextEphemeralPort = UInt16(32768 + (CryptoRandom.uint32() % 28000))
    }

    /// Seeds the stack's peer RTT estimate (e.g. from DERP meow handshake latency) so new TCP
    /// connections start with an accurate initial RTO instead of retransmitting prematurely on
    /// high-RTT satellite or airplane Wi-Fi links.
    func notePeerRTT(_ rtt: TimeInterval) {
        guard rtt.isFinite, rtt > 0 else { return }
        let clamped = max(0.01, min(10.0, rtt))
        queue.async { [weak self] in
            guard let self else { return }
            if let prev = self.peerRTTEstimate {
                self.peerRTTEstimate = 0.75 * prev + 0.25 * clamped
            } else {
                self.peerRTTEstimate = clamped
            }
        }
    }

    /// Initiates a TCP connection to `remotePort` and suspends until the 3-way handshake completes.
    func connect(remotePort: UInt16, timeout: Duration?) async throws -> TCPStreamHandle {
        guard remotePort != 0 else { throw TailcatError.invalidPort }

        let timeoutSecs: TimeInterval = {
            guard let timeout else { return 15.0 }
            return max(0.2, Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18)
        }()

        let dialToken = OneShotResume()
        let portBox = LockedPortBox()

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<TCPStreamHandle, any Error>) in
                queue.async { [weak self] in
                    guard let self else {
                        if dialToken.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    guard !self.closed else {
                        if dialToken.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    guard let localPort = self.allocatePortLocked() else {
                        if dialToken.tryConsume() { cont.resume(throwing: TailcatError.internalError("no ephemeral TCP ports available")) }
                        return
                    }
                    portBox.port = localPort

                    let now = Date()
                    let tcb = TCPControlBlock(
                        localPort: localPort,
                        remotePort: remotePort,
                        iss: CryptoRandom.uint32(),
                        now: now,
                        connectDeadline: now.addingTimeInterval(timeoutSecs),
                        initialRTT: self.peerRTTEstimate,
                        onConnect: { result in
                            if dialToken.tryConsume() {
                                cont.resume(with: result)
                            }
                        }
                    )
                    self.connections[localPort] = tcb
                    self.ensureTimerRunningLocked()
                    self.sendSYNLocked(tcb, now: now)
                }
            }
        } onCancel: {
            if let port = portBox.port {
                queue.async { [weak self] in
                    self?.abortConnectionLocked(localPort: port, sendRST: true, error: CancellationError())
                }
            }
        }
    }

    /// Injects a decrypted IPv6 packet from WireGuard into the TCP stack.
    func receiveIPPacket(_ packet: Data) {
        guard let seg = TCPSegment.decodeIPv6Packet(packet, expectedSrcIP: remoteIP, expectedDstIP: localIP) else {
            return
        }
        queue.async { [weak self] in
            self?.handleSegmentLocked(seg)
        }
    }

    /// Shuts down all TCP connections synchronously, emitting RST packets before transport teardown.
    @discardableResult
    func closeAll() -> Int {
        queue.sync {
            self.closed = true
            let allPorts = Array(self.connections.keys)
            for port in allPorts {
                self.abortConnectionLocked(localPort: port, sendRST: true, error: TailcatError.closed)
            }
            self.connections.removeAll()
            self.stopTimerLocked()
            return allPorts.count
        }
    }

    // MARK: - Operations invoked by TCPStreamHandle

    func receive(localPort: UInt16, maxLength: Int, timeout: Duration?) async throws -> Data {
        guard maxLength > 0 else { throw TailcatError.invalidArgument("maxLength must be positive") }
        let once = OneShotResume()
        let timeoutSecs: TimeInterval? = timeout.map {
            max(0.01, Double($0.components.seconds) + Double($0.components.attoseconds) / 1e18)
        }

        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, any Error>) in
                queue.async { [weak self] in
                    guard let self else {
                        if once.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    guard let tcb = self.connections[localPort] else {
                        if once.tryConsume() { cont.resume(returning: Data()) }
                        return
                    }
                    if tcb.userClosed {
                        if once.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    if tcb.readWaiter != nil {
                        if once.tryConsume() {
                            cont.resume(throwing: TailcatError.invalidArgument("a receive is already in progress"))
                        }
                        return
                    }
                    if !tcb.recvBuffer.isEmpty {
                        let chunk = self.consumeRecvLocked(tcb, maxLength: maxLength)
                        if once.tryConsume() { cont.resume(returning: chunk) }
                        return
                    }
                    if let err = tcb.terminalError {
                        if once.tryConsume() { cont.resume(throwing: err) }
                        return
                    }
                    if tcb.peerFinReceived || tcb.state == .closed || tcb.state == .timeWait {
                        if once.tryConsume() { cont.resume(returning: Data()) }
                        return
                    }

                    let deadline = timeoutSecs.map { Date().addingTimeInterval($0) }
                    tcb.readWaiter = TCPControlBlock.ReadWaiter(
                        maxLength: maxLength,
                        deadline: deadline,
                        resume: { result in
                            if once.tryConsume() { cont.resume(with: result) }
                        }
                    )
                    self.ensureTimerRunningLocked()
                }
            }
        } onCancel: {
            queue.async { [weak self] in
                guard let self, let tcb = self.connections[localPort], let waiter = tcb.readWaiter else { return }
                tcb.readWaiter = nil
                waiter.resume(.failure(CancellationError()))
            }
        }
    }

    func send(localPort: UInt16, data: Data, timeout: Duration?) async throws {
        if data.isEmpty { return }
        let once = OneShotResume()
        let timeoutSecs: TimeInterval? = timeout.map {
            max(0.01, Double($0.components.seconds) + Double($0.components.attoseconds) / 1e18)
        }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
                queue.async { [weak self] in
                    guard let self else {
                        if once.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    guard let tcb = self.connections[localPort] else {
                        if once.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    if tcb.userClosed {
                        if once.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }
                    if tcb.writeWaiter != nil {
                        if once.tryConsume() {
                            cont.resume(throwing: TailcatError.invalidArgument("a write is already in progress"))
                        }
                        return
                    }
                    if let err = tcb.terminalError {
                        if once.tryConsume() { cont.resume(throwing: err) }
                        return
                    }
                    guard tcb.state == .established || tcb.state == .closeWait, !tcb.localFinRequested else {
                        if once.tryConsume() { cont.resume(throwing: TailcatError.closed) }
                        return
                    }

                    let now = Date()
                    var written = 0
                    let avail = max(0, Self.maxSendBuffer - tcb.sendBuffer.count)
                    if avail >= data.count {
                        tcb.sendBuffer.append(data)
                        self.pumpSendLocked(tcb, now: now)
                        if once.tryConsume() { cont.resume() }
                        return
                    }

                    if avail > 0 {
                        tcb.sendBuffer.append(data.prefix(avail))
                        written = avail
                        self.pumpSendLocked(tcb, now: now)
                    }

                    let remaining = Data(data.dropFirst(written))
                    tcb.writeWaiter = TCPControlBlock.WriteWaiter(
                        remaining: remaining,
                        bytesAlreadyQueued: written,
                        deadline: timeoutSecs.map { now.addingTimeInterval($0) },
                        resume: { result in
                            if once.tryConsume() { cont.resume(with: result) }
                        }
                    )
                    self.ensureTimerRunningLocked()
                }
            }
        } onCancel: {
            queue.async { [weak self] in
                guard let self, let tcb = self.connections[localPort], let waiter = tcb.writeWaiter else { return }
                tcb.writeWaiter = nil
                let err: any Error = waiter.bytesAlreadyQueued > 0
                    ? PartialWriteError(bytesWritten: waiter.bytesAlreadyQueued, underlyingError: CancellationError())
                    : CancellationError()
                waiter.resume(.failure(err))
            }
        }
    }

    func closeWrite(localPort: UInt16) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
            queue.async { [weak self] in
                guard let self, let tcb = self.connections[localPort] else {
                    cont.resume()
                    return
                }
                if tcb.writeWaiter != nil {
                    cont.resume(throwing: TailcatError.invalidArgument("a write is already in progress"))
                    return
                }
                if tcb.localFinRequested {
                    cont.resume()
                    return
                }
                tcb.localFinRequested = true
                self.pumpSendLocked(tcb, now: Date())
                cont.resume()
            }
        }
    }

    func closeStream(localPort: UInt16) async {
        await withCheckedContinuation { (cont: CheckedContinuation<Void, Never>) in
            queue.async { [weak self] in
                defer { cont.resume() }
                guard let self, let tcb = self.connections[localPort] else { return }
                tcb.userClosed = true
                if let waiter = tcb.readWaiter {
                    tcb.readWaiter = nil
                    waiter.resume(.failure(TailcatError.closed))
                }
                if let waiter = tcb.writeWaiter {
                    tcb.writeWaiter = nil
                    waiter.resume(.failure(TailcatError.closed))
                }
                switch tcb.state {
                case .synSent:
                    self.abortConnectionLocked(localPort: localPort, sendRST: true, error: TailcatError.closed)
                case .established, .closeWait:
                    if !tcb.recvBuffer.isEmpty {
                        // Unread data discarded on close -> send RST per RFC 1122
                        self.abortConnectionLocked(localPort: localPort, sendRST: true, error: TailcatError.closed)
                    } else {
                        tcb.localFinRequested = true
                        self.pumpSendLocked(tcb, now: Date())
                    }
                case .finWait1, .finWait2, .closing, .lastAck, .timeWait, .closed:
                    break
                }
            }
        }
    }

    // MARK: - Core TCP Protocol Machine (runs strictly on `queue`)

    private func allocatePortLocked() -> UInt16? {
        for _ in 0..<28000 {
            let p = nextEphemeralPort
            nextEphemeralPort = (nextEphemeralPort >= 60999) ? 32768 : (nextEphemeralPort &+ 1)
            if connections[p] == nil { return p }
        }
        return nil
    }

    private func ensureTimerRunningLocked() {
        guard timer == nil, !closed else { return }
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + .milliseconds(Self.tickIntervalMs), repeating: .milliseconds(Self.tickIntervalMs))
        t.setEventHandler { [weak self] in
            self?.tickLocked()
        }
        t.resume()
        timer = t
    }

    private func stopTimerLocked() {
        timer?.cancel()
        timer = nil
    }

    private func emitSegmentLocked(
        tcb: TCPControlBlock,
        seq: UInt32,
        flags: UInt8,
        payload: Data = Data(),
        includeSYNOptions: Bool = false
    ) {
        let rcvWnd = advertisedWindowLocked(tcb)
        let seg = TCPSegment(
            srcPort: tcb.localPort,
            dstPort: tcb.remotePort,
            seq: seq,
            ack: (flags & TCPSegment.flagACK) != 0 ? tcb.rcvNxt : 0,
            flags: flags,
            window: rcvWnd,
            mssOption: includeSYNOptions ? UInt16(Self.ourMSS) : nil,
            windowScaleOption: includeSYNOptions ? Self.ourWindowScale : nil,
            payload: payload
        )
        tcb.lastAdvertisedRcvWnd = UInt32(rcvWnd) << (includeSYNOptions ? 0 : tcb.ourWindowScaleActive)
        tcb.ackPendingSince = nil
        tcb.inOrderUnackedSegments = 0
        let packet = seg.encodeIPv6Packet(srcIP: localIP, dstIP: remoteIP)
        sendIPPacket(packet)
    }

    private func advertisedWindowLocked(_ tcb: TCPControlBlock) -> UInt16 {
        let freeSpace = max(0, Self.maxReceiveBuffer - tcb.recvBuffer.count)
        let scaled = freeSpace >> tcb.ourWindowScaleActive
        return UInt16(min(Int(UInt16.max), scaled))
    }

    private func sendSYNLocked(_ tcb: TCPControlBlock, now: Date) {
        tcb.sndNxt = tcb.iss &+ 1
        tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
        emitSegmentLocked(tcb: tcb, seq: tcb.iss, flags: TCPSegment.flagSYN, includeSYNOptions: true)
    }

    private func handleSegmentLocked(_ seg: TCPSegment) {
        let now = Date()
        guard let tcb = connections[seg.dstPort], tcb.remotePort == seg.srcPort else {
            // Unknown socket: ignore RST, otherwise send RST back.
            if !seg.isRST {
                let rstSeq = seg.isACK ? seg.ack : 0
                let rstAck = seg.isACK ? 0 : (seg.seq &+ UInt32(seg.payload.count) &+ (seg.isSYN ? 1 : 0) &+ (seg.isFIN ? 1 : 0))
                let rstFlags = seg.isACK ? TCPSegment.flagRST : (TCPSegment.flagRST | TCPSegment.flagACK)
                let rst = TCPSegment(
                    srcPort: seg.dstPort, dstPort: seg.srcPort,
                    seq: rstSeq, ack: rstAck, flags: rstFlags, window: 0,
                    mssOption: nil, windowScaleOption: nil, payload: Data()
                )
                sendIPPacket(rst.encodeIPv6Packet(srcIP: localIP, dstIP: remoteIP))
            }
            return
        }

        // Handle SYN-SENT state separately
        if tcb.state == .synSent {
            if seg.isRST {
                if seg.isACK && seg.ack == tcb.sndNxt {
                    abortConnectionLocked(localPort: tcb.localPort, sendRST: false, error: TailcatError.networkError("connection refused by remote port \(tcb.remotePort)"))
                }
                return
            }
            guard seg.isSYN && seg.isACK && seg.ack == tcb.sndNxt else { return }

            tcb.sndUna = seg.ack
            tcb.rcvNxt = seg.seq &+ 1
            if let mss = seg.mssOption {
                tcb.peerMSS = max(536, min(Self.ourMSS, Int(mss)))
            }
            if let peerWS = seg.windowScaleOption {
                tcb.peerWindowScale = min(14, Int(peerWS))
                tcb.ourWindowScaleActive = Int(Self.ourWindowScale)
            } else {
                tcb.peerWindowScale = 0
                tcb.ourWindowScaleActive = 0
            }
            tcb.sndWnd = UInt32(seg.window) << tcb.peerWindowScale
            tcb.cwnd = min(10 * tcb.peerMSS, Self.maxSendBuffer) // RFC 6928 IW10
            if tcb.retransmitCount == 0 {
                let synRTT = now.timeIntervalSince(tcb.synSentAt)
                tcb.updateRTT(sample: synRTT)
                if let srtt = tcb.srtt {
                    self.peerRTTEstimate = srtt
                }
            }
            tcb.retransmitDeadline = nil
            tcb.retransmitCount = 0
            tcb.state = .established

            // Complete 3-way handshake
            emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagACK)

            if let onConnect = tcb.onConnect {
                tcb.onConnect = nil
                let handle = TCPStreamHandle(
                    stack: self,
                    localPort: tcb.localPort,
                    remotePort: tcb.remotePort,
                    localAddress: "[\(localIPString)]:\(tcb.localPort)",
                    remoteAddress: "[\(remoteIPString)]:\(tcb.remotePort)"
                )
                onConnect(.success(handle))
            }
            return
        }

        // TIME-WAIT: ACK duplicate FINs so the server closes cleanly
        if tcb.state == .timeWait {
            if seg.isFIN {
                tcb.timeWaitDeadline = now.addingTimeInterval(Self.timeWaitDuration)
                emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagACK)
            }
            return
        }

        // RST check (must fall in or adjacent to receive window)
        if seg.isRST {
            let maxWnd = UInt32(Self.maxReceiveBuffer)
            if seqGE(seg.seq, tcb.rcvNxt &- 1) && seqLE(seg.seq, tcb.rcvNxt &+ maxWnd) {
                abortConnectionLocked(localPort: tcb.localPort, sendRST: false, error: TailcatError.networkError("connection reset by peer"))
            }
            return
        }

        // Process ACK
        if seg.isACK {
            if seqGT(seg.ack, tcb.sndUna) && seqLE(seg.ack, tcb.sndNxt) {
                let newlyAcked = Int(seg.ack &- tcb.sndUna)
                tcb.sndUna = seg.ack
                tcb.sndWnd = UInt32(seg.window) << tcb.peerWindowScale
                tcb.dupAckCount = 0
                tcb.retransmitCount = 0
                tcb.zeroWindowProbeDeadline = nil

                // Update RTT estimate (Karn's algorithm: only when not retransmitted)
                if let sample = tcb.rttSample, seqGE(seg.ack, sample.endSeq) {
                    tcb.updateRTT(sample: now.timeIntervalSince(sample.sentAt))
                    if let srtt = tcb.srtt {
                        self.peerRTTEstimate = srtt
                    }
                    tcb.rttSample = nil
                } else {
                    // Restore normal RTO after backoff once forward progress resumes
                    tcb.resetRTOAfterProgress()
                }

                // Consume acknowledged bytes from sendBuffer (remember FIN occupies 1 seq number!)
                let finAcked = tcb.finSent && seqGT(seg.ack, tcb.finSeq)
                let dataAcked = min(tcb.sendBuffer.count, finAcked ? max(0, newlyAcked - 1) : newlyAcked)
                if dataAcked > 0 {
                    tcb.sendBuffer.removeFirst(dataAcked)
                    tcb.sentOffset = max(0, tcb.sentOffset - dataAcked)
                }

                // RFC 6582 NewReno: partial ACK during fast recovery immediately retransmits the next hole
                if let recover = tcb.fastRecoveryEndSeq {
                    if seqGE(seg.ack, recover) {
                        tcb.fastRecoveryEndSeq = nil
                    } else if dataAcked > 0 {
                        tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
                        retransmitOldestLocked(tcb, now: now)
                    }
                }

                // Congestion window growth (IW10 slow start -> AIMD)
                if dataAcked > 0 {
                    if tcb.cwnd < tcb.ssthresh {
                        tcb.cwnd = min(Self.maxSendBuffer, tcb.cwnd + dataAcked)
                    } else {
                        let inc = max(1, (tcb.peerMSS * tcb.peerMSS) / max(1, tcb.cwnd))
                        tcb.cwnd = min(Self.maxSendBuffer, tcb.cwnd + inc)
                    }
                }

                // Update retransmit timer
                if tcb.sndUna == tcb.sndNxt {
                    tcb.retransmitDeadline = nil
                } else {
                    tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
                }

                // Refill sendBuffer from any blocked writeWaiter
                drainWriteWaiterLocked(tcb, now: now)

                // Handle FIN acknowledgement state transitions
                if finAcked {
                    switch tcb.state {
                    case .finWait1:
                        tcb.state = .finWait2
                    case .closing:
                        enterTimeWaitLocked(tcb, now: now)
                    case .lastAck:
                        finishClosedLocked(tcb)
                        return
                    default:
                        break
                    }
                }
            } else if seg.ack == tcb.sndUna {
                let newWnd = UInt32(seg.window) << tcb.peerWindowScale
                let windowChanged = newWnd != tcb.sndWnd
                tcb.sndWnd = newWnd
                if windowChanged && newWnd > 0 {
                    tcb.zeroWindowProbeDeadline = nil
                }
                // Fast Retransmit on 3 duplicate ACKs (RFC 5681 / RFC 6582 NewReno)
                if !windowChanged && seg.payload.isEmpty && !seg.isFIN && tcb.sndUna != tcb.sndNxt {
                    tcb.dupAckCount += 1
                    if tcb.dupAckCount == 3 && tcb.fastRecoveryEndSeq == nil {
                        let flight = Int(tcb.sndNxt &- tcb.sndUna)
                        tcb.ssthresh = max(2 * tcb.peerMSS, flight / 2)
                        tcb.cwnd = tcb.ssthresh
                        tcb.fastRecoveryEndSeq = tcb.sndNxt
                        tcb.rttSample = nil
                        retransmitOldestLocked(tcb, now: now)
                    }
                }
            }
        }

        // Process incoming payload & FIN
        var mustAckImmediately = false
        let hasSeqContent = !seg.payload.isEmpty || seg.isFIN
        if hasSeqContent {
            if seqLT(seg.seq, tcb.rcvNxt) {
                // Overlaps already-received data: trim prefix if partially new
                let overlap = Int(tcb.rcvNxt &- seg.seq)
                if overlap < seg.payload.count {
                    let trimmed = Data(seg.payload.dropFirst(overlap))
                    acceptInOrderLocked(tcb, payload: trimmed, isFIN: seg.isFIN, now: now, mustAck: &mustAckImmediately)
                } else if seg.isFIN && overlap == seg.payload.count && !tcb.peerFinReceived {
                    acceptInOrderLocked(tcb, payload: Data(), isFIN: true, now: now, mustAck: &mustAckImmediately)
                } else {
                    // Pure duplicate: re-ACK so peer advances
                    mustAckImmediately = true
                }
            } else if seg.seq == tcb.rcvNxt {
                acceptInOrderLocked(tcb, payload: seg.payload, isFIN: seg.isFIN, now: now, mustAck: &mustAckImmediately)
            } else {
                // Out-of-order segment within receive window: buffer and send immediate dup-ACK
                let dist = Int(seg.seq &- tcb.rcvNxt)
                if dist < Self.maxReceiveBuffer && tcb.outOfOrder.count < Self.maxOOOSegments {
                    let existing = tcb.outOfOrder[seg.seq]
                    if existing == nil || seg.payload.count > existing!.payload.count || (seg.isFIN && !existing!.isFIN) {
                        tcb.outOfOrder[seg.seq] = (seg.payload, seg.isFIN)
                    }
                }
                mustAckImmediately = true
            }
        }

        // Try sending any newly unlocked outbound data (which piggybacks our ACK!)
        pumpSendLocked(tcb, now: now)

        // Emit explicit ACK if needed and not already piggybacked
        if tcb.state != .closed {
            if mustAckImmediately {
                emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagACK)
            } else if tcb.inOrderUnackedSegments >= 2 {
                emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagACK)
            } else if tcb.inOrderUnackedSegments > 0 && tcb.ackPendingSince == nil {
                tcb.ackPendingSince = now
            }
        }
    }

    private func acceptInOrderLocked(
        _ tcb: TCPControlBlock,
        payload: Data,
        isFIN: Bool,
        now: Date,
        mustAck: inout Bool
    ) {
        let freeSpace = max(0, Self.maxReceiveBuffer - tcb.recvBuffer.count)
        let acceptedData = payload.count <= freeSpace ? payload : Data(payload.prefix(freeSpace))
        let acceptedAll = acceptedData.count == payload.count

        if !acceptedData.isEmpty {
            tcb.recvBuffer.append(acceptedData)
            tcb.rcvNxt &+= UInt32(acceptedData.count)
            tcb.inOrderUnackedSegments += 1
        }
        if isFIN && acceptedAll && !tcb.peerFinReceived {
            tcb.rcvNxt &+= 1
            tcb.peerFinReceived = true
            mustAck = true
            handlePeerFinTransitionLocked(tcb, now: now)
        }

        // Reassemble any contiguous out-of-order segments
        while !tcb.outOfOrder.isEmpty {
            guard let nextKey = tcb.outOfOrder.keys.min(by: seqLT) else { break }
            if seqGT(nextKey, tcb.rcvNxt) { break }
            let entry = tcb.outOfOrder.removeValue(forKey: nextKey)!
            let overlap = Int(tcb.rcvNxt &- nextKey)
            let avail = max(0, Self.maxReceiveBuffer - tcb.recvBuffer.count)
            if overlap < entry.payload.count {
                let tail = Data(entry.payload.dropFirst(overlap))
                let slice = tail.count <= avail ? tail : Data(tail.prefix(avail))
                let complete = slice.count == tail.count
                if !slice.isEmpty {
                    tcb.recvBuffer.append(slice)
                    tcb.rcvNxt &+= UInt32(slice.count)
                    mustAck = true
                }
                if entry.isFIN && complete && !tcb.peerFinReceived {
                    tcb.rcvNxt &+= 1
                    tcb.peerFinReceived = true
                    mustAck = true
                    handlePeerFinTransitionLocked(tcb, now: now)
                }
                if !complete { break }
            } else if entry.isFIN && overlap == entry.payload.count && !tcb.peerFinReceived {
                tcb.rcvNxt &+= 1
                tcb.peerFinReceived = true
                mustAck = true
                handlePeerFinTransitionLocked(tcb, now: now)
            }
        }

        // Wake blocked reader immediately
        if let waiter = tcb.readWaiter {
            if !tcb.recvBuffer.isEmpty {
                tcb.readWaiter = nil
                let chunk = consumeRecvLocked(tcb, maxLength: waiter.maxLength)
                waiter.resume(.success(chunk))
            } else if tcb.peerFinReceived {
                tcb.readWaiter = nil
                waiter.resume(.success(Data()))
            }
        }
    }

    private func handlePeerFinTransitionLocked(_ tcb: TCPControlBlock, now: Date) {
        switch tcb.state {
        case .established:
            tcb.state = .closeWait
        case .finWait1:
            tcb.state = .closing
        case .finWait2:
            enterTimeWaitLocked(tcb, now: now)
        default:
            break
        }
    }

    private func consumeRecvLocked(_ tcb: TCPControlBlock, maxLength: Int) -> Data {
        let take = min(maxLength, tcb.recvBuffer.count)
        let out = Data(tcb.recvBuffer.prefix(take))
        tcb.recvBuffer.removeFirst(take)

        // Send a window-update ACK when freeing significant receive buffer space (or recovering from zero window)
        if tcb.state == .established || tcb.state == .finWait1 || tcb.state == .finWait2 {
            let newAvail = UInt32(max(0, Self.maxReceiveBuffer - tcb.recvBuffer.count))
            let threshold = UInt32(max(2 * Self.ourMSS, Self.maxReceiveBuffer / 4))
            if (tcb.lastAdvertisedRcvWnd == 0 && newAvail >= UInt32(Self.ourMSS))
                || (newAvail >= tcb.lastAdvertisedRcvWnd &+ threshold) {
                emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagACK)
            }
        }
        return out
    }

    private func drainWriteWaiterLocked(_ tcb: TCPControlBlock, now: Date) {
        guard var waiter = tcb.writeWaiter else { return }
        let avail = max(0, Self.maxSendBuffer - tcb.sendBuffer.count)
        guard avail > 0 else { return }
        let take = min(avail, waiter.remaining.count)
        tcb.sendBuffer.append(waiter.remaining.prefix(take))
        waiter.remaining.removeFirst(take)
        waiter.bytesAlreadyQueued += take
        if waiter.remaining.isEmpty {
            tcb.writeWaiter = nil
            waiter.resume(.success(()))
        } else {
            tcb.writeWaiter = waiter
        }
    }

    private func pumpSendLocked(_ tcb: TCPControlBlock, now: Date) {
        guard tcb.state == .established || tcb.state == .closeWait else { return }

        let effWnd = min(Int(tcb.sndWnd), tcb.cwnd)
        while tcb.sentOffset < tcb.sendBuffer.count {
            let inFlight = Int(tcb.sndNxt &- tcb.sndUna)
            let avail = effWnd - inFlight
            if avail <= 0 {
                if tcb.sndWnd == 0 && inFlight == 0 && tcb.zeroWindowProbeDeadline == nil {
                    tcb.zeroWindowProbeDeadline = now.addingTimeInterval(0.4)
                }
                break
            }
            let unsent = tcb.sendBuffer.count - tcb.sentOffset
            let chunkLen = min(avail, tcb.peerMSS, unsent)
            let start = tcb.sendBuffer.startIndex + tcb.sentOffset
            let chunk = Data(tcb.sendBuffer[start..<(start + chunkLen)])
            let segSeq = tcb.sndNxt
            tcb.sentOffset += chunkLen
            tcb.sndNxt &+= UInt32(chunkLen)

            let isPush = tcb.sentOffset == tcb.sendBuffer.count
            let flags: UInt8 = TCPSegment.flagACK | (isPush ? TCPSegment.flagPSH : 0)
            if tcb.rttSample == nil {
                tcb.rttSample = (tcb.sndNxt, now)
            }
            if tcb.retransmitDeadline == nil {
                tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
            }
            emitSegmentLocked(tcb: tcb, seq: segSeq, flags: flags, payload: chunk)
        }

        // Send FIN once all buffered bytes have been sent
        if tcb.localFinRequested && !tcb.finSent && tcb.sentOffset == tcb.sendBuffer.count {
            let finSeq = tcb.sndNxt
            tcb.finSent = true
            tcb.finSeq = finSeq
            tcb.sndNxt &+= 1
            tcb.state = (tcb.state == .closeWait) ? .lastAck : .finWait1
            if tcb.retransmitDeadline == nil {
                tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
            }
            emitSegmentLocked(tcb: tcb, seq: finSeq, flags: TCPSegment.flagFIN | TCPSegment.flagACK)
        }
    }

    private func retransmitOldestLocked(_ tcb: TCPControlBlock, now: Date) {
        if tcb.state == .synSent {
            emitSegmentLocked(tcb: tcb, seq: tcb.iss, flags: TCPSegment.flagSYN, includeSYNOptions: true)
            tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
            return
        }
        if !tcb.sendBuffer.isEmpty && tcb.sentOffset > 0 {
            let len = min(tcb.peerMSS, tcb.sentOffset, tcb.sendBuffer.count)
            let chunk = Data(tcb.sendBuffer.prefix(len))
            emitSegmentLocked(tcb: tcb, seq: tcb.sndUna, flags: TCPSegment.flagACK | TCPSegment.flagPSH, payload: chunk)
            tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
        } else if tcb.finSent && seqLE(tcb.sndUna, tcb.finSeq) {
            emitSegmentLocked(tcb: tcb, seq: tcb.finSeq, flags: TCPSegment.flagFIN | TCPSegment.flagACK)
            tcb.retransmitDeadline = now.addingTimeInterval(tcb.rto)
        }
    }

    private func tickLocked() {
        let now = Date()
        var toRemove: [UInt16] = []

        for (port, tcb) in connections {
            // 1. Dial timeout
            if tcb.state == .synSent, now >= tcb.connectDeadline {
                abortConnectionLocked(localPort: port, sendRST: true, error: TailcatError.timeout)
                continue
            }

            // 2. TIME-WAIT expiry
            if tcb.state == .timeWait {
                if let deadline = tcb.timeWaitDeadline, now >= deadline {
                    toRemove.append(port)
                }
                continue
            }

            // 3. Delayed ACK flush
            if let pendingSince = tcb.ackPendingSince, now.timeIntervalSince(pendingSince) >= Self.delayedAckInterval {
                emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagACK)
            }

            // 4. Read/Write deadlines
            if let waiter = tcb.readWaiter, let deadline = waiter.deadline, now >= deadline {
                tcb.readWaiter = nil
                waiter.resume(.failure(TailcatError.timeout))
            }
            if let waiter = tcb.writeWaiter, let deadline = waiter.deadline, now >= deadline {
                tcb.writeWaiter = nil
                let err: any Error = waiter.bytesAlreadyQueued > 0
                    ? PartialWriteError(bytesWritten: waiter.bytesAlreadyQueued, underlyingError: TailcatError.timeout)
                    : TailcatError.timeout
                waiter.resume(.failure(err))
            }

            // 5. Retransmission timeout (RTO)
            if let rtoDeadline = tcb.retransmitDeadline, now >= rtoDeadline {
                tcb.retransmitCount += 1
                if tcb.retransmitCount > Self.maxRetransmits {
                    abortConnectionLocked(localPort: port, sendRST: true, error: TailcatError.timeout)
                    continue
                }
                tcb.rto = min(12.0, tcb.rto * 1.8)
                tcb.ssthresh = max(2 * tcb.peerMSS, tcb.cwnd / 2)
                tcb.cwnd = tcb.peerMSS
                tcb.fastRecoveryEndSeq = nil
                tcb.rttSample = nil
                // On RTO during data transfer, rewind sentOffset/sndNxt to sndUna so slow-start resumes cleanly
                if tcb.state != .synSent && !tcb.finSent && !tcb.sendBuffer.isEmpty {
                    tcb.sentOffset = 0
                    tcb.sndNxt = tcb.sndUna
                    tcb.retransmitDeadline = nil
                    pumpSendLocked(tcb, now: now)
                } else {
                    retransmitOldestLocked(tcb, now: now)
                }
            }

            // 6. Zero-window probe
            if let zwp = tcb.zeroWindowProbeDeadline, now >= zwp {
                tcb.zeroWindowProbeDeadline = now.addingTimeInterval(1.0)
                if tcb.sentOffset < tcb.sendBuffer.count {
                    // Send a 1-byte probe or window-query ACK
                    emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt &- 1, flags: TCPSegment.flagACK)
                }
            }
        }

        for port in toRemove {
            connections.removeValue(forKey: port)
        }
        if connections.isEmpty {
            stopTimerLocked()
        }
    }

    private func enterTimeWaitLocked(_ tcb: TCPControlBlock, now: Date) {
        tcb.state = .timeWait
        tcb.retransmitDeadline = nil
        tcb.timeWaitDeadline = now.addingTimeInterval(Self.timeWaitDuration)
        if let waiter = tcb.readWaiter {
            tcb.readWaiter = nil
            waiter.resume(.success(Data()))
        }
    }

    private func finishClosedLocked(_ tcb: TCPControlBlock) {
        tcb.state = .closed
        tcb.retransmitDeadline = nil
        if let waiter = tcb.readWaiter {
            tcb.readWaiter = nil
            waiter.resume(.success(Data()))
        }
        connections.removeValue(forKey: tcb.localPort)
        if connections.isEmpty {
            stopTimerLocked()
        }
    }

    private func abortConnectionLocked(localPort: UInt16, sendRST: Bool, error: any Error) {
        guard let tcb = connections.removeValue(forKey: localPort) else { return }
        if sendRST && tcb.state != .closed && tcb.state != .timeWait {
            emitSegmentLocked(tcb: tcb, seq: tcb.sndNxt, flags: TCPSegment.flagRST | TCPSegment.flagACK)
        }
        tcb.state = .closed
        tcb.terminalError = error
        if let onConnect = tcb.onConnect {
            tcb.onConnect = nil
            onConnect(.failure(error))
        }
        if let waiter = tcb.readWaiter {
            tcb.readWaiter = nil
            waiter.resume(.failure(error))
        }
        if let waiter = tcb.writeWaiter {
            tcb.writeWaiter = nil
            let err: any Error = waiter.bytesAlreadyQueued > 0
                ? PartialWriteError(bytesWritten: waiter.bytesAlreadyQueued, underlyingError: error)
                : error
            waiter.resume(.failure(err))
        }
        if connections.isEmpty {
            stopTimerLocked()
        }
    }
}

// MARK: - TCP Control Block & Stream Handle

private final class TCPControlBlock {
    enum State {
        case synSent
        case established
        case finWait1
        case finWait2
        case closing
        case closeWait
        case lastAck
        case timeWait
        case closed
    }

    struct ReadWaiter {
        let maxLength: Int
        let deadline: Date?
        let resume: (Result<Data, any Error>) -> Void
    }

    struct WriteWaiter {
        var remaining: Data
        var bytesAlreadyQueued: Int
        let deadline: Date?
        let resume: (Result<Void, any Error>) -> Void
    }

    let localPort: UInt16
    let remotePort: UInt16
    let iss: UInt32
    let synSentAt: Date
    let connectDeadline: Date

    var state: State = .synSent
    var sndUna: UInt32
    var sndNxt: UInt32
    var sndWnd: UInt32 = 65535
    var rcvNxt: UInt32 = 0
    var lastAdvertisedRcvWnd: UInt32 = UInt32(UserspaceTCPStack.maxReceiveBuffer)

    var peerMSS: Int = UserspaceTCPStack.ourMSS
    var peerWindowScale: Int = 0
    var ourWindowScaleActive: Int = 0

    var cwnd: Int = 10 * UserspaceTCPStack.ourMSS
    var ssthresh: Int = UserspaceTCPStack.maxSendBuffer
    var dupAckCount: Int = 0
    var fastRecoveryEndSeq: UInt32?

    // Jacobson/Karels RTT estimator (RFC 6298 initial RTO = 1.0s)
    var srtt: TimeInterval?
    var rttvar: TimeInterval = 0
    var rto: TimeInterval = 1.0
    var rttSample: (endSeq: UInt32, sentAt: Date)?

    var sendBuffer = Data()
    var sentOffset: Int = 0
    var recvBuffer = Data()
    var outOfOrder: [UInt32: (payload: Data, isFIN: Bool)] = [:]

    var localFinRequested = false
    var finSent = false
    var finSeq: UInt32 = 0
    var peerFinReceived = false
    var userClosed = false
    var terminalError: (any Error)?

    var ackPendingSince: Date?
    var inOrderUnackedSegments: Int = 0
    var retransmitDeadline: Date?
    var retransmitCount: Int = 0
    var zeroWindowProbeDeadline: Date?
    var timeWaitDeadline: Date?

    var onConnect: ((Result<TCPStreamHandle, any Error>) -> Void)?
    var readWaiter: ReadWaiter?
    var writeWaiter: WriteWaiter?

    init(
        localPort: UInt16,
        remotePort: UInt16,
        iss: UInt32,
        now: Date,
        connectDeadline: Date,
        initialRTT: TimeInterval? = nil,
        onConnect: @escaping (Result<TCPStreamHandle, any Error>) -> Void
    ) {
        self.localPort = localPort
        self.remotePort = remotePort
        self.iss = iss
        self.synSentAt = now
        self.sndUna = iss
        self.sndNxt = iss
        self.connectDeadline = connectDeadline
        self.onConnect = onConnect
        if let initialRTT, initialRTT.isFinite, initialRTT > 0 {
            let clamped = max(0.01, min(10.0, initialRTT))
            self.srtt = clamped
            self.rttvar = clamped / 2.0
            self.rto = max(0.5, min(12.0, clamped + max(0.2, 4.0 * self.rttvar)))
        }
    }

    func updateRTT(sample r: TimeInterval) {
        let clamped = max(0.001, min(10.0, r))
        if let prev = srtt {
            rttvar = 0.75 * rttvar + 0.25 * abs(prev - clamped)
            srtt = 0.875 * prev + 0.125 * clamped
        } else {
            srtt = clamped
            rttvar = clamped / 2.0
        }
        rto = max(0.25, min(12.0, (srtt ?? clamped) + max(0.05, 4.0 * rttvar)))
    }

    func resetRTOAfterProgress() {
        if let srtt {
            rto = max(0.25, min(12.0, srtt + max(0.05, 4.0 * rttvar)))
        } else {
            rto = 1.0
        }
    }
}

final class TCPStreamHandle: Sendable {
    private let stack: UserspaceTCPStack
    let localPort: UInt16
    let remotePort: UInt16
    let localAddress: String
    let remoteAddress: String

    init(stack: UserspaceTCPStack, localPort: UInt16, remotePort: UInt16, localAddress: String, remoteAddress: String) {
        self.stack = stack
        self.localPort = localPort
        self.remotePort = remotePort
        self.localAddress = localAddress
        self.remoteAddress = remoteAddress
    }

    func receive(maxLength: Int, timeout: Duration?) async throws -> Data {
        try await stack.receive(localPort: localPort, maxLength: maxLength, timeout: timeout)
    }

    func send(_ data: Data, timeout: Duration?) async throws {
        try await stack.send(localPort: localPort, data: data, timeout: timeout)
    }

    func closeWrite() async throws {
        try await stack.closeWrite(localPort: localPort)
    }

    func close() async {
        await stack.closeStream(localPort: localPort)
    }
}

private final class LockedPortBox: @unchecked Sendable {
    private let lock = NSLock()
    private var _port: UInt16?
    var port: UInt16? {
        get { lock.withLock { _port } }
        set { lock.withLock { _port = newValue } }
    }
}
