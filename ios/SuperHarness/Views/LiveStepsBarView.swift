import SwiftUI

/// Calm, scrollable inline activity indicator showing the active foreground turn (`Working` / tool
/// focus / steps) stacked cleanly above any running background tasks — matching Desktop's layout
/// so entering a turn while a background task runs always surfaces a live working indicator.
public struct LiveStepsBarView: View {
    public let activity: LiveActivityState
    public let accentColor: Color

    @State private var isStepsExpanded: Bool = false
    @State private var isTasksExpanded: Bool = false
    /// The foreground title on screen. Follows `foregroundTitle` once a new value holds briefly,
    /// so a sub-second tool call does not flash "Working", its name, then "Working".
    @State private var shownForegroundTitle: String?

    /// How long a new foreground title must hold before replacing the one on screen.
    static let titleSettleSeconds: Double = 1.2

    public init(activity: LiveActivityState, accentColor: Color) {
        self.activity = activity
        self.accentColor = accentColor
    }

    private var steps: [LiveStepItem] { activity.steps ?? [] }
    private var runningTasks: [RunningTaskItem] { activity.runningTasks ?? [] }
    private var showsForegroundRow: Bool { Self.showsForegroundRow(for: activity) }
    private var foregroundTitle: String { Self.resolvedForegroundTitle(for: activity) }
    private var stepsBadge: String? { Self.resolvedStepsBadge(for: activity) }
    private var hasStepDetails: Bool { !steps.isEmpty }
    private var tasksTitle: String { Self.resolvedTasksTitle(for: runningTasks) }
    private var hasTaskDetails: Bool { Self.canExpandTasks(for: runningTasks) }

    /// True whenever the foreground turn is actively working, has a tool focus, or has tracked steps.
    /// Background `runningTasks` alone render their own terminal row without a foreground indicator.
    static func showsForegroundRow(for activity: LiveActivityState) -> Bool {
        if activity.isWorking { return true }
        if let focus = activity.focus?.trimmingCharacters(in: .whitespacesAndNewlines), !focus.isEmpty {
            return true
        }
        return !(activity.steps?.isEmpty ?? true)
    }

    static func resolvedForegroundTitle(for activity: LiveActivityState) -> String {
        if let focus = activity.focus?.trimmingCharacters(in: .whitespacesAndNewlines), !focus.isEmpty {
            return focus
        }
        let steps = activity.steps ?? []
        if let active = steps.first(where: { $0.status == .inProgress }) {
            return active.title
        }
        return activity.isWorking ? "Working" : "Steps"
    }

    static func resolvedStepsBadge(for activity: LiveActivityState) -> String? {
        let steps = activity.steps ?? []
        guard !steps.isEmpty else { return nil }
        let done = steps.filter { $0.status == .done }.count
        return "\(done)/\(steps.count)"
    }

    static func resolvedTasksTitle(for tasks: [RunningTaskItem]) -> String {
        if tasks.count > 1 {
            return "\(tasks.count) tasks running"
        }
        if let task = tasks.first {
            let summary = task.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            if !summary.isEmpty { return summary }
            if let cmd = task.command?.trimmingCharacters(in: .whitespacesAndNewlines), !cmd.isEmpty {
                return cmd
            }
        }
        return "1 task running"
    }

    static func canExpandTasks(for tasks: [RunningTaskItem]) -> Bool {
        if tasks.count > 1 { return true }
        if let only = tasks.first {
            let summary = only.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            let command = only.command?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            // Only expand a single background task when the expanded body actually adds command detail
            // beyond the title already displayed on the collapsed row.
            return !command.isEmpty && command != summary
        }
        return false
    }

    public var body: some View {
        content
            .task(id: "\(showsForegroundRow)|\(foregroundTitle)") {
                guard showsForegroundRow else {
                    shownForegroundTitle = nil
                    return
                }
                guard shownForegroundTitle != nil else {
                    shownForegroundTitle = foregroundTitle
                    return
                }
                try? await Task.sleep(nanoseconds: UInt64(Self.titleSettleSeconds * 1_000_000_000))
                if !Task.isCancelled { shownForegroundTitle = foregroundTitle }
            }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: SHLayout.itemGap) {
            if showsForegroundRow {
                SHInlineDisclosureRow(
                    // Matches Desktop's WorkingIndicator: pulsing Superharness mark in harness color
                    // + shimmering Working / tool focus title while the turn is active.
                    icon: "checklist",
                    title: shownForegroundTitle ?? foregroundTitle,
                    trailingBadge: stepsBadge,
                    tint: activity.isWorking ? accentColor : SHColor.inkMuted,
                    isSpinning: activity.isWorking,
                    isShimmering: activity.isWorking,
                    isExpanded: isStepsExpanded && hasStepDetails,
                    isExpandable: hasStepDetails
                ) {
                    isStepsExpanded.toggle()
                }
                .accessibilityIdentifier("transcript.liveWorking")

                if isStepsExpanded && hasStepDetails {
                    VStack(alignment: .leading, spacing: SHLayout.itemGap) {
                        ForEach(steps) { step in
                            // First-baseline alignment keeps the status icon on the first line
                            // when a step title wraps to two.
                            HStack(alignment: .firstTextBaseline, spacing: 7) {
                                Image(systemName: stepIcon(step.status))
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(stepColor(step.status))
                                    .frame(width: 14)
                                Text(step.title)
                                    .font(SHTypography.caption)
                                    .foregroundStyle(step.status == .done ? SHColor.inkMuted : SHColor.inkSecondary)
                                    .lineLimit(2)
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.bottom, 4)
                }
            }

            if !runningTasks.isEmpty {
                let anyActiveBg = runningTasks.contains(where: { $0.isDaemon != true })
                SHInlineDisclosureRow(
                    icon: "apple.terminal",
                    title: tasksTitle,
                    trailingBadge: nil,
                    tint: anyActiveBg ? accentColor : SHColor.inkMuted,
                    isSpinning: false,
                    // While the foreground turn is actively shimmering above, keep background tasks calm
                    // so the active thinking/working line remains the primary visual focus.
                    isShimmering: anyActiveBg && !activity.isWorking,
                    isExpanded: isTasksExpanded && hasTaskDetails,
                    isExpandable: hasTaskDetails
                ) {
                    isTasksExpanded.toggle()
                }
                .accessibilityIdentifier("transcript.runningTasks")

                if isTasksExpanded && hasTaskDetails {
                    VStack(alignment: .leading, spacing: SHLayout.itemGap) {
                        let singleTask = runningTasks.count == 1
                        ForEach(runningTasks) { task in
                            let summary = task.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                            let command = task.command?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                            if singleTask && !command.isEmpty && command != summary {
                                Text(command)
                                    .font(SHTypography.monoSmall)
                                    .foregroundStyle(SHColor.inkMuted)
                                    .lineLimit(3)
                                    .padding(.leading, 21)
                            } else {
                                VStack(alignment: .leading, spacing: 2) {
                                    HStack(alignment: .firstTextBaseline, spacing: 7) {
                                        Image(systemName: "apple.terminal")
                                            .font(.system(size: 11))
                                            .foregroundStyle(accentColor)
                                            .frame(width: 14)
                                        Text(summary.isEmpty ? (command.isEmpty ? "Running task" : command) : summary)
                                            .font(SHTypography.caption)
                                            .foregroundStyle(SHColor.inkSecondary)
                                            .lineLimit(1)
                                    }
                                    if !command.isEmpty && command != summary {
                                        Text(command)
                                            .font(SHTypography.monoSmall)
                                            .foregroundStyle(SHColor.inkFaint)
                                            .lineLimit(2)
                                            .padding(.leading, 21)
                                    }
                                }
                            }
                        }
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.bottom, 4)
                }
            }
        }
    }

    private func stepIcon(_ status: LiveStepStatus) -> String {
        switch status {
        case .done: return "checkmark.circle.fill"
        case .inProgress: return "circle.dotted"
        case .pending: return "circle"
        case .skipped: return "minus.circle"
        case .failed: return "xmark.circle.fill"
        }
    }

    private func stepColor(_ status: LiveStepStatus) -> Color {
        switch status {
        case .done: return SHColor.statusSuccess
        case .inProgress: return accentColor
        case .pending, .skipped: return SHColor.inkFaint
        case .failed: return SHColor.statusDanger
        }
    }
}
