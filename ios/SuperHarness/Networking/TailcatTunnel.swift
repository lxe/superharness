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

/// Exposes a remote Desktop's `tailcat` service on a local loopback port (`127.0.0.1:<ephemeral>`)
/// so `URLSession` REST, SSE, dictation, and `AVPlayer` traffic flow over end-to-end encrypted
/// Tailcat WireGuard/DERP/magicsock tunnels without needing a VPN profile or Tailscale account.
public actor TailcatLoopbackProxy {
    public nonisolated let tailcatAddress: String
    public nonisolated let remotePort: UInt16

    private let queue = DispatchQueue(label: "com.lxe.superharness.tailcat-proxy", qos: .userInitiated)
    private var listener: NWListener?
    private var localPort: UInt16 = 0
    private var activeTasks: [UUID: Task<Void, Never>] = [:]
    #if canImport(TailcatKit)
    private var client: TailcatClient?
    #endif

    public init(tailcatAddress: String, remotePort: UInt16 = UInt16(PairingLink.defaultPort)) {
        self.tailcatAddress = tailcatAddress.trimmingCharacters(in: .whitespacesAndNewlines)
        self.remotePort = remotePort
    }

    /// Starts the local loopback TCP listener and returns `http://127.0.0.1:<port>`.
    public func start() async throws -> URL {
        #if canImport(TailcatKit)
        if localPort != 0, listener != nil, let url = URL(string: "http://127.0.0.1:\(localPort)") {
            return url
        }
        guard !tailcatAddress.isEmpty, tailcatAddress.hasPrefix("tc"),
              let parsedAddr = TailcatAddress(rawValue: tailcatAddress) else {
            throw TailcatProxyError.invalidAddress
        }
        let tcClient = try TailcatClient(address: parsedAddr)
        self.client = tcClient
        Task { _ = try? await tcClient.ping(timeout: .seconds(10)) }

        let params = NWParameters.tcp
        params.requiredLocalEndpoint = NWEndpoint.hostPort(host: .ipv4(.loopback), port: .any)
        let nwListener = try NWListener(using: params)
        self.listener = nwListener

        let boundPort: UInt16 = try await withCheckedThrowingContinuation { continuation in
            let resumed = LockedFlag()
            nwListener.stateUpdateHandler = { state in
                switch state {
                case .ready:
                    if let port = nwListener.port?.rawValue, port != 0, resumed.trySet() {
                        continuation.resume(returning: port)
                    }
                case .failed(let error):
                    if resumed.trySet() {
                        continuation.resume(throwing: TailcatProxyError.listenerFailed(error.localizedDescription))
                    }
                case .cancelled:
                    if resumed.trySet() {
                        continuation.resume(throwing: TailcatProxyError.listenerFailed("Cancelled"))
                    }
                default:
                    break
                }
            }
            nwListener.newConnectionHandler = { [weak self] nwConn in
                Task { [weak self] in
                    await self?.handleIncoming(nwConn)
                }
            }
            nwListener.start(queue: queue)
        }

        self.localPort = boundPort
        guard let url = URL(string: "http://127.0.0.1:\(boundPort)") else {
            throw TailcatProxyError.listenerFailed("Invalid loopback port \(boundPort)")
        }
        return url
        #else
        throw TailcatProxyError.unavailable
        #endif
    }

    public var proxyURL: URL? {
        guard localPort != 0 else { return nil }
        return URL(string: "http://127.0.0.1:\(localPort)")
    }

    /// Rebuilds the underlying `TailcatClient` after iOS foreground wake or network path change
    /// so stale DERP/UDP sockets are dropped immediately instead of waiting for TCP timeouts.
    public func reconnect() async {
        #if canImport(TailcatKit)
        for task in activeTasks.values { task.cancel() }
        activeTasks.removeAll()
        let oldClient = self.client
        self.client = nil
        if let oldClient {
            await oldClient.close()
        }
        guard !tailcatAddress.isEmpty, tailcatAddress.hasPrefix("tc"),
              let parsedAddr = TailcatAddress(rawValue: tailcatAddress) else { return }
        if let fresh = try? TailcatClient(address: parsedAddr) {
            self.client = fresh
            Task { _ = try? await fresh.ping(timeout: .seconds(10)) }
        }
        #endif
    }

    public func stop() async {
        for task in activeTasks.values { task.cancel() }
        activeTasks.removeAll()
        listener?.cancel()
        listener = nil
        localPort = 0
        #if canImport(TailcatKit)
        if let oldClient = client {
            client = nil
            await oldClient.close()
        }
        #endif
    }

    #if canImport(TailcatKit)
    private func currentClient() throws -> TailcatClient {
        if let existing = client { return existing }
        guard let parsedAddr = TailcatAddress(rawValue: tailcatAddress) else {
            throw TailcatProxyError.invalidAddress
        }
        let fresh = try TailcatClient(address: parsedAddr)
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
                let tcConn = try await tcClient.connect(port: port, timeout: .seconds(15))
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
                            try await remote.send(data, timeout: .seconds(30))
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
