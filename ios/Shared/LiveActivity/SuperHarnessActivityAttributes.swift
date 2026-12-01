import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

/// High-level state of the consolidated Superharness Live Activity.
public enum SuperHarnessActivityPhase: String, Codable, Hashable, Sendable {
    case working
    case attention
    case done

    public init(from decoder: Decoder) throws {
        let container = try decoder.singleValueContainer()
        let raw = (try? container.decode(String.self)) ?? "working"
        self = SuperHarnessActivityPhase(rawValue: raw) ?? .working
    }
}

/// One prioritized agent row rendered inside the Lock Screen card and Expanded Dynamic Island.
public struct SuperHarnessActivityItem: Codable, Hashable, Sendable, Identifiable {
    public var id: String
    public var title: String
    public var harness: String
    public var needsAttention: Bool
    public var detail: String
    /// Unix epoch seconds (Double rather than Date so APNs default JSONDecoder never applies
    /// Swift's 2001 reference-date offset to Unix timestamps sent by the desktop host).
    public var startedAtEpoch: Double

    public var startedAtDate: Date {
        Date(timeIntervalSince1970: startedAtEpoch)
    }

    public init(
        id: String,
        title: String,
        harness: String,
        needsAttention: Bool,
        detail: String,
        startedAtEpoch: Double
    ) {
        self.id = id
        self.title = title
        self.harness = harness
        self.needsAttention = needsAttention
        self.detail = detail
        self.startedAtEpoch = startedAtEpoch
    }

    private enum CodingKeys: String, CodingKey {
        case id, title, harness, needsAttention, detail, startedAtEpoch
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decodeIfPresent(String.self, forKey: .id) ?? ""
        title = try c.decodeIfPresent(String.self, forKey: .title) ?? "Agent"
        harness = try c.decodeIfPresent(String.self, forKey: .harness) ?? "master"
        needsAttention = try c.decodeIfPresent(Bool.self, forKey: .needsAttention) ?? false
        detail = try c.decodeIfPresent(String.self, forKey: .detail) ?? (needsAttention ? "Needs your input" : "Working")
        startedAtEpoch = try c.decodeIfPresent(Double.self, forKey: .startedAtEpoch) ?? Date().timeIntervalSince1970
    }
}

/// Dynamic state updated locally in foreground or remotely via APNs `liveactivity` pushes.
public struct SuperHarnessActivityContentState: Codable, Hashable, Sendable {
    public var phase: SuperHarnessActivityPhase
    public var workingCount: Int
    public var attentionCount: Int
    public var startedAtEpoch: Double
    public var items: [SuperHarnessActivityItem]
    public var deepLinkSessionId: String?
    public var completedCount: Int

    public var startedAtDate: Date {
        Date(timeIntervalSince1970: startedAtEpoch)
    }

    public var totalActiveCount: Int {
        max(0, workingCount) + max(0, attentionCount)
    }

    public var extraCount: Int {
        max(0, totalActiveCount - items.count)
    }

    public init(
        phase: SuperHarnessActivityPhase,
        workingCount: Int,
        attentionCount: Int,
        startedAtEpoch: Double,
        items: [SuperHarnessActivityItem],
        deepLinkSessionId: String? = nil,
        completedCount: Int = 0
    ) {
        self.phase = phase
        self.workingCount = workingCount
        self.attentionCount = attentionCount
        self.startedAtEpoch = startedAtEpoch
        self.items = items
        self.deepLinkSessionId = deepLinkSessionId
        self.completedCount = completedCount
    }

    private enum CodingKeys: String, CodingKey {
        case phase, workingCount, attentionCount, startedAtEpoch, items, deepLinkSessionId, completedCount
    }

    public init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        phase = try c.decodeIfPresent(SuperHarnessActivityPhase.self, forKey: .phase) ?? .working
        workingCount = try c.decodeIfPresent(Int.self, forKey: .workingCount) ?? 0
        attentionCount = try c.decodeIfPresent(Int.self, forKey: .attentionCount) ?? 0
        startedAtEpoch = try c.decodeIfPresent(Double.self, forKey: .startedAtEpoch) ?? Date().timeIntervalSince1970
        items = try c.decodeIfPresent([SuperHarnessActivityItem].self, forKey: .items) ?? []
        deepLinkSessionId = try c.decodeIfPresent(String.self, forKey: .deepLinkSessionId)
        completedCount = try c.decodeIfPresent(Int.self, forKey: .completedCount) ?? 0
    }
}

#if canImport(ActivityKit)
/// Top-level `ActivityAttributes` type shared between `SuperHarness` and `SuperHarnessWidgets`.
/// Its unqualified Swift type name (`"SuperHarnessActivityAttributes"`) is referenced verbatim
/// by `push-relay` in APNs `event: "start"` (`attributes-type`) payloads.
public struct SuperHarnessActivityAttributes: ActivityAttributes, Sendable {
    public typealias ContentState = SuperHarnessActivityContentState

    public var machineName: String

    public init(machineName: String = "Superharness") {
        self.machineName = machineName
    }
}
#endif

/// Deep-link URL builder and parser shared between the Widget Extension and the main app.
public enum SuperHarnessDeepLink {
    public enum Target: Equatable, Sendable {
        case session(String)
        case sessions
    }

    public static func url(sessionId: String?) -> URL {
        if let sessionId, !sessionId.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            var comps = URLComponents()
            comps.scheme = "superharness"
            comps.host = "session"
            comps.queryItems = [URLQueryItem(name: "id", value: sessionId)]
            if let built = comps.url {
                return built
            }
        }
        return URL(string: "superharness://sessions")!
    }

    public static func parse(_ url: URL) -> Target? {
        guard url.scheme?.lowercased() == "superharness" else { return nil }
        let host = (url.host ?? "").lowercased()
        switch host {
        case "session":
            if let comps = URLComponents(url: url, resolvingAgainstBaseURL: false),
               let id = comps.queryItems?.first(where: { $0.name == "id" })?.value?
                   .trimmingCharacters(in: .whitespacesAndNewlines),
               !id.isEmpty {
                return .session(id)
            }
            let pathId = url.path.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
            if !pathId.isEmpty {
                return .session(pathId)
            }
            return .sessions
        case "sessions":
            return .sessions
        default:
            return nil
        }
    }
}
