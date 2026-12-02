import SwiftUI

/// Calm, scrollable inline activity indicator (`Running >`) that expands on tap to inspect
/// live agent steps or running tasks without ever being pinned above the composer.
public struct LiveStepsBarView: View {
    public let activity: LiveActivityState
    public let accentColor: Color

    @State private var isExpanded: Bool = false
    /// The title on screen. It follows `titleText` only once a new value has held for a moment,
    /// so a command that runs for a second does not flash "Running", its name, then "Running".
    @State private var shownTitle: String?

    /// How long a new title must hold before it replaces the one on screen.
    static let titleSettleSeconds: Double = 1.2

    public init(activity: LiveActivityState, accentColor: Color) {
        self.activity = activity
        self.accentColor = accentColor
    }

    private var steps: [LiveStepItem] { activity.steps ?? [] }
    private var runningTasks: [RunningTaskItem] { activity.runningTasks ?? [] }
    private var isActivelyWorking: Bool {
        activity.isWorking || runningTasks.contains(where: { $0.isDaemon != true })
    }

    /// Steps or tasks to list under the row. Without extra details, the row has nothing to open.
    private var hasDetails: Bool { Self.canExpand(for: activity) }

    private var titleText: String { Self.resolvedTitle(for: activity) }

    private var progressBadge: String? { Self.resolvedBadge(for: activity) }

    static func canExpand(for activity: LiveActivityState) -> Bool {
        let steps = activity.steps ?? []
        if !steps.isEmpty { return true }
        let tasks = activity.runningTasks ?? []
        if tasks.count > 1 { return true }
        if let only = tasks.first {
            let hasFocus = !(activity.focus?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
            if hasFocus { return true }
            let summary = only.summary.trimmingCharacters(in: .whitespacesAndNewlines)
            let command = only.command?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            // Only expand a single background task when the expanded body actually adds command detail
            // beyond the title already displayed on the collapsed row.
            return !command.isEmpty && command != summary
        }
        return false
    }

    static func resolvedTitle(for activity: LiveActivityState) -> String {
        if let focus = activity.focus?.trimmingCharacters(in: .whitespacesAndNewlines), !focus.isEmpty {
            return focus
        }
        let steps = activity.steps ?? []
        if let active = steps.first(where: { $0.status == .inProgress }) {
            return active.title
        }
        let tasks = activity.runningTasks ?? []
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
        let activelyWorking = activity.isWorking || tasks.contains(where: { $0.isDaemon != true })
        return activelyWorking ? "Running" : "Activity"
    }

    static func resolvedBadge(for activity: LiveActivityState) -> String? {
        let steps = activity.steps ?? []
        if !steps.isEmpty {
            let done = steps.filter { $0.status == .done }.count
            return "\(done)/\(steps.count)"
        }
        let tasks = activity.runningTasks ?? []
        let hasFocus = !(activity.focus?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
        if hasFocus && !tasks.isEmpty {
            return tasks.count == 1 ? "1 task" : "\(tasks.count) tasks"
        }
        return nil
    }

    public var body: some View {
        content
            .task(id: titleText) {
                guard shownTitle != nil else {
                    shownTitle = titleText
                    return
                }
                try? await Task.sleep(nanoseconds: UInt64(Self.titleSettleSeconds * 1_000_000_000))
                if !Task.isCancelled { shownTitle = titleText }
            }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: SHLayout.itemGap) {
            SHInlineDisclosureRow(
                // Matches the desktop's running line: a terminal glyph in the harness colour
                // and a shimmering title while the thread works.
                icon: "apple.terminal",
                title: shownTitle ?? titleText,
                trailingBadge: progressBadge,
                tint: isActivelyWorking ? accentColor : SHColor.inkMuted,
                isShimmering: isActivelyWorking,
                isExpanded: isExpanded && hasDetails,
                isExpandable: hasDetails
            ) {
                isExpanded.toggle()
            }

            if isExpanded && hasDetails {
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
                    let titleShowsSingleTaskSummary = steps.isEmpty
                        && runningTasks.count == 1
                        && (activity.focus?.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ?? true)
                    ForEach(runningTasks) { task in
                        let summary = task.summary.trimmingCharacters(in: .whitespacesAndNewlines)
                        let command = task.command?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
                        if titleShowsSingleTaskSummary && !command.isEmpty && command != summary {
                            Text(command)
                                .font(SHTypography.monoSmall)
                                .foregroundStyle(SHColor.inkMuted)
                                .lineLimit(3)
                                .padding(.leading, 21)
                        } else {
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
                        }
                    }
                }
                // No indent: icons and text line up with the row that opens the list.
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(.bottom, 4)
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
