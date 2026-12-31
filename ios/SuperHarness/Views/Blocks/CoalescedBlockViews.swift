import SwiftUI
#if canImport(UIKit)
import UIKit
#endif
#if canImport(QuickLook)
import QuickLook
#endif
#if canImport(WebKit)
import WebKit
#endif

// MARK: - Block Coalescing

public enum CoalescedSegment: Sendable, Equatable {
    case single(UnifiedBlock)
    case traceGroup([UnifiedBlock])
    case imageGroup([UnifiedBlock])

    public static func coalesce(_ blocks: [UnifiedBlock]) -> [CoalescedSegment] {
        var result: [CoalescedSegment] = []
        var traceBuf: [UnifiedBlock] = []
        var imageBuf: [UnifiedBlock] = []

        func flushTrace() {
            if !traceBuf.isEmpty {
                // Coalesce diffs and multi-step traces under one calm disclosure row;
                // a single standalone diff also folds into a traceGroup so file changes never spam the main view.
                if traceBuf.count >= 2 || traceBuf.contains(where: { if case .fileChange = $0 { return true }; return false }) {
                    result.append(.traceGroup(traceBuf))
                } else if let only = traceBuf.first {
                    result.append(.single(only))
                }
                traceBuf.removeAll(keepingCapacity: true)
            }
        }

        func flushImages() {
            if !imageBuf.isEmpty {
                result.append(.imageGroup(imageBuf))
                imageBuf.removeAll(keepingCapacity: true)
            }
        }

        for block in blocks {
            if block.isTraceBlock {
                flushImages()
                traceBuf.append(block)
            } else if case .image = block {
                flushTrace()
                imageBuf.append(block)
            } else {
                flushTrace()
                flushImages()
                result.append(.single(block))
            }
        }
        flushTrace()
        flushImages()
        return result
    }
}

// MARK: - Collapsed Trace Group (Compact Inline Disclosure Row)

public struct CollapsedTraceGroupView: View, Equatable {
    public let blocks: [UnifiedBlock]
    public var trailingMeta: String? = nil
    public let onAnswerQuestion: (String) -> Void
    public let onTapImage: (LightboxPayload) -> Void
    public let onLoadMedia: ((String) async -> Data?)?
    @State private var isExpanded: Bool = false

    nonisolated public static func == (lhs: CollapsedTraceGroupView, rhs: CollapsedTraceGroupView) -> Bool {
        lhs.blocks == rhs.blocks && lhs.trailingMeta == rhs.trailingMeta
    }

    public init(
        blocks: [UnifiedBlock],
        trailingMeta: String? = nil,
        onAnswerQuestion: @escaping (String) -> Void,
        onTapImage: @escaping (LightboxPayload) -> Void,
        onLoadMedia: ((String) async -> Data?)? = nil
    ) {
        self.blocks = blocks
        self.trailingMeta = trailingMeta
        self.onAnswerQuestion = onAnswerQuestion
        self.onTapImage = onTapImage
        self.onLoadMedia = onLoadMedia
    }

    public var body: some View {
        VStack(alignment: .leading, spacing: SHLayout.itemGap) {
            SHInlineDisclosureRow(
                icon: summaryIcon,
                title: summaryText,
                trailingMeta: trailingMeta,
                isExpanded: isExpanded
            ) {
                isExpanded.toggle()
            }

            if isExpanded {
                let coalesced = Self.coalesceConsecutiveFileChanges(blocks)
                VStack(alignment: .leading, spacing: 8) {
                    ForEach(Array(coalesced.enumerated()), id: \.offset) { _, block in
                        CompactTraceRowView(
                            block: block,
                            onAnswerQuestion: onAnswerQuestion,
                            onTapImage: onTapImage,
                            onLoadMedia: onLoadMedia
                        )
                    }
                }
                // The expanded rows start at the same left edge as the row that opens them.
                .padding(.top, 2)
            }
        }
    }

    /// Coalesces consecutive `.fileChange` blocks into a single compact file list block
    /// so bursts of edits show as one clean list of files rather than stacked cards.
    private static func coalesceConsecutiveFileChanges(_ blocks: [UnifiedBlock]) -> [UnifiedBlock] {
        var result: [UnifiedBlock] = []
        var pendingChanges: [FileChangeEntry] = []

        func flushPending() {
            guard !pendingChanges.isEmpty else { return }
            result.append(.fileChange(changes: pendingChanges, status: nil))
            pendingChanges = []
        }

        for block in blocks {
            if case .fileChange(let changes, _) = block {
                pendingChanges.append(contentsOf: changes)
            } else {
                flushPending()
                result.append(block)
            }
        }
        flushPending()
        return result
    }

    private var summaryIcon: String {
        let cmdCount = blocks.filter { if case .command = $0 { return true }; return false }.count
        let thinkCount = blocks.filter { if case .thinking = $0 { return true }; return false }.count
        if cmdCount > 0 && thinkCount == 0 { return "list.bullet" }
        if thinkCount > 0 { return "sparkles" }
        return "list.bullet"
    }

    private var summaryText: String {
        var counts: [String] = []
        let thinkCount = blocks.filter { if case .thinking = $0 { return true }; return false }.count
        let cmdCount = blocks.filter { if case .command = $0 { return true }; return false }.count
        let toolCount = blocks.filter { if case .toolCall = $0 { return true }; return false }.count
        let searchCount = blocks.filter { if case .webSearch = $0 { return true }; return false }.count
        let diffFileCount = blocks.reduce(0) { acc, blk in
            if case .fileChange(let changes, _) = blk { return acc + max(1, changes.count) }
            return acc
        }
        if thinkCount > 0 { counts.append(thinkCount == 1 ? "Thought" : "\(thinkCount) thoughts") }
        if cmdCount > 0 {
            counts.append(cmdCount == 1 ? "Ran 1 command" : "Ran \(cmdCount) commands")
        }
        if toolCount > 0 { counts.append(toolCount == 1 ? "1 tool" : "\(toolCount) tools") }
        if searchCount > 0 { counts.append(searchCount == 1 ? "1 search" : "\(searchCount) searches") }
        if diffFileCount > 0 {
            counts.append(diffFileCount == 1 ? "1 file changed" : "\(diffFileCount) files changed")
        }
        return counts.isEmpty ? "\(blocks.count) steps" : counts.joined(separator: " · ")
    }
}


// MARK: - Slim Mobile Trace Row (Replaces Bulky Stacked Cards Inside CollapsedTraceGroupView)

private struct CompactTraceRowView: View {
    let block: UnifiedBlock
    let onAnswerQuestion: (String) -> Void
    let onTapImage: (LightboxPayload) -> Void
    let onLoadMedia: ((String) async -> Data?)?

    @State private var isDetailOpen: Bool = false

    private static func stripOuterQuotes(_ raw: String) -> String {
        let t = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if t.count >= 2 && ((t.hasPrefix("\"") && t.hasSuffix("\"")) || (t.hasPrefix(") && t.hasSuffix("))) {
            return String(t.dropFirst().dropLast())
        }
        return t
    }

    var body: some View {
        switch block {
        case .command(let command, _, let output, let exitCode, let durationMs, let status):
            let cleanCmd = Self.stripOuterQuotes(command)
            let isRunning = status?.lowercased() == "running"
            let failed = (exitCode ?? 0) != 0 || status?.lowercased() == "failed"
            let hasOutput = !(output ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

            let canExpand = hasOutput || ScrollingCommandText.isMultiLine(cleanCmd)
            VStack(alignment: .leading, spacing: 0) {
                HStack(alignment: .top, spacing: 8) {
                    if isRunning {
                        SHActivityPulse(tint: SHColor.accentInfo, size: 10)
                            .frame(width: 14, height: ScrollingCommandText.lineHeight)
                    } else {
                        Image(systemName: failed ? "xmark.circle.fill" : "terminal")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(failed ? SHColor.statusDanger : SHColor.inkFaint)
                            .frame(width: 14, height: ScrollingCommandText.lineHeight)
                    }
                    ScrollingCommandText(text: cleanCmd, color: SHColor.inkSecondary, showsAllLines: false)
                    if let durationMs, durationMs >= 1000 {
                        Text(String(format: "%.1fs", durationMs / 1000.0))
                            .font(.system(size: 10, design: .monospaced))
                            .foregroundStyle(SHColor.inkFaint)
                            .frame(height: ScrollingCommandText.lineHeight)
                    }
                    if canExpand {
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9.5, weight: .semibold))
                            .foregroundStyle(SHColor.inkFaint)
                            .rotationEffect(.degrees(isDetailOpen ? 90 : 0))
                            .frame(height: ScrollingCommandText.lineHeight)
                    }
                }
                .padding(.horizontal, 10)
                .padding(.top, 8)
                .padding(.bottom, isDetailOpen && ScrollingCommandText.remainingLines(of: cleanCmd) != nil ? 4 : 8)
                .contentShape(Rectangle())
                .onTapGesture {
                    if canExpand {
                        withAnimation(.easeInOut(duration: 0.14)) { isDetailOpen.toggle() }
                    }
                }
                .accessibilityAddTraits(canExpand ? .isButton : [])

                // The rest of a multi-line command, at the card's full width.
                if isDetailOpen, let rest = ScrollingCommandText.remainingLines(of: cleanCmd) {
                    ScrollingCommandText(text: rest, color: SHColor.inkSecondary, showsAllLines: true, keepsIndentation: true)
                        .padding(.horizontal, 10)
                        .padding(.bottom, 8)
                }

                if isDetailOpen, let output, !output.isEmpty {
                    Divider()
                        .overlay(SHColor.lineHairline)
                    SHScrollInset(maxHeight: 220, axes: [.horizontal, .vertical]) {
                        Text(output)
                            .font(SHTypography.monoSmall)
                            .foregroundStyle(SHColor.inkSecondary)
                            .textSelection(.enabled)
                            .padding(.horizontal, 10)
                            .padding(.vertical, 9)
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(SHColor.surfaceCode)
                }
            }
            .shRecessedWell(cornerRadius: SHRadius.lg)
            .contextMenu {
                Button {
                    SHTraceCopySupport.copyToClipboard(cleanCmd)
                } label: {
                    Label("Copy Command", systemImage: "terminal")
                }
                if let output, !output.isEmpty {
                    Button {
                        SHTraceCopySupport.copyToClipboard(output)
                    } label: {
                        Label("Copy Output", systemImage: "doc.plaintext")
                    }
                    Button {
                        SHTraceCopySupport.copyToClipboard(
                            SHTraceCopySupport.formatCommandCopyText(command: cleanCmd, output: output)
                        )
                    } label: {
                        Label("Copy Command & Output", systemImage: "doc.on.doc")
                    }
                }
            }

        case .thinking(let text, let summary):
            let trimmedText = text.trimmingCharacters(in: .whitespacesAndNewlines)
            let trimmedSummary = summary?.trimmingCharacters(in: .whitespacesAndNewlines)
            let hasDistinctSummary: Bool = {
                guard let s = trimmedSummary, !s.isEmpty else { return false }
                return s != trimmedText
            }()
            let rawHeader = hasDistinctSummary
                ? (trimmedSummary ?? "Thought")
                : (trimmedText.isEmpty ? "Thought" : trimmedText)
            let collapsedHeaderLine = rawHeader
                .components(separatedBy: .newlines)
                .map { $0.trimmingCharacters(in: .whitespaces) }
                .first(where: { !$0.isEmpty }) ?? "Thought"
            let displaySource = isDetailOpen ? rawHeader : collapsedHeaderLine
            let copyThoughtText = !trimmedText.isEmpty ? trimmedText : rawHeader
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    withAnimation(.easeInOut(duration: 0.14)) { isDetailOpen.toggle() }
                } label: {
                    HStack(alignment: .top, spacing: 7) {
                        Image(systemName: "sparkles")
                            .font(.system(size: 10.5))
                            .foregroundStyle(SHColor.inkFaint)
                            .frame(width: 12)
                            .padding(.top, 2.5)
                        Text(SHMarkdownCache.inlineAttributedString(for: displaySource, isUserBubble: false, scale: 0.85))
                            .font(.system(size: 12.5))
                            .foregroundStyle(isDetailOpen && !hasDistinctSummary ? SHColor.inkSecondary : SHColor.inkMuted)
                            .lineLimit(isDetailOpen ? nil : 1)
                            .multilineTextAlignment(.leading)
                            .frame(maxWidth: .infinity, alignment: .leading)
                        Image(systemName: "chevron.right")
                            .font(.system(size: 9, weight: .semibold))
                            .foregroundStyle(SHColor.inkFaint)
                            .rotationEffect(.degrees(isDetailOpen ? 90 : 0))
                            .padding(.top, 3.5)
                    }
                    .padding(.vertical, 5)
                    // No side inset: expanded rows line up with the row that opens them.
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isDetailOpen && hasDistinctSummary && !trimmedText.isEmpty {
                    SHScrollInset(maxHeight: 240) {
                        SHMarkdownView(text: trimmedText, isUserBubble: false)
                            .textSelection(.enabled)
                            .padding(10)
                            .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg, elevation: .tile)
                    .padding(.bottom, 6)
                }
            }
            .contextMenu {
                if !copyThoughtText.isEmpty {
                    Button {
                        SHTraceCopySupport.copyToClipboard(copyThoughtText)
                    } label: {
                        Label("Copy Thought", systemImage: "doc.on.doc")
                    }
                }
                if hasDistinctSummary, let trimmedSummary, !trimmedSummary.isEmpty {
                    Button {
                        SHTraceCopySupport.copyToClipboard(trimmedSummary)
                    } label: {
                        Label("Copy Summary", systemImage: "text.quote")
                    }
                }
            }

        case .toolCall(let name, let server, let args, let output, let status, _):
            let label = [server, name].compactMap { $0?.isEmpty == false ? $0 : nil }.joined(separator: " · ")
            let hasBody = !(args ?? "").isEmpty || !(output ?? "").isEmpty
            let isRunning = status?.lowercased() == "running"
            let fullToolCopy = SHTraceCopySupport.formatToolCallCopyText(
                name: name,
                server: server,
                args: args,
                output: output
            )
            VStack(alignment: .leading, spacing: 4) {
                Button {
                    if hasBody {
                        withAnimation(.easeInOut(duration: 0.14)) { isDetailOpen.toggle() }
                    }
                } label: {
                    HStack(alignment: .center, spacing: 7) {
                        if isRunning {
                            SHActivityPulse(tint: SHColor.accentInfo, size: 9)
                                .frame(width: 12, height: 12)
                        } else {
                            Image(systemName: "wrench.adjustable")
                                .font(.system(size: 10.5))
                                .foregroundStyle(SHColor.inkFaint)
                                .frame(width: 12)
                        }
                        Text(label.isEmpty ? name : label)
                            .font(.system(size: 12, design: .monospaced))
                            .foregroundStyle(SHColor.inkSecondary)
                            .lineLimit(1)
                        Spacer(minLength: 4)
                        if hasBody {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(SHColor.inkFaint)
                                .rotationEffect(.degrees(isDetailOpen ? 90 : 0))
                        }
                    }
                    .padding(.vertical, 5)
                    // No side inset: expanded rows line up with the row that opens them.
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)

                if isDetailOpen {
                    SHScrollInset(maxHeight: 240) {
                        VStack(alignment: .leading, spacing: 4) {
                            if let args, !args.isEmpty {
                                Text(args)
                                    .font(SHTypography.monoSmall)
                                    .foregroundStyle(SHColor.inkMuted)
                                    .textSelection(.enabled)
                            }
                            if let output, !output.isEmpty {
                                Text(output)
                                    .font(SHTypography.monoSmall)
                                    .foregroundStyle(SHColor.inkSecondary)
                                    .textSelection(.enabled)
                            }
                        }
                        .padding(9)
                        .frame(maxWidth: .infinity, alignment: .leading)
                    }
                    .shRecessedWell(cornerRadius: SHRadius.lg)
                }
            }
            .contextMenu {
                if let output, !output.isEmpty {
                    Button {
                        SHTraceCopySupport.copyToClipboard(output)
                    } label: {
                        Label("Copy Output", systemImage: "doc.plaintext")
                    }
                }
                if let args, !args.isEmpty {
                    Button {
                        SHTraceCopySupport.copyToClipboard(args)
                    } label: {
                        Label("Copy Arguments", systemImage: "curlybraces")
                    }
                }
                Button {
                    SHTraceCopySupport.copyToClipboard(fullToolCopy)
                } label: {
                    Label(hasBody ? "Copy Tool Call" : "Copy Tool Name", systemImage: "doc.on.doc")
                }
            }

        case .fileChange(let changes, _):
            CoalescedFileListCard(changes: changes)

        case .webSearch(let query, _):
            HStack(spacing: 7) {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 10.5))
                    .foregroundStyle(SHColor.inkFaint)
                    .frame(width: 12)
                Text(query)
                    .font(.system(size: 12.5))
                    .foregroundStyle(SHColor.inkSecondary)
                    .lineLimit(1)
                Spacer(minLength: 0)
            }
            .padding(.vertical, 5)
            // No side inset: expanded rows line up with the row that opens them.
            .contentShape(Rectangle())
            .contextMenu {
                Button {
                    SHTraceCopySupport.copyToClipboard(query)
                } label: {
                    Label("Copy Search Query", systemImage: "doc.on.doc")
                }
            }

        default:
            UnifiedBlockView(
                block: block,
                isUserBubble: false,
                onAnswerQuestion: onAnswerQuestion,
                onTapImage: onTapImage,
                onLoadMedia: onLoadMedia
            )
        }
    }
}

/// Compact, cohesive list of changed files (deduplicating repeated edits to the same path),
/// with diffs collapsed by default so bursts of edits read cleanly at a glance.
private struct CoalescedFileListCard: View {
    let changes: [FileChangeEntry]
    @State private var expandedPaths: Set<String> = []

    private struct MergedFile: Identifiable {
        let id: String
        let cleanPath: String
        let basename: String
        let parentDir: String?
        let kind: String
        let editCount: Int
        let combinedDiff: String?
    }

    private var mergedFiles: [MergedFile] {
        var order: [String] = []
        var grouped: [String: (kind: String, count: Int, diffs: [String])] = [:]
        for item in changes {
            let trimmed = item.path
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .trimmingCharacters(in: CharacterSet(charactersIn: "\"'"))
            guard !trimmed.isEmpty else { continue }
            if grouped[trimmed] == nil {
                order.append(trimmed)
                grouped[trimmed] = (item.kind, 1, item.diff.map { [$0] } ?? [])
            } else {
                grouped[trimmed]!.count += 1
                if let d = item.diff, !d.isEmpty {
                    grouped[trimmed]!.diffs.append(d)
                }
            }
        }
        return order.map { path in
            let info = grouped[path]!
            let ns = path as NSString
            let base = ns.lastPathComponent.isEmpty ? path : ns.lastPathComponent
            let dirPath = ns.deletingLastPathComponent
            let parent = (dirPath as NSString).lastPathComponent
            let cleanParent = (!parent.isEmpty && parent != "/" && parent != ".") ? parent : nil
            let diff = info.diffs.isEmpty ? nil : info.diffs.joined(separator: "\n")
            return MergedFile(
                id: path,
                cleanPath: path,
                basename: base,
                parentDir: cleanParent,
                kind: info.kind,
                editCount: info.count,
                combinedDiff: diff
            )
        }
    }

    private func badgeInfo(for kind: String) -> (letter: String, color: Color) {
        switch kind.lowercased() {
        case "create", "add", "write":
            return ("A", SHColor.statusSuccess)
        case "delete", "remove":
            return ("D", SHColor.statusDanger)
        default:
            return ("E", SHColor.statusWarning)
        }
    }

    var body: some View {
        let files = mergedFiles
        VStack(alignment: .leading, spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "doc.badge.gearshape")
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(SHColor.statusSuccess)
                Text(files.count == 1 ? "1 file changed" : "\(files.count) files changed")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundStyle(SHColor.inkMuted)
                Spacer()
            }
            .padding(.horizontal, 10)
            .padding(.top, 8)
            .padding(.bottom, 6)

            ForEach(Array(files.enumerated()), id: \.element.id) { idx, file in
                if idx > 0 {
                    Divider()
                        .overlay(SHColor.lineHairline)
                        .padding(.horizontal, 10)
                }
                let badge = badgeInfo(for: file.kind)
                let isOpen = expandedPaths.contains(file.id)
                let hasDiff = !(file.combinedDiff ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty

                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        guard hasDiff else { return }
                        withAnimation(.easeInOut(duration: 0.14)) {
                            if isOpen {
                                expandedPaths.remove(file.id)
                            } else {
                                expandedPaths.insert(file.id)
                            }
                        }
                    } label: {
                        HStack(spacing: 8) {
                            Text(badge.letter)
                                .font(.system(size: 10, weight: .bold, design: .monospaced))
                                .foregroundStyle(badge.color)
                                .frame(width: 18, height: 18)
                                .background(badge.color.opacity(0.14), in: RoundedRectangle(cornerRadius: 4, style: .continuous))

                            HStack(spacing: 4) {
                                if let parent = file.parentDir {
                                    Text("\(parent)/")
                                        .font(.system(size: 12, design: .monospaced))
                                        .foregroundStyle(SHColor.inkFaint)
                                        .lineLimit(1)
                                }
                                Text(file.basename)
                                    .font(.system(size: 12, weight: .medium, design: .monospaced))
                                    .foregroundStyle(SHColor.inkPrimary)
                                    .lineLimit(1)
                            }
                            .truncationMode(.middle)

                            if file.editCount > 1 {
                                Text("\(file.editCount)×")
                                    .font(.system(size: 10, weight: .medium, design: .monospaced))
                                    .foregroundStyle(SHColor.inkFaint)
                                    .padding(.horizontal, 5)
                                    .padding(.vertical, 1)
                                    .background(SHColor.surfaceBubble, in: Capsule())
                            }

                            Spacer(minLength: 4)

                            if hasDiff {
                                Image(systemName: "chevron.right")
                                    .font(.system(size: 9, weight: .semibold))
                                    .foregroundStyle(SHColor.inkFaint)
                                    .rotationEffect(.degrees(isOpen ? 90 : 0))
                            }
                        }
                        .padding(.horizontal, 10)
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if isOpen, let diff = file.combinedDiff {
                        ScrollView(.horizontal, showsIndicators: false) {
                            Text(diff)
                                .font(SHTypography.monoSmall)
                                .foregroundStyle(SHColor.inkSecondary)
                                .textSelection(.enabled)
                                .padding(.horizontal, 10)
                                .padding(.vertical, 8)
                        }
                        .frame(maxHeight: 180)
                        .background(SHColor.surfaceCode)
                    }
                }
            }
        }
        .background(SHColor.surfaceSubtle)
        .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                .strokeBorder(Color.white.opacity(0.07), lineWidth: 0.75)
        )
    }
}

// MARK: - Unified Block Switcher (All 10 Block Variants)

public struct UnifiedBlockView: View, Equatable {
    public let block: UnifiedBlock
    public let isUserBubble: Bool
    public let onAnswerQuestion: (String) -> Void
    public let onTapImage: (LightboxPayload) -> Void
    public let onLoadMedia: ((String) async -> Data?)?

    nonisolated public static func == (lhs: UnifiedBlockView, rhs: UnifiedBlockView) -> Bool {
        lhs.block == rhs.block && lhs.isUserBubble == rhs.isUserBubble
    }

    public init(
        block: UnifiedBlock,
        isUserBubble: Bool,
        onAnswerQuestion: @escaping (String) -> Void,
        onTapImage: @escaping (LightboxPayload) -> Void,
        onLoadMedia: ((String) async -> Data?)? = nil
    ) {
        self.block = block
        self.isUserBubble = isUserBubble
        self.onAnswerQuestion = onAnswerQuestion
        self.onTapImage = onTapImage
        self.onLoadMedia = onLoadMedia
    }

    public var body: some View {
        switch block {
        case .text(let text):
            MarkdownTextBlockView(text: text, isUserBubble: isUserBubble)
                .equatable()
        case .image(let path, let name, let dataUrl):
            ImageBlockView(path: path, name: name, dataUrl: dataUrl, onTapImage: onTapImage, onLoadMedia: onLoadMedia)
        case .video(let path, let name, let mimeType):
            VideoBlockView(path: path, name: name, mimeType: mimeType, onTapImage: onTapImage)
                .equatable()
        case .thinking(let text, let summary):
            ThinkingBlockView(text: text, summary: summary)
                .equatable()
        case .command(let command, let cwd, let output, let exitCode, let durationMs, let status):
            CommandBlockView(command: command, cwd: cwd, output: output, exitCode: exitCode, durationMs: durationMs, status: status)
                .equatable()
        case .fileChange(let changes, let status):
            FileChangeBlockView(changes: changes, status: status)
                .equatable()
        case .toolCall(let name, let server, let args, let output, let status, let durationMs):
            ToolCallBlockView(name: name, server: server, args: args, output: output, status: status, durationMs: durationMs)
                .equatable()
        case .webSearch(let query, let url):
            WebSearchBlockView(query: query, url: url)
                .equatable()
        case .question(let questions, let answered):
            QuestionBlockView(questions: questions, answered: answered ?? false, onSubmit: onAnswerQuestion)
        case .notice(let title, let detail):
            NoticeBlockView(title: title, detail: detail)
                .equatable()
        }
    }
}

// MARK: - 1. Markdown Text + Copyable Fenced Code Blocks (Powered by SHMarkdownView GFM Engine)

enum SHTextEmbedSegment: Equatable, Sendable {
    case markdown(String)
    case embed(filePath: String, title: String)
}

enum SHAgentEmbedSupport {
    nonisolated private static let tokenRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: "(```[\\s\\S]*?```|`[^`\\n]+`|<agent-embed\\b([^>]*?)(?:/>|>\\s*</agent-embed>))",
        options: [.caseInsensitive]
    )

    nonisolated private static let srcAttrRegex: NSRegularExpression? = try? NSRegularExpression(
        pattern: "\\bsrc\\s*=\\s*(?:\"([^\"]+)\"|'([^']+)'|([^\\s>]+))",
        options: [.caseInsensitive]
    )

    nonisolated static func decodeEmbedFilePath(_ src: String) -> String? {
        let trimmed = src.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if trimmed.lowercased().hasPrefix("file://") {
            if let url = URL(string: trimmed), url.isFileURL {
                return url.path
            }
            let stripped = String(trimmed.dropFirst("file://".count))
            return stripped.removingPercentEncoding ?? stripped
        }
        if trimmed.lowercased().hasPrefix("sandbox:") {
            var stripped = trimmed.replacingOccurrences(
                of: "^sandbox:/{0,2}",
                with: "",
                options: [.regularExpression, .caseInsensitive]
            )
            stripped = stripped.removingPercentEncoding ?? stripped
            if !stripped.isEmpty && !stripped.hasPrefix("/") {
                stripped = "/" + stripped
            }
            return stripped.isEmpty ? nil : stripped
        }
        if trimmed.hasPrefix("/") {
            return trimmed
        }
        return nil
    }

    /// Splits markdown text containing `<agent-embed src="file:///...html">` tags into
    /// alternating markdown and inline HTML widget segments, ignoring examples inside
    /// fenced code blocks or inline code spans.
    nonisolated static func split(_ raw: String) -> [SHTextEmbedSegment] {
        guard !raw.isEmpty, raw.range(of: "<agent-embed", options: .caseInsensitive) != nil,
              let tokenRegex else {
            return [.markdown(raw)]
        }

        let nsRaw = raw as NSString
        let matches = tokenRegex.matches(in: raw, options: [], range: NSRange(location: 0, length: nsRaw.length))
        guard !matches.isEmpty else { return [.markdown(raw)] }

        var segments: [SHTextEmbedSegment] = []
        var cursor = 0

        func pushMarkdown(_ chunk: String) {
            guard !chunk.isEmpty else { return }
            if case .markdown(let prev) = segments.last {
                segments[segments.count - 1] = .markdown(prev + chunk)
            } else {
                segments.append(.markdown(chunk))
            }
        }

        for match in matches {
            let fullRange = match.range(at: 0)
            let attrsRange = match.range(at: 2)
            if attrsRange.location == NSNotFound {
                let end = fullRange.location + fullRange.length
                pushMarkdown(nsRaw.substring(with: NSRange(location: cursor, length: end - cursor)))
                cursor = end
                continue
            }

            let attrs = nsRaw.substring(with: attrsRange)
            var rawSrc = ""
            if let srcAttrRegex,
               let srcMatch = srcAttrRegex.firstMatch(in: attrs, options: [], range: NSRange(location: 0, length: (attrs as NSString).length)) {
                for g in 1...3 {
                    let r = srcMatch.range(at: g)
                    if r.location != NSNotFound {
                        rawSrc = (attrs as NSString).substring(with: r)
                        break
                    }
                }
            }

            guard let filePath = decodeEmbedFilePath(rawSrc),
                  filePath.lowercased().hasSuffix(".html") || filePath.lowercased().hasSuffix(".htm") else {
                let end = fullRange.location + fullRange.length
                pushMarkdown(nsRaw.substring(with: NSRange(location: cursor, length: end - cursor)))
                cursor = end
                continue
            }

            let before = nsRaw.substring(with: NSRange(location: cursor, length: fullRange.location - cursor))
            if !before.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
                pushMarkdown(before)
            }
            let fileName = (filePath as NSString).lastPathComponent
            segments.append(.embed(filePath: filePath, title: fileName.isEmpty ? "Interactive preview" : fileName))
            cursor = fullRange.location + fullRange.length
        }

        let tail = nsRaw.substring(from: cursor)
        if !tail.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty || segments.isEmpty {
            pushMarkdown(tail)
        }
        return segments
    }

    /// Injects Superharness's dark theme CSS custom properties and a `WKScriptMessageHandler`
    /// auto-height & clipboard bridge matching Desktop's `injectEmbedPreviewRuntime`.
    nonisolated static func injectEmbedRuntime(html: String) -> String {
        let headInjection = """
        <meta name="viewport" content="width=device-width, initial-scale=1.0, maximum-scale=1.0, user-scalable=no" />
        <style data-sh-embed-theme>
        :root {
          color-scheme: dark;
          --background: #16171b;
          --content: #16171b;
          --card: #1d1f25;
          --sidebar: #131418;
          --card-border: rgba(255, 255, 255, 0.09);
          --border: rgba(255, 255, 255, 0.11);
          --foreground: #f4f4f5;
          --muted-foreground: #a1a1aa;
          --placeholder: #71717a;
          --code-foreground: #e4e4e7;
          --primary: #3b82f6;
          --primary-foreground: #ffffff;
          --secondary: #27272a;
          --secondary-foreground: #f4f4f5;
          --accent: #27272a;
          --link: #60a5fa;
          --success: #34d399;
          --warning: #fbbf24;
          --error: #f87171;
          --chart-1: #60a5fa;
          --chart-2: #34d399;
          --chart-3: #c084fc;
          --chart-4: #fbbf24;
          --chart-5: #f87171;
          --chart-6: #22d3ee;
        }
        html, body {
          margin: 0;
          padding: 0;
          background: transparent;
          color: var(--foreground);
          font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
          font-size: 14px;
          overflow-x: hidden;
          -webkit-text-size-adjust: 100%;
        }
        </style>
        <script data-sh-embed-bridge>
        (function () {
          var lastHeight = 0;
          function post(msg) {
            try {
              if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.shEmbed) {
                window.webkit.messageHandlers.shEmbed.postMessage(msg);
              }
            } catch (e) {}
          }
          function measureContentHeight() {
            try {
              var body = document.body;
              if (!body) return 0;
              var maxBottom = 0;
              var children = body.children;
              for (var i = 0; i < children.length; i++) {
                var el = children[i];
                if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') continue;
                var rect = el.getBoundingClientRect();
                if (rect.bottom > maxBottom) maxBottom = rect.bottom;
              }
              var h = Math.ceil(Math.max(maxBottom, body.scrollHeight || 0, body.offsetHeight || 0));
              return h;
            } catch (e) {
              return 0;
            }
          }
          function reportHeight() {
            var h = measureContentHeight();
            if (h > 0 && Math.abs(h - lastHeight) > 2) {
              lastHeight = h;
              post({ type: 'resize', height: h });
            }
          }
          try {
            var proxyWrite = function (text) {
              post({ type: 'copy', text: String(text || '') });
              return Promise.resolve();
            };
            if (navigator.clipboard) {
              try { navigator.clipboard.writeText = proxyWrite; } catch (e) {}
            } else {
              try { Object.defineProperty(navigator, 'clipboard', { value: { writeText: proxyWrite } }); } catch (e) {}
            }
          } catch (e) {}
          window.addEventListener('load', function () {
            reportHeight();
            setTimeout(reportHeight, 150);
            setTimeout(reportHeight, 600);
            setTimeout(reportHeight, 1500);
            if (typeof ResizeObserver !== 'undefined' && document.body) {
              var ro = new ResizeObserver(reportHeight);
              ro.observe(document.body);
              if (document.body.firstElementChild) {
                ro.observe(document.body.firstElementChild);
              }
            }
          });
          document.addEventListener('DOMContentLoaded', reportHeight);
        })();
        </script>
        """
        if let headRange = html.range(of: "<head\\b[^>]*>", options: [.regularExpression, .caseInsensitive]) {
            var out = html
            out.insert(contentsOf: "\n" + headInjection, at: headRange.upperBound)
            return out
        }
        return headInjection + "\n" + html
    }
}

@MainActor
private final class SHInlineEmbedCache {
    static let shared = SHInlineEmbedCache()
    private var htmlByPath: [String: String] = [:]
    private var heightByPath: [String: CGFloat] = [:]
    private var order: [String] = []

    func html(for path: String) -> String? { htmlByPath[path] }
    func height(for path: String) -> CGFloat? { heightByPath[path] }

    func storeHTML(_ html: String, for path: String) {
        htmlByPath[path] = html
        order.removeAll { $0 == path }
        order.append(path)
        if order.count > 24, let evicted = order.first {
            order.removeFirst()
            htmlByPath.removeValue(forKey: evicted)
        }
    }

    func storeHeight(_ height: CGFloat, for path: String) {
        heightByPath[path] = height
    }

    func invalidate(_ path: String) {
        htmlByPath.removeValue(forKey: path)
    }
}

private struct SHInlineAgentEmbedCard: View {
    let filePath: String
    let title: String
    @Environment(\.shMarkdownMedia) private var media

    @State private var rawHTML: String? = nil
    @State private var loadError: String? = nil
    @State private var isLoading: Bool = false
    @State private var measuredHeight: CGFloat = 280
    @State private var contentHeight: CGFloat = 280
    @State private var reloadNonce: Int = 0

    private static let minHeight: CGFloat = 96
    private static let maxHeight: CGFloat = 640

    var body: some View {
        VStack(spacing: 0) {
            HStack(spacing: 6) {
                Image(systemName: "globe")
                    .font(.system(size: 11))
                    .foregroundStyle(SHColor.inkMuted)
                Text(title)
                    .font(.system(size: 11.5, design: .monospaced))
                    .foregroundStyle(SHColor.inkSecondary)
                    .lineLimit(1)
                    .truncationMode(.middle)
                Spacer(minLength: 6)
                Button {
                    SHInlineEmbedCache.shared.invalidate(filePath)
                    reloadNonce += 1
                    Task { await loadEmbed(forceReload: true) }
                } label: {
                    Image(systemName: "arrow.clockwise")
                        .font(.system(size: 11.5, weight: .medium))
                        .foregroundStyle(SHColor.inkMuted)
                        .padding(5)
                        .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel("Reload embed")

                if media.onOpenEmbed != nil {
                    Button {
                        media.onOpenEmbed?(filePath)
                    } label: {
                        Image(systemName: "arrow.up.left.and.arrow.down.right")
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(SHColor.inkMuted)
                            .padding(5)
                            .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Open embed full screen")
                }
            }
            .padding(.horizontal, 11)
            .padding(.vertical, 6)
            .background(SHColor.surfaceBubble.opacity(0.65))

            Divider().overlay(SHColor.lineHairline)

            #if canImport(WebKit) && canImport(UIKit)
            if let rawHTML {
                SHInlineEmbedWebView(
                    html: SHAgentEmbedSupport.injectEmbedRuntime(html: rawHTML),
                    documentKey: "\(filePath)|\(reloadNonce)|\(rawHTML.count)",
                    allowsVerticalScroll: contentHeight > Self.maxHeight,
                    onResize: { reported in
                        contentHeight = reported
                        let clamped = min(Self.maxHeight, max(Self.minHeight, ceil(reported) + 4))
                        if abs(clamped - measuredHeight) > 2 {
                            measuredHeight = clamped
                            SHInlineEmbedCache.shared.storeHeight(clamped, for: filePath)
                        }
                    }
                )
                .frame(height: measuredHeight)
                .padding(.horizontal, 10)
                .padding(.vertical, 8)
            } else if let loadError {
                VStack(spacing: 8) {
                    Text(loadError)
                        .font(SHTypography.caption)
                        .foregroundStyle(SHColor.inkMuted)
                        .multilineTextAlignment(.center)
                    HStack(spacing: 10) {
                        Button("Retry") {
                            Task { await loadEmbed(forceReload: true) }
                        }
                        .font(SHTypography.caption.weight(.semibold))
                        .foregroundStyle(SHColor.inkPrimary)
                        .padding(.horizontal, 12)
                        .padding(.vertical, 6)
                        .background(SHColor.surfaceBubble, in: Capsule())
                        .buttonStyle(.plain)

                        if media.onOpenEmbed != nil {
                            Button("Open File") {
                                media.onOpenEmbed?(filePath)
                            }
                            .font(SHTypography.caption.weight(.semibold))
                            .foregroundStyle(SHColor.accentInfo)
                            .buttonStyle(.plain)
                        }
                    }
                }
                .padding(.horizontal, 14)
                .padding(.vertical, 18)
                .frame(maxWidth: .infinity)
            } else {
                HStack(spacing: 8) {
                    ProgressView()
                        .controlSize(.small)
                    Text("Loading interactive widget…")
                        .font(SHTypography.caption)
                        .foregroundStyle(SHColor.inkMuted)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 120)
            }
            #else
            Button {
                media.onOpenEmbed?(filePath)
            } label: {
                Text("Open \(title)")
                    .font(SHTypography.caption.weight(.medium))
                    .foregroundStyle(SHColor.accentInfo)
                    .padding(12)
            }
            .buttonStyle(.plain)
            #endif
        }
        .background(SHColor.surfacePopover.opacity(0.65))
        .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                .stroke(SHColor.lineHairline, lineWidth: 0.75)
        )
        .onAppear {
            if let cachedH = SHInlineEmbedCache.shared.height(for: filePath) {
                measuredHeight = cachedH
            }
            if rawHTML == nil, let cachedHTML = SHInlineEmbedCache.shared.html(for: filePath) {
                rawHTML = cachedHTML
            }
        }
        .task(id: filePath) {
            await loadEmbed(forceReload: false)
        }
    }

    private func loadEmbed(forceReload: Bool) async {
        if !forceReload, let cached = SHInlineEmbedCache.shared.html(for: filePath) {
            rawHTML = cached
            loadError = nil
            return
        }
        guard let loader = media.loadEmbedHTML else {
            loadError = "Interactive embed unavailable"
            return
        }
        isLoading = true
        loadError = nil
        defer { isLoading = false }
        do {
            let html = try await loader(filePath)
            guard !html.isEmpty else {
                loadError = "Embed file is empty"
                return
            }
            SHInlineEmbedCache.shared.storeHTML(html, for: filePath)
            rawHTML = html
        } catch {
            loadError = error.localizedDescription
        }
    }
}

#if canImport(WebKit) && canImport(UIKit)
@MainActor
private final class SHWeakScriptMessageHandler: NSObject, WKScriptMessageHandler {
    weak var delegate: WKScriptMessageHandler?
    init(delegate: WKScriptMessageHandler) {
        self.delegate = delegate
    }
    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        delegate?.userContentController(userContentController, didReceive: message)
    }
}

private struct SHInlineEmbedWebView: UIViewRepresentable {
    let html: String
    let documentKey: String
    let allowsVerticalScroll: Bool
    let onResize: (CGFloat) -> Void

    func makeCoordinator() -> Coordinator {
        Coordinator(onResize: onResize)
    }

    func makeUIView(context: Context) -> WKWebView {
        let controller = WKUserContentController()
        controller.add(SHWeakScriptMessageHandler(delegate: context.coordinator), name: "shEmbed")
        let config = WKWebViewConfiguration()
        config.userContentController = controller
        config.allowsInlineMediaPlayback = true
        config.defaultWebpagePreferences.allowsContentJavaScript = true

        let webView = WKWebView(frame: .zero, configuration: config)
        webView.navigationDelegate = context.coordinator
        webView.isOpaque = false
        webView.backgroundColor = .clear
        webView.scrollView.backgroundColor = .clear
        webView.scrollView.bounces = false
        webView.scrollView.isScrollEnabled = allowsVerticalScroll
        webView.allowsBackForwardNavigationGestures = false
        context.coordinator.loadIfNeeded(webView: webView, html: html, documentKey: documentKey)
        return webView
    }

    func updateUIView(_ uiView: WKWebView, context: Context) {
        context.coordinator.onResize = onResize
        if uiView.scrollView.isScrollEnabled != allowsVerticalScroll {
            uiView.scrollView.isScrollEnabled = allowsVerticalScroll
        }
        context.coordinator.loadIfNeeded(webView: uiView, html: html, documentKey: documentKey)
    }

    static func dismantleUIView(_ uiView: WKWebView, coordinator: Coordinator) {
        uiView.configuration.userContentController.removeScriptMessageHandler(forName: "shEmbed")
    }

    @MainActor
    final class Coordinator: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
        var onResize: (CGFloat) -> Void
        private var lastKey: String = ""

        init(onResize: @escaping (CGFloat) -> Void) {
            self.onResize = onResize
        }

        func loadIfNeeded(webView: WKWebView, html: String, documentKey: String) {
            guard lastKey != documentKey else { return }
            lastKey = documentKey
            webView.loadHTMLString(html, baseURL: URL(string: "https://localhost/")!)
        }

        func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
            guard message.name == "shEmbed", let dict = message.body as? [String: Any],
                  let type = dict["type"] as? String else { return }
            if type == "resize", let h = dict["height"] as? Double, h.isFinite, h > 0 {
                onResize(CGFloat(h))
            } else if type == "copy", let text = dict["text"] as? String {
                UIPasteboard.general.string = text
                UIImpactFeedbackGenerator(style: .light).impactOccurred()
            }
        }

        func webView(
            _ webView: WKWebView,
            decidePolicyFor navigationAction: WKNavigationAction,
            decisionHandler: @escaping @MainActor @Sendable (WKNavigationActionPolicy) -> Void
        ) {
            if navigationAction.navigationType == .linkActivated,
               let url = navigationAction.request.url,
               let scheme = url.scheme?.lowercased(),
               scheme == "http" || scheme == "https" {
                UIApplication.shared.open(url)
                decisionHandler(.cancel)
                return
            }
            decisionHandler(.allow)
        }
    }
}
#endif

private struct MarkdownTextBlockView: View, Equatable {
    let text: String
    let isUserBubble: Bool

    nonisolated static func == (lhs: MarkdownTextBlockView, rhs: MarkdownTextBlockView) -> Bool {
        lhs.text == rhs.text && lhs.isUserBubble == rhs.isUserBubble
    }

    var body: some View {
        if !isUserBubble && text.range(of: "<agent-embed", options: .caseInsensitive) != nil {
            let segments = SHAgentEmbedSupport.split(text)
            if segments.count == 1, case .markdown(let md) = segments[0] {
                SHMarkdownView(text: md, isUserBubble: false)
            } else {
                VStack(alignment: .leading, spacing: 10) {
                    ForEach(Array(segments.enumerated()), id: \.offset) { _, seg in
                        switch seg {
                        case .markdown(let md):
                            SHMarkdownView(text: md, isUserBubble: false)
                        case .embed(let filePath, let title):
                            SHInlineAgentEmbedCard(filePath: filePath, title: title)
                        }
                    }
                }
            }
        } else {
            SHMarkdownView(text: text, isUserBubble: isUserBubble)
        }
    }
}

// MARK: - 2. Image Block + Zoomable Lightbox

public enum DataURLImageDecoder {
    public static func decodeData(_ dataUrl: String?) -> Data? {
        guard let dataUrl, let commaIndex = dataUrl.firstIndex(of: ",") else { return nil }
        let base64 = String(dataUrl[dataUrl.index(after: commaIndex)...])
        return Data(base64Encoded: base64, options: .ignoreUnknownCharacters)
    }

    #if canImport(UIKit)
    public static func decode(_ dataUrl: String?) -> UIImage? {
        guard let data = decodeData(dataUrl) else { return nil }
        return UIImage(data: data)
    }
    #endif
}

/// Writes raw image bytes into a scoped temporary directory with an accurate file extension
/// so iOS `QLPreviewController` opens the native QuickLook viewer (pinch zoom in/out, smooth
/// panning, Live Text, Share, Markup) without lossy re-encoding.
public enum SHQuickLookFileWriter {
    private static let supportedExtensions: Set<String> = [
        "png", "jpg", "jpeg", "gif", "webp", "heic", "heif", "bmp", "tif", "tiff"
    ]

    public static func fileExtension(for data: Data, fallbackName: String?, fallbackPath: String?) -> String {
        let bytes = [UInt8](data.prefix(12))
        if bytes.count >= 4, bytes[0] == 0x89, bytes[1] == 0x50, bytes[2] == 0x4E, bytes[3] == 0x47 {
            return "png"
        }
        if bytes.count >= 3, bytes[0] == 0xFF, bytes[1] == 0xD8, bytes[2] == 0xFF {
            return "jpg"
        }
        if bytes.count >= 4, bytes[0] == 0x47, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x38 {
            return "gif"
        }
        if bytes.count >= 12,
           bytes[0] == 0x52, bytes[1] == 0x49, bytes[2] == 0x46, bytes[3] == 0x46,
           bytes[8] == 0x57, bytes[9] == 0x45, bytes[10] == 0x42, bytes[11] == 0x50 {
            return "webp"
        }
        if bytes.count >= 12,
           bytes[4] == 0x66, bytes[5] == 0x74, bytes[6] == 0x79, bytes[7] == 0x70 {
            let brand = String(bytes: bytes[8..<12], encoding: .ascii)?.lowercased() ?? ""
            if brand.hasPrefix("hei") || brand.hasPrefix("mif") || brand.hasPrefix("msf") || brand == "avif" {
                return brand == "avif" ? "avif" : "heic"
            }
        }
        for candidate in [fallbackPath, fallbackName].compactMap({ $0 }) {
            let ext = (candidate as NSString).pathExtension.lowercased()
            if supportedExtensions.contains(ext) {
                return ext
            }
        }
        return "png"
    }

    public static func writeTemporaryPreview(data: Data, title: String, path: String?) -> URL? {
        guard !data.isEmpty else { return nil }
        let ext = fileExtension(for: data, fallbackName: title, fallbackPath: path)
        let rawName = (path.flatMap { ($0 as NSString).lastPathComponent }.flatMap { $0.isEmpty ? nil : $0 }) ?? title
        let rawStem = (rawName as NSString).deletingPathExtension
        let cleaned = rawStem
            .replacingOccurrences(of: "/", with: "-")
            .replacingOccurrences(of: ":", with: "-")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        let stem = cleaned.isEmpty ? "Image" : String(cleaned.prefix(80))

        let dir = FileManager.default.temporaryDirectory
            .appendingPathComponent("sh-quicklook", isDirectory: true)
            .appendingPathComponent(UUID().uuidString, isDirectory: true)
        do {
            try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
            let fileURL = dir.appendingPathComponent("\(stem).\(ext)")
            try data.write(to: fileURL, options: .atomic)
            return fileURL
        } catch {
            return nil
        }
    }

    public static func cleanup(_ fileURL: URL?) {
        guard let fileURL else { return }
        let dir = fileURL.deletingLastPathComponent()
        if dir.deletingLastPathComponent().lastPathComponent == "sh-quicklook" {
            try? FileManager.default.removeItem(at: dir)
        } else {
            try? FileManager.default.removeItem(at: fileURL)
        }
    }
}

private struct ImageBlockView: View {
    let path: String
    let name: String?
    let dataUrl: String?
    let onTapImage: (LightboxPayload) -> Void
    let onLoadMedia: ((String) async -> Data?)?

    var body: some View {
        let title = name ?? ((path as NSString).lastPathComponent.isEmpty ? "Image" : (path as NSString).lastPathComponent)
        SHAttachmentThumbStrip(
            items: [
                SHAttachmentThumbItem(
                    id: path.isEmpty ? title : path,
                    name: title,
                    path: path,
                    mimeType: "image/jpeg",
                    dataUrl: dataUrl
                )
            ],
            thumbSize: SHLayout.thumbSize,
            onTap: { item in
                onTapImage(LightboxPayload(title: item.name, dataUrl: item.dataUrl, path: item.path))
            },
            onLoadMedia: onLoadMedia
        )
    }
}

public struct ImageLightboxView: View {
    public let payload: LightboxPayload
    public let onLoadMedia: ((String) async -> Data?)?
    @Environment(\.dismiss) private var dismiss
    #if canImport(UIKit)
    @State private var displayImage: UIImage?
    #endif
    @State private var shareFileURL: URL?
    @State private var tempURLsToCleanup: [URL] = []
    @State private var showChrome: Bool = true
    @State private var isLoadingRemote = false
    @State private var loadFailed = false

    public init(payload: LightboxPayload, onLoadMedia: ((String) async -> Data?)? = nil) {
        self.payload = payload
        self.onLoadMedia = onLoadMedia
        #if canImport(UIKit)
        if let inlineData = DataURLImageDecoder.decodeData(payload.dataUrl),
           let img = UIImage(data: inlineData) {
            _displayImage = State(initialValue: img)
            if let url = SHQuickLookFileWriter.writeTemporaryPreview(
                data: inlineData,
                title: payload.title,
                path: payload.path
            ) {
                _shareFileURL = State(initialValue: url)
                _tempURLsToCleanup = State(initialValue: [url])
            }
        } else if let path = payload.path, let cached = SHMediaImageCache.shared.image(for: path) {
            _displayImage = State(initialValue: cached)
        }
        #endif
    }

    public var body: some View {
        NavigationStack {
            ZStack {
                Color.black
                    .ignoresSafeArea()

                #if canImport(UIKit)
                if let displayImage {
                    SHZoomableImageView(
                        image: displayImage,
                        onSingleTap: {
                            withAnimation(.easeInOut(duration: 0.2)) {
                                showChrome.toggle()
                            }
                        }
                    )
                    .ignoresSafeArea()
                    .accessibilityIdentifier("lightbox.image")
                } else if isLoadingRemote || !loadFailed {
                    SHActivityPulse(tint: SHColor.inkPrimary, size: 22)
                } else {
                    VStack(spacing: 10) {
                        Image(systemName: "photo")
                            .font(.system(size: 36))
                            .foregroundStyle(SHColor.inkMuted)
                        Text(payload.path ?? payload.title)
                            .font(SHTypography.monoSmall)
                            .foregroundStyle(SHColor.inkMuted)
                            .multilineTextAlignment(.center)
                            .padding(.horizontal)
                    }
                    .onTapGesture {
                        withAnimation(.easeInOut(duration: 0.2)) {
                            showChrome.toggle()
                        }
                    }
                }
                #endif
            }
            .overlay(alignment: .top) {
                if showChrome {
                    LinearGradient(
                        colors: [Color.black.opacity(0.68), Color.black.opacity(0.28), Color.clear],
                        startPoint: .top,
                        endPoint: .bottom
                    )
                    .frame(height: 112)
                    .ignoresSafeArea(edges: .top)
                    .allowsHitTesting(false)
                    .transition(.opacity)
                }
            }
            .navigationBarTitleDisplayMode(.inline)
            .toolbarBackground(.hidden, for: .navigationBar)
            .toolbarColorScheme(.dark, for: .navigationBar)
            .toolbarVisibility(showChrome ? .visible : .hidden, for: .navigationBar)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    Button {
                        dismiss()
                    } label: {
                        Image(systemName: "xmark")
                    }
                    .accessibilityLabel("Close")
                    .accessibilityIdentifier("lightbox.close")
                }

                ToolbarItem(placement: .principal) {
                    Text(payload.title)
                        .font(SHTypography.label)
                        .foregroundStyle(SHColor.inkPrimary)
                        .lineLimit(1)
                        .truncationMode(.middle)
                        .shadow(color: Color.black.opacity(0.55), radius: 3, y: 1)
                        .accessibilityIdentifier("lightbox.title")
                }

                if let shareFileURL {
                    ToolbarItem(placement: .topBarTrailing) {
                        ShareLink(item: shareFileURL) {
                            Image(systemName: "square.and.arrow.up")
                        }
                        .accessibilityLabel("Share")
                        .accessibilityIdentifier("lightbox.share")
                    }
                }
            }
        }
        .statusBarHidden(!showChrome)
        .accessibilityIdentifier("lightbox.container")
        .task(id: payload.path) {
            #if canImport(UIKit)
            guard let path = payload.path, !path.isEmpty,
                  let loader = onLoadMedia else {
                if displayImage == nil { loadFailed = true }
                return
            }
            isLoadingRemote = true
            defer { isLoadingRemote = false }
            let loadedData = await MediaRetryLoader.load(
                path: path,
                loader: loader,
                decode: { data -> Data? in
                    UIImage(data: data) != nil ? data : nil
                }
            )
            if let loadedData, let img = UIImage(data: loadedData) {
                SHMediaImageCache.shared.store(img, for: path)
                displayImage = img
                if let url = SHQuickLookFileWriter.writeTemporaryPreview(
                    data: loadedData,
                    title: payload.title,
                    path: path
                ) {
                    tempURLsToCleanup.append(url)
                    shareFileURL = url
                }
            } else if displayImage == nil {
                loadFailed = true
            }
            #endif
        }
        .onDisappear {
            for url in tempURLsToCleanup {
                SHQuickLookFileWriter.cleanup(url)
            }
            tempURLsToCleanup.removeAll()
        }
    }
}

#if canImport(UIKit)
/// Idiomatic iOS `UIScrollView`-backed image viewer matching Apple Photos physics:
/// smooth pinch-to-zoom around the focal point, momentum panning, rubber-band edge bounce,
/// double-tap to zoom in/out at the tapped point, and single-tap chrome toggle.
public struct SHZoomableImageView: UIViewRepresentable {
    public let image: UIImage
    public var onSingleTap: (() -> Void)? = nil

    public init(
        image: UIImage,
        onSingleTap: (() -> Void)? = nil
    ) {
        self.image = image
        self.onSingleTap = onSingleTap
    }

    public func makeCoordinator() -> Coordinator {
        Coordinator(onSingleTap: onSingleTap)
    }

    public func makeUIView(context: Context) -> SHZoomScrollView {
        let scrollView = SHZoomScrollView()
        scrollView.delegate = context.coordinator
        scrollView.backgroundColor = .clear
        scrollView.showsVerticalScrollIndicator = false
        scrollView.showsHorizontalScrollIndicator = false
        scrollView.bouncesZoom = true
        scrollView.alwaysBounceVertical = true
        scrollView.alwaysBounceHorizontal = true
        scrollView.decelerationRate = .fast
        scrollView.contentInsetAdjustmentBehavior = .never
        scrollView.minimumZoomScale = 1.0
        scrollView.maximumZoomScale = 6.0

        scrollView.setImage(image)

        let doubleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleDoubleTap(_:)))
        doubleTap.numberOfTapsRequired = 2
        scrollView.addGestureRecognizer(doubleTap)

        let singleTap = UITapGestureRecognizer(target: context.coordinator, action: #selector(Coordinator.handleSingleTap(_:)))
        singleTap.numberOfTapsRequired = 1
        singleTap.require(toFail: doubleTap)
        scrollView.addGestureRecognizer(singleTap)

        context.coordinator.scrollView = scrollView
        return scrollView
    }

    public func updateUIView(_ uiView: SHZoomScrollView, context: Context) {
        context.coordinator.onSingleTap = onSingleTap
        uiView.setImage(image)
    }

    public final class SHZoomScrollView: UIScrollView {
        let imageView: UIImageView = {
            let iv = UIImageView()
            iv.contentMode = .scaleAspectFit
            iv.isUserInteractionEnabled = true
            return iv
        }()

        private var lastLayoutSize: CGSize = .zero
        private var currentImageIdentity: ObjectIdentifier?

        override init(frame: CGRect) {
            super.init(frame: frame)
            addSubview(imageView)
        }

        required init?(coder: NSCoder) {
            fatalError("init(coder:) has not been implemented")
        }

        func setImage(_ image: UIImage) {
            let identity = ObjectIdentifier(image)
            guard currentImageIdentity != identity else { return }
            currentImageIdentity = identity
            let prevSize = imageView.image?.size
            imageView.image = image
            // If swapping a full-res image over a same-aspect thumbnail, preserve zoom & offset.
            if let prev = prevSize, prev.width > 0, prev.height > 0,
               image.size.width > 0, image.size.height > 0,
               abs((prev.width / prev.height) - (image.size.width / image.size.height)) < 0.03,
               lastLayoutSize != .zero {
                updateMaxZoomScale(for: image)
                return
            }
            lastLayoutSize = .zero
            setNeedsLayout()
        }

        public override func layoutSubviews() {
            super.layoutSubviews()
            let viewSize = bounds.size
            guard viewSize.width > 1, viewSize.height > 1, let img = imageView.image,
                  img.size.width > 0, img.size.height > 0 else { return }

            let sizeChanged = abs(lastLayoutSize.width - viewSize.width) > 1
                || abs(lastLayoutSize.height - viewSize.height) > 1
            if sizeChanged {
                lastLayoutSize = viewSize
                zoomScale = 1.0
                let scale = min(viewSize.width / img.size.width, viewSize.height / img.size.height)
                let fitted = CGSize(width: img.size.width * scale, height: img.size.height * scale)
                imageView.transform = .identity
                imageView.frame = CGRect(origin: .zero, size: fitted)
                contentSize = fitted
                updateMaxZoomScale(for: img)
                centerImageView()
                contentOffset = CGPoint(x: -contentInset.left, y: -contentInset.top)
            }
        }

        private func updateMaxZoomScale(for img: UIImage) {
            let viewSize = bounds.size
            guard viewSize.width > 1, viewSize.height > 1 else { return }
            let screenScale = window?.screen.scale ?? 3.0
            let fittedScale = min(viewSize.width / img.size.width, viewSize.height / img.size.height)
            let native1to1 = (img.scale / screenScale) / max(fittedScale, 0.001)
            maximumZoomScale = min(max(6.0, native1to1 * 1.5), 16.0)
        }

        func centerImageView() {
            let boundsSize = bounds.size
            let content = imageView.frame.size
            let insetX = max((boundsSize.width - content.width) * 0.5, 0)
            let insetY = max((boundsSize.height - content.height) * 0.5, 0)
            contentInset = UIEdgeInsets(top: insetY, left: insetX, bottom: insetY, right: insetX)
        }
    }

    public final class Coordinator: NSObject, UIScrollViewDelegate {
        weak var scrollView: SHZoomScrollView?
        var onSingleTap: (() -> Void)?

        init(onSingleTap: (() -> Void)?) {
            self.onSingleTap = onSingleTap
        }

        public func viewForZooming(in scrollView: UIScrollView) -> UIView? {
            (scrollView as? SHZoomScrollView)?.imageView
        }

        public func scrollViewDidZoom(_ scrollView: UIScrollView) {
            (scrollView as? SHZoomScrollView)?.centerImageView()
        }

        @objc func handleSingleTap(_ gesture: UITapGestureRecognizer) {
            onSingleTap?()
        }

        @objc func handleDoubleTap(_ gesture: UITapGestureRecognizer) {
            guard let sv = scrollView else { return }
            if sv.zoomScale > sv.minimumZoomScale + 0.05 {
                sv.setZoomScale(sv.minimumZoomScale, animated: true)
            } else {
                let targetScale = min(max(2.5, sv.maximumZoomScale * 0.4), sv.maximumZoomScale)
                let point = gesture.location(in: sv.imageView)
                let width = sv.bounds.width / targetScale
                let height = sv.bounds.height / targetScale
                let zoomRect = CGRect(
                    x: point.x - width * 0.5,
                    y: point.y - height * 0.5,
                    width: width,
                    height: height
                )
                sv.zoom(to: zoomRect, animated: true)
            }
        }
    }
}
#endif

// MARK: - 2b. Video Media Card Block

private struct VideoBlockView: View, Equatable {
    let path: String
    let name: String?
    let mimeType: String?
    /// Opens the video in the native video player (`VideoLightboxView`).
    var onTapImage: ((LightboxPayload) -> Void)? = nil
    @Environment(\.shMarkdownMedia) private var media
    @State private var copied = false
    #if canImport(UIKit)
    @State private var posterImage: UIImage? = nil
    #endif

    nonisolated static func == (lhs: VideoBlockView, rhs: VideoBlockView) -> Bool {
        lhs.path == rhs.path && lhs.name == rhs.name && lhs.mimeType == rhs.mimeType
    }

    private var posterCacheKey: String { "video-poster:\(path)" }

    private var displayName: String {
        if let name, !name.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return name
        }
        let last = (path as NSString).lastPathComponent
        return last.isEmpty ? "Recording" : last
    }

    private var formatTag: String? {
        if let mimeType, !mimeType.isEmpty {
            return mimeType.components(separatedBy: "/").last?.uppercased() ?? mimeType.uppercased()
        }
        let ext = (path as NSString).pathExtension
        return ext.isEmpty ? nil : ext.uppercased()
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            #if canImport(UIKit)
            let resolvedPoster = SHMediaImageCache.shared.image(for: posterCacheKey) ?? posterImage
            if let resolvedPoster {
                ZStack {
                    Color.black
                    Image(uiImage: resolvedPoster)
                        .resizable()
                        .scaledToFill()
                        .frame(maxWidth: .infinity, maxHeight: 220)
                        .clipped()
                    Color.black.opacity(0.22)
                    Circle()
                        .fill(.ultraThinMaterial)
                        .frame(width: 54, height: 54)
                        .overlay(
                            Image(systemName: "play.fill")
                                .font(.system(size: 22, weight: .semibold))
                                .foregroundStyle(.white)
                                .offset(x: 2)
                        )
                        .shadow(color: Color.black.opacity(0.45), radius: 10, y: 3)
                }
                .frame(maxWidth: .infinity)
                .frame(height: 196)
                .clipped()
            }
            #endif

            HStack(spacing: SHSpacing.md) {
                #if canImport(UIKit)
                let hasPoster = (SHMediaImageCache.shared.image(for: posterCacheKey) ?? posterImage) != nil
                #else
                let hasPoster = false
                #endif
                if !hasPoster {
                    ZStack {
                        RoundedRectangle(cornerRadius: SHRadius.md, style: .continuous)
                            .fill(SHColor.accentInfo.opacity(0.16))
                            .frame(width: 40, height: 40)
                        Image(systemName: "play.fill")
                            .font(.system(size: 16, weight: .semibold))
                            .foregroundStyle(SHColor.accentInfo)
                            .offset(x: 1)
                    }
                }

                VStack(alignment: .leading, spacing: 3) {
                    HStack(spacing: 6) {
                        Text(displayName)
                            .font(SHTypography.label.weight(.semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                            .lineLimit(1)
                        if let formatTag {
                            Text(formatTag)
                                .font(.system(size: 10, weight: .semibold, design: .monospaced))
                                .foregroundStyle(SHColor.accentInfo)
                                .padding(.horizontal, 5)
                                .padding(.vertical, 1.5)
                                .background(SHColor.accentInfo.opacity(0.14))
                                .clipShape(Capsule())
                        }
                    }
                    if !path.isEmpty {
                        Text(path)
                            .font(SHTypography.monoSmall)
                            .foregroundStyle(SHColor.inkMuted)
                            .lineLimit(1)
                            .truncationMode(.middle)
                    }
                }

                Spacer(minLength: 4)

                if !path.isEmpty {
                    Button {
                        #if canImport(UIKit)
                        UIPasteboard.general.string = path
                        #endif
                        copied = true
                        Task {
                            try? await Task.sleep(nanoseconds: 1_400_000_000)
                            copied = false
                        }
                    } label: {
                        Image(systemName: copied ? "checkmark" : "doc.on.doc")
                            .font(.system(size: 12, weight: .medium))
                            .foregroundStyle(copied ? SHColor.statusSuccess : SHColor.inkMuted)
                            .frame(width: 28, height: 28)
                            .background(SHColor.surfaceRaised)
                            .clipShape(Circle())
                    }
                    .buttonStyle(.plain)
                    .accessibilityLabel("Copy video path")
                }
            }
            .padding(12)
        }
        .background(SHColor.surfaceCode)
        .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .overlay(
            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                .stroke(SHColor.lineHairline, lineWidth: 1)
        )
        .contentShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
        .onTapGesture {
            guard !path.isEmpty else { return }
            onTapImage?(LightboxPayload(title: displayName, dataUrl: nil, path: path))
        }
        .task(id: path) {
            #if canImport(UIKit)
            guard !path.isEmpty,
                  SHMediaImageCache.shared.image(for: posterCacheKey) == nil,
                  let loader = media.loadImageData else { return }
            if let data = await loader(path, 640), let img = UIImage(data: data) {
                SHMediaImageCache.shared.store(img, for: posterCacheKey)
                posterImage = img
            }
            #endif
        }
    }
}

// MARK: - 3. Thinking Block

private struct ThinkingBlockView: View, Equatable {
    let text: String
    let summary: String?
    @State private var isExpanded = false

    nonisolated static func == (lhs: ThinkingBlockView, rhs: ThinkingBlockView) -> Bool {
        lhs.text == rhs.text && lhs.summary == rhs.summary
    }

    var body: some View {
        let headerSource = (summary?.trimmingCharacters(in: .whitespacesAndNewlines)).flatMap { $0.isEmpty ? nil : $0 }
            ?? text.trimmingCharacters(in: .whitespacesAndNewlines)
        let headerLine = headerSource
            .components(separatedBy: .newlines)
            .map { $0.trimmingCharacters(in: .whitespaces) }
            .first(where: { !$0.isEmpty }) ?? "Thinking"

        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) { isExpanded.toggle() }
            } label: {
                HStack(spacing: 8) {
                    Image(systemName: "brain.head.profile")
                        .font(.system(size: 12))
                        .foregroundStyle(SHColor.inkMuted)
                    Text(SHMarkdownCache.inlineAttributedString(for: headerLine, isUserBubble: false, scale: 0.85))
                        .font(SHTypography.caption.weight(.medium))
                        .foregroundStyle(SHColor.inkSecondary)
                        .lineLimit(1)
                    Spacer()
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundStyle(SHColor.inkFaint)
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 10)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(SHColor.lineHairline)
                SHScrollInset(maxHeight: 280) {
                    SHMarkdownView(text: text, isUserBubble: false)
                        .textSelection(.enabled)
                        .padding(13)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
            }
        }
        .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
        .contextMenu {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                Button {
                    SHTraceCopySupport.copyToClipboard(trimmed)
                } label: {
                    Label("Copy Thought", systemImage: "doc.on.doc")
                }
            }
        }
    }
}

enum SHTraceCopySupport {
    @MainActor
    static func copyToClipboard(_ value: String) {
        #if canImport(UIKit)
        UIPasteboard.general.string = value
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
    }

    nonisolated static func formatCommandCopyText(command: String, output: String?) -> String {
        let cmd = command.trimmingCharacters(in: .whitespacesAndNewlines)
        let out = output?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if out.isEmpty { return cmd }
        if cmd.isEmpty { return out }
        return "$ \(cmd)\n\n\(out)"
    }

    nonisolated static func formatToolCallCopyText(
        name: String,
        server: String?,
        args: String?,
        output: String?
    ) -> String {
        let header = [server, name]
            .compactMap { $0?.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .joined(separator: " · ")
        var parts: [String] = []
        if !header.isEmpty { parts.append(header) }
        if let args = args?.trimmingCharacters(in: .whitespacesAndNewlines), !args.isEmpty {
            parts.append(args)
        }
        if let output = output?.trimmingCharacters(in: .whitespacesAndNewlines), !output.isEmpty {
            parts.append(output)
        }
        return parts.joined(separator: "\n\n")
    }
}

// MARK: - 4. Command Terminal Block

struct CommandBlockView: View, Equatable {
    let command: String
    let cwd: String?
    let output: String?
    let exitCode: Int?
    let durationMs: Double?
    let status: String?
    @State private var isExpanded = false

    nonisolated static func == (lhs: CommandBlockView, rhs: CommandBlockView) -> Bool {
        lhs.command == rhs.command
            && lhs.cwd == rhs.cwd
            && lhs.output == rhs.output
            && lhs.exitCode == rhs.exitCode
            && lhs.durationMs == rhs.durationMs
            && lhs.status == rhs.status
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            let folder = (cwd ?? "").isEmpty ? nil : ((cwd ?? "") as NSString).lastPathComponent
            let canExpand = !(output ?? "").isEmpty || ScrollingCommandText.isMultiLine(command) || folder != nil
            Group {
                VStack(alignment: .leading, spacing: 5) {
                    // Collapsed, the block is this one line: icon, command, duration, status, chevron.
                    HStack(alignment: .top, spacing: 6) {
                        Image(systemName: "terminal.fill")
                            .font(.system(size: 11))
                            .foregroundStyle(SHColor.inkMuted)
                            .frame(height: ScrollingCommandText.lineHeight)
                        // Only the first line shares this row with the duration, status and
                        // chevron. The rest of a multi-line command is drawn below at full width.
                        ScrollingCommandText(text: "$ \(command.trimmingCharacters(in: .whitespacesAndNewlines))", color: SHColor.inkPrimary, showsAllLines: false)
                        if let durationMs {
                            Text(durationMs >= 1000 ? String(format: "%.1fs", durationMs / 1000.0) : "\(Int(durationMs))ms")
                                .font(.system(size: 10, design: .monospaced))
                                .foregroundStyle(SHColor.inkFaint)
                                .frame(height: ScrollingCommandText.lineHeight)
                        }
                        exitBadge
                            .frame(minHeight: ScrollingCommandText.lineHeight)
                        if canExpand {
                            Image(systemName: "chevron.right")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(SHColor.inkFaint)
                                .rotationEffect(.degrees(isExpanded ? 90 : 0))
                                .frame(height: ScrollingCommandText.lineHeight)
                                .accessibilityLabel(isExpanded ? "Collapse" : "Expand")
                        }
                    }

                    if isExpanded, let rest = ScrollingCommandText.remainingLines(of: command) {
                        ScrollingCommandText(text: rest, color: SHColor.inkPrimary, showsAllLines: true, keepsIndentation: true)
                            .accessibilityIdentifier("command.restLines")
                    }

                    // The working folder is detail: shown only when the block is expanded.
                    if isExpanded, let folder {
                        Text(folder)
                            .font(SHTypography.monoSmall)
                            .foregroundStyle(SHColor.inkFaint)
                            .lineLimit(1)
                    }
                }
                .padding(.horizontal, 13)
                .padding(.vertical, 11)
                .contentShape(Rectangle())
            }
            .onTapGesture {
                if canExpand {
                    withAnimation(.easeInOut(duration: 0.16)) { isExpanded.toggle() }
                }
            }
            .accessibilityAddTraits(canExpand ? .isButton : [])

            if isExpanded, let output, !output.isEmpty {
                Divider().overlay(SHColor.lineHairline)
                SHScrollInset(maxHeight: 280, axes: [.horizontal, .vertical]) {
                    Text(output)
                        .font(SHTypography.monoSmall)
                        .foregroundStyle(SHColor.inkSecondary)
                        .textSelection(.enabled)
                        .padding(13)
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .shRecessedWell(cornerRadius: SHRadius.lg)
    }

    /// Status words that mean the command finished normally; nothing is shown for these.
    nonisolated static let quietStatuses: Set<String> = ["completed", "complete", "success", "succeeded", "done", "ok", "finished"]

    /// Trailing badge text: the exit code when it is non-zero, otherwise any status that is
    /// not a plain success (running, failed, cancelled...). Nil means show nothing.
    nonisolated static func trailingBadge(exitCode: Int?, status: String?) -> (text: String, isFailure: Bool)? {
        if let code = exitCode, code != 0 {
            return ("exit \(code)", true)
        }
        let trimmed = status?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !trimmed.isEmpty, !quietStatuses.contains(trimmed.lowercased()) else { return nil }
        if exitCode == 0, trimmed.lowercased() != "running" { return nil }
        let failureWords: Set<String> = ["failed", "failure", "error", "errored", "timeout", "timed_out", "cancelled", "canceled", "interrupted"]
        return (trimmed, failureWords.contains(trimmed.lowercased()))
    }

    @ViewBuilder
    private var exitBadge: some View {
        if let badge = Self.trailingBadge(exitCode: exitCode, status: status) {
            if badge.isFailure {
                Text(badge.text)
                    .font(.system(size: 10.5, weight: .semibold, design: .monospaced))
                    .foregroundStyle(SHColor.statusDanger)
                    .padding(.horizontal, 6)
                    .padding(.vertical, 2)
                    .background(SHColor.statusDanger.opacity(0.14))
                    .clipShape(Capsule())
            } else {
                Text(badge.text)
                    .font(.system(size: 10.5, weight: .medium))
                    .foregroundStyle(SHColor.inkMuted)
            }
        }
    }
}

/// Command text that never wraps. Collapsed it shows the first line only; expanded it shows
/// every line. Text wider than the block scrolls sideways inside the block, so a long command
/// can never widen the chat column.
struct ScrollingCommandText: View {
    let text: String
    let color: Color
    let showsAllLines: Bool
    /// True for the continuation of a command, whose first line may be indented on purpose.
    var keepsIndentation: Bool = false

    static let font = Font.system(size: 11.5, design: .monospaced)
    /// Height of one line at `font`; icons and badges beside the text use it to sit on the first line.
    static let lineHeight: CGFloat = 15

    nonisolated static func firstLine(of command: String) -> String {
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.split(whereSeparator: \.isNewline).first.map(String.init) ?? ""
    }

    /// Everything after the first line of a multi-line command, with its indentation intact.
    /// Nil for a one-line command.
    nonisolated static func remainingLines(of command: String) -> String? {
        let trimmed = command.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let breakIndex = trimmed.firstIndex(where: \.isNewline) else { return nil }
        let rest = trimmed[trimmed.index(after: breakIndex)...]
            .drop(while: \.isNewline)
        return rest.isEmpty ? nil : String(rest)
    }

    nonisolated static func isMultiLine(_ command: String) -> Bool {
        command.trimmingCharacters(in: .whitespacesAndNewlines).contains(where: \.isNewline)
    }

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(showsAllLines ? (keepsIndentation ? text : text.trimmingCharacters(in: .whitespacesAndNewlines)) : Self.firstLine(of: text))
                .font(Self.font)
                .foregroundStyle(color)
                .lineLimit(showsAllLines ? nil : 1)
                .fixedSize(horizontal: true, vertical: true)
                .frame(minHeight: Self.lineHeight, alignment: .topLeading)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityLabel(text)
    }
}

// MARK: - 5. File Change & Colorized Unified Diff Block

private struct FileChangeBlockView: View, Equatable {
    let changes: [FileChangeEntry]
    let status: String?
    @State private var expandedPaths: Set<String> = []

    nonisolated static func == (lhs: FileChangeBlockView, rhs: FileChangeBlockView) -> Bool {
        lhs.changes == rhs.changes && lhs.status == rhs.status
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            HStack(spacing: 6) {
                Image(systemName: "doc.badge.gearshape")
                    .font(.system(size: 12))
                    .foregroundStyle(SHColor.brandCodex)
                Text(changes.count == 1 ? "1 file changed" : "\(changes.count) files changed")
                    .font(SHTypography.caption.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                Spacer()
                if let status, !status.isEmpty {
                    Text(status)
                        .font(SHTypography.micro)
                        .foregroundStyle(SHColor.inkFaint)
                }
            }
            .padding(.horizontal, 11)
            .padding(.top, 9)

            ForEach(Array(changes.enumerated()), id: \.offset) { _, change in
                let isOpen = expandedPaths.contains(change.path) || changes.count == 1
                VStack(alignment: .leading, spacing: 0) {
                    Button {
                        withAnimation(.easeInOut(duration: 0.15)) {
                            if expandedPaths.contains(change.path) {
                                expandedPaths.remove(change.path)
                            } else {
                                expandedPaths.insert(change.path)
                            }
                        }
                    } label: {
                        HStack(spacing: 7) {
                            kindPill(change.kind)
                            Text(change.path)
                                .font(SHTypography.monoSmall)
                                .foregroundStyle(SHColor.inkSecondary)
                                .lineLimit(1)
                                .truncationMode(.middle)
                            Spacer()
                            if change.diff != nil {
                                Image(systemName: isOpen ? "chevron.down" : "chevron.right")
                                    .font(.system(size: 10))
                                    .foregroundStyle(SHColor.inkFaint)
                            }
                        }
                        .padding(.horizontal, 11)
                        .padding(.vertical, 7)
                        .contentShape(Rectangle())
                    }
                    .buttonStyle(.plain)

                    if isOpen, let diff = change.diff, !diff.isEmpty {
                        ColorizedDiffView(diff: diff)
                    }
                }
                .shRecessedWell(cornerRadius: SHRadius.sm)
                .padding(.horizontal, 10)
            }
        }
        .padding(.bottom, 10)
        .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
    }

    private func kindPill(_ kind: String) -> some View {
        let lower = kind.lowercased()
        let color: Color = lower.contains("add") || lower.contains("create")
            ? SHColor.statusSuccess
            : (lower.contains("del") || lower.contains("rem") ? SHColor.statusDanger : SHColor.statusWarning)
        let short = lower.prefix(1).uppercased()
        return Text(short)
            .font(.system(size: 10, weight: .bold, design: .monospaced))
            .foregroundStyle(color)
            .frame(width: 18, height: 18)
            .background(color.opacity(0.15))
            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
    }
}

private struct ColorizedDiffView: View {
    let diff: String

    var body: some View {
        SHScrollInset(maxHeight: 320, axes: [.horizontal, .vertical]) {
            VStack(alignment: .leading, spacing: 1) {
                ForEach(Array(diff.components(separatedBy: "\n").enumerated()), id: \.offset) { _, line in
                    Text(line.isEmpty ? " " : line)
                        .font(SHTypography.monoSmall)
                        .foregroundStyle(lineColor(line))
                        .frame(maxWidth: .infinity, alignment: .leading)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 1.5)
                        .background(lineBackground(line))
                }
            }
            .padding(.vertical, 4)
        }
        .background(SHColor.surfaceCode)
    }

    private func lineColor(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return SHColor.statusSuccess }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return SHColor.statusDanger }
        if line.hasPrefix("@@") { return SHColor.accentInfo }
        return SHColor.inkMuted
    }

    private func lineBackground(_ line: String) -> Color {
        if line.hasPrefix("+") && !line.hasPrefix("+++") { return SHColor.statusSuccess.opacity(0.10) }
        if line.hasPrefix("-") && !line.hasPrefix("---") { return SHColor.statusDanger.opacity(0.10) }
        if line.hasPrefix("@@") { return SHColor.accentInfo.opacity(0.08) }
        return Color.clear
    }
}

// MARK: - 6. Tool Call (MCP / Function) Block

private struct ToolCallBlockView: View, Equatable {
    let name: String
    let server: String?
    let args: String?
    let output: String?
    let status: String?
    let durationMs: Double?
    @State private var isExpanded = false

    nonisolated static func == (lhs: ToolCallBlockView, rhs: ToolCallBlockView) -> Bool {
        lhs.name == rhs.name
            && lhs.server == rhs.server
            && lhs.args == rhs.args
            && lhs.output == rhs.output
            && lhs.status == rhs.status
            && lhs.durationMs == rhs.durationMs
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Button {
                withAnimation(.easeInOut(duration: 0.16)) { isExpanded.toggle() }
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "wrench.and.screwdriver")
                        .font(.system(size: 11))
                        .foregroundStyle(SHColor.accentInfo)
                    Text(name)
                        .font(SHTypography.mono)
                        .foregroundStyle(SHColor.inkPrimary)
                        .lineLimit(1)
                    if let server, !server.isEmpty {
                        Text(server)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundStyle(SHColor.inkMuted)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 2)
                            .background(Color.white.opacity(0.06))
                            .clipShape(Capsule())
                    }
                    Spacer(minLength: 4)
                    if let durationMs {
                        Text("\(Int(durationMs))ms")
                            .font(SHTypography.monoSmall)
                            .foregroundStyle(SHColor.inkFaint)
                    }
                    Image(systemName: isExpanded ? "chevron.down" : "chevron.right")
                        .font(.system(size: 10))
                        .foregroundStyle(SHColor.inkFaint)
                }
                .padding(.horizontal, 11)
                .padding(.vertical, 8)
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            if isExpanded {
                Divider().overlay(SHColor.lineHairline)
                VStack(alignment: .leading, spacing: 8) {
                    if let args, !args.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("ARGUMENTS")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(SHColor.inkFaint)
                            Text(args)
                                .font(SHTypography.monoSmall)
                                .foregroundStyle(SHColor.inkSecondary)
                                .textSelection(.enabled)
                        }
                    }
                    if let output, !output.isEmpty {
                        VStack(alignment: .leading, spacing: 3) {
                            Text("OUTPUT")
                                .font(.system(size: 10, weight: .semibold))
                                .foregroundStyle(SHColor.inkFaint)
                            Text(output)
                                .font(SHTypography.monoSmall)
                                .foregroundStyle(SHColor.inkSecondary)
                                .textSelection(.enabled)
                        }
                    }
                }
                .padding(13)
                .frame(maxWidth: .infinity, alignment: .leading)
                .modifier(SHScrollInsetModifier(maxHeight: 280))
            }
        }
        .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
        .contextMenu {
            if let output, !output.isEmpty {
                Button {
                    SHTraceCopySupport.copyToClipboard(output)
                } label: {
                    Label("Copy Output", systemImage: "doc.plaintext")
                }
            }
            if let args, !args.isEmpty {
                Button {
                    SHTraceCopySupport.copyToClipboard(args)
                } label: {
                    Label("Copy Arguments", systemImage: "curlybraces")
                }
            }
            Button {
                SHTraceCopySupport.copyToClipboard(
                    SHTraceCopySupport.formatToolCallCopyText(
                        name: name,
                        server: server,
                        args: args,
                        output: output
                    )
                )
            } label: {
                Label("Copy Tool Call", systemImage: "doc.on.doc")
            }
        }
    }
}

// MARK: - 7. Web Search Block

private struct WebSearchBlockView: View, Equatable {
    let query: String
    let url: String?

    nonisolated static func == (lhs: WebSearchBlockView, rhs: WebSearchBlockView) -> Bool {
        lhs.query == rhs.query && lhs.url == rhs.url
    }

    var body: some View {
        HStack(spacing: 8) {
            Image(systemName: "magnifyingglass")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(SHColor.accentInfo)
            Text(query)
                .font(SHTypography.caption)
                .foregroundStyle(SHColor.inkSecondary)
                .lineLimit(2)
            Spacer(minLength: 4)
            if let urlStr = url, let link = URL(string: urlStr) {
                Link(destination: link) {
                    Image(systemName: "arrow.up.right.square")
                        .font(.system(size: 13))
                        .foregroundStyle(SHColor.inkMuted)
                }
            }
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 10)
        .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
    }
}

// MARK: - 8. Interactive Question Block

struct QuestionBlockView: View {
    let questions: [QuestionItem]
    let answered: Bool
    let onSubmit: (String) -> Void

    @State private var selections: [Int: [String]] = [:]
    @State private var hasSubmitted: Bool = false

    private var selectableIndices: [Int] {
        questions.indices.filter { !questions[$0].options.isEmpty }
    }

    private var answeredSelectionCount: Int {
        selectableIndices.filter { !(selections[$0]?.isEmpty ?? true) }.count
    }

    private var allSelectablePicked: Bool {
        !selectableIndices.isEmpty && answeredSelectionCount == selectableIndices.count
    }

    private var canSubmit: Bool {
        !answered && !hasSubmitted && allSelectablePicked
    }

    private func isOptionSelected(_ option: String, at qIdx: Int, item: QuestionItem) -> Bool {
        if answered {
            guard let ans = item.answer?.trimmingCharacters(in: .whitespacesAndNewlines), !ans.isEmpty else {
                return false
            }
            if ans == option { return true }
            if item.multiSelect == true {
                let parts = ans.split(separator: ",").map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
                return parts.contains(option)
            }
            return false
        }
        return selections[qIdx]?.contains(option) == true
    }

    private func toggleOption(_ option: String, at qIdx: Int, item: QuestionItem) {
        guard !answered && !hasSubmitted else { return }
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        #endif
        if item.multiSelect == true {
            var current = selections[qIdx] ?? []
            if let existing = current.firstIndex(of: option) {
                current.remove(at: existing)
            } else {
                current.append(option)
            }
            selections[qIdx] = current
        } else {
            selections[qIdx] = [option]
        }
    }

    private func formattedSubmission() -> String {
        let lines: [String] = questions.enumerated().compactMap { idx, item in
            guard let picks = selections[idx], !picks.isEmpty else { return nil }
            let joined = picks.joined(separator: ", ")
            return "\(item.question): \(joined)"
        }
        return lines.joined(separator: "\n")
    }

    var body: some View {
        let optionRadius = SHRadius.concentric(SHRadius.lg, inset: 14)
        if answered {
            answeredSummaryBody
        } else {
            interactiveBody(optionRadius: optionRadius)
        }
    }

    private var answeredSummaryBody: some View {
        VStack(alignment: .leading, spacing: SHSpacing.sm) {
            HStack(spacing: 6) {
                Image(systemName: "checkmark.circle.fill")
                    .font(.system(size: 14, weight: .semibold))
                    .foregroundStyle(SHColor.statusSuccess)
                Text("Answered")
                    .font(SHTypography.micro.weight(.semibold))
                    .foregroundStyle(SHColor.statusSuccess)
                Spacer(minLength: 4)
            }

            ForEach(Array(questions.enumerated()), id: \.offset) { _, item in
                VStack(alignment: .leading, spacing: 3) {
                    Text(item.question)
                        .font(SHTypography.caption.weight(.semibold))
                        .foregroundStyle(SHColor.inkSecondary)
                    if let ans = item.answer?.trimmingCharacters(in: .whitespacesAndNewlines), !ans.isEmpty {
                        HStack(alignment: .firstTextBaseline, spacing: 6) {
                            Image(systemName: "checkmark")
                                .font(.system(size: 11, weight: .bold))
                                .foregroundStyle(SHColor.statusSuccess)
                            Text(ans)
                                .font(SHTypography.caption.weight(.medium))
                                .foregroundStyle(SHColor.inkPrimary)
                                .multilineTextAlignment(.leading)
                        }
                    }
                }
            }
        }
        .padding(12)
        .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("question.card.answered")
    }

    private func interactiveBody(optionRadius: CGFloat) -> some View {
        VStack(alignment: .leading, spacing: SHSpacing.md) {
            HStack(spacing: 6) {
                Image(systemName: "questionmark.circle.fill")
                    .font(.system(size: 15, weight: .semibold))
                    .foregroundStyle(SHColor.statusWarning)
                Text(questions.count == 1 ? "Question" : "\(questions.count) Questions")
                    .font(SHTypography.micro.weight(.semibold))
                    .foregroundStyle(SHColor.statusWarning)
                Spacer(minLength: 4)
                if selectableIndices.count > 1 {
                    Text("\(answeredSelectionCount)/\(selectableIndices.count)")
                        .font(SHTypography.micro.weight(.semibold).monospacedDigit())
                        .foregroundStyle(allSelectablePicked ? SHColor.statusSuccess : SHColor.inkMuted)
                        .accessibilityIdentifier("question.progress")
                }
            }

            ForEach(Array(questions.enumerated()), id: \.offset) { qIdx, item in
                VStack(alignment: .leading, spacing: SHSpacing.sm) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(item.question)
                            .font(SHTypography.label.weight(.semibold))
                            .foregroundStyle(SHColor.inkPrimary)
                        if item.multiSelect == true {
                            Text("Select all that apply")
                                .font(SHTypography.micro)
                                .foregroundStyle(SHColor.inkMuted)
                        }
                    }

                    VStack(alignment: .leading, spacing: 8) {
                        ForEach(Array(item.options.enumerated()), id: \.offset) { oIdx, option in
                            let isChosen = isOptionSelected(option, at: qIdx, item: item)
                            Button {
                                toggleOption(option, at: qIdx, item: item)
                            } label: {
                                HStack(alignment: .center, spacing: 10) {
                                    Image(systemName: isChosen
                                          ? "checkmark.circle.fill"
                                          : (item.multiSelect == true ? "square" : "circle"))
                                        .font(.system(size: isChosen ? 20 : 18, weight: isChosen ? .semibold : .regular))
                                        .foregroundStyle(isChosen ? SHColor.statusSuccess : SHColor.inkMuted.opacity(0.65))
                                        .frame(width: 22, height: 22)
                                    Text(option)
                                        .font(SHTypography.caption.weight(.medium))
                                        .foregroundStyle(isChosen ? SHColor.inkPrimary : SHColor.inkSecondary)
                                        .multilineTextAlignment(.leading)
                                    Spacer(minLength: 4)
                                }
                                .padding(.horizontal, 13)
                                .padding(.vertical, 11)
                                .background(
                                    isChosen
                                        ? SHColor.statusSuccess.opacity(0.16)
                                        : SHColor.surfaceRaised
                                )
                                .overlay(
                                    RoundedRectangle(cornerRadius: optionRadius, style: .continuous)
                                        .strokeBorder(
                                            isChosen ? SHColor.statusSuccess.opacity(0.55) : Color.clear,
                                            lineWidth: 1.25
                                        )
                                )
                                .clipShape(RoundedRectangle(cornerRadius: optionRadius, style: .continuous))
                                .contentShape(RoundedRectangle(cornerRadius: optionRadius, style: .continuous))
                            }
                            .buttonStyle(.plain)
                            .disabled(hasSubmitted)
                            .accessibilityIdentifier("question.option.\(qIdx).\(oIdx)")
                            .accessibilityValue(isChosen ? "selected" : "unselected")
                        }
                    }
                }
            }

            if !selectableIndices.isEmpty {
                let remaining = max(0, selectableIndices.count - answeredSelectionCount)
                Button {
                    guard canSubmit else { return }
                    let reply = formattedSubmission()
                    guard !reply.isEmpty else { return }
                    #if canImport(UIKit)
                    UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                    #endif
                    hasSubmitted = true
                    onSubmit(reply)
                } label: {
                    HStack(spacing: 7) {
                        Image(systemName: canSubmit ? "checkmark.circle.fill" : "circle.dashed")
                            .font(.system(size: 15, weight: .semibold))
                        Text(
                            hasSubmitted
                                ? "Submitting…"
                                : canSubmit
                                    ? (questions.count > 1 ? "Submit Answers" : "Submit")
                                    : (remaining == 1 ? "Select 1 choice" : "Select \(remaining) more")
                        )
                        .font(SHTypography.label.weight(.semibold))
                    }
                    .foregroundStyle(canSubmit ? Color.black.opacity(0.92) : SHColor.inkMuted)
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, 11)
                    .background(canSubmit ? SHColor.statusSuccess : SHColor.surfaceRaised)
                    .clipShape(RoundedRectangle(cornerRadius: optionRadius, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled(!canSubmit)
                .accessibilityIdentifier("question.submit")
            }
        }
        .padding(14)
        .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
        .accessibilityElement(children: .contain)
        .accessibilityIdentifier("question.card.active")
    }
}

// MARK: - 9. Notice Block

private struct NoticeBlockView: View, Equatable {
    let title: String
    let detail: String?

    nonisolated static func == (lhs: NoticeBlockView, rhs: NoticeBlockView) -> Bool {
        lhs.title == rhs.title && lhs.detail == rhs.detail
    }

    var body: some View {
        HStack(alignment: .top, spacing: 9) {
            Image(systemName: "info.circle.fill")
                .font(.system(size: 13))
                .foregroundStyle(SHColor.accentInfo)
                .padding(.top, 1)
            VStack(alignment: .leading, spacing: 3) {
                Text(title)
                    .font(SHTypography.caption.weight(.semibold))
                    .foregroundStyle(SHColor.inkPrimary)
                if let detail, !detail.isEmpty {
                    Text(detail)
                        .font(SHTypography.micro)
                        .foregroundStyle(SHColor.inkMuted)
                }
            }
            Spacer(minLength: 0)
        }
        .padding(12)
        .background(SHColor.accentInfo.opacity(0.09))
        .clipShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
    }
}

// MARK: - Height-Capped Scrolling Inset for Expanded Content

/// Holds expanded disclosure content (a cross-session message, a thought, tool or command
/// output, a diff). Short content keeps its natural height. Content taller than `maxHeight`
/// stops growing there and scrolls inside the inset, so opening one item never stretches the
/// chat by screens of text.
struct SHScrollInset<Content: View>: View {
    var maxHeight: CGFloat = 320
    var axes: Axis.Set = .vertical
    @ViewBuilder var content: Content
    @State private var contentHeight: CGFloat = 0

    nonisolated static func visibleHeight(contentHeight: CGFloat, maxHeight: CGFloat) -> CGFloat {
        min(max(contentHeight, 1), maxHeight)
    }

    var body: some View {
        ScrollView(axes) {
            content
                .onGeometryChange(for: CGFloat.self, of: { $0.size.height }) { contentHeight = $0 }
        }
        .scrollBounceBehavior(.basedOnSize, axes: axes)
        .scrollIndicators(contentHeight > maxHeight ? .visible : .hidden, axes: .vertical)
        .scrollIndicators(.hidden, axes: .horizontal)
        .scrollIndicatorsFlash(trigger: contentHeight > maxHeight)
        .frame(height: Self.visibleHeight(contentHeight: contentHeight, maxHeight: maxHeight))
    }
}

struct SHScrollInsetModifier: ViewModifier {
    var maxHeight: CGFloat = 320
    func body(content: Content) -> some View {
        SHScrollInset(maxHeight: maxHeight) { content }
    }
}

// MARK: - Injected User-Turn Messages (cross-session, task, compaction, context notes)

/// A message that arrives in the user turn but was not typed by the person: another session's
/// message, a task notification, a compaction summary or an injected context note. The chat
/// shows these as a labelled row that expands, instead of dumping the raw text as a user bubble.
/// Mirrors `classifyUserMessage` in the desktop CoalescedBlockView.
struct InjectedMessageInfo: Equatable {
    enum Kind: Equatable { case agent, task, compaction, systemMeta }

    let kind: Kind
    let label: String
    let preview: String
    let body: String

    var icon: String {
        switch kind {
        case .agent: return "arrow.left.arrow.right"
        case .task: return "checklist"
        case .compaction: return "rectangle.compress.vertical"
        case .systemMeta: return "info.circle"
        }
    }

    static func classify(_ message: UnifiedMessage) -> InjectedMessageInfo? {
        guard message.role == .user else { return nil }
        let fullText = message.blocks.compactMap { block -> String? in
            if case .text(let text) = block { return text }
            return nil
        }
        .joined(separator: "\n")
        .trimmingCharacters(in: .whitespacesAndNewlines)
        guard !fullText.isEmpty else { return nil }

        let metaKind = message.harnessMeta?.sourceKind
        let body = readableBody(fullText)
        let preview = String(body.split(whereSeparator: \.isNewline).joined(separator: " ").prefix(120))

        func matches(_ pattern: String) -> Bool {
            fullText.range(of: pattern, options: [.regularExpression, .caseInsensitive]) != nil
        }

        if metaKind == .compaction
            || matches("^This session is being continued from a previous conversation")
            || matches("^<CONTEXT_SUMMARY>") {
            return InjectedMessageInfo(kind: .compaction, label: "Compacted conversation summary", preview: preview, body: body)
        }

        if metaKind == .agent
            || matches("<cross-session-message\\b")
            || matches("<teammate-message\\b")
            || matches("<subagent[_-]notification\\b")
            || matches("^Another (?:Claude|Codex|agent|session)\\b.*sent a message:") {
            let sender = message.harnessMeta?.senderName?.trimmingCharacters(in: .whitespacesAndNewlines).nilIfEmpty
                ?? firstCapture("<cross-session-message[^>]*\\bname=\"([^\"]+)\"", in: fullText)
                ?? firstCapture("<teammate-message[^>]*\\bteammate_id=\"([^\"]+)\"", in: fullText)
            let label = sender.map { "From session · \($0)" } ?? "Message from another session"
            return InjectedMessageInfo(kind: .agent, label: label, preview: preview, body: body)
        }

        if metaKind == .task || matches("^<task-notification\\b") {
            return InjectedMessageInfo(kind: .task, label: "Task notification", preview: preview, body: body)
        }

        if metaKind == .systemMeta
            || matches("^<(?:INSTRUCTIONS|environment_context|local-command-caveat|turn_aborted|system-reminder)\\b") {
            return InjectedMessageInfo(kind: .systemMeta, label: "Context note", preview: preview, body: body)
        }
        return nil
    }

    /// The message without its delivery wrapper: the "Another session sent a message:" intro and
    /// the surrounding tags are dropped, inner line breaks are kept.
    static func readableBody(_ text: String) -> String {
        var out = text
        if let summary = firstCapture("<summary>([\\s\\S]*?)</summary>", in: text) {
            out = summary
        }
        out = out.replacingOccurrences(
            of: "^Another (?:Claude|Codex|agent|session)\\b[^\\n]*sent a message:\\s*",
            with: "",
            options: [.regularExpression, .caseInsensitive]
        )
        out = out.replacingOccurrences(of: "</?[A-Za-z][A-Za-z0-9_-]*(?:\\s[^<>]*)?>", with: "", options: .regularExpression)
        return out.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func firstCapture(_ pattern: String, in text: String) -> String? {
        guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]),
              let match = regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)),
              match.numberOfRanges > 1,
              let range = Range(match.range(at: 1), in: text) else { return nil }
        let value = text[range].trimmingCharacters(in: .whitespacesAndNewlines)
        return value.isEmpty ? nil : value
    }
}

private extension String {
    var nilIfEmpty: String? { isEmpty ? nil : self }
}

/// Collapsed row for an injected message: label on the first line, the start of the message
/// on the second. Tapping expands the full message below.
struct InjectedMessageView: View {
    let info: InjectedMessageInfo
    @State private var isExpanded = false

    var body: some View {
        VStack(alignment: .leading, spacing: SHSpacing.xs) {
            SHInlineDisclosureRow(
                icon: info.icon,
                title: info.label,
                tint: info.kind == .agent ? SHColor.inkSecondary : SHColor.inkMuted,
                isExpanded: isExpanded
            ) {
                withAnimation(.easeInOut(duration: 0.14)) { isExpanded.toggle() }
            }

            if isExpanded {
                SHScrollInset(maxHeight: 320) {
                    MarkdownTextBlockView(text: info.body, isUserBubble: false)
                        .equatable()
                        .padding(SHSpacing.md)
                        .frame(maxWidth: .infinity, alignment: .leading)
                }
                .shRaisedSurface(SHColor.surfacePopover, cornerRadius: SHRadius.lg)
                .accessibilityIdentifier("message.injected.body")
            } else if !info.preview.isEmpty {
                Text(info.preview)
                    .font(SHTypography.caption)
                    .foregroundStyle(SHColor.inkFaint)
                    .lineLimit(1)
                    .truncationMode(.tail)
                    .padding(.leading, 21)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .accessibilityIdentifier("message.injected")
    }
}
