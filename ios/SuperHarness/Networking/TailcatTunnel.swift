import Foundation
import Network
#if canImport(TailcatKit)
import TailcatKit
#endif

// MARK: - Transport classification

/// How this phone reaches a paired desktop.
public enum MobileTransport: String, Codable, Equatable, Hashable, Sendable {
    case tailscale
    case tailcat
    case lan

    public var label: String {
        switch self {
        case .tailscale: return "Tailscale"
        case .tailcat: return "Tailcat"
        case .lan: return "LAN"
        }
    }

    public var iconName: String {
        switch self {
        case .tailscale: return "network"
        case .tailcat: return "bolt.shield"
        case .lan: return "wifi"
        }
    }

    /// True when `host` is a Tailscale CGNAT IPv4 (`100.64.0.0/10`), Tailscale IPv6 (`fd7a:115c:a1e0::/48`),
    /// or a Tailscale MagicDNS hostname (`*.ts.net`).
    public static func isTailscaleHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if host.hasSuffix(".ts.net") || host.hasSuffix(".ts.net.") {
            return true
        }
        if host.hasPrefix("fd7a:115c:a1e0:") {
            return true
        }
        let parts = host.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4, parts[0] == 100, (64...127).contains(parts[1]) {
            return true
        }
        return false
    }

    public static func isLoopbackHost(_ rawHost: String) -> Bool {
        let host = rawHost.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        return host == "127.0.0.1" || host == "localhost" || host == "::1" || host.hasPrefix("127.")
    }

    public static func classify(url: URL) -> MobileTransport {
        guard let host = url.host else { return .tailcat }
        if isTailscaleHost(host) { return .tailscale }
        if isLoopbackHost(host) { return .tailcat }
        return .lan
    }
}

// MARK: - Tailcat loopback TCP proxy

public enum TailcatProxyError: LocalizedError, Sendable {
    case unavailable
    case invalidAddress
    case listenerFailed(String)

    public var errorDescription: String? {
        switch self {
        case .unavailable:
            return "TailcatKit is not linked in this build."
        case .invalidAddress:
            return "Invalid Tailcat address."
        case .listenerFailed(let msg):
            return "Could not start local Tailcat proxy: \(msg)"
        }
    }
}

/// Interface for a local loopback TCP proxy forwarding to a remote Tailcat endpoint.
public protocol TailcatProxyProtocol: AnyObject, Sendable {
    nonisolated var tailcatAddress: String { get }
    nonisolated var remotePort: UInt16 { get }
    var proxyURL: URL? { get async }
    var isListenerHealthy: Bool { get async }
    func start() async throws -> URL
    func ensureReady(forceRecreateListener: Bool) async throws -> URL
    @discardableResult
    func reconnect(recreateListener: Bool) async throws -> URL
    func stop() async
}

public extension TailcatProxyProtocol {
    func ensureReady() async throws -> URL {
        try await ensureReady(forceRecreateListener: false)
    }

    @discardableResult
    func reconnect() async throws -> URL {
        try await reconnect(recreateListener: true)
    }
}

/// Exposes a remote Desktop's `tailcat` service on a local loopback port (`127.0.0.1:<ephemeral>`)
/// so `URLSession` REST, SSE, dictation, and `AVPlayer` traffic flow over end-to-end encrypted
/// Tailcat WireGuard/DERP/magicsock tunnels without needing a VPN profile or Tailscale account.
public actor TailcatLoopbackProxy: TailcatProxyProtocol {
    public nonisolated let tailcatAddress: String
    public nonisolated let remotePort: UInt16

    private enum ListenerLifecycleEvent: Sendable {
        case ready(UInt16?)
        case waiting
        case stopped
    }

    private let queue = DispatchQueue(label: "com.lxe.superharness.tailcat-proxy", qos: .userInitiated)
    private var listener: NWListener?
    private var listenerGeneration: UInt64 = 0
    private var localPort: UInt16 = 0
    private var isListenerReady: Bool = false
    private var activeTasks: [UUID: Task<Void, Never>] = [:]
    #if canImport(TailcatKit)
    private var client: TailcatClient?
    #endif

    public init(tailcatAddress: String, remotePort: UInt16 = UInt16(PairingLink.defaultPort)) {
        self.tailcatAddress = tailcatAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        self.remotePort = remotePort
    }

    public var isListenerHealthy: Bool {
        isListenerReady && listener != nil && localPort != 0
    }

    /// Starts the local loopback TCP listener (or recreates it if iOS tore it down)
    /// and returns `http://127.0.0.1:<port>`.
    public func start() async throws -> URL {
        try await ensureReady(forceRecreateListener: false)
    }

    /// Ensures both the `TailcatClient` and local loopback `NWListener` are live and accepting
    /// connections, recreating a dead/failed listener (or forcing a fresh socket) when needed.
    public func ensureReady(forceRecreateListener: Bool = false) async throws -> URL {
        #if canImport(TailcatKit)
        if !forceRecreateListener, isListenerHealthy, client != nil,
           let url = URL(string: "http://127.0.0.1:\(localPort)") {
            return url
        }
        if client == nil {
            let tcClient = try makeTailcatClient()
            self.client = tcClient
            Task { _ = try? await tcClient.ping(timeout: .seconds(15)) }
        }
        if !forceRecreateListener, isListenerHealthy,
           let url = URL(string: "http://127.0.0.1:\(localPort)") {
            return url
        }
        return try await bindFreshLoopbackListener()
        #else
        throw TailcatProxyError.unavailable
        #endif
    }

    public var proxyURL: URL? {
        guard isListenerHealthy else { return nil }
        return URL(string: "http://127.0.0.1:\(localPort)")
    }

    /// Rebuilds the underlying `TailcatClient` (and by default rebinds a fresh loopback `NWListener`)
    /// after iOS foreground wake, network path change, or `-1004` connection refused so stale DERP/UDP
    /// sockets and OS-reclaimed loopback listeners are never retried indefinitely.
    @discardableResult
    public func reconnect(recreateListener: Bool = true) async throws -> URL {
        #if canImport(TailcatKit)
        for task in activeTasks.values { task.cancel() }
        activeTasks.removeAll()
        let oldClient = self.client
        self.client = nil
        if let oldClient {
            await oldClient.close()
        }
        let fresh = try makeTailcatClient()
        self.client = fresh
        Task { _ = try? await fresh.ping(timeout: .seconds(15)) }

        if !recreateListener, isListenerHealthy,
           let url = URL(string: "http://127.0.0.1:\(localPort)") {
            return url
        }
        return try await bindFreshLoopbackListener()
        #else
        throw TailcatProxyError.unavailable
        #endif
    }

    public func stop() async {
        for task in activeTasks.values { task.cancel() }
        activeTasks.removeAll()
        tearDownListener()
        #if canImport(TailcatKit)
        if let oldClient = client {
            client = nil
            await oldClient.close()
        }
        #endif
    }

    private func tearDownListener() {
        listenerGeneration &+= 1
        let old = listener
        listener = nil
        localPort = 0
        isListenerReady = false
        old?.stateUpdateHandler = nil
        old?.newConnectionHandler = nil
        old?.cancel()
    }

    private func handleListenerEvent(_ event: ListenerLifecycleEvent, generation: UInt64) {
        guard listenerGeneration == generation, listener != nil else { return }
        switch event {
        case .ready(let port):
            if let port, port != 0 {
                localPort = port
                isListenerReady = true
            }
        case .waiting:
            // Listener is not currently accepting connections; force recreation on next readiness check.
            isListenerReady = false
        case .stopped:
            tearDownListener()
        }
    }

    /// Binds a brand-new TCP `NWListener` on `127.0.0.1:0` and installs continuous state tracking
    /// so post-startup `.failed`/`.cancelled` transitions (e.g. after iOS background suspension)
    /// immediately invalidate `localPort` and `proxyURL`.
    func bindFreshLoopbackListener() async throws -> URL {
        tearDownListener()
        let gen = listenerGeneration

        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let nwListener = try NWListener(using: params)
        self.listener = nwListener

        do {
            let boundPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
                let resumed = LockedFlag()
                nwListener.stateUpdateHandler = { [weak self] state in
                    let event: ListenerLifecycleEvent?
                    switch state {
                    case .ready:
                        let port = nwListener.port?.rawValue
                        if let port, port != 0, resumed.trySet() {
                            continuation.resume(returning: port)
                        }
                        event = .ready(port)
                    case .waiting:
                        event = .waiting
                    case .failed(let error):
                        if resumed.trySet() {
                            continuation.resume(throwing: TailcatProxyError.listenerFailed(error.localizedDescription))
                        }
                        event = .stopped
                    case .cancelled:
                        if resumed.trySet() {
                            continuation.resume(throwing: TailcatProxyError.listenerFailed("Cancelled"))
                        }
                        event = .stopped
                    default:
                        event = nil
                    }
                    if let event {
                        Task { [weak self] in
                            await self?.handleListenerEvent(event, generation: gen)
                        }
                    }
                }
                nwListener.newConnectionHandler = { [weak self] nwConn in
                    Task { [weak self] in
                        #if canImport(TailcatKit)
                        await self?.handleIncoming(nwConn)
                        #else
                        nwConn.cancel()
                        #endif
                    }
                }
                nwListener.start(queue: queue)
            }

            guard self.listenerGeneration == gen, self.listener === nwListener else {
                nwListener.cancel()
                throw TailcatProxyError.listenerFailed("Superseded")
            }
            self.localPort = boundPort
            self.isListenerReady = true
            guard let url = URL(string: "http://127.0.0.1:\(boundPort)") else {
                tearDownListener()
                throw TailcatProxyError.listenerFailed("Invalid loopback port \(boundPort)")
            }
            return url
        } catch {
            if self.listenerGeneration == gen {
                tearDownListener()
            } else {
                nwListener.cancel()
            }
            throw error
        }
    }

    #if DEBUG
    /// Simulates iOS tearing down the local loopback listener (e.g. during background suspension)
    /// so unit tests can assert that `proxyURL` clears and recovery binds a live replacement port.
    func simulateListenerCancelledForTesting() {
        let gen = listenerGeneration
        listener?.cancel()
        handleListenerEvent(.stopped, generation: gen)
    }
    #endif

    #if canImport(TailcatKit)
    private func makeTailcatClient() throws -> TailcatClient {
        guard !tailcatAddress.isEmpty, tailcatAddress.hasPrefix("tc"),
              let parsedAddr = TailcatAddress(rawValue: tailcatAddress) else {
            throw TailcatProxyError.invalidAddress
        }
        return try TailcatClient(address: parsedAddr)
    }

    private func currentClient() throws -> TailcatClient {
        if let existing = client { return existing }
        let fresh = try makeTailcatClient()
        client = fresh
        return fresh
    }

    private func handleIncoming(_ nwConn: NWConnection) {
        let taskId = UUID()
        let port = self.remotePort
        let q = self.queue
        let task = Task { [weak self] in
            defer {
                nwConn.cancel()
                Task { [weak self] in await self?.removeTask(taskId) }
            }
            guard let self else { return }
            do {
                let tcClient = try await self.currentClient()
                try await Self.startNWConnection(nwConn, on: q)
                let tcConn = try await tcClient.connect(port: port, timeout: .seconds(25))
                defer {
                    Task { await tcConn.close() }
                }
                await Self.bridge(local: nwConn, remote: tcConn)
            } catch {
                // Connection closed or failed; cleanup happens in defer.
            }
        }
        activeTasks[taskId] = task
    }

    private func removeTask(_ id: UUID) {
        activeTasks.removeValue(forKey: id)
    }

    private static func startNWConnection(_ conn: NWConnection, on queue: DispatchQueue) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let resumed = LockedFlag()
            conn.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if resumed.trySet() { continuation.resume() }
                case .failed(let err):
                    if resumed.trySet() { continuation.resume(throwing: err) }
                case .cancelled:
                    if resumed.trySet() { continuation.resume(throwing: CancellationError()) }
                default:
                    break
                }
            }
            conn.start(queue: queue)
        }
    }

    private static func bridge(local: NWConnection, remote: TailcatKit.Connection) async {
        await withTaskGroup(of: Void.self) { group in
            // Local URLSession -> Tailcat remote
            group.addTask {
                while !Task.isCancelled {
                    let chunk: (Data?, Bool)
                    do {
                        chunk = try await receiveChunk(from: local)
                    } catch {
                        break
                    }
                    if let data = chunk.0, !data.isEmpty {
                        do {
                            try await remote.send(data, timeout: .seconds(45))
                        } catch {
                            break
                        }
                    }
                    if chunk.1 {
                        try? await remote.closeWrite(timeout: .seconds(5))
                        break
                    }
                }
            }
            // Tailcat remote -> Local URLSession
            group.addTask {
                do {
                    for try await data in remote.incoming {
                        if Task.isCancelled { break }
                        if !data.isEmpty {
                            try await sendChunk(data, to: local, isComplete: false)
                        }
                    }
                    try? await sendChunk(Data(), to: local, isComplete: true)
                } catch {
                    // EOF / closed
                }
            }
            await group.next()
            group.cancelAll()
        }
    }

    private static func receiveChunk(from conn: NWConnection) async throws -> (Data?, Bool) {
        try await withCheckedThrowingContinuation { continuation in
            conn.receive(minimumIncompleteLength: 1, maximumLength: 65_536) { content, _, isComplete, error in
                if let error {
                    continuation.resume(throwing: error)
                } else {
                    continuation.resume(returning: (content, isComplete))
                }
            }
        }
    }

    private static func sendChunk(_ data: Data, to conn: NWConnection, isComplete: Bool) async throws {
        try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
            let content: Data? = data.isEmpty ? nil : data
            conn.send(
                content: content,
                contentContext: isComplete ? .finalMessage : .defaultMessage,
                isComplete: true,
                completion: .contentProcessed { error in
                    if let error {
                        continuation.resume(throwing: error)
                    } else {
                        continuation.resume()
                    }
                }
            )
        }
    }
    #endif
}

private final class LockedFlag: @unchecked Sendable {
    private let lock = NSLock()
    private var set = false

    func trySet() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        if set { return false }
        set = true
        return true
    }
}
