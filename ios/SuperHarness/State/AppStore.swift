import Foundation
import Network
import Observation
import SwiftUI

private struct NetworkPathSignature: Equatable, Sendable {
    let status: NWPath.Status
    let interfaces: [String]
    let isExpensive: Bool
    let isConstrained: Bool

    init(_ path: NWPath) {
        self.status = path.status
        self.interfaces = path.availableInterfaces
            .map { "\($0.name):\($0.type)" }
            .sorted()
        self.isExpensive = path.isExpensive
        self.isConstrained = path.isConstrained
    }
}

private final class NetworkPathWatcher: @unchecked Sendable {
    private let monitor = NWPathMonitor()
    private let queue = DispatchQueue(label: "com.lxe.superharness.network-path")
    private let lock = NSLock()
    private var lastSignature: NetworkPathSignature?

    /// Fires whenever the active network path meaningfully changes (including VPN `utun`
    /// interfaces such as Tailscale coming up or going down while Wi-Fi/Cellular stay satisfied).
    init(onSatisfiedChange: @escaping @Sendable () -> Void) {
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self else { return }
            let next = NetworkPathSignature(path)
            self.lock.lock()
            let previous = self.lastSignature
            self.lastSignature = next
            self.lock.unlock()

            // Skip the initial snapshot on monitor startup and ignore duplicate identical updates.
            guard let previous, previous != next else { return }
            if next.status == .satisfied {
                onSatisfiedChange()
            }
        }
        monitor.start(queue: queue)
    }

    deinit {
        monitor.cancel()
    }
}

public struct SessionListSection: Identifiable, Sendable, Equatable {
    public let id: String
    public let title: String
    public let harnessGroup: HarnessGroup?
    public let accentHex: String?
    public let folderId: String?
    public let isProjectOrSectionGroup: Bool
    public let projectPath: String?
    public let isHeadless: Bool
    public let sessions: [UnifiedSession]
    /// Conversations in this section hidden by the active recency filter (expandable inline).
    public let olderSessions: [UnifiedSession]

    public init(
        id: String,
        title: String,
        harnessGroup: HarnessGroup? = nil,
        accentHex: String? = nil,
        folderId: String? = nil,
        isProjectOrSectionGroup: Bool = false,
        projectPath: String? = nil,
        isHeadless: Bool = false,
        sessions: [UnifiedSession],
        olderSessions: [UnifiedSession] = []
    ) {
        self.id = id
        self.title = title
        self.harnessGroup = harnessGroup
        self.accentHex = accentHex
        self.folderId = folderId
        self.isProjectOrSectionGroup = isProjectOrSectionGroup
        self.projectPath = projectPath
        self.isHeadless = isHeadless
        self.sessions = sessions
        self.olderSessions = olderSessions
    }
}

public enum DetailRoute: Hashable, Sendable {
    case session(String)
    case draft(StartHarnessKind)
}

public struct LightboxPayload: Identifiable, Equatable {
    public let id = UUID()
    public let title: String
    public let dataUrl: String?
    public let path: String?

    /// True for a video file: these open in the system player instead of the image lightbox.
    public var isVideo: Bool {
        guard let path else { return false }
        return Self.isVideoPath(path)
    }

    public static func isVideoPath(_ path: String) -> Bool {
        let ext = (path as NSString).pathExtension.lowercased()
        return ["mp4", "m4v", "mov", "webm", "mkv", "avi", "3gp"].contains(ext)
    }
}

public struct StreamTurnBaseline: Sendable, Equatable {
    public let lastAssistantId: String?
    public let lastAssistantBlockCount: Int

    public init(lastAssistantId: String?, lastAssistantBlockCount: Int) {
        self.lastAssistantId = lastAssistantId
        self.lastAssistantBlockCount = lastAssistantBlockCount
    }
}

public struct VisibleStreamingOverlay: Sendable, Equatable {
    public let showBlocks: [UnifiedBlock]
    public let showText: String
    /// True when nothing of the running turn is saved yet, so the whole stream is shown. The
    /// stream is then drawn from its own blocks, which keep text and steps in the order they
    /// arrived, instead of from `showBlocks` followed by `showText`.
    public let showsWholeTurn: Bool

    public init(showBlocks: [UnifiedBlock], showText: String, showsWholeTurn: Bool = false) {
        self.showBlocks = showBlocks
        self.showText = showText
        self.showsWholeTurn = showsWholeTurn
    }
}


// MARK: - On-Disk Cold-Launch Snapshot Cache (Zero Skeleton Flash on Relaunch & Machine Switch)

private struct CachedMobileSnapshot: Codable, Sendable {
    var version: Int = 1
    var machineId: String? = nil
    var hostURL: String
    var savedAt: Double
    var harnesses: [HarnessDetection]
    var sessions: [UnifiedSession]
    var state: SuperHarnessState
    var usage: UsageSnapshot?
    var catalog: HarnessCatalog?
    var recentTranscriptOrder: [String]
    var recentTranscripts: [String: SessionTranscriptResult]
}

private struct MachineRuntimeCache {
    var harnesses: [HarnessDetection]
    var sessions: [UnifiedSession]
    var folders: [SessionFolder]
    var settings: SuperHarnessSettings
    var usage: UsageSnapshot?
    var catalog: HarnessCatalog?
    var dictationStatus: DictationStatusResponse?
    var harnessUpdateJobs: [HarnessGroup: HarnessUpdateJob]
    var transcriptsBySessionId: [String: SessionTranscriptResult]
    var transcriptLimitsBySessionId: [String: Int]
    var recentTranscriptOrder: [String]
    var mediaCache: [String: Data]
    var mediaETags: [String: String]
    var mediaRevalidatedAt: [String: Date]
    var pinnedOrder: [String]
    var harnessOrder: [HarnessGroup]
    var groupBy: SidebarGroupBy
    var protocolVersion: Int?
    var lastBootstrapSeq: Int?
    var hasBootstrapped: Bool
    var savedAt: Date
}

private enum MachineCacheHydration {
    case none
    case disk
    case memory
}

private enum MobileSnapshotDiskStore {
    /// Serializes reads, writes, and deletes so a queued save from a previous machine can
    /// never outrace a subsequent load or an unpair delete for the same snapshot file.
    private static let ioQueue = DispatchQueue(label: "com.lxe.superharness.snapshot-disk", qos: .utility)

    static var defaultFileURL: URL? {
        FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?
            .appendingPathComponent("sh-mobile-snapshot-v1.json")
    }

    static func sanitizedMachineKey(_ machineId: String) -> String {
        let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "-_"))
        let cleaned = machineId.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
        let str = String(cleaned)
        return str.isEmpty ? "default" : String(str.prefix(96))
    }

    /// Resolves a dedicated sibling cache file for each paired machine (`<stem>-<id>.<ext>`),
    /// while returning `baseURL` unchanged when `machineId` is empty (single-host / legacy tests).
    static func fileURL(forMachineId machineId: String, baseURL: URL?) -> URL? {
        guard let baseURL else { return nil }
        guard !machineId.isEmpty else { return baseURL }
        let ext = baseURL.pathExtension
        let stem = ext.isEmpty ? baseURL.lastPathComponent : baseURL.deletingPathExtension().lastPathComponent
        let fileName = ext.isEmpty
            ? "\(stem)-\(sanitizedMachineKey(machineId))"
            : "\(stem)-\(sanitizedMachineKey(machineId)).\(ext)"
        return baseURL.deletingLastPathComponent().appendingPathComponent(fileName)
    }

    static func load(from url: URL?) -> CachedMobileSnapshot? {
        guard let url else { return nil }
        return ioQueue.sync {
            guard let data = try? Data(contentsOf: url) else { return nil }
            return try? JSONDecoder().decode(CachedMobileSnapshot.self, from: data)
        }
    }

    static func remove(at url: URL?) {
        guard let url else { return }
        ioQueue.sync {
            try? FileManager.default.removeItem(at: url)
        }
    }

    static func save(_ snapshot: CachedMobileSnapshot, to url: URL?, synchronous: Bool = false) {
        guard let url else { return }
        let writeBlock: @Sendable () -> Void = {
            guard let data = try? JSONEncoder().encode(snapshot) else { return }
            try? FileManager.default.createDirectory(
                at: url.deletingLastPathComponent(),
                withIntermediateDirectories: true
            )
            try? data.write(to: url, options: .atomic)
        }
        if synchronous {
            ioQueue.sync(execute: writeBlock)
        } else {
            ioQueue.async(execute: writeBlock)
        }
    }
}

@MainActor
@Observable
public final class AppStore {
    // MARK: - Persistence Keys
    private enum StorageKey {
        static let connectionMode = "sh.connectionMode"
        static let hostURL = "sh.hostURL"
        static let groupBy = "sh.sidebarGroupBy"
        static let activityWindowFilter = "sh.sidebarActivityWindow"
        static let childExpandedOverrides = "sh.childExpandedOverrides"
        static let tokenAccount = "desktop-control-server"
        static let dictationURL = "sh.dictationURL"
        static let dictationTokenAccount = "yapyap-dictation-token"
        static let pairedHostName = "sh.pairedHostName"
        static let pairedHostId = "sh.pairedHostId"
        static let machines = "sh.machines"
        static let activeMachineId = "sh.activeMachineId"
        static let dictationMachineId = "sh.dictationMachineId"
        static let deviceId = "sh.deviceId"
        static let didLaunch = "sh.didLaunch"
        static let pushEnabled = "sh.pushEnabled"
        static let appIconBadgeEnabled = "sh.appIconBadgeEnabled"
        static let liveActivitiesEnabled = "sh.liveActivitiesEnabled"
        static let allowExtremeReasoning = "sh.allowExtremeReasoning"
        static let chatTextSize = "sh.chatTextSize"
        static let listTextSize = "sh.listTextSize"
        static let showSummaryPreviews = "sh.showSummaryPreviews"
        static let chatDensity = "sh.chatDensity"
        static let harnessOrder = "sh.harnessOrder"
        static let pinnedOrder = "sh.pinnedOrder"
        static let pushRelayURL = "sh.pushRelayURL"
    }

    public static let initialTranscriptLimit: Int = 15
    public static let earlierTranscriptStep: Int = 25
    public static let maxTranscriptLimit: Int = 200

    // MARK: - Connection State
    public var connectionMode: ConnectionMode
    public var hostURLString: String
    public var bearerToken: String
    public var connectionHealth: ConnectionHealth = .demo {
        didSet {
            guard oldValue != connectionHealth else { return }
            healthDidChange(from: oldValue)
        }
    }
    /// When the host became unreachable; only a real reconnect clears it, so a view rebuild or
    /// a brief flip cannot restart the grace period before the warning shows.
    public private(set) var offlineSince: Date?
    /// True once the host has stayed unreachable for `ConnectionStatusPill.problemGrace`.
    public private(set) var isOfflineConfirmed = false
    private var offlineConfirmTask: Task<Void, Never>?
    /// Why the next health change happens, for the host-side connection log.
    private var healthChangeSource = "?"
    private var autoReconnectLoopId: UUID?
    /// Last time any full fetch from the host (bootstrap, refresh, resync) succeeded.
    private var lastHostFetchOkAt: Date?
    /// How recent that fetch must be for an event-stream drop to leave the app connected.
    var hostFetchFreshness: TimeInterval = 10
    /// Measured duration of the most recent successful host bootstrap/resync request.
    public private(set) var lastHostRoundTripSeconds: TimeInterval = 0
    /// Consecutive transient transport failures since the last successful host response.
    /// Used to avoid flashing Offline or tearing down Tailcat on a single slow packet.
    private var consecutiveNetworkTimeouts: Int = 0
    /// True when the most recent failure that moved health to `.offline` was a request timeout
    /// (as opposed to a dropped connection / unreachable socket).
    private var lastOfflineErrorWasTimeout: Bool = false
    /// True when the most recent offline failure was `URLError.cannotConnectToHost` (-1004),
    /// e.g. a dead/obsolete local Tailcat loopback listener or refused Tailscale socket.
    private var lastOfflineErrorWasConnectionRefused: Bool = false
    /// Count of consecutive auto-reconnect attempts for bounded exponential backoff.
    private var autoReconnectAttempt: Int = 0
    /// Last time `refreshHarnessUpdateJobs()` ran, to avoid redundant fetches during flaky SSE reconnects.
    private var lastHarnessUpdateJobsFetchAt: Date = .distantPast
    /// True when measured host latency indicates a high-RTT / congested network (e.g. plane Wi-Fi).
    public var isSlowLink: Bool { lastHostRoundTripSeconds >= 1.2 }
    /// Live-event stream drops in a row that came within a few seconds of connecting.
    private var quickStreamDrops = 0
    private var streamConnectedAt: Date?
    private var lastClientLogAt: Date = .distantPast
    private var clientLogSuppressed = 0
    public var lastError: String?
    /// Developer-facing detail for `lastError` (domain, code, failing URL), when it is known.
    public private(set) var lastErrorTechnicalDetail: (message: String, detail: String)?
    public var lastErrorDetail: String? {
        guard let recorded = lastErrorTechnicalDetail, recorded.message == lastError else { return nil }
        return recorded.detail
    }
    public var protocolVersion: Int?
    public var lastBootstrapSeq: Int?

    // MARK: - Dictation (YapYap) State
    public var dictationStatus: DictationStatusResponse?

    // MARK: Pairing

    /// Name and id of the desktop this phone paired with. Empty for a connection set up before
    /// pairing existed (a stored address and the desktop's shared token), which still works.
    public var pairedHostName: String = ""
    public var pairedHostId: String = ""
    /// One line shown on the pairing screen, for example after the desktop revoked this phone.
    public var pairingNotice: String?

    // MARK: Machines

    /// Every desktop this phone is paired with. One is shown at a time; `hostURLString`,
    /// `bearerToken`, `pairedHostName` and `pairedHostId` always describe that one.
    public private(set) var machines: [PairedMachine] = []
    public private(set) var activeMachineId: String = ""
    public var activeMachine: PairedMachine? { machines.first { $0.id == activeMachineId } }
    /// Negotiated transport for the active machine (`tailscale`, `tailcat`, or `lan`).
    public private(set) var activeTransport: MobileTransport = .tailcat
    @ObservationIgnored private var tailcatProxy: (any TailcatProxyProtocol)?
    @ObservationIgnored private var currentLiveClientBaseURL: URL?
    @ObservationIgnored private var didInitialTransportNegotiation = false
    @ObservationIgnored private var wasInBackground = false
    @ObservationIgnored private var lastBackgroundedAt: Date?
    @ObservationIgnored private var isReconnectingTransport = false
    @ObservationIgnored private var isProbingTailscaleUpgrade = false
    @ObservationIgnored private var lastTailscaleProbeAt: Date = .distantPast
    @ObservationIgnored private var tailscaleUpgradeTask: Task<Void, Never>?
    @ObservationIgnored private var networkPathDebounceTask: Task<Void, Never>?
    static let tailscaleUpgradeMonitorInterval: Duration = .seconds(60)
    static let tailscaleProbeMinInterval: TimeInterval = 4.0
    static let networkPathDebounceDelay: Duration = .milliseconds(300)

    /// True on cold launch before `bootstrap()` has negotiated Tailscale vs Tailcat transport
    /// and pointed `client` at the live endpoint. Requests fired before this completes would hit
    /// a stale URL (such as a dead previous loopback port) and flash false host-unreachable errors.
    var needsInitialTransportNegotiation: Bool {
        connectionMode == .live
            && !hasInjectedClient
            && !didInitialTransportNegotiation
            && activeMachine != nil
            && !bearerToken.isEmpty
    }
    /// A short line shown above the dock for a moment after the machine changes.
    public private(set) var machineSwitchNotice: String?
    /// The pairing screen shown as a sheet, to pair one more machine.
    public var isAddMachineSheetPresented: Bool = false
    @ObservationIgnored private var machineNoticeTask: Task<Void, Never>?
    /// Debug: `SH_MOCK_MACHINES` lists stand-in machines, so switching can be tried in the demo.
    @ObservationIgnored private var usesMockMachines = false

    // MARK: - Optimistic Model / Thinking Effort Reconciliation
    struct PendingModelOverride: Equatable {
        let generation: UInt64
        let model: String?
        let reasoningEffort: String?
        let createdAt: Date
        var acknowledgedAt: Date?
        var serverAcknowledged: Bool
    }
    static let modelOverrideGraceSeconds: TimeInterval = 8.0
    @ObservationIgnored var pendingModelOverrides: [String: PendingModelOverride] = [:]
    @ObservationIgnored private var modelOverrideGeneration: UInt64 = 0
    @ObservationIgnored private var pendingModelSyncTasks: [String: Task<Void, Never>] = [:]

    // MARK: - Optimistic Archive / Hide Reconciliation
    struct PendingArchiveOverride: Equatable {
        let markArchived: Bool
        let createdAt: Date
        var acknowledgedAt: Date?
        var serverAcknowledged: Bool
    }
    static let archiveOverrideGraceSeconds: TimeInterval = 15.0
    @ObservationIgnored var pendingArchivedSessionIds: [String: PendingArchiveOverride] = [:]

    /// A desktop address and a token are both stored. A store built around an injected client
    /// (tests, previews) counts as paired until it is unpaired.
    public var isPaired: Bool {
        hasInjectedClient
            || (!hostURLString.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && !bearerToken.isEmpty)
    }
    private var hasInjectedClient = false

    /// True when the app should show the pairing screen instead of the session list.
    public var needsPairing: Bool {
        connectionMode == .live && !isPaired
    }

    /// True when this phone is paired with a real desktop, which is the only source of
    /// notifications. False on the pairing screen and in the demo.
    public var canReceivePushes: Bool {
        connectionMode == .live && isPaired
    }

    @ObservationIgnored private let pairingService: PairingServiceProtocol
    /// Debug: pairing was done against the stand-in desktop, so the app loads demo data after it.
    @ObservationIgnored private let usesMockPairing: Bool

    /// Optional paired machine ID selected in Settings to route voice dictation through.
    /// `nil` (default) follows whichever machine is currently active.
    public var dictationMachineId: String? = nil {
        didSet {
            if let id = dictationMachineId, !id.isEmpty {
                defaults.set(id, forKey: StorageKey.dictationMachineId)
            } else {
                defaults.removeObject(forKey: StorageKey.dictationMachineId)
            }
        }
    }
    @ObservationIgnored private var dictationClientCache: (machineId: String, client: any SuperHarnessClientProtocol)?
    @ObservationIgnored private var dictationTailcatProxy: (any TailcatProxyProtocol)?
    @ObservationIgnored private var dictationConfigGeneration: UInt64 = 0

    /// The machine voice dictation currently targets (`dictationMachineId` if pinned and paired,
    /// otherwise the currently active machine).
    public var dictationTargetMachine: PairedMachine? {
        if let id = dictationMachineId, let pinned = machines.first(where: { $0.id == id }) {
            return pinned
        }
        return activeMachine
    }

    /// True when dictation is pinned to a different paired machine than the currently active one.
    public var isUsingDedicatedDictationMachine: Bool {
        guard connectionMode == .live,
              let id = dictationMachineId,
              !id.isEmpty,
              id != activeMachineId else {
            return false
        }
        return machines.contains(where: { $0.id == id })
    }

    /// Label shown in Settings for the current dictation routing selection.
    public var dictationMachineSelectionLabel: String {
        if let id = dictationMachineId, let pinned = machines.first(where: { $0.id == id }) {
            return pinned.displayName
        }
        return "Active Machine"
    }

    /// Why dictation cannot be used right now, or nil when it can. The host proxies dictation
    /// to the server configured on the target desktop machine.
    public var dictationUnavailableReason: String? {
        guard let status = dictationStatus else { return nil }
        let targetName: String? = isUsingDedicatedDictationMachine ? dictationTargetMachine?.displayName : nil
        if !status.configured {
            if let targetName, !targetName.isEmpty {
                return "Set up dictation in Superharness on \(targetName)"
            }
            return Self.dictationSetupMessage
        }
        if !status.healthy {
            let detail = status.error?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            if !detail.isEmpty { return detail }
            if let targetName, !targetName.isEmpty {
                return "Dictation isn't ready on \(targetName). Check Settings → Dictation."
            }
            return "Dictation isn't ready on your desktop. Check Settings → Dictation."
        }
        return nil
    }
    nonisolated public static let dictationSetupMessage = "Set up dictation in Superharness on your desktop"
    public var isCheckingDictation: Bool = false
    public var pushNotificationsEnabled: Bool = true
    public var appIconBadgeEnabled: Bool = false
    /// Shows a consolidated Live Activity on Lock Screen & Dynamic Island while agents are
    /// working or waiting for input. Enabled by default.
    public var liveActivitiesEnabled: Bool = true
    /// Order of the harness gauges, the harness sections in the All view and the usage pills.
    /// Kept on the phone and shared through the host's `settings.harnessOrder`.
    public private(set) var harnessOrder: [HarnessGroup] = HarnessGroup.allCases

    /// Off by default: "max" and "ultra" thinking effort are offered only after the person enables them.
    /// Set when a file could not be attached (too large, or the upload failed); the chat
    /// screen shows it as an alert.
    public var attachmentNotice: String?

    /// Chat text size and spacing, chosen in Settings and kept on this device.
    public var chatTextSize: ChatTextSize = .standard {
        didSet { defaults.set(chatTextSize.rawValue, forKey: StorageKey.chatTextSize) }
    }
    /// Text size of the session list, chosen in Settings and kept on this device.
    public var listTextSize: ChatTextSize = .standard {
        didSet { defaults.set(listTextSize.rawValue, forKey: StorageKey.listTextSize) }
    }
    /// Whether session list rows show the host's one-line AI summary preview (kept on this device).
    public var showSummaryPreviews: Bool = true {
        didSet { defaults.set(showSummaryPreviews, forKey: StorageKey.showSummaryPreviews) }
    }
    public var chatDensity: ChatDensity = .comfortable {
        didSet { defaults.set(chatDensity.rawValue, forKey: StorageKey.chatDensity) }
    }
    public var chatMetrics: SHChatMetrics {
        SHChatMetrics(textSize: chatTextSize, density: chatDensity)
    }

    public var allowExtremeReasoning: Bool = false {
        didSet { defaults.set(allowExtremeReasoning, forKey: StorageKey.allowExtremeReasoning) }
    }
    public var pushRelayURL: String = PushNotificationCoordinator.defaultRelayURL

    // MARK: - Domain State
    public var harnesses: [HarnessDetection] = []
    public var sessions: [UnifiedSession] = [] {
        didSet {
            syncAppIconBadge()
            syncLiveActivity()
        }
    }
    public var folders: [SessionFolder] = []
    public var usage: UsageSnapshot?
    public var catalog: HarnessCatalog?
    public var settings: SuperHarnessSettings = SuperHarnessSettings()
    public var hostWorkingSessionIds: Set<String> = [] {
        didSet { syncLiveActivity() }
    }

    // MARK: - Navigation & Filtering
    public var selectedSessionId: String?
    public var detailRoute: DetailRoute?
    public var pendingInitialSessionId: String?
    public var pendingInitialRoute: DetailRoute?
    public var selectedHarnessFilter: HarnessGroup? = nil
    public var searchQuery: String = "" {
        didSet {
            if searchQuery != oldValue {
                scheduleFullTextSearch()
            }
        }
    }
    /// Full-text search hits returned by the host's SQLite FTS5 index, keyed by session ID.
    public var searchHitsBySessionId: [String: SessionSearchHit] = [:]
    public var isSearchingFullText: Bool = false
    @ObservationIgnored
    private var searchTask: Task<Void, Never>?
    @ObservationIgnored
    private var searchRequestSeq: Int = 0
    public var groupBy: SidebarGroupBy = .native {
        didSet { defaults.set(groupBy.rawValue, forKey: StorageKey.groupBy) }
    }
    public var activityWindowFilter: ActivityWindowFilter = .anyTime {
        didSet { defaults.set(activityWindowFilter.rawValue, forKey: StorageKey.activityWindowFilter) }
    }
    /// Per-parent-session manual expand/collapse state for nested child subagent threads.
    /// Persisted in UserDefaults so collapsed/expanded state survives navigation, layout
    /// changes, tab switches, and app relaunches.
    public var childExpandedOverrides: [String: Bool] = [:] {
        didSet {
            if let encoded = try? JSONEncoder().encode(childExpandedOverrides) {
                defaults.set(encoded, forKey: StorageKey.childExpandedOverrides)
            }
        }
    }
    public var showArchived: Bool = false
    public var showHidden: Bool = false

    // MARK: - Transcript & Composer State
    public var transcriptsBySessionId: [String: SessionTranscriptResult] = [:] {
        didSet { syncLiveActivity() }
    }
    public var transcriptLimitsBySessionId: [String: Int] = [:]
    public var loadingTranscriptSessionIds: Set<String> = []
    @ObservationIgnored
    private var inFlightTranscriptTasks: [String: (limit: Int, task: Task<Void, Never>)] = [:]
    public var streamingMessagesBySessionId: [String: UnifiedMessage] = [:] {
        didSet { syncLiveActivity() }
    }
    private var streamBaselineBySessionId: [String: StreamTurnBaseline] = [:]
    private var streamingBlocksBySessionId: [String: [UnifiedBlock]] = [:]
    private var streamingTextBySessionId: [String: String] = [:]
    /// The text item the last streamed delta belonged to, for sessions whose harness says.
    private var streamingItemIdBySessionId: [String: String] = [:]
    public var pendingOutgoingBySessionId: [String: [PendingOutgoingMessage]] = [:]
    /// Explicitly queued messages ("Queue for Later") held until the current turn finishes.
    /// Kept separate from `pendingOutgoingBySessionId` so they render in `QueuedMessagesTrayView`
    /// rather than prematurely appearing as sent user chat bubbles.
    public var optimisticQueuedBySessionId: [String: [QueuedMessageItem]] = [:]
    public var sendingSessionIds: Set<String> = [] {
        didSet { syncLiveActivity() }
    }
    /// Unsent composer text per session id, plus `newThreadDraftKey` for the New Chat page.
    /// Kept until the message is sent or the user deletes it; saved to disk when persistence is enabled.
    public var draftInputs: [String: String] = [:] {
        didSet { scheduleDraftSave(attachments: false) }
    }
    public var draftAttachments: [String: [ImageAttachment]] = [:] {
        didSet { scheduleDraftSave(attachments: true) }
    }
    /// Harness, project, model and effort chosen on the New Chat page.
    public var newThreadConfig = NewThreadDraftConfig() {
        didSet { scheduleDraftSave(attachments: false) }
    }
    public static let newThreadDraftKey = "draft:new-thread"
    @ObservationIgnored private var draftPersistence: DraftPersistence?
    @ObservationIgnored private var draftSaveTask: Task<Void, Never>?
    @ObservationIgnored private var draftAttachmentsDirty = false
    public var uploadingAttachmentIds: Set<String> = []
    public var isBootstrapping: Bool = false
    public var isRefreshing: Bool = false
    public var isLoadingUsage: Bool = false

    // MARK: - Sheets & Modals
    public var isUsageSheetPresented: Bool = false
    public var usageSheetTarget: HarnessGroup? = nil
    public var isHostSettingsSheetPresented: Bool = false
    public var lightboxPayload: LightboxPayload? = nil
    public var filePreviewTarget: FilePreviewTarget? = nil

    // MARK: - Dependencies
    private let keychain: KeychainStoreProtocol
    private let defaults: UserDefaults
    private let reconnectIntervalNs: UInt64
    private var client: SuperHarnessClientProtocol
    private var sseTask: Task<Void, Never>?
    private var autoReconnectTask: Task<Void, Never>?
    private var prefetchTask: Task<Void, Never>?
    private var transcriptFallbackTasks: [String: Task<Void, Never>] = [:]
    private var transcriptRevisionBySessionId: [String: Int] = [:]
    private var attachmentUploadTasks: [String: Task<ImageAttachment?, Never>] = [:]
    private var pathWatcher: NetworkPathWatcher?
    private var hasBootstrapped: Bool = false
    public var hasCompletedBootstrap: Bool { hasBootstrapped }
    private var isResyncing: Bool = false
    /// True while the app is fetching fresh state from the host: first load, a manual
    /// refresh, a background resync, or while the connection is being established.
    public var isSyncing: Bool {
        isBootstrapping || isRefreshing || isResyncing || connectionHealth == .connecting
    }

    // Session-list updates from the host are collected and applied together, so a burst of
    // them redraws the list once. See `enqueueListEvent`.
    @ObservationIgnored private var listEventInbox: [(event: SuperHarnessServerEvent, mode: ConnectionMode)] = []
    @ObservationIgnored private var stagedBootstrap: BootstrapPayload?
    /// True from the moment the app goes to the background until the foreground refresh has
    /// arrived. While true, list updates are held back instead of being drawn one by one.
    @ObservationIgnored private var isListFrozen = false
    @ObservationIgnored private var listFlushTask: Task<Void, Never>?
    @ObservationIgnored private var listThawTimeoutTask: Task<Void, Never>?
    @ObservationIgnored private var listInboxOldestAt: Date?
    @ObservationIgnored private var nextListFlushIsHydration = false
    static let listQuietInterval: TimeInterval = 0.06
    static let listMaxHold: TimeInterval = 1.0
    static let listThawTimeout: TimeInterval = 3.0
    static let listInboxLimit = 400
    private var isSceneActive: Bool = true
    public var isSplitLayoutActive: Bool = false

    /// The session currently open on screen while the app is active in the foreground,
    /// or `nil` when on the session list, composing a draft, or inactive/backgrounded.
    public var activeForegroundSessionId: String? {
        guard isSceneActive else { return nil }
        if case .session(let id) = detailRoute {
            return id
        }
        if isSplitLayoutActive, detailRoute == nil, let selectedSessionId {
            return selectedSessionId
        }
        return nil
    }
    private var mediaCache: [String: Data] = [:]
    private var mediaETags: [String: String] = [:]
    private var mediaRevalidatedAt: [String: Date] = [:]
    private static let mediaRevalidateTTL: TimeInterval = 2.5
    private var mediaFailedKeys: Set<String> = []
    private var harnessOrderSyncTask: Task<Void, Never>?
    private var pinnedOrderSyncTask: Task<Void, Never>?
    /// Session ids of the pinned chats in display order; shared with the desktop through
    /// `settings.pinnedOrder`.
    public private(set) var pinnedOrder: [String] = []
    private let snapshotFileURL: URL?
    private let clientFactory: (@MainActor (PairedMachine, String) -> SuperHarnessClientProtocol)?
    private let transportProbeService: PairingServiceProtocol?
    private let tailcatProxyFactory: (@Sendable (String, UInt16) -> any TailcatProxyProtocol)?
    private let liveClientBuilder: (@MainActor (URL, String, MobileTransport) -> SuperHarnessClientProtocol)?
    private let tailscaleUpgradeMonitorIntervalNs: UInt64?
    @ObservationIgnored private var machineCacheById: [String: MachineRuntimeCache] = [:]
    @ObservationIgnored private var machineSwitchGeneration: UInt64 = 0
    private static let maxCachedTranscriptsPerMachine = 24
    private static let maxCachedMediaEntriesPerMachine = 64
    private static let maxCachedMediaBytesPerMachine = 16 * 1024 * 1024
    private static let inMemoryWorkingScrubThresholdSeconds: TimeInterval = 15
    private var recentTranscriptOrder: [String] = []
    private var saveSnapshotTask: Task<Void, Never>?

    public init(
        client: SuperHarnessClientProtocol? = nil,
        keychain: KeychainStoreProtocol = KeychainStore(),
        defaults: UserDefaults = .standard,
        environment: [String: String] = ProcessInfo.processInfo.environment,
        reconnectIntervalNs: UInt64 = 2_000_000_000,
        snapshotFileURL: URL? = nil,
        pairingService: PairingServiceProtocol? = nil,
        clientFactory: (@MainActor (PairedMachine, String) -> SuperHarnessClientProtocol)? = nil,
        transportProbeService: PairingServiceProtocol? = nil,
        tailcatProxyFactory: (@Sendable (String, UInt16) -> any TailcatProxyProtocol)? = nil,
        liveClientBuilder: (@MainActor (URL, String, MobileTransport) -> SuperHarnessClientProtocol)? = nil,
        tailscaleUpgradeMonitorIntervalNs: UInt64? = nil
    ) {
        self.keychain = keychain
        self.defaults = defaults
        self.reconnectIntervalNs = reconnectIntervalNs
        self.clientFactory = clientFactory
        self.transportProbeService = transportProbeService
        self.tailcatProxyFactory = tailcatProxyFactory
        self.liveClientBuilder = liveClientBuilder
        self.tailscaleUpgradeMonitorIntervalNs = tailscaleUpgradeMonitorIntervalNs
        let mockPairing = environment["SH_MOCK_PAIRING"] != nil
        self.usesMockPairing = mockPairing
        self.pairingService = pairingService ?? (mockPairing ? MockPairingService() : HTTPPairingService())

        // The Keychain outlives the app: after delete-and-reinstall the old token is still
        // there while every other setting is gone. On a first launch with no stored address,
        // drop that leftover so a fresh install really starts at the pairing screen.
        if defaults.object(forKey: StorageKey.didLaunch) == nil {
            if defaults.string(forKey: StorageKey.hostURL) == nil {
                keychain.deleteToken(for: StorageKey.tokenAccount)
            }
            defaults.set(true, forKey: StorageKey.didLaunch)
        }
        // The phone no longer has dictation settings of its own.
        keychain.deleteToken(for: StorageKey.dictationTokenAccount)
        defaults.removeObject(forKey: StorageKey.dictationURL)

        #if DEBUG
        // UI checks start from a clean, unpaired state with SH_DEBUG_RESET_PAIRING set.
        if environment["SH_DEBUG_RESET_PAIRING"] != nil {
            keychain.deleteToken(for: StorageKey.tokenAccount)
            defaults.removeObject(forKey: StorageKey.hostURL)
            defaults.removeObject(forKey: StorageKey.pairedHostName)
            defaults.removeObject(forKey: StorageKey.pairedHostId)
            for machine in PairedMachines.decode(defaults.data(forKey: StorageKey.machines)) {
                keychain.deleteToken(for: machine.tokenAccount)
            }
            defaults.removeObject(forKey: StorageKey.machines)
            defaults.removeObject(forKey: StorageKey.activeMachineId)
        }
        #endif

        var savedHost = defaults.string(forKey: StorageKey.hostURL) ?? ""
        var savedToken = keychain.loadToken(for: StorageKey.tokenAccount) ?? ""
        let savedModeRaw = defaults.string(forKey: StorageKey.connectionMode)
        var resolvedMode: ConnectionMode
        if let raw = savedModeRaw, let mode = ConnectionMode(rawValue: raw) {
            resolvedMode = mode
        } else {
            // Demo mode is opt-in (Settings → Developer). A store built around an injected
            // client (tests, previews) keeps the old demo default.
            resolvedMode = client == nil ? .live : .demo
        }

        var resolvedInitialRoute: DetailRoute? = nil
        // Optional environment overrides for Simulator / Xcode scheme pairing
        if client == nil {
            if let envHost = environment["SH_HOST_URL"]?.trimmingCharacters(in: .whitespacesAndNewlines),
               !envHost.isEmpty {
                savedHost = envHost
                defaults.set(envHost, forKey: StorageKey.hostURL)
            }
            if let envToken = environment["SH_BEARER_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
               !envToken.isEmpty {
                savedToken = envToken
                try? keychain.saveToken(envToken, for: StorageKey.tokenAccount)
            }
            if let envModeRaw = environment["SH_CONNECTION_MODE"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               let envMode = ConnectionMode(rawValue: envModeRaw) {
                resolvedMode = envMode
                defaults.set(envMode.rawValue, forKey: StorageKey.connectionMode)
            }
            if let envFilter = environment["SH_INITIAL_HARNESS_FILTER"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               let group = HarnessGroup(rawValue: envFilter) {
                self.selectedHarnessFilter = group
            }
            if let envRoute = environment["SH_INITIAL_ROUTE"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
               envRoute == "draft" {
                let envHarnessRaw = environment["SH_INITIAL_HARNESS"]?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() ?? ""
                let kind = StartHarnessKind(rawValue: envHarnessRaw) ?? .antigravity
                resolvedInitialRoute = .draft(kind)
            }
        }

        if let resolvedInitialRoute {
            self.detailRoute = resolvedInitialRoute
            self.pendingInitialRoute = resolvedInitialRoute
        } else if let initialSession = environment["SH_INITIAL_SESSION_ID"]?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !initialSession.isEmpty {
            self.pendingInitialSessionId = initialSession
            self.selectedSessionId = initialSession
            self.detailRoute = .session(initialSession)
        }

        self.hostURLString = savedHost
        self.bearerToken = savedToken
        self.connectionMode = resolvedMode
        let savedHostName = defaults.string(forKey: StorageKey.pairedHostName) ?? ""
        let savedHostId = defaults.string(forKey: StorageKey.pairedHostId) ?? ""
        self.pairedHostName = savedHostName
        self.pairedHostId = savedHostId

        var loadedMachines = PairedMachines.decode(defaults.data(forKey: StorageKey.machines))
        var loadedActiveId = defaults.string(forKey: StorageKey.activeMachineId) ?? ""
        // A pairing made before the phone could hold several machines becomes the first entry.
        if loadedMachines.isEmpty, client == nil, !savedHost.isEmpty, !savedToken.isEmpty {
            let machine = PairedMachine(
                id: savedHostId.isEmpty ? "legacy-\(UUID().uuidString)" : savedHostId,
                name: savedHostName,
                urlString: savedHost
            )
            loadedMachines = [machine]
            loadedActiveId = machine.id
            try? keychain.saveToken(savedToken, for: machine.tokenAccount)
            defaults.set(PairedMachines.encode(loadedMachines), forKey: StorageKey.machines)
            defaults.set(loadedActiveId, forKey: StorageKey.activeMachineId)
        }
        #if DEBUG
        if let names = environment["SH_MOCK_MACHINES"], !names.isEmpty {
            loadedMachines = names.split(separator: ",").enumerated().map { index, name in
                PairedMachine(id: "mock-\(index)", name: String(name), urlString: "http://100.64.0.\(index + 3):47890")
            }
            loadedActiveId = loadedMachines.first?.id ?? ""
            self.usesMockMachines = true
            self.pairedHostName = loadedMachines.first?.name ?? ""
        }
        #endif
        self.machines = loadedMachines
        self.activeMachineId = loadedActiveId
        if let savedDictationId = defaults.string(forKey: StorageKey.dictationMachineId),
           !savedDictationId.isEmpty,
           loadedMachines.contains(where: { $0.id == savedDictationId }) {
            self.dictationMachineId = savedDictationId
        }
        if defaults.object(forKey: StorageKey.pushEnabled) != nil {
            self.pushNotificationsEnabled = defaults.bool(forKey: StorageKey.pushEnabled)
        }
        self.appIconBadgeEnabled = defaults.bool(forKey: StorageKey.appIconBadgeEnabled)
        if defaults.object(forKey: StorageKey.liveActivitiesEnabled) != nil {
            self.liveActivitiesEnabled = defaults.bool(forKey: StorageKey.liveActivitiesEnabled)
        }
        self.allowExtremeReasoning = defaults.bool(forKey: StorageKey.allowExtremeReasoning)
        if let raw = defaults.string(forKey: StorageKey.chatTextSize), let size = ChatTextSize(rawValue: raw) {
            self.chatTextSize = size
        }
        if let raw = defaults.string(forKey: StorageKey.listTextSize), let size = ChatTextSize(rawValue: raw) {
            self.listTextSize = size
        }
        if defaults.object(forKey: StorageKey.showSummaryPreviews) != nil {
            self.showSummaryPreviews = defaults.bool(forKey: StorageKey.showSummaryPreviews)
        }
        if let raw = defaults.string(forKey: StorageKey.chatDensity), let density = ChatDensity(rawValue: raw) {
            self.chatDensity = density
        }
        self.harnessOrder = HarnessOrder.normalized(defaults.stringArray(forKey: StorageKey.harnessOrder))
        self.pinnedOrder = defaults.stringArray(forKey: StorageKey.pinnedOrder) ?? []
        let savedRelay = defaults.string(forKey: StorageKey.pushRelayURL)
        if savedRelay == "https://super-harness-push.lxe.workers.dev" || savedRelay?.isEmpty == true {
            self.pushRelayURL = PushNotificationCoordinator.defaultRelayURL
            defaults.set(PushNotificationCoordinator.defaultRelayURL, forKey: StorageKey.pushRelayURL)
        } else {
            self.pushRelayURL = savedRelay ?? PushNotificationCoordinator.defaultRelayURL
        }

        if let rawGroup = defaults.string(forKey: StorageKey.groupBy),
           let group = SidebarGroupBy(rawValue: rawGroup) {
            self.groupBy = group
        }
        if let rawWindow = defaults.string(forKey: StorageKey.activityWindowFilter),
           let window = ActivityWindowFilter(rawValue: rawWindow) {
            self.activityWindowFilter = window
        }
        if let rawOverrides = defaults.data(forKey: StorageKey.childExpandedOverrides),
           let decoded = try? JSONDecoder().decode([String: Bool].self, from: rawOverrides) {
            self.childExpandedOverrides = decoded
        }

        if let injected = client {
            self.hasInjectedClient = true
            self.client = injected
            self.connectionHealth = resolvedMode == .demo ? .demo : .connected
        } else if let factory = clientFactory, resolvedMode == .live,
                  let active = loadedMachines.first(where: { $0.id == loadedActiveId }) {
            let activeToken = keychain.loadToken(for: active.tokenAccount) ?? savedToken
            if !activeToken.isEmpty {
                if savedHost.isEmpty { self.hostURLString = active.urlString }
                if savedToken.isEmpty { self.bearerToken = activeToken }
                self.hasInjectedClient = true
                self.didInitialTransportNegotiation = true
                self.client = factory(active, activeToken)
                self.connectionHealth = .connecting
            } else {
                self.client = MockSuperHarnessClient()
                self.connectionHealth = .offline("Not paired")
            }
        } else if resolvedMode == .live, !savedHost.isEmpty, !savedToken.isEmpty,
                  let url = try? LiveSuperHarnessClient.normalizeBaseURL(savedHost) {
            let resolvedTransport = MobileTransport.classify(url: url)
            self.client = liveClientBuilder?(url, savedToken, resolvedTransport)
                ?? LiveSuperHarnessClient(baseURL: url, token: savedToken, transport: resolvedTransport)
            self.currentLiveClientBaseURL = url
            self.connectionHealth = .connecting
        } else if resolvedMode == .live {
            // Not paired yet: the pairing screen shows and nothing is fetched. The stand-in
            // client is never asked for anything.
            self.client = MockSuperHarnessClient()
            self.connectionHealth = .offline("Not paired")
        } else {
            self.connectionMode = .demo
            self.client = MockSuperHarnessClient()
            self.connectionHealth = .demo
        }

        let isRealRuntime = client == nil && clientFactory == nil && liveClientBuilder == nil
        self.snapshotFileURL = snapshotFileURL ?? (isRealRuntime ? MobileSnapshotDiskStore.defaultFileURL : nil)

        // Hydrate synchronously from on-disk Caches snapshot for instant zero-skeleton cold launch.
        // Always scrub stale running/isWorking flags from cached disk data so reopening after idle
        // never shows a ghost spinner before live bootstrap confirms what is actively working now.
        if self.connectionMode == .live {
            _ = self.hydrateFromDiskSnapshot(for: self.activeMachineId, hostURL: self.hostURLString)
        }

        // Only start NWPathMonitor in real app runtime (keep unit tests deterministic when client is injected)
        if isRealRuntime {
            enableDraftPersistence()
            self.pathWatcher = NetworkPathWatcher { [weak self] in
                Task { @MainActor [weak self] in
                    self?.handleNetworkPathChanged()
                }
            }
        }
    }

    func snapshotURL(for machineId: String) -> URL? {
        MobileSnapshotDiskStore.fileURL(forMachineId: machineId, baseURL: snapshotFileURL)
    }

    private func buildCurrentSnapshot(machineId: String, hostURL: String) -> CachedMobileSnapshot {
        let keepIds = Array(recentTranscriptOrder.suffix(10))
        var trimmedTranscripts: [String: SessionTranscriptResult] = [:]
        for sid in keepIds {
            if let tr = transcriptsBySessionId[sid] {
                trimmedTranscripts[sid] = tr
            }
        }
        return CachedMobileSnapshot(
            machineId: machineId.isEmpty ? nil : machineId,
            hostURL: hostURL,
            savedAt: Date().timeIntervalSince1970 * 1000.0,
            harnesses: harnesses,
            sessions: sessions,
            state: SuperHarnessState(settings: settings, folders: folders),
            usage: usage,
            catalog: catalog,
            recentTranscriptOrder: keepIds,
            recentTranscripts: trimmedTranscripts
        )
    }

    private static func scrubStaleSessions(_ items: [UnifiedSession]) -> [UnifiedSession] {
        items.map { item in
            var copy = item
            if copy.status == .running { copy.status = .idle }
            return copy
        }
    }

    private static func scrubStaleTranscripts(_ items: [String: SessionTranscriptResult]) -> [String: SessionTranscriptResult] {
        var scrubbed: [String: SessionTranscriptResult] = [:]
        scrubbed.reserveCapacity(items.count)
        for (sid, tr) in items {
            var copy = tr
            if var la = copy.liveActivity, la.isWorking || !(la.runningTasks?.isEmpty ?? true) {
                la.isWorking = false
                la.focus = nil
                la.runningTasks = nil
                copy.liveActivity = la
            }
            scrubbed[sid] = copy
        }
        return scrubbed
    }

    @discardableResult
    private func hydrateFromDiskSnapshot(for machineId: String, hostURL: String) -> Bool {
        let primaryURL = snapshotURL(for: machineId)
        var loaded: CachedMobileSnapshot? = nil

        if let primaryURL, let snap = MobileSnapshotDiskStore.load(from: primaryURL), !snap.sessions.isEmpty {
            let isPerMachineFile = !machineId.isEmpty && primaryURL != snapshotFileURL
            let matchesMachine = isPerMachineFile
                ? (snap.machineId == nil || snap.machineId == machineId)
                : ((snap.machineId != nil && snap.machineId == machineId) || snap.hostURL == hostURL)
            if matchesMachine {
                loaded = snap
            }
        }

        // Seamless upgrade fallback: if a paired machine doesn't have its per-machine snapshot yet,
        // read the legacy single-host snapshot file when its hostURL matches.
        if loaded == nil, !machineId.isEmpty,
           let legacyURL = snapshotFileURL, legacyURL != primaryURL,
           let snap = MobileSnapshotDiskStore.load(from: legacyURL),
           !snap.sessions.isEmpty,
           ((snap.machineId != nil && snap.machineId == machineId) || snap.hostURL == hostURL) {
            loaded = snap
        }

        guard let snap = loaded else { return false }

        self.harnesses = snap.harnesses
        self.sessions = Self.scrubStaleSessions(snap.sessions)
        self.folders = snap.state.folders
        self.settings = snap.state.settings
        adoptHostHarnessOrder(snap.state.settings)
        adoptHostPinnedOrder(snap.state.settings)
        self.usage = snap.usage
        self.catalog = snap.catalog
        self.dictationStatus = nil
        self.harnessUpdateJobs = [:]
        self.recentTranscriptOrder = snap.recentTranscriptOrder
        self.transcriptsBySessionId = Self.scrubStaleTranscripts(snap.recentTranscripts)
        self.transcriptLimitsBySessionId = [:]
        self.mediaCache = [:]
        self.mediaETags = [:]
        self.mediaRevalidatedAt = [:]
        self.hasBootstrapped = true
        return true
    }

    /// Snapshots the active machine's domain state and loaded caches into memory (and optionally disk)
    /// so switching back later renders instantaneously with zero skeleton flash or redundant fetches.
    private func stashCurrentMachineCache(for machineId: String, persistToDisk: Bool) {
        guard !machineId.isEmpty else { return }
        guard hasBootstrapped || !sessions.isEmpty || !transcriptsBySessionId.isEmpty else { return }

        // Keep up to `maxCachedTranscriptsPerMachine` transcripts, prioritizing recently visited ones.
        var keptTranscripts: [String: SessionTranscriptResult] = [:]
        var keptLimits: [String: Int] = [:]
        var keptOrder: [String] = []
        for sid in recentTranscriptOrder.suffix(Self.maxCachedTranscriptsPerMachine) {
            if let tr = transcriptsBySessionId[sid] {
                keptTranscripts[sid] = tr
                if let limit = transcriptLimitsBySessionId[sid] {
                    keptLimits[sid] = limit
                }
                keptOrder.append(sid)
            }
        }
        if keptTranscripts.count < Self.maxCachedTranscriptsPerMachine {
            for (sid, tr) in transcriptsBySessionId where keptTranscripts[sid] == nil {
                keptTranscripts[sid] = tr
                if let limit = transcriptLimitsBySessionId[sid] {
                    keptLimits[sid] = limit
                }
                if keptTranscripts.count >= Self.maxCachedTranscriptsPerMachine { break }
            }
        }

        // Bound stashed media cache per machine so multi-machine switching stays lean in RAM.
        var keptMedia: [String: Data] = [:]
        var keptMediaETags: [String: String] = [:]
        var keptMediaRevalidatedAt: [String: Date] = [:]
        var totalMediaBytes = 0
        for (key, data) in mediaCache {
            guard keptMedia.count < Self.maxCachedMediaEntriesPerMachine else { break }
            guard totalMediaBytes + data.count <= Self.maxCachedMediaBytesPerMachine else { continue }
            keptMedia[key] = data
            if let etag = mediaETags[key] { keptMediaETags[key] = etag }
            if let checkedAt = mediaRevalidatedAt[key] { keptMediaRevalidatedAt[key] = checkedAt }
            totalMediaBytes += data.count
        }

        machineCacheById[machineId] = MachineRuntimeCache(
            harnesses: harnesses,
            sessions: sessions,
            folders: folders,
            settings: settings,
            usage: usage,
            catalog: catalog,
            dictationStatus: isUsingDedicatedDictationMachine ? machineCacheById[machineId]?.dictationStatus : dictationStatus,
            harnessUpdateJobs: harnessUpdateJobs,
            transcriptsBySessionId: keptTranscripts,
            transcriptLimitsBySessionId: keptLimits,
            recentTranscriptOrder: keptOrder,
            mediaCache: keptMedia,
            mediaETags: keptMediaETags,
            mediaRevalidatedAt: keptMediaRevalidatedAt,
            pinnedOrder: pinnedOrder,
            harnessOrder: harnessOrder,
            groupBy: groupBy,
            protocolVersion: protocolVersion,
            lastBootstrapSeq: lastBootstrapSeq,
            hasBootstrapped: hasBootstrapped,
            savedAt: Date()
        )

        if persistToDisk, connectionMode == .live, !usesMockMachines, !usesMockPairing,
           let url = snapshotURL(for: machineId), !sessions.isEmpty {
            let snap = buildCurrentSnapshot(machineId: machineId, hostURL: hostURLString)
            MobileSnapshotDiskStore.save(snap, to: url, synchronous: false)
        }
    }

    private func hydrateMachineCache(for machineId: String, hostURL: String, allowDisk: Bool) -> MachineCacheHydration {
        if !machineId.isEmpty, let cached = machineCacheById[machineId] {
            let scrubStale = Date().timeIntervalSince(cached.savedAt) > Self.inMemoryWorkingScrubThresholdSeconds
            harnesses = cached.harnesses
            sessions = scrubStale ? Self.scrubStaleSessions(cached.sessions) : cached.sessions
            folders = cached.folders
            settings = cached.settings
            usage = cached.usage
            catalog = cached.catalog
            if !isUsingDedicatedDictationMachine {
                dictationStatus = cached.dictationStatus
            }
            harnessUpdateJobs = cached.harnessUpdateJobs
            transcriptsBySessionId = scrubStale
                ? Self.scrubStaleTranscripts(cached.transcriptsBySessionId)
                : cached.transcriptsBySessionId
            transcriptLimitsBySessionId = cached.transcriptLimitsBySessionId
            recentTranscriptOrder = cached.recentTranscriptOrder
            mediaCache = cached.mediaCache
            mediaETags = cached.mediaETags
            mediaRevalidatedAt = cached.mediaRevalidatedAt
            pinnedOrder = cached.pinnedOrder
            defaults.set(cached.pinnedOrder, forKey: StorageKey.pinnedOrder)
            harnessOrder = cached.harnessOrder
            defaults.set(cached.harnessOrder.map(\.rawValue), forKey: StorageKey.harnessOrder)
            if groupBy != cached.groupBy {
                groupBy = cached.groupBy
            }
            protocolVersion = cached.protocolVersion
            lastBootstrapSeq = cached.lastBootstrapSeq
            hasBootstrapped = cached.hasBootstrapped
            return .memory
        }
        if allowDisk, hydrateFromDiskSnapshot(for: machineId, hostURL: hostURL) {
            return .disk
        }
        return .none
    }

    private func purgeMachineCache(for machineId: String) {
        guard !machineId.isEmpty else { return }
        machineCacheById.removeValue(forKey: machineId)
        MobileSnapshotDiskStore.remove(at: snapshotURL(for: machineId))
    }

    public func persistSnapshotNow() {
        guard connectionMode == .live, !usesMockMachines, !usesMockPairing,
              let url = snapshotURL(for: activeMachineId), !sessions.isEmpty else { return }
        let snap = buildCurrentSnapshot(machineId: activeMachineId, hostURL: hostURLString)
        MobileSnapshotDiskStore.save(snap, to: url, synchronous: true)
    }

    private func scheduleSnapshotPersist() {
        guard connectionMode == .live, !usesMockMachines, !usesMockPairing,
              let url = snapshotURL(for: activeMachineId), !sessions.isEmpty else { return }
        let targetMachineId = activeMachineId
        let targetGeneration = machineSwitchGeneration
        saveSnapshotTask?.cancel()
        saveSnapshotTask = Task { @MainActor [weak self] in
            try? await Task.sleep(for: .milliseconds(750))
            guard !Task.isCancelled, let self,
                  self.machineSwitchGeneration == targetGeneration,
                  self.activeMachineId == targetMachineId,
                  self.connectionMode == .live,
                  !self.sessions.isEmpty else { return }
            let snap = self.buildCurrentSnapshot(machineId: targetMachineId, hostURL: self.hostURLString)
            MobileSnapshotDiskStore.save(snap, to: url)
        }
    }

    // MARK: - Debug: list publish log

    #if DEBUG
    /// With `SH_DEBUG_LIST_LOG=<file>` set, appends one line per session-list publish (and per
    /// list-affecting server event) so a foreground refresh can be checked for reshuffles.
    private static let listLogPath: String? = ProcessInfo.processInfo.environment["SH_DEBUG_LIST_LOG"]

    func debugListLog(_ message: @autoclosure () -> String) {
        guard let path = Self.listLogPath else { return }
        let line = String(format: "%.3f %@\n", Date().timeIntervalSince1970, message())
        guard let data = line.data(using: .utf8) else { return }
        if let handle = FileHandle(forWritingAtPath: path) {
            handle.seekToEndOfFile()
            handle.write(data)
            try? handle.close()
        } else {
            FileManager.default.createFile(atPath: path, contents: data)
        }
    }

    func debugStartListPublishLog() {
        guard Self.listLogPath != nil else { return }
        withObservationTracking {
            _ = sessions
            _ = harnessOrder
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                guard let self else { return }
                let ids = self.sessions.filter { !$0.isMaster }.map(\.id)
                var hasher = Hasher()
                hasher.combine(ids)
                hasher.combine(self.harnessOrder)
                let head = ids.prefix(4).map { String($0.suffix(6)) }.joined(separator: ",")
                self.debugListLog("PUBLISH count=\(ids.count) order=\(String(UInt(bitPattern: hasher.finalize()), radix: 16).prefix(8)) head=\(head)")
                self.debugStartListPublishLog()
            }
        }
    }
    #endif

    // MARK: - Lifecycle

    private func deltaAnchorId(for sessionId: String, requestedLimit: Int) -> String? {
        guard let existing = transcriptsBySessionId[sessionId],
              let tailId = existing.messages.last?.id,
              !tailId.isEmpty else {
            return nil
        }
        // Only request an incremental delta when refreshing the current window, never when
        // expanding history via "Load earlier messages" (`requestedLimit` > existing window).
        let currentCap = max(existing.messages.count, Self.initialTranscriptLimit)
        guard requestedLimit <= currentCap else { return nil }
        return tailId
    }

    private func applyInlineBootstrapTranscript(
        from payload: BootstrapPayload,
        watchedSessionId: String?
    ) -> Bool {
        guard let sid = watchedSessionId else { return false }
        if let delta = payload.watchedTranscriptDelta, delta.sessionId == sid {
            sessionNotices.removeValue(forKey: sid)
            return applyTranscriptDelta(delta, selfHealOnMismatch: false)
        }
        if let tr = payload.watchedTranscript, tr.sessionId == sid {
            sessionNotices.removeValue(forKey: sid)
            _ = applyTranscriptUpdate(tr)
            return true
        }
        return false
    }

    public func bootstrap(quiet: Bool = false, preferLite: Bool = false) async {
        guard !needsPairing else { return }
        let generation = machineSwitchGeneration
        #if DEBUG
        if !quiet { debugStartListPublishLog() }
        #endif
        #if DEBUG
        // UI checks for the error banner: report a realistic timeout shortly after launch.
        if !quiet, ProcessInfo.processInfo.environment["SH_DEBUG_SIMULATE_TIMEOUT"] != nil {
            Task { @MainActor [weak self] in
                try? await Task.sleep(nanoseconds: 3_000_000_000)
                self?.reportError(URLError(.timedOut, userInfo: [
                    NSURLErrorFailingURLStringErrorKey: "http://100.64.0.10:47890/api/bootstrap",
                    NSLocalizedDescriptionKey: "The request timed out.",
                ]))
            }
        }
        #endif

        if !quiet || sessions.isEmpty {
            isBootstrapping = !quiet
        }
        if !quiet {
            lastError = nil
            if connectionMode == .live {
                connectionHealth = .connecting
            } else {
                connectionHealth = .demo
            }
        }

        // Optimistic cold-start path: when we already have a cached direct Tailscale URL
        // (and no injected test probe), skip the serial `/api/info` pre-probe and fire
        // the 1-RTT pipelined `/api/bootstrap` directly. If that fails, fall back cleanly
        // to full `configureLiveTransport` (Tailscale probe -> Tailcat) and retry once.
        var usedOptimisticDirectBoot = false
        if connectionMode == .live, !hasInjectedClient, !didInitialTransportNegotiation,
           let machine = activeMachine, !bearerToken.isEmpty {
            let canOptimisticallySkipProbe = transportProbeService == nil
                && activeTransport == .tailscale
                && tailcatProxy == nil
                && currentLiveClientBaseURL.map { !MobileTransport.isLoopbackHost($0.host ?? "") } == true
            if canOptimisticallySkipProbe {
                didInitialTransportNegotiation = true
                usedOptimisticDirectBoot = true
            } else {
                didInitialTransportNegotiation = true
                isReconnectingTransport = true
                _ = await configureLiveTransport(for: machine, token: bearerToken, generation: generation)
                guard machineSwitchGeneration == generation else { return }
                isReconnectingTransport = false
            }
        }

        let pipelinedWatchId: String? = selectedSessionId.flatMap { sid in
            let shouldReload = !quiet || detailRoute == .session(sid) || transcriptsBySessionId[sid] == nil
            return shouldReload ? sid : nil
        }
        let pipelinedLimit = pipelinedWatchId.map { transcriptLimit(for: $0) }
        let pipelinedSinceTailId = pipelinedWatchId.flatMap { sid in
            pipelinedLimit.flatMap { deltaAnchorId(for: sid, requestedLimit: $0) }
        }

        do {
            let useLite = preferLite && isCatalogFresh && usage != nil
            let fetchStart = Date()
            let payload: BootstrapPayload
            do {
                payload = try await client.fetchBootstrap(
                    lite: useLite,
                    watchSessionId: pipelinedWatchId,
                    transcriptLimit: pipelinedLimit,
                    sinceTailId: pipelinedSinceTailId,
                    raceFreshSocket: false
                )
            } catch {
                guard usedOptimisticDirectBoot,
                      machineSwitchGeneration == generation,
                      !handleAuthFailure(error),
                      let machine = activeMachine,
                      !bearerToken.isEmpty else {
                    throw error
                }
                isReconnectingTransport = true
                _ = await configureLiveTransport(for: machine, token: bearerToken, generation: generation)
                guard machineSwitchGeneration == generation else { return }
                isReconnectingTransport = false
                payload = try await client.fetchBootstrap(
                    lite: useLite,
                    watchSessionId: pipelinedWatchId,
                    transcriptLimit: pipelinedLimit,
                    sinceTailId: pipelinedSinceTailId,
                    raceFreshSocket: false
                )
            }
            guard machineSwitchGeneration == generation else { return }
            lastHostRoundTripSeconds = Date().timeIntervalSince(fetchStart)
            consecutiveNetworkTimeouts = 0
            lastOfflineErrorWasTimeout = false
            lastOfflineErrorWasConnectionRefused = false
            autoReconnectAttempt = 0
            applyBootstrap(payload)
            syncTransportFromBootstrap(payload)
            hasBootstrapped = true
            clearStaleTranscriptActivity()
            Task { [weak self] in await self?.refreshHarnessUpdateJobs() }
            scheduleSnapshotPersist()
            lastError = nil
            lastHostFetchOkAt = Date()
            if connectionMode == .live {
                healthChangeSource = "bootstrap-ok"
                connectionHealth = .connected
            }
            stopAutoReconnectLoop()
            if !quiet || sseTask == nil {
                startEventStream()
            }
            if connectionMode == .live {
                startTailscaleUpgradeMonitorIfNeeded()
            }
            if let sid = selectedSessionId {
                let shouldReloadSelected = !quiet || detailRoute == .session(sid) || transcriptsBySessionId[sid] == nil
                if shouldReloadSelected {
                    let appliedInline = applyInlineBootstrapTranscript(from: payload, watchedSessionId: sid)
                    if !appliedInline {
                        sessionNotices.removeValue(forKey: sid)
                        let activeClient = client
                        let activeLimit = transcriptLimit(for: sid)
                        async let watchTask: Void = activeClient.watchSession(sessionId: sid, limit: activeLimit)
                        async let transcriptTask: Void = loadTranscript(for: sid)
                        _ = await (watchTask, transcriptTask)
                        guard machineSwitchGeneration == generation else { return }
                    }
                }
            }
            startBackgroundPrefetch()
            Task { [weak self] in
                await self?.refreshDictationStatus()
            }
        } catch {
            guard machineSwitchGeneration == generation else { return }
            if handleAuthFailure(error) {
                isBootstrapping = false
                return
            }
            reportError(error)
            if connectionMode == .live, !hostAnsweredBadly(error, during: "bootstrap") {
                let urlCode = (error as? URLError)?.code
                let isTimeout = urlCode == .timedOut
                let isConnectionRefused = urlCode == .cannotConnectToHost
                if isTimeout {
                    consecutiveNetworkTimeouts += 1
                    lastOfflineErrorWasTimeout = true
                } else {
                    consecutiveNetworkTimeouts = 0
                    lastOfflineErrorWasTimeout = false
                }
                lastOfflineErrorWasConnectionRefused = isConnectionRefused
                healthChangeSource = "bootstrap-fail"
                connectionHealth = .offline(error.localizedDescription)
                if sseTask == nil {
                    startEventStream()
                }
                startAutoReconnectLoop()
            }
        }
        if machineSwitchGeneration == generation {
            isBootstrapping = false
        }
    }

    public func refresh() async {
        guard !needsPairing else { return }
        let generation = machineSwitchGeneration
        isRefreshing = true
        lastError = nil
        if connectionMode == .live,
           case .offline = connectionHealth,
           !hasInjectedClient,
           !isReconnectingTransport,
           let machine = activeMachine,
           !bearerToken.isEmpty {
            isReconnectingTransport = true
            stopEventStreamKeepReconnectLoop()
            _ = await configureLiveTransport(
                for: machine,
                token: bearerToken,
                generation: generation,
                forceRecreateTailcatListener: lastOfflineErrorWasConnectionRefused
            )
            guard machineSwitchGeneration == generation else { return }
            isReconnectingTransport = false
        }
        do {
            let fetchStart = Date()
            let payload = try await client.fetchBootstrap()
            guard machineSwitchGeneration == generation else { return }
            lastHostRoundTripSeconds = Date().timeIntervalSince(fetchStart)
            consecutiveNetworkTimeouts = 0
            lastOfflineErrorWasTimeout = false
            lastOfflineErrorWasConnectionRefused = false
            autoReconnectAttempt = 0
            applyBootstrap(payload)
            syncTransportFromBootstrap(payload)
            hasBootstrapped = true
            lastError = nil
            if let sid = selectedSessionId {
                await client.watchSession(sessionId: sid, limit: transcriptLimit(for: sid))
                guard machineSwitchGeneration == generation else { return }
                await loadTranscript(for: sid)
                guard machineSwitchGeneration == generation else { return }
            }
            lastHostFetchOkAt = Date()
            if connectionMode == .live {
                healthChangeSource = "refresh-ok"
                connectionHealth = .connected
                stopAutoReconnectLoop()
                if sseTask == nil {
                    startEventStream()
                }
                startTailscaleUpgradeMonitorIfNeeded()
                if activeTransport != .tailscale {
                    Task { [weak self] in
                        _ = await self?.probeAndPromoteToTailscaleIfNeeded(reason: "manual-refresh", force: true)
                    }
                }
            }
        } catch {
            guard machineSwitchGeneration == generation else { return }
            if handleAuthFailure(error) {
                isRefreshing = false
                return
            }
            reportError(error)
            if connectionMode == .live, !hostAnsweredBadly(error, during: "refresh") {
                let urlCode = (error as? URLError)?.code
                let isTimeout = urlCode == .timedOut
                let isConnectionRefused = urlCode == .cannotConnectToHost
                if isTimeout {
                    consecutiveNetworkTimeouts += 1
                    lastOfflineErrorWasTimeout = true
                } else {
                    consecutiveNetworkTimeouts = 0
                    lastOfflineErrorWasTimeout = false
                }
                lastOfflineErrorWasConnectionRefused = isConnectionRefused
                healthChangeSource = "refresh-fail"
                connectionHealth = .offline(error.localizedDescription)
                startAutoReconnectLoop()
            }
        }
        if machineSwitchGeneration == generation {
            isRefreshing = false
        }
    }

    /// Lightweight bidirectional resync triggered by SSE `resync_required`, reconnect, or returning to foreground.
    public func resync(raceFreshSocket: Bool = false) async {
        guard !needsPairing, !isResyncing, !isBootstrapping else {
            clientLog("resync skipped (resyncing=\(isResyncing) bootstrapping=\(isBootstrapping))")
            return
        }
        let generation = machineSwitchGeneration
        isResyncing = true
        defer {
            if machineSwitchGeneration == generation {
                isResyncing = false
            }
        }

        let pipelinedWatchId = selectedSessionId
        let pipelinedLimit = pipelinedWatchId.map { transcriptLimit(for: $0) }
        let pipelinedSinceTailId = pipelinedWatchId.flatMap { sid in
            pipelinedLimit.flatMap { deltaAnchorId(for: sid, requestedLimit: $0) }
        }

        do {
            let useLite = isCatalogFresh && usage != nil
            let fetchStart = Date()
            let payload = try await client.fetchBootstrap(
                lite: useLite,
                watchSessionId: pipelinedWatchId,
                transcriptLimit: pipelinedLimit,
                sinceTailId: pipelinedSinceTailId,
                raceFreshSocket: raceFreshSocket
            )
            guard machineSwitchGeneration == generation else { return }
            lastHostRoundTripSeconds = Date().timeIntervalSince(fetchStart)
            consecutiveNetworkTimeouts = 0
            lastOfflineErrorWasTimeout = false
            lastOfflineErrorWasConnectionRefused = false
            autoReconnectAttempt = 0
            applyBootstrap(payload, stageWhileFrozen: true)
            syncTransportFromBootstrap(payload)
            hasBootstrapped = true
            lastHostFetchOkAt = Date()
            // The host answered: that is connected, before the open thread finishes reloading.
            if connectionMode == .live {
                healthChangeSource = "resync-ok"
                connectionHealth = .connected
                stopAutoReconnectLoop()
                startTailscaleUpgradeMonitorIfNeeded()
            }
            lastError = nil
            if isSceneActive { thawList() }
            if let sid = selectedSessionId {
                let appliedInline = applyInlineBootstrapTranscript(from: payload, watchedSessionId: sid)
                if !appliedInline {
                    let activeClient = client
                    let activeLimit = transcriptLimit(for: sid)
                    async let watchTask: Void = activeClient.watchSession(sessionId: sid, limit: activeLimit)
                    async let transcriptTask: Void = loadTranscript(for: sid)
                    _ = await (watchTask, transcriptTask)
                }
            }
        } catch {
            guard machineSwitchGeneration == generation else { return }
            if handleAuthFailure(error) { return }
            if isSceneActive { thawList() }
            if connectionMode == .live, !hostAnsweredBadly(error, during: "resync") {
                let urlCode = (error as? URLError)?.code
                let isTimeout = urlCode == .timedOut
                let isConnectionRefused = urlCode == .cannotConnectToHost
                if isTimeout {
                    consecutiveNetworkTimeouts += 1
                } else {
                    consecutiveNetworkTimeouts = 0
                }
                // If the live SSE stream is currently up and this was a single transient
                // timeout on a slow link (e.g. plane Wi-Fi), stay connected instead of
                // flashing Offline and triggering an unnecessary tunnel tear-down.
                // Never suppress connection-refused (-1004) or host-unreachable errors:
                // those indicate a dead local Tailcat listener or dropped VPN route.
                if connectionHealth == .connected,
                   streamConnectedAt != nil,
                   isTimeout,
                   consecutiveNetworkTimeouts < 2 {
                    clientLog("resync transient failure (\(consecutiveNetworkTimeouts)): \(error.localizedDescription)")
                    return
                }
                lastOfflineErrorWasTimeout = isTimeout
                lastOfflineErrorWasConnectionRefused = isConnectionRefused
                healthChangeSource = "resync-fail"
                connectionHealth = .offline(error.localizedDescription)
                startAutoReconnectLoop()
            }
        }
    }

    public func handleScenePhaseChanged(_ phase: ScenePhase) async {
        #if DEBUG
        debugListLog("PHASE \(phase)")
        #endif
        isSceneActive = (phase == .active)
        if phase != .inactive { clientLog("scene \(phase == .active ? "active" : "background")") }
        switch phase {
        case .active:
            await handleSceneBecameActive()
        case .background:
            wasInBackground = true
            lastBackgroundedAt = Date()
            flushDrafts()
            if saveSnapshotTask != nil {
                saveSnapshotTask?.cancel()
                saveSnapshotTask = nil
                persistSnapshotNow()
            }
            stopAutoReconnectLoop()
            stopTailscaleUpgradeMonitor()
            networkPathDebounceTask?.cancel()
            networkPathDebounceTask = nil
            if dictationTailcatProxy != nil {
                // Tear down auxiliary dictation Tailcat proxy on background so a stale loopback
                // port is never reused on wake; it will re-open automatically when needed.
                let oldProxy = dictationTailcatProxy
                dictationTailcatProxy = nil
                dictationClientCache = nil
                if let oldProxy {
                    Task { await oldProxy.stop() }
                }
            }
            freezeList()
        case .inactive:
            break
        @unknown default:
            break
        }
    }

    public func handleSceneBecameActive() async {
        isSceneActive = true
        let resumedFromBackground = wasInBackground
        let backgroundDuration = lastBackgroundedAt.map { Date().timeIntervalSince($0) } ?? 0
        wasInBackground = false
        lastBackgroundedAt = nil
        autoReconnectAttempt = 0
        startListThawTimeout()
        let generation = machineSwitchGeneration
        if connectionMode == .live {
            if !hasBootstrapped {
                thawList()
                await bootstrap(quiet: !sessions.isEmpty)
            } else if !isBootstrapping {
                if resumedFromBackground, !hasInjectedClient,
                   let machine = activeMachine, !bearerToken.isEmpty {
                    if activeTransport != .tailscale || tailcatProxy != nil || connectionHealth != .connected {
                        // On real foreground wake when on Tailcat/LAN or offline:
                        // 1. Re-probe Tailscale FIRST so turning Tailscale on while backgrounded
                        //    immediately promotes to direct Tailscale without reopening the app.
                        // 2. If Tailscale is still unavailable and Tailcat is used, recreate the
                        //    local NWListener + TailcatClient and point `client` at the fresh port
                        //    so OS-reclaimed loopback ports never cause -1004 connection refused.
                        isReconnectingTransport = true
                        stopEventStreamKeepReconnectLoop()
                        _ = await configureLiveTransport(
                            for: machine,
                            token: bearerToken,
                            generation: generation,
                            forceRecreateTailcatListener: true
                        )
                        guard machineSwitchGeneration == generation else { return }
                        isReconnectingTransport = false
                    }
                } else if !resumedFromBackground, activeTransport != .tailscale {
                    // Returning from .inactive (e.g. Control Center / VPN toggle):
                    // non-disruptively upgrade to Tailscale if it just became reachable.
                    _ = await probeAndPromoteToTailscaleIfNeeded(reason: "scene-active", force: true)
                    guard machineSwitchGeneration == generation else { return }
                }

                await resync(raceFreshSocket: resumedFromBackground)
                guard machineSwitchGeneration == generation else { return }
                if connectionHealth == .connected {
                    let sseLooksStale: Bool = {
                        guard resumedFromBackground else { return false }
                        if backgroundDuration >= 5 { return true }
                        if let lastAct = client.lastSseActivityAt {
                            return Date().timeIntervalSince(lastAct) >= 16
                        }
                        return false
                    }()
                    if sseTask == nil {
                        startEventStream()
                    } else if sseLooksStale && !hasInjectedClient {
                        // Proactively replace potentially half-open/NAT-reaped SSE sockets on
                        // foreground wake without flashing offline or clearing UI state.
                        sseTask?.cancel()
                        sseTask = nil
                        startEventStream()
                    }
                }
                // If we woke up on Tailscale and resync failed (e.g. Tailscale dropped while
                // backgrounded), immediately renegotiate transport to fall back to Tailcat.
                if case .offline = connectionHealth, !hasInjectedClient {
                    await attemptAutoReconnect(reason: "foreground-fallback", forceTransportRenegotiation: true)
                    guard machineSwitchGeneration == generation else { return }
                    if connectionHealth == .connected, sseTask == nil {
                        startEventStream()
                    }
                }
            }
            // A resync that was skipped (one already running) or failed must not leave the
            // app offline with nothing retrying.
            if connectionHealth != .connected && !isBootstrapping { startAutoReconnectLoop() }
            if connectionHealth == .connected { startTailscaleUpgradeMonitorIfNeeded() }
        } else if hasBootstrapped {
            await resync()
        }
        // A refresh that was already running when the app came back thaws the list itself
        // when it finishes; the timeout covers one that never does.
        if !isResyncing && !isBootstrapping { thawList() }
    }

    public func refreshUsage(force: Bool = true) async {
        let generation = machineSwitchGeneration
        isLoadingUsage = true
        defer {
            if machineSwitchGeneration == generation {
                isLoadingUsage = false
            }
        }
        do {
            if let snapshot = try await client.fetchUsage(force: force) {
                guard machineSwitchGeneration == generation else { return }
                if usage != snapshot {
                    usage = snapshot
                }
            }
        } catch {
            guard machineSwitchGeneration == generation else { return }
            reportError(error)
        }
    }

    private func stopEventStreamKeepReconnectLoop() {
        sseTask?.cancel()
        sseTask = nil
        listFlushTask?.cancel()
        listFlushTask = nil
        listThawTimeoutTask?.cancel()
        listThawTimeoutTask = nil
        listEventInbox.removeAll()
        stagedBootstrap = nil
        listInboxOldestAt = nil
        isListFrozen = false
        prefetchTask?.cancel()
        prefetchTask = nil
        for task in transcriptFallbackTasks.values {
            task.cancel()
        }
        transcriptFallbackTasks.removeAll()
    }

    public func stopEventStream() {
        stopEventStreamKeepReconnectLoop()
        stopAutoReconnectLoop()
        stopTailscaleUpgradeMonitor()
        networkPathDebounceTask?.cancel()
        networkPathDebounceTask = nil
    }

    private func healthDidChange(from old: ConnectionHealth) {
        let source = healthChangeSource
        healthChangeSource = "?"
        switch connectionHealth {
        case .offline:
            stopTailscaleUpgradeMonitor()
            if offlineSince == nil {
                offlineSince = Date()
                offlineConfirmTask?.cancel()
                offlineConfirmTask = Task { [weak self] in
                    try? await Task.sleep(for: ConnectionStatusPill.problemGrace)
                    guard let self, !Task.isCancelled, self.offlineSince != nil else { return }
                    self.isOfflineConfirmed = true
                }
            }
        case .connected, .demo:
            offlineSince = nil
            offlineConfirmTask?.cancel()
            offlineConfirmTask = nil
            if isOfflineConfirmed { isOfflineConfirmed = false }
            autoReconnectAttempt = 0
            lastOfflineErrorWasConnectionRefused = false
        case .connecting:
            break
        }
        clientLog("health \(Self.healthTag(old)) -> \(Self.healthTag(connectionHealth)) [\(source)]")
    }

    private static func healthTag(_ h: ConnectionHealth) -> String {
        switch h {
        case .demo: return "demo"
        case .connecting: return "connecting"
        case .connected: return "connected"
        case .offline(let reason): return "offline(\(reason.prefix(80)))"
        }
    }

    /// One line of connection diagnostics for the host's log (restart.log), at most one a
    /// second; skipped lines are counted into the next one. Only in live mode.
    func clientLog(_ message: String, force: Bool = false) {
        guard connectionMode == .live, !needsPairing else { return }
        // On high-RTT links or while offline/reconnecting, avoid spending precious HTTP slots
        // on non-essential telemetry POSTs unless explicitly forced (e.g. decode failures).
        if !force, (isSlowLink || connectionHealth != .connected) {
            clientLogSuppressed += 1
            return
        }
        let now = Date()
        guard force || now.timeIntervalSince(lastClientLogAt) >= 1 else {
            clientLogSuppressed += 1
            return
        }
        lastClientLogAt = now
        let skipped = clientLogSuppressed
        clientLogSuppressed = 0
        let scene = isSceneActive ? "active" : "bg"
        let line = "\(message) scene=\(scene)\(skipped > 0 ? " (+\(skipped) skipped)" : "")"
        let activeClient = client
        Task.detached { await activeClient.postClientLog(line) }
    }

    /// A reply that did not decode still came from the host, so the host is reachable: report
    /// the error and log it in full, but do not show the machine as Offline.
    private func hostAnsweredBadly(_ error: Error, during op: String) -> Bool {
        guard case SuperHarnessAPIError.decodingError(let detail) = error else { return false }
        clientLog("\(op) decode failed: \(detail)", force: true)
        lastHostFetchOkAt = Date()
        if connectionHealth != .connected {
            healthChangeSource = "\(op)-decode-fail"
            connectionHealth = .connected
        }
        stopAutoReconnectLoop()
        if sseTask == nil { startEventStream() }
        return true
    }

    /// Bounded exponential backoff for offline retries: `base * 2^attempt` capped at 30s
    /// (or `base` if a test specifies a larger base interval).
    nonisolated static func autoReconnectDelayNs(baseIntervalNs: UInt64, attempt: Int) -> UInt64 {
        let clampedAttempt = max(0, min(attempt, 4))
        let multiplier = UInt64(1 << clampedAttempt)
        let cap = max(baseIntervalNs, 30_000_000_000)
        let scaled = baseIntervalNs.multipliedReportingOverflow(by: multiplier)
        if scaled.overflow { return cap }
        return min(scaled.partialValue, cap)
    }

    private func startAutoReconnectLoop() {
        guard connectionMode == .live, isSceneActive, connectionHealth != .connected else { return }
        guard autoReconnectTask == nil else { return }

        let baseInterval = reconnectIntervalNs
        clientLog("reconnect loop start")
        let loopId = UUID()
        autoReconnectLoopId = loopId
        autoReconnectTask = Task { [weak self] in
            defer {
                // Only clear the reference if it is still this loop, not a newer one.
                if let self, self.autoReconnectLoopId == loopId {
                    self.autoReconnectTask = nil
                    self.autoReconnectLoopId = nil
                }
            }
            while !Task.isCancelled {
                guard let self else { break }
                guard self.connectionMode == .live,
                      self.isSceneActive,
                      self.connectionHealth != .connected else {
                    break
                }
                let delay = Self.autoReconnectDelayNs(
                    baseIntervalNs: baseInterval,
                    attempt: self.autoReconnectAttempt
                )
                try? await Task.sleep(nanoseconds: delay)
                guard !Task.isCancelled else { break }
                guard self.connectionMode == .live,
                      self.isSceneActive,
                      self.connectionHealth != .connected else {
                    break
                }
                self.autoReconnectAttempt = min(self.autoReconnectAttempt + 1, 10)
                await self.attemptAutoReconnect(reason: "timer")
                if self.connectionHealth == .connected {
                    break
                }
            }
        }
    }

    private func stopAutoReconnectLoop() {
        autoReconnectTask?.cancel()
        autoReconnectTask = nil
        autoReconnectLoopId = nil
    }

    private func attemptAutoReconnect(
        reason: String = "timer",
        forceTransportRenegotiation: Bool = false
    ) async {
        guard connectionMode == .live, isSceneActive, connectionHealth != .connected,
              !needsInitialTransportNegotiation, !isBootstrapping, !isReconnectingTransport else { return }
        let generation = machineSwitchGeneration

        let listenerHealthy: Bool
        if let proxy = tailcatProxy {
            listenerHealthy = await proxy.isListenerHealthy
            guard machineSwitchGeneration == generation else { return }
        } else {
            listenerHealthy = true
        }

        // On slow networks (plane Wi-Fi / high-RTT DERP), avoid tearing down an existing
        // healthy Tailcat tunnel on a single transient timeout; retry once before rebuilding.
        // Connection refused (-1004), a dead/obsolete local listener, non-timeout errors,
        // network/foreground triggers, or >=2 timeouts ALWAYS re-negotiate transport:
        // probing Tailscale candidates first and recreating the Tailcat listener if needed.
        let shouldRenegotiate = forceTransportRenegotiation
            || lastOfflineErrorWasConnectionRefused
            || !listenerHealthy
            || !lastOfflineErrorWasTimeout
            || consecutiveNetworkTimeouts >= 2
            || activeTransport != .tailcat

        if shouldRenegotiate, !hasInjectedClient,
           let machine = activeMachine, !bearerToken.isEmpty {
            isReconnectingTransport = true
            stopEventStreamKeepReconnectLoop()
            let forceRecreateListener = forceTransportRenegotiation
                || lastOfflineErrorWasConnectionRefused
                || !listenerHealthy
                || (tailcatProxy != nil && (!lastOfflineErrorWasTimeout || consecutiveNetworkTimeouts >= 2))
            _ = await configureLiveTransport(
                for: machine,
                token: bearerToken,
                generation: generation,
                forceRecreateTailcatListener: forceRecreateListener
            )
            guard machineSwitchGeneration == generation else { return }
            isReconnectingTransport = false
        }

        if !hasBootstrapped {
            await bootstrap(quiet: true)
        } else {
            await resync()
        }
        guard machineSwitchGeneration == generation else { return }
        if connectionHealth == .connected, sseTask == nil {
            startEventStream()
        }
    }

    /// Reacts to iOS network path changes (Wi-Fi/Cellular/VPN `utun` transitions):
    /// - Offline: resets backoff and immediately renegotiates transport (preferring Tailscale).
    /// - Connected over Tailcat/LAN: non-disruptively probes Tailscale and promotes if reachable.
    /// - Connected over Tailscale: verifies connectivity via lightweight resync and falls back to
    ///   Tailcat immediately if the Tailscale route dropped.
    public func handleNetworkPathChanged() {
        guard connectionMode == .live, isSceneActive, !needsPairing else { return }
        let generation = machineSwitchGeneration
        networkPathDebounceTask?.cancel()
        networkPathDebounceTask = Task { [weak self] in
            try? await Task.sleep(for: Self.networkPathDebounceDelay)
            guard !Task.isCancelled, let self, self.machineSwitchGeneration == generation else { return }
            await self.handleNetworkPathChangedNow()
        }
    }

    /// Synchronous-entry version of `handleNetworkPathChanged()` (no debounce sleep) for
    /// immediate recovery and deterministic unit tests.
    func handleNetworkPathChangedNow() async {
        guard connectionMode == .live, isSceneActive, !needsPairing,
              !needsInitialTransportNegotiation, !isBootstrapping, !isReconnectingTransport else { return }
        let generation = machineSwitchGeneration
        autoReconnectAttempt = 0

        if case .offline = connectionHealth {
            await attemptAutoReconnect(reason: "network-path", forceTransportRenegotiation: true)
            guard machineSwitchGeneration == generation else { return }
            if connectionHealth == .connected && sseTask == nil {
                startEventStream()
            } else if connectionHealth != .connected {
                startAutoReconnectLoop()
            }
            return
        }

        guard connectionHealth == .connected else { return }

        if activeTransport != .tailscale {
            _ = await probeAndPromoteToTailscaleIfNeeded(reason: "network-path", force: true)
        } else {
            // Confirm Tailscale still works after an interface/VPN change without breaking SSE.
            // If Tailscale just disconnected, resync fails and immediately falls back to Tailcat.
            await resync()
            guard machineSwitchGeneration == generation else { return }
            if case .offline = connectionHealth, !hasInjectedClient {
                await attemptAutoReconnect(reason: "tailscale-drop", forceTransportRenegotiation: true)
                guard machineSwitchGeneration == generation else { return }
                if connectionHealth == .connected && sseTask == nil {
                    startEventStream()
                } else if connectionHealth != .connected {
                    startAutoReconnectLoop()
                }
            }
        }
    }

    public func triggerImmediateReconnectIfOffline() {
        guard connectionMode == .live, isSceneActive,
              case .offline = connectionHealth,
              !needsInitialTransportNegotiation, !isBootstrapping, !isReconnectingTransport else { return }
        Task { [weak self] in
            await self?.handleNetworkPathChangedNow()
        }
    }

    /// Probes the active machine's Tailscale addresses WITHOUT interrupting the existing Tailcat/LAN
    /// stream. Only switches `client`, stops `tailcatProxy`, and restarts SSE when a Tailscale
    /// candidate confirms it reaches the expected host.
    @discardableResult
    func probeAndPromoteToTailscaleIfNeeded(reason: String, force: Bool = false) async -> Bool {
        guard connectionMode == .live,
              isSceneActive,
              !needsPairing,
              !hasInjectedClient,
              activeTransport != .tailscale,
              !isBootstrapping,
              !isReconnectingTransport,
              !isProbingTailscaleUpgrade,
              let machine = activeMachine,
              !bearerToken.isEmpty else {
            return false
        }
        let candidates = tailscaleCandidateURLs(for: machine)
        guard !candidates.isEmpty else { return false }

        let now = Date()
        if !force, now.timeIntervalSince(lastTailscaleProbeAt) < Self.tailscaleProbeMinInterval {
            return false
        }
        lastTailscaleProbeAt = now
        isProbingTailscaleUpgrade = true
        defer { isProbingTailscaleUpgrade = false }

        let generation = machineSwitchGeneration
        let targetMachineId = machine.id
        let token = bearerToken
        let expectedId = machine.id.hasPrefix("legacy-") ? "" : machine.id
        let probeService = transportProbeService ?? HTTPPairingService(infoTimeout: 4.5)

        guard let hit = try? await PairingFlow.firstReachable(
            candidates,
            expectedHostId: expectedId,
            service: probeService
        ) else {
            return false
        }

        guard machineSwitchGeneration == generation,
              activeMachineId == targetMachineId,
              connectionMode == .live,
              activeTransport != .tailscale else {
            return false
        }

        isReconnectingTransport = true
        stopEventStreamKeepReconnectLoop()
        updateActiveMachineTransport(.tailscale, canonicalURL: hit.url.absoluteString)
        client = makeLiveClient(baseURL: hit.url, token: token, transport: .tailscale)
        let oldProxy = tailcatProxy
        tailcatProxy = nil
        if let oldProxy {
            await oldProxy.stop()
        }
        guard machineSwitchGeneration == generation else { return false }
        isReconnectingTransport = false
        stopTailscaleUpgradeMonitor()
        clientLog("promoted transport to tailscale (\(hit.url.host ?? "?")) [\(reason)]", force: true)

        if !hasBootstrapped {
            await bootstrap(quiet: !sessions.isEmpty)
        } else {
            await resync()
            guard machineSwitchGeneration == generation else { return false }
            if connectionHealth == .connected, sseTask == nil {
                startEventStream()
            }
        }
        return activeTransport == .tailscale
    }

    private func startTailscaleUpgradeMonitorIfNeeded() {
        guard connectionMode == .live,
              isSceneActive,
              !needsPairing,
              !hasInjectedClient,
              connectionHealth == .connected,
              activeTransport != .tailscale,
              let machine = activeMachine,
              !tailscaleCandidateURLs(for: machine).isEmpty else {
            stopTailscaleUpgradeMonitor()
            return
        }
        // In unit tests using `liveClientBuilder`, only start the periodic upgrade timer when
        // explicitly configured via `tailscaleUpgradeMonitorIntervalNs`.
        if liveClientBuilder != nil && tailscaleUpgradeMonitorIntervalNs == nil {
            return
        }
        guard tailscaleUpgradeTask == nil else { return }

        let generation = machineSwitchGeneration
        let intervalNs = tailscaleUpgradeMonitorIntervalNs ?? 60_000_000_000
        tailscaleUpgradeTask = Task { [weak self] in
            defer {
                if let self, self.machineSwitchGeneration == generation {
                    self.tailscaleUpgradeTask = nil
                }
            }
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: intervalNs)
                guard !Task.isCancelled, let self,
                      self.machineSwitchGeneration == generation,
                      self.connectionMode == .live,
                      self.isSceneActive,
                      self.connectionHealth == .connected,
                      self.activeTransport != .tailscale else {
                    break
                }
                let promoted = await self.probeAndPromoteToTailscaleIfNeeded(reason: "periodic", force: false)
                if promoted { break }
            }
        }
    }

    private func stopTailscaleUpgradeMonitor() {
        tailscaleUpgradeTask?.cancel()
        tailscaleUpgradeTask = nil
    }

    private func startBackgroundPrefetch() {
        prefetchTask?.cancel()
        let slowLink = isSlowLink
        let candidates = prefetchCandidateSessionIds(limit: slowLink ? 3 : 8)
            .filter { transcriptsBySessionId[$0] == nil }
        guard !candidates.isEmpty else { return }
        let activeClient = client
        let generation = machineSwitchGeneration
        let maxConcurrency = slowLink ? 1 : 3
        prefetchTask = Task(priority: .utility) { [weak self] in
            if slowLink {
                // On high-RTT / congested links, yield the pipe briefly so SSE startup and
                // immediate user thread taps are not starved by background prefetches.
                try? await Task.sleep(for: .milliseconds(2500))
                guard !Task.isCancelled else { return }
            }
            // Prefetch top threads (3 concurrently on fast links, 1 on slow links) so threads
            // are already cached before the user taps them without congesting slow networks.
            var storedAny = false
            await withTaskGroup(of: Bool.self) { group in
                var nextIdx = 0
                let concurrency = min(maxConcurrency, candidates.count)
                for _ in 0..<concurrency {
                    let sid = candidates[nextIdx]
                    nextIdx += 1
                    group.addTask { [weak self] in
                        await Self.prefetchOne(sid: sid, client: activeClient, generation: generation, store: self)
                    }
                }
                while let didStore = await group.next() {
                    if didStore { storedAny = true }
                    guard !Task.isCancelled, nextIdx < candidates.count else { continue }
                    let sid = candidates[nextIdx]
                    nextIdx += 1
                    group.addTask { [weak self] in
                        await Self.prefetchOne(sid: sid, client: activeClient, generation: generation, store: self)
                    }
                }
            }
            if storedAny, !Task.isCancelled {
                await MainActor.run {
                    guard let self, self.machineSwitchGeneration == generation else { return }
                    self.scheduleSnapshotPersist()
                }
            }
        }
    }

    private nonisolated static func prefetchOne(
        sid: String,
        client: any SuperHarnessClientProtocol,
        generation: UInt64,
        store: AppStore?
    ) async -> Bool {
        guard !Task.isCancelled else { return false }
        let shouldSkip = await MainActor.run {
            guard let store, store.machineSwitchGeneration == generation else { return true }
            return store.transcriptsBySessionId[sid] != nil
        }
        if shouldSkip { return false }
        if let result = try? await client.fetchTranscript(sessionId: sid, limit: AppStore.initialTranscriptLimit) {
            // Parse markdown AST off the main thread before delivering to the UI.
            var parsedTexts: [(String, [SHMarkdownBlock])] = []
            for msg in result.messages {
                for block in msg.blocks {
                    if case .text(let text) = block {
                        parsedTexts.append((text, SHMarkdownParser.parse(text)))
                    }
                }
            }
            return await MainActor.run {
                for (text, blocks) in parsedTexts {
                    SHMarkdownCache.storeBlocks(blocks, for: text)
                }
                guard let store,
                      store.machineSwitchGeneration == generation,
                      store.transcriptsBySessionId[sid] == nil else { return false }
                store.transcriptsBySessionId[sid] = result
                if store.transcriptLimitsBySessionId[sid] == nil {
                    store.transcriptLimitsBySessionId[sid] = AppStore.initialTranscriptLimit
                }
                // Keep prefetched threads eligible for the per-machine disk snapshot while
                // letting user-opened threads (appended at the tail) retain priority.
                if !store.recentTranscriptOrder.contains(sid), store.recentTranscriptOrder.count < 10 {
                    store.recentTranscriptOrder.insert(sid, at: 0)
                }
                return true
            }
        }
        return false
    }

    public func prefetchCandidateSessionIds(limit: Int = 8) -> [String] {
        let nonMaster = sessions.filter { !$0.isMaster && !$0.hidden && $0.status != .archived }
        let sorted = nonMaster.sorted { a, b in
            if a.pinnedToTop != b.pinnedToTop { return a.pinnedToTop }
            if a.pinned != b.pinned { return a.pinned }
            return a.updatedAt > b.updatedAt
        }
        return Array(sorted.prefix(limit).map(\.id))
    }

    private func applyBootstrap(_ payload: BootstrapPayload, stageWhileFrozen: Bool = false) {
        if stageWhileFrozen, isListFrozen {
            stagedBootstrap = payload
            return
        }
        lastError = nil
        if let version = payload.protocolVersion, protocolVersion != version {
            protocolVersion = version
        }
        if let seq = payload.seq, lastBootstrapSeq != seq {
            lastBootstrapSeq = seq
        }
        if harnesses != payload.harnesses {
            harnesses = payload.harnesses
        }
        let reconciledSessions = reconcilePendingModelOverrides(on: payload.sessions)
        if sessions != reconciledSessions {
            sessions = reconciledSessions
        }
        if let working = payload.activeWorkingSessionIds {
            let nextWorking = Set(working)
            if hostWorkingSessionIds != nextWorking {
                hostWorkingSessionIds = nextWorking
            }
        }
        if let st = payload.state {
            let hostGroupChanged = settings.sidebarGroupBy != st.settings.sidebarGroupBy
            adoptHostHarnessOrder(st.settings)
            adoptHostPinnedOrder(st.settings)
            if settings != st.settings {
                settings = st.settings
            }
            if hostGroupChanged || (!hasBootstrapped && groupBy != st.settings.sidebarGroupBy) {
                if groupBy != st.settings.sidebarGroupBy {
                    groupBy = st.settings.sidebarGroupBy
                }
            }
            if folders != st.folders {
                folders = st.folders
            }
        }
        if let u = payload.usage, usage != u {
            usage = u
        }
        if let cat = payload.catalog, catalog != cat {
            catalog = cat
        }
        if let requested = pendingInitialSessionId {
            if requested.lowercased() == "first",
               let first = sessions.first(where: { !$0.isMaster }) ?? sessions.first {
                selectedSessionId = first.id
                pendingInitialSessionId = first.id
                detailRoute = .session(first.id)
            } else if let matched = sessions.first(where: { $0.id == requested })
                ?? sessions.first(where: { $0.id.hasPrefix(requested) || $0.nativeId == requested }) {
                selectedSessionId = matched.id
                pendingInitialSessionId = matched.id
                detailRoute = .session(matched.id)
            }
        } else if detailRoute == nil, pendingInitialRoute == nil, selectedSessionId == nil,
                  let first = sessions.first(where: { !$0.isMaster }) ?? sessions.first {
            selectedSessionId = first.id
        }
    }

    private func startEventStream() {
        sseTask?.cancel()
        let activeClient = client
        let mode = connectionMode
        let generation = machineSwitchGeneration
        sseTask = Task { [weak self] in
            let stream = activeClient.eventStream()
            for await event in stream {
                guard !Task.isCancelled, let self, self.machineSwitchGeneration == generation else { break }
                self.handleServerEvent(event, mode: mode)
            }
        }
    }

    // MARK: - Batched session-list updates

    /// Events that can change which rows the session list shows or their order.
    nonisolated static func isListEvent(_ event: SuperHarnessServerEvent) -> Bool {
        switch event {
        case .sessions, .sessionsDelta, .state, .activity: return true
        default: return false
        }
    }

    /// Holds a list event briefly so that events arriving together are applied in one pass.
    /// The host sends them in bursts after the app was away: it replays every list change the
    /// app missed. Applying each one separately made the sections visibly reshuffle through
    /// every intermediate order.
    private func enqueueListEvent(_ event: SuperHarnessServerEvent, mode: ConnectionMode) {
        listEventInbox.append((event, mode))
        if listEventInbox.count > Self.listInboxLimit {
            listEventInbox.removeFirst(listEventInbox.count - Self.listInboxLimit)
        }
        if listInboxOldestAt == nil { listInboxOldestAt = Date() }
        scheduleListFlush()
    }

    private func scheduleListFlush() {
        guard !isListFrozen else { return }
        listFlushTask?.cancel()
        let heldFor = listInboxOldestAt.map { Date().timeIntervalSince($0) } ?? 0
        if heldFor >= Self.listMaxHold {
            flushListUpdates()
            return
        }
        let delay = min(Self.listQuietInterval, Self.listMaxHold - heldFor)
        listFlushTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(delay * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.flushListUpdates()
        }
    }

    /// Applies the staged refresh and every held event in one synchronous pass, which SwiftUI
    /// draws as a single update.
    func flushListUpdates() {
        listFlushTask?.cancel()
        listFlushTask = nil
        listInboxOldestAt = nil
        let bootstrapPayload = stagedBootstrap
        let events = listEventInbox
        stagedBootstrap = nil
        listEventInbox.removeAll(keepingCapacity: true)
        let isHydration = nextListFlushIsHydration
        nextListFlushIsHydration = false
        guard bootstrapPayload != nil || !events.isEmpty else { return }

        let apply = {
            if let bootstrapPayload { self.applyBootstrap(bootstrapPayload) }
            for item in events { self.applyServerEvent(item.event, mode: item.mode) }
        }
        if isHydration {
            // Returning from the background: show the final state without animating to it.
            var transaction = Transaction()
            transaction.disablesAnimations = true
            withTransaction(transaction, apply)
        } else {
            apply()
        }
    }

    private func freezeList() {
        guard !isListFrozen else { return }
        flushListUpdates()
        isListFrozen = true
    }

    private func thawList() {
        listThawTimeoutTask?.cancel()
        listThawTimeoutTask = nil
        guard isListFrozen else { return }
        isListFrozen = false
        nextListFlushIsHydration = true
        // Wait for the stream to go quiet (measured from now) so the replayed events that are
        // still arriving land in the same pass as the refresh.
        listInboxOldestAt = Date()
        scheduleListFlush()
    }

    private func startListThawTimeout() {
        guard isListFrozen else { return }
        listThawTimeoutTask?.cancel()
        listThawTimeoutTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Self.listThawTimeout * 1_000_000_000))
            guard !Task.isCancelled else { return }
            self?.thawList()
        }
    }

    func handleServerEvent(_ event: SuperHarnessServerEvent, mode: ConnectionMode) {
        if Self.isListEvent(event) {
            #if DEBUG
            debugListLog("EVENT \(String(describing: event).prefix(24))")
            #endif
            enqueueListEvent(event, mode: mode)
        } else {
            applyServerEvent(event, mode: mode)
        }
    }

    private func applyServerEvent(_ event: SuperHarnessServerEvent, mode: ConnectionMode) {
        #if DEBUG
        switch event {
        case .connected, .disconnected, .resyncRequired: debugListLog("EVENT \(String(describing: event).prefix(24))")
        default: break
        }
        #endif
        switch event {
        case .connected:
            let recoveringFromOffline: Bool = !hasBootstrapped || {
                if case .offline = connectionHealth { return true }
                return false
            }()
            let nextHealth: ConnectionHealth = mode == .demo ? .demo : .connected
            streamConnectedAt = Date()
            if connectionHealth != nextHealth {
                healthChangeSource = "sse-connected"
                connectionHealth = nextHealth
            } else {
                clientLog("sse connected")
            }
            if lastError != nil {
                lastError = nil
            }
            stopAutoReconnectLoop()
            // Every connect and reconnect: pick up update runs that progressed meanwhile.
            Task { [weak self] in await self?.refreshHarnessUpdateJobs() }
            if recoveringFromOffline && mode == .live {
                Task { [weak self] in
                    guard let self else { return }
                    if !self.hasBootstrapped {
                        await self.bootstrap(quiet: true)
                    } else {
                        await self.resync()
                    }
                }
            } else if let sid = selectedSessionId {
                let activeClient = client
                let activeLimit = transcriptLimit(for: sid)
                Task { await activeClient.watchSession(sessionId: sid, limit: activeLimit) }
            }
        case .disconnected(let reason):
            if mode == .live {
                // The event stream retries on its own. A drop only means the host is unreachable
                // when no fetch has succeeded lately, or the stream keeps dropping right after it
                // connects; otherwise the app stays connected while the stream reconnects.
                let livedSeconds = streamConnectedAt.map { Date().timeIntervalSince($0) } ?? 0
                streamConnectedAt = nil
                quickStreamDrops = livedSeconds < 5 ? quickStreamDrops + 1 : 0
                let isRefused = reason?.localizedCaseInsensitiveContains("Could not connect") == true
                let fetchFresh = lastHostFetchOkAt.map { Date().timeIntervalSince($0) < hostFetchFreshness } ?? false
                let deadLocalLoopback = isRefused && activeTransport == .tailcat && quickStreamDrops >= 2
                if !deadLocalLoopback, connectionHealth == .connected, fetchFresh || quickStreamDrops < 3 {
                    clientLog("sse dropped after \(Int(livedSeconds))s: \(reason ?? "?") (staying connected, drops=\(quickStreamDrops))")
                } else {
                    lastOfflineErrorWasTimeout = false
                    lastOfflineErrorWasConnectionRefused = isRefused
                    healthChangeSource = "sse-disconnected: \(reason ?? "?")"
                    connectionHealth = .offline(reason ?? "Disconnected")
                    startAutoReconnectLoop()
                }
            }
        case .resyncRequired:
            Task { [weak self] in
                await self?.resync()
            }
        case .sessions(let newHarnesses, let newSessions, let workingSessionIds):
            if let newHarnesses, harnesses != newHarnesses {
                harnesses = newHarnesses
            }
            let reconciled = reconcilePendingModelOverrides(on: newSessions)
            if sessions != reconciled {
                sessions = reconciled
            }
            if let workingSessionIds {
                let nextWorking = Set(workingSessionIds)
                if hostWorkingSessionIds != nextWorking {
                    hostWorkingSessionIds = nextWorking
                }
            }
        case .sessionsDelta(let delta):
            applySessionsDelta(delta)
        case .activity(let workingSessionIds):
            let nextWorking = Set(workingSessionIds)
            if hostWorkingSessionIds != nextWorking {
                hostWorkingSessionIds = nextWorking
            }
            clearStaleTranscriptActivity()
        case .transcript(let tr):
            applyTranscriptUpdate(tr)
        case .transcriptDelta(let delta):
            applyTranscriptDelta(delta)
        case .usage(let snapshot):
            if usage != snapshot {
                usage = snapshot
            }
        case .catalog(let incoming):
            if catalog != incoming {
                catalog = incoming
                scheduleSnapshotPersist()
            }
        case .harnessUpdate(let job):
            harnessUpdateJobs[job.harness] = job
        case .state(let state):
            let hostGroupChanged = settings.sidebarGroupBy != state.settings.sidebarGroupBy
            adoptHostHarnessOrder(state.settings)
            adoptHostPinnedOrder(state.settings)
            if settings != state.settings {
                settings = state.settings
            }
            if hostGroupChanged && groupBy != state.settings.sidebarGroupBy {
                groupBy = state.settings.sidebarGroupBy
            }
            // MasterEngine writes masterMessages directly to host state; when Master Orchestrator
            // is open and running, pull the latest transcript so tool calls and text stream live.
            if selectedSessionId == "master:root" && isSessionBusy("master:root") {
                Task { await loadTranscript(for: "master:root") }
            }
            if folders != state.folders {
                folders = state.folders
            }
            scheduleSnapshotPersist()
        case .stream(let ev):
            applyStreamEvent(ev)
        }
    }

    /// Applies a Protocol v2 `sessions_delta` incrementally in place, mutating a local copy and
    /// assigning `sessions` once only when the list actually changed.
    /// Records a user-visible error, ignoring benign cancellations from reconnects or superseded requests.
    // MARK: Errors that belong to one session

    /// A problem with one session, shown in that session's thread instead of the list banner.
    public struct SessionNotice: Equatable, Sendable {
        public var message: String
        /// The raw error, for the details disclosure.
        public var detail: String
    }

    /// The newest problem per session (key: session id, or `newThreadDraftKey` for New Chat).
    public private(set) var sessionNotices: [String: SessionNotice] = [:]

    public func dismissSessionNotice(for sessionId: String) {
        sessionNotices.removeValue(forKey: sessionId)
    }

    /// Records a failed request for one session. The list banner is for failures that concern
    /// the connection as a whole; this is for "that message", "that transcript", "that model".
    func reportSessionError(_ raw: String, sessionId: String) {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        sessionNotices[sessionId] = SessionNotice(message: SHErrorPresentation.friendlyMessage(for: text), detail: text)
    }

    func reportSessionError(_ error: Error, sessionId: String) {
        if error is CancellationError { return }
        if let urlError = error as? URLError, urlError.code == .cancelled { return }
        reportSessionError(error.localizedDescription, sessionId: sessionId)
    }

    func reportError(_ error: Error) {
        if error is CancellationError { return }
        if let urlError = error as? URLError, urlError.code == .cancelled { return }
        if (error as NSError).domain == NSURLErrorDomain, (error as NSError).code == NSURLErrorCancelled { return }
        let message = error.localizedDescription
        let ns = error as NSError
        var parts = ["\(ns.domain) code \(ns.code)"]
        if let url = (ns.userInfo[NSURLErrorFailingURLErrorKey] as? URL)?.absoluteString
            ?? (ns.userInfo[NSURLErrorFailingURLStringErrorKey] as? String) {
            parts.append(url)
        }
        if let underlying = ns.userInfo[NSUnderlyingErrorKey] as? NSError {
            parts.append("underlying: \(underlying.domain) code \(underlying.code)")
        }
        if !(error is URLError), ns.domain != NSURLErrorDomain {
            parts.append(String(describing: error))
        }
        lastErrorTechnicalDetail = (message, parts.joined(separator: "\n"))
        lastError = message
    }

    public func applySessionsDelta(_ delta: SessionsDeltaEnvelope) {
        guard hasBootstrapped || !sessions.isEmpty else {
            if !isBootstrapping {
                Task { [weak self] in await self?.bootstrap() }
            }
            return
        }
        if let newHarnesses = delta.harnesses, harnesses != newHarnesses {
            harnesses = newHarnesses
        }
        if let working = delta.activeWorkingSessionIds {
            let nextWorking = Set(working)
            if hostWorkingSessionIds != nextWorking {
                hostWorkingSessionIds = nextWorking
            }
        }

        let removedSet = Set(delta.removedIds)
        var nextSessions = sessions
        var indexById: [String: Int] = Dictionary(
            uniqueKeysWithValues: nextSessions.enumerated().map { ($0.element.id, $0.offset) }
        )

        if !removedSet.isEmpty {
            for removedId in removedSet {
                if pendingArchivedSessionIds[removedId]?.serverAcknowledged == true {
                    pendingArchivedSessionIds.removeValue(forKey: removedId)
                }
            }
            nextSessions.removeAll { removedSet.contains($0.id) }
            indexById = Dictionary(
                uniqueKeysWithValues: nextSessions.enumerated().map { ($0.element.id, $0.offset) }
            )
        }

        for rawUpsert in delta.upserts {
            let upsert = reconcilePendingModelOverride(on: rawUpsert)
            if let existingIdx = indexById[upsert.id] {
                if nextSessions[existingIdx] != upsert {
                    nextSessions[existingIdx] = upsert
                }
            } else {
                indexById[upsert.id] = nextSessions.count
                nextSessions.append(upsert)
            }
        }

        if let order = delta.order, !order.isEmpty {
            let byId = Dictionary(uniqueKeysWithValues: nextSessions.map { ($0.id, $0) })
            var reordered: [UnifiedSession] = []
            reordered.reserveCapacity(nextSessions.count)
            var seen = Set<String>()
            for id in order {
                if let s = byId[id], seen.insert(id).inserted {
                    reordered.append(s)
                }
            }
            for s in nextSessions where !seen.contains(s.id) {
                reordered.append(s)
            }
            nextSessions = reordered
        }

        if sessions != nextSessions {
            sessions = nextSessions
        }
    }

    /// Live pushes carry a fixed-size tail window. When a new message arrives the oldest one falls
    /// out of that window; dropping it from the UI would shrink content above the reader and make
    /// the transcript jump. Keep already-loaded older messages that precede the incoming window.
    static func mergeSlidingWindow(existing: SessionTranscriptResult?, incoming: SessionTranscriptResult) -> SessionTranscriptResult {
        guard let existing, let firstIncoming = incoming.messages.first,
              let overlapIndex = existing.messages.firstIndex(where: { $0.id == firstIncoming.id }),
              overlapIndex > 0 else {
            return incoming
        }
        var merged = incoming
        merged.messages = Array(existing.messages[..<overlapIndex]) + incoming.messages
        merged.hasMore = existing.hasMore
        return merged
    }

    /// Applies an incremental SSE `transcript_delta` by anchoring on `baseTailId` inside the
    /// locally cached transcript (safe even when the phone has loaded older history above the
    /// host's 20-message SSE tail window). On any baseline mismatch, self-heals with a full fetch.
    @discardableResult
    public func applyTranscriptDelta(
        _ delta: TranscriptDeltaEnvelope,
        selfHealOnMismatch: Bool = true
    ) -> Bool {
        guard let existing = transcriptsBySessionId[delta.sessionId] else {
            SyncMetricsRecorder.shared.recordDeltaFallback()
            if selfHealOnMismatch {
                Task { [weak self] in await self?.loadTranscript(for: delta.sessionId) }
            }
            return false
        }
        if existing.sourceMtimeMs > 0,
           delta.sourceMtimeMs > 0,
           delta.sourceMtimeMs < existing.sourceMtimeMs,
           existing.sourceMtimeMs - delta.sourceMtimeMs < 30_000 {
            return false
        }
        guard !delta.baseTailId.isEmpty,
              let anchorIdx = existing.messages.lastIndex(where: { $0.id == delta.baseTailId }),
              anchorIdx + 1 >= delta.keepCount else {
            SyncMetricsRecorder.shared.recordDeltaFallback()
            if selfHealOnMismatch {
                Task { [weak self] in await self?.loadTranscript(for: delta.sessionId) }
            }
            return false
        }

        let mergedMessages = Array(existing.messages[...anchorIdx]) + delta.appendMessages
        // Preserve existing.hasMore when the phone holds older history before the host's SSE window.
        let mergedHasMore = (anchorIdx + 1 > delta.keepCount) ? existing.hasMore : delta.hasMore
        let stitched = SessionTranscriptResult(
            sessionId: delta.sessionId,
            messages: mergedMessages,
            totalCount: max(delta.totalCount, mergedMessages.count),
            hasMore: mergedHasMore,
            sourceMtimeMs: delta.sourceMtimeMs,
            liveActivity: delta.liveActivity,
            stats: delta.stats ?? existing.stats
        )
        SyncMetricsRecorder.shared.recordDeltaApplied()
        return applyTranscriptUpdate(stitched)
    }

    /// Deduplicates unchanged transcript pushes (e.g. idle WAL heartbeats) so SwiftUI avoids needless re-renders.
    @discardableResult
    public func applyTranscriptUpdate(_ tr: SessionTranscriptResult) -> Bool {
        let previousAssistantId = transcriptsBySessionId[tr.sessionId]?.messages.last(where: { $0.role == .assistant })?.id
        reconcilePendingOutgoing(for: tr.sessionId, transcript: tr)
        reconcileOptimisticQueued(for: tr.sessionId, transcript: tr)
        if let isWorking = tr.liveActivity?.isWorking {
            if isWorking {
                lastWorkingTranscriptAt[tr.sessionId] = Date()
                if !hostWorkingSessionIds.contains(tr.sessionId) {
                    hostWorkingSessionIds.insert(tr.sessionId)
                }
            } else if hostWorkingSessionIds.contains(tr.sessionId) {
                // Never let a stale pre-turn idle poll wipe working state before a newly
                // dispatched steer message has even appeared in the persisted transcript.
                let hasUnreconciledSteer = pendingOutgoingBySessionId[tr.sessionId]?.contains(where: {
                    $0.mode == .steer && ($0.state == .sending || $0.state == .sent)
                }) == true
                if !hasUnreconciledSteer {
                    hostWorkingSessionIds.remove(tr.sessionId)
                }
            }
        }
        if let existing = transcriptsBySessionId[tr.sessionId] {
            if existing.isEquivalentUpdate(to: tr) {
                return false
            }
            // Never let a stale out-of-order HTTP fetch regress the transcript backwards and hide a turn.
            if existing.sourceMtimeMs > 0,
               tr.sourceMtimeMs > 0,
               tr.sourceMtimeMs < existing.sourceMtimeMs,
               existing.sourceMtimeMs - tr.sourceMtimeMs < 30_000,
               tr.messages.count < existing.messages.count {
                return false
            }
        }
        transcriptRevisionBySessionId[tr.sessionId, default: 0] += 1
        transcriptFallbackTasks[tr.sessionId]?.cancel()
        transcriptFallbackTasks.removeValue(forKey: tr.sessionId)
        transcriptsBySessionId[tr.sessionId] = Self.mergeSlidingWindow(
            existing: transcriptsBySessionId[tr.sessionId],
            incoming: tr
        )
        if let newestAssistant = tr.messages.last(where: { $0.role == .assistant }),
           newestAssistant.id != previousAssistantId,
           !newestAssistant.blocks.isEmpty {
            PerfLogger.markFirstAssistantContentIfNeeded(sessionId: tr.sessionId)
        }
        if tr.liveActivity?.isWorking == false {
            clearStreamingState(for: tr.sessionId)
        }
        recentTranscriptOrder.removeAll { $0 == tr.sessionId }
        recentTranscriptOrder.append(tr.sessionId)
        if recentTranscriptOrder.count > 12 {
            recentTranscriptOrder.removeFirst(recentTranscriptOrder.count - 12)
        }
        scheduleSnapshotPersist()
        return true
    }

    private func clearStreamingState(for sessionId: String) {
        streamingMessagesBySessionId.removeValue(forKey: sessionId)
        streamBaselineBySessionId.removeValue(forKey: sessionId)
        streamingBlocksBySessionId.removeValue(forKey: sessionId)
        streamingTextBySessionId.removeValue(forKey: sessionId)
        streamingItemIdBySessionId.removeValue(forKey: sessionId)
    }

    /// Ends the current paragraph of streamed text, if there is one and it is not ended yet.
    nonisolated public static func endingStreamParagraph(_ text: String) -> String {
        guard !text.isEmpty, !text.hasSuffix("\n\n") else { return text }
        return text + "\n\n"
    }

    public static func captureStreamTurnBaseline(messages: [UnifiedMessage]) -> StreamTurnBaseline {
        var lastAssistantId: String? = nil
        var lastAssistantBlockCount = 0
        for m in messages where m.role == .assistant {
            lastAssistantId = m.id
            lastAssistantBlockCount = m.blocks.count
        }
        return StreamTurnBaseline(
            lastAssistantId: lastAssistantId,
            lastAssistantBlockCount: lastAssistantBlockCount
        )
    }

    /// Mirrors Desktop's `resolveVisibleStreamingOverlay` in `src/renderer/utils/transcriptCache.ts`:
    /// prevents live SSE stream previews from duplicating persisted assistant messages that LiveSync
    /// has already pushed for the active turn.
    public static func resolveVisibleStreamingOverlay(
        messages: [UnifiedMessage],
        baseline: StreamTurnBaseline?,
        streamingBlocks: [UnifiedBlock],
        streamingText: String
    ) -> VisibleStreamingOverlay {
        // A steer can insert a user message midway through a native turn. The stream still
        // contains the earlier assistant content, so reconcile all assistant blocks since the
        // stream baseline, including those before the steer.
        let activeBlocks: [UnifiedBlock] = {
            guard let baseline else {
                return messages.last?.role == .assistant ? messages.last?.blocks ?? [] : []
            }
            let baselineIndex = baseline.lastAssistantId.flatMap { id in messages.firstIndex { $0.id == id } }
            return messages.enumerated().flatMap { index, message -> [UnifiedBlock] in
                guard message.role == .assistant, index >= (baselineIndex ?? 0) else { return [] }
                if index == baselineIndex { return Array(message.blocks.dropFirst(baseline.lastAssistantBlockCount)) }
                return message.blocks
            }
        }()

        if activeBlocks.isEmpty {
            return VisibleStreamingOverlay(
                showBlocks: streamingBlocks,
                showText: streamingText.trimmingCharacters(in: .whitespacesAndNewlines),
                showsWholeTurn: true
            )
        }

        func normalizeWs(_ s: String) -> String {
            s.components(separatedBy: .whitespacesAndNewlines)
                .filter { !$0.isEmpty }
                .joined(separator: " ")
        }

        let persistedText = activeBlocks.compactMap { block -> String? in
            if case .text(let t) = block { return t }
            return nil
        }.joined(separator: "\n\n")
        let persistedNorm = normalizeWs(persistedText)

        let trimmedStream = streamingText.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmedStream.isEmpty {
            return VisibleStreamingOverlay(showBlocks: [], showText: "")
        }

        // Split on paragraph breaks (2+ newlines) and drop any chunk already persisted.
        let rawChunks = trimmedStream.replacingOccurrences(of: "\r\n", with: "\n")
            .components(separatedBy: "\n\n")
        var matchedThrough = persistedNorm.startIndex
        let remainingChunks = rawChunks
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { chunk in
                guard !chunk.isEmpty else { return false }
                let norm = normalizeWs(chunk)
                guard !norm.isEmpty else { return false }
                guard let match = persistedNorm.range(of: norm, range: matchedThrough..<persistedNorm.endIndex) else { return true }
                matchedThrough = match.upperBound
                return false
            }

        return VisibleStreamingOverlay(
            showBlocks: [],
            showText: remainingChunks.joined(separator: "\n\n")
        )
    }

    public func applyStreamEvent(_ ev: StreamEvent) {
        switch ev.kind {
        case .start:
            if !hostWorkingSessionIds.contains(ev.sessionId) {
                hostWorkingSessionIds.insert(ev.sessionId)
            }
            let persisted = transcriptsBySessionId[ev.sessionId]?.messages ?? []
            streamBaselineBySessionId[ev.sessionId] = Self.captureStreamTurnBaseline(messages: persisted)
            streamingBlocksBySessionId[ev.sessionId] = []
            streamingTextBySessionId[ev.sessionId] = ""
            streamingItemIdBySessionId.removeValue(forKey: ev.sessionId)
            // A new turn is running: an earlier problem in this session is no longer current.
            sessionNotices.removeValue(forKey: ev.sessionId)
            streamingMessagesBySessionId[ev.sessionId] = UnifiedMessage(
                id: "stream-\(ev.runId)",
                role: .assistant,
                timestamp: Date().timeIntervalSince1970 * 1000.0,
                blocks: [],
                streaming: true
            )
        case .block:
            guard let block = ev.block else { return }
            PerfLogger.markFirstAssistantContentIfNeeded(sessionId: ev.sessionId)
            if streamBaselineBySessionId[ev.sessionId] == nil {
                let persisted = transcriptsBySessionId[ev.sessionId]?.messages ?? []
                streamBaselineBySessionId[ev.sessionId] = Self.captureStreamTurnBaseline(messages: persisted)
            }
            if streamingMessagesBySessionId[ev.sessionId] == nil {
                streamingMessagesBySessionId[ev.sessionId] = UnifiedMessage(
                    id: "stream-\(ev.runId)",
                    role: .assistant,
                    timestamp: Date().timeIntervalSince1970 * 1000.0,
                    blocks: [],
                    streaming: true
                )
            }
            if case .text(let text) = block {
                let existing = streamingTextBySessionId[ev.sessionId] ?? ""
                streamingTextBySessionId[ev.sessionId] = existing.isEmpty ? text : "\(existing)\n\n\(text)"
            } else {
                var blocks = streamingBlocksBySessionId[ev.sessionId] ?? []
                blocks.append(block)
                streamingBlocksBySessionId[ev.sessionId] = blocks
                // A step ends the text before it. Mark that in the running text, or the next
                // text's first words would be glued to this one's last ("…yet.ADU EAP is…")
                // and the two could no longer be matched against the saved transcript.
                streamingTextBySessionId[ev.sessionId] = Self.endingStreamParagraph(streamingTextBySessionId[ev.sessionId] ?? "")
            }
            if var msg = streamingMessagesBySessionId[ev.sessionId] {
                msg.blocks.append(block)
                streamingMessagesBySessionId[ev.sessionId] = msg
            }
        case .delta:
            guard let chunk = ev.text else { return }
            if !chunk.isEmpty {
                PerfLogger.markFirstAssistantContentIfNeeded(sessionId: ev.sessionId)
            }
            if streamBaselineBySessionId[ev.sessionId] == nil {
                let persisted = transcriptsBySessionId[ev.sessionId]?.messages ?? []
                streamBaselineBySessionId[ev.sessionId] = Self.captureStreamTurnBaseline(messages: persisted)
            }
            // Two text items can follow each other with no step between them. A delta whose
            // item id differs from the previous delta's starts a new paragraph.
            let startsNewItem: Bool = {
                guard let itemId = ev.itemId, let previous = streamingItemIdBySessionId[ev.sessionId] else { return false }
                return itemId != previous
            }()
            if let itemId = ev.itemId { streamingItemIdBySessionId[ev.sessionId] = itemId }
            var existingText = streamingTextBySessionId[ev.sessionId] ?? ""
            if startsNewItem { existingText = Self.endingStreamParagraph(existingText) }
            streamingTextBySessionId[ev.sessionId] = existingText + chunk
            var msg = streamingMessagesBySessionId[ev.sessionId] ?? UnifiedMessage(
                id: "stream-\(ev.runId)",
                role: .assistant,
                timestamp: Date().timeIntervalSince1970 * 1000.0,
                blocks: [],
                streaming: true
            )
            if !startsNewItem, case .text(let existing) = msg.blocks.last {
                msg.blocks[msg.blocks.count - 1] = .text(text: existing + chunk)
            } else {
                msg.blocks.append(.text(text: chunk))
            }
            streamingMessagesBySessionId[ev.sessionId] = msg
        case .done:
            clearStreamingState(for: ev.sessionId)
            hostWorkingSessionIds.remove(ev.sessionId)
            Task { await loadTranscript(for: ev.sessionId) }
        case .error:
            clearStreamingState(for: ev.sessionId)
            hostWorkingSessionIds.remove(ev.sessionId)
            if let err = ev.error {
                // The harness failed inside this session: say so in its thread.
                reportSessionError(err, sessionId: ev.sessionId)
            }
        }
    }

    // MARK: - Computed Session Projections

    public var masterSession: UnifiedSession? {
        sessions.first(where: { $0.isMaster })
    }

    public var activeSession: UnifiedSession? {
        guard let sid = selectedSessionId else { return nil }
        return sessions.first(where: { $0.id == sid })
    }

    /// Visible child subagent threads grouped by `parentSessionId`, busy first then most recent.
    public var childSessionsByParentId: [String: [UnifiedSession]] {
        var map: [String: [UnifiedSession]] = [:]
        for s in sessions {
            guard !s.isMaster, s.isSubagent, let parentId = s.parentSessionId, !parentId.isEmpty else {
                continue
            }
            if !showHidden && s.hidden { continue }
            if !showArchived && s.status == .archived { continue }
            map[parentId, default: []].append(s)
        }
        for key in map.keys {
            map[key]?.sort { a, b in
                if a.createdAt != b.createdAt { return a.createdAt < b.createdAt }
                return a.id < b.id
            }
        }
        return map
    }

    public func childSessions(for parentId: String) -> [UnifiedSession] {
        childSessionsByParentId[parentId] ?? []
    }

    public func setChildThreadsExpanded(_ expanded: Bool, for parentId: String) {
        childExpandedOverrides[parentId] = expanded
    }

    /// Resolves whether a parent thread's child subagent rows should be expanded.
    /// Explicit user collapse/expand overrides are preserved across navigation; search
    /// temporarily reveals matching child threads without overwriting the stored preference.
    public func shouldExpandChildThreads(
        for parentId: String,
        children: [UnifiedSession]? = nil
    ) -> Bool {
        let kids = children ?? childSessions(for: parentId)
        guard !kids.isEmpty else { return false }
        if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        if let override = childExpandedOverrides[parentId] {
            return override
        }
        if let selected = selectedSessionId, kids.contains(where: { $0.id == selected }) {
            return true
        }
        if kids.contains(where: { isSessionBusy($0.id) || $0.isUnread }) {
            return true
        }
        return kids.count <= 3
    }

    public func parentSession(for session: UnifiedSession) -> UnifiedSession? {
        guard let parentId = session.parentSessionId, !parentId.isEmpty else { return nil }
        return sessions.first(where: { $0.id == parentId })
    }

    /// Non-master sessions filtered by visibility, harness, and search query — before
    /// partitioning per section by `activityWindowFilter`.
    private var baseFilteredNonMasterSessions: [UnifiedSession] {
        let q = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        let childrenMap = q.isEmpty ? [:] : childSessionsByParentId
        return sessions.filter { s in
            if s.isMaster { return false }
            if s.isSubagent { return false }
            if !showHidden && s.hidden { return false }
            if !showArchived && s.status == .archived { return false }
            if let filter = selectedHarnessFilter, s.harness.harnessGroup != filter {
                return false
            }
            if !q.isEmpty {
                let hitIds = searchHitsBySessionId
                let selfMatches = hitIds[s.id] != nil || SessionRowFormatting.matches(s, query: q)
                let childMatches = (childrenMap[s.id] ?? []).contains {
                    hitIds[$0.id] != nil || SessionRowFormatting.matches($0, query: q)
                }
                if !selfMatches && !childMatches { return false }
            }
            return true
        }
    }

    private func scheduleFullTextSearch() {
        searchTask?.cancel()
        searchRequestSeq &+= 1
        let seq = searchRequestSeq
        let trimmed = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            if !searchHitsBySessionId.isEmpty { searchHitsBySessionId = [:] }
            isSearchingFullText = false
            return
        }
        isSearchingFullText = true
        searchTask = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: 100_000_000)
            guard let self, !Task.isCancelled, self.searchRequestSeq == seq else { return }
            do {
                let res = try await self.client.searchSessions(query: trimmed, harness: nil, limit: 150)
                guard !Task.isCancelled, self.searchRequestSeq == seq else { return }
                var map: [String: SessionSearchHit] = [:]
                map.reserveCapacity(res.hits.count)
                for hit in res.hits {
                    map[hit.sessionId] = hit
                }
                self.searchHitsBySessionId = map
                self.isSearchingFullText = res.indexing
                if res.indexing {
                    try? await Task.sleep(nanoseconds: 800_000_000)
                    guard !Task.isCancelled, self.searchRequestSeq == seq else { return }
                    let retry = try? await self.client.searchSessions(query: trimmed, harness: nil, limit: 150)
                    guard let retry, !Task.isCancelled, self.searchRequestSeq == seq else { return }
                    var retryMap: [String: SessionSearchHit] = [:]
                    for hit in retry.hits { retryMap[hit.sessionId] = hit }
                    self.searchHitsBySessionId = retryMap
                    self.isSearchingFullText = retry.indexing
                }
            } catch {
                if self.searchRequestSeq == seq {
                    self.isSearchingFullText = false
                }
            }
        }
    }

    public var filteredNonMasterSessions: [UnifiedSession] {
        if !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return baseFilteredNonMasterSessions
        }
        guard activityWindowFilter != .anyTime else { return baseFilteredNonMasterSessions }
        let childrenMap = childSessionsByParentId
        let nowMs = Date().timeIntervalSince1970 * 1000
        return baseFilteredNonMasterSessions.filter { s in
            activityWindowFilter.matches(s, children: childrenMap[s.id] ?? [], nowMs: nowMs)
        }
    }

    /// The pinned chats on screen, in the shared pinned order. Pins the order does not list
    /// follow, most recently updated first.
    public var pinnedToTopSessions: [UnifiedSession] {
        // While searching, pinned chats rank in the results list with everything else.
        if isSearchActive { return [] }
        let pinned = filteredNonMasterSessions
            .filter(\.pinnedToTop)
            .sorted { $0.updatedAt > $1.updatedAt }
        let byId = Dictionary(pinned.map { ($0.id, $0) }, uniquingKeysWith: { first, _ in first })
        return PinnedOrder.arranged(pinned.map(\.id), by: pinnedOrder).compactMap { byId[$0] }
    }

    /// Every pinned chat's id in display order, including pins a filter or search hides.
    private var allPinnedIdsArranged: [String] {
        let ids = sessions
            .filter { $0.pinnedToTop && !$0.isMaster }
            .sorted { $0.updatedAt > $1.updatedAt }
            .map(\.id)
        return PinnedOrder.arranged(ids, by: pinnedOrder)
    }

    /// Takes the host's pinned order when it sends one, unless a local change is still on its way there.
    private func adoptHostPinnedOrder(_ hostSettings: SuperHarnessSettings) {
        guard pinnedOrderSyncTask == nil, let next = hostSettings.pinnedOrder, next != pinnedOrder else { return }
        pinnedOrder = next
        defaults.set(next, forKey: StorageKey.pinnedOrder)
    }

    /// Saves the order on the phone at once and sends it to the host shortly after the last change.
    private func commitPinnedOrder(_ next: [String]) {
        guard next != pinnedOrder else { return }
        pinnedOrder = next
        defaults.set(next, forKey: StorageKey.pinnedOrder)
        settings.pinnedOrder = next
        pinnedOrderSyncTask?.cancel()
        pinnedOrderSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 700_000_000)
            guard !Task.isCancelled, let self else { return }
            _ = try? await self.client.updateSettings(pinnedOrder: next)
            if !Task.isCancelled { self.pinnedOrderSyncTask = nil }
        }
    }

    /// A pinned row was dragged to a new position among the pinned rows on screen.
    public func movePinned(fromOffsets: IndexSet, toOffset: Int) {
        let visible = pinnedToTopSessions.map(\.id)
        commitPinnedOrder(PinnedOrder.afterMove(full: allPinnedIdsArranged, visible: visible, fromOffsets: fromOffsets, toOffset: toOffset))
    }

    /// A chat was dropped into the pinned area at `visibleIndex`: pin it if it is not pinned
    /// yet, and place it there.
    public func pinSession(_ sessionId: String, atVisibleIndex visibleIndex: Int) async {
        guard let session = sessions.first(where: { $0.id == sessionId }), !session.isMaster else { return }
        let visible = pinnedToTopSessions.map(\.id)
        var full = allPinnedIdsArranged
        if !full.contains(sessionId) { full.append(sessionId) }
        let next = PinnedOrder.afterInsert(sessionId, atVisibleIndex: visibleIndex, full: full, visible: visible)
        // Set the order first so the row appears where it was dropped as soon as it is pinned.
        commitPinnedOrder(next)
        if !session.pinnedToTop {
            await togglePinToTop(session)
        }
    }

    /// Extracts the username when a path points directly at a user's home directory
    /// (`/home/<user>`, `/Users/<user>`, `C:\Users\<user>`), or nil for subdirectories / other paths.
    static func homeUsername(fromPath rawPath: String?) -> String? {
        guard let rawPath else { return nil }
        let trimmed = rawPath.trimmingCharacters(in: .whitespacesAndNewlines)
            .replacingOccurrences(of: "\\", with: "/")
            .trimmingCharacters(in: CharacterSet(charactersIn: "/"))
        let parts = trimmed.split(separator: "/").map(String.init)
        if parts.count == 2 && (parts[0] == "home" || parts[0] == "Users") {
            return parts[1].isEmpty ? nil : parts[1]
        }
        if parts.count == 3 && parts[0].hasSuffix(":") && parts[1].lowercased() == "users" {
            return parts[2].isEmpty ? nil : parts[2]
        }
        return nil
    }

    static func isHomeProjectLabel(
        _ label: String,
        cwd: String?,
        knownHomeUsernames: Set<String> = []
    ) -> Bool {
        let trimmed = label.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return false }
        let lower = trimmed.lowercased()
        if lower == "home (~)" || lower == "~ (home)" || lower == "~" || lower == "home" {
            return true
        }
        if let cwdUser = homeUsername(fromPath: cwd)?.lowercased(), lower == cwdUser {
            return true
        }
        if knownHomeUsernames.contains(lower) {
            return true
        }
        return false
    }

    private func knownHomeUsernames(for sessions: [UnifiedSession]) -> Set<String> {
        var names: Set<String> = []
        if let u = Self.homeUsername(fromPath: settings.defaultNewSessionCwd)?.lowercased() {
            names.insert(u)
        }
        for s in sessions {
            if let u = Self.homeUsername(fromPath: s.cwd)?.lowercased() {
                names.insert(u)
            }
        }
        for p in catalog?.projects ?? [] {
            if let u = Self.homeUsername(fromPath: p.path)?.lowercased() {
                names.insert(u)
            }
        }
        return names
    }

    private static func resolvedProjectSectionLabel(
        for session: UnifiedSession,
        knownHomeUsernames: Set<String> = []
    ) -> String {
        if let sec = session.nativeSection?.trimmingCharacters(in: .whitespacesAndNewlines),
           !sec.isEmpty, sec != "Ungrouped" {
            if isHomeProjectLabel(sec, cwd: session.cwd, knownHomeUsernames: knownHomeUsernames) {
                return "Home (~)"
            }
            return sec
        }
        let proj = session.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        let lower = proj.lowercased()
        let redundantHarnessNames: Set<String> = ["antigravity", "codex", "claude", "muse", "pi", "opencode", "grok", "master", "super harness", ""]
        if !redundantHarnessNames.contains(lower) {
            if isHomeProjectLabel(proj, cwd: session.cwd, knownHomeUsernames: knownHomeUsernames) {
                return "Home (~)"
            }
            return proj
        }
        return "Ungrouped"
    }

    /// Folds case, spaces and underscores so "BlueBubbles Native" and "bluebubbles_native" match "bluebubbles-native".
    static func normalizedProjectKey(_ name: String) -> String {
        let lowered = name.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        if lowered == "home (~)" || lowered == "~ (home)" || lowered == "~" || lowered == "home" {
            return "home"
        }
        // Single-pass character fold (avoids compiling/running two NSRegularExpressions per session).
        var out = ""
        out.reserveCapacity(lowered.count)
        var prevDash = false
        for ch in lowered {
            if ch == "-" || ch == "_" || ch.isWhitespace {
                if !prevDash {
                    out.append("-")
                    prevDash = true
                }
            } else {
                out.append(ch)
                prevDash = false
            }
        }
        return out
    }

    private func buildNativeSections(for group: HarnessGroup, items: [UnifiedSession], isAllView: Bool) -> [SessionListSection] {
        var result: [SessionListSection] = []
        let nativePinned = items.filter(\.pinned).sorted { $0.updatedAt > $1.updatedAt }
        let unpinned = items.filter { !$0.pinned }

        if !nativePinned.isEmpty {
            result.append(
                SessionListSection(
                    id: "native-\(group.rawValue)-pinned",
                    title: isAllView ? group.title : "Pinned",
                    harnessGroup: group,
                    isProjectOrSectionGroup: false,
                    isHeadless: !isAllView,
                    sessions: nativePinned
                )
            )
        }

        let homeUsers = knownHomeUsernames(for: unpinned)
        let dict = Dictionary(grouping: unpinned) { Self.resolvedProjectSectionLabel(for: $0, knownHomeUsernames: homeUsers) }
        let orderedKeys = dict.keys.sorted { lhs, rhs in
            let lUngrouped = lhs == "Ungrouped"
            let rUngrouped = rhs == "Ungrouped"
            if lUngrouped != rUngrouped { return !lUngrouped }
            let lOrder = dict[lhs]?.compactMap(\.nativeSectionOrder).min() ?? 500
            let rOrder = dict[rhs]?.compactMap(\.nativeSectionOrder).min() ?? 500
            if lOrder != rOrder { return lOrder < rOrder }
            let lTime = dict[lhs]?.map(\.updatedAt).max() ?? 0
            let rTime = dict[rhs]?.map(\.updatedAt).max() ?? 0
            if lTime != rTime { return lTime > rTime }
            return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
        }

        for key in orderedKeys {
            let sectionItems = (dict[key] ?? []).sorted { $0.updatedAt > $1.updatedAt }
            guard !sectionItems.isEmpty else { continue }
            let isProjectGroup = key != "Ungrouped"
            let displayTitle: String
            if isProjectGroup {
                displayTitle = key
            } else {
                displayTitle = isAllView ? group.title : "Conversations"
            }
            result.append(
                SessionListSection(
                    id: "native-\(group.rawValue)-\(key)",
                    title: displayTitle,
                    harnessGroup: group,
                    isProjectOrSectionGroup: isProjectGroup,
                    projectPath: isProjectGroup ? resolvedProjectPath(for: sectionItems) : nil,
                    sessions: sectionItems
                )
            )
        }
        return result
    }

    private func resolvedProjectPath(for items: [UnifiedSession]) -> String? {
        let catalogPaths = Set((catalog?.projects ?? []).map(\.path))
        if !catalogPaths.isEmpty {
            for s in items {
                let cwd = s.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
                if !cwd.isEmpty && catalogPaths.contains(cwd) {
                    return cwd
                }
            }
        }
        for s in items {
            let cwd = s.cwd.trimmingCharacters(in: .whitespacesAndNewlines)
            if !cwd.isEmpty {
                return cwd
            }
        }
        return nil
    }

    private var isSearchActive: Bool {
        !searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    }

    /// Search results in the host's relevance order (title matches first, whole words above
    /// partial ones). A parent ranks by its best-matching child thread; chats only the local
    /// text filter kept come last, newest first.
    static func rankedSearchResults(
        _ sessions: [UnifiedSession],
        hits: [String: SessionSearchHit],
        children: [String: [UnifiedSession]]
    ) -> [UnifiedSession] {
        func score(_ s: UnifiedSession) -> Double {
            var best = hits[s.id]?.score ?? -1
            for c in children[s.id] ?? [] {
                if let cs = hits[c.id]?.score, cs > best { best = cs }
            }
            return best
        }
        return sessions
            .map { ($0, score($0)) }
            .sorted { a, b in
                if a.1 != b.1 { return a.1 > b.1 }
                return a.0.updatedAt > b.0.updatedAt
            }
            .map(\.0)
    }

    public var groupedSections: [SessionListSection] {
        if isSearchActive {
            let ranked = Self.rankedSearchResults(
                baseFilteredNonMasterSessions,
                hits: searchHitsBySessionId,
                children: childSessionsByParentId
            )
            return ranked.isEmpty
                ? []
                : [SessionListSection(id: "search-results", title: "Results", isHeadless: true, sessions: ranked)]
        }
        let regular = baseFilteredNonMasterSessions.filter { !$0.pinnedToTop }
        let sorted = regular.sorted { a, b in
            if a.pinned != b.pinned { return a.pinned }
            return a.updatedAt > b.updatedAt
        }

        let rawSections: [SessionListSection]
        switch groupBy {
        case .recent:
            rawSections = sorted.isEmpty ? [] : [SessionListSection(id: "recent", title: "Recent", sessions: sorted)]

        case .harness:
            rawSections = harnessOrder.compactMap { group in
                let items = sorted.filter { $0.harness.harnessGroup == group }
                guard !items.isEmpty else { return nil }
                return SessionListSection(
                    id: "harness-\(group.rawValue)",
                    title: group.title,
                    harnessGroup: group,
                    sessions: items
                )
            }

        case .project:
            // Same-named sections from every harness (and a matching folder project) coalesce into one group,
            // keyed like the desktop's normalizeProjectKey. Home-directory aliases (`Home (~)`, `~`, and the
            // home directory's username) coalesce into a single `Home (~)` group.
            let homeUsers = knownHomeUsernames(for: sorted)
            let dict = Dictionary(grouping: sorted) {
                Self.normalizedProjectKey(Self.resolvedProjectSectionLabel(for: $0, knownHomeUsernames: homeUsers))
            }
            var labels: [String: String] = [:]
            for (key, items) in dict {
                if key == "home" {
                    labels[key] = "Home (~)"
                    continue
                }
                let fromSection = items.first { s in
                    guard let sec = s.nativeSection?.trimmingCharacters(in: .whitespacesAndNewlines) else { return false }
                    return !sec.isEmpty && sec != "Ungrouped"
                }
                labels[key] = Self.resolvedProjectSectionLabel(for: fromSection ?? items[0], knownHomeUsernames: homeUsers)
            }
            let ungroupedKey = Self.normalizedProjectKey("Ungrouped")
            let orderedKeys = dict.keys.sorted { lhs, rhs in
                let lUngrouped = lhs == ungroupedKey
                let rUngrouped = rhs == ungroupedKey
                if lUngrouped != rUngrouped { return !lUngrouped }
                let lTime = dict[lhs]?.map(\.updatedAt).max() ?? 0
                let rTime = dict[rhs]?.map(\.updatedAt).max() ?? 0
                if lTime != rTime { return lTime > rTime }
                return lhs.localizedCaseInsensitiveCompare(rhs) == .orderedAscending
            }
            rawSections = orderedKeys.map { key in
                let items = (dict[key] ?? []).sorted { a, b in
                    if a.pinned != b.pinned { return a.pinned }
                    return a.updatedAt > b.updatedAt
                }
                let name = labels[key] ?? key
                let isProject = key != ungroupedKey
                return SessionListSection(
                    id: "project-\(key)",
                    title: isProject ? name : "Conversations",
                    isProjectOrSectionGroup: isProject,
                    projectPath: isProject ? resolvedProjectPath(for: items) : nil,
                    sessions: items
                )
            }

        case .folders:
            var result: [SessionListSection] = []
            let orderedFolders = folders.sorted { $0.order < $1.order }
            let validFolderIds = Set(orderedFolders.map(\.id))
            let showEmptyFolders = searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && selectedHarnessFilter == nil
            for folder in orderedFolders {
                let items = sorted.filter { $0.folderId == folder.id }
                if !items.isEmpty || showEmptyFolders {
                    result.append(
                        SessionListSection(
                            id: "folder-\(folder.id)",
                            title: folder.name,
                            accentHex: folder.color,
                            folderId: folder.id,
                            sessions: items
                        )
                    )
                }
            }
            let unfiled = sorted.filter { s in
                guard let fid = s.folderId else { return true }
                return !validFolderIds.contains(fid)
            }
            if !unfiled.isEmpty {
                result.append(SessionListSection(id: "folder-unfiled", title: "Unfiled", sessions: unfiled))
            }
            rawSections = result

        case .native:
            if let harnessFilter = selectedHarnessFilter {
                rawSections = buildNativeSections(for: harnessFilter, items: regular, isAllView: false)
            } else {
                rawSections = harnessOrder.flatMap { group -> [SessionListSection] in
                    let items = regular.filter { $0.harness.harnessGroup == group }
                    guard !items.isEmpty else { return [] }
                    return buildNativeSections(for: group, items: items, isAllView: true)
                }
            }
        }

        return partitionSectionsByActivityWindow(rawSections)
    }

    /// Splits each section's sessions into recent (`sessions`) and hidden older (`olderSessions`)
    /// when `activityWindowFilter != .anyTime`. Completely stale sections stay hidden unless
    /// every non-headless section in the view would otherwise have zero recent sessions.
    public func partitionSectionsByActivityWindow(
        _ sections: [SessionListSection],
        nowMs: Double = Date().timeIntervalSince1970 * 1000
    ) -> [SessionListSection] {
        guard activityWindowFilter != .anyTime else { return sections }
        let childrenMap = childSessionsByParentId
        let showEmptyFolders =
            groupBy == .folders &&
            searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty &&
            selectedHarnessFilter == nil

        let split: [SessionListSection] = sections.map { sec in
            if sec.isHeadless { return sec }
            var recent: [UnifiedSession] = []
            var older: [UnifiedSession] = []
            for s in sec.sessions {
                if activityWindowFilter.matches(s, children: childrenMap[s.id] ?? [], nowMs: nowMs) {
                    recent.append(s)
                } else {
                    older.append(s)
                }
            }
            return SessionListSection(
                id: sec.id,
                title: sec.title,
                harnessGroup: sec.harnessGroup,
                accentHex: sec.accentHex,
                folderId: sec.folderId,
                isProjectOrSectionGroup: sec.isProjectOrSectionGroup,
                projectPath: sec.projectPath,
                isHeadless: sec.isHeadless,
                sessions: recent,
                olderSessions: older
            )
        }

        let anyNonHeadlessRecent = split.contains { !$0.isHeadless && !$0.sessions.isEmpty }
        if anyNonHeadlessRecent {
            return split.filter { sec in
                sec.isHeadless || !sec.sessions.isEmpty || (sec.folderId != nil && showEmptyFolders)
            }
        }
        return split.filter { sec in
            sec.isHeadless || !sec.sessions.isEmpty || !sec.olderSessions.isEmpty || (sec.folderId != nil && showEmptyFolders)
        }
    }

    public func activeCount(for group: HarnessGroup) -> Int {
        sessions.filter { !$0.isMaster && !$0.isSubagent && !$0.hidden && $0.status != .archived && $0.harness.harnessGroup == group }.count
    }

    public func isAnyWorking(for group: HarnessGroup) -> Bool {
        sessions.contains { !$0.isMaster && $0.harness.harnessGroup == group && isSessionBusy($0.id) }
    }

    public func isAnyWorking(in section: SessionListSection) -> Bool {
        let childrenMap = childSessionsByParentId
        return section.sessions.contains { parent in
            isSessionBusy(parent.id) || (childrenMap[parent.id] ?? []).contains { isSessionBusy($0.id) }
        }
    }

    // MARK: - Transcript, Media & Messaging

    public func transcriptLimit(for sessionId: String) -> Int {
        transcriptLimitsBySessionId[sessionId] ?? Self.initialTranscriptLimit
    }

    public func selectSession(_ sessionId: String?) {
        // If opening a child thread whose parent was already visibly expanded (e.g., auto-expanded
        // because this child was unread/busy) and has no explicit override yet, lock it expanded
        // before clearing `unread` so navigating back does not unexpectedly collapse the parent.
        if let sessionId,
           let target = sessions.first(where: { $0.id == sessionId }),
           target.isSubagent == true,
           let parentId = target.parentSessionId,
           childExpandedOverrides[parentId] == nil,
           shouldExpandChildThreads(for: parentId) {
            childExpandedOverrides[parentId] = true
        }
        selectedSessionId = sessionId
        if let sessionId {
            // Stop background prefetching so the user-selected thread gets full bandwidth
            // and connection pool priority (especially important on plane Wi-Fi / Tailcat).
            prefetchTask?.cancel()
            prefetchTask = nil
            // Opening a thread reads it. The host learns this from the watch below; clear the
            // dot here too so it does not linger until the next session update.
            if sessions.first(where: { $0.id == sessionId })?.isUnread == true {
                mutateSession(sessionId) { $0.unread = false }
            }
            detailRoute = .session(sessionId)
        } else if case .session = detailRoute {
            detailRoute = nil
        }
        // Defer network watch/fetch while initial transport negotiation (e.g. cold-launch
        // push tap before Tailcat starts) or background-wake tunnel reconnect is in progress;
        // bootstrap() / resync() will immediately watch and load `selectedSessionId` once ready.
        if needsInitialTransportNegotiation || isReconnectingTransport {
            return
        }
        let activeClient = client
        let activeLimit = sessionId.map { transcriptLimit(for: $0) } ?? Self.initialTranscriptLimit
        // Start watch and transcript fetch concurrently so opening a thread does not pay an
        // extra round-trip waiting for POST /api/watch before GET /api/transcript begins.
        Task {
            await activeClient.watchSession(sessionId: sessionId, limit: activeLimit)
        }
        if let sessionId {
            Task {
                await loadTranscript(for: sessionId)
            }
        }
    }

    /// Opens the target session when the user taps a push notification, whether the app was
    /// cold-launched (sessions not loaded yet) or resumed from the background.
    public func openSessionFromNotification(_ sessionId: String) {
        let trimmed = sessionId.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        isUsageSheetPresented = false
        isHostSettingsSheetPresented = false
        isAddMachineSheetPresented = false
        lightboxPayload = nil
        pendingInitialRoute = nil

        if let matched = sessions.first(where: { $0.id == trimmed })
            ?? sessions.first(where: { $0.nativeId == trimmed }) {
            pendingInitialSessionId = nil
            selectSession(matched.id)
        } else {
            pendingInitialSessionId = trimmed
            if hasBootstrapped && !needsInitialTransportNegotiation && !isReconnectingTransport && !isBootstrapping {
                Task { await refresh() }
            }
        }
    }

    public func clearDetailRoute() {
        selectedSessionId = nil
        detailRoute = nil
        let activeClient = client
        Task {
            await activeClient.watchSession(sessionId: nil, limit: Self.initialTranscriptLimit)
        }
    }

    /// Resolves cross-harness session links (`conversation://`, `session://`, `codex://`, `claude://`, `muse://`, etc.)
    /// against loaded sessions and navigates directly to the target thread.
    @discardableResult
    public func openSessionLink(_ url: URL) -> Bool {
        guard let target = SessionLinkResolver.resolve(url.absoluteString, in: sessions) else {
            return false
        }
        isUsageSheetPresented = false
        isHostSettingsSheetPresented = false
        lightboxPayload = nil
        filePreviewTarget = nil
        selectSession(target.id)
        return true
    }

    /// Opens a `file://` link from a transcript in the native mobile file previewer.
    public func openFileLink(_ url: URL) -> Bool {
        guard let target = FilePreviewTarget.parse(from: url) else {
            return false
        }
        isUsageSheetPresented = false
        isHostSettingsSheetPresented = false
        lightboxPayload = nil
        filePreviewTarget = target
        return true
    }

    public func fetchFilePreview(path: String, startLine: Int? = nil, endLine: Int? = nil) async throws -> FilePreviewData {
        try await client.fetchFilePreview(path: path, startLine: startLine, endLine: endLine)
    }

    public func downloadHostFile(path: String) async throws -> Data {
        try await client.downloadFile(path: path)
    }

    /// Where the system player streams a host video from, with the auth header it needs.
    public func mediaStreamRequest(path: String) -> (url: URL, headers: [String: String])? {
        client.mediaStreamRequest(path: path)
    }

    public func loadMediaData(
        path: String,
        maxWidth: Int? = nil,
        forceRevalidate: Bool = false
    ) async -> Data? {
        guard !path.isEmpty else { return nil }
        let requestedKey = maxWidth.map { "w\($0):\(path)" } ?? path
        // If full-resolution raster bytes are already cached, revalidate that variant instead of
        // downgrading to a thumbnail variant. Never let raw SVG XML bytes cached under `path`
        // hijack a sized raster image request (`maxWidth != nil`).
        let isSVGPath = (path as NSString).pathExtension.lowercased() == "svg"
        let cachedFull = mediaCache[path]
        let useFullCached = cachedFull != nil && (!isSVGPath || MediaDataValidator.isCompleteImage(cachedFull!))
        let cacheKey = useFullCached ? path : requestedKey
        let effectiveMaxWidth = useFullCached ? nil : maxWidth
        let existingData = mediaCache[cacheKey]
        let now = Date()

        // Local draft attachment keys (pre-upload) live only in memory; never hit `/api/media`.
        if existingData != nil, !path.hasPrefix("/"), !path.hasPrefix("file://"), !path.hasPrefix("~") {
            return existingData
        }

        if !forceRevalidate,
           let existingData,
           let checkedAt = mediaRevalidatedAt[cacheKey],
           now.timeIntervalSince(checkedAt) < Self.mediaRevalidateTTL {
            return existingData
        }

        // Always bypass URLCache and revalidate with `If-None-Match` so files overwritten in
        // place at the same filename refresh cleanly while unchanged files return a 0-byte 304.
        let generation = machineSwitchGeneration
        let etag = existingData != nil ? mediaETags[cacheKey] : nil
        let fetchResult: MediaFetchResult
        do {
            fetchResult = try await client.fetchMediaConditional(
                path: path,
                maxWidth: effectiveMaxWidth,
                ifNoneMatch: etag,
                ignoreLocalCache: true
            )
        } catch {
            if let existingData {
                // Offline or transient blip: keep showing the cached bytes rather than blanking out.
                return existingData
            }
            if machineSwitchGeneration == generation {
                mediaFailedKeys.insert(cacheKey)
            }
            return nil
        }
        guard machineSwitchGeneration == generation else { return nil }

        switch fetchResult {
        case .notModified:
            mediaFailedKeys.remove(cacheKey)
            mediaRevalidatedAt[cacheKey] = Date()
            return existingData
        case .modified(let data, let newETag):
            guard MediaDataValidator.isUsable(data, forPath: path) else {
                if let existingData {
                    return existingData
                }
                mediaFailedKeys.insert(cacheKey)
                return nil
            }
            let changedInPlace = existingData != nil && existingData != data
            if changedInPlace {
                // Evict stale sibling resolution variants (e.g. w320 vs full-res) for this path
                // so tapping to open the lightbox or scrolling back never replays the old version.
                let suffix = ":\(path)"
                let staleKeys = mediaCache.keys.filter { $0 != cacheKey && ($0 == path || $0.hasSuffix(suffix)) }
                for key in staleKeys {
                    mediaCache.removeValue(forKey: key)
                    mediaETags.removeValue(forKey: key)
                    mediaRevalidatedAt.removeValue(forKey: key)
                }
            }
            mediaFailedKeys.remove(cacheKey)
            mediaCache[cacheKey] = data
            if let newETag, !newETag.isEmpty {
                mediaETags[cacheKey] = newETag
            } else {
                mediaETags.removeValue(forKey: cacheKey)
            }
            mediaRevalidatedAt[cacheKey] = Date()
            #if canImport(UIKit)
            if changedInPlace {
                SHMediaImageCache.shared.store(data: data, for: path, replacedInPlace: true)
            }
            #endif
            return data
        }
    }


    // MARK: - Sidebar Grouping & Folder Management

    public static let defaultFolderColors: [String] = [
        "#60A5FA",
        "#22C55E",
        "#D97757",
        "#A855F7",
        "#F59E0B",
        "#EC4899",
    ]

    /// Takes the host's harness order when it sends one, unless a local reorder is still on its way there.
    private func adoptHostHarnessOrder(_ hostSettings: SuperHarnessSettings) {
        guard harnessOrderSyncTask == nil, let raw = hostSettings.harnessOrder else { return }
        let next = HarnessOrder.normalized(raw)
        if next != harnessOrder {
            harnessOrder = next
            defaults.set(next.map(\.rawValue), forKey: StorageKey.harnessOrder)
        }
    }

    /// Moves a harness to another harness's position (called while a gauge is dragged). The
    /// order is saved on the phone at once and sent to the host shortly after the last move.
    public func moveHarness(_ dragged: HarnessGroup, onto target: HarnessGroup) {
        let next = HarnessOrder.moving(dragged, onto: target, in: harnessOrder)
        guard next != harnessOrder else { return }
        harnessOrder = next
        let names = next.map(\.rawValue)
        defaults.set(names, forKey: StorageKey.harnessOrder)
        settings.harnessOrder = names
        harnessOrderSyncTask?.cancel()
        harnessOrderSyncTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 900_000_000)
            guard !Task.isCancelled, let self else { return }
            // Hosts that do not know the field yet ignore it; the order still holds on this phone.
            _ = try? await self.client.updateSettings(harnessOrder: names)
            if !Task.isCancelled { self.harnessOrderSyncTask = nil }
        }
    }

    public func setGroupBy(_ mode: SidebarGroupBy) async {
        groupBy = mode
        settings.sidebarGroupBy = mode
        scheduleSnapshotPersist()
        do {
            if let updated = try await client.updateSettings(sidebarGroupBy: mode) {
                settings = updated
            }
        } catch {
            // Older hosts without /api/settings keep local grouping cleanly.
        }
    }

    @discardableResult
    public func createFolder(name: String, color: String = "#60A5FA") async -> SessionFolder? {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if let existing = folders.first(where: { $0.name.lowercased() == trimmed.lowercased() }) {
            return existing
        }
        let newId = "folder-\(UUID().uuidString.prefix(8).lowercased())"
        let folder = SessionFolder(id: newId, name: trimmed, color: color, order: folders.count)
        folders.append(folder)
        scheduleSnapshotPersist()
        let action = OrganizeAction(
            type: .createFolder,
            folderId: newId,
            folderName: trimmed,
            folderColor: color
        )
        do {
            let res = try await client.organize(actions: [action])
            if let nextFolders = res.folders {
                folders = nextFolders
            }
            if let st = res.state {
                settings = st.settings
                folders = st.folders
            }
            scheduleSnapshotPersist()
            return folders.first(where: { $0.id == newId || $0.name.lowercased() == trimmed.lowercased() }) ?? folder
        } catch {
            reportError(error)
            return nil
        }
    }

    public func renameFolder(id: String, name: String) async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        if let idx = folders.firstIndex(where: { $0.id == id }) {
            folders[idx].name = trimmed
        }
        scheduleSnapshotPersist()
        let action = OrganizeAction(type: .renameFolder, folderId: id, folderName: trimmed)
        do {
            let res = try await client.organize(actions: [action])
            if let nextFolders = res.folders {
                folders = nextFolders
            }
            scheduleSnapshotPersist()
        } catch {
            reportError(error)
        }
    }

    public func deleteFolder(id: String) async {
        folders.removeAll { $0.id == id }
        for idx in sessions.indices where sessions[idx].folderId == id {
            sessions[idx].folderId = nil
        }
        scheduleSnapshotPersist()
        let action = OrganizeAction(type: .deleteFolder, folderId: id)
        do {
            let res = try await client.organize(actions: [action])
            if let nextFolders = res.folders {
                folders = nextFolders
            }
            for idx in sessions.indices where sessions[idx].folderId == id {
                sessions[idx].folderId = nil
            }
            scheduleSnapshotPersist()
        } catch {
            reportError(error)
        }
    }

    /// Marks a session read or unread here at once and on the host, which shares it with other clients.
    public func setUnread(sessionId: String, unread: Bool) async {
        mutateSession(sessionId) { item in
            item.unread = unread
        }
        do {
            try await client.setSessionUnread(sessionId: sessionId, unread: unread)
        } catch SuperHarnessAPIError.notFound {
            // Host predates /api/sessions/read; the local mark still applies until the next refresh.
        } catch {
            reportError(error)
        }
    }

    public func assignFolder(sessionId: String, folderId: String?) async {
        mutateSession(sessionId) { item in
            item.folderId = folderId
        }
        scheduleSnapshotPersist()
        let action = OrganizeAction(type: .assignFolder, folderId: folderId, sessionId: sessionId)
        do {
            let res = try await client.organize(actions: [action])
            if let nextFolders = res.folders {
                folders = nextFolders
            }
            scheduleSnapshotPersist()
        } catch {
            reportError(error)
        }
    }

    public func createFolderAndAssign(sessionId: String, name: String, color: String = "#60A5FA") async {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let targetId: String
        var actions: [OrganizeAction] = []
        if let existing = folders.first(where: { $0.name.lowercased() == trimmed.lowercased() }) {
            targetId = existing.id
        } else {
            let newId = "folder-\(UUID().uuidString.prefix(8).lowercased())"
            targetId = newId
            folders.append(SessionFolder(id: newId, name: trimmed, color: color, order: folders.count))
            actions.append(OrganizeAction(type: .createFolder, folderId: newId, folderName: trimmed, folderColor: color))
        }
        mutateSession(sessionId) { item in
            item.folderId = targetId
        }
        actions.append(OrganizeAction(type: .assignFolder, folderId: targetId, sessionId: sessionId))
        scheduleSnapshotPersist()
        do {
            let res = try await client.organize(actions: actions)
            if let nextFolders = res.folders {
                folders = nextFolders
                if let canonical = nextFolders.first(where: { $0.id == targetId || $0.name.lowercased() == trimmed.lowercased() }),
                   canonical.id != targetId {
                    mutateSession(sessionId) { item in
                        item.folderId = canonical.id
                    }
                }
            }
            scheduleSnapshotPersist()
        } catch {
            reportError(error)
        }
    }

    public func renameSession(_ session: UnifiedSession, title: String) async {
        let trimmed = title.trimmingCharacters(in: .whitespacesAndNewlines)
        mutateSession(session.id) { item in
            item.customTitle = trimmed.isEmpty ? nil : trimmed
        }
        let action = OrganizeAction(
            type: .renameSession,
            sessionId: session.id,
            title: trimmed
        )
        do {
            _ = try await client.organize(actions: [action])
            mutateSession(session.id) { item in
                item.customTitle = trimmed.isEmpty ? nil : trimmed
            }
        } catch {
            reportError(error)
        }
    }

    public func loadTranscript(for sessionId: String, limit: Int? = nil) async {
        let resolvedLimit = limit ?? transcriptLimit(for: sessionId)
        transcriptLimitsBySessionId[sessionId] = resolvedLimit
        if let existing = inFlightTranscriptTasks[sessionId], existing.limit >= resolvedLimit {
            await existing.task.value
            return
        }
        let activeClient = client
        let generation = machineSwitchGeneration
        let fetchTask = Task { @MainActor in
            self.loadingTranscriptSessionIds.insert(sessionId)
            defer {
                if self.machineSwitchGeneration == generation,
                   self.inFlightTranscriptTasks[sessionId]?.limit == resolvedLimit {
                    self.inFlightTranscriptTasks.removeValue(forKey: sessionId)
                    self.loadingTranscriptSessionIds.remove(sessionId)
                }
            }
            do {
                let sinceTailId = self.deltaAnchorId(for: sessionId, requestedLimit: resolvedLimit)
                let response = try await activeClient.fetchTranscriptDeltaOrFull(
                    sessionId: sessionId,
                    limit: resolvedLimit,
                    sinceTailId: sinceTailId,
                    raceFreshSocket: false
                )
                guard !Task.isCancelled, self.machineSwitchGeneration == generation else { return }
                switch response {
                case .full(let result):
                    _ = self.applyTranscriptUpdate(result)
                case .delta(let delta):
                    if !self.applyTranscriptDelta(delta, selfHealOnMismatch: false) {
                        let full = try await activeClient.fetchTranscript(sessionId: sessionId, limit: resolvedLimit)
                        guard !Task.isCancelled, self.machineSwitchGeneration == generation else { return }
                        _ = self.applyTranscriptUpdate(full)
                    }
                }
                self.sessionNotices.removeValue(forKey: sessionId)
            } catch {
                guard !Task.isCancelled, self.machineSwitchGeneration == generation else { return }
                if self.handleAuthFailure(error) { return }
                // Suppress transient socket errors while initial Tailcat startup or foreground
                // reconnect is in flight; bootstrap/resync reloads this transcript once ready.
                if self.needsInitialTransportNegotiation || self.isReconnectingTransport || self.isBootstrapping {
                    return
                }
                self.reportSessionError(error, sessionId: sessionId)
            }
        }
        inFlightTranscriptTasks[sessionId] = (limit: resolvedLimit, task: fetchTask)
        await fetchTask.value
    }

    public func loadEarlierMessages(for sessionId: String) async {
        let current = transcriptLimit(for: sessionId)
        let nextLimit = min(Self.maxTranscriptLimit, current + Self.earlierTranscriptStep)
        guard nextLimit > current || transcriptsBySessionId[sessionId]?.hasMore == true else { return }
        transcriptLimitsBySessionId[sessionId] = nextLimit
        await loadTranscript(for: sessionId, limit: nextLimit)
        await client.watchSession(sessionId: sessionId, limit: nextLimit)
    }

    public func messages(for sessionId: String) -> [UnifiedMessage] {
        let persisted = transcriptsBySessionId[sessionId]?.messages ?? []
        var list = persisted
        if let pending = pendingOutgoingBySessionId[sessionId], !pending.isEmpty {
            // Never render a transient `mobile-opt-*` alongside an active local pending bubble,
            // and never render a pending bubble that already matches a newly persisted user message.
            let pendingNorms = Set(pending.map { Self.normalizeForDedup($0.text) }.filter { !$0.isEmpty })
            list.removeAll { msg in
                guard msg.id.hasPrefix("mobile-opt-") else { return false }
                let norm = Self.normalizeForDedup(Self.extractPlainText(from: msg))
                return pendingNorms.contains(norm)
            }
            let visiblePending = pending.enumerated().compactMap { idx, item -> PendingOutgoingMessage? in
                let suppressed = Self.shouldReconcilePending(
                    item,
                    at: idx,
                    in: pending,
                    messages: persisted
                )
                return suppressed ? nil : item
            }
            list.append(contentsOf: visiblePending.map { $0.asUnifiedMessage() })
        }
        if let streaming = streamingMessagesBySessionId[sessionId] {
            let overlay = Self.resolveVisibleStreamingOverlay(
                messages: persisted,
                baseline: streamBaselineBySessionId[sessionId],
                streamingBlocks: streamingBlocksBySessionId[sessionId] ?? [],
                streamingText: streamingTextBySessionId[sessionId] ?? ""
            )
            var visibleBlocks: [UnifiedBlock]
            if overlay.showsWholeTurn {
                // Nothing of this turn is saved yet: show the stream as it arrived, text and
                // steps interleaved, each text its own paragraph.
                visibleBlocks = streaming.blocks.filter { block in
                    if case .text(let text) = block { return !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                    return true
                }
            } else {
                visibleBlocks = overlay.showBlocks
                if !overlay.showText.isEmpty {
                    visibleBlocks.append(.text(text: overlay.showText))
                }
            }
            if !visibleBlocks.isEmpty {
                var visibleStream = streaming
                visibleStream.blocks = visibleBlocks
                list.append(visibleStream)
            }
        }
        return list
    }

    public func pendingDeliveryState(for sessionId: String, messageId: String) -> PendingOutgoingMessage.DeliveryState? {
        guard messageId.hasPrefix("pending-"),
              let pendingList = pendingOutgoingBySessionId[sessionId] else {
            return nil
        }
        return pendingList.first(where: { $0.messageId == messageId })?.state
    }

    public func liveActivity(for sessionId: String) -> LiveActivityState? {
        transcriptsBySessionId[sessionId]?.liveActivity
    }

    /// Shows Superharness-held queued items and actionable native Codex queue items (`codex-q-*`),
    /// while keeping transient native steering echoes (e.g. `agy-q-*`) out of the tray.
    static func isDisplayableHostQueuedItem(_ item: QueuedMessageItem) -> Bool {
        if item.source.lowercased() != "native" { return true }
        return item.id.hasPrefix("codex-q-") && item.id != "codex-q-unknown"
    }

    /// Explicitly queued messages to render in `QueuedMessagesTrayView` for a session.
    /// Excludes harness-internal transient steering handoffs, active steer pending bubbles,
    /// and items already persisted into the transcript after they were queued.
    public func queuedMessages(for sessionId: String) -> [QueuedMessageItem] {
        let transcript = transcriptsBySessionId[sessionId]
        return Self.resolveQueuedMessages(
            hostQueued: transcript?.liveActivity?.queuedMessages ?? [],
            optimisticQueued: optimisticQueuedBySessionId[sessionId] ?? [],
            persistedMessages: transcript?.messages ?? [],
            activePending: pendingOutgoingBySessionId[sessionId] ?? []
        )
    }

    public static func resolveQueuedMessages(
        hostQueued: [QueuedMessageItem],
        optimisticQueued: [QueuedMessageItem],
        persistedMessages: [UnifiedMessage],
        activePending: [PendingOutgoingMessage] = []
    ) -> [QueuedMessageItem] {
        let recentUserMsgs = persistedMessages.filter {
            $0.role == .user && !$0.id.hasPrefix("mobile-opt-") && !$0.id.hasPrefix("pending-")
        }
        let activeSteerNorms: Set<String> = Set(
            activePending
                .filter { $0.mode == .steer }
                .map { normalizeForDedup($0.text) }
                .filter { !$0.isEmpty }
        )

        func hasContent(_ item: QueuedMessageItem) -> Bool {
            !item.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || !(item.attachments ?? []).isEmpty
        }

        func matchesPersisted(_ item: QueuedMessageItem) -> Bool {
            guard item.createdAt > 0 else { return false }
            let itemNorm = normalizeForDedup(item.text)
            let itemAttCount = item.attachments?.count ?? 0
            return recentUserMsgs.contains { msg in
                guard msg.timestamp >= item.createdAt - 5_000 else { return false }
                let msgNorm = normalizeForDedup(extractPlainText(from: msg))
                if !itemNorm.isEmpty {
                    return msgNorm == itemNorm
                }
                if itemAttCount > 0 {
                    let msgImgCount = msg.blocks.filter {
                        if case .image = $0 { return true }
                        return false
                    }.count
                    return msgNorm.isEmpty && msgImgCount >= itemAttCount
                }
                return false
            }
        }

        func isSameQueuedItem(_ a: QueuedMessageItem, _ b: QueuedMessageItem) -> Bool {
            if a.id == b.id { return true }
            let aNorm = normalizeForDedup(a.text)
            let bNorm = normalizeForDedup(b.text)
            if !aNorm.isEmpty || !bNorm.isEmpty {
                return aNorm == bNorm && (a.attachments?.count ?? 0) == (b.attachments?.count ?? 0)
            }
            return (a.attachments?.count ?? 0) == (b.attachments?.count ?? 0) && abs(a.createdAt - b.createdAt) < 10_000
        }

        var resolved: [QueuedMessageItem] = []
        for item in hostQueued {
            guard isDisplayableHostQueuedItem(item) else { continue }
            guard hasContent(item) else { continue }
            let norm = normalizeForDedup(item.text)
            if !norm.isEmpty && activeSteerNorms.contains(norm) { continue }
            if matchesPersisted(item) { continue }
            if !resolved.contains(where: { isSameQueuedItem($0, item) }) {
                resolved.append(item)
            }
        }

        for opt in optimisticQueued {
            guard hasContent(opt) else { continue }
            if matchesPersisted(opt) { continue }
            if let existingIdx = resolved.firstIndex(where: { isSameQueuedItem($0, opt) }) {
                if (resolved[existingIdx].attachments ?? []).isEmpty,
                   let optAtts = opt.attachments, !optAtts.isEmpty {
                    resolved[existingIdx].attachments = optAtts
                }
                continue
            }
            // If a host queued item (e.g. an older host omitting native queue image attachments)
            // already matches this optimistic item's non-empty text, merge the optimistic item's
            // attachments onto the host item instead of showing a duplicate row.
            let optNorm = normalizeForDedup(opt.text)
            if !optNorm.isEmpty,
               let optAtts = opt.attachments, !optAtts.isEmpty,
               let textMatchIdx = resolved.firstIndex(where: {
                   normalizeForDedup($0.text) == optNorm && ($0.attachments ?? []).isEmpty
               }) {
                resolved[textMatchIdx].attachments = optAtts
                continue
            }
            resolved.append(opt)
        }

        return resolved
    }

    /// Sends/steers a queued message immediately (matching Desktop `QueuedMessagesTray.onSendNow`).
    @discardableResult
    public func sendQueuedMessageNow(for sessionId: String, id: String) async -> Bool {
        if var optList = optimisticQueuedBySessionId[sessionId],
           let idx = optList.firstIndex(where: { $0.id == id }) {
            let item = optList.remove(at: idx)
            if optList.isEmpty {
                optimisticQueuedBySessionId.removeValue(forKey: sessionId)
            } else {
                optimisticQueuedBySessionId[sessionId] = optList
            }
            await sendMessage(for: sessionId, text: item.text, attachments: item.attachments ?? [], mode: .steer)
            return true
        }
        return await manageHostQueuedMessage(for: sessionId, id: id, action: "send")
    }

    /// Removes a queued message from the queue and restores its text + attachments into the composer draft.
    @discardableResult
    public func editQueuedMessage(for sessionId: String, id: String) async -> Bool {
        let localItem: QueuedMessageItem? = optimisticQueuedBySessionId[sessionId]?.first(where: { $0.id == id })
        let hostItem: QueuedMessageItem? = transcriptsBySessionId[sessionId]?.liveActivity?.queuedMessages?
            .first(where: {
                $0.id == id && ($0.source.lowercased() == "super-harness"
                    || (sessionId.hasPrefix("codex:") && $0.id.hasPrefix("codex-q-") && $0.id != "codex-q-unknown"))
            })
        guard let item = localItem ?? hostItem else { return false }

        if localItem != nil {
            if var optList = optimisticQueuedBySessionId[sessionId] {
                optList.removeAll { $0.id == id }
                if optList.isEmpty {
                    optimisticQueuedBySessionId.removeValue(forKey: sessionId)
                } else {
                    optimisticQueuedBySessionId[sessionId] = optList
                }
            }
        } else {
            let removed = await manageHostQueuedMessage(for: sessionId, id: id, action: "remove")
            guard removed else { return false }
        }

        let existingDraft = draftInputs[sessionId] ?? ""
        if !item.text.isEmpty {
            draftInputs[sessionId] = existingDraft.isEmpty ? item.text : "\(item.text)\n\(existingDraft)"
        }
        if let atts = item.attachments, !atts.isEmpty {
            draftAttachments[sessionId] = atts + (draftAttachments[sessionId] ?? [])
        }
        return true
    }

    /// Deletes a queued message without sending it (matching Desktop `QueuedMessagesTray.onRemove`).
    @discardableResult
    public func removeQueuedMessage(for sessionId: String, id: String) async -> Bool {
        if var optList = optimisticQueuedBySessionId[sessionId],
           let idx = optList.firstIndex(where: { $0.id == id }) {
            optList.remove(at: idx)
            if optList.isEmpty {
                optimisticQueuedBySessionId.removeValue(forKey: sessionId)
            } else {
                optimisticQueuedBySessionId[sessionId] = optList
            }
            return true
        }
        return await manageHostQueuedMessage(for: sessionId, id: id, action: "remove")
    }

    private func manageHostQueuedMessage(for sessionId: String, id: String, action: String) async -> Bool {
        dismissSessionNotice(for: sessionId)
        do {
            let result = try await client.manageQueuedMessage(sessionId: sessionId, id: id, action: action)
            if !result.ok {
                reportSessionError(result.error ?? "Could not update the queued message.", sessionId: sessionId)
                return false
            }
            // Optimistically prune the acted-on item so the tray updates immediately without flicker.
            if var tr = transcriptsBySessionId[sessionId], var activity = tr.liveActivity {
                let remaining = activity.queuedMessages?.filter { $0.id != id }
                activity.queuedMessages = (remaining?.isEmpty == false) ? remaining : nil
                tr.liveActivity = activity
                transcriptsBySessionId[sessionId] = tr
                transcriptRevisionBySessionId[sessionId, default: 0] += 1
            }
            if action == "send", result.queued != true {
                hostWorkingSessionIds.insert(sessionId)
            }
            Task { [weak self] in
                await self?.loadTranscript(for: sessionId)
            }
            return true
        } catch {
            reportSessionError(error, sessionId: sessionId)
            return false
        }
    }

    /// Returns the exact active tint shown by the harness's radial gauge, including
    /// warning (>=80%) and danger (>=95%) overrides, so activity orbs always match the gauge.
    public func gaugeTint(for group: HarnessGroup) -> Color {
        let summary = usage?[group]
        let barPct = summary?.barPercent ?? UsageMetrics.pickHeroWindow(summary?.windows ?? []).hero?.usedPercent
        return SHRadialGauge<EmptyView>.resolvedTint(
            base: SHColor.harness(group),
            value: barPct,
            estimated: summary?.barIsEstimated ?? false
        )
    }

    public func gaugeTint(for harness: HarnessKind) -> Color {
        guard let group = harness.harnessGroup else {
            return SHColor.harness(harness)
        }
        return gaugeTint(for: group)
    }

    public func isSessionBusy(_ sessionId: String) -> Bool {
        if streamingMessagesBySessionId[sessionId] != nil { return true }
        if pendingOutgoingBySessionId[sessionId]?.contains(where: { $0.state == .sending }) == true { return true }
        if hostWorkingSessionIds.contains(sessionId) { return true }
        // Only trust cached transcript liveActivity for the actively watched session;
        // unwatched sessions do not receive live transcript pushes so their cached
        // liveActivity.isWorking can remain stale after the agent goes idle.
        if selectedSessionId == sessionId,
           transcriptsBySessionId[sessionId]?.liveActivity?.isWorking == true {
            return true
        }
        if let session = sessions.first(where: { $0.id == sessionId }), !session.isMaster, session.isWorking {
            return true
        }
        return false
    }

    /// True from the moment a message is sent until the host's transcript shows the turn:
    /// the thread shows its working row during that gap, so a sent message is never followed
    /// by blank space. A message that failed to send does not count.
    public func isAwaitingReply(_ sessionId: String) -> Bool {
        if pendingOutgoingBySessionId[sessionId]?.contains(where: { $0.state == .sending || $0.state == .sent }) == true {
            return true
        }
        guard isSessionBusy(sessionId) else { return false }
        guard let lastMsg = transcriptsBySessionId[sessionId]?.messages.last else { return true }
        if lastMsg.role == .user { return true }
        // Master Orchestrator (and any harness that appends an empty/streaming assistant placeholder
        // before emitting tool calls or text) stays in working state while busy.
        if lastMsg.role == .assistant && (lastMsg.streaming == true || lastMsg.blocks.isEmpty || sessionId == "master:root") {
            return true
        }
        return false
    }

    /// When each session's transcript last arrived saying it is working.
    private var lastWorkingTranscriptAt: [String: Date] = [:]
    /// How long a working transcript for the open chat outranks the host's working list.
    static let workingTranscriptGraceSeconds: TimeInterval = 10

    /// Clears stale `liveActivity.isWorking` on cached transcripts when the host explicitly
    /// reports the session is no longer working (prevents frozen spinners on unwatched rows
    /// and when re-opening a previously running thread).
    private func clearStaleTranscriptActivity() {
        let workingByStatus = Set(sessions.filter { !$0.isMaster && $0.isWorking }.map(\.id))
        let activeIds = hostWorkingSessionIds.union(workingByStatus)
        let now = Date()
        for (sid, tr) in transcriptsBySessionId {
            guard tr.liveActivity?.isWorking == true else { continue }
            // The open chat's transcript push is fresher than the host's working list, which
            // lags a new turn by a few seconds. Clearing here made the Running row vanish and
            // come back right after a send.
            if sid == selectedSessionId,
               let pushedAt = lastWorkingTranscriptAt[sid],
               now.timeIntervalSince(pushedAt) < Self.workingTranscriptGraceSeconds {
                continue
            }
            guard !activeIds.contains(sid),
                  streamingMessagesBySessionId[sid] == nil,
                  pendingOutgoingBySessionId[sid]?.contains(where: { $0.state == .sending }) != true else {
                continue
            }
            var updated = tr
            if var la = updated.liveActivity {
                la.isWorking = false
                la.focus = nil
                updated.liveActivity = la
            }
            transcriptsBySessionId[sid] = updated
        }
    }

    /// Synchronously appends an optimistic user message (or queued tray item when `mode == .queue`
    /// on a busy session), clears the draft, and dispatches the network send in the background so
    /// the UI reflects the tap on the exact tap frame.
    @discardableResult
    public func submitMessage(
        for sessionId: String,
        text: String? = nil,
        attachments: [ImageAttachment]? = nil,
        mode: SendMode = .steer
    ) -> PendingOutgoingMessage? {
        guard let enqueued = enqueuePendingMessage(for: sessionId, text: text, attachments: attachments, mode: mode) else {
            return nil
        }
        Task { [weak self] in
            await self?.dispatchPendingMessage(
                sessionId: sessionId,
                pending: enqueued.pending,
                queuedOptimistically: enqueued.queuedOptimistically
            )
        }
        return enqueued.pending
    }

    /// Appends the optimistic pending user bubble (or queued tray item) synchronously before any `await`,
    /// clears the draft, and dispatches the send without blocking on a redundant full transcript reload.
    public func sendMessage(
        for sessionId: String,
        text: String? = nil,
        attachments: [ImageAttachment]? = nil,
        mode: SendMode = .steer
    ) async {
        guard let enqueued = enqueuePendingMessage(for: sessionId, text: text, attachments: attachments, mode: mode) else {
            return
        }
        await dispatchPendingMessage(
            sessionId: sessionId,
            pending: enqueued.pending,
            queuedOptimistically: enqueued.queuedOptimistically
        )
    }

    /// Drops a message that failed to send, removing its bubble without sending it.
    public func dismissPendingMessage(for sessionId: String, messageId: String) {
        guard var list = pendingOutgoingBySessionId[sessionId] else { return }
        list.removeAll { $0.messageId == messageId }
        pendingOutgoingBySessionId[sessionId] = list.isEmpty ? nil : list
    }

    public func retryPendingMessage(for sessionId: String, messageId: String) {
        guard var list = pendingOutgoingBySessionId[sessionId],
              let idx = list.firstIndex(where: { $0.messageId == messageId }) else {
            return
        }
        list[idx].state = .sending
        let pending = list[idx]
        let queueNow = pending.mode == .queue && !sessionId.hasPrefix("master:") && isSessionBusy(sessionId)
        if queueNow {
            list.remove(at: idx)
            pendingOutgoingBySessionId[sessionId] = list.isEmpty ? nil : list
            appendOptimisticQueued(for: sessionId, from: pending)
        } else {
            pendingOutgoingBySessionId[sessionId] = list
        }
        Task { [weak self] in
            await self?.dispatchPendingMessage(
                sessionId: sessionId,
                pending: pending,
                queuedOptimistically: queueNow
            )
        }
    }

    private func appendOptimisticQueued(
        for sessionId: String,
        from pending: PendingOutgoingMessage,
        idOverride: String? = nil
    ) {
        let item = QueuedMessageItem(
            id: idOverride ?? pending.id,
            text: pending.text,
            attachments: pending.attachments.isEmpty ? nil : pending.attachments,
            createdAt: pending.createdAt,
            source: "super-harness"
        )
        var list = optimisticQueuedBySessionId[sessionId] ?? []
        list.removeAll { $0.id == item.id || $0.id == pending.id }
        list.append(item)
        optimisticQueuedBySessionId[sessionId] = list
    }

    private func removeOptimisticQueued(for sessionId: String, id: String) {
        guard var list = optimisticQueuedBySessionId[sessionId] else { return }
        list.removeAll { $0.id == id }
        optimisticQueuedBySessionId[sessionId] = list.isEmpty ? nil : list
    }

    private func enqueuePendingMessage(
        for sessionId: String,
        text: String?,
        attachments: [ImageAttachment]?,
        mode: SendMode = .steer
    ) -> (pending: PendingOutgoingMessage, queuedOptimistically: Bool)? {
        let messageText = (text ?? draftInputs[sessionId] ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let media = attachments ?? draftAttachments[sessionId] ?? []
        guard !messageText.isEmpty || !media.isEmpty else { return nil }

        if text == nil {
            draftInputs[sessionId] = ""
        }
        if attachments == nil {
            draftAttachments[sessionId] = []
        }

        let baselineMessage = transcriptsBySessionId[sessionId]?.messages
            .last(where: { !$0.id.hasPrefix("mobile-opt-") && !$0.id.hasPrefix("pending-") })
        let baselineId = baselineMessage?.id
        let hadUnansweredQuestion = baselineMessage.map(Self.messageHasUnansweredQuestion) ?? false
        let pending = PendingOutgoingMessage(
            text: messageText,
            attachments: media,
            createdAt: Date().timeIntervalSince1970 * 1000.0,
            mode: mode,
            state: .sending,
            baselineLastPersistedId: baselineId,
            baselineHadUnansweredQuestion: hadUnansweredQuestion
        )
        PerfLogger.markSendTapped(sessionId: sessionId)

        let queueNow = mode == .queue && !sessionId.hasPrefix("master:") && isSessionBusy(sessionId)
        if queueNow {
            appendOptimisticQueued(for: sessionId, from: pending)
        } else {
            var list = pendingOutgoingBySessionId[sessionId] ?? []
            list.append(pending)
            pendingOutgoingBySessionId[sessionId] = list
        }
        return (pending, queueNow)
    }

    private func dispatchPendingMessage(
        sessionId: String,
        pending: PendingOutgoingMessage,
        queuedOptimistically: Bool = false
    ) async {
        let revisionBeforeSend = transcriptRevisionBySessionId[sessionId] ?? 0
        var resolvedAttachments: [ImageAttachment] = []
        resolvedAttachments.reserveCapacity(pending.attachments.count)
        for att in pending.attachments {
            if att.path.isEmpty, let uploadTask = attachmentUploadTasks[att.id] {
                if let uploaded = await uploadTask.value {
                    resolvedAttachments.append(uploaded)
                } else {
                    resolvedAttachments.append(att)
                }
            } else {
                resolvedAttachments.append(att)
            }
        }
        do {
            let result = try await client.sendMessage(
                sessionId: sessionId,
                message: pending.text,
                attachments: resolvedAttachments,
                mode: pending.mode
            )
            if result.ok {
                if queuedOptimistically {
                    if result.wasQueued {
                        // Adopt the host's held id if this optimistic entry is still pending handoff.
                        if let runId = result.runId, !runId.isEmpty,
                           var list = optimisticQueuedBySessionId[sessionId],
                           let idx = list.firstIndex(where: { $0.id == pending.id }) {
                            let hostAlreadyHasIt = transcriptsBySessionId[sessionId]?.liveActivity?.queuedMessages?
                                .contains(where: { $0.source.lowercased() != "native" && $0.id == runId }) == true
                            if hostAlreadyHasIt {
                                list.remove(at: idx)
                                optimisticQueuedBySessionId[sessionId] = list.isEmpty ? nil : list
                            } else {
                                list[idx].id = runId
                                optimisticQueuedBySessionId[sessionId] = list
                            }
                        }
                    } else {
                        // Session went idle right before dispatch, so host sent immediately instead of queuing.
                        removeOptimisticQueued(for: sessionId, id: pending.id)
                        var sentPending = pending
                        sentPending.state = .sent
                        sentPending.handledByQuestionPicker = result.dispatchedVia?.localizedCaseInsensitiveContains("question picker") == true
                        var list = pendingOutgoingBySessionId[sessionId] ?? []
                        list.append(sentPending)
                        pendingOutgoingBySessionId[sessionId] = list
                    }
                } else if result.wasQueued && (pending.mode == .queue || result.queued == true) {
                    // Session became busy right before dispatch (or harness required holding until idle).
                    if var list = pendingOutgoingBySessionId[sessionId] {
                        list.removeAll { $0.id == pending.id }
                        pendingOutgoingBySessionId[sessionId] = list.isEmpty ? nil : list
                    }
                    let idOverride = (result.runId?.isEmpty == false) ? result.runId : nil
                    let hostAlreadyHasIt = transcriptsBySessionId[sessionId]?.liveActivity?.queuedMessages?
                        .contains(where: {
                            $0.source.lowercased() != "native" &&
                            ((idOverride != nil && $0.id == idOverride) ||
                             Self.normalizeForDedup($0.text) == Self.normalizeForDedup(pending.text))
                        }) == true
                    if !hostAlreadyHasIt {
                        appendOptimisticQueued(for: sessionId, from: pending, idOverride: idOverride)
                    }
                } else {
                    let viaQuestionPicker = result.dispatchedVia?.localizedCaseInsensitiveContains("question picker") == true
                    updatePendingState(
                        sessionId: sessionId,
                        pendingId: pending.id,
                        to: .sent,
                        handledByQuestionPicker: viaQuestionPicker
                    )
                }
                if connectionMode == .live && (transcriptRevisionBySessionId[sessionId] ?? 0) == revisionBeforeSend {
                    scheduleFallbackTranscriptLoad(for: sessionId, baselineRevision: revisionBeforeSend)
                }
            } else {
                // The reason shows under the message itself, with Retry and Dismiss.
                let err = result.error ?? "Message not delivered"
                if queuedOptimistically {
                    removeOptimisticQueued(for: sessionId, id: pending.id)
                    var failedPending = pending
                    failedPending.state = .failed(err)
                    var list = pendingOutgoingBySessionId[sessionId] ?? []
                    list.append(failedPending)
                    pendingOutgoingBySessionId[sessionId] = list
                } else {
                    updatePendingState(sessionId: sessionId, pendingId: pending.id, to: .failed(err))
                }
            }
        } catch {
            let err = error.localizedDescription
            if queuedOptimistically {
                removeOptimisticQueued(for: sessionId, id: pending.id)
                var failedPending = pending
                failedPending.state = .failed(err)
                var list = pendingOutgoingBySessionId[sessionId] ?? []
                list.append(failedPending)
                pendingOutgoingBySessionId[sessionId] = list
            } else {
                updatePendingState(sessionId: sessionId, pendingId: pending.id, to: .failed(err))
            }
        }
    }

    private func updatePendingState(
        sessionId: String,
        pendingId: String,
        to newState: PendingOutgoingMessage.DeliveryState,
        handledByQuestionPicker: Bool? = nil
    ) {
        guard var list = pendingOutgoingBySessionId[sessionId],
              let idx = list.firstIndex(where: { $0.id == pendingId }) else {
            return
        }
        list[idx].state = newState
        if let handledByQuestionPicker {
            list[idx].handledByQuestionPicker = handledByQuestionPicker
        }
        pendingOutgoingBySessionId[sessionId] = list
    }

    private func scheduleFallbackTranscriptLoad(for sessionId: String, baselineRevision: Int) {
        transcriptFallbackTasks[sessionId]?.cancel()
        transcriptFallbackTasks[sessionId] = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 1_500_000_000)
            guard !Task.isCancelled, let self else { return }
            self.transcriptFallbackTasks.removeValue(forKey: sessionId)
            guard (self.transcriptRevisionBySessionId[sessionId] ?? 0) == baselineRevision else { return }
            await self.loadTranscript(for: sessionId)
        }
    }

    /// Collapse all whitespace runs so line-wrapping or `\r\n` differences (e.g. Claude tmux)
    /// never prevent an optimistic user bubble from reconciling with the persisted transcript.
    private static func normalizeForDedup(_ text: String) -> String {
        text.components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func extractPlainText(from msg: UnifiedMessage) -> String {
        msg.blocks.compactMap { block -> String? in
            if case .text(let t) = block { return t }
            return nil
        }.joined(separator: "\n")
    }

    private static func matchedPersistedMessage(
        for pending: PendingOutgoingMessage,
        in messages: [UnifiedMessage]
    ) -> UnifiedMessage? {
        let normPending = normalizeForDedup(pending.text)

        // Prefer structural ordering after the baseline message captured when the user hit Send.
        // This is 100% immune to clock skew between iPhone and Linux/macOS hosts.
        let candidates: [UnifiedMessage]
        if let baselineId = pending.baselineLastPersistedId,
           let baselineIdx = messages.lastIndex(where: { $0.id == baselineId }) {
            let afterBaseline = messages[(baselineIdx + 1)...]
            candidates = afterBaseline.filter { $0.role == .user && !$0.id.hasPrefix("mobile-opt-") }
        } else {
            let persistedUsers = messages.filter { $0.role == .user && !$0.id.hasPrefix("mobile-opt-") }
            let lastPersistedId = messages.last(where: { !$0.id.hasPrefix("mobile-opt-") })?.id
            candidates = Array(persistedUsers.suffix(6)).filter { msg in
                msg.id == lastPersistedId || msg.timestamp == 0 || msg.timestamp >= pending.createdAt - 60_000
            }
        }

        return candidates.first { msg in
            let normMsg = normalizeForDedup(extractPlainText(from: msg))
            if !normPending.isEmpty {
                return normMsg == normPending || normMsg.contains(normPending)
            }
            if !pending.attachments.isEmpty {
                return msg.blocks.contains { block in
                    if case .image = block { return true }
                    return false
                }
            }
            return false
        }
    }

    private static func messageHasUnansweredQuestion(_ message: UnifiedMessage) -> Bool {
        guard message.role == .assistant else { return false }
        for block in message.blocks.reversed() {
            if case .question(let questions, let answered) = block {
                let isAnswered = (answered == true) || questions.contains { !($0.answer ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                return !isAnswered
            }
        }
        return false
    }

    /// True when the pending reply was consumed by an `AskUserQuestion` block that has now
    /// transitioned to answered (Claude records question answers inside the assistant's
    /// `tool_result` rather than as a separate `role == .user` message).
    private static func pendingAnsweredQuestion(
        _ pending: PendingOutgoingMessage,
        in messages: [UnifiedMessage]
    ) -> Bool {
        // Live tmux-synthesized question cards (`claude-tmux-q:<hash>`) are ephemeral:
        // once the host drives the picker and the baseline synthetic ID disappears (either
        // advancing to the next wizard tab with a new hash, or submitting/dismissing the picker),
        // the pending answer has been consumed and must not block the next tab's question card.
        if pending.state == .sent,
           let baselineId = pending.baselineLastPersistedId,
           baselineId.hasPrefix("claude-tmux-q:"),
           (pending.handledByQuestionPicker || pending.baselineHadUnansweredQuestion),
           !messages.contains(where: { $0.id == baselineId }) {
            return true
        }

        let normPending = normalizeForDedup(pending.text)
        let candidateAssistants: [UnifiedMessage]
        if let baselineId = pending.baselineLastPersistedId,
           let baselineIdx = messages.lastIndex(where: { $0.id == baselineId }) {
            candidateAssistants = Array(messages[baselineIdx...]).filter { $0.role == .assistant }
        } else {
            candidateAssistants = Array(messages.suffix(4)).filter { $0.role == .assistant }
        }

        for msg in candidateAssistants {
            for block in msg.blocks {
                guard case .question(let questions, let answered) = block else { continue }
                let hasAnyAnswer = questions.contains { !($0.answer ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
                let isAnswered = (answered == true) || hasAnyAnswer
                guard isAnswered else { continue }

                if pending.handledByQuestionPicker {
                    return true
                }
                if !normPending.isEmpty {
                    let answerMatches = questions.contains { q in
                        let normQ = normalizeForDedup(q.question)
                        let normA = normalizeForDedup(q.answer ?? "")
                        if !normA.isEmpty && (normPending == normA || normPending.contains(normA) || normA.contains(normPending)) {
                            return true
                        }
                        if !normQ.isEmpty && normPending.contains(normQ) {
                            return true
                        }
                        return false
                    }
                    if answerMatches {
                        return true
                    }
                }
                // If this pending item was sent while that exact baseline question was unanswered
                // and Claude has already answered the question and continued working past it,
                // never leave an orphaned pending bubble sitting below subsequent turns.
                let lastQuestionIdx = msg.blocks.lastIndex(where: {
                    if case .question = $0 { return true }
                    return false
                })
                let assistantMovedPastQuestion = (lastQuestionIdx.map { $0 + 1 < msg.blocks.count } ?? false)
                    || candidateAssistants.count > 1
                if pending.state == .sent
                    && pending.baselineHadUnansweredQuestion
                    && msg.id == pending.baselineLastPersistedId
                    && assistantMovedPastQuestion {
                    return true
                }
            }
        }
        return false
    }

    /// True when an older `.sent` pending bubble has been superseded by a newer persisted user
    /// turn (either a later pending item in the queue already landed in the transcript, or a
    /// distinct persisted user message with a strictly newer timestamp arrived after baseline).
    /// Prevents a stale optimistic bubble from ever rendering below a newer real turn.
    private static func pendingSupersededByNewerUserTurn(
        _ pending: PendingOutgoingMessage,
        at index: Int,
        in allPending: [PendingOutgoingMessage],
        messages: [UnifiedMessage]
    ) -> Bool {
        guard pending.state == .sent else { return false }

        // If a later pending message (sent after `pending`) has already persisted, `pending`
        // must not remain pinned below it.
        if index + 1 < allPending.count {
            for later in allPending[(index + 1)...] {
                if matchedPersistedMessage(for: later, in: messages) != nil {
                    return true
                }
            }
        }

        guard let baselineId = pending.baselineLastPersistedId,
              let baselineIdx = messages.lastIndex(where: { $0.id == baselineId }),
              baselineIdx + 1 < messages.count else {
            return false
        }

        let normPending = normalizeForDedup(pending.text)
        let earlierNorms: Set<String> = Set(
            allPending[..<index].map { normalizeForDedup($0.text) }.filter { !$0.isEmpty }
        )

        for msg in messages[(baselineIdx + 1)...] where msg.role == .user && !msg.id.hasPrefix("mobile-opt-") {
            let normMsg = normalizeForDedup(extractPlainText(from: msg))
            if !normPending.isEmpty && (normMsg == normPending || normMsg.contains(normPending)) {
                continue
            }
            if earlierNorms.contains(normMsg) {
                continue
            }
            if msg.timestamp >= pending.createdAt + 1_000 {
                return true
            }
        }
        return false
    }

    private static func shouldReconcilePending(
        _ pending: PendingOutgoingMessage,
        at index: Int,
        in allPending: [PendingOutgoingMessage],
        messages: [UnifiedMessage]
    ) -> Bool {
        if matchedPersistedMessage(for: pending, in: messages) != nil {
            return true
        }
        if pendingAnsweredQuestion(pending, in: messages) {
            return true
        }
        if pendingSupersededByNewerUserTurn(pending, at: index, in: allPending, messages: messages) {
            return true
        }
        return false
    }

    private static func pendingMatchesPersistedTranscript(
        _ pending: PendingOutgoingMessage,
        messages: [UnifiedMessage]
    ) -> Bool {
        matchedPersistedMessage(for: pending, in: messages) != nil
            || pendingAnsweredQuestion(pending, in: messages)
    }

    /// Aliases locally attached image bytes onto the host's persisted image paths (e.g. when a
    /// harness copies an uploaded screenshot into `.user_uploaded/`), so the thread displays the
    /// local screenshot immediately with zero blank flash and zero re-download.
    private func aliasLocalAttachments(
        from pending: PendingOutgoingMessage,
        to persisted: UnifiedMessage
    ) {
        let pendingImages = pending.attachments.filter { $0.mimeType.lowercased().hasPrefix("image/") }
        guard !pendingImages.isEmpty else { return }
        let persistedImagePaths: [String] = persisted.blocks.compactMap { block in
            if case .image(let path, _, _) = block, !path.isEmpty { return path }
            return nil
        }
        guard !persistedImagePaths.isEmpty else { return }
        for (att, persistedPath) in zip(pendingImages, persistedImagePaths) {
            if let localData = mediaCache[att.path] ?? mediaCache[att.id] {
                mediaCache[persistedPath] = localData
                #if canImport(UIKit)
                SHMediaImageCache.shared.store(data: localData, for: persistedPath)
                #endif
            } else {
                #if canImport(UIKit)
                if let cachedImg = SHMediaImageCache.shared.image(for: att.path)
                    ?? SHMediaImageCache.shared.image(for: att.id)
                    ?? DataURLImageDecoder.decode(att.previewDataUrl) {
                    SHMediaImageCache.shared.store(cachedImg, for: persistedPath)
                }
                #endif
            }
        }
    }

    public func reconcilePendingOutgoing(
        for sessionId: String,
        transcript: SessionTranscriptResult,
        nowMs: Double = Date().timeIntervalSince1970 * 1000.0
    ) {
        guard let current = pendingOutgoingBySessionId[sessionId], !current.isEmpty else { return }

        let remaining = current.enumerated().compactMap { idx, pending -> PendingOutgoingMessage? in
            // Expire sent pending messages after 90s even if host never echoed them back
            if pending.state == .sent && (nowMs - pending.createdAt) >= 90_000 {
                return nil
            }

            if let matchedMsg = Self.matchedPersistedMessage(
                for: pending,
                in: transcript.messages
            ) {
                aliasLocalAttachments(from: pending, to: matchedMsg)
                PerfLogger.markFirstTranscriptPushWithUserMessage(sessionId: sessionId, pendingId: pending.id)
                return nil
            }

            if Self.pendingAnsweredQuestion(pending, in: transcript.messages)
                || Self.pendingSupersededByNewerUserTurn(pending, at: idx, in: current, messages: transcript.messages) {
                return nil
            }
            return pending
        }

        if remaining != current {
            if remaining.isEmpty {
                pendingOutgoingBySessionId.removeValue(forKey: sessionId)
            } else {
                pendingOutgoingBySessionId[sessionId] = remaining
            }
        }
    }

    public func reconcileOptimisticQueued(
        for sessionId: String,
        transcript: SessionTranscriptResult,
        nowMs: Double = Date().timeIntervalSince1970 * 1000.0
    ) {
        guard let current = optimisticQueuedBySessionId[sessionId], !current.isEmpty else { return }
        let hostQueued = transcript.liveActivity?.queuedMessages ?? []
        let displayableHost = hostQueued.filter { Self.isDisplayableHostQueuedItem($0) }
        let persistedUsers = transcript.messages.filter {
            $0.role == .user && !$0.id.hasPrefix("mobile-opt-") && !$0.id.hasPrefix("pending-")
        }

        func sameItem(_ a: QueuedMessageItem, _ b: QueuedMessageItem) -> Bool {
            if a.id == b.id { return true }
            let aNorm = Self.normalizeForDedup(a.text)
            let bNorm = Self.normalizeForDedup(b.text)
            if !aNorm.isEmpty || !bNorm.isEmpty {
                return aNorm == bNorm && (a.attachments?.count ?? 0) == (b.attachments?.count ?? 0)
            }
            return (a.attachments?.count ?? 0) == (b.attachments?.count ?? 0) && abs(a.createdAt - b.createdAt) < 10_000
        }

        func delivered(_ opt: QueuedMessageItem) -> Bool {
            let norm = Self.normalizeForDedup(opt.text)
            let attCount = opt.attachments?.count ?? 0
            return persistedUsers.contains { msg in
                guard msg.timestamp >= opt.createdAt - 5_000 else { return false }
                let msgNorm = Self.normalizeForDedup(Self.extractPlainText(from: msg))
                if !norm.isEmpty { return msgNorm == norm }
                if attCount > 0 {
                    let msgImgCount = msg.blocks.filter {
                        if case .image = $0 { return true }
                        return false
                    }.count
                    return msgNorm.isEmpty && msgImgCount >= attCount
                }
                return false
            }
        }

        let remaining = current.filter { opt in
            // 1. Host's authoritative queue now carries this item -> hand off cleanly.
            if displayableHost.contains(where: { sameItem($0, opt) }) { return false }
            // 2. The item was dequeued and persisted as a user message.
            if delivered(opt) { return false }
            // 3. Safety valve: session went idle with no matching queue item (native or super-harness)
            // after enough time for any in-flight flush to settle.
            if transcript.liveActivity?.isWorking == false,
               !hostQueued.contains(where: { sameItem($0, opt) }),
               (nowMs - opt.createdAt) > 15_000 {
                return false
            }
            return true
        }

        if remaining != current {
            if remaining.isEmpty {
                optimisticQueuedBySessionId.removeValue(forKey: sessionId)
            } else {
                optimisticQueuedBySessionId[sessionId] = remaining
            }
        }
    }

    public func abortRun(for sessionId: String) async {
        do {
            let ok = try await client.abortRun(sessionId: sessionId)
            if ok {
                streamingMessagesBySessionId.removeValue(forKey: sessionId)
                hostWorkingSessionIds.remove(sessionId)
                if var tr = transcriptsBySessionId[sessionId] {
                    tr.liveActivity?.isWorking = false
                    transcriptsBySessionId[sessionId] = tr
                }
                if let idx = sessions.firstIndex(where: { $0.id == sessionId }), sessions[idx].status == .running {
                    sessions[idx].status = .idle
                }
            }
        } catch {
            reportSessionError(error, sessionId: sessionId)
        }
    }

    public func addAttachment(for sessionId: String, jpegData: Data, filename: String) async {
        await addFileAttachment(
            for: sessionId,
            data: jpegData,
            mimeType: "image/jpeg",
            filename: filename,
            previewImageData: jpegData
        )
    }

    /// The host reads at most 55 MB per upload; the app stops a little short of that.
    nonisolated public static let maxAttachmentBytes = 50 * 1024 * 1024
    /// Maximum number of image, video, or file attachments allowed on a single composer message.
    nonisolated public static let maxAttachmentsPerMessage = 25

    nonisolated public static func oversizeAttachmentMessage(name: String, bytes: Int) -> String {
        let size = ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file)
        let limit = ByteCountFormatter.string(fromByteCount: Int64(maxAttachmentBytes), countStyle: .file)
        return "“\(name)” is \(size). The host accepts attachments up to \(limit)."
    }

    nonisolated public static func tooManyAttachmentsMessage() -> String {
        "You can attach up to \(maxAttachmentsPerMessage) items per message."
    }

    /// Immediately attaches any image, video, or file to the composer with an instant local preview
    /// while uploading raw binary bytes to `/api/attachments` in the background.
    public func addFileAttachment(
        for sessionId: String,
        data: Data,
        mimeType: String,
        filename: String,
        previewImageData: Data? = nil
    ) async {
        guard (draftAttachments[sessionId]?.count ?? 0) < Self.maxAttachmentsPerMessage else {
            attachmentNotice = Self.tooManyAttachmentsMessage()
            return
        }
        guard data.count <= Self.maxAttachmentBytes else {
            attachmentNotice = Self.oversizeAttachmentMessage(name: filename, bytes: data.count)
            return
        }
        let localId = UUID().uuidString
        let thumbDataUrl: String? = await Task.detached(priority: .userInitiated) {
            guard let imgBytes = previewImageData else { return nil }
            let thumb = ComposerView.downscaledJPEG(from: imgBytes, maxDimension: 220, quality: 0.72) ?? imgBytes
            return "data:image/jpeg;base64,\(thumb.base64EncodedString())"
        }.value

        let optimistic = ImageAttachment(
            id: localId,
            name: filename,
            path: "",
            mimeType: mimeType,
            previewDataUrl: thumbDataUrl,
            sizeBytes: data.count
        )
        var current = draftAttachments[sessionId] ?? []
        current.append(optimistic)
        draftAttachments[sessionId] = current
        uploadingAttachmentIds.insert(localId)
        if mimeType.lowercased().hasPrefix("image/") {
            mediaCache[localId] = data
            #if canImport(UIKit)
            SHMediaImageCache.shared.store(data: data, for: localId)
            #endif
        }

        let activeClient = client
        let uploadTask = Task<ImageAttachment?, Never> { [weak self] in
            defer {
                Task { @MainActor in
                    self?.uploadingAttachmentIds.remove(localId)
                    self?.attachmentUploadTasks.removeValue(forKey: localId)
                }
            }
            do {
                let uploaded = try await activeClient.uploadAttachmentData(data, mimeType: mimeType, filename: filename)
                let merged = ImageAttachment(
                    id: uploaded.id,
                    name: uploaded.name,
                    path: uploaded.path,
                    mimeType: uploaded.mimeType.isEmpty ? mimeType : uploaded.mimeType,
                    previewDataUrl: thumbDataUrl,
                    sizeBytes: uploaded.sizeBytes ?? data.count
                )
                if !uploaded.path.isEmpty, mimeType.lowercased().hasPrefix("image/") {
                    await MainActor.run {
                        self?.mediaCache[uploaded.path] = data
                        #if canImport(UIKit)
                        SHMediaImageCache.shared.store(data: data, for: uploaded.path)
                        #endif
                    }
                }
                await MainActor.run {
                    guard let self, var list = self.draftAttachments[sessionId],
                          let idx = list.firstIndex(where: { $0.id == localId }) else { return }
                    list[idx] = merged
                    self.draftAttachments[sessionId] = list
                }
                return merged
            } catch {
                await MainActor.run {
                    guard let self else { return }
                    // A file that never reached the host has no path to send, so drop its chip
                    // and say why instead of leaving a chip that would be silently ignored.
                    if var list = self.draftAttachments[sessionId] {
                        list.removeAll { $0.id == localId }
                        self.draftAttachments[sessionId] = list
                    }
                    if !(error is CancellationError) {
                        self.attachmentNotice = "“\(filename)” could not be uploaded. \(error.localizedDescription)"
                    }
                }
                return nil
            }
        }
        attachmentUploadTasks[localId] = uploadTask
    }

    public var unreadSessionCount: Int {
        sessions.reduce(into: 0) { count, s in
            if !s.id.hasPrefix("master:"), s.status != .archived, !s.hidden, s.isUnread {
                count += 1
            }
        }
    }

    public var effectiveAppIconBadgeCount: Int {
        appIconBadgeEnabled ? unreadSessionCount : 0
    }

    public func syncAppIconBadge() {
        PushNotificationCoordinator.shared.setAppIconBadge(effectiveAppIconBadgeCount)
    }

    public var allWorkingSessionIds: Set<String> {
        var ids = hostWorkingSessionIds
        ids.formUnion(streamingMessagesBySessionId.keys)
        ids.formUnion(sendingSessionIds)
        for (sid, transcript) in transcriptsBySessionId where transcript.liveActivity?.isWorking == true {
            ids.insert(sid)
        }
        for session in sessions where !session.id.hasPrefix("master:") && session.status == .running {
            ids.insert(session.id)
        }
        return ids
    }

    public func syncLiveActivity(isForeground: Bool = true) {
        LiveActivityManager.shared.syncFromStore(isForeground: isForeground)
    }

    public func handleAppBecameActiveForLiveActivity() {
        LiveActivityManager.shared.dismissCompletedActivitiesOnAppOpen()
        LiveActivityManager.shared.syncFromStore(isForeground: true)
    }

    public func setLiveActivitiesEnabled(_ enabled: Bool) {
        liveActivitiesEnabled = enabled
        defaults.set(enabled, forKey: StorageKey.liveActivitiesEnabled)
        if enabled {
            LiveActivityManager.shared.syncTokensToRelayIfNeeded()
            syncLiveActivity(isForeground: true)
        } else {
            LiveActivityManager.shared.endAllImmediately(clearRelayTokens: true)
        }
        Task {
            await PushNotificationCoordinator.shared.syncLiveActivitiesPreferenceOnHost()
            PushNotificationCoordinator.shared.syncCurrentTokenIfAvailable()
        }
    }

    public func setAppIconBadgeEnabled(_ enabled: Bool) {
        appIconBadgeEnabled = enabled
        defaults.set(enabled, forKey: StorageKey.appIconBadgeEnabled)
        syncAppIconBadge()
        Task {
            if enabled {
                _ = await PushNotificationCoordinator.shared.requestAuthorizationAndRegister()
            }
            PushNotificationCoordinator.shared.syncCurrentTokenIfAvailable()
        }
    }

    public func setPushNotificationsEnabled(_ enabled: Bool) {
        pushNotificationsEnabled = enabled
        defaults.set(enabled, forKey: StorageKey.pushEnabled)
        Task {
            if enabled {
                _ = await PushNotificationCoordinator.shared.requestAuthorizationAndRegister()
            }
            PushNotificationCoordinator.shared.syncCurrentTokenIfAvailable()
        }
    }

    public func registerPushDeviceOnHost(
        rid: String,
        relayUrl: String,
        enabled: Bool,
        badgeEnabled: Bool? = nil,
        liveActivitiesEnabled: Bool? = nil
    ) async {
        _ = await client.registerPushDevice(
            rid: rid,
            relayUrl: relayUrl,
            enabled: enabled,
            badgeEnabled: badgeEnabled ?? appIconBadgeEnabled,
            liveActivitiesEnabled: liveActivitiesEnabled ?? self.liveActivitiesEnabled
        )
    }

    public func sendTestPushNotification() async -> Bool {
        do {
            return try await client.sendTestPush()
        } catch {
            reportError(error)
            return false
        }
    }

    public func removeAttachment(for sessionId: String, attachmentId: String) {
        attachmentUploadTasks[attachmentId]?.cancel()
        attachmentUploadTasks.removeValue(forKey: attachmentId)
        uploadingAttachmentIds.remove(attachmentId)
        draftAttachments[sessionId]?.removeAll(where: { $0.id == attachmentId })
    }

    // MARK: - Session Organization

    public func togglePin(_ session: UnifiedSession) async {
        let nextPinned = !session.pinned
        let actionType: OrganizeAction.ActionType = nextPinned ? .pin : .unpin
        mutateSession(session.id) { $0.pinned = nextPinned }
        do {
            _ = try await client.organize(actions: [OrganizeAction(type: actionType, sessionId: session.id)])
            mutateSession(session.id) { $0.pinned = nextPinned }
        } catch {
            reportError(error)
        }
    }

    public func togglePinToTop(_ session: UnifiedSession) async {
        let nextTop = !session.pinnedToTop
        let actionType: OrganizeAction.ActionType = nextTop ? .pinTop : .unpinTop
        mutateSession(session.id) {
            $0.pinnedToTop = nextTop
            if nextTop { $0.pinned = true }
        }
        do {
            _ = try await client.organize(actions: [OrganizeAction(type: actionType, sessionId: session.id)])
            mutateSession(session.id) {
                $0.pinnedToTop = nextTop
                if nextTop { $0.pinned = true }
            }
        } catch {
            reportError(error)
        }
    }

    /// Forks a session with its harness's native fork, then opens the new thread (as soon as
    /// the host lists it).
    public func forkSession(_ session: UnifiedSession) async {
        do {
            let res = try await client.forkSession(sessionId: session.id)
            if res.ok, let newId = res.sessionId {
                openSessionFromNotification(newId)
            } else {
                lastError = "Couldn't fork \"\(session.displayTitle)\": \(res.error ?? "unknown error")"
            }
        } catch {
            reportError(error)
        }
    }

    /// The harness's own sections for a session's harness, as the desktop lists them: named
    /// sections by order, then Ungrouped.
    public func availableSections(for group: HarnessGroupOrMaster) -> [(label: String, order: Int)] {
        var info: [String: (order: Int, latest: Double)] = [:]
        for s in sessions where s.harnessGroup == group {
            guard let name = s.nativeSection, !name.isEmpty, name != "Ungrouped" else { continue }
            let order = s.nativeSectionOrder ?? 500
            if let prev = info[name] {
                info[name] = (min(prev.order, order), max(prev.latest, s.updatedAt))
            } else {
                info[name] = (order, s.updatedAt)
            }
        }
        let named = info.sorted { a, b in
            a.value.order != b.value.order ? a.value.order < b.value.order : a.value.latest > b.value.latest
        }.map { (label: $0.key, order: $0.value.order) }
        return named + [(label: "Ungrouped", order: 9999)]
    }

    /// Moves a session into one of its harness's sections (nil = Ungrouped), like the desktop.
    public func moveToSection(_ session: UnifiedSession, section: String?, order: Int) async {
        mutateSession(session.id) { item in
            item.nativeSection = section ?? "Ungrouped"
            item.nativeSectionOrder = section == nil ? 9999 : order
        }
        scheduleSnapshotPersist()
        var actions: [OrganizeAction] = []
        if session.pinned { actions.append(OrganizeAction(type: .unpin, sessionId: session.id)) }
        actions.append(OrganizeAction(type: .moveSection, sessionId: session.id, sectionName: section, sectionOrder: order))
        do {
            _ = try await client.organize(actions: actions)
        } catch {
            reportError(error)
        }
    }

    public func archiveSession(_ session: UnifiedSession) async {
        let prevStatus = session.status
        let prevHidden = session.hidden
        let prevIsLive = session.isLive
        pendingArchivedSessionIds[session.id] = PendingArchiveOverride(
            markArchived: true,
            createdAt: Date(),
            acknowledgedAt: nil,
            serverAcknowledged: false
        )
        mutateSession(session.id) {
            $0.status = .archived
            $0.hidden = true
            $0.isLive = false
        }
        let wasActive = selectedSessionId == session.id || detailRoute == .session(session.id)
        if wasActive {
            selectedSessionId = nil
            detailRoute = nil
            // Stop watching in the background so it never delays or blocks the archive request.
            Task { [client] in
                await client.watchSession(sessionId: nil, limit: 80)
            }
        }
        do {
            let res = try await client.archiveSession(sessionId: session.id, killTmux: false)
            if !res.ok {
                // Fall back to explicit local hide when host archive reports failure.
                _ = try await client.organize(actions: [OrganizeAction(type: .hideSession, sessionId: session.id)])
            }
            if var pending = pendingArchivedSessionIds[session.id] {
                pending.serverAcknowledged = true
                pending.acknowledgedAt = Date()
                pendingArchivedSessionIds[session.id] = pending
            }
            mutateSession(session.id) {
                $0.status = .archived
                $0.hidden = true
                $0.isLive = false
            }
        } catch {
            // Best-effort hide fallback before giving up and reverting.
            if (try? await client.organize(actions: [OrganizeAction(type: .hideSession, sessionId: session.id)])) != nil {
                if var pending = pendingArchivedSessionIds[session.id] {
                    pending.serverAcknowledged = true
                    pending.acknowledgedAt = Date()
                    pendingArchivedSessionIds[session.id] = pending
                }
                return
            }
            pendingArchivedSessionIds.removeValue(forKey: session.id)
            mutateSession(session.id) {
                $0.status = prevStatus
                $0.hidden = prevHidden
                $0.isLive = prevIsLive
            }
            reportError(error)
        }
    }

    public func toggleHideSession(_ session: UnifiedSession) async {
        let nextHidden = !session.hidden
        let actionType: OrganizeAction.ActionType = nextHidden ? .hideSession : .unhideSession
        if nextHidden {
            pendingArchivedSessionIds[session.id] = PendingArchiveOverride(
                markArchived: false,
                createdAt: Date(),
                acknowledgedAt: nil,
                serverAcknowledged: false
            )
        } else {
            pendingArchivedSessionIds.removeValue(forKey: session.id)
        }
        mutateSession(session.id) { $0.hidden = nextHidden }
        let wasActive = selectedSessionId == session.id || detailRoute == .session(session.id)
        if wasActive && nextHidden && !showHidden {
            selectedSessionId = nil
            detailRoute = nil
            Task { [client] in
                await client.watchSession(sessionId: nil, limit: 80)
            }
        }
        do {
            _ = try await client.organize(actions: [OrganizeAction(type: actionType, sessionId: session.id)])
            if nextHidden, var pending = pendingArchivedSessionIds[session.id] {
                pending.serverAcknowledged = true
                pending.acknowledgedAt = Date()
                pendingArchivedSessionIds[session.id] = pending
            }
            mutateSession(session.id) { $0.hidden = nextHidden }
        } catch {
            if nextHidden {
                pendingArchivedSessionIds.removeValue(forKey: session.id)
            }
            mutateSession(session.id) { $0.hidden = !nextHidden }
            reportError(error)
        }
    }

    private var isCatalogFresh: Bool {
        guard let catalog else { return false }
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        return (nowMs - catalog.updatedAt) < 300_000
    }

    public func refreshCatalogIfNeeded(for group: HarnessGroup) async {
        let nowMs = Date().timeIntervalSince1970 * 1000.0
        let existing = catalog?.models(for: group) ?? []
        let ageMs = catalog.map { nowMs - $0.updatedAt } ?? .infinity
        if !existing.isEmpty && ageMs < 120_000 {
            return
        }
        if let fetched = try? await client.fetchCatalog(force: existing.isEmpty), catalog != fetched {
            catalog = fetched
            scheduleSnapshotPersist()
        }
    }

    /// Preserves in-flight or freshly acknowledged local model/effort and archive/hide commits across
    /// incoming bootstrap/SSE snapshots so stale server state never flashes the UI back to the prior value.
    func reconcilePendingModelOverrides(on incoming: [UnifiedSession], now: Date = Date()) -> [UnifiedSession] {
        if !pendingArchivedSessionIds.isEmpty {
            let incomingIds = Set(incoming.map(\.id))
            for (sid, pending) in pendingArchivedSessionIds where pending.serverAcknowledged && !incomingIds.contains(sid) {
                pendingArchivedSessionIds.removeValue(forKey: sid)
            }
        }
        guard !pendingModelOverrides.isEmpty || !pendingArchivedSessionIds.isEmpty else { return incoming }
        return incoming.map { reconcilePendingModelOverride(on: $0, now: now) }
    }

    func reconcilePendingModelOverride(on incoming: UnifiedSession, now: Date = Date()) -> UnifiedSession {
        var result = incoming

        if let pendingArchive = pendingArchivedSessionIds[result.id] {
            let alreadyApplied = result.hidden || (pendingArchive.markArchived && result.status == .archived)
            if alreadyApplied && pendingArchive.serverAcknowledged {
                pendingArchivedSessionIds.removeValue(forKey: result.id)
            } else {
                let referenceDate = pendingArchive.acknowledgedAt ?? pendingArchive.createdAt
                let withinGrace = !pendingArchive.serverAcknowledged
                    || now.timeIntervalSince(referenceDate) < Self.archiveOverrideGraceSeconds
                if withinGrace {
                    result.hidden = true
                    if pendingArchive.markArchived {
                        result.status = .archived
                        result.isLive = false
                    }
                } else {
                    pendingArchivedSessionIds.removeValue(forKey: result.id)
                }
            }
        }

        guard let pending = pendingModelOverrides[result.id] else { return result }

        let modelMatches: Bool = {
            guard let targetModel = pending.model else { return true }
            return result.model?.lowercased() == targetModel.lowercased()
        }()
        let effortMatches: Bool = {
            guard let targetEffort = pending.reasoningEffort else { return true }
            return result.reasoningEffort?.lowercased() == targetEffort.lowercased()
        }()

        if modelMatches && effortMatches && pending.serverAcknowledged {
            pendingModelOverrides.removeValue(forKey: result.id)
            return result
        }

        let referenceDate = pending.acknowledgedAt ?? pending.createdAt
        let withinGrace = !pending.serverAcknowledged
            || now.timeIntervalSince(referenceDate) < Self.modelOverrideGraceSeconds
        guard withinGrace else {
            pendingModelOverrides.removeValue(forKey: result.id)
            return result
        }

        if let targetModel = pending.model {
            result.model = targetModel
        }
        if let targetEffort = pending.reasoningEffort {
            result.reasoningEffort = targetEffort
        }
        return result
    }

    /// Synchronously applies the optimistic model/effort update on `@MainActor` (so closing the
    /// popover updates the composer pill in the exact same frame with zero flash), then serializes
    /// the server sync per session so rapid commits never arrive out of order.
    @discardableResult
    public func commitSessionModel(sessionId: String, model: String?, reasoningEffort: String?) -> Task<Void, Never> {
        modelOverrideGeneration &+= 1
        let gen = modelOverrideGeneration
        let now = Date()
        pendingModelOverrides[sessionId] = PendingModelOverride(
            generation: gen,
            model: model,
            reasoningEffort: reasoningEffort,
            createdAt: now,
            acknowledgedAt: nil,
            serverAcknowledged: false
        )
        mutateSession(sessionId) { session in
            if let model { session.model = model }
            if let reasoningEffort { session.reasoningEffort = reasoningEffort }
        }

        let previousTask = pendingModelSyncTasks[sessionId]
        let nextTask = Task { [weak self] in
            if let previousTask {
                await previousTask.value
            }
            guard let self else { return }
            // If a newer local commit superseded this one while waiting, skip the stale request.
            guard self.pendingModelOverrides[sessionId]?.generation == gen else { return }

            let action = OrganizeAction(
                type: .setModel,
                sessionId: sessionId,
                model: model,
                reasoningEffort: reasoningEffort
            )
            do {
                _ = try await self.client.organize(actions: [action])
                guard var current = self.pendingModelOverrides[sessionId], current.generation == gen else {
                    return
                }
                current.serverAcknowledged = true
                current.acknowledgedAt = Date()
                self.pendingModelOverrides[sessionId] = current
                self.mutateSession(sessionId) { session in
                    if let model { session.model = model }
                    if let reasoningEffort { session.reasoningEffort = reasoningEffort }
                }
            } catch {
                if self.pendingModelOverrides[sessionId]?.generation == gen {
                    self.pendingModelOverrides.removeValue(forKey: sessionId)
                    self.reportSessionError(error, sessionId: sessionId)
                }
            }
        }
        pendingModelSyncTasks[sessionId] = nextTask
        return nextTask
    }

    public func setSessionModel(sessionId: String, model: String?, reasoningEffort: String?) async {
        let task = commitSessionModel(sessionId: sessionId, model: model, reasoningEffort: reasoningEffort)
        await task.value
    }

    // MARK: - YapYap Voice Dictation

    /// Selects which paired machine voice dictation routes through (`nil` follows the active machine).
    public func setDictationMachine(_ machineId: String?) async {
        let normalized: String? = {
            guard let id = machineId?.trimmingCharacters(in: .whitespacesAndNewlines),
                  !id.isEmpty,
                  machines.contains(where: { $0.id == id }) else {
                return nil
            }
            return id
        }()
        let changed = dictationMachineId != normalized
        dictationMachineId = normalized
        dictationConfigGeneration &+= 1
        if changed {
            await teardownDedicatedDictationClient()
            dictationStatus = nil
        }
        await refreshDictationStatus()
    }

    private func teardownDedicatedDictationClient() async {
        dictationClientCache = nil
        if let oldProxy = dictationTailcatProxy {
            dictationTailcatProxy = nil
            await oldProxy.stop()
        }
    }

    private func clearDedicatedDictationClientSync() {
        dictationClientCache = nil
        if let oldProxy = dictationTailcatProxy {
            dictationTailcatProxy = nil
            Task { await oldProxy.stop() }
        }
    }

    /// Resolves the client that handles voice dictation — either the active machine's client
    /// (default) or a warm client targeting the dedicated machine pinned in Settings.
    private func resolveDictationClient(forceReconnect: Bool = false) async -> any SuperHarnessClientProtocol {
        guard isUsingDedicatedDictationMachine,
              let targetId = dictationMachineId,
              let machine = machines.first(where: { $0.id == targetId }) else {
            return client
        }
        let token = keychain.loadToken(for: machine.tokenAccount) ?? ""
        if !forceReconnect, let cached = dictationClientCache, cached.machineId == machine.id {
            return cached.client
        }
        if let factory = clientFactory {
            let built = factory(machine, token)
            dictationClientCache = (machineId: machine.id, client: built)
            return built
        }
        guard !token.isEmpty else { return client }

        let configGen = dictationConfigGeneration
        let expectedId = machine.id.hasPrefix("legacy-") ? "" : machine.id
        let tailscaleCandidates = Self.tailscaleCandidateURLs(for: machine)

        // 1. Prefer direct Tailscale when reachable (fast, low-jitter uploads).
        if !tailscaleCandidates.isEmpty {
            let probeService = transportProbeService ?? HTTPPairingService(infoTimeout: 3.5)
            if let hit = try? await PairingFlow.firstReachable(
                tailscaleCandidates,
                expectedHostId: expectedId,
                service: probeService
            ) {
                guard dictationConfigGeneration == configGen else { return client }
                if let oldProxy = dictationTailcatProxy {
                    dictationTailcatProxy = nil
                    await oldProxy.stop()
                    guard dictationConfigGeneration == configGen else { return client }
                }
                let built = liveClientBuilder?(hit.url, token, .tailscale)
                    ?? LiveSuperHarnessClient(baseURL: hit.url, token: token, transport: .tailscale)
                dictationClientCache = (machineId: machine.id, client: built)
                return built
            }
            guard dictationConfigGeneration == configGen else { return client }
        }

        // 2. Fall back to Tailcat when away from home without direct Tailscale.
        if let tcAddr = machine.tailcatAddress, !tcAddr.isEmpty {
            let port = UInt16(clamping: machine.remotePort ?? PairingLink.defaultPort)
            let proxy: any TailcatProxyProtocol
            let reused: Bool
            if !forceReconnect,
               let existing = dictationTailcatProxy,
               existing.tailcatAddress == tcAddr,
               existing.remotePort == port {
                proxy = existing
                reused = true
            } else {
                if let oldProxy = dictationTailcatProxy {
                    dictationTailcatProxy = nil
                    await oldProxy.stop()
                    guard dictationConfigGeneration == configGen else { return client }
                }
                proxy = makeTailcatProxy(address: tcAddr, port: port)
                dictationTailcatProxy = proxy
                reused = false
            }
            let proxyURL: URL? = reused
                ? (try? await proxy.ensureReady(forceRecreateListener: false))
                : (try? await proxy.ensureReady(forceRecreateListener: forceReconnect))
            guard dictationConfigGeneration == configGen else {
                if dictationTailcatProxy === proxy { dictationTailcatProxy = nil }
                await proxy.stop()
                return client
            }
            if let proxyURL {
                let built = liveClientBuilder?(proxyURL, token, .tailcat)
                    ?? LiveSuperHarnessClient(baseURL: proxyURL, token: token, transport: .tailcat)
                dictationClientCache = (machineId: machine.id, client: built)
                return built
            }
        }

        // 3. Direct non-loopback fallback URL (LAN or legacy address).
        if let url = Self.allCandidateURLs(for: machine).first(where: { !MobileTransport.isLoopbackHost($0.host ?? "") }) {
            let resolved = MobileTransport.classify(url: url)
            let built = liveClientBuilder?(url, token, resolved)
                ?? LiveSuperHarnessClient(baseURL: url, token: token, transport: resolved)
            dictationClientCache = (machineId: machine.id, client: built)
            return built
        }

        return client
    }

    /// Synchronous best-effort dictation client for live AAC streaming on mic tap.
    /// Returns the warm resolved dedicated client when ready (or `clientFactory` in tests),
    /// and `nil` only when a dedicated machine hasn't been probed yet (in which case
    /// `DictationController` seamlessly falls back to buffered `transcribeDictation` while
    /// `prewarmDictation()` probes Tailscale / Tailcat without poisoning the cache).
    private func synchronousDictationClient() -> (any SuperHarnessClientProtocol)? {
        guard isUsingDedicatedDictationMachine,
              let targetId = dictationMachineId,
              let machine = machines.first(where: { $0.id == targetId }) else {
            return client
        }
        if let cached = dictationClientCache, cached.machineId == machine.id {
            return cached.client
        }
        if let factory = clientFactory {
            let token = keychain.loadToken(for: machine.tokenAccount) ?? ""
            let built = factory(machine, token)
            dictationClientCache = (machineId: machine.id, client: built)
            return built
        }
        return nil
    }

    public func refreshDictationStatus() async {
        let machineGen = machineSwitchGeneration
        let dictGen = dictationConfigGeneration
        let dedicated = isUsingDedicatedDictationMachine
        isCheckingDictation = true
        defer {
            if dictationConfigGeneration == dictGen && (dedicated || machineSwitchGeneration == machineGen) {
                isCheckingDictation = false
            }
        }
        let targetClient = await resolveDictationClient()
        guard dictationConfigGeneration == dictGen && (dedicated || machineSwitchGeneration == machineGen) else { return }
        let status = await targetClient.fetchDictationStatus()
        guard dictationConfigGeneration == dictGen && (dedicated || machineSwitchGeneration == machineGen) else { return }
        dictationStatus = status
    }

    /// Called when the mic is tapped. One cheap status request opens the phone → host connection
    /// (and the host → dictation server one) during recording, so the audio upload after "stop"
    /// does not also pay for connection setup.
    public func prewarmDictation() async {
        let machineGen = machineSwitchGeneration
        let dictGen = dictationConfigGeneration
        let dedicated = isUsingDedicatedDictationMachine
        let targetClient = await resolveDictationClient()
        if let status = await targetClient.fetchDictationStatus(),
           dictationConfigGeneration == dictGen,
           (dedicated || machineSwitchGeneration == machineGen) {
            dictationStatus = status
        }
    }

    public func transcribeDictation(
        wavData: Data,
        onProgress: (@Sendable (Double) -> Void)? = nil
    ) async throws -> String {
        let targetClient = await resolveDictationClient()
        do {
            return try await targetClient.transcribeAudio(wavData: wavData, onProgress: onProgress)
        } catch {
            // If a dedicated dictation machine's cached direct URL failed (e.g. Tailscale dropped),
            // renegotiate transport once (e.g. to Tailcat) so the user doesn't lose their recording.
            guard isUsingDedicatedDictationMachine, !Task.isCancelled else { throw error }
            let retryClient = await resolveDictationClient(forceReconnect: true)
            return try await retryClient.transcribeAudio(wavData: wavData, onProgress: onProgress)
        }
    }

    public func startStreamingDictationUpload(
        contentType: String,
        onBytesUploaded: @escaping @Sendable (Int64) -> Void
    ) -> (any DictationUploadStream)? {
        guard let targetClient = synchronousDictationClient() else { return nil }
        return targetClient.startStreamingDictationUpload(
            contentType: contentType,
            onBytesUploaded: onBytesUploaded
        )
    }

    public func startSession(_ request: StartSessionRequest) async -> String? {
        do {
            let resp = try await client.startSession(request)
            sessionNotices.removeValue(forKey: Self.newThreadDraftKey)
            guard resp.ok else {
                // Shown on the New Chat page, where the session was being started.
                reportSessionError(resp.error ?? "Failed to start session", sessionId: Self.newThreadDraftKey)
                return nil
            }
            if let sid = resp.sessionId {
                let now = Date().timeIntervalSince1970 * 1000.0
                if let prompt = request.prompt?.trimmingCharacters(in: .whitespacesAndNewlines), !prompt.isEmpty {
                    let seed = PendingOutgoingMessage(
                        text: prompt,
                        createdAt: now,
                        state: .sent
                    )
                    var pending = pendingOutgoingBySessionId[sid] ?? []
                    pending.append(seed)
                    pendingOutgoingBySessionId[sid] = pending
                }
                if request.model != nil || request.reasoningEffort != nil {
                    modelOverrideGeneration &+= 1
                    let nowDate = Date()
                    pendingModelOverrides[sid] = PendingModelOverride(
                        generation: modelOverrideGeneration,
                        model: request.model,
                        reasoningEffort: request.reasoningEffort,
                        createdAt: nowDate,
                        acknowledgedAt: nowDate,
                        serverAcknowledged: true
                    )
                }
                if !sessions.contains(where: { $0.id == sid }) {
                    let project = (request.cwd.trimmingCharacters(in: CharacterSet(charactersIn: "/")) as NSString).lastPathComponent
                    let placeholder = UnifiedSession(
                        id: sid,
                        harness: request.harness.kind,
                        harnessGroup: request.harness.kind.groupOrMaster,
                        title: request.title ?? request.prompt.map { String($0.prefix(60)) } ?? "New \(request.harness.label) session",
                        preview: request.prompt ?? "",
                        cwd: request.cwd,
                        projectName: project.isEmpty ? "Workspace" : project,
                        model: request.model,
                        reasoningEffort: request.reasoningEffort,
                        status: request.prompt == nil ? .idle : .running,
                        isLive: true,
                        createdAt: now,
                        updatedAt: now
                    )
                    if sessions.first?.isMaster == true {
                        sessions.insert(placeholder, at: 1)
                    } else {
                        sessions.insert(placeholder, at: 0)
                    }
                } else if request.model != nil || request.reasoningEffort != nil {
                    mutateSession(sid) { session in
                        if let model = request.model { session.model = model }
                        if let effort = request.reasoningEffort { session.reasoningEffort = effort }
                    }
                }
                selectSession(sid)
                if connectionMode == .live {
                    Task { [weak self] in
                        await self?.resync()
                    }
                }
                return sid
            }
        } catch {
            reportSessionError(error, sessionId: Self.newThreadDraftKey)
        }
        return nil
    }

    /// The desktop's "Enable <harness>" setting. A harness the host has not listed is enabled.
    public func isHarnessEnabled(_ harness: HarnessGroup) -> Bool {
        settings.enabledHarnesses?[harness.rawValue] ?? true
    }

    /// True when the harness is enabled, installed on the paired desktop, can start new threads,
    /// and is not flagged as logged out. Before the first bootstrap populates `harnesses`, falls
    /// back to `isHarnessEnabled(_:)` so cold launches stay usable.
    public func isHarnessAvailableToStart(_ harness: HarnessGroup) -> Bool {
        guard isHarnessEnabled(harness) else { return false }
        guard !harnesses.isEmpty else { return true }
        guard let detection = harnesses.first(where: { $0.id == harness }) else { return false }
        guard detection.installed, detection.capabilities.canStartNew else { return false }
        if detection.auth?.loggedIn == false { return false }
        return true
    }

    /// Harnesses offered in the New Chat / New Session picker: only enabled, installed,
    /// startable, and signed-in harnesses.
    public var pickableStartHarnesses: [StartHarnessKind] {
        StartHarnessKind.pickable.filter { isHarnessAvailableToStart($0.harnessGroup) }
    }

    /// Installed and enabled harnesses on the paired desktop that require terminal sign-in.
    public var harnessesNeedingLogin: [HarnessDetection] {
        harnesses.filter {
            isHarnessEnabled($0.id)
                && $0.installed
                && $0.capabilities.canStartNew
                && $0.auth?.loggedIn == false
        }
    }

    /// Harnesses tiled in the New Chat grid: enabled, installed, startable harnesses,
    /// with signed-in harnesses first and any desktop-sign-in-required harnesses tiled
    /// alongside them (rendered disabled until signed in on the desktop).
    public var draftDisplayHarnesses: [StartHarnessKind] {
        guard !harnesses.isEmpty else {
            return StartHarnessKind.pickable.filter { isHarnessEnabled($0.harnessGroup) }
        }
        let ready = pickableStartHarnesses
        let readySet = Set(ready)
        let needsLogin = StartHarnessKind.pickable.filter { kind in
            guard !readySet.contains(kind) else { return false }
            let group = kind.harnessGroup
            guard isHarnessEnabled(group),
                  let detection = harnesses.first(where: { $0.id == group })
            else { return false }
            return detection.installed
                && detection.capabilities.canStartNew
                && detection.auth?.loggedIn == false
        }
        return ready + needsLogin
    }

    /// Returns the desktop detection when `harness` is enabled, installed, startable, and
    /// currently requires sign-in on the paired desktop.
    public func signInRequiredDetection(for harness: HarnessGroup) -> HarnessDetection? {
        harnessesNeedingLogin.first { $0.id == harness }
    }

    /// Resolves a valid startable harness for New Chat, preferring `preferred`, then the
    /// currently stored draft harness, and otherwise the first available harness.
    public func resolvedStartHarness(preferred: HarnessGroup? = nil) -> StartHarnessKind? {
        if let preferred, isHarnessAvailableToStart(preferred) {
            return preferred.defaultStartHarness
        }
        if isHarnessAvailableToStart(newThreadConfig.harness.harnessGroup) {
            return newThreadConfig.harness
        }
        return pickableStartHarnesses.first
    }

    /// The harnesses the bottom dock shows: the saved order without the disabled ones.
    public var dockHarnesses: [HarnessGroup] {
        harnessOrder.filter { isHarnessEnabled($0) }
    }

    /// Changes the desktop's own setting (settings.enabledHarnesses), sending the full map so
    /// the host never sees a partial one.
    public func setHarnessEnabled(_ harness: HarnessGroup, enabled: Bool) async {
        // A disabled harness leaves the dock, so the list must not stay filtered to it.
        if !enabled, selectedHarnessFilter == harness { selectedHarnessFilter = nil }
        var map: [String: Bool] = [:]
        for group in HarnessGroup.allCases { map[group.rawValue] = isHarnessEnabled(group) }
        for (key, value) in settings.enabledHarnesses ?? [:] where map[key] == nil { map[key] = value }
        map[harness.rawValue] = enabled
        let previous = settings.enabledHarnesses
        settings.enabledHarnesses = map
        do {
            if let updated = try await client.updateSettings(enabledHarnesses: map) {
                settings.enabledHarnesses = updated.enabledHarnesses ?? map
            }
        } catch {
            settings.enabledHarnesses = previous
            reportError(error)
        }
    }

    /// Harnesses the Master Orchestrator can run on (matches desktop MASTER_ENGINE_HARNESSES).
    public static let masterEngineHarnesses: [HarnessGroup] = [.claude, .codex, .antigravity, .muse]

    /// Master Orchestrator engines that are enabled, installed, startable, and signed in.
    public var availableMasterHarnesses: [HarnessGroup] {
        Self.masterEngineHarnesses.filter { isHarnessAvailableToStart($0) }
    }

    /// Effective Master Orchestrator harness and model, falling back to the first available engine
    /// if the saved harness is unavailable or disabled.
    public var effectiveMasterEngine: (harness: HarnessGroup, model: String) {
        let configuredHarness = settings.master?.harnessGroup ?? .claude
        let configuredModel = settings.master?.model.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        let available = availableMasterHarnesses
        if available.contains(configuredHarness) || available.isEmpty {
            return (configuredHarness, configuredModel)
        }
        return (available[0], "")
    }

    /// Switches the Master Orchestrator's harness and/or model on the paired host via POST /api/settings.
    public func setMasterEngine(harness: HarnessGroup, model: String) async {
        let trimmedModel = model.trimmingCharacters(in: .whitespacesAndNewlines)
        let previousMaster = settings.master
        let previousSessions = sessions
        var nextMaster = settings.master ?? MasterEngineConfig()
        nextMaster.harness = harness.rawValue
        nextMaster.model = trimmedModel
        settings.master = nextMaster
        if let idx = sessions.firstIndex(where: { $0.isMaster }) {
            sessions[idx].model = trimmedModel.isEmpty ? "\(harness.rawValue) (default)" : trimmedModel
            sessions[idx].preview = "Engine: \(harness.rawValue) • Full Superharness MCP control"
        }
        scheduleSnapshotPersist()
        do {
            if let updated = try await client.updateSettings(
                masterHarness: harness.rawValue,
                masterModel: trimmedModel
            ) {
                settings = updated
                scheduleSnapshotPersist()
            }
        } catch {
            settings.master = previousMaster
            sessions = previousSessions
            reportError(error)
        }
    }

    public func controlHarness(_ harness: HarnessGroup, action: HarnessControlAction) async {
        do {
            let resp = try await client.controlHarness(harness: harness, action: action)
            if !resp.ok, let err = resp.error {
                lastError = err
            }
        } catch {
            reportError(error)
        }
    }

    // MARK: - Pairing

    /// A name the desktop can show in its paired-devices list.
    public var deviceName: String {
        #if canImport(UIKit)
        return UIDevice.current.name
        #else
        return "iPhone"
        #endif
    }

    /// Stable per install, so pairing the same phone twice replaces its entry on the desktop.
    public var deviceId: String {
        if let saved = defaults.string(forKey: StorageKey.deviceId), !saved.isEmpty { return saved }
        let fresh = UUID().uuidString
        defaults.set(fresh, forKey: StorageKey.deviceId)
        return fresh
    }

    /// Checks which address reaches the desktop (negotiating Tailscale when both devices share
    /// a tailnet, otherwise defaulting to Tailcat), exchanges the 6-digit code for this phone's
    /// own token, stores it, and loads the sessions. Throws a `PairingError` to show.
    public func pair(
        candidates: [URL],
        expectedHostId: String,
        code: String,
        tailcatAddress: String? = nil,
        remotePort: Int? = nil
    ) async throws {
        let trimmedTC = tailcatAddress?.trimmingCharacters(in: .whitespacesAndNewlines)
        let tcAddr = (trimmedTC?.isEmpty == false) ? trimmedTC : nil
        let port = remotePort ?? candidates.first?.port ?? PairingLink.defaultPort

        // Start a temporary Tailcat loopback proxy when a `tc...` address is in the QR code so
        // pairing negotiation works even off-LAN and without system Tailscale installed.
        var tempProxy: (any TailcatProxyProtocol)?
        var proxyURL: URL?
        if let tcAddr, !usesMockPairing {
            let proxy = makeTailcatProxy(address: tcAddr, port: UInt16(clamping: port))
            if let url = try? await proxy.start() {
                tempProxy = proxy
                proxyURL = url
            }
        }

        // Preference order: Tailscale (direct tailnet) -> Tailcat (default zero-config) -> LAN.
        let tailscaleCandidates = candidates.filter { MobileTransport.classify(url: $0) == .tailscale }
        let lanCandidates = candidates.filter { MobileTransport.classify(url: $0) != .tailscale }
        var orderedCandidates: [URL] = tailscaleCandidates
        if let proxyURL { orderedCandidates.append(proxyURL) }
        orderedCandidates.append(contentsOf: lanCandidates)

        do {
            let grant = try await PairingFlow.pair(
                candidates: orderedCandidates,
                expectedHostId: expectedHostId,
                code: code,
                deviceName: deviceName,
                deviceId: deviceId,
                service: pairingService
            )
            let pairedViaProxy = (proxyURL != nil && grant.baseURL == proxyURL)
            let mergedCandidates = Array(
                NSOrderedSet(array: candidates.map(\.absoluteString) + grant.candidateURLs)
            ).compactMap { $0 as? String }
            let resolvedTC = grant.tailcatAddress ?? tcAddr
            let resolvedTransport: MobileTransport = pairedViaProxy
                ? .tailcat
                : (grant.transport == .tailscale ? .tailscale : (resolvedTC != nil ? .tailcat : grant.transport))

            // Prefer keeping a non-loopback canonical URL on the machine record alongside tcAddr.
            let canonicalURLString: String = {
                if !pairedViaProxy { return grant.baseURL.absoluteString }
                if let firstDirect = mergedCandidates.first { return firstDirect }
                return grant.baseURL.absoluteString
            }()

            var enrichedGrant = grant
            enrichedGrant.transport = resolvedTransport
            enrichedGrant.tailcatAddress = resolvedTC
            enrichedGrant.remotePort = grant.remotePort
            enrichedGrant.candidateURLs = mergedCandidates

            await completePairing(
                enrichedGrant,
                canonicalURLString: canonicalURLString,
                activeProxy: pairedViaProxy ? tempProxy : nil
            )
            if !pairedViaProxy, let tempProxy {
                await tempProxy.stop()
            }
        } catch {
            if let tempProxy {
                await tempProxy.stop()
            }
            throw error
        }
    }

    /// The desktop's name at an address, for confirming a manually typed address.
    public func pairingInfo(at url: URL) async -> PairInfo? {
        try? await pairingService.info(baseURL: url)
    }

    private func completePairing(
        _ grant: PairGrant,
        canonicalURLString: String? = nil,
        activeProxy: (any TailcatProxyProtocol)? = nil
    ) async {
        pairedHostName = grant.hostName
        pairedHostId = grant.hostId
        defaults.set(grant.hostName, forKey: StorageKey.pairedHostName)
        defaults.set(grant.hostId, forKey: StorageKey.pairedHostId)
        pairingNotice = nil
        lastError = nil

        let storedURL = canonicalURLString ?? grant.baseURL.absoluteString
        let machine = PairedMachine(
            id: grant.hostId.isEmpty ? "legacy-\(UUID().uuidString)" : grant.hostId,
            name: grant.hostName,
            urlString: storedURL,
            tailcatAddress: grant.tailcatAddress,
            remotePort: grant.remotePort,
            candidateURLs: grant.candidateURLs.isEmpty ? nil : grant.candidateURLs,
            transport: grant.transport
        )
        let previousMachineId = activeMachineId
        let isChangingMachine = !previousMachineId.isEmpty && previousMachineId != machine.id
        if isChangingMachine {
            stashCurrentMachineCache(
                for: previousMachineId,
                persistToDisk: connectionMode == .live && !usesMockMachines && !usesMockPairing
            )
        }
        machines = PairedMachines.upserting(machine, into: machines)
        try? keychain.saveToken(grant.token, for: machine.tokenAccount)
        activeMachineId = machine.id
        activeTransport = machine.effectiveTransport
        persistMachines()
        isAddMachineSheetPresented = false
        var hydration: MachineCacheHydration = .none
        if isChangingMachine {
            machineSwitchGeneration &+= 1
            clearTransientHostState()
            hydration = hydrateMachineCache(
                for: machine.id,
                hostURL: storedURL,
                allowDisk: !usesMockMachines && !usesMockPairing
            )
            if hydration == .none {
                clearMachineDomainState()
            }
            showMachineNotice(machine.displayName)
        }
        if let activeProxy, let liveProxyURL = await activeProxy.proxyURL {
            if let old = tailcatProxy { await old.stop() }
            tailcatProxy = activeProxy
            didInitialTransportNegotiation = true
            await applyConnectionSettings(
                mode: usesMockPairing ? .demo : .live,
                urlString: liveProxyURL.absoluteString,
                token: grant.token,
                transport: .tailcat,
                preserveTailcatProxy: true,
                preserveHydratedState: hydration != .none,
                preferLiteBootstrap: hydration == .memory
            )
        } else {
            didInitialTransportNegotiation = true
            await applyConnectionSettings(
                mode: usesMockPairing ? .demo : .live,
                urlString: storedURL,
                token: grant.token,
                transport: grant.transport,
                preserveHydratedState: hydration != .none,
                preferLiteBootstrap: hydration == .memory
            )
        }
        // The push relay key is derived from the token this phone uses, which just changed.
        PushNotificationCoordinator.shared.syncCurrentTokenIfAvailable()
    }

    private func makeLiveClient(
        baseURL: URL,
        token: String,
        transport: MobileTransport
    ) -> SuperHarnessClientProtocol {
        currentLiveClientBaseURL = baseURL
        if let builder = liveClientBuilder {
            return builder(baseURL, token, transport)
        }
        return LiveSuperHarnessClient(baseURL: baseURL, token: token, transport: transport)
    }

    private func makeTailcatProxy(address: String, port: UInt16) -> any TailcatProxyProtocol {
        if let factory = tailcatProxyFactory {
            return factory(address, port)
        }
        return TailcatLoopbackProxy(tailcatAddress: address, remotePort: port)
    }

    nonisolated static func allCandidateURLs(for machine: PairedMachine) -> [URL] {
        var raw = machine.candidateURLs ?? []
        if !machine.urlString.isEmpty { raw.append(machine.urlString) }
        var seen = Set<String>()
        return raw.compactMap { s -> URL? in
            let trimmed = s.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty, seen.insert(trimmed).inserted else { return nil }
            return try? LiveSuperHarnessClient.normalizeBaseURL(trimmed)
        }
    }

    /// Returns a machine's advertised Tailscale candidates ordered IPv4 first (immune to stale
    /// MagicDNS negative-cache right after VPN reconnect), followed by IPv6 and `*.ts.net` MagicDNS.
    nonisolated static func tailscaleCandidateURLs(for machine: PairedMachine) -> [URL] {
        let ts = allCandidateURLs(for: machine).filter { MobileTransport.classify(url: $0) == .tailscale }
        return ts.sorted { lhs, rhs in
            tailscaleCandidatePriority(lhs) < tailscaleCandidatePriority(rhs)
        }
    }

    private nonisolated static func tailscaleCandidatePriority(_ url: URL) -> Int {
        let host = (url.host ?? "").lowercased()
        let parts = host.split(separator: ".").compactMap { Int($0) }
        if parts.count == 4, parts[0] == 100, (64...127).contains(parts[1]) {
            return 0 // Tailscale IPv4 — no DNS dependency
        }
        if host.hasPrefix("fd7a:115c:a1e0:") {
            return 1 // Tailscale IPv6
        }
        return 2 // MagicDNS (*.ts.net)
    }

    private func tailscaleCandidateURLs(for machine: PairedMachine) -> [URL] {
        Self.tailscaleCandidateURLs(for: machine)
    }

    /// Negotiates the active transport for a paired machine:
    ///   1. If a Tailscale address reaches this desktop (same tailnet) -> use Tailscale.
    ///   2. Otherwise, if a Tailcat address is available -> ensure/recreate live Tailcat loopback proxy.
    ///   3. Otherwise -> fall back to a non-loopback direct URL (LAN or legacy setup without Tailcat).
    /// Returns `true` when the active client or transport changed.
    @discardableResult
    private func configureLiveTransport(
        for machine: PairedMachine,
        token: String,
        generation: UInt64,
        forceRecreateTailcatListener: Bool = false
    ) async -> Bool {
        let allCandidates = Self.allCandidateURLs(for: machine)
        let tailscaleCandidates = Self.tailscaleCandidateURLs(for: machine)
        let expectedId = machine.id.hasPrefix("legacy-") ? "" : machine.id

        // 1. Check whether we share a Tailscale network with this desktop.
        if !tailscaleCandidates.isEmpty {
            let probeService = transportProbeService ?? HTTPPairingService(infoTimeout: 4.5)
            if let hit = try? await PairingFlow.firstReachable(
                tailscaleCandidates,
                expectedHostId: expectedId,
                service: probeService
            ) {
                guard machineSwitchGeneration == generation else { return false }
                let alreadySameTailscale = activeTransport == .tailscale
                    && tailcatProxy == nil
                    && currentLiveClientBaseURL == hit.url
                if let old = tailcatProxy {
                    tailcatProxy = nil
                    await old.stop()
                    guard machineSwitchGeneration == generation else { return false }
                }
                updateActiveMachineTransport(.tailscale, canonicalURL: hit.url.absoluteString)
                if !alreadySameTailscale {
                    client = makeLiveClient(baseURL: hit.url, token: token, transport: .tailscale)
                    return true
                }
                return false
            }
            guard machineSwitchGeneration == generation else { return false }
        }

        // 2. Not on Tailscale (or Tailscale unreachable): use Tailcat by default when available.
        if let tcAddr = machine.tailcatAddress, !tcAddr.isEmpty {
            let port = UInt16(clamping: machine.remotePort ?? PairingLink.defaultPort)
            let proxy: any TailcatProxyProtocol
            let createdFreshProxy: Bool
            if let existing = tailcatProxy, existing.tailcatAddress == tcAddr, existing.remotePort == port {
                proxy = existing
                createdFreshProxy = false
            } else {
                if let old = tailcatProxy {
                    tailcatProxy = nil
                    await old.stop()
                    guard machineSwitchGeneration == generation else { return false }
                }
                proxy = makeTailcatProxy(address: tcAddr, port: port)
                tailcatProxy = proxy
                createdFreshProxy = true
            }

            let resolvedProxyURL: URL?
            if forceRecreateTailcatListener && !createdFreshProxy {
                resolvedProxyURL = try? await proxy.reconnect(recreateListener: true)
            } else {
                resolvedProxyURL = try? await proxy.ensureReady(forceRecreateListener: forceRecreateTailcatListener)
            }

            if let proxyURL = resolvedProxyURL {
                guard machineSwitchGeneration == generation else {
                    if tailcatProxy === proxy { tailcatProxy = nil }
                    await proxy.stop()
                    return false
                }
                let alreadySameTailcat = activeTransport == .tailcat
                    && currentLiveClientBaseURL == proxyURL
                    && !forceRecreateTailcatListener
                updateActiveMachineTransport(.tailcat, canonicalURL: nil)
                if !alreadySameTailcat {
                    client = makeLiveClient(baseURL: proxyURL, token: token, transport: .tailcat)
                    return true
                }
                return false
            }
            guard machineSwitchGeneration == generation else { return false }
        }

        // 3. Fallback: non-loopback direct URL (LAN or legacy setup without Tailcat).
        // Never point `client` at an obsolete stored `127.0.0.1:<port>` loopback URL.
        if let url = allCandidates.first(where: { !MobileTransport.isLoopbackHost($0.host ?? "") }) {
            if let old = tailcatProxy {
                tailcatProxy = nil
                await old.stop()
                guard machineSwitchGeneration == generation else { return false }
            }
            let resolved = MobileTransport.classify(url: url)
            let alreadySame = activeTransport == resolved && currentLiveClientBaseURL == url
            updateActiveMachineTransport(resolved, canonicalURL: nil)
            if !alreadySame {
                client = makeLiveClient(baseURL: url, token: token, transport: resolved)
                return true
            }
        }
        return false
    }

    private func updateActiveMachineTransport(_ transport: MobileTransport, canonicalURL: String?) {
        activeTransport = transport
        if let canonicalURL, !canonicalURL.isEmpty,
           !MobileTransport.isLoopbackHost(URL(string: canonicalURL)?.host ?? "") {
            hostURLString = canonicalURL
            defaults.set(canonicalURL, forKey: StorageKey.hostURL)
        }
        guard let idx = machines.firstIndex(where: { $0.id == activeMachineId }) else { return }
        var updated = machines[idx]
        var changed = false
        if updated.transport != transport {
            updated.transport = transport
            changed = true
        }
        if let canonicalURL, !canonicalURL.isEmpty, updated.urlString != canonicalURL,
           !MobileTransport.isLoopbackHost(URL(string: canonicalURL)?.host ?? "") {
            updated.urlString = canonicalURL
            changed = true
        }
        if changed {
            machines[idx] = updated
            persistMachines()
        }
    }

    private func syncTransportFromBootstrap(_ payload: BootstrapPayload) {
        guard let idx = machines.firstIndex(where: { $0.id == activeMachineId }) else { return }
        var updated = machines[idx]
        let previousTailscaleCandidates = Self.tailscaleCandidateURLs(for: updated)
        var changed = false
        if let reported = payload.transport, updated.transport != reported {
            updated.transport = reported
            activeTransport = reported
            changed = true
        }
        if let endpoints = payload.mobileEndpoints {
            if let tc = endpoints.tailcatAddress, !tc.isEmpty, updated.tailcatAddress != tc {
                updated.tailcatAddress = tc
                changed = true
            }
            if endpoints.port > 0, updated.remotePort != endpoints.port {
                updated.remotePort = endpoints.port
                changed = true
            }
            let direct = endpoints.directCandidateURLStrings
            if !direct.isEmpty, updated.candidateURLs != direct {
                updated.candidateURLs = direct
                changed = true
            }
        }
        if changed {
            machines[idx] = updated
            persistMachines()
        }
        let nextTailscaleCandidates = Self.tailscaleCandidateURLs(for: updated)
        if activeTransport != .tailscale,
           !nextTailscaleCandidates.isEmpty,
           nextTailscaleCandidates != previousTailscaleCandidates,
           connectionMode == .live,
           !hasInjectedClient {
            Task { [weak self] in
                _ = await self?.probeAndPromoteToTailscaleIfNeeded(reason: "endpoints-updated", force: false)
            }
        }
    }

    /// Re-initializes the Tailcat tunnel promptly after iOS wakes from suspension so stale
    /// sockets are dropped immediately instead of waiting on TCP timeouts.
    public func handleSceneActive() async {
        guard connectionMode == .live, !needsPairing, wasInBackground, !isBootstrapping else { return }
        await handleSceneBecameActive()
    }

    /// Unpair chosen by the person: tell the desktop to drop this phone, then forget the
    /// desktop. The phone forgets it even when the desktop cannot be reached.
    public func unpairFromDesktop() async {
        if activeMachine != nil {
            await unpairMachine(activeMachineId)
            return
        }
        if connectionMode == .live || !bearerToken.isEmpty,
           !bearerToken.isEmpty,
           let url = try? LiveSuperHarnessClient.normalizeBaseURL(hostURLString) {
            await pairingService.unpair(baseURL: url, token: bearerToken)
        }
        unpair()
    }

    // MARK: Harness updates

    /// The newest update run the host reported for each harness. A finished run stays until
    /// the harness no longer has an update pending, so its result remains visible.
    public private(set) var harnessUpdateJobs: [HarnessGroup: HarnessUpdateJob] = [:]

    /// The host's version information for a harness that has an update to offer.
    public func pendingUpdate(for group: HarnessGroup) -> HarnessUpdateInfo? {
        guard let info = harnesses.first(where: { $0.id == group })?.update, info.updateAvailable else { return nil }
        return info
    }

    /// True when the harness has an update waiting or one running: its dock gauge gets a dot.
    public func needsUpdateAttention(_ group: HarnessGroup) -> Bool {
        if harnessUpdateJobs[group]?.phase.isRunning == true { return true }
        return pendingUpdate(for: group) != nil
    }

    /// Asks the host to update a harness. The host waits for that harness's working sessions,
    /// runs the updater and restarts what needs restarting; each step arrives as an event.
    public func startHarnessUpdate(_ group: HarnessGroup) async {
        guard harnessUpdateJobs[group]?.phase.isRunning != true else { return }
        let info = pendingUpdate(for: group)
        harnessUpdateJobs[group] = HarnessUpdateJob(id: "local", harness: group, phase: .waiting, from: info?.current, to: info?.latest)
        do {
            let reply = try await client.startHarnessUpdate(harness: group)
            if let job = reply.job {
                // An event may already have moved this job on; keep the newer state.
                if harnessUpdateJobs[group]?.id == "local" { harnessUpdateJobs[group] = job }
            } else if !reply.ok {
                harnessUpdateJobs[group] = HarnessUpdateJob(id: "local", harness: group, phase: .failed, message: reply.error ?? "The update could not be started")
            }
        } catch {
            if handleAuthFailure(error) { return }
            harnessUpdateJobs[group] = HarnessUpdateJob(id: "local", harness: group, phase: .failed, message: Self.updateErrorText(error))
        }
    }

    /// The host refuses an update with a readable reason in the reply body, for example when
    /// one is already running (409) or the host cannot update (404). That reason is shown as
    /// it is; anything else gets the app's usual wording.
    nonisolated static func updateErrorText(_ error: Error) -> String {
        struct Refusal: Decodable { let error: String? }
        switch error {
        case SuperHarnessAPIError.httpError(_, let body):
            if let parsed = try? JSONDecoder().decode(Refusal.self, from: Data(body.utf8)), let reason = parsed.error, !reason.isEmpty {
                return reason
            }
            let trimmed = body.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty, !trimmed.hasPrefix("{"), !trimmed.hasPrefix("<") { return trimmed }
            return "The update could not be started"
        case SuperHarnessAPIError.notFound:
            return "Updates are not available on this host."
        default:
            return SHErrorPresentation.friendlyMessage(for: error.localizedDescription)
        }
    }

    /// Loads the update runs the host knows about, so one that was already running when the
    /// phone connected shows its progress at once instead of at its next step.
    public func refreshHarnessUpdateJobs(force: Bool = false) async {
        let now = Date()
        if !force, now.timeIntervalSince(lastHarnessUpdateJobsFetchAt) < 60 {
            return
        }
        let generation = machineSwitchGeneration
        lastHarnessUpdateJobsFetchAt = now
        guard let jobs = try? await client.fetchHarnessUpdateJobs(),
              machineSwitchGeneration == generation else { return }
        for job in jobs {
            harnessUpdateJobs[job.harness] = job
        }
    }

    public func cancelHarnessUpdate(_ group: HarnessGroup) async {
        try? await client.cancelHarnessUpdate(harness: group)
    }

    // MARK: Machines: switch, unpair

    private func persistMachines() {
        guard !usesMockMachines else { return }
        defaults.set(PairedMachines.encode(machines), forKey: StorageKey.machines)
        defaults.set(activeMachineId, forKey: StorageKey.activeMachineId)
    }

    private func showMachineNotice(_ text: String) {
        machineSwitchNotice = text
        machineNoticeTask?.cancel()
        machineNoticeTask = Task { [weak self] in
            try? await Task.sleep(for: .seconds(2))
            guard !Task.isCancelled else { return }
            self?.machineSwitchNotice = nil
        }
    }

    /// Clears ephemeral connection, streaming, and in-flight task state when switching hosts
    /// without destroying cached per-machine sessions, transcripts, or media.
    private func clearTransientHostState() {
        stopEventStream()
        saveSnapshotTask?.cancel()
        saveSnapshotTask = nil
        offlineConfirmTask?.cancel()
        offlineConfirmTask = nil
        offlineSince = nil
        isOfflineConfirmed = false
        isBootstrapping = false
        isRefreshing = false
        isResyncing = false
        isLoadingUsage = false
        isCheckingDictation = false
        isReconnectingTransport = false
        isProbingTailscaleUpgrade = false
        lastTailscaleProbeAt = .distantPast
        currentLiveClientBaseURL = nil
        lastHostRoundTripSeconds = 0
        consecutiveNetworkTimeouts = 0
        lastOfflineErrorWasTimeout = false
        lastOfflineErrorWasConnectionRefused = false
        autoReconnectAttempt = 0
        quickStreamDrops = 0
        streamConnectedAt = nil
        lastHostFetchOkAt = nil
        lastHarnessUpdateJobsFetchAt = .distantPast
        for entry in inFlightTranscriptTasks.values { entry.task.cancel() }
        inFlightTranscriptTasks.removeAll()
        loadingTranscriptSessionIds.removeAll()
        streamingMessagesBySessionId.removeAll()
        streamBaselineBySessionId.removeAll()
        streamingBlocksBySessionId.removeAll()
        streamingTextBySessionId.removeAll()
        streamingItemIdBySessionId.removeAll()
        pendingOutgoingBySessionId.removeAll()
        optimisticQueuedBySessionId.removeAll()
        sendingSessionIds.removeAll()
        pendingModelOverrides.removeAll()
        pendingArchivedSessionIds.removeAll()
        for task in pendingModelSyncTasks.values { task.cancel() }
        pendingModelSyncTasks.removeAll()
        hostWorkingSessionIds.removeAll()
        transcriptRevisionBySessionId.removeAll()
        lastWorkingTranscriptAt.removeAll()
        sessionNotices.removeAll()
        mediaFailedKeys.removeAll()
        selectedSessionId = nil
        detailRoute = nil
        lastError = nil
        isUsageSheetPresented = false
    }

    /// Empties the visible domain state for a machine that has no memory or disk cache yet.
    /// Does not remove any disk snapshots belonging to other paired machines.
    private func clearMachineDomainState() {
        sessions = []
        harnesses = []
        folders = []
        settings = SuperHarnessSettings()
        usage = nil
        catalog = nil
        if !isUsingDedicatedDictationMachine {
            dictationStatus = nil
        }
        harnessUpdateJobs = [:]
        transcriptsBySessionId.removeAll()
        transcriptLimitsBySessionId.removeAll()
        recentTranscriptOrder.removeAll()
        mediaCache.removeAll()
        mediaETags.removeAll()
        mediaRevalidatedAt.removeAll()
        #if canImport(UIKit)
        SHMediaImageCache.shared.removeAll()
        #endif
        protocolVersion = nil
        lastBootstrapSeq = nil
        hasBootstrapped = false
    }

    /// Clears everything that belongs to the active machine (used on unpair / reset).
    private func resetHostState(removeDiskSnapshot: Bool = true) {
        clearTransientHostState()
        clearMachineDomainState()
        if removeDiskSnapshot {
            if !activeMachineId.isEmpty {
                MobileSnapshotDiskStore.remove(at: snapshotURL(for: activeMachineId))
            }
            MobileSnapshotDiskStore.remove(at: snapshotFileURL)
        }
    }

    /// Shows another paired machine: its cached chats, harnesses, usage, transcripts, and media
    /// hydrate instantaneously while live updates reconcile silently in the background.
    public func switchMachine(to id: String, notice: String? = nil) async {
        await performSwitchMachine(to: id, notice: notice, stashCurrent: true)
    }

    private func performSwitchMachine(to id: String, notice: String?, stashCurrent: Bool) async {
        guard id != activeMachineId, let machine = machines.first(where: { $0.id == id }) else { return }
        let token = usesMockMachines ? "" : (keychain.loadToken(for: machine.tokenAccount) ?? "")
        guard usesMockMachines || !token.isEmpty else {
            // Its token is gone, so it cannot be used: drop the entry.
            machines.removeAll { $0.id == id }
            if dictationMachineId == id {
                dictationMachineId = nil
                dictationConfigGeneration &+= 1
                await teardownDedicatedDictationClient()
                dictationStatus = nil
            }
            persistMachines()
            purgeMachineCache(for: id)
            return
        }
        let previousMachineId = activeMachineId
        let usesSampleData = usesMockMachines || usesMockPairing
        if stashCurrent, !previousMachineId.isEmpty {
            stashCurrentMachineCache(for: previousMachineId, persistToDisk: !usesSampleData)
        }

        activeMachineId = id
        if dictationMachineId == id {
            // Now active == pinned dictation host; drop the auxiliary client/tunnel so we share `self.client`.
            await teardownDedicatedDictationClient()
        }
        persistMachines()
        pairedHostName = machine.name
        pairedHostId = machine.id.hasPrefix("legacy-") ? "" : machine.id
        defaults.set(pairedHostName, forKey: StorageKey.pairedHostName)
        defaults.set(pairedHostId, forKey: StorageKey.pairedHostId)
        hasInjectedClient = (clientFactory != nil)
        machineSwitchGeneration &+= 1
        clearTransientHostState()

        let hydration = hydrateMachineCache(
            for: id,
            hostURL: machine.urlString,
            allowDisk: !usesSampleData
        )
        if hydration == .none {
            clearMachineDomainState()
        }

        showMachineNotice(notice ?? machine.displayName)
        // Stand-in machines and stand-in pairing (debug, tests) load sample data, not a host.
        didInitialTransportNegotiation = false
        await applyConnectionSettings(
            mode: usesSampleData ? .demo : .live,
            urlString: machine.urlString,
            token: token,
            preserveHydratedState: hydration != .none,
            preferLiteBootstrap: hydration == .memory
        )
    }

    /// Switches to the next (`offset` 1) or previous (`offset` -1) machine, wrapping around.
    public func switchMachine(offset: Int) async {
        guard let next = PairedMachines.neighbor(of: activeMachineId, in: machines, offset: offset) else { return }
        await switchMachine(to: next.id)
    }

    /// Unpair chosen by the person for one machine: tell that desktop to drop this phone, then
    /// forget it. The phone forgets it even when the desktop cannot be reached.
    public func unpairMachine(_ id: String) async {
        guard let machine = machines.first(where: { $0.id == id }) else { return }
        if !usesMockMachines,
           let token = keychain.loadToken(for: machine.tokenAccount), !token.isEmpty,
           let url = try? LiveSuperHarnessClient.normalizeBaseURL(machine.urlString) {
            await pairingService.unpair(baseURL: url, token: token)
        }
        if id == activeMachineId {
            unpair()
        } else {
            keychain.deleteToken(for: machine.tokenAccount)
            machines.removeAll { $0.id == id }
            if dictationMachineId == id {
                dictationMachineId = nil
                dictationConfigGeneration &+= 1
                await teardownDedicatedDictationClient()
                dictationStatus = nil
            }
            persistMachines()
            purgeMachineCache(for: id)
        }
    }

    /// Forgets the machine being shown. When other machines remain, the first of them is shown
    /// and `reason` appears above the dock; otherwise the app returns to the pairing screen,
    /// which shows `reason`.
    public func unpair(reason: String? = nil) {
        if let active = activeMachine {
            let removedId = active.id
            keychain.deleteToken(for: active.tokenAccount)
            machines.removeAll { $0.id == removedId }
            if dictationMachineId == removedId {
                dictationMachineId = nil
                dictationConfigGeneration &+= 1
                clearDedicatedDictationClientSync()
                dictationStatus = nil
            }
            persistMachines()
            purgeMachineCache(for: removedId)
            if let next = machines.first {
                let notice = reason == nil ? nil : "\(active.displayName) unpaired this phone"
                Task { [weak self] in
                    await self?.performSwitchMachine(to: next.id, notice: notice, stashCurrent: false)
                }
                return
            }
        }
        machineSwitchGeneration &+= 1
        let previousActiveId = activeMachineId
        activeMachineId = ""
        if dictationMachineId != nil {
            dictationMachineId = nil
            dictationConfigGeneration &+= 1
        }
        clearDedicatedDictationClientSync()
        persistMachines()
        purgeMachineCache(for: previousActiveId)
        machineCacheById.removeAll()
        stopEventStream()
        if let oldProxy = tailcatProxy {
            tailcatProxy = nil
            Task { await oldProxy.stop() }
        }
        didInitialTransportNegotiation = false
        keychain.deleteToken(for: StorageKey.tokenAccount)
        defaults.removeObject(forKey: StorageKey.hostURL)
        defaults.removeObject(forKey: StorageKey.pairedHostName)
        defaults.removeObject(forKey: StorageKey.pairedHostId)
        defaults.set(ConnectionMode.live.rawValue, forKey: StorageKey.connectionMode)
        hostURLString = ""
        bearerToken = ""
        hasInjectedClient = false
        pairedHostName = ""
        pairedHostId = ""
        connectionMode = .live
        connectionHealth = .offline("Not paired")
        client = MockSuperHarnessClient()
        resetHostState(removeDiskSnapshot: true)
        isHostSettingsSheetPresented = false
        isAddMachineSheetPresented = false
        pairingNotice = reason
    }

    /// Demo mode shows sample sessions without a desktop. Turning it off returns to the paired
    /// desktop, or to the pairing screen when there is none.
    public func setDemoMode(_ enabled: Bool) async {
        if enabled {
            if connectionMode == .live, !activeMachineId.isEmpty {
                stashCurrentMachineCache(for: activeMachineId, persistToDisk: !usesMockMachines && !usesMockPairing)
            }
            await applyConnectionSettings(mode: .demo, urlString: hostURLString, token: bearerToken)
        } else if isPaired {
            clearTransientHostState()
            let hydration = hydrateMachineCache(
                for: activeMachineId,
                hostURL: hostURLString,
                allowDisk: !usesMockMachines && !usesMockPairing
            )
            if hydration == .none {
                clearMachineDomainState()
            }
            await applyConnectionSettings(
                mode: .live,
                urlString: hostURLString,
                token: bearerToken,
                preserveHydratedState: hydration != .none,
                preferLiteBootstrap: hydration == .memory
            )
        } else {
            machineSwitchGeneration &+= 1
            stopEventStream()
            connectionMode = .live
            defaults.set(ConnectionMode.live.rawValue, forKey: StorageKey.connectionMode)
            connectionHealth = .offline("Not paired")
            clearMachineDomainState()
            selectedSessionId = nil
            detailRoute = nil
            isHostSettingsSheetPresented = false
        }
    }

    nonisolated public static let revokedNotice = "This phone is no longer paired with the desktop. Pair it again to continue."

    /// A 401 while paired means the desktop revoked this phone (or its token changed): go back
    /// to the pairing screen with a one-line reason. Returns true when it handled the error.
    @discardableResult
    private func handleAuthFailure(_ error: Error) -> Bool {
        guard case SuperHarnessAPIError.unauthorized = error, connectionMode == .live, isPaired else { return false }
        unpair(reason: Self.revokedNotice)
        return true
    }

    // MARK: - Host Connection Settings

    public func testHostConnection(urlString: String, token: String) async -> ConnectionTestResult {
        do {
            let url = try LiveSuperHarnessClient.normalizeBaseURL(urlString)
            let probe = LiveSuperHarnessClient(baseURL: url, token: token)
            return try await probe.testConnection()
        } catch {
            return ConnectionTestResult(ok: false, latencyMs: 0, harnessCount: 0, message: error.localizedDescription)
        }
    }

    /// Tests the active host connection and reconciles live `AppStore` state with the result:
    /// - When on Tailcat or offline and the saved direct Tailscale URL is reachable, immediately
    ///   promotes `client` to Tailscale, tears down any stale Tailcat proxy, marks `.connected`,
    ///   and resyncs.
    /// - When the active `client` succeeds while marked offline/connecting, marks `.connected`
    ///   and resumes SSE + resync so the Connections screen never shows "Connected" next to "Offline".
    public func testActiveConnection() async -> ConnectionTestResult {
        guard connectionMode == .live else {
            return await testHostConnection(urlString: hostURLString, token: bearerToken)
        }
        let generation = machineSwitchGeneration

        if !hasInjectedClient,
           (activeTransport != .tailscale || connectionHealth != .connected),
           let directURL = try? LiveSuperHarnessClient.normalizeBaseURL(hostURLString),
           !MobileTransport.isLoopbackHost(directURL.host ?? ""),
           MobileTransport.classify(url: directURL) == .tailscale,
           !bearerToken.isEmpty {
            let directProbe = makeLiveClient(baseURL: directURL, token: bearerToken, transport: .tailscale)
            if let directResult = try? await directProbe.testConnection(), directResult.ok {
                guard machineSwitchGeneration == generation else { return directResult }
                let needsClientSwap = activeTransport != .tailscale
                    || tailcatProxy != nil
                    || currentLiveClientBaseURL != directURL
                if needsClientSwap {
                    stopEventStreamKeepReconnectLoop()
                    updateActiveMachineTransport(.tailscale, canonicalURL: directURL.absoluteString)
                    client = directProbe
                    if let oldProxy = tailcatProxy {
                        tailcatProxy = nil
                        await oldProxy.stop()
                    }
                    guard machineSwitchGeneration == generation else { return directResult }
                }
                lastHostFetchOkAt = Date()
                consecutiveNetworkTimeouts = 0
                lastOfflineErrorWasTimeout = false
                lastOfflineErrorWasConnectionRefused = false
                autoReconnectAttempt = 0
                lastError = nil
                healthChangeSource = "test-connection-ok"
                connectionHealth = .connected
                stopAutoReconnectLoop()
                stopTailscaleUpgradeMonitor()
                if sseTask == nil {
                    startEventStream()
                }
                Task { [weak self] in
                    guard let self else { return }
                    if !self.hasBootstrapped {
                        await self.bootstrap(quiet: true)
                    } else {
                        await self.resync(raceFreshSocket: false)
                    }
                }
                return directResult
            }
        }

        do {
            let result = try await client.testConnection()
            guard machineSwitchGeneration == generation else { return result }
            if result.ok {
                lastHostFetchOkAt = Date()
                consecutiveNetworkTimeouts = 0
                lastOfflineErrorWasTimeout = false
                lastOfflineErrorWasConnectionRefused = false
                autoReconnectAttempt = 0
                lastError = nil
                if connectionHealth != .connected {
                    healthChangeSource = "test-connection-ok"
                    connectionHealth = .connected
                    stopAutoReconnectLoop()
                    if sseTask == nil {
                        startEventStream()
                    }
                    Task { [weak self] in
                        guard let self else { return }
                        if !self.hasBootstrapped {
                            await self.bootstrap(quiet: true)
                        } else {
                            await self.resync(raceFreshSocket: false)
                        }
                    }
                }
            }
            return result
        } catch {
            return ConnectionTestResult(ok: false, latencyMs: 0, harnessCount: 0, message: error.localizedDescription)
        }
    }

    public func applyConnectionSettings(
        mode: ConnectionMode,
        urlString: String,
        token: String,
        transport: MobileTransport? = nil,
        preserveTailcatProxy: Bool = false,
        preserveHydratedState: Bool = false,
        preferLiteBootstrap: Bool = false
    ) async {
        machineSwitchGeneration &+= 1
        let generation = machineSwitchGeneration
        stopEventStream()
        if !preserveTailcatProxy, let old = tailcatProxy {
            tailcatProxy = nil
            await old.stop()
            guard machineSwitchGeneration == generation else { return }
        }
        connectionMode = mode
        let trimmedURL = urlString.trimmingCharacters(in: .whitespacesAndNewlines)
        // Avoid persisting ephemeral local Tailcat loopback ports into UserDefaults when the
        // machine record already has a non-loopback canonical address.
        let canonicalPersistedURL: String = {
            if preserveTailcatProxy,
               MobileTransport.isLoopbackHost(URL(string: trimmedURL)?.host ?? ""),
               let machineURL = activeMachine?.urlString.trimmingCharacters(in: .whitespacesAndNewlines),
               !machineURL.isEmpty,
               !MobileTransport.isLoopbackHost(URL(string: machineURL)?.host ?? "") {
                return machineURL
            }
            return trimmedURL
        }()
        hostURLString = canonicalPersistedURL
        bearerToken = token

        defaults.set(mode.rawValue, forKey: StorageKey.connectionMode)
        defaults.set(hostURLString, forKey: StorageKey.hostURL)
        if token.isEmpty {
            keychain.deleteToken(for: StorageKey.tokenAccount)
        } else {
            try? keychain.saveToken(token, for: StorageKey.tokenAccount)
        }

        if !preserveHydratedState {
            transcriptsBySessionId.removeAll()
            transcriptLimitsBySessionId.removeAll()
            recentTranscriptOrder.removeAll()
            mediaCache.removeAll()
        mediaETags.removeAll()
        mediaRevalidatedAt.removeAll()
        #if canImport(UIKit)
        SHMediaImageCache.shared.removeAll()
        #endif
        }
        for entry in inFlightTranscriptTasks.values { entry.task.cancel() }
        inFlightTranscriptTasks.removeAll()
        loadingTranscriptSessionIds.removeAll()
        streamingMessagesBySessionId.removeAll()
        streamBaselineBySessionId.removeAll()
        streamingBlocksBySessionId.removeAll()
        streamingTextBySessionId.removeAll()
        streamingItemIdBySessionId.removeAll()
        pendingOutgoingBySessionId.removeAll()
        optimisticQueuedBySessionId.removeAll()
        sendingSessionIds.removeAll()
        pendingModelOverrides.removeAll()
        pendingArchivedSessionIds.removeAll()
        for task in pendingModelSyncTasks.values { task.cancel() }
        pendingModelSyncTasks.removeAll()
        hostWorkingSessionIds.removeAll()
        transcriptRevisionBySessionId.removeAll()
        lastWorkingTranscriptAt.removeAll()
        mediaFailedKeys.removeAll()
        selectedSessionId = nil

        switch mode {
        case .demo:
            currentLiveClientBaseURL = nil
            client = MockSuperHarnessClient()
            connectionHealth = .demo
        case .live:
            if let factory = clientFactory, let machine = activeMachine {
                hasInjectedClient = true
                didInitialTransportNegotiation = true
                client = factory(machine, token)
                connectionHealth = .connecting
            } else if !preserveTailcatProxy, let machine = activeMachine, !didInitialTransportNegotiation {
                didInitialTransportNegotiation = true
                connectionHealth = .connecting
                _ = await configureLiveTransport(for: machine, token: token, generation: generation)
                guard machineSwitchGeneration == generation else { return }
            } else {
                do {
                    let url = try LiveSuperHarnessClient.normalizeBaseURL(trimmedURL)
                    let resolved = transport ?? MobileTransport.classify(url: url)
                    activeTransport = resolved
                    client = makeLiveClient(baseURL: url, token: token, transport: resolved)
                    connectionHealth = .connecting
                } catch {
                    connectionHealth = .offline(error.localizedDescription)
                    reportError(error)
                    return
                }
            }
        }

        await bootstrap(
            quiet: preserveHydratedState && hasBootstrapped,
            preferLite: preferLiteBootstrap
        )
    }

    public func openDraftChat(for harness: HarnessGroup? = nil, projectPath: String? = nil) {
        // Prefer an explicitly requested harness only if it is available, enabled, and signed in;
        // otherwise keep the saved draft harness if valid or fall back to the first startable one.
        if let resolved = resolvedStartHarness(preferred: harness) {
            if newThreadConfig.harness != resolved {
                newThreadConfig.harness = resolved
            }
        }
        if let projectPath {
            let trimmed = projectPath.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                newThreadConfig.projectPath = trimmed
            }
        }
        let kind = newThreadConfig.harness
        selectedSessionId = nil
        detailRoute = .draft(kind)
        let activeClient = client
        Task {
            await activeClient.watchSession(sessionId: nil, limit: 80)
        }
    }

    public func openNewSessionSheet(for harness: HarnessGroup? = nil) {
        openDraftChat(for: harness)
    }

    public func openUsageSheet(for harness: HarnessGroup? = nil) {
        usageSheetTarget = harness
        isUsageSheetPresented = true
    }

    private func mutateSession(_ id: String, _ mutation: (inout UnifiedSession) -> Void) {
        guard let idx = sessions.firstIndex(where: { $0.id == id }) else { return }
        mutation(&sessions[idx])
    }

    // MARK: - Draft Persistence

    /// Loads saved drafts and keeps them saved from now on. The app calls this at launch;
    /// stores built with an injected client (unit tests) stay in memory unless they opt in.
    public func enableDraftPersistence(directory: URL = DraftPersistence.defaultDirectory) {
        let persistence = DraftPersistence(directory: directory)
        let saved = persistence.load()
        draftPersistence = nil
        draftInputs = saved.inputs
        draftAttachments = saved.attachments
        if let config = saved.newThread {
            newThreadConfig = config
        }
        draftPersistence = persistence
    }

    /// Writes drafts to disk now (used when the app goes to the background).
    public func flushDrafts() {
        draftSaveTask?.cancel()
        draftSaveTask = nil
        guard let draftPersistence else { return }
        draftPersistence.saveText(inputs: draftInputs, newThread: newThreadConfig)
        if draftAttachmentsDirty {
            draftAttachmentsDirty = false
            draftPersistence.saveAttachments(persistableDraftAttachments)
        }
    }

    /// Discards the New Chat draft after its session has been started.
    public func clearNewThreadDraft() {
        draftInputs[Self.newThreadDraftKey] = nil
        draftAttachments[Self.newThreadDraftKey] = nil
    }

    /// Attachments still uploading have no host path yet and cannot be resumed after a relaunch.
    private var persistableDraftAttachments: [String: [ImageAttachment]] {
        draftAttachments.mapValues { list in list.filter { !uploadingAttachmentIds.contains($0.id) } }
    }

    private func scheduleDraftSave(attachments: Bool) {
        guard draftPersistence != nil else { return }
        if attachments { draftAttachmentsDirty = true }
        draftSaveTask?.cancel()
        draftSaveTask = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 400_000_000)
            guard !Task.isCancelled else { return }
            self?.flushDrafts()
        }
    }
}

// MARK: - Draft Models & Disk Store

/// What the New Chat page had selected, so reopening it restores the same setup.
public struct NewThreadDraftConfig: Codable, Sendable, Equatable {
    public var harness: StartHarnessKind
    public var projectPath: String
    public var modelId: String
    public var reasoning: String
    public var remoteControl: Bool

    public init(
        harness: StartHarnessKind = .antigravity,
        projectPath: String = "",
        modelId: String = "",
        reasoning: String = "",
        remoteControl: Bool = true
    ) {
        self.harness = harness
        self.projectPath = projectPath
        self.modelId = modelId
        self.reasoning = reasoning
        self.remoteControl = remoteControl
    }
}

/// Saves unsent composer drafts as two JSON files: text and New Chat setup in one (rewritten as
/// the user types), attachments in the other (rewritten only when attachments change, since
/// image previews make it large).
public struct DraftPersistence: Sendable {
    public struct Saved: Equatable, Sendable {
        public var inputs: [String: String] = [:]
        public var attachments: [String: [ImageAttachment]] = [:]
        public var newThread: NewThreadDraftConfig?
    }

    private struct TextFile: Codable {
        var inputs: [String: String]
        var newThread: NewThreadDraftConfig?
    }

    public static var defaultDirectory: URL {
        let base = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first
            ?? FileManager.default.temporaryDirectory
        return base.appendingPathComponent("Drafts", isDirectory: true)
    }

    public let directory: URL
    private var textURL: URL { directory.appendingPathComponent("drafts.json") }
    private var attachmentsURL: URL { directory.appendingPathComponent("draft-attachments.json") }

    public init(directory: URL) {
        self.directory = directory
    }

    public func load() -> Saved {
        var saved = Saved()
        let decoder = JSONDecoder()
        if let data = try? Data(contentsOf: textURL), let file = try? decoder.decode(TextFile.self, from: data) {
            saved.inputs = file.inputs
            saved.newThread = file.newThread
        }
        if let data = try? Data(contentsOf: attachmentsURL),
           let attachments = try? decoder.decode([String: [ImageAttachment]].self, from: data) {
            saved.attachments = attachments
        }
        return saved
    }

    public func saveText(inputs: [String: String], newThread: NewThreadDraftConfig) {
        let file = TextFile(inputs: inputs.filter { !$0.value.isEmpty }, newThread: newThread)
        write(file, to: textURL)
    }

    public func saveAttachments(_ attachments: [String: [ImageAttachment]]) {
        write(attachments.filter { !$0.value.isEmpty }, to: attachmentsURL)
    }

    private func write<T: Encodable>(_ value: T, to url: URL) {
        guard let data = try? JSONEncoder().encode(value) else { return }
        try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        try? data.write(to: url, options: .atomic)
    }
}
