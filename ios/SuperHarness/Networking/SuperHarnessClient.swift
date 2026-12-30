import Foundation
import ImageIO

public enum SuperHarnessServerEvent: Sendable {
    case connected
    case disconnected(String?)
    case resyncRequired
    case stream(StreamEvent)
    case transcript(SessionTranscriptResult)
    case transcriptDelta(TranscriptDeltaEnvelope)
    case sessions(harnesses: [HarnessDetection]?, sessions: [UnifiedSession], workingSessionIds: [String]? = nil)
    case sessionsDelta(SessionsDeltaEnvelope)
    case activity([String])
    case usage(UsageSnapshot)
    case catalog(HarnessCatalog)
    case state(SuperHarnessState)
    case harnessUpdate(HarnessUpdateJob)
}

public struct ConnectionTestResult: Sendable, Equatable {
    public var ok: Bool
    public var latencyMs: Int
    public var harnessCount: Int
    public var message: String

    public init(ok: Bool, latencyMs: Int, harnessCount: Int, message: String) {
        self.ok = ok
        self.latencyMs = latencyMs
        self.harnessCount = harnessCount
        self.message = message
    }
}

public enum SuperHarnessAPIError: LocalizedError, Sendable {
    case invalidURL(String)
    case unauthorized
    case notFound(String)
    case httpError(Int, String)
    case decodingError(String)

    public var errorDescription: String? {
        switch self {
        case .invalidURL(let raw): return "Invalid host URL: \(raw)"
        case .unauthorized: return "Unauthorized (401). Check your Bearer token."
        case .notFound(let path): return "Endpoint not available on host: \(path)"
        case .httpError(let code, let body): return "HTTP \(code): \(body)"
        case .decodingError(let msg): return "Response decoding error: \(msg)"
        }
    }
}

/// Live streaming audio upload handle opened as soon as voice dictation starts so compressed
/// audio frames upload continuously while the user is still speaking.
public protocol DictationUploadStream: AnyObject, Sendable {
    /// Queues an encoded audio chunk (e.g. ADTS AAC frames) onto the live HTTP request body.
    func append(_ data: Data)
    /// Signals end-of-audio (EOF) and awaits the desktop's transcribed text.
    func finishAndTranscribe() async throws -> String
    /// Immediately aborts the upload and closes the underlying stream.
    func cancel()
}

public enum MediaFetchResult: Sendable, Equatable {
    case modified(Data, etag: String?)
    case notModified
}

public protocol SuperHarnessClientProtocol: Sendable {
    func fetchBootstrap() async throws -> BootstrapPayload
    func fetchBootstrap(lite: Bool) async throws -> BootstrapPayload
    func fetchBootstrap(
        lite: Bool,
        watchSessionId: String?,
        transcriptLimit: Int?,
        sinceTailId: String?,
        raceFreshSocket: Bool
    ) async throws -> BootstrapPayload
    func fetchSessions(query: String?, harness: HarnessGroup?, liveOnly: Bool) async throws -> [UnifiedSession]
    func searchSessions(query: String, harness: HarnessGroup?, limit: Int) async throws -> SessionSearchResult
    func fetchHarnesses() async throws -> [HarnessDetection]
    func fetchTranscript(sessionId: String, limit: Int) async throws -> SessionTranscriptResult
    func fetchTranscriptDeltaOrFull(
        sessionId: String,
        limit: Int,
        sinceTailId: String?,
        raceFreshSocket: Bool
    ) async throws -> TranscriptFetchResult
    /// Timestamp of the most recent SSE chunk or keepalive ping received on the active stream.
    var lastSseActivityAt: Date? { get }
    func fetchUsage(force: Bool) async throws -> UsageSnapshot?
    func fetchCatalog(force: Bool) async throws -> HarnessCatalog?
    func watchSession(sessionId: String?, limit: Int) async
    func fetchMedia(path: String) async throws -> Data
    func fetchMedia(path: String, maxWidth: Int?) async throws -> Data
    /// `ignoreLocalCache` skips the HTTP cache, for a retry after a response that was missing or unusable.
    func fetchMedia(path: String, maxWidth: Int?, ignoreLocalCache: Bool) async throws -> Data
    /// Fetches media conditionally using `If-None-Match` so files overwritten in place refresh
    /// without re-downloading unchanged images.
    func fetchMediaConditional(
        path: String,
        maxWidth: Int?,
        ifNoneMatch: String?,
        ignoreLocalCache: Bool
    ) async throws -> MediaFetchResult
    /// Dictation always goes through the host, which proxies to the server set on the desktop.
    func fetchDictationStatus() async -> DictationStatusResponse?
    func transcribeAudio(wavData: Data) async throws -> String
    func transcribeAudio(wavData: Data, onProgress: (@Sendable (Double) -> Void)?) async throws -> String
    /// Opens a live streaming `POST /api/dictate` upload while the user is speaking.
    /// Returns `nil` when live streaming is unavailable (caller uses buffered `transcribeAudio`).
    func startStreamingDictationUpload(
        contentType: String,
        onBytesUploaded: @escaping @Sendable (Int64) -> Void
    ) -> (any DictationUploadStream)?
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment]) async throws -> SendMessageResult
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment], mode: SendMode) async throws -> SendMessageResult
    /// Sends/steers immediately (`"send"`) or deletes (`"remove"`) a host-queued message.
    func manageQueuedMessage(sessionId: String, id: String, action: String) async throws -> SendMessageResult
    func abortRun(sessionId: String) async throws -> Bool
    func startSession(_ request: StartSessionRequest) async throws -> StartSessionResponse
    func organize(actions: [OrganizeAction]) async throws -> OrganizeResponse
    func fetchFolders() async throws -> FoldersResponse
    func updateSettings(sidebarGroupBy: SidebarGroupBy) async throws -> SuperHarnessSettings?
    func updateSettings(harnessOrder: [String]) async throws -> SuperHarnessSettings?
    func updateSettings(pinnedOrder: [String]) async throws -> SuperHarnessSettings?
    func updateSettings(enabledHarnesses: [String: Bool]) async throws -> SuperHarnessSettings?
    func updateSettings(masterHarness: String, masterModel: String) async throws -> SuperHarnessSettings?
    func archiveSession(sessionId: String, killTmux: Bool) async throws -> ArchiveResponse
    /// Forks a session with its harness's native fork; returns the new session's id.
    func forkSession(sessionId: String) async throws -> ForkSessionResult
    func setSessionUnread(sessionId: String, unread: Bool) async throws
    func controlHarness(harness: HarnessGroup, action: HarnessControlAction) async throws -> ControlHarnessResponse
    /// Asks the host to run a harness's own updater. Progress arrives as `.harnessUpdate` events.
    func startHarnessUpdate(harness: HarnessGroup) async throws -> HarnessUpdateStartResponse
    func cancelHarnessUpdate(harness: HarnessGroup) async throws
    /// Update runs the host knows about, including one already running when the phone connects.
    func fetchHarnessUpdateJobs() async throws -> [HarnessUpdateJob]
    func uploadAttachment(dataUrl: String, filename: String?) async throws -> ImageAttachment
    func uploadAttachmentData(_ data: Data, mimeType: String, filename: String?) async throws -> ImageAttachment
    func registerPushDevice(rid: String, relayUrl: String, enabled: Bool, badgeEnabled: Bool, liveActivitiesEnabled: Bool) async -> Bool
    func sendTestPush() async throws -> Bool
    func testConnection() async throws -> ConnectionTestResult
    func eventStream() -> AsyncStream<SuperHarnessServerEvent>
    /// URL and headers for streaming a host file (a video) straight into a player, which fetches
    /// byte ranges itself. Nil when the client has no host to stream from.
    func mediaStreamRequest(path: String) -> (url: URL, headers: [String: String])?
    /// Sends one line of the phone's connection diagnostics to the host's log. Fire and forget.
    func postClientLog(_ line: String) async
    /// Sends a periodic compact sync perf rollup to `POST /api/metrics/client`. Fire and forget.
    func postSyncMetrics(_ payload: ClientSyncMetricsPayload) async
    /// Reads a host file or directory preview (`GET /api/files/preview`).
    func fetchFilePreview(path: String, startLine: Int?, endLine: Int?) async throws -> FilePreviewData
    /// Downloads raw bytes of a host file (`GET /api/files/download`) for saving/sharing on iOS.
    func downloadFile(path: String) async throws -> Data
}

public extension SuperHarnessClientProtocol {
    func fetchBootstrap(lite: Bool) async throws -> BootstrapPayload {
        try await fetchBootstrap()
    }
    func searchSessions(query: String, harness: HarnessGroup?, limit: Int) async throws -> SessionSearchResult {
        SessionSearchResult(query: query)
    }
    func fetchBootstrap(
        lite: Bool,
        watchSessionId: String?,
        transcriptLimit: Int?,
        sinceTailId: String?,
        raceFreshSocket: Bool
    ) async throws -> BootstrapPayload {
        try await fetchBootstrap(lite: lite)
    }
    func fetchTranscriptDeltaOrFull(
        sessionId: String,
        limit: Int,
        sinceTailId: String?,
        raceFreshSocket: Bool
    ) async throws -> TranscriptFetchResult {
        .full(try await fetchTranscript(sessionId: sessionId, limit: limit))
    }
    var lastSseActivityAt: Date? { nil }
    func transcribeAudio(wavData: Data, onProgress: (@Sendable (Double) -> Void)?) async throws -> String {
        onProgress?(0.0)
        let text = try await transcribeAudio(wavData: wavData)
        onProgress?(1.0)
        return text
    }
    func startStreamingDictationUpload(
        contentType: String,
        onBytesUploaded: @escaping @Sendable (Int64) -> Void
    ) -> (any DictationUploadStream)? { nil }
    func mediaStreamRequest(path: String) -> (url: URL, headers: [String: String])? { nil }
    func postClientLog(_ line: String) async {}
    func postSyncMetrics(_ payload: ClientSyncMetricsPayload) async {}
    func manageQueuedMessage(sessionId: String, id: String, action: String) async throws -> SendMessageResult {
        SendMessageResult(ok: false, error: "Queue actions are not supported on this host.")
    }
    func fetchFilePreview(path: String, startLine: Int?, endLine: Int?) async throws -> FilePreviewData {
        FilePreviewData(
            path: path,
            name: (path as NSString).lastPathComponent,
            kind: "binary",
            error: "File preview is unavailable on this connection."
        )
    }
    func downloadFile(path: String) async throws -> Data {
        throw SuperHarnessAPIError.notFound("/api/files/download")
    }
    func fetchMedia(path: String, maxWidth: Int?) async throws -> Data {
        try await fetchMedia(path: path)
    }
    func fetchMedia(path: String, maxWidth: Int?, ignoreLocalCache: Bool) async throws -> Data {
        try await fetchMedia(path: path, maxWidth: maxWidth)
    }
    func fetchMediaConditional(
        path: String,
        maxWidth: Int?,
        ifNoneMatch: String?,
        ignoreLocalCache: Bool
    ) async throws -> MediaFetchResult {
        let data = try await fetchMedia(path: path, maxWidth: maxWidth, ignoreLocalCache: ignoreLocalCache)
        return .modified(data, etag: nil)
    }
    func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment], mode: SendMode) async throws -> SendMessageResult {
        try await sendMessage(sessionId: sessionId, message: message, attachments: attachments)
    }

    func uploadAttachmentData(_ data: Data, mimeType: String, filename: String?) async throws -> ImageAttachment {
        let dataUrl = "data:\(mimeType);base64,\(data.base64EncodedString())"
        return try await uploadAttachment(dataUrl: dataUrl, filename: filename)
    }

    func registerPushDevice(rid: String, relayUrl: String, enabled: Bool, badgeEnabled: Bool, liveActivitiesEnabled: Bool) async -> Bool { false }
    func sendTestPush() async throws -> Bool { false }
    func fetchFolders() async throws -> FoldersResponse { FoldersResponse() }
    func updateSettings(sidebarGroupBy: SidebarGroupBy) async throws -> SuperHarnessSettings? { nil }
    func updateSettings(harnessOrder: [String]) async throws -> SuperHarnessSettings? { nil }
    func updateSettings(pinnedOrder: [String]) async throws -> SuperHarnessSettings? { nil }
    func updateSettings(enabledHarnesses: [String: Bool]) async throws -> SuperHarnessSettings? { nil }
    func updateSettings(masterHarness: String, masterModel: String) async throws -> SuperHarnessSettings? { nil }
    func startHarnessUpdate(harness: HarnessGroup) async throws -> HarnessUpdateStartResponse {
        HarnessUpdateStartResponse(ok: false, job: nil, error: "Updates are not available here.")
    }
    func cancelHarnessUpdate(harness: HarnessGroup) async throws {}
    func fetchHarnessUpdateJobs() async throws -> [HarnessUpdateJob] { [] }
}

private final class LockedEventIdBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: String?

    func get() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    func set(_ next: String?) {
        lock.lock()
        defer { lock.unlock() }
        value = next
    }
}

private final class LockedDateBox: @unchecked Sendable {
    private let lock = NSLock()
    private var value: Date?

    func get() -> Date? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }

    func set(_ next: Date?) {
        lock.lock()
        defer { lock.unlock() }
        value = next
    }
}

public final class LiveSuperHarnessClient: SuperHarnessClientProtocol, Sendable {
    private static let clientIdDefaultsKey = "sh.mobileClientId"
    public static let defaultSpeculativeRaceGraceNs: UInt64 = 450_000_000

    public let baseURL: URL
    public let clientId: String
    public let transport: MobileTransport
    private let token: String
    private let session: URLSession
    private let sseClient: SSEClient
    private let decoder: JSONDecoder
    private let encoder: JSONEncoder
    private let lastEventIdBox = LockedEventIdBox()
    private let lastSseActivityBox = LockedDateBox()
    private let freshSessionFactory: (@Sendable () -> URLSession)?
    private let speculativeRaceGraceNs: UInt64

    public var lastSseActivityAt: Date? {
        lastSseActivityBox.get()
    }

    private static func makeDedicatedSession(transport: MobileTransport) -> URLSession {
        let cfg = URLSessionConfiguration.default
        // Over Tailcat, fewer concurrent TCP sockets encourage HTTP/1.1 Keep-Alive reuse
        // and avoid paying repeated high-RTT SYN handshakes and slow-start penalties on plane Wi-Fi.
        cfg.httpMaximumConnectionsPerHost = transport == .tailcat ? 3 : 6
        cfg.waitsForConnectivity = false
        cfg.requestCachePolicy = .useProtocolCachePolicy
        cfg.urlCache = URLCache(memoryCapacity: 16 * 1024 * 1024, diskCapacity: 64 * 1024 * 1024)
        cfg.timeoutIntervalForRequest = 45
        cfg.timeoutIntervalForResource = 120
        cfg.httpAdditionalHeaders = ["X-SuperHarness-Transport": transport.rawValue]
        return URLSession(configuration: cfg)
    }

    private static func makeFreshRaceSession(transport: MobileTransport) -> URLSession {
        let cfg = URLSessionConfiguration.ephemeral
        cfg.httpMaximumConnectionsPerHost = 2
        cfg.waitsForConnectivity = false
        cfg.requestCachePolicy = .reloadIgnoringLocalCacheData
        cfg.timeoutIntervalForRequest = 35
        cfg.timeoutIntervalForResource = 60
        cfg.httpAdditionalHeaders = ["X-SuperHarness-Transport": transport.rawValue]
        return URLSession(configuration: cfg)
    }

    public init(
        baseURL: URL,
        token: String,
        transport: MobileTransport? = nil,
        session: URLSession? = nil,
        clientId: String? = nil,
        defaults: UserDefaults = .standard,
        freshSessionFactory: (@Sendable () -> URLSession)? = nil,
        speculativeRaceGraceNs: UInt64 = LiveSuperHarnessClient.defaultSpeculativeRaceGraceNs
    ) {
        let resolvedTransport = transport ?? MobileTransport.classify(url: baseURL)
        self.baseURL = baseURL
        self.transport = resolvedTransport
        self.token = token
        self.session = session ?? Self.makeDedicatedSession(transport: resolvedTransport)
        self.freshSessionFactory = freshSessionFactory
        self.speculativeRaceGraceNs = speculativeRaceGraceNs
        self.sseClient = SSEClient(
            additionalHeaders: ["X-SuperHarness-Transport": resolvedTransport.rawValue]
        )
        self.decoder = JSONDecoder()
        self.encoder = JSONEncoder()
        if let clientId, !clientId.isEmpty {
            self.clientId = clientId
        } else if let stored = defaults.string(forKey: Self.clientIdDefaultsKey), !stored.isEmpty {
            self.clientId = stored
        } else {
            let generated = UUID().uuidString.lowercased()
            defaults.set(generated, forKey: Self.clientIdDefaultsKey)
            self.clientId = generated
        }
    }

    public static func normalizeBaseURL(_ raw: String) throws -> URL {
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else {
            throw SuperHarnessAPIError.invalidURL(raw)
        }
        let withScheme = trimmed.contains("://") ? trimmed : "http://\(trimmed)"
        let withoutTrailingSlash = withScheme.hasSuffix("/") ? String(withScheme.dropLast()) : withScheme
        guard let url = URL(string: withoutTrailingSlash), url.host != nil else {
            throw SuperHarnessAPIError.invalidURL(raw)
        }
        return url
    }

    public func fetchBootstrap() async throws -> BootstrapPayload {
        try await fetchBootstrap(
            lite: false,
            watchSessionId: nil,
            transcriptLimit: nil,
            sinceTailId: nil,
            raceFreshSocket: false
        )
    }

    public func fetchBootstrap(lite: Bool) async throws -> BootstrapPayload {
        try await fetchBootstrap(
            lite: lite,
            watchSessionId: nil,
            transcriptLimit: nil,
            sinceTailId: nil,
            raceFreshSocket: false
        )
    }

    public func fetchBootstrap(
        lite: Bool,
        watchSessionId: String?,
        transcriptLimit: Int?,
        sinceTailId: String?,
        raceFreshSocket: Bool
    ) async throws -> BootstrapPayload {
        do {
            var query: [URLQueryItem] = []
            if lite {
                query.append(URLQueryItem(name: "lite", value: "1"))
            }
            if let watchSessionId, !watchSessionId.isEmpty {
                query.append(URLQueryItem(name: "watchSessionId", value: watchSessionId))
                query.append(URLQueryItem(name: "clientId", value: clientId))
                if let transcriptLimit {
                    query.append(URLQueryItem(name: "transcriptLimit", value: "\(transcriptLimit)"))
                }
                query.append(URLQueryItem(name: "delta", value: "1"))
                if let sinceTailId, !sinceTailId.isEmpty {
                    query.append(URLQueryItem(name: "sinceTailId", value: sinceTailId))
                }
            }
            let payload: BootstrapPayload = try await performRequest(
                path: "/api/bootstrap",
                method: "GET",
                queryItems: query,
                bodyData: nil,
                raceFreshSocket: raceFreshSocket
            )
            if let seq = payload.seq, seq > 0 {
                lastEventIdBox.set(String(seq))
            }
            return payload
        } catch SuperHarnessAPIError.notFound {
            // Graceful fallback to existing controlServer.ts endpoints
            async let harnessesTask = fetchHarnesses()
            async let sessionsTask = fetchSessions(query: nil, harness: nil, liveOnly: false)
            async let usageTask = try? fetchUsage(force: false)
            async let catalogTask = try? fetchCatalog(force: false)

            let harnesses = try await harnessesTask
            let sessions = try await sessionsTask
            let usage = await usageTask
            let catalog = await catalogTask

            var merged = sessions
            if !merged.contains(where: { $0.isMaster }) {
                merged.insert(Self.syntheticMasterSession(), at: 0)
            }
            return BootstrapPayload(
                harnesses: harnesses,
                sessions: merged,
                state: SuperHarnessState(),
                usage: usage,
                catalog: catalog
            )
        }
    }

    public func fetchSessions(query: String?, harness: HarnessGroup?, liveOnly: Bool) async throws -> [UnifiedSession] {
        var items: [URLQueryItem] = []
        if let query, !query.isEmpty {
            items.append(URLQueryItem(name: "q", value: query))
        }
        if let harness {
            items.append(URLQueryItem(name: "harness", value: harness.rawValue))
        }
        if liveOnly {
            items.append(URLQueryItem(name: "live", value: "true"))
        }
        let envelope: SessionsEnvelope = try await request(path: "/api/sessions", method: "GET", queryItems: items)
        return envelope.sessions
    }

    public func searchSessions(query: String, harness: HarnessGroup?, limit: Int = 150) async throws -> SessionSearchResult {
        var items: [URLQueryItem] = [
            URLQueryItem(name: "q", value: query),
            URLQueryItem(name: "limit", value: "\(limit)"),
        ]
        if let harness {
            items.append(URLQueryItem(name: "harness", value: harness.rawValue))
        }
        return try await request(path: "/api/search", method: "GET", queryItems: items)
    }

    public func fetchHarnesses() async throws -> [HarnessDetection] {
        let envelope: HarnessesEnvelope = try await request(path: "/api/harnesses", method: "GET")
        return envelope.harnesses
    }

    public func fetchTranscript(sessionId: String, limit: Int = 40) async throws -> SessionTranscriptResult {
        try await request(
            path: "/api/transcript",
            method: "GET",
            queryItems: [
                URLQueryItem(name: "sessionId", value: sessionId),
                URLQueryItem(name: "limit", value: "\(limit)"),
                URLQueryItem(name: "compact", value: "1"),
                URLQueryItem(name: "clientId", value: clientId),
            ]
        )
    }

    public func fetchTranscriptDeltaOrFull(
        sessionId: String,
        limit: Int = 40,
        sinceTailId: String?,
        raceFreshSocket: Bool = false
    ) async throws -> TranscriptFetchResult {
        guard let sinceTailId, !sinceTailId.isEmpty else {
            let full: SessionTranscriptResult = try await performRequest(
                path: "/api/transcript",
                method: "GET",
                queryItems: [
                    URLQueryItem(name: "sessionId", value: sessionId),
                    URLQueryItem(name: "limit", value: "\(limit)"),
                    URLQueryItem(name: "compact", value: "1"),
                    URLQueryItem(name: "clientId", value: clientId),
                ],
                bodyData: nil,
                raceFreshSocket: raceFreshSocket
            )
            return .full(full)
        }
        return try await performRequest(
            path: "/api/transcript",
            method: "GET",
            queryItems: [
                URLQueryItem(name: "sessionId", value: sessionId),
                URLQueryItem(name: "limit", value: "\(limit)"),
                URLQueryItem(name: "compact", value: "1"),
                URLQueryItem(name: "delta", value: "1"),
                URLQueryItem(name: "clientId", value: clientId),
                URLQueryItem(name: "sinceTailId", value: sinceTailId),
            ],
            bodyData: nil,
            raceFreshSocket: raceFreshSocket
        )
    }

    public func fetchUsage(force: Bool = false) async throws -> UsageSnapshot? {
        do {
            return try await request(
                path: "/api/usage",
                method: "GET",
                queryItems: [URLQueryItem(name: "force", value: force ? "true" : "false")]
            )
        } catch SuperHarnessAPIError.notFound {
            return nil
        }
    }

    public func fetchCatalog(force: Bool = false) async throws -> HarnessCatalog? {
        do {
            return try await request(
                path: "/api/catalog",
                method: "GET",
                queryItems: [URLQueryItem(name: "force", value: force ? "true" : "false")]
            )
        } catch SuperHarnessAPIError.notFound {
            return nil
        }
    }

    public func watchSession(sessionId: String?, limit: Int = 80) async {
        struct WatchBody: Encodable {
            let clientId: String
            let sessionId: String?
            let limit: Int

            enum CodingKeys: String, CodingKey {
                case clientId, sessionId, limit
            }

            func encode(to encoder: Encoder) throws {
                var c = encoder.container(keyedBy: CodingKeys.self)
                try c.encode(clientId, forKey: .clientId)
                if let sessionId {
                    try c.encode(sessionId, forKey: .sessionId)
                } else {
                    try c.encodeNil(forKey: .sessionId)
                }
                try c.encode(limit, forKey: .limit)
            }
        }
        struct WatchResp: Decodable { let ok: Bool? }
        let body = WatchBody(clientId: clientId, sessionId: sessionId, limit: limit)
        let _: WatchResp? = try? await performRequest(
            path: "/api/watch",
            method: "POST",
            queryItems: [],
            bodyData: try? encoder.encode(body),
            timeout: 20,
            retryOnTransientError: true
        )
    }

    public func fetchMedia(path: String) async throws -> Data {
        try await fetchMedia(path: path, maxWidth: nil)
    }

    public func fetchMedia(path: String, maxWidth: Int?) async throws -> Data {
        try await fetchMedia(path: path, maxWidth: maxWidth, ignoreLocalCache: false)
    }

    public func fetchMedia(path: String, maxWidth: Int?, ignoreLocalCache: Bool) async throws -> Data {
        switch try await fetchMediaConditional(
            path: path,
            maxWidth: maxWidth,
            ifNoneMatch: nil,
            ignoreLocalCache: ignoreLocalCache
        ) {
        case .modified(let data, _):
            return data
        case .notModified:
            throw SuperHarnessAPIError.httpError(304, "Unexpected 304 without If-None-Match")
        }
    }

    public func fetchMediaConditional(
        path: String,
        maxWidth: Int?,
        ifNoneMatch: String?,
        ignoreLocalCache: Bool
    ) async throws -> MediaFetchResult {
        var items = [URLQueryItem(name: "path", value: path)]
        if let maxWidth, maxWidth > 0 {
            items.append(URLQueryItem(name: "w", value: String(maxWidth)))
        }
        guard let url = makeURL(path: "/api/media", queryItems: items) else {
            throw SuperHarnessAPIError.invalidURL(path)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 40
        if ignoreLocalCache || (ifNoneMatch != nil && !(ifNoneMatch?.isEmpty ?? true)) {
            req.cachePolicy = .reloadIgnoringLocalCacheData
        }
        if let etag = ifNoneMatch, !etag.isEmpty {
            req.setValue(etag, forHTTPHeaderField: "If-None-Match")
        }
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await fetchDataWithTransientRetry(for: req, retryAllowed: true)
        guard let http = response as? HTTPURLResponse else {
            throw SuperHarnessAPIError.httpError(0, "Invalid HTTP response")
        }
        switch http.statusCode {
        case 304:
            return .notModified
        case 200..<300:
            // A response that cannot be shown (for example a file read while it was still being
            // written) must not be replayed from the HTTP cache on the next attempt.
            if !MediaDataValidator.isUsable(data, forPath: path) {
                session.configuration.urlCache?.removeCachedResponse(for: req)
            }
            let etag = http.value(forHTTPHeaderField: "ETag")
            return .modified(data, etag: etag)
        case 401:
            throw SuperHarnessAPIError.unauthorized
        case 404:
            throw SuperHarnessAPIError.notFound("/api/media")
        default:
            let message = String(data: data, encoding: .utf8) ?? "Media request failed"
            throw SuperHarnessAPIError.httpError(http.statusCode, message)
        }
    }

    public func mediaStreamRequest(path: String) -> (url: URL, headers: [String: String])? {
        guard !path.isEmpty,
              let url = makeURL(path: "/api/media", queryItems: [URLQueryItem(name: "path", value: path), URLQueryItem(name: "raw", value: "1")])
        else { return nil }
        return (url, token.isEmpty ? [:] : ["Authorization": "Bearer \(token)"])
    }

    public func downloadFile(path: String) async throws -> Data {
        guard let url = makeURL(path: "/api/files/download", queryItems: [URLQueryItem(name: "path", value: path)]) else {
            throw SuperHarnessAPIError.invalidURL(path)
        }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 90
        req.cachePolicy = .reloadIgnoringLocalCacheData
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (data, response) = try await fetchDataWithTransientRetry(for: req, retryAllowed: true)
        guard let http = response as? HTTPURLResponse else {
            throw SuperHarnessAPIError.httpError(0, "Invalid HTTP response")
        }
        switch http.statusCode {
        case 200..<300:
            return data
        case 401:
            throw SuperHarnessAPIError.unauthorized
        case 404:
            throw SuperHarnessAPIError.notFound("/api/files/download")
        default:
            let message: String
            if let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
               let errText = obj["error"] as? String, !errText.isEmpty {
                message = errText
            } else {
                message = String(data: data, encoding: .utf8) ?? "Download failed"
            }
            throw SuperHarnessAPIError.httpError(http.statusCode, message)
        }
    }

    public func postClientLog(_ line: String) async {
        guard let url = makeURL(path: "/api/client-log") else { return }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 8
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        req.httpBody = try? JSONSerialization.data(withJSONObject: ["line": line])
        _ = try? await session.data(for: req)
    }

    public func fetchDictationStatus() async -> DictationStatusResponse? {
        guard let url = makeURL(path: "/api/dictate/status") else { return nil }
        var req = URLRequest(url: url)
        req.httpMethod = "GET"
        req.timeoutInterval = 8
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        guard let (data, response) = try? await session.data(for: req),
              let http = response as? HTTPURLResponse,
              (200..<300).contains(http.statusCode) else {
            return nil
        }
        return try? decoder.decode(DictationStatusResponse.self, from: data)
    }

    public static func audioContentType(for data: Data) -> String {
        if data.count >= 4,
           data[data.startIndex] == 0x52,
           data[data.startIndex + 1] == 0x49,
           data[data.startIndex + 2] == 0x46,
           data[data.startIndex + 3] == 0x46 {
            return "audio/wav"
        }
        // Raw ADTS AAC stream syncword (12 bits of 1: 0xFFF)
        if data.count >= 2,
           data[data.startIndex] == 0xFF,
           (data[data.startIndex + 1] & 0xF0) == 0xF0 {
            return "audio/aac"
        }
        return "audio/mp4"
    }

    public func transcribeAudio(wavData: Data) async throws -> String {
        try await transcribeAudio(wavData: wavData, onProgress: nil)
    }

    public func transcribeAudio(
        wavData: Data,
        onProgress: (@Sendable (Double) -> Void)?
    ) async throws -> String {
        guard let url = makeURL(path: "/api/dictate") else {
            throw SuperHarnessAPIError.invalidURL("/api/dictate")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 60
        req.setValue(Self.audioContentType(for: wavData), forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let requestStartedAt = CFAbsoluteTimeGetCurrent()
        onProgress?(0.0)
        let progressDelegate = onProgress.map { handler in
            UploadProgressDelegate(expectedBytes: Int64(wavData.count), onProgress: handler)
        }
        let (data, response) = try await session.upload(for: req, from: wavData, delegate: progressDelegate)
        onProgress?(1.0)
        return try Self.parseDictationResponse(
            data: data,
            response: response,
            byteCount: wavData.count,
            startedAt: requestStartedAt,
            decoder: decoder
        )
    }

    public func startStreamingDictationUpload(
        contentType: String,
        onBytesUploaded: @escaping @Sendable (Int64) -> Void
    ) -> (any DictationUploadStream)? {
        guard let url = makeURL(path: "/api/dictate") else { return nil }
        return LiveDictationUploadStream(
            url: url,
            token: token,
            transport: transport,
            contentType: contentType,
            onBytesUploaded: onBytesUploaded
        )
    }

    fileprivate static func parseDictationResponse(
        data: Data,
        response: URLResponse?,
        byteCount: Int,
        startedAt: CFAbsoluteTime,
        decoder: JSONDecoder
    ) throws -> String {
        guard let http = response as? HTTPURLResponse else {
            throw SuperHarnessAPIError.httpError(0, "Invalid HTTP response")
        }
        #if DEBUG
        // Splits the round trip into YapYap time (reported by the host) and everything else
        // (upload, host proxy, response), which is the network overhead to keep near zero.
        struct TimingEnvelope: Decodable {
            struct Timing: Decodable { var readMs: Double?; var yapyapMs: Double? }
            var timing: Timing?
        }
        let totalMs = (CFAbsoluteTimeGetCurrent() - startedAt) * 1000
        if let timing = (try? decoder.decode(TimingEnvelope.self, from: data))?.timing, let yapyapMs = timing.yapyapMs {
            print(String(format: "PERF dictate bytes=%d total_ms=%.0f yapyap_ms=%.0f host_read_ms=%.0f overhead_ms=%.0f",
                         byteCount, totalMs, yapyapMs, timing.readMs ?? 0, totalMs - yapyapMs))
        } else {
            print(String(format: "PERF dictate bytes=%d total_ms=%.0f (host sent no timing)", byteCount, totalMs))
        }
        #endif
        if http.statusCode == 401 {
            throw SuperHarnessAPIError.unauthorized
        }
        if http.statusCode == 404 {
            throw SuperHarnessAPIError.notFound("/api/dictate")
        }
        if let parsed = try? decoder.decode(DictationResult.self, from: data) {
            if parsed.ok, let text = parsed.text {
                return text
            }
            throw SuperHarnessAPIError.httpError(http.statusCode, parsed.error ?? "Transcription failed")
        }
        let body = String(data: data, encoding: .utf8) ?? "Transcription failed"
        throw SuperHarnessAPIError.httpError(http.statusCode, body)
    }

    public func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment]) async throws -> SendMessageResult {
        try await sendMessage(sessionId: sessionId, message: message, attachments: attachments, mode: .steer)
    }

    public func sendMessage(sessionId: String, message: String, attachments: [ImageAttachment], mode: SendMode) async throws -> SendMessageResult {
        struct SendBody: Encodable {
            let sessionId: String
            let message: String
            let attachments: [ImageAttachment]?
            let mode: String
            let force: Bool
        }
        // Avoid re-uploading megabytes of base64 previewDataUrl when the attachment is already stored on host.
        let wireAttachments: [ImageAttachment]? = attachments.isEmpty ? nil : attachments.map { att in
            guard !att.path.isEmpty else { return att }
            return ImageAttachment(
                id: att.id,
                name: att.name,
                path: att.path,
                mimeType: att.mimeType,
                previewDataUrl: nil,
                sizeBytes: att.sizeBytes
            )
        }
        let body = SendBody(
            sessionId: sessionId,
            message: message,
            attachments: wireAttachments,
            mode: mode.rawValue,
            force: mode == .steer
        )
        return try await request(path: "/api/send", method: "POST", body: body)
    }

    public func manageQueuedMessage(sessionId: String, id: String, action: String) async throws -> SendMessageResult {
        struct ManageQueueBody: Encodable {
            let sessionId: String
            let id: String
            let action: String
        }
        return try await request(
            path: "/api/queue/manage",
            method: "POST",
            body: ManageQueueBody(sessionId: sessionId, id: id, action: action)
        )
    }

    public func postSyncMetrics(_ payload: ClientSyncMetricsPayload) async {
        struct Ack: Decodable { let ok: Bool }
        do {
            let _: Ack = try await performRequest(
                path: "/api/metrics/client",
                method: "POST",
                queryItems: [],
                bodyData: try encoder.encode(payload),
                timeout: 10,
                retryOnTransientError: false,
                recordMetrics: false
            )
        } catch {
            // Silently ignore (e.g. 404 on older desktops or transient offline state)
        }
    }

    private func scheduleMetricsFlushIfDue() {
        guard let snap = SyncMetricsRecorder.shared.claimSnapshotIfDue(
            clientId: clientId,
            transport: transport.rawValue
        ) else {
            return
        }
        Task.detached(priority: .utility) { [weak self] in
            await self?.postSyncMetrics(snap)
        }
    }

    public func abortRun(sessionId: String) async throws -> Bool {
        struct AbortBody: Encodable { let sessionId: String }
        struct AbortResp: Decodable { let ok: Bool }
        do {
            let resp: AbortResp = try await request(path: "/api/abort", method: "POST", body: AbortBody(sessionId: sessionId))
            return resp.ok
        } catch SuperHarnessAPIError.notFound {
            return false
        }
    }

    public func startSession(_ startRequest: StartSessionRequest) async throws -> StartSessionResponse {
        try await request(path: "/api/start", method: "POST", body: startRequest)
    }

    public func organize(actions: [OrganizeAction]) async throws -> OrganizeResponse {
        struct OrganizeBody: Encodable { let actions: [OrganizeAction] }
        return try await request(path: "/api/organize", method: "POST", body: OrganizeBody(actions: actions))
    }

    public func fetchFolders() async throws -> FoldersResponse {
        try await request(path: "/api/folders", method: "GET")
    }

    public func updateSettings(sidebarGroupBy: SidebarGroupBy) async throws -> SuperHarnessSettings? {
        struct SettingsBody: Encodable { let sidebarGroupBy: String }
        let res: UpdateSettingsResponse = try await request(
            path: "/api/settings",
            method: "POST",
            body: SettingsBody(sidebarGroupBy: sidebarGroupBy.rawValue)
        )
        return res.settings
    }

    public func updateSettings(harnessOrder: [String]) async throws -> SuperHarnessSettings? {
        struct SettingsBody: Encodable { let harnessOrder: [String] }
        let res: UpdateSettingsResponse = try await request(
            path: "/api/settings",
            method: "POST",
            body: SettingsBody(harnessOrder: harnessOrder)
        )
        return res.settings
    }

    public func updateSettings(enabledHarnesses: [String: Bool]) async throws -> SuperHarnessSettings? {
        struct SettingsBody: Encodable { let enabledHarnesses: [String: Bool] }
        let res: UpdateSettingsResponse = try await request(
            path: "/api/settings",
            method: "POST",
            body: SettingsBody(enabledHarnesses: enabledHarnesses)
        )
        return res.settings
    }

    public func updateSettings(pinnedOrder: [String]) async throws -> SuperHarnessSettings? {
        struct SettingsBody: Encodable { let pinnedOrder: [String] }
        let res: UpdateSettingsResponse = try await request(
            path: "/api/settings",
            method: "POST",
            body: SettingsBody(pinnedOrder: pinnedOrder)
        )
        return res.settings
    }

    public func updateSettings(masterHarness: String, masterModel: String) async throws -> SuperHarnessSettings? {
        struct MasterPatch: Encodable {
            let harness: String
            let model: String
        }
        struct SettingsBody: Encodable { let master: MasterPatch }
        let res: UpdateSettingsResponse = try await request(
            path: "/api/settings",
            method: "POST",
            body: SettingsBody(master: MasterPatch(harness: masterHarness, model: masterModel))
        )
        return res.settings
    }

    public func archiveSession(sessionId: String, killTmux: Bool) async throws -> ArchiveResponse {
        struct ArchiveBody: Encodable { let sessionId: String; let killTmux: Bool }
        do {
            return try await request(path: "/api/archive", method: "POST", body: ArchiveBody(sessionId: sessionId, killTmux: killTmux))
        } catch SuperHarnessAPIError.notFound {
            // Fall back to hiding if archive endpoint is not yet wired on host
            _ = try? await organize(actions: [OrganizeAction(type: .hideSession, sessionId: sessionId)])
            return ArchiveResponse(ok: true, method: "hide-fallback", error: nil)
        }
    }

    public func forkSession(sessionId: String) async throws -> ForkSessionResult {
        struct ForkBody: Encodable { let sessionId: String }
        return try await request(path: "/api/fork", method: "POST", body: ForkBody(sessionId: sessionId))
    }

    /// POST /api/sessions/read marks a session read; with `unread: true` it marks it unread.
    public func setSessionUnread(sessionId: String, unread: Bool) async throws {
        struct ReadBody: Encodable { let sessionId: String; let unread: Bool? }
        struct ReadResponse: Decodable { let ok: Bool? }
        let _: ReadResponse = try await request(
            path: "/api/sessions/read",
            method: "POST",
            body: ReadBody(sessionId: sessionId, unread: unread ? true : nil)
        )
    }

    public func fetchFilePreview(path: String, startLine: Int?, endLine: Int?) async throws -> FilePreviewData {
        var items = [URLQueryItem(name: "path", value: path)]
        if let startLine { items.append(URLQueryItem(name: "startLine", value: "\(startLine)")) }
        if let endLine { items.append(URLQueryItem(name: "endLine", value: "\(endLine)")) }
        return try await request(path: "/api/files/preview", method: "GET", queryItems: items)
    }

    public func controlHarness(harness: HarnessGroup, action: HarnessControlAction) async throws -> ControlHarnessResponse {
        struct ControlBody: Encodable { let harness: HarnessGroup; let action: HarnessControlAction }
        return try await request(path: "/api/control-harness", method: "POST", body: ControlBody(harness: harness, action: action))
    }

    public func startHarnessUpdate(harness: HarnessGroup) async throws -> HarnessUpdateStartResponse {
        struct Empty: Encodable {}
        return try await request(path: "/api/harnesses/\(harness.rawValue)/update", method: "POST", body: Empty())
    }

    public func fetchHarnessUpdateJobs() async throws -> [HarnessUpdateJob] {
        struct Reply: Decodable { let jobs: [HarnessUpdateJob]? }
        let reply: Reply = try await request(path: "/api/harnesses/updates", method: "GET")
        return reply.jobs ?? []
    }

    public func cancelHarnessUpdate(harness: HarnessGroup) async throws {
        struct Empty: Encodable {}
        struct Reply: Decodable { let ok: Bool }
        let _: Reply = try await request(path: "/api/harnesses/\(harness.rawValue)/update/cancel", method: "POST", body: Empty())
    }

    public func uploadAttachment(dataUrl: String, filename: String?) async throws -> ImageAttachment {
        struct AttachmentBody: Encodable { let dataUrl: String; let filename: String? }
        do {
            return try await request(
                path: "/api/attachments",
                method: "POST",
                body: AttachmentBody(dataUrl: dataUrl, filename: filename)
            )
        } catch SuperHarnessAPIError.notFound {
            return ImageAttachment(
                name: filename ?? "image.jpg",
                path: "",
                mimeType: "image/jpeg",
                previewDataUrl: dataUrl
            )
        }
    }

    /// Raw binary upload (zero base64 overhead) supporting images, videos, and arbitrary files up to 50 MB.
    public func uploadAttachmentData(_ data: Data, mimeType: String, filename: String?) async throws -> ImageAttachment {
        guard let url = makeURL(path: "/api/attachments") else {
            throw SuperHarnessAPIError.invalidURL("/api/attachments")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 120
        req.httpBody = data
        // The host treats an application/json body as its base64 upload form, so a .json file
        // travels as a generic binary; its name keeps the extension.
        let wireType = (mimeType.isEmpty || mimeType.lowercased() == "application/json") ? "application/octet-stream" : mimeType
        req.setValue(wireType, forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if let filename, !filename.isEmpty {
            let encoded = filename.addingPercentEncoding(withAllowedCharacters: .urlPathAllowed) ?? filename
            req.setValue(encoded, forHTTPHeaderField: "X-Filename")
        }
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        let (respData, response) = try await session.data(for: req)
        guard let http = response as? HTTPURLResponse else {
            throw SuperHarnessAPIError.httpError(0, "Invalid HTTP response")
        }
        switch http.statusCode {
        case 200..<300:
            return try decoder.decode(ImageAttachment.self, from: respData)
        case 401:
            throw SuperHarnessAPIError.unauthorized
        case 404:
            throw SuperHarnessAPIError.notFound("/api/attachments")
        default:
            let message = String(data: respData, encoding: .utf8) ?? "Attachment upload failed"
            throw SuperHarnessAPIError.httpError(http.statusCode, message)
        }
    }

    public func registerPushDevice(
        rid: String,
        relayUrl: String,
        enabled: Bool,
        badgeEnabled: Bool,
        liveActivitiesEnabled: Bool = true
    ) async -> Bool {
        struct PushRegBody: Encodable {
            let rid: String
            let relayUrl: String
            let enabled: Bool
            let badgeEnabled: Bool
            let liveActivitiesEnabled: Bool
        }
        struct PushRegResp: Decodable { let ok: Bool }
        do {
            let resp: PushRegResp = try await request(
                path: "/api/push/register",
                method: "POST",
                body: PushRegBody(
                    rid: rid,
                    relayUrl: relayUrl,
                    enabled: enabled,
                    badgeEnabled: badgeEnabled,
                    liveActivitiesEnabled: liveActivitiesEnabled
                )
            )
            return resp.ok
        } catch {
            return false
        }
    }

    public func sendTestPush() async throws -> Bool {
        struct PushTestBody: Encodable { let title: String; let body: String }
        struct PushTestResp: Decodable { let ok: Bool }
        let resp: PushTestResp = try await request(
            path: "/api/push/test",
            method: "POST",
            body: PushTestBody(title: "Superharness", body: "Push notifications are active!")
        )
        return resp.ok
    }

    public func testConnection() async throws -> ConnectionTestResult {
        let start = Date()
        do {
            let health: HealthCheckResponse = try await request(path: "/api/health", method: "GET")
            let ms = Int(Date().timeIntervalSince(start) * 1000.0)
            let harnesses = (try? await fetchHarnesses()) ?? []
            let installedCount = harnesses.filter(\.installed).count
            let protoSuffix = health.protocolVersion.map { " · Sync v\($0)" } ?? ""
            let harnessSuffix = installedCount > 0 ? " · \(installedCount) harnesses" : ""
            return ConnectionTestResult(
                ok: health.ok,
                latencyMs: ms,
                harnessCount: installedCount,
                message: "Connected (\(ms)ms)\(protoSuffix)\(harnessSuffix)"
            )
        } catch SuperHarnessAPIError.notFound {
            let harnesses = try await fetchHarnesses()
            let ms = Int(Date().timeIntervalSince(start) * 1000.0)
            let installedCount = harnesses.filter(\.installed).count
            return ConnectionTestResult(
                ok: true,
                latencyMs: ms,
                harnessCount: installedCount,
                message: "Connected (\(ms)ms) · \(installedCount) harnesses detected"
            )
        }
    }

    public func eventStream() -> AsyncStream<SuperHarnessServerEvent> {
        guard let url = makeURL(
            path: "/api/events",
            queryItems: [
                URLQueryItem(name: "clientId", value: clientId),
                URLQueryItem(name: "delta", value: "1"),
            ]
        ) else {
            return AsyncStream { $0.finish() }
        }
        let idBox = lastEventIdBox
        let activityBox = lastSseActivityBox
        let metrics = SyncMetricsRecorder.shared
        return AsyncStream { continuation in
            let frames = sseClient.stream(
                url: url,
                bearerToken: token,
                initialLastEventId: idBox.get(),
                latestEventId: { idBox.get() },
                onStateChange: { connected, reason in
                    if connected {
                        activityBox.set(Date())
                        continuation.yield(.connected)
                    } else {
                        metrics.recordSseReconnect()
                        continuation.yield(.disconnected(reason))
                    }
                },
                onEventIdUpdate: { newId in
                    idBox.set(newId)
                },
                onChunk: { bytes, frameCount in
                    metrics.recordSseChunk(bytes: bytes, frames: frameCount)
                },
                onActivity: {
                    activityBox.set(Date())
                }
            )

            let task = Task {
                let jsonDecoder = JSONDecoder()
                for await frame in frames {
                    if let id = frame.id, !id.isEmpty {
                        idBox.set(id)
                    }
                    if frame.event == "resync_required" {
                        continuation.yield(.resyncRequired)
                        continue
                    }
                    guard let data = frame.data.data(using: .utf8) else { continue }
                    let decodeStart = CFAbsoluteTimeGetCurrent()
                    switch frame.event {
                    case "connected":
                        continuation.yield(.connected)
                    case "stream":
                        if let ev = try? jsonDecoder.decode(StreamEvent.self, from: data) {
                            continuation.yield(.stream(ev))
                        }
                    case "transcript":
                        if let tr = try? jsonDecoder.decode(SessionTranscriptResult.self, from: data) {
                            metrics.recordDecode(decodeMs: (CFAbsoluteTimeGetCurrent() - decodeStart) * 1000.0)
                            continuation.yield(.transcript(tr))
                        }
                    case "transcript_delta":
                        if let delta = try? jsonDecoder.decode(TranscriptDeltaEnvelope.self, from: data) {
                            metrics.recordDecode(decodeMs: (CFAbsoluteTimeGetCurrent() - decodeStart) * 1000.0)
                            continuation.yield(.transcriptDelta(delta))
                        }
                    case "sessions":
                        if let env = try? jsonDecoder.decode(SessionsEnvelope.self, from: data) {
                            metrics.recordDecode(decodeMs: (CFAbsoluteTimeGetCurrent() - decodeStart) * 1000.0)
                            continuation.yield(.sessions(harnesses: env.harnesses, sessions: env.sessions, workingSessionIds: env.activeWorkingSessionIds))
                        }
                    case "sessions_delta":
                        if let delta = try? jsonDecoder.decode(SessionsDeltaEnvelope.self, from: data) {
                            metrics.recordDecode(decodeMs: (CFAbsoluteTimeGetCurrent() - decodeStart) * 1000.0)
                            continuation.yield(.sessionsDelta(delta))
                        }
                    case "activity":
                        if let env = try? jsonDecoder.decode(ActivityUpdateEnvelope.self, from: data) {
                            continuation.yield(.activity(env.workingSessionIds))
                        }
                    case "usage":
                        if let usage = try? jsonDecoder.decode(UsageSnapshot.self, from: data) {
                            continuation.yield(.usage(usage))
                        }
                    case "catalog":
                        if let catalog = try? jsonDecoder.decode(HarnessCatalog.self, from: data) {
                            continuation.yield(.catalog(catalog))
                        }
                    case "state":
                        if let state = try? jsonDecoder.decode(SuperHarnessState.self, from: data) {
                            continuation.yield(.state(state))
                        }
                    case "harness_update":
                        if let job = try? jsonDecoder.decode(HarnessUpdateJob.self, from: data) {
                            continuation.yield(.harnessUpdate(job))
                        }
                    default:
                        break
                    }
                    self.scheduleMetricsFlushIfDue()
                }
                continuation.finish()
            }

            continuation.onTermination = { _ in
                task.cancel()
            }
        }
    }

    // MARK: - HTTP Plumbing

    private func makeURL(path: String, queryItems: [URLQueryItem] = []) -> URL? {
        var comps = URLComponents(url: baseURL.appendingPathComponent(path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))), resolvingAgainstBaseURL: false)
        if !queryItems.isEmpty {
            comps?.queryItems = queryItems
            // URLComponents leaves "+" as is, and the host reads "+" in a query as a space,
            // which would turn a file path containing "+" into a 404.
            let encoded = comps?.percentEncodedQuery?.replacingOccurrences(of: "+", with: "%2B")
            comps?.percentEncodedQuery = encoded
        }
        return comps?.url
    }

    private func request<Response: Decodable>(
        path: String,
        method: String,
        queryItems: [URLQueryItem] = []
    ) async throws -> Response {
        try await performRequest(path: path, method: method, queryItems: queryItems, bodyData: nil)
    }

    private func request<Body: Encodable, Response: Decodable>(
        path: String,
        method: String,
        queryItems: [URLQueryItem] = [],
        body: Body
    ) async throws -> Response {
        let data = try encoder.encode(body)
        return try await performRequest(path: path, method: method, queryItems: queryItems, bodyData: data)
    }

    /// Returns true for transient transport failures where retrying an idempotent request
    /// after a brief pause is safe and effective on flaky/high-RTT links (e.g. plane Wi-Fi).
    public static func isRetryableTransportError(_ error: Error) -> Bool {
        guard let urlErr = error as? URLError else { return false }
        switch urlErr.code {
        case .timedOut, .networkConnectionLost, .cannotConnectToHost, .cannotFindHost, .dnsLookupFailed:
            return true
        default:
            return false
        }
    }

    private func fetchDataWithTransientRetry(
        for req: URLRequest,
        retryAllowed: Bool,
        raceFreshSocket: Bool = false
    ) async throws -> (Data, URLResponse) {
        if raceFreshSocket {
            return try await fetchDataWithSpeculativeRace(for: req)
        }
        do {
            return try await session.data(for: req)
        } catch {
            guard retryAllowed, !Task.isCancelled, Self.isRetryableTransportError(error) else {
                throw error
            }
            let jitterMs = UInt64.random(in: 650...1050)
            try await Task.sleep(nanoseconds: jitterMs * 1_000_000)
            try Task.checkCancellation()
            return try await session.data(for: req)
        }
    }

    /// Warm-resume speculative socket race: fires immediately on the existing pooled HTTP/1.1
    /// `URLSession`, and after a short grace window (`speculativeRaceGraceNs`, default 450ms)
    /// races a fresh ephemeral `URLSession` socket alongside it. On a healthy link the pooled
    /// socket wins with zero extra handshake; on a half-open blackholed cellular/Tailscale
    /// keep-alive after backgrounding, the fresh socket wins immediately and evicts the dead
    /// pooled connections via `session.reset`.
    private func fetchDataWithSpeculativeRace(for req: URLRequest) async throws -> (Data, URLResponse) {
        let pooledSession = self.session
        let transport = self.transport
        let factory = self.freshSessionFactory
        let graceNs = self.speculativeRaceGraceNs

        return try await withThrowingTaskGroup(of: (data: Data, response: URLResponse, fromFresh: Bool).self) { group in
            group.addTask {
                let (data, response) = try await pooledSession.data(for: req)
                return (data, response, false)
            }
            group.addTask {
                if graceNs > 0 {
                    try await Task.sleep(nanoseconds: graceNs)
                }
                try Task.checkCancellation()
                let fresh = factory?() ?? Self.makeFreshRaceSession(transport: transport)
                defer { fresh.invalidateAndCancel() }
                var freshReq = req
                freshReq.cachePolicy = .reloadIgnoringLocalCacheData
                let (data, response) = try await fresh.data(for: freshReq)
                return (data, response, true)
            }

            var lastError: Error?
            while true {
                do {
                    guard let winner = try await group.next() else {
                        throw lastError ?? URLError(.cannotConnectToHost)
                    }
                    group.cancelAll()
                    if winner.fromFresh {
                        // A fresh TCP socket beat the pooled keep-alive (which was likely blackholed
                        // by a cellular NAT timeout or Wi-Fi↔5G handoff); evict dead pooled sockets.
                        pooledSession.reset {}
                    }
                    return (winner.data, winner.response)
                } catch is CancellationError {
                    if Task.isCancelled { throw CancellationError() }
                    if let lastError, group.isEmpty { throw lastError }
                    continue
                } catch {
                    lastError = error
                    // Keep waiting for the sibling racer if it is still running.
                    if group.isEmpty {
                        throw error
                    }
                }
            }
        }
    }

    private func performRequest<Response: Decodable>(
        path: String,
        method: String,
        queryItems: [URLQueryItem],
        bodyData: Data?,
        timeout: TimeInterval? = nil,
        retryOnTransientError: Bool? = nil,
        recordMetrics: Bool = true,
        raceFreshSocket: Bool = false
    ) async throws -> Response {
        guard let url = makeURL(path: path, queryItems: queryItems) else {
            throw SuperHarnessAPIError.invalidURL(path)
        }
        var req = URLRequest(url: url)
        req.httpMethod = method
        // Generous timeouts for high-RTT / packet-loss networks (plane Wi-Fi, 1-bar cellular,
        // Tailcat DERP): 35s for GET reads and 40s for mutations instead of the old 15s cap.
        req.timeoutInterval = timeout ?? (method == "GET" ? 35 : 40)
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if let bodyData {
            req.httpBody = bodyData
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        }

        let reqStart = CFAbsoluteTimeGetCurrent()
        let shouldRetry = retryOnTransientError ?? (method == "GET")
        let (data, response) = try await fetchDataWithTransientRetry(
            for: req,
            retryAllowed: shouldRetry,
            raceFreshSocket: raceFreshSocket && method == "GET"
        )
        let rttMs = (CFAbsoluteTimeGetCurrent() - reqStart) * 1000.0
        guard let http = response as? HTTPURLResponse else {
            throw SuperHarnessAPIError.httpError(0, "Invalid HTTP response")
        }
        switch http.statusCode {
        case 200..<300:
            do {
                let decStart = CFAbsoluteTimeGetCurrent()
                let decoded = try decoder.decode(Response.self, from: data)
                if recordMetrics {
                    let decMs = (CFAbsoluteTimeGetCurrent() - decStart) * 1000.0
                    SyncMetricsRecorder.shared.recordRest(rttMs: rttMs, decodeMs: decMs)
                    scheduleMetricsFlushIfDue()
                }
                return decoded
            } catch {
                let first = Self.describeDecodeFailure(error, path: path, status: http.statusCode, data: data)
                guard method == "GET" else { throw SuperHarnessAPIError.decodingError(first) }
                // A body that does not decode may be a stale copy from the HTTP cache (a 304
                // answered from URLCache). Drop it and ask the host once more for a fresh body.
                session.configuration.urlCache?.removeCachedResponse(for: req)
                var fresh = req
                fresh.cachePolicy = .reloadIgnoringLocalCacheData
                fresh.setValue(nil, forHTTPHeaderField: "If-None-Match")
                let (data2, response2) = try await session.data(for: fresh)
                let status2 = (response2 as? HTTPURLResponse)?.statusCode ?? 0
                do {
                    guard (200..<300).contains(status2) else { throw SuperHarnessAPIError.httpError(status2, "retry") }
                    return try decoder.decode(Response.self, from: data2)
                } catch {
                    let second = Self.describeDecodeFailure(error, path: path, status: status2, data: data2)
                    throw SuperHarnessAPIError.decodingError("\(first); retry without cache: \(second)")
                }
            }
        case 401:
            throw SuperHarnessAPIError.unauthorized
        case 404:
            throw SuperHarnessAPIError.notFound(path)
        default:
            let message = String(data: data, encoding: .utf8) ?? "Request failed"
            throw SuperHarnessAPIError.httpError(http.statusCode, message)
        }
    }

    /// Names the request, the field that failed and what came back, so a host log line is
    /// enough to find the cause ("Response decoding error: the data isn't in the correct
    /// format" alone says nothing).
    static func describeDecodeFailure(_ error: Error, path: String, status: Int, data: Data) -> String {
        func pathString(_ ctx: DecodingError.Context) -> String {
            ctx.codingPath.map { $0.intValue.map { "[\($0)]" } ?? ".\($0.stringValue)" }.joined()
        }
        let what: String
        switch error {
        case DecodingError.keyNotFound(let key, let ctx): what = "missing \(pathString(ctx)).\(key.stringValue)"
        case DecodingError.valueNotFound(_, let ctx): what = "null at \(pathString(ctx))"
        case DecodingError.typeMismatch(let type, let ctx): what = "\(type) expected at \(pathString(ctx))"
        case DecodingError.dataCorrupted(let ctx): what = "corrupt at \(pathString(ctx)): \(ctx.debugDescription)"
        default: what = error.localizedDescription
        }
        let head = String(decoding: data.prefix(60), as: UTF8.self).replacingOccurrences(of: "\n", with: " ")
        return "\(path) HTTP \(status) \(data.count) bytes: \(what) (starts \"\(head)\")"
    }

    private static func syntheticMasterSession() -> UnifiedSession {
        UnifiedSession(
            id: "master:root",
            nativeId: "root",
            harness: .master,
            harnessGroup: .master,
            title: "Master Orchestrator",
            preview: "Cross-harness control center",
            cwd: "~",
            projectName: "Superharness",
            model: "Master",
            status: .idle,
            isLive: true,
            pinned: true,
            dispatchMode: .master
        )
    }
}

// MARK: - Media Validation

/// Decides whether bytes returned for a media path can actually be shown. Images must decode
/// completely: a truncated file (read while its writer was still running) is rejected so the
/// caller retries instead of caching a picture that will never render.
public enum MediaDataValidator {
    private static let rasterImageExtensions: Set<String> = ["png", "jpg", "jpeg", "webp", "gif", "heic", "heif", "bmp", "tif", "tiff"]

    public static func isRasterImagePath(_ path: String) -> Bool {
        rasterImageExtensions.contains((path as NSString).pathExtension.lowercased())
    }

    public static func isUsable(_ data: Data, forPath path: String) -> Bool {
        guard !data.isEmpty else { return false }
        guard isRasterImagePath(path) else { return true }
        return isCompleteImage(data)
    }

    /// True when the bytes are a fully present image. The format comes from the bytes, not the
    /// path: the host answers a .png path with WebP. ImageIO decodes a truncated file without
    /// complaint (the missing rows come out blank), so each common format's end marker is
    /// checked first.
    public static func isCompleteImage(_ data: Data) -> Bool {
        let bytes = [UInt8](data.prefix(16))
        func hasPrefix(_ magic: [UInt8]) -> Bool { bytes.count >= magic.count && Array(bytes.prefix(magic.count)) == magic }
        func hasSuffix(_ tail: [UInt8]) -> Bool { data.count >= tail.count && Array(data.suffix(tail.count)) == tail }

        if hasPrefix([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]) {
            // PNG ends with an empty IEND chunk and its CRC.
            guard hasSuffix([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4E, 0x44, 0xAE, 0x42, 0x60, 0x82]) else { return false }
        } else if hasPrefix([0xFF, 0xD8, 0xFF]) {
            // JPEG ends with the EOI marker; some encoders append a little padding after it.
            let tail = Array(data.suffix(64))
            guard tail.indices.dropLast().contains(where: { tail[$0] == 0xFF && tail[$0 + 1] == 0xD9 }) else { return false }
        } else if hasPrefix([0x52, 0x49, 0x46, 0x46]), bytes.count >= 12, Array(bytes[8..<12]) == [0x57, 0x45, 0x42, 0x50] {
            // WebP: the RIFF header states the payload size.
            let declared = Int(bytes[4]) | Int(bytes[5]) << 8 | Int(bytes[6]) << 16 | Int(bytes[7]) << 24
            guard data.count >= declared + 8 else { return false }
        } else if hasPrefix([0x47, 0x49, 0x46, 0x38]) {
            guard hasSuffix([0x3B]) else { return false }
        }

        guard let source = CGImageSourceCreateWithData(data as CFData, nil),
              CGImageSourceGetCount(source) > 0,
              let image = CGImageSourceCreateImageAtIndex(source, 0, nil) else {
            return false
        }
        return image.width > 0 && image.height > 0
    }
}

/// Loads a media item with a few spaced retries. A generated image can be announced in the
/// transcript moments before its file is complete on the host, so one failed or unusable
/// response must not leave a permanent placeholder.
public enum MediaRetryLoader {
    public nonisolated static let defaultDelays: [Double] = [0, 1.5, 4, 10]

    /// Runs on the caller's actor (`#isolation`), so the caller's non-Sendable closures are used in place.
    public static func load<Result>(
        path: String,
        delays: [Double] = defaultDelays,
        isolation: isolated (any Actor)? = #isolation,
        sleep: (Double) async -> Void = { seconds in
            try? await Task.sleep(nanoseconds: UInt64(seconds * 1_000_000_000))
        },
        loader: (String) async -> Data?,
        decode: (Data) -> Result?
    ) async -> Result? {
        for delay in delays {
            if delay > 0 { await sleep(delay) }
            if Task.isCancelled { return nil }
            if let data = await loader(path), let result = decode(data) {
                return result
            }
        }
        return nil
    }
}

private final class UploadProgressDelegate: NSObject, URLSessionTaskDelegate, @unchecked Sendable {
    private let expectedBytes: Int64
    private let onProgress: @Sendable (Double) -> Void

    init(expectedBytes: Int64, onProgress: @escaping @Sendable (Double) -> Void) {
        self.expectedBytes = expectedBytes
        self.onProgress = onProgress
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64,
        totalBytesExpectedToSend: Int64
    ) {
        let total = totalBytesExpectedToSend > 0 ? totalBytesExpectedToSend : expectedBytes
        guard total > 0 else { return }
        let fraction = min(1.0, max(0.0, Double(totalBytesSent) / Double(total)))
        onProgress(fraction)
    }
}

/// Streams live-encoded audio chunks (`POST /api/dictate`, HTTP/1.1 chunked body) while the
/// user is speaking so bytes are already arriving at the host before Stop is tapped.
private final class LiveDictationUploadStream: NSObject, DictationUploadStream, URLSessionDataDelegate, StreamDelegate, @unchecked Sendable {
    private let url: URL
    private let token: String
    private let transport: MobileTransport
    private let contentType: String
    private let onBytesUploaded: @Sendable (Int64) -> Void
    private let decoder = JSONDecoder()

    // Protected by `lock` (accessed from URLSession delegate queue and caller tasks).
    private let lock = NSLock()
    private var inputStreamForTask: InputStream?
    private var responseData = Data()
    private var responseObj: URLResponse?
    private var completionResult: Result<String, Error>?
    private var continuation: CheckedContinuation<String, Error>?
    private var isCancelled = false
    private var totalAppendedBytes = 0
    private var startedAt: CFAbsoluteTime = 0

    // Accessed strictly on MainQueue / RunLoop.main for non-blocking OutputStream draining.
    private var urlSession: URLSession?
    private var uploadTask: URLSessionUploadTask?
    private var outputStream: OutputStream?
    private var pendingChunks: [Data] = []
    private var pendingOffset = 0
    private var started = false
    private var eofRequested = false
    private var outputClosed = false

    init(
        url: URL,
        token: String,
        transport: MobileTransport,
        contentType: String,
        onBytesUploaded: @escaping @Sendable (Int64) -> Void
    ) {
        self.url = url
        self.token = token
        self.transport = transport
        self.contentType = contentType
        self.onBytesUploaded = onBytesUploaded
    }

    func append(_ data: Data) {
        guard !data.isEmpty else { return }
        lock.lock()
        let cancelled = isCancelled
        if !cancelled { totalAppendedBytes += data.count }
        lock.unlock()
        guard !cancelled else { return }

        DispatchQueue.main.async { [self] in
            guard !self.isCancelledSnapshot() else { return }
            if !self.started {
                self.startUploadOnMain()
            }
            self.pendingChunks.append(data)
            self.drainPendingOnMain()
        }
    }

    func finishAndTranscribe() async throws -> String {
        try await withTaskCancellationHandler {
            try await withCheckedThrowingContinuation { (cont: CheckedContinuation<String, Error>) in
                lock.lock()
                if let existing = completionResult {
                    lock.unlock()
                    cont.resume(with: existing)
                    return
                }
                if isCancelled {
                    lock.unlock()
                    cont.resume(throwing: CancellationError())
                    return
                }
                continuation = cont
                lock.unlock()

                DispatchQueue.main.async { [self] in
                    self.eofRequested = true
                    if !self.started {
                        self.resolve(.success(""))
                        return
                    }
                    self.drainPendingOnMain()
                }
            }
        } onCancel: {
            self.cancel()
        }
    }

    func cancel() {
        lock.lock()
        isCancelled = true
        lock.unlock()
        resolve(.failure(CancellationError()))
        DispatchQueue.main.async { [self] in
            self.pendingChunks.removeAll()
            self.pendingOffset = 0
            self.closeOutputOnMain()
            self.uploadTask?.cancel()
            self.uploadTask = nil
            self.urlSession?.invalidateAndCancel()
            self.urlSession = nil
        }
    }

    private func isCancelledSnapshot() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return isCancelled
    }

    private func startUploadOnMain() {
        guard !started else { return }
        started = true
        lock.lock()
        startedAt = CFAbsoluteTimeGetCurrent()
        lock.unlock()

        var inStream: InputStream?
        var outStream: OutputStream?
        Stream.getBoundStreams(withBufferSize: 65_536, inputStream: &inStream, outputStream: &outStream)
        guard let input = inStream, let output = outStream else {
            resolve(.failure(SuperHarnessAPIError.httpError(0, "Could not open audio upload stream")))
            return
        }

        lock.lock()
        inputStreamForTask = input
        lock.unlock()

        output.delegate = self
        output.schedule(in: .main, forMode: .common)
        output.open()
        self.outputStream = output

        let cfg = URLSessionConfiguration.ephemeral
        cfg.waitsForConnectivity = false
        cfg.timeoutIntervalForRequest = 120
        cfg.timeoutIntervalForResource = 300
        cfg.httpAdditionalHeaders = ["X-SuperHarness-Transport": transport.rawValue]
        let session = URLSession(configuration: cfg, delegate: self, delegateQueue: nil)
        self.urlSession = session

        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.timeoutInterval = 120
        req.setValue(contentType, forHTTPHeaderField: "Content-Type")
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }

        let task = session.uploadTask(withStreamedRequest: req)
        self.uploadTask = task
        task.resume()
    }

    private func drainPendingOnMain() {
        guard let output = outputStream, !outputClosed else { return }
        while !pendingChunks.isEmpty && output.hasSpaceAvailable {
            let chunk = pendingChunks[0]
            let remaining = chunk.count - pendingOffset
            if remaining <= 0 {
                pendingChunks.removeFirst()
                pendingOffset = 0
                continue
            }
            let written: Int = chunk.withUnsafeBytes { rawBuf in
                guard let base = rawBuf.baseAddress?.assumingMemoryBound(to: UInt8.self) else { return -1 }
                return output.write(base.advanced(by: pendingOffset), maxLength: remaining)
            }
            if written > 0 {
                pendingOffset += written
                if pendingOffset >= chunk.count {
                    pendingChunks.removeFirst()
                    pendingOffset = 0
                }
            } else {
                break
            }
        }
        if pendingChunks.isEmpty && eofRequested && !outputClosed {
            closeOutputOnMain()
        }
    }

    private func closeOutputOnMain() {
        guard let output = outputStream, !outputClosed else { return }
        outputClosed = true
        output.delegate = nil
        output.remove(from: .main, forMode: .common)
        output.close()
        outputStream = nil
    }

    private func resolve(_ result: Result<String, Error>) {
        lock.lock()
        guard completionResult == nil else {
            lock.unlock()
            return
        }
        completionResult = result
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(with: result)
    }

    // MARK: StreamDelegate

    func stream(_ aStream: Stream, handle eventCode: Stream.Event) {
        switch eventCode {
        case .hasSpaceAvailable:
            drainPendingOnMain()
        case .errorOccurred, .endEncountered:
            closeOutputOnMain()
        default:
            break
        }
    }

    // MARK: URLSessionDataDelegate & URLSessionTaskDelegate

    func urlSession(_ session: URLSession, task: URLSessionTask, needNewBodyStream completionHandler: @escaping (InputStream?) -> Void) {
        lock.lock()
        let stream = inputStreamForTask
        inputStreamForTask = nil
        lock.unlock()
        completionHandler(stream)
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didSendBodyData bytesSent: Int64,
        totalBytesSent: Int64,
        totalBytesExpectedToSend: Int64
    ) {
        onBytesUploaded(totalBytesSent)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive response: URLResponse, completionHandler: @escaping (URLSession.ResponseDisposition) -> Void) {
        lock.lock()
        responseObj = response
        lock.unlock()
        completionHandler(.allow)
    }

    func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
        lock.lock()
        responseData.append(data)
        lock.unlock()
    }

    func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        session.finishTasksAndInvalidate()
        DispatchQueue.main.async { [self] in
            self.closeOutputOnMain()
            self.uploadTask = nil
            self.urlSession = nil
        }

        if let error {
            resolve(.failure(error))
            return
        }

        lock.lock()
        let data = responseData
        let resp = responseObj ?? task.response
        let bytes = totalAppendedBytes
        let start = startedAt
        lock.unlock()

        do {
            let text = try LiveSuperHarnessClient.parseDictationResponse(
                data: data,
                response: resp,
                byteCount: bytes,
                startedAt: start,
                decoder: decoder
            )
            resolve(.success(text))
        } catch {
            resolve(.failure(error))
        }
    }
}
