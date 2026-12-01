import CryptoKit
import Foundation
import Network
import Security

/// Pure-Swift Tailscale DERP v2 client over TLS (`NWConnection`).
/// Implements HTTP/1.1 `Upgrade: DERP`, NaCl-box client authentication,
/// keepalive/ping-pong handling, and bidirectional encrypted packet relay.
final class DERPClient: @unchecked Sendable {
    static let derpMagic = Data([0x44, 0x45, 0x52, 0x50, 0xF0, 0x9F, 0x94, 0x91]) // "DERP🔑"
    static let maxFrameLen: UInt32 = 1 << 20 // 1 MiB safety cap
    static let maxPacketSize = 64 << 10

    private enum FrameType: UInt8 {
        case serverKey = 0x01
        case clientInfo = 0x02
        case serverInfo = 0x03
        case sendPacket = 0x04
        case recvPacket = 0x05
        case keepAlive = 0x06
        case notePreferred = 0x07
        case peerGone = 0x08
        case ping = 0x12
        case pong = 0x13
        case health = 0x14
        case restarting = 0x15
    }

    private let nodePrivateKey: Curve25519.KeyAgreement.PrivateKey
    private let nodePublicKey: Data
    private let nodes: [DERPNodeSpec]
    private let logger: any LogSink
    private let onPacket: @Sendable (Data, Data) -> Void // (srcNodePub32, payload)
    private let onDisconnect: @Sendable (any Error) -> Void

    private let ioQueue = DispatchQueue(label: "dev.tailcat.derp", qos: .userInitiated)
    private let stateLock = NSLock()
    private var connection: NWConnection?
    private var closed = false
    private var connected = false
    private var connectedHost: String?
    private var readLoopTask: Task<Void, Never>?

    init(
        nodePrivateKey: Curve25519.KeyAgreement.PrivateKey,
        nodes: [DERPNodeSpec],
        logger: any LogSink,
        onPacket: @escaping @Sendable (Data, Data) -> Void,
        onDisconnect: @escaping @Sendable (any Error) -> Void
    ) {
        self.nodePrivateKey = nodePrivateKey
        self.nodePublicKey = nodePrivateKey.publicKey.rawRepresentation
        self.nodes = nodes.filter { !$0.stunOnly }
        self.logger = logger
        self.onPacket = onPacket
        self.onDisconnect = onDisconnect
    }

    var isConnected: Bool {
        stateLock.lock()
        defer { stateLock.unlock() }
        return connected && !closed
    }

    var currentRelayHost: String? {
        stateLock.lock()
        defer { stateLock.unlock() }
        return connectedHost
    }

    /// Connects to the first reachable node in `nodes` and completes the DERP v2 handshake.
    func connect(timeout: Duration = .seconds(10)) async throws {
        guard !nodes.isEmpty else {
            throw TailcatError.networkError("no usable DERP relay nodes in region")
        }
        var lastError: (any Error) = TailcatError.networkError("no DERP relay reachable")
        for node in nodes {
            if isClosed() { throw TailcatError.closed }
            do {
                try await connectToNode(node, timeout: timeout)
                return
            } catch {
                lastError = error
                logger.log("DERP: node \(node.hostName.isEmpty ? node.ipv4 : node.hostName) failed: \(error)")
            }
        }
        throw lastError
    }

    private func connectToNode(_ node: DERPNodeSpec, timeout: Duration) async throws {
        let port = node.effectiveDERPPort
        var targets: [NWEndpoint.Host] = []
        if !node.hostName.isEmpty {
            targets.append(.name(node.hostName, nil))
        }
        if !node.ipv4.isEmpty {
            targets.append(.init(node.ipv4))
        }
        if !node.ipv6.isEmpty {
            targets.append(.init(node.ipv6))
        }
        guard !targets.isEmpty else {
            throw TailcatError.networkError("DERP node has no hostname or IP")
        }

        let sni = !node.certName.isEmpty ? node.certName : node.hostName
        let hostHeader: String = {
            let base = !node.hostName.isEmpty ? node.hostName : (!node.ipv4.isEmpty ? node.ipv4 : "[\(node.ipv6)]")
            return port == 443 ? base : "\(base):\(port)"
        }()

        var lastError: (any Error) = TailcatError.networkError("failed to dial DERP node")
        for target in targets {
            if isClosed() { throw TailcatError.closed }
            do {
                try await establishDERP(
                    target: target,
                    port: port,
                    sni: sni,
                    hostHeader: hostHeader,
                    insecure: node.insecureForTests,
                    displayHost: node.hostName.isEmpty ? node.ipv4 : node.hostName,
                    timeout: timeout
                )
                return
            } catch {
                lastError = error
            }
        }
        throw lastError
    }

    private func establishDERP(
        target: NWEndpoint.Host,
        port: UInt16,
        sni: String,
        hostHeader: String,
        insecure: Bool,
        displayHost: String,
        timeout: Duration
    ) async throws {
        let tcpOpts = NWProtocolTCP.Options()
        tcpOpts.noDelay = true
        tcpOpts.connectionTimeout = max(3, Int(timeout.components.seconds))

        let tlsOpts = NWProtocolTLS.Options()
        let secOpts = tlsOpts.securityProtocolOptions
        if !sni.isEmpty {
            sni.withCString { cstr in
                sec_protocol_options_set_tls_server_name(secOpts, cstr)
            }
        }
        sec_protocol_options_set_min_tls_protocol_version(secOpts, .TLSv12)
        if insecure {
            sec_protocol_options_set_verify_block(secOpts, { _, _, completion in
                completion(true)
            }, ioQueue)
        }

        let params = NWParameters(tls: tlsOpts, tcp: tcpOpts)
        guard let nwPort = NWEndpoint.Port(rawValue: port) else {
            throw TailcatError.invalidPort
        }
        let conn = NWConnection(host: target, port: nwPort, using: params)

        do {
            try await waitUntilReady(conn, timeout: timeout)

            // 1. Send HTTP/1.1 Upgrade: DERP request
            let req = "GET /derp HTTP/1.1\r\nHost: \(hostHeader)\r\nUpgrade: DERP\r\nConnection: Upgrade\r\n\r\n"
            try await sendRaw(Data(req.utf8), on: conn)

            // 2. Read HTTP 101 response headers
            let reader = BufferedNWReader(connection: conn)
            let headerData = try await reader.readUntil(delimiter: Data("\r\n\r\n".utf8), maxBytes: 16_384, timeout: timeout)
            let headerStr = String(decoding: headerData, as: UTF8.self)
            guard let firstLine = headerStr.split(separator: "\r\n", maxSplits: 1).first,
                  firstLine.contains(" 101 ") else {
                throw TailcatError.protocolError("DERP HTTP upgrade rejected: \(headerStr.prefix(120))")
            }

            // 3. Receive FrameServerKey (0x01): 8B magic + 32B server pubkey (+ optional trailing)
            let (firstType, firstPayload) = try await readFrame(from: reader, timeout: timeout)
            guard firstType == FrameType.serverKey.rawValue,
                  firstPayload.count >= 40,
                  firstPayload.prefix(8) == Self.derpMagic else {
                throw TailcatError.protocolError("invalid DERP server greeting")
            }
            let derpServerPub = Data(firstPayload[firstPayload.startIndex + 8 ..< firstPayload.startIndex + 40])

            // 4. Send FrameClientInfo (0x02): 32B clientPub + NaClBox(clientPriv -> serverPub, JSON)
            let clientInfoJSON = Data("{\"version\":2,\"CanAckPings\":true,\"AppName\":\"tailcat-client\"}".utf8)
            let sharedKey = try NaClBox.precomputeSharedKey(privateKey: nodePrivateKey, peerPublicKey: derpServerPub)
            let sealed = NaClBox.seal(plaintext: clientInfoJSON, sharedKey: sharedKey)
            var clientInfoBody = Data(capacity: 32 + sealed.count)
            clientInfoBody.append(nodePublicKey)
            clientInfoBody.append(sealed)
            try await sendRaw(encodeFrame(type: .clientInfo, payload: clientInfoBody), on: conn)

            // 5. Mark this relay as preferred home DERP
            try await sendRaw(encodeFrame(type: .notePreferred, payload: Data([0x01])), on: conn)

            // Install active connection and launch background frame reader.
            let wasClosed: Bool = stateLock.withLock {
                if closed { return true }
                self.connection?.cancel()
                self.connection = conn
                self.connected = true
                self.connectedHost = displayHost
                return false
            }
            if wasClosed {
                conn.cancel()
                throw TailcatError.closed
            }

            logger.log("DERP: connected to \(displayHost):\(port)")

            let task = Task<Void, Never> { [weak self] in
                await self?.runReadLoop(conn: conn, reader: reader)
            }
            stateLock.withLock {
                self.readLoopTask?.cancel()
                self.readLoopTask = task
            }
        } catch {
            conn.cancel()
            throw error
        }
    }

    private func runReadLoop(conn: NWConnection, reader: BufferedNWReader) async {
        do {
            while !Task.isCancelled && !isClosed() {
                let (frameType, payload) = try await readFrame(from: reader, timeout: .seconds(150))
                switch FrameType(rawValue: frameType) {
                case .recvPacket:
                    guard payload.count >= 32 else { continue }
                    let src = Data(payload.prefix(32))
                    let pkt = Data(payload.dropFirst(32))
                    onPacket(src, pkt)

                case .ping:
                    if payload.count == 8 {
                        let pong = encodeFrame(type: .pong, payload: payload)
                        try? await sendRaw(pong, on: conn)
                    }

                case .restarting:
                    throw TailcatError.networkError("DERP server restarting")

                case .serverInfo, .keepAlive, .pong, .peerGone, .health:
                    continue

                default:
                    continue
                }
            }
        } catch {
            let shouldNotify: Bool = stateLock.withLock {
                if self.connection === conn {
                    self.connected = false
                    self.connection = nil
                    return !self.closed
                }
                return false
            }
            conn.cancel()
            if shouldNotify {
                logger.log("DERP: disconnected (\(error))")
                onDisconnect(error)
            }
        }
    }

    /// Sends a raw packet through DERP to `destinationNodeKey` (32 bytes).
    func sendPacket(to destinationNodeKey: Data, payload: Data) {
        guard destinationNodeKey.count == 32, payload.count <= Self.maxPacketSize else { return }
        let conn: NWConnection? = stateLock.withLock {
            guard !closed, connected else { return nil }
            return connection
        }
        guard let conn else { return }

        var frame = Data(capacity: 5 + 32 + payload.count)
        let bodyLen = UInt32(32 + payload.count)
        frame.append(FrameType.sendPacket.rawValue)
        frame.append(UInt8((bodyLen >> 24) & 0xFF))
        frame.append(UInt8((bodyLen >> 16) & 0xFF))
        frame.append(UInt8((bodyLen >> 8) & 0xFF))
        frame.append(UInt8(bodyLen & 0xFF))
        frame.append(destinationNodeKey)
        frame.append(payload)

        let packetFrame = frame
        ioQueue.async {
            conn.send(content: packetFrame, completion: .contentProcessed { _ in })
        }
    }

    func close() {
        let (conn, task): (NWConnection?, Task<Void, Never>?) = stateLock.withLock {
            closed = true
            connected = false
            let c = connection
            let t = readLoopTask
            connection = nil
            readLoopTask = nil
            return (c, t)
        }
        task?.cancel()
        conn?.cancel()
    }

    private func isClosed() -> Bool {
        stateLock.withLock { closed }
    }

    private func encodeFrame(type: FrameType, payload: Data) -> Data {
        let len = UInt32(payload.count)
        var frame = Data(capacity: 5 + payload.count)
        frame.append(type.rawValue)
        frame.append(UInt8((len >> 24) & 0xFF))
        frame.append(UInt8((len >> 16) & 0xFF))
        frame.append(UInt8((len >> 8) & 0xFF))
        frame.append(UInt8(len & 0xFF))
        frame.append(payload)
        return frame
    }

    private func readFrame(from reader: BufferedNWReader, timeout: Duration) async throws -> (UInt8, Data) {
        let header = try await reader.readExact(5, timeout: timeout)
        let type = header[header.startIndex]
        let len = (UInt32(header[header.startIndex + 1]) << 24)
            | (UInt32(header[header.startIndex + 2]) << 16)
            | (UInt32(header[header.startIndex + 3]) << 8)
            | UInt32(header[header.startIndex + 4])
        guard len <= Self.maxFrameLen else {
            throw TailcatError.protocolError("DERP frame length \(len) exceeds maximum")
        }
        let payload = len == 0 ? Data() : try await reader.readExact(Int(len), timeout: timeout)
        return (type, payload)
    }

    private func waitUntilReady(_ conn: NWConnection, timeout: Duration) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
            let once = OneShotResume()
            let timer = DispatchSource.makeTimerSource(queue: ioQueue)
            let secs = Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18
            timer.schedule(deadline: .now() + max(0.5, secs))
            timer.setEventHandler {
                if once.tryConsume() {
                    conn.cancel()
                    cont.resume(throwing: TailcatError.timeout)
                }
            }
            timer.resume()

            conn.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if once.tryConsume() {
                        timer.cancel()
                        cont.resume()
                    }
                case .failed(let err):
                    if once.tryConsume() {
                        timer.cancel()
                        cont.resume(throwing: TailcatError.networkError(err.localizedDescription))
                    }
                case .cancelled:
                    if once.tryConsume() {
                        timer.cancel()
                        cont.resume(throwing: TailcatError.closed)
                    }
                default:
                    break
                }
            }
            conn.start(queue: ioQueue)
        }
    }

    private func sendRaw(_ data: Data, on conn: NWConnection) async throws {
        try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
            ioQueue.async {
                conn.send(content: data, completion: .contentProcessed { error in
                    if let error {
                        cont.resume(throwing: TailcatError.networkError(error.localizedDescription))
                    } else {
                        cont.resume()
                    }
                })
            }
        }
    }
}

// MARK: - Buffered Async Reader over NWConnection

private final class BufferedNWReader: @unchecked Sendable {
    private let connection: NWConnection
    private let lock = NSLock()
    private var buffer = Data()

    init(connection: NWConnection) {
        self.connection = connection
    }

    func readExact(_ count: Int, timeout: Duration) async throws -> Data {
        guard count > 0 else { return Data() }
        let deadline = ContinuousClock.now + timeout
        while true {
            if let chunk = takeFromBuffer(count: count) {
                return chunk
            }
            let remaining = deadline - ContinuousClock.now
            if remaining <= .zero {
                throw TailcatError.timeout
            }
            let incoming = try await receiveOnce(timeout: remaining)
            lock.withLock { buffer.append(incoming) }
        }
    }

    func readUntil(delimiter: Data, maxBytes: Int, timeout: Duration) async throws -> Data {
        let deadline = ContinuousClock.now + timeout
        while true {
            if let found = takeUntil(delimiter: delimiter) {
                return found
            }
            let currentSize = lock.withLock { buffer.count }
            if currentSize > maxBytes {
                throw TailcatError.protocolError("DERP HTTP header exceeded \(maxBytes) bytes")
            }
            let remaining = deadline - ContinuousClock.now
            if remaining <= .zero {
                throw TailcatError.timeout
            }
            let incoming = try await receiveOnce(timeout: remaining)
            lock.withLock { buffer.append(incoming) }
        }
    }

    private func takeFromBuffer(count: Int) -> Data? {
        lock.withLock {
            guard buffer.count >= count else { return nil }
            let out = Data(buffer.prefix(count))
            buffer.removeFirst(count)
            return out
        }
    }

    private func takeUntil(delimiter: Data) -> Data? {
        lock.withLock {
            guard let range = buffer.range(of: delimiter) else { return nil }
            let out = Data(buffer[buffer.startIndex..<range.upperBound])
            buffer.removeSubrange(buffer.startIndex..<range.upperBound)
            return out
        }
    }

    private func receiveOnce(timeout: Duration) async throws -> Data {
        let secs = max(0.05, Double(timeout.components.seconds) + Double(timeout.components.attoseconds) / 1e18)
        let conn = connection
        return try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Data, any Error>) in
                let once = OneShotResume()
                let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .userInitiated))
                timer.schedule(deadline: .now() + secs)
                timer.setEventHandler {
                    if once.tryConsume() {
                        cont.resume(throwing: TailcatError.timeout)
                    }
                }
                timer.resume()

                conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { data, _, isComplete, error in
                    timer.cancel()
                    guard once.tryConsume() else { return }
                    if let error {
                        cont.resume(throwing: TailcatError.networkError(error.localizedDescription))
                    } else if let data, !data.isEmpty {
                        cont.resume(returning: data)
                    } else if isComplete {
                        cont.resume(throwing: TailcatError.closed)
                    } else {
                        cont.resume(throwing: TailcatError.networkError("empty read from DERP connection"))
                    }
                }
            }
        } onCancel: {
            conn.cancel()
        }
    }
}

final class OneShotResume: @unchecked Sendable {
    private let lock = NSLock()
    private var consumed = false

    func tryConsume() -> Bool {
        lock.withLock {
            if consumed { return false }
            consumed = true
            return true
        }
    }
}

// MARK: - Tailcat Meow Handshake Codec (mirrors tailscale/tailcat/disco.go)

enum TailcatMeow {
    static let magic = Data([0x6D, 0x65, 0x6F, 0x77]) // "meow"
    static let typePing: UInt8 = 0x01
    static let typePong: UInt8 = 0x02

    static func encodePing(nodePublicKey: Data, discoPublicKey: Data) -> Data {
        precondition(nodePublicKey.count == 32 && discoPublicKey.count == 32)
        var out = Data(capacity: 69)
        out.append(magic)
        out.append(typePing)
        out.append(nodePublicKey)
        out.append(discoPublicKey)
        return out
    }

    static func isMeowPacket(_ data: Data) -> Bool {
        data.count >= 4 && data.prefix(4) == magic
    }

    static func isMeowedPacket(_ data: Data) -> Bool {
        data.count >= 5 && data.prefix(4) == magic && data[data.startIndex + 4] == typePong
    }
}
