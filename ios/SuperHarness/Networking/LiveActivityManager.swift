import Foundation
#if canImport(ActivityKit)
@preconcurrency import ActivityKit
#endif

/// Pure local snapshot builder mirroring `buildLiveActivitySnapshot` on the desktop host.
/// Keeps foreground Live Activity updates identical in wording, priority, and subagent folding
/// to remote APNs Live Activity pushes.
public enum LiveActivitySnapshotBuilder {
    private static let maxItems = 2
    private static let maxTitleLength = 48
    private static let maxDetailLength = 72

    public struct Result: Equatable, Sendable {
        public let isActive: Bool
        public let state: SuperHarnessActivityContentState
        public let fingerprint: String
        public let activeSessionIds: Set<String>
    }

    private static func trim(_ value: String?, maxLength: Int, fallback: String) -> String {
        let collapsed = (value ?? "")
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
        guard !collapsed.isEmpty else { return fallback }
        if collapsed.count <= maxLength { return collapsed }
        let prefix = collapsed.prefix(max(1, maxLength - 1)).trimmingCharacters(in: .whitespacesAndNewlines)
        return "\(prefix)…"
    }

    /// Extracts an unanswered question prompt from the last message of a cached transcript, if any.
    public static func openQuestionText(in transcript: SessionTranscriptResult?) -> String? {
        guard let lastMsg = transcript?.messages.last else { return nil }
        for block in lastMsg.blocks {
            if case .question(let questions, let answered) = block, answered != true {
                if let text = questions.first?.question.trimmingCharacters(in: .whitespacesAndNewlines),
                   !text.isEmpty {
                    return text
                }
                return "Waiting for your response"
            }
        }
        return nil
    }

    public static func build(
        sessions: [UnifiedSession],
        workingSessionIds: Set<String>,
        transcriptsBySessionId: [String: SessionTranscriptResult] = [:],
        runStartedAtBySession: [String: Date] = [:],
        now: Date = Date()
    ) -> Result {
        let nowEpoch = now.timeIntervalSince1970
        let sessionsById = Dictionary(uniqueKeysWithValues: sessions.map { ($0.id, $0) })

        func resolveTopLevel(_ sessionId: String) -> UnifiedSession? {
            guard var cur = sessionsById[sessionId] else { return nil }
            var hops = 0
            while cur.isSubagent, let parentId = cur.parentSessionId, hops < 4 {
                guard let parent = sessionsById[parentId] else { break }
                cur = parent
                hops += 1
            }
            if cur.id.hasPrefix("master:") || cur.hidden || cur.status == .archived || cur.isSubagent {
                return nil
            }
            return cur
        }

        struct Entry {
            let session: UnifiedSession
            let detail: String
            let sinceEpoch: Double
        }

        var attentionMap: [String: Entry] = [:]
        var workingMap: [String: Entry] = [:]

        func noteAttention(_ sessionId: String, explicitDetail: String? = nil) {
            guard let top = resolveTopLevel(sessionId) else { return }
            let transcriptQ = openQuestionText(in: transcriptsBySessionId[sessionId])
                ?? openQuestionText(in: transcriptsBySessionId[top.id])
            let prev = attentionMap[top.id]
            let detail = trim(explicitDetail ?? transcriptQ ?? prev?.detail, maxLength: maxDetailLength, fallback: "Needs your input")
            let updatedSec = top.updatedAt > 0 ? (top.updatedAt / 1000.0) : nowEpoch
            let since = min(prev?.sinceEpoch ?? updatedSec, min(updatedSec, nowEpoch))
            attentionMap[top.id] = Entry(session: top, detail: detail, sinceEpoch: since)
        }

        func noteWorking(_ sessionId: String) {
            guard let top = resolveTopLevel(sessionId) else { return }
            let focus = transcriptsBySessionId[top.id]?.liveActivity?.focus
                ?? transcriptsBySessionId[sessionId]?.liveActivity?.focus
            let prev = workingMap[top.id]
            let detail = trim(focus ?? prev?.detail, maxLength: maxDetailLength, fallback: "Working")
            let tracked = runStartedAtBySession[top.id]?.timeIntervalSince1970
                ?? runStartedAtBySession[sessionId]?.timeIntervalSince1970
                ?? (top.updatedAt > 0 ? top.updatedAt / 1000.0 : nowEpoch)
            let since = min(prev?.sinceEpoch ?? tracked, min(tracked, nowEpoch))
            workingMap[top.id] = Entry(session: top, detail: detail, sinceEpoch: since)
        }

        // 1. Open unanswered questions in cached transcripts.
        for (sid, transcript) in transcriptsBySessionId {
            if let q = openQuestionText(in: transcript) {
                noteAttention(sid, explicitDetail: q)
            }
        }

        // 2. Sessions reported as waiting_input or running.
        for s in sessions {
            if s.id.hasPrefix("master:") || s.hidden || s.status == .archived { continue }
            if s.status == .waitingInput {
                noteAttention(s.id, explicitDetail: transcriptsBySessionId[s.id]?.liveActivity?.focus)
            } else if s.status == .running || workingSessionIds.contains(s.id) {
                noteWorking(s.id)
            }
        }

        // 3. Any remaining in-flight working IDs.
        for sid in workingSessionIds where attentionMap[sid] == nil {
            noteWorking(sid)
        }

        // Attention takes priority over working so a session is never double-counted.
        for attId in attentionMap.keys {
            workingMap.removeValue(forKey: attId)
        }

        let attentionList = attentionMap.values.sorted { lhs, rhs in
            lhs.session.updatedAt > rhs.session.updatedAt
        }
        let workingList = workingMap.values.sorted { lhs, rhs in
            lhs.session.updatedAt > rhs.session.updatedAt
        }

        let attentionCount = attentionList.count
        let workingCount = workingList.count
        let isActive = attentionCount > 0 || workingCount > 0

        func toItem(_ entry: Entry, needsAttention: Bool) -> SuperHarnessActivityItem {
            let rawTitle = entry.session.displayTitle.isEmpty ? (entry.session.projectName ?? "Agent") : entry.session.displayTitle
            return SuperHarnessActivityItem(
                id: String(entry.session.id.prefix(96)),
                title: trim(rawTitle, maxLength: maxTitleLength, fallback: "Agent"),
                harness: entry.session.harnessGroup.rawValue,
                needsAttention: needsAttention,
                detail: entry.detail,
                startedAtEpoch: floor(min(entry.sinceEpoch, nowEpoch))
            )
        }

        let items = (attentionList.map { toItem($0, needsAttention: true) }
            + workingList.map { toItem($0, needsAttention: false) })
            .prefix(maxItems)
            .map { $0 }

        let allSince = (attentionList + workingList).map(\.sinceEpoch)
        let earliestEpoch = floor(min(allSince.min() ?? nowEpoch, nowEpoch))
        let phase: SuperHarnessActivityPhase = attentionCount > 0 ? .attention : (workingCount > 0 ? .working : .done)

        let deepLinkSessionId: String? = {
            if let firstAtt = attentionList.first { return firstAtt.session.id }
            if workingList.count == 1, let only = workingList.first { return only.session.id }
            return nil
        }()

        let state = SuperHarnessActivityContentState(
            phase: phase,
            workingCount: workingCount,
            attentionCount: attentionCount,
            startedAtEpoch: isActive ? earliestEpoch : floor(nowEpoch),
            items: items,
            deepLinkSessionId: deepLinkSessionId,
            completedCount: 0
        )

        let itemSig = items.map { "\($0.id)|\($0.title)|\($0.harness)|\($0.needsAttention)|\($0.detail)" }.joined(separator: ";")
        let fingerprint = "\(phase.rawValue)#\(workingCount)#\(attentionCount)#\(deepLinkSessionId ?? "")#\(itemSig)"
        let activeIds = Set(attentionMap.keys).union(workingMap.keys)

        return Result(isActive: isActive, state: state, fingerprint: fingerprint, activeSessionIds: activeIds)
    }
}

/// Manages the iOS ActivityKit Live Activity lifecycle (local foreground updates, APNs
/// push-to-start token registration, per-activity update token syncing, and auto-dismissal).
@MainActor
public final class LiveActivityManager {
    public static let shared = LiveActivityManager()
    public static let doneLingerSeconds: TimeInterval = 20

    public weak var store: AppStore?
    public private(set) var lastPushToStartTokenHex: String?
    public private(set) var activeUpdateTokensByActivityId: [String: String] = [:]

    private var runStartedAtBySession: [String: Date] = [:]
    private var activeBurstSessionIds: Set<String> = []
    private var lastAppliedFingerprint: String?
    private var didStartObservers = false
    private var isRequestingActivity = false
    private var pushToStartTask: Task<Void, Never>?
    private var activityUpdatesTask: Task<Void, Never>?
    private var perActivityTasks: [String: [Task<Void, Never>]] = [:]

    private var isRunningInTests: Bool {
        ProcessInfo.processInfo.environment["XCTestConfigurationFilePath"] != nil
    }

    public var areSystemActivitiesEnabled: Bool {
        #if canImport(ActivityKit)
        guard !isRunningInTests else { return true }
        return ActivityAuthorizationInfo().areActivitiesEnabled
        #else
        return false
        #endif
    }

    private var isLiveActivitiesPreferenceEnabled: Bool {
        if let store { return store.liveActivitiesEnabled }
        let defaults = UserDefaults.standard
        if defaults.object(forKey: "sh.liveActivitiesEnabled") != nil {
            return defaults.bool(forKey: "sh.liveActivitiesEnabled")
        }
        return true
    }

    public func startEarlyObserversIfNeeded() {
        #if canImport(ActivityKit)
        guard !isRunningInTests, !didStartObservers else { return }
        didStartObservers = true
        startSystemObservers()
        #endif
    }

    public func configure(store: AppStore) {
        self.store = store
        startEarlyObserversIfNeeded()
    }

    public func syncTokensToRelayIfNeeded() {
        guard !isRunningInTests, let store, store.canReceivePushes else { return }
        if !store.liveActivitiesEnabled {
            Task {
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearAll: true)
            }
            return
        }
        let startHex = lastPushToStartTokenHex
        let updates = activeUpdateTokensByActivityId
        Task {
            if let startHex {
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laStartToken: startHex)
            }
            for (actId, tok) in updates {
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(
                    laUpdateToken: tok,
                    laActivityId: actId
                )
            }
            await PushNotificationCoordinator.shared.syncLiveActivitiesPreferenceOnHost()
        }
    }

    public func syncFromStore(isForeground: Bool) {
        guard !isRunningInTests, let store else { return }
        #if canImport(ActivityKit)
        if !store.liveActivitiesEnabled {
            endAllImmediately(clearRelayTokens: true)
            return
        }

        let now = Date()
        let workingIds = store.allWorkingSessionIds
        for sid in workingIds where runStartedAtBySession[sid] == nil {
            runStartedAtBySession[sid] = now
        }
        let openQuestionIds = Set(store.transcriptsBySessionId.compactMap { sid, tr in
            LiveActivitySnapshotBuilder.openQuestionText(in: tr) != nil ? sid : nil
        })
        for sid in Array(runStartedAtBySession.keys) where !workingIds.contains(sid) && !openQuestionIds.contains(sid) {
            runStartedAtBySession.removeValue(forKey: sid)
        }

        let snapshot = LiveActivitySnapshotBuilder.build(
            sessions: store.sessions,
            workingSessionIds: workingIds,
            transcriptsBySessionId: store.transcriptsBySessionId,
            runStartedAtBySession: runStartedAtBySession,
            now: now
        )

        let existingActivities = Activity<SuperHarnessActivityAttributes>.activities.filter {
            $0.activityState == .active || $0.activityState == .stale
        }

        if snapshot.isActive {
            activeBurstSessionIds.formUnion(snapshot.activeSessionIds)
            if let primary = existingActivities.first {
                // Deduplicate any extra Live Activities so only one consolidated card exists.
                for extra in existingActivities.dropFirst() {
                    let actId = extra.id
                    Task {
                        await extra.end(nil, dismissalPolicy: .immediate)
                        await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearActivityId: actId)
                    }
                }
                guard snapshot.fingerprint != lastAppliedFingerprint else { return }
                lastAppliedFingerprint = snapshot.fingerprint
                let content = ActivityContent(
                    state: snapshot.state,
                    staleDate: now.addingTimeInterval(900)
                )
                Task {
                    await primary.update(content)
                }
            } else if isForeground && areSystemActivitiesEnabled && !isRequestingActivity {
                isRequestingActivity = true
                lastAppliedFingerprint = snapshot.fingerprint
                let machineName = store.activeMachine?.displayName
                    ?? (store.pairedHostName.isEmpty ? "Superharness" : store.pairedHostName)
                let attributes = SuperHarnessActivityAttributes(machineName: machineName)
                let content = ActivityContent(
                    state: snapshot.state,
                    staleDate: now.addingTimeInterval(900)
                )
                do {
                    let activity = try Activity<SuperHarnessActivityAttributes>.request(
                        attributes: attributes,
                        content: content,
                        pushType: .token
                    )
                    observeActivity(activity)
                } catch {
                    lastAppliedFingerprint = nil
                }
                isRequestingActivity = false
            }
            return
        }

        // Idle: transition any active non-done Live Activity to a brief ~20s "Done" state.
        let runningActivities = existingActivities.filter { $0.content.state.phase != .done }
        guard !runningActivities.isEmpty else { return }

        let completedCount = max(1, activeBurstSessionIds.count)
        activeBurstSessionIds.removeAll()
        lastAppliedFingerprint = nil

        let doneState = SuperHarnessActivityContentState(
            phase: .done,
            workingCount: 0,
            attentionCount: 0,
            startedAtEpoch: floor(now.timeIntervalSince1970),
            items: [],
            deepLinkSessionId: nil,
            completedCount: completedCount
        )
        let doneContent = ActivityContent(state: doneState, staleDate: nil)
        let dismissAt = now.addingTimeInterval(Self.doneLingerSeconds)

        for activity in runningActivities {
            let actId = activity.id
            activeUpdateTokensByActivityId.removeValue(forKey: actId)
            Task {
                await activity.end(doneContent, dismissalPolicy: .after(dismissAt))
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearActivityId: actId)
            }
        }
        #endif
    }

    /// Immediately clears any lingering "Done" Live Activity when the user opens the app.
    public func dismissCompletedActivitiesOnAppOpen() {
        guard !isRunningInTests else { return }
        #if canImport(ActivityKit)
        for activity in Activity<SuperHarnessActivityAttributes>.activities {
            if activity.content.state.phase == .done || activity.activityState == .ended {
                let actId = activity.id
                activeUpdateTokensByActivityId.removeValue(forKey: actId)
                Task {
                    await activity.end(nil, dismissalPolicy: .immediate)
                    await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearActivityId: actId)
                }
            }
        }
        #endif
    }

    public func endAllImmediately(clearRelayTokens: Bool) {
        guard !isRunningInTests else { return }
        activeBurstSessionIds.removeAll()
        lastAppliedFingerprint = nil
        activeUpdateTokensByActivityId.removeAll()
        #if canImport(ActivityKit)
        for activity in Activity<SuperHarnessActivityAttributes>.activities {
            Task {
                await activity.end(nil, dismissalPolicy: .immediate)
            }
        }
        #endif
        if clearRelayTokens {
            Task {
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearAll: true)
            }
        }
    }

    #if canImport(ActivityKit)
    private func startSystemObservers() {
        // Attach to any Live Activity that was already running (e.g., started via APNs push-to-start).
        for existing in Activity<SuperHarnessActivityAttributes>.activities {
            observeActivity(existing)
        }

        // Observe push-to-start token rotations (iOS 17.2+).
        pushToStartTask?.cancel()
        pushToStartTask = Task { @MainActor [weak self] in
            for await tokenData in Activity<SuperHarnessActivityAttributes>.pushToStartTokenUpdates {
                guard let self else { return }
                let hex = tokenData.map { String(format: "%02x", $0) }.joined()
                self.lastPushToStartTokenHex = hex
                if self.isLiveActivitiesPreferenceEnabled {
                    await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laStartToken: hex)
                    await PushNotificationCoordinator.shared.syncLiveActivitiesPreferenceOnHost()
                }
            }
        }

        // Observe newly created Live Activities (both local requests and remote push-to-start wakes).
        activityUpdatesTask?.cancel()
        activityUpdatesTask = Task { @MainActor [weak self] in
            for await activity in Activity<SuperHarnessActivityAttributes>.activityUpdates {
                guard let self else { return }
                self.observeActivity(activity)
            }
        }
    }

    private func observeActivity(_ activity: Activity<SuperHarnessActivityAttributes>) {
        let actId = activity.id
        if perActivityTasks[actId] != nil { return }

        // If user disabled Live Activities, immediately terminate any remotely started one.
        if !isLiveActivitiesPreferenceEnabled {
            Task {
                await activity.end(nil, dismissalPolicy: .immediate)
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearAll: true)
            }
            return
        }

        // Deduplicate: keep the newly observed activity and end any older duplicates.
        for other in Activity<SuperHarnessActivityAttributes>.activities where other.id != actId {
            if other.activityState == .active || other.activityState == .stale {
                let oldId = other.id
                activeUpdateTokensByActivityId.removeValue(forKey: oldId)
                Task {
                    await other.end(nil, dismissalPolicy: .immediate)
                    await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearActivityId: oldId)
                }
            }
        }

        if let initialToken = activity.pushToken {
            let hex = initialToken.map { String(format: "%02x", $0) }.joined()
            activeUpdateTokensByActivityId[actId] = hex
            Task {
                await PushNotificationCoordinator.shared.uploadLiveActivityTokens(
                    laUpdateToken: hex,
                    laActivityId: actId
                )
            }
        }

        let tokenTask = Task { @MainActor [weak self] in
            for await tokenData in activity.pushTokenUpdates {
                guard let self else { return }
                let hex = tokenData.map { String(format: "%02x", $0) }.joined()
                self.activeUpdateTokensByActivityId[actId] = hex
                if self.isLiveActivitiesPreferenceEnabled {
                    await PushNotificationCoordinator.shared.uploadLiveActivityTokens(
                        laUpdateToken: hex,
                        laActivityId: actId
                    )
                }
            }
        }

        let stateTask = Task { @MainActor [weak self] in
            for await state in activity.activityStateUpdates {
                guard let self else { return }
                if state == .dismissed || state == .ended {
                    self.activeUpdateTokensByActivityId.removeValue(forKey: actId)
                    self.cancelActivityTasks(actId)
                    await PushNotificationCoordinator.shared.uploadLiveActivityTokens(laClearActivityId: actId)
                    break
                }
            }
        }

        perActivityTasks[actId] = [tokenTask, stateTask]
    }

    private func cancelActivityTasks(_ actId: String) {
        if let tasks = perActivityTasks.removeValue(forKey: actId) {
            for t in tasks { t.cancel() }
        }
    }
    #endif
}
