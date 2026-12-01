import CryptoKit
import Foundation

/// Pure-Swift Tailcat v0.8.0 client connecting over DERP + optional Disco direct UDP,
/// WireGuard (`Noise_IKpsk2`), and an embedded userspace IPv6/TCP stack.
public actor TailcatClient {
    public nonisolated let address: TailcatAddress
    private let parsedAddress: ParsedConnInfo
    private let derpMapURL: URL?
    private let logger: any LogSink

    private let nodePrivateKey: Curve25519.KeyAgreement.PrivateKey
    private let nodePublicKeyData: Data
    private let discoPrivateKey: Curve25519.KeyAgreement.PrivateKey
    private let discoPublicKeyData: Data

    /// Lock-protected fast-path packet router so IPv6/WireGuard data packets never spawn
    /// unordered Swift `Task`s or suffer actor hop overhead.
    private final class FastPath: @unchecked Sendable {
        let serverPublicKey: Data
        let lock = NSLock()
        var wgSession: WireGuardSession?
        var derpClient: DERPClient?
        var directUDP: DirectUDPTransport?
        var tcpStack: UserspaceTCPStack?
        var closed = false
        var lastOutboundAt: Date = .distantPast

        init(serverPublicKey: Data) {
            self.serverPublicKey = serverPublicKey
        }

        func sendWireGuardPacket(_ wgPacket: Data) {
            let (udp, derp): (DirectUDPTransport?, DERPClient?) = lock.withLock {
                guard !closed else { return (nil, nil) }
                lastOutboundAt = Date()
                return (directUDP, derpClient)
            }
            if let udp, udp.sendDirectIfAvailable(wgPacket) {
                return
            }
            derp?.sendPacket(to: serverPublicKey, payload: wgPacket)
        }

        func sendOutboundIPPacket(_ ipPacket: Data, onNeedHandshake: @escaping @Sendable () -> Void) {
            let wg: WireGuardSession? = lock.withLock { closed ? nil : wgSession }
            guard let wg else { return }
            if let encrypted = try? wg.encryptTransport(ipPacket: ipPacket) {
                sendWireGuardPacket(encrypted)
            } else {
                onNeedHandshake()
            }
        }
    }

    private let fastPath: FastPath

    private var closed = false
    private var started = false
    private var startupTask: Task<Duration, any Error>?

    private var resolvedRegion: DERPRegionSpec?
    private var maintenanceTask: Task<Void, Never>?

    private var meowed = false
    private var lastMeowRTT: Duration = .zero
    private var meowWaiters: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var handshakeWaiters: [UUID: CheckedContinuation<Void, any Error>] = [:]
    private var lastKeepaliveCheckAt: Date = .distantPast

    /// Creates a client without network access. The first `ping`/`connect` establishes the tunnel.
    public init(
        address: TailcatAddress,
        identity: Identity? = nil,
        derpMapURL: URL? = nil,
        logger: any LogSink = BlackholeLogger()
    ) throws {
        let parsed = try address.decodeWire()
        if parsed.hybrid {
            throw TailcatError.unsupported("hybrid ML-KEM-768 tailcat addresses are not supported by native TailcatKit")
        }
        guard parsed.serverDiscoPublicKey != nil else {
            throw TailcatError.invalidAddress("legacy tailcat address lacks a separate disco key")
        }
        let privKey: Curve25519.KeyAgreement.PrivateKey
        if let identity {
            privKey = try identity.curve25519PrivateKey()
        } else {
            privKey = Curve25519.KeyAgreement.PrivateKey()
        }
        let discoPriv = try TailcatCrypto.discoPrivateKey(forNodePrivateKey: privKey)

        self.address = address
        self.parsedAddress = parsed
        self.derpMapURL = derpMapURL
        self.logger = logger
        self.nodePrivateKey = privKey
        self.nodePublicKeyData = privKey.publicKey.rawRepresentation
        self.discoPrivateKey = discoPriv
        self.discoPublicKeyData = discoPriv.publicKey.rawRepresentation
        self.fastPath = FastPath(serverPublicKey: parsed.serverPublicKey)
        logger.log("TailcatClient: created (pure Swift)")
    }

    public var publicKey: NodePublicKey {
        get async throws {
            guard !closed else { throw TailcatError.closed }
            return NodePublicKey(raw32: nodePublicKeyData)
        }
    }

    /// Measures DERP relay meow/meowed round-trip latency, establishing the tunnel if needed.
    public func ping(timeout: Duration? = .seconds(10)) async throws -> Duration {
        guard !closed else { throw TailcatError.closed }
        let effectiveTimeout = timeout ?? .seconds(10)
        if !started {
            return try await ensureUp(timeout: effectiveTimeout)
        }
        let start = ContinuousClock.now
        meowed = false
        try await performMeowHandshake(timeout: effectiveTimeout)
        return ContinuousClock.now - start
    }

    /// Reports the currently active transport path (direct UDP vs DERP relay).
    public func path(timeout: Duration? = .seconds(10)) async throws -> PathInfo {
        guard !closed else { throw TailcatError.closed }
        let rtt = try await ensureUp(timeout: timeout ?? .seconds(10))
        let direct = fastPath.lock.withLock { fastPath.directUDP }?.currentDirectPath
        if let direct {
            let directLatency = direct.rtt.map { Duration.seconds($0) } ?? rtt
            return PathInfo(
                isDirect: true,
                endpoint: direct.endpoint.description,
                relayRegionCode: nil,
                latency: directLatency
            )
        }
        return PathInfo(
            isDirect: false,
            endpoint: nil,
            relayRegionCode: resolvedRegion?.regionCode,
            latency: rtt
        )
    }

    /// Opens a TCP connection to `port` on the Tailcat server over the WireGuard tunnel.
    public func connect(port: UInt16, timeout: Duration? = .seconds(15)) async throws -> Connection {
        guard !closed else { throw TailcatError.closed }
        guard port != 0 else { throw TailcatError.invalidPort }

        let totalTimeout = timeout ?? .seconds(15)
        let deadline = ContinuousClock.now + totalTimeout
        _ = try await ensureUp(timeout: totalTimeout)

        guard let tcpStack = fastPath.lock.withLock({ fastPath.tcpStack }) else {
            throw TailcatError.closed
        }
        let remaining = deadline - ContinuousClock.now
        if remaining <= .zero { throw TailcatError.timeout }

        let handle = try await tcpStack.connect(remotePort: port, timeout: remaining)
        return Connection(stream: handle)
    }

    /// Allows recently closed TCP connections a brief moment to transmit final ACKs/FINs.
    public func drain(timeout: Duration = .seconds(1)) async throws {
        guard !closed else { return }
        let wait = min(timeout, .milliseconds(100))
        try? await Task.sleep(for: wait)
    }

    /// Shuts down all TCP streams, WireGuard state, direct UDP socket, and DERP connection.
    public func close() async {
        guard !closed else { return }
        closed = true
        started = false
        startupTask?.cancel()
        startupTask = nil
        maintenanceTask?.cancel()
        maintenanceTask = nil

        let pendingMeow = Array(meowWaiters.values)
        meowWaiters.removeAll()
        for w in pendingMeow { w.resume(throwing: TailcatError.closed) }

        let pendingHS = Array(handshakeWaiters.values)
        handshakeWaiters.removeAll()
        for w in pendingHS { w.resume(throwing: TailcatError.closed) }

        // Emit TCP RSTs while DERP/UDP are still open so the remote tailcat server closes its
        // forwarded sockets immediately instead of holding half-open connections.
        let tcp = fastPath.lock.withLock { () -> UserspaceTCPStack? in
            let stack = fastPath.tcpStack
            fastPath.tcpStack = nil
            return stack
        }
        let abortedCount = tcp?.closeAll() ?? 0
        if abortedCount > 0 {
            try? await Task.sleep(for: .milliseconds(25))
        }

        let (udp, derp) = fastPath.lock.withLock {
            fastPath.closed = true
            let res = (fastPath.directUDP, fastPath.derpClient)
            fastPath.directUDP = nil
            fastPath.derpClient = nil
            fastPath.wgSession = nil
            return res
        }
        udp?.close()
        derp?.close()
        logger.log("TailcatClient: closed")
    }

    // MARK: - Startup & Handshake Orchestration

    @discardableResult
    private func ensureUp(timeout: Duration) async throws -> Duration {
        if closed { throw TailcatError.closed }
        let (wg, derp) = fastPath.lock.withLock { (fastPath.wgSession, fastPath.derpClient) }
        if started, let wg, wg.isEstablished, derp?.isConnected == true {
            return lastMeowRTT
        }
        if let existing = startupTask {
            return try await existing.value
        }

        let task = Task<Duration, any Error> {
            try await self.bringUpTunnel(timeout: timeout)
        }
        startupTask = task
        do {
            let latency = try await task.value
            startupTask = nil
            return latency
        } catch {
            startupTask = nil
            throw error
        }
    }

    private func bringUpTunnel(timeout: Duration) async throws -> Duration {
        let deadline = ContinuousClock.now + timeout

        // 1. Expand DERP region if only RegionID was provided
        let region: DERPRegionSpec
        if let existing = resolvedRegion {
            region = existing
        } else if let embedded = parsedAddress.regions.first, !embedded.nodes.isEmpty {
            region = embedded
            resolvedRegion = region
        } else if parsedAddress.regionID > 0 {
            let mapURL = derpMapURL ?? TailcatAddress.defaultDERPMapURL
            let remaining = max(.seconds(2), deadline - ContinuousClock.now)
            region = try await DERPMapFetcher.shared.region(forID: parsedAddress.regionID, mapURL: mapURL, timeout: remaining)
            resolvedRegion = region
        } else {
            throw TailcatError.invalidAddress("no DERP region or regionID in tailcat address")
        }

        if closed { throw TailcatError.closed }

        // 2. Initialize WireGuard session, Userspace TCP stack, and Direct UDP (Disco)
        let fp = fastPath
        if fp.lock.withLock({ fp.wgSession == nil }) {
            let wg = try WireGuardSession(
                localPrivateKey: nodePrivateKey,
                remotePublicKeyData: parsedAddress.serverPublicKey,
                presharedKey: parsedAddress.presharedKey
            )
            fp.lock.withLock { fp.wgSession = wg }
        }
        if fp.lock.withLock({ fp.tcpStack == nil }) {
            let localIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: nodePublicKeyData)
            let remoteIP = TailcatCrypto.tailcatIPv6(forNodePublicKey: parsedAddress.serverPublicKey)
            let stack = UserspaceTCPStack(localIP: localIP, remoteIP: remoteIP) { [weak client = self, fp] ipPacket in
                let captured = client
                fp.sendOutboundIPPacket(ipPacket) {
                    Task {
                        await captured?.initiateWireGuardHandshakeOnce()
                    }
                }
            }
            fp.lock.withLock { fp.tcpStack = stack }
        }
        if fp.lock.withLock({ fp.directUDP == nil }), let serverDisco = parsedAddress.serverDiscoPublicKey {
            let udp = try DirectUDPTransport(
                localNodePublicKey: nodePublicKeyData,
                localDiscoPrivateKey: discoPrivateKey,
                serverDiscoPublicKey: serverDisco,
                logger: logger
            ) { [weak self, fp] wgPacket in
                Self.processWireGuardFastPath(wgPacket, fastPath: fp, client: self)
            }
            udp.start()
            fp.lock.withLock { fp.directUDP = udp }
        }

        // 3. Connect DERP v2 relay
        let currentDERP = fp.lock.withLock { fp.derpClient }
        if currentDERP == nil || currentDERP?.isConnected != true {
            currentDERP?.close()
            let derp = makeDERPClient(nodes: region.nodes)
            let remaining = max(.seconds(2), deadline - ContinuousClock.now)
            try await derp.connect(timeout: remaining)
            if closed { derp.close(); throw TailcatError.closed }
            fp.lock.withLock { fp.derpClient = derp }
        }

        if closed { throw TailcatError.closed }

        // 4. Tailcat Meow handshake over DERP (registers our node key on the server)
        let meowStart = ContinuousClock.now
        let meowBudget = max(.seconds(5), deadline - ContinuousClock.now)
        try await performMeowHandshake(timeout: meowBudget)
        let meowRTT = ContinuousClock.now - meowStart
        lastMeowRTT = meowRTT
        let meowSecs = Double(meowRTT.components.seconds) + Double(meowRTT.components.attoseconds) / 1e18
        fp.lock.withLock { fp.tcpStack }?.notePeerRTT(meowSecs)

        // Advertise our local UDP endpoints via Disco CallMeMaybe so direct UDP upgrades asynchronously
        if let cmm = fp.lock.withLock({ fp.directUDP })?.makeCallMeMaybeFrame() {
            fp.lock.withLock { fp.derpClient }?.sendPacket(to: parsedAddress.serverPublicKey, payload: cmm)
        }

        // 5. WireGuard Noise_IKpsk2 handshake
        if fp.lock.withLock({ fp.wgSession?.isEstablished != true }) {
            let wgBudget = max(.seconds(6), deadline - ContinuousClock.now)
            try await performWireGuardHandshake(timeout: wgBudget)
        }

        started = true
        ensureMaintenanceLoop()
        return meowRTT
    }

    private func makeDERPClient(nodes: [DERPNodeSpec]) -> DERPClient {
        let serverPub = parsedAddress.serverPublicKey
        let fp = fastPath
        return DERPClient(
            nodePrivateKey: nodePrivateKey,
            nodes: nodes,
            logger: logger,
            onPacket: { [weak self, fp, serverPub] srcKey, payload in
                guard srcKey == serverPub else { return }
                if TailcatMeow.isMeowPacket(payload) {
                    if TailcatMeow.isMeowedPacket(payload) {
                        Task { [weak self] in await self?.onMeowedReceived() }
                    }
                    return
                }
                if let udp = fp.lock.withLock({ fp.directUDP }), udp.handleDERPDiscoPacket(payload) {
                    return
                }
                Self.processWireGuardFastPath(payload, fastPath: fp, client: self)
            },
            onDisconnect: { [weak self] err in
                Task { [weak self] in
                    await self?.handleDERPDisconnect(err)
                }
            }
        )
    }

    private nonisolated static func processWireGuardFastPath(
        _ packet: Data,
        fastPath: FastPath,
        client: TailcatClient?
    ) {
        let (wg, tcp): (WireGuardSession?, UserspaceTCPStack?) = fastPath.lock.withLock {
            guard !fastPath.closed else { return (nil, nil) }
            return (fastPath.wgSession, fastPath.tcpStack)
        }
        guard let wg else { return }

        switch wg.receivePacket(packet) {
        case .ipPacket(let ipData):
            tcp?.receiveIPPacket(ipData)

        case .handshakeComplete:
            if let ka = try? wg.encryptTransport(ipPacket: Data()) {
                fastPath.sendWireGuardPacket(ka)
            }
            Task { [weak client] in
                await client?.onWireGuardHandshakeComplete()
            }

        case .cookieReceived:
            Task { [weak client] in
                await client?.initiateWireGuardHandshakeOnce()
            }

        case .keepalive, .ignored:
            break
        }
    }

    private func performMeowHandshake(timeout: Duration) async throws {
        if meowed { return }
        let pingPkt = TailcatMeow.encodePing(nodePublicKey: nodePublicKeyData, discoPublicKey: discoPublicKeyData)
        let serverPub = parsedAddress.serverPublicKey
        let fp = fastPath

        let resendTask = Task {
            while !Task.isCancelled {
                fp.lock.withLock { fp.derpClient }?.sendPacket(to: serverPub, payload: pingPkt)
                try? await Task.sleep(for: .milliseconds(1500))
            }
        }
        defer { resendTask.cancel() }

        let waiterID = UUID()
        let timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await self?.failMeowWaiter(id: waiterID, error: TailcatError.timeout)
        }
        defer { timeoutTask.cancel() }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
                if self.closed {
                    cont.resume(throwing: TailcatError.closed)
                } else if self.meowed {
                    cont.resume()
                } else {
                    self.meowWaiters[waiterID] = cont
                }
            }
        } onCancel: {
            Task { [weak self] in
                await self?.failMeowWaiter(id: waiterID, error: CancellationError())
            }
        }
    }

    private func performWireGuardHandshake(timeout: Duration) async throws {
        if fastPath.lock.withLock({ fastPath.wgSession?.isEstablished == true }) { return }

        // Scale WireGuard handshake resend interval to measured link RTT (at least 2.5s, up to 5s)
        // because each initiation replaces the pending ephemeral keypair; resending faster than
        // 1 RTT on satellite/plane Wi-Fi would overwrite the pending handshake before the reply arrives.
        let meowSecs = Double(lastMeowRTT.components.seconds) + Double(lastMeowRTT.components.attoseconds) / 1e18
        let retryMs = Int(max(2500, min(5000, meowSecs * 2500)))
        let resendTask = Task { [weak self] in
            while !Task.isCancelled {
                await self?.initiateWireGuardHandshakeOnce()
                try? await Task.sleep(for: .milliseconds(retryMs))
            }
        }
        defer { resendTask.cancel() }

        let waiterID = UUID()
        let timeoutTask = Task { [weak self] in
            try? await Task.sleep(for: timeout)
            guard !Task.isCancelled else { return }
            await self?.failHandshakeWaiter(id: waiterID, error: TailcatError.timeout)
        }
        defer { timeoutTask.cancel() }

        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<Void, any Error>) in
                if self.closed {
                    cont.resume(throwing: TailcatError.closed)
                } else if self.fastPath.lock.withLock({ self.fastPath.wgSession?.isEstablished == true }) {
                    cont.resume()
                } else {
                    self.handshakeWaiters[waiterID] = cont
                }
            }
        } onCancel: {
            Task { [weak self] in
                await self?.failHandshakeWaiter(id: waiterID, error: CancellationError())
            }
        }
    }

    private func failMeowWaiter(id: UUID, error: any Error) {
        guard let cont = meowWaiters.removeValue(forKey: id) else { return }
        cont.resume(throwing: error)
    }

    private func failHandshakeWaiter(id: UUID, error: any Error) {
        guard let cont = handshakeWaiters.removeValue(forKey: id) else { return }
        cont.resume(throwing: error)
    }

    private func onMeowedReceived() {
        meowed = true
        let waiters = Array(meowWaiters.values)
        meowWaiters.removeAll()
        for w in waiters { w.resume() }
    }

    private func onWireGuardHandshakeComplete() {
        logger.log("WireGuard: handshake completed")
        let waiters = Array(handshakeWaiters.values)
        handshakeWaiters.removeAll()
        for w in waiters { w.resume() }
    }

    private func initiateWireGuardHandshakeOnce() {
        guard !closed else { return }
        let (wg, derp, udp) = fastPath.lock.withLock {
            (fastPath.wgSession, fastPath.derpClient, fastPath.directUDP)
        }
        guard let wg else { return }
        do {
            let initPkt = try wg.createHandshakeInitiation()
            derp?.sendPacket(to: parsedAddress.serverPublicKey, payload: initPkt)
            udp?.sendDirectIfAvailable(initPkt)
            fastPath.lock.withLock { fastPath.lastOutboundAt = Date() }
        } catch {
            logger.log("WireGuard: initiation failed: \(error)")
        }
    }

    // MARK: - Background Maintenance & Auto-Reconnect

    private func handleDERPDisconnect(_ error: any Error) {
        guard !closed, started else { return }
        logger.log("TailcatClient: DERP dropped (\(error)); scheduling reconnect")
        Task { [weak self] in
            try? await Task.sleep(for: .seconds(1))
            await self?.reconnectDERPIfNeeded()
        }
    }

    private func reconnectDERPIfNeeded() async {
        guard !closed, started, let region = resolvedRegion else { return }
        if fastPath.lock.withLock({ fastPath.derpClient?.isConnected == true }) { return }

        let derp = makeDERPClient(nodes: region.nodes)
        do {
            try await derp.connect(timeout: .seconds(20))
            if closed { derp.close(); return }
            let old = fastPath.lock.withLock { () -> DERPClient? in
                let prev = fastPath.derpClient
                fastPath.derpClient = derp
                return prev
            }
            old?.close()
            let pingPkt = TailcatMeow.encodePing(nodePublicKey: nodePublicKeyData, discoPublicKey: discoPublicKeyData)
            derp.sendPacket(to: parsedAddress.serverPublicKey, payload: pingPkt)
            if let cmm = fastPath.lock.withLock({ fastPath.directUDP })?.makeCallMeMaybeFrame() {
                derp.sendPacket(to: parsedAddress.serverPublicKey, payload: cmm)
            }
            logger.log("TailcatClient: DERP reconnected")
        } catch {
            logger.log("TailcatClient: DERP reconnect failed: \(error)")
        }
    }

    private func ensureMaintenanceLoop() {
        guard maintenanceTask == nil else { return }
        maintenanceTask = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(5))
                guard let self, !Task.isCancelled else { break }
                await self.maintenanceTick()
            }
        }
    }

    private func maintenanceTick() async {
        guard !closed, started else { return }
        if fastPath.lock.withLock({ fastPath.derpClient?.isConnected != true }) {
            await reconnectDERPIfNeeded()
        }
        let (wg, udp, lastOut) = fastPath.lock.withLock {
            (fastPath.wgSession, fastPath.directUDP, fastPath.lastOutboundAt)
        }
        if let wg {
            if wg.needsRekey {
                initiateWireGuardHandshakeOnce()
            } else if Date().timeIntervalSince(lastOut) >= 15 {
                if let ka = try? wg.encryptTransport(ipPacket: Data()) {
                    fastPath.sendWireGuardPacket(ka)
                }
            }
        }
        if Date().timeIntervalSince(lastKeepaliveCheckAt) >= 10 {
            lastKeepaliveCheckAt = Date()
            udp?.keepaliveDirectPathIfActive()
        }
    }
}

public struct PathInfo: Sendable, Hashable {
    public let isDirect: Bool
    public let endpoint: String?
    public let relayRegionCode: String?
    public let latency: Duration

    public init(isDirect: Bool, endpoint: String?, relayRegionCode: String?, latency: Duration) {
        self.isDirect = isDirect
        self.endpoint = endpoint
        self.relayRegionCode = relayRegionCode
        self.latency = latency
    }
}
