import CryptoKit
import Darwin
import Foundation

/// Represents a direct UDP endpoint (IPv4 or IPv6 + port) used by Disco direct-path upgrades.
struct UDPEndpoint: Hashable, Sendable, CustomStringConvertible {
    enum Family: Hashable, Sendable {
        case ipv4(UInt32) // network byte order
        case ipv6([UInt8]) // 16 bytes
    }

    let family: Family
    let port: UInt16

    var description: String {
        switch family {
        case .ipv4(let raw):
            var addr = in_addr(s_addr: raw)
            var buf = [CChar](repeating: 0, count: Int(INET_ADDRSTRLEN))
            inet_ntop(AF_INET, &addr, &buf, socklen_t(INET_ADDRSTRLEN))
            let len = buf.firstIndex(of: 0) ?? buf.count
            let str = String(decoding: buf.prefix(len).map { UInt8(bitPattern: $0) }, as: UTF8.self)
            return "\(str):\(port)"
        case .ipv6(let bytes):
            var addr = in6_addr()
            withUnsafeMutableBytes(of: &addr) { dst in
                dst.copyBytes(from: bytes)
            }
            var buf = [CChar](repeating: 0, count: Int(INET6_ADDRSTRLEN))
            inet_ntop(AF_INET6, &addr, &buf, socklen_t(INET6_ADDRSTRLEN))
            let len = buf.firstIndex(of: 0) ?? buf.count
            let str = String(decoding: buf.prefix(len).map { UInt8(bitPattern: $0) }, as: UTF8.self)
            return "[\(str)]:\(port)"
        }
    }

    /// 16-byte wire representation (IPv4-mapped IPv6 `::ffff:a.b.c.d` for IPv4), matching `tailscale.com/disco`.
    var wireIP16: [UInt8] {
        switch family {
        case .ipv4(let raw):
            var out = [UInt8](repeating: 0, count: 16)
            out[10] = 0xFF
            out[11] = 0xFF
            withUnsafeBytes(of: raw) { src in
                out[12] = src[0]
                out[13] = src[1]
                out[14] = src[2]
                out[15] = src[3]
            }
            return out
        case .ipv6(let bytes):
            return bytes
        }
    }

    static func fromWire18(_ slice: ArraySlice<UInt8>) -> UDPEndpoint? {
        guard slice.count == 18 else { return nil }
        let base = slice.startIndex
        let ip16 = Array(slice[base..<(base + 16)])
        let port = (UInt16(slice[base + 16]) << 8) | UInt16(slice[base + 17])
        guard port != 0 else { return nil }
        // Check for IPv4-mapped IPv6 (::ffff:0:0/96)
        let isV4Mapped = ip16[0..<10].allSatisfy { $0 == 0 } && ip16[10] == 0xFF && ip16[11] == 0xFF
        if isV4Mapped {
            var raw: UInt32 = 0
            withUnsafeMutableBytes(of: &raw) { dst in
                dst[0] = ip16[12]; dst[1] = ip16[13]; dst[2] = ip16[14]; dst[3] = ip16[15]
            }
            return UDPEndpoint(family: .ipv4(raw), port: port)
        }
        return UDPEndpoint(family: .ipv6(ip16), port: port)
    }

    func toSockaddrStorage() -> (sockaddr_storage, socklen_t) {
        var storage = sockaddr_storage()
        switch family {
        case .ipv4(let raw):
            var sin = sockaddr_in()
            sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            sin.sin_family = sa_family_t(AF_INET)
            sin.sin_port = port.bigEndian
            sin.sin_addr = in_addr(s_addr: raw)
            withUnsafeMutableBytes(of: &storage) { dst in
                withUnsafeBytes(of: sin) { src in dst.copyMemory(from: src) }
            }
            return (storage, socklen_t(MemoryLayout<sockaddr_in>.size))

        case .ipv6(let bytes):
            var sin6 = sockaddr_in6()
            sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
            sin6.sin6_family = sa_family_t(AF_INET6)
            sin6.sin6_port = port.bigEndian
            withUnsafeMutableBytes(of: &sin6.sin6_addr) { dst in
                dst.copyBytes(from: bytes)
            }
            withUnsafeMutableBytes(of: &storage) { dst in
                withUnsafeBytes(of: sin6) { src in dst.copyMemory(from: src) }
            }
            return (storage, socklen_t(MemoryLayout<sockaddr_in6>.size))
        }
    }

    /// Converts to a dual-stack IPv6 sockaddr (IPv4 becomes `::ffff:a.b.c.d`) for sending on an `AF_INET6` socket.
    func toDualStackSockaddr6() -> (sockaddr_in6, socklen_t) {
        var sin6 = sockaddr_in6()
        sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
        sin6.sin6_family = sa_family_t(AF_INET6)
        sin6.sin6_port = port.bigEndian
        let bytes = wireIP16
        withUnsafeMutableBytes(of: &sin6.sin6_addr) { dst in
            dst.copyBytes(from: bytes)
        }
        return (sin6, socklen_t(MemoryLayout<sockaddr_in6>.size))
    }

    static func fromSockaddr(_ storage: sockaddr_storage) -> UDPEndpoint? {
        var copy = storage
        let family = Int32(copy.ss_family)
        if family == AF_INET {
            let sin = withUnsafePointer(to: &copy) {
                $0.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
            }
            return UDPEndpoint(family: .ipv4(sin.sin_addr.s_addr), port: UInt16(bigEndian: sin.sin_port))
        }
        if family == AF_INET6 {
            let sin6 = withUnsafePointer(to: &copy) {
                $0.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
            }
            var ip16 = [UInt8](repeating: 0, count: 16)
            withUnsafeBytes(of: sin6.sin6_addr) { src in
                for i in 0..<16 { ip16[i] = src[i] }
            }
            let port = UInt16(bigEndian: sin6.sin6_port)
            let isV4Mapped = ip16[0..<10].allSatisfy { $0 == 0 } && ip16[10] == 0xFF && ip16[11] == 0xFF
            if isV4Mapped {
                var raw: UInt32 = 0
                withUnsafeMutableBytes(of: &raw) { dst in
                    dst[0] = ip16[12]; dst[1] = ip16[13]; dst[2] = ip16[14]; dst[3] = ip16[15]
                }
                return UDPEndpoint(family: .ipv4(raw), port: port)
            }
            return UDPEndpoint(family: .ipv6(ip16), port: port)
        }
        return nil
    }
}

/// Tailscale Disco ("TS💬") wire codec + lightweight dual-stack BSD UDP transport for
/// direct LAN / NAT-punched peer-to-peer upgrades.
final class DirectUDPTransport: @unchecked Sendable {
    static let discoMagic = Data([0x54, 0x53, 0xF0, 0x9F, 0x92, 0xAC]) // "TS💬"
    private static let typePing: UInt8 = 0x01
    private static let typePong: UInt8 = 0x02
    private static let typeCallMeMaybe: UInt8 = 0x03

    private let localNodePub: Data
    private let localDiscoPub: Data
    private let serverDiscoPub: Data
    private let discoSharedKey: Data
    private let logger: any LogSink
    private let onWireGuardPacket: @Sendable (Data) -> Void

    private let queue = DispatchQueue(label: "dev.tailcat.udp", qos: .userInitiated)
    private let lock = NSLock()
    private var sockFD: Int32 = -1
    private var isDualStackIPv6 = false
    private var localPort: UInt16 = 0
    private var readSource: DispatchSourceRead?
    private var closed = false

    private var pendingPings: [Data: (endpoint: UDPEndpoint, sentAt: Date)] = [:]
    private var activeEndpoint: UDPEndpoint?
    private var lastDirectActivityAt: Date?
    private var lastDirectRTT: TimeInterval?

    init(
        localNodePublicKey: Data,
        localDiscoPrivateKey: Curve25519.KeyAgreement.PrivateKey,
        serverDiscoPublicKey: Data,
        logger: any LogSink,
        onWireGuardPacket: @escaping @Sendable (Data) -> Void
    ) throws {
        self.localNodePub = localNodePublicKey
        self.localDiscoPub = localDiscoPrivateKey.publicKey.rawRepresentation
        self.serverDiscoPub = serverDiscoPublicKey
        self.discoSharedKey = try NaClBox.precomputeSharedKey(
            privateKey: localDiscoPrivateKey,
            peerPublicKey: serverDiscoPublicKey
        )
        self.logger = logger
        self.onWireGuardPacket = onWireGuardPacket
    }

    func start() {
        queue.async { [weak self] in
            self?.openSocketLocked()
        }
    }

    private func openSocketLocked() {
        guard !lock.withLock({ closed }), sockFD < 0 else { return }

        // Prefer dual-stack AF_INET6 (IPV6_V6ONLY = 0) so one socket handles both IPv4 and IPv6.
        var fd = Darwin.socket(AF_INET6, SOCK_DGRAM, IPPROTO_UDP)
        var dualStack = false
        if fd >= 0 {
            var zero: Int32 = 0
            if setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &zero, socklen_t(MemoryLayout<Int32>.size)) == 0 {
                var sin6 = sockaddr_in6()
                sin6.sin6_len = UInt8(MemoryLayout<sockaddr_in6>.size)
                sin6.sin6_family = sa_family_t(AF_INET6)
                sin6.sin6_port = 0
                sin6.sin6_addr = in6addr_any
                let bound = withUnsafePointer(to: &sin6) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in6>.size))
                    }
                }
                if bound == 0 {
                    dualStack = true
                } else {
                    Darwin.close(fd)
                    fd = -1
                }
            } else {
                Darwin.close(fd)
                fd = -1
            }
        }

        if fd < 0 {
            fd = Darwin.socket(AF_INET, SOCK_DGRAM, IPPROTO_UDP)
            guard fd >= 0 else { return }
            var sin = sockaddr_in()
            sin.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
            sin.sin_family = sa_family_t(AF_INET)
            sin.sin_port = 0
            sin.sin_addr = in_addr(s_addr: INADDR_ANY)
            let bound = withUnsafePointer(to: &sin) {
                $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                    Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
                }
            }
            if bound != 0 {
                Darwin.close(fd)
                return
            }
        }

        var one: Int32 = 1
        _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
        let flags = fcntl(fd, F_GETFL, 0)
        if flags >= 0 { _ = fcntl(fd, F_SETFL, flags | O_NONBLOCK) }

        var boundStorage = sockaddr_storage()
        var boundLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
        let gotName = withUnsafeMutablePointer(to: &boundStorage) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(fd, $0, &boundLen)
            }
        }
        let port: UInt16 = (gotName == 0 ? UDPEndpoint.fromSockaddr(boundStorage)?.port : nil) ?? 0

        let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: queue)
        source.setEventHandler { [weak self] in
            self?.drainIncoming()
        }
        source.setCancelHandler {
            Darwin.close(fd)
        }

        lock.withLock {
            self.sockFD = fd
            self.isDualStackIPv6 = dualStack
            self.localPort = port
            self.readSource = source
        }
        source.resume()
    }

    var currentDirectPath: (endpoint: UDPEndpoint, rtt: TimeInterval?)? {
        lock.withLock {
            guard let ep = activeEndpoint, let last = lastDirectActivityAt,
                  Date().timeIntervalSince(last) < 20 else {
                return nil
            }
            return (ep, lastDirectRTT)
        }
    }

    /// Sends a WireGuard packet directly over UDP if a healthy direct path exists. Returns `true` if sent.
    @discardableResult
    func sendDirectIfAvailable(_ packet: Data) -> Bool {
        guard let ep = currentDirectPath?.endpoint else { return false }
        sendRaw(packet, to: ep)
        return true
    }

    /// Keeps the active direct path warm by sending a Disco Ping.
    func keepaliveDirectPathIfActive() {
        guard let ep = currentDirectPath?.endpoint else { return }
        sendDiscoPing(to: ep)
    }

    /// Builds a Disco `CallMeMaybe` frame advertising this device's local interface UDP endpoints,
    /// ready to be sent to the server over DERP.
    func makeCallMeMaybeFrame() -> Data? {
        let port = lock.withLock { localPort }
        guard port != 0 else { return nil }
        let endpoints = Self.localInterfaceEndpoints(port: port)
        guard !endpoints.isEmpty else { return nil }
        var body = Data(capacity: 2 + endpoints.count * 18)
        body.append(Self.typeCallMeMaybe)
        body.append(0x00) // version 0
        for ep in endpoints {
            body.append(contentsOf: ep.wireIP16)
            body.append(UInt8((ep.port >> 8) & 0xFF))
            body.append(UInt8(ep.port & 0xFF))
        }
        return wrapDisco(plaintext: body)
    }

    /// Handles a Disco frame received over DERP (usually `CallMeMaybe` or `Ping` from the server).
    func handleDERPDiscoPacket(_ packet: Data) -> Bool {
        guard Self.isDiscoPacket(packet) else { return false }
        guard let inner = unwrapDisco(packet) else { return true }
        guard inner.count >= 2 else { return true }
        let msgType = inner[inner.startIndex]
        let payload = Array(inner.dropFirst(2))

        if msgType == Self.typeCallMeMaybe {
            var endpoints: [UDPEndpoint] = []
            var offset = 0
            while offset + 18 <= payload.count {
                if let ep = UDPEndpoint.fromWire18(payload[offset..<(offset + 18)]) {
                    endpoints.append(ep)
                }
                offset += 18
            }
            if !endpoints.isEmpty {
                let targets = Array(endpoints.prefix(32))
                queue.async { [weak self] in
                    for ep in targets {
                        self?.sendDiscoPing(to: ep)
                    }
                }
            }
        }
        return true
    }

    static func isDiscoPacket(_ packet: Data) -> Bool {
        packet.count >= 6 + 32 + 40 && packet.prefix(6) == discoMagic
    }

    func close() {
        let source: DispatchSourceRead? = lock.withLock {
            closed = true
            sockFD = -1
            activeEndpoint = nil
            pendingPings.removeAll()
            let s = readSource
            readSource = nil
            return s
        }
        source?.cancel()
    }

    private func wrapDisco(plaintext: Data) -> Data {
        let sealed = NaClBox.seal(plaintext: plaintext, sharedKey: discoSharedKey)
        var frame = Data(capacity: 6 + 32 + sealed.count)
        frame.append(Self.discoMagic)
        frame.append(localDiscoPub)
        frame.append(sealed)
        return frame
    }

    private func unwrapDisco(_ packet: Data) -> Data? {
        guard Self.isDiscoPacket(packet) else { return nil }
        let senderDisco = Data(packet[packet.startIndex + 6 ..< packet.startIndex + 38])
        guard senderDisco == serverDiscoPub else { return nil }
        let sealed = Data(packet.dropFirst(38))
        return NaClBox.open(sealed: sealed, sharedKey: discoSharedKey)
    }

    private func sendDiscoPing(to endpoint: UDPEndpoint) {
        let txID = CryptoRandom.bytes(12)
        lock.withLock {
            let now = Date()
            pendingPings = pendingPings.filter { now.timeIntervalSince($0.value.sentAt) < 10 }
            pendingPings[txID] = (endpoint, now)
        }
        var body = Data(capacity: 2 + 12 + 32)
        body.append(Self.typePing)
        body.append(0x00)
        body.append(txID)
        body.append(localNodePub)
        sendRaw(wrapDisco(plaintext: body), to: endpoint)
    }

    private func sendDiscoPong(txID: Data, to endpoint: UDPEndpoint) {
        var body = Data(capacity: 2 + 12 + 18)
        body.append(Self.typePong)
        body.append(0x00)
        body.append(txID)
        body.append(contentsOf: endpoint.wireIP16)
        body.append(UInt8((endpoint.port >> 8) & 0xFF))
        body.append(UInt8(endpoint.port & 0xFF))
        sendRaw(wrapDisco(plaintext: body), to: endpoint)
    }

    private func sendRaw(_ data: Data, to endpoint: UDPEndpoint) {
        let (fd, dual): (Int32, Bool) = lock.withLock { (sockFD, isDualStackIPv6) }
        guard fd >= 0 else { return }

        data.withUnsafeBytes { rawBuf in
            guard let base = rawBuf.baseAddress else { return }
            if dual {
                var (sin6, len) = endpoint.toDualStackSockaddr6()
                withUnsafePointer(to: &sin6) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        _ = Darwin.sendto(fd, base, rawBuf.count, 0, sa, len)
                    }
                }
            } else {
                guard case .ipv4 = endpoint.family else { return }
                var (storage, len) = endpoint.toSockaddrStorage()
                withUnsafePointer(to: &storage) {
                    $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                        _ = Darwin.sendto(fd, base, rawBuf.count, 0, sa, len)
                    }
                }
            }
        }
    }

    private func drainIncoming() {
        let fd = lock.withLock { sockFD }
        guard fd >= 0 else { return }

        var buf = [UInt8](repeating: 0, count: 4096)
        while true {
            var srcStorage = sockaddr_storage()
            var srcLen = socklen_t(MemoryLayout<sockaddr_storage>.size)
            let n = withUnsafeMutablePointer(to: &srcStorage) { storagePtr in
                storagePtr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sa in
                    recvfrom(fd, &buf, buf.count, 0, sa, &srcLen)
                }
            }
            if n <= 0 { break }
            guard let srcEndpoint = UDPEndpoint.fromSockaddr(srcStorage) else { continue }
            let packet = Data(buf[0..<n])

            if Self.isDiscoPacket(packet) {
                handleDirectDiscoPacket(packet, from: srcEndpoint)
            } else {
                // WireGuard packet arriving directly via UDP
                lock.withLock {
                    if activeEndpoint == srcEndpoint {
                        lastDirectActivityAt = Date()
                    }
                }
                onWireGuardPacket(packet)
            }
        }
    }

    private func handleDirectDiscoPacket(_ packet: Data, from endpoint: UDPEndpoint) {
        guard let inner = unwrapDisco(packet), inner.count >= 2 else { return }
        let msgType = inner[inner.startIndex]
        let payload = inner.dropFirst(2)

        switch msgType {
        case Self.typePing:
            guard payload.count >= 12 else { return }
            let txID = Data(payload.prefix(12))
            sendDiscoPong(txID: txID, to: endpoint)
            // Also ping back to verify bidirectional reachability if not already our active endpoint
            let needsProbe = lock.withLock { activeEndpoint != endpoint }
            if needsProbe {
                sendDiscoPing(to: endpoint)
            }

        case Self.typePong:
            guard payload.count >= 12 else { return }
            let txID = Data(payload.prefix(12))
            let now = Date()
            let promoted: (Bool, TimeInterval)? = lock.withLock {
                guard let sent = pendingPings.removeValue(forKey: txID) else { return nil }
                let rtt = now.timeIntervalSince(sent.sentAt)
                let shouldSwitch: Bool
                if activeEndpoint == nil || activeEndpoint == endpoint {
                    shouldSwitch = true
                } else if let last = lastDirectActivityAt, now.timeIntervalSince(last) > 2.0 {
                    shouldSwitch = true
                } else if let prevRTT = lastDirectRTT, rtt < prevRTT * 0.75 {
                    shouldSwitch = true
                } else {
                    shouldSwitch = false
                }
                guard shouldSwitch else { return nil }
                let changed = activeEndpoint != endpoint
                activeEndpoint = endpoint
                lastDirectActivityAt = now
                lastDirectRTT = rtt
                return (changed, rtt)
            }
            if let (changed, rtt) = promoted, changed {
                logger.log(String(format: "Disco: upgraded to direct UDP %@ (RTT %.1fms)", endpoint.description, rtt * 1000))
            }

        default:
            break
        }
    }

    private static func localInterfaceEndpoints(port: UInt16) -> [UDPEndpoint] {
        var ifaddrPtr: UnsafeMutablePointer<ifaddrs>?
        guard getifaddrs(&ifaddrPtr) == 0, let first = ifaddrPtr else { return [] }
        defer { freeifaddrs(first) }

        var results: [UDPEndpoint] = []
        var seen = Set<UDPEndpoint>()
        var cursor: UnsafeMutablePointer<ifaddrs>? = first
        while let current = cursor {
            defer { cursor = current.pointee.ifa_next }
            let flags = Int32(current.pointee.ifa_flags)
            guard (flags & IFF_UP) != 0, (flags & IFF_LOOPBACK) == 0, let addr = current.pointee.ifa_addr else {
                continue
            }
            let family = Int32(addr.pointee.sa_family)
            if family == AF_INET {
                let sin = addr.withMemoryRebound(to: sockaddr_in.self, capacity: 1) { $0.pointee }
                let ip = UInt32(bigEndian: sin.sin_addr.s_addr)
                let firstOctet = (ip >> 24) & 0xFF
                let secondOctet = (ip >> 16) & 0xFF
                // Skip loopback (127/8) and link-local (169.254/16)
                if firstOctet == 127 || (firstOctet == 169 && secondOctet == 254) { continue }
                let ep = UDPEndpoint(family: .ipv4(sin.sin_addr.s_addr), port: port)
                if seen.insert(ep).inserted { results.append(ep) }
            } else if family == AF_INET6 {
                let sin6 = addr.withMemoryRebound(to: sockaddr_in6.self, capacity: 1) { $0.pointee }
                var bytes = [UInt8](repeating: 0, count: 16)
                withUnsafeBytes(of: sin6.sin6_addr) { src in
                    for i in 0..<16 { bytes[i] = src[i] }
                }
                // Skip loopback (::1), link-local (fe80::/10), and Tailscale ULA (fd7a:115c:a1e0::/48)
                let isLoopback = bytes[0..<15].allSatisfy { $0 == 0 } && bytes[15] == 1
                let isLinkLocal = bytes[0] == 0xFE && (bytes[1] & 0xC0) == 0x80
                let isTailscaleULA = bytes[0] == 0xFD && bytes[1] == 0x7A && bytes[2] == 0x11 && bytes[3] == 0x5C
                if isLoopback || isLinkLocal || isTailscaleULA { continue }
                let ep = UDPEndpoint(family: .ipv6(bytes), port: port)
                if seen.insert(ep).inserted { results.append(ep) }
            }
        }
        return results
    }
}
