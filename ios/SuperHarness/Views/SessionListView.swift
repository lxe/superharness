import SwiftUI
import UIKit
import UniformTypeIdentifiers

// MARK: - Session Row Subtitle Formatting

public enum SessionRowFormatting {
    private static let redundantProjectNames: Set<String> = [
        "antigravity",
        "codex",
        "claude",
        "claude cli",
        "claude tmux",
        "claude desktop",
        "muse",
        "pi",
        "opencode",
        "grok",
        "master",
        "super harness",
    ]

    /// Returns a clean project name suitable for a session subtitle, suppressing
    /// redundant harness/app names since the official harness logo already identifies it.
    public static func cleanProjectName(for session: UnifiedSession) -> String? {
        let trimmed = session.projectName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        if redundantProjectNames.contains(trimmed.lowercased()) {
            return nil
        }
        return trimmed
    }

    /// Suppresses preview text when it is empty or duplicates the session title.
    public static func cleanPreview(for session: UnifiedSession) -> String? {
        let rawPreview = session.preview.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !rawPreview.isEmpty else { return nil }

        let normPreview = normalize(rawPreview)
        let normTitle = normalize(session.displayTitle)
        guard !normPreview.isEmpty else { return nil }

        if normPreview == normTitle || normTitle.hasPrefix(normPreview) {
            return nil
        }
        if normPreview.hasPrefix(normTitle) {
            let suffix = normPreview.dropFirst(normTitle.count)
                .trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(.punctuationCharacters))
            if suffix.isEmpty {
                return nil
            }
        }
        return rawPreview
    }

    /// Short label for the machine a session runs on: the last IPv4 octet (".3"),
    /// or the first label of a host name. Mirrors `hostBadgeLabel` on the desktop sidebar.
    public static func hostBadgeLabel(_ address: String?) -> String? {
        guard let address else { return nil }
        var host = address.trimmingCharacters(in: .whitespacesAndNewlines)
        if let at = host.lastIndex(of: "@") {
            host = String(host[host.index(after: at)...])
        }
        guard !host.isEmpty else { return nil }
        let parts = host.split(separator: ".", omittingEmptySubsequences: false)
        let isIPv4 = parts.count == 4 && parts.allSatisfy { part in
            (1...3).contains(part.count) && part.allSatisfy { $0.isASCII && $0.isNumber }
        }
        if isIPv4, let last = parts.last {
            return ".\(last)"
        }
        let first = String((parts.first ?? "").prefix(8))
        return first.isEmpty ? nil : first
    }

    public static func hostAccessibilityLabel(address: String, label: String?) -> String {
        let trimmed = label?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        return "Running on \(trimmed.isEmpty ? address : trimmed) (\(address))"
    }

    /// Second line of a session row: the host's one-line "what this thread is doing / last did"
    /// summary when available, otherwise the start of the person's latest message, otherwise preview.
    public static func subtitle(for session: UnifiedSession, showSummary: Bool = true) -> String? {
        if showSummary, let summary = session.summary {
            let oneLine = normalizeWhitespace(summary)
            if !oneLine.isEmpty { return oneLine }
        }
        if let last = session.lastUserText {
            let oneLine = normalizeWhitespace(last)
            if !oneLine.isEmpty { return oneLine }
        }
        return cleanPreview(for: session).map(normalizeWhitespace)
    }

    public struct FormattedSubtitle: Equatable, Sendable {
        public let isDone: Bool
        public let text: String
    }

    /// Splits a leading `Done:` marker from a host summary so rows can render a small checkmark
    /// icon instead of repeating "Done:" on every finished thread.
    public static func formattedSubtitle(for session: UnifiedSession, showSummary: Bool = true) -> FormattedSubtitle? {
        guard let raw = subtitle(for: session, showSummary: showSummary) else { return nil }
        if showSummary, let summary = session.summary, !normalizeWhitespace(summary).isEmpty,
           raw.lowercased().hasPrefix("done:") {
            let rest = raw.dropFirst(5).trimmingCharacters(in: .whitespaces)
            if !rest.isEmpty {
                return FormattedSubtitle(isDone: true, text: rest)
            }
        }
        return FormattedSubtitle(isDone: false, text: raw)
    }

    /// True when every word of the query appears in the session's title, summary, last message,
    /// preview, project, working directory, branch or tags.
    public static func matches(_ session: UnifiedSession, query: String) -> Bool {
        let words = query.lowercased().split(whereSeparator: \.isWhitespace)
        guard !words.isEmpty else { return true }
        let hay = [
            session.displayTitle, session.summary ?? "", session.lastUserText ?? "", session.preview, session.projectName,
            session.cwd, session.gitBranch ?? "", session.tags.joined(separator: " "),
        ].joined(separator: " ").lowercased()
        return words.allSatisfy { hay.contains($0) }
    }

    /// Compact 1-token label for a collapsed pinned-session pill (5 per row).
    /// Strips a leading "Superharness " prefix when followed by more text so multiple
    /// Superharness threads stay distinguishable inside narrow pills.
    /// Sessions split into rows of `perRow` for the pinned pill grid. Every session is in
    /// exactly one row, in order.
    public static func pillRows(of sessions: [UnifiedSession], perRow: Int) -> [[UnifiedSession]] {
        guard perRow > 0 else { return sessions.isEmpty ? [] : [sessions] }
        return stride(from: 0, to: sessions.count, by: perRow).map {
            Array(sessions[$0..<min($0 + perRow, sessions.count)])
        }
    }

    public static func compactPillLabel(for session: UnifiedSession) -> String {
        let raw = normalizeWhitespace(session.displayTitle)
        guard !raw.isEmpty else { return session.harness.rawValue.capitalized }
        let lower = raw.lowercased()
        let stripped: String
        if lower.hasPrefix("super harness ") && raw.count > "super harness ".count {
            stripped = String(raw.dropFirst("super harness ".count)).trimmingCharacters(in: .whitespacesAndNewlines)
        } else {
            stripped = raw
        }
        return stripped.isEmpty ? raw : stripped
    }

    private static func normalizeWhitespace(_ value: String) -> String {
        value
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private static func normalize(_ value: String) -> String {
        value
            .lowercased()
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }
}

public struct SessionListView: View {
    @AppStorage("sh.collapsedSections") private var collapsedSectionsRaw: String = ""
    /// A chat being dragged toward the pinned area: which one, and where the finger is.
    @State private var pinDrag: PinDragState?
    /// Where each pinned row is on screen, for working out the drop position.
    /// Stored in a non-Observable box so global frame shifts during scrolling and interactive
    /// swipe-back never invalidate `SessionListView.body` at 120Hz.
    @State private var pinnedRowFrameBox = PinnedRowFrameBox()
    @State private var renamingSession: UnifiedSession? = nil
    @State private var renameDraft: String = ""
    @State private var isNewFolderAlertPresented: Bool = false
    @State private var newFolderDraft: String = ""
    @State private var newFolderAssignSessionId: String? = nil
    @State private var renamingFolder: SessionFolder? = nil
    @State private var renameFolderDraft: String = ""
    @State private var isManageFoldersPresented: Bool = false
    @State private var isSearchActive: Bool = false
    @State private var isErrorDetailExpanded: Bool = false
    @State private var childExpandedOverrides: [String: Bool] = [:]
    @State private var expandedOlderSectionIds: Set<String> = []
    @FocusState private var isSearchFieldFocused: Bool

    private var collapsedSectionIds: Set<String> {
        Set(collapsedSectionsRaw.split(separator: "\n").map(String.init))
    }

    private func toggleCollapsed(_ id: String) {
        var ids = collapsedSectionIds
        if ids.contains(id) { ids.remove(id) } else { ids.insert(id) }
        collapsedSectionsRaw = ids.sorted().joined(separator: "\n")
    }

    @Bindable var store: AppStore
    public let onSelectSession: (String) -> Void
    /// True when the list sits beside the open chat (iPad split view), where the open chat's
    /// row stays highlighted. The host says so explicitly: inside a split view's sidebar the
    /// size class is compact, the same as on iPhone, so it cannot tell the two apart.
    private let keepsSelectionHighlight: Bool

    public init(store: AppStore, keepsSelectionHighlight: Bool = false, onSelectSession: @escaping (String) -> Void) {
        self.keepsSelectionHighlight = keepsSelectionHighlight
        self.store = store
        self.onSelectSession = onSelectSession
    }

    public var body: some View {
        Group {
            if (store.isBootstrapping || !store.hasCompletedBootstrap) && store.sessions.isEmpty {
                SessionListSkeletonView()
            } else {
                sessionListContent
            }
        }
        .navigationTitle("")
        .navigationBarTitleDisplayMode(.inline)
        .alert(
            "Rename Thread",
            isPresented: Binding(
                get: { renamingSession != nil },
                set: { if !$0 { renamingSession = nil } }
            )
        ) {
            TextField("Thread title", text: $renameDraft)
            Button("Save") {
                if let target = renamingSession {
                    let nextTitle = renameDraft
                    renamingSession = nil
                    Task { await store.renameSession(target, title: nextTitle) }
                }
            }
            Button("Cancel", role: .cancel) {
                renamingSession = nil
            }
        }
        .alert("New Folder", isPresented: $isNewFolderAlertPresented) {
            TextField("Folder name", text: $newFolderDraft)
            Button("Create") {
                let name = newFolderDraft
                let assignId = newFolderAssignSessionId
                newFolderDraft = ""
                newFolderAssignSessionId = nil
                let color = AppStore.defaultFolderColors[store.folders.count % AppStore.defaultFolderColors.count]
                Task {
                    if let sid = assignId {
                        await store.createFolderAndAssign(sessionId: sid, name: name, color: color)
                    } else {
                        _ = await store.createFolder(name: name, color: color)
                        if store.groupBy != .folders {
                            await store.setGroupBy(.folders)
                        }
                    }
                }
            }
            Button("Cancel", role: .cancel) {
                newFolderDraft = ""
                newFolderAssignSessionId = nil
            }
        }
        .alert(
            "Rename Folder",
            isPresented: Binding(
                get: { renamingFolder != nil },
                set: { if !$0 { renamingFolder = nil } }
            )
        ) {
            TextField("Folder name", text: $renameFolderDraft)
            Button("Save") {
                if let target = renamingFolder {
                    let nextName = renameFolderDraft
                    renamingFolder = nil
                    Task { await store.renameFolder(id: target.id, name: nextName) }
                }
            }
            Button("Cancel", role: .cancel) {
                renamingFolder = nil
            }
        }
        .sheet(isPresented: $isManageFoldersPresented) {
            ManageFoldersSheet(store: store)
                .presentationDetents([.medium, .large])
                .presentationDragIndicator(.visible)
        }
        .onChange(of: store.activityWindowFilter) { _, _ in
            expandedOlderSectionIds.removeAll()
        }
        .toolbar {
            // Left: the Superharness mark in its own glass bubble. It opens Settings and is the
            // app's status light: it turns into sync arrows while fetching from the host and a
            // warning mark when the host cannot be reached.
            ToolbarItem(placement: .topBarLeading) {
                ConnectionStatusPill(
                    health: store.connectionHealth,
                    isSyncing: store.isSyncing,
                    offlineConfirmed: store.isOfflineConfirmed,
                    machines: store.machines,
                    activeMachineId: store.activeMachineId,
                    onSwitchMachine: { id in Task { await store.switchMachine(to: id) } },
                    onPairAnother: { store.isAddMachineSheetPresented = true }
                ) {
                    store.isHostSettingsSheetPresented = true
                }
            }

            // Right: every other control in one pill.
            ToolbarItemGroup(placement: .topBarTrailing) {
                if let master = store.masterSession {
                    let isMasterBusy = store.isSessionBusy(master.id)
                    Button {
                        onSelectSession(master.id)
                    } label: {
                        ZStack {
                            if isMasterBusy {
                                SHActivityPulse(tint: SHColor.brandMaster, size: 15)
                            } else {
                                Image(systemName: "sparkles")
                                    .font(.system(size: 14, weight: .semibold))
                                    .foregroundStyle(SHColor.brandMaster)
                            }
                        }
                        .frame(width: 28, height: 28)
                        .contentShape(Circle())
                    }
                    .accessibilityLabel("Master Orchestrator")
                    .accessibilityIdentifier("header.master")
                }

                Button {
                    if isSearchActive {
                        closeSearch()
                    } else {
                        withAnimation(.easeOut(duration: 0.18)) { isSearchActive = true }
                        isSearchFieldFocused = true
                    }
                } label: {
                    Image(systemName: "magnifyingglass")
                        .foregroundStyle(isSearchActive ? SHColor.inkPrimary : SHColor.inkSecondary)
                }
                .accessibilityLabel("Search sessions")
                .accessibilityIdentifier("header.search")

                Button {
                    store.openUsageSheet(for: store.selectedHarnessFilter)
                } label: {
                    Image(systemName: "chart.bar.xaxis")
                        .foregroundStyle(SHColor.inkSecondary)
                }
                .accessibilityLabel("Usage Quotas")

                Menu {
                    Section("Group Sessions By") {
                        ForEach(SidebarGroupBy.allCases) { mode in
                            Button {
                                Task { await store.setGroupBy(mode) }
                            } label: {
                                Label(mode.label, systemImage: store.groupBy == mode ? "checkmark" : mode.symbolName)
                            }
                        }
                    }
                    Section("Folders") {
                        Button {
                            newFolderAssignSessionId = nil
                            newFolderDraft = ""
                            isNewFolderAlertPresented = true
                        } label: {
                            Label("New Folder…", systemImage: "folder.badge.plus")
                        }
                        Button {
                            isManageFoldersPresented = true
                        } label: {
                            Label("Manage Folders", systemImage: "folder")
                        }
                    }
                    Section("Visibility") {
                        Menu {
                            ForEach(ActivityWindowFilter.allCases) { window in
                                Button {
                                    store.activityWindowFilter = window
                                } label: {
                                    if store.activityWindowFilter == window {
                                        Label(window.label, systemImage: "checkmark")
                                    } else {
                                        Text(window.label)
                                    }
                                }
                            }
                        } label: {
                            Label(
                                store.activityWindowFilter == .anyTime
                                    ? "Active Within: Any Time"
                                    : "Active Within: \(store.activityWindowFilter.label)",
                                systemImage: "clock"
                            )
                        }
                        Toggle("Show Archived", isOn: $store.showArchived)
                        Toggle("Show Hidden", isOn: $store.showHidden)
                    }
                    Section {
                        Button {
                            store.isHostSettingsSheetPresented = true
                        } label: {
                            Label("Host Connection", systemImage: "server.rack")
                        }
                    }
                } label: {
                    Image(
                        systemName: store.activityWindowFilter == .anyTime
                            ? "line.3.horizontal.decrease.circle"
                            : "line.3.horizontal.decrease.circle.fill"
                    )
                    .foregroundStyle(
                        store.activityWindowFilter == .anyTime
                            ? SHColor.inkSecondary
                            : SHColor.inkPrimary
                    )
                }
                .accessibilityLabel("Grouping and Filters")

                Button {
                    store.openDraftChat(for: store.selectedHarnessFilter)
                } label: {
                    // Wrap in a fixed container so UIBarButtonItem bridging doesn't strip `.offset(y:)`;
                    // `square.and.pencil` sits ~2pt low optically because of its upper-right pencil tip.
                    ZStack {
                        Image(systemName: "square.and.pencil")
                            .font(.system(size: 17, weight: .medium))
                            .foregroundStyle(SHColor.inkPrimary)
                            .offset(y: -2)
                    }
                    .frame(width: 28, height: 28)
                    .contentShape(Circle())
                }
                .accessibilityLabel("New Chat")
            }
        }
    }

    private func closeSearch() {
        isSearchFieldFocused = false
        store.searchQuery = ""
        withAnimation(.easeOut(duration: 0.18)) { isSearchActive = false }
    }

    /// The search box that drops into the list under the top bar. Typing filters the list
    /// in place; the X clears the filter and removes the box.
    private var inlineSearchField: some View {
        HStack(spacing: SHSpacing.sm) {
            if store.isSearchingFullText {
                ProgressView()
                    .controlSize(.small)
                    .tint(SHColor.inkMuted)
                    .frame(width: 18, height: 18)
            } else {
                Image(systemName: "magnifyingglass")
                    .font(.system(size: 15, weight: .medium))
                    .foregroundStyle(SHColor.inkMuted)
            }
            TextField("Search sessions, messages, projects", text: $store.searchQuery)
                .font(SHTypography.body)
                .foregroundStyle(SHColor.inkPrimary)
                .tint(SHColor.inkPrimary)
                .focused($isSearchFieldFocused)
                .submitLabel(.search)
                .autocorrectionDisabled()
                .textInputAutocapitalization(.never)
                .accessibilityIdentifier("search.field")
            Button {
                closeSearch()
            } label: {
                Image(systemName: "xmark.circle.fill")
                    .font(.system(size: 17))
                    .foregroundStyle(SHColor.inkMuted)
                    .frame(width: 30, height: 30)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .accessibilityLabel("Close search")
            .accessibilityIdentifier("search.close")
        }
        .padding(.leading, SHSpacing.lg)
        .padding(.trailing, SHSpacing.sm)
        .frame(height: 44)
        .shGlassSurface(in: Capsule())
        .padding(.horizontal, SHSpacing.lg)
        .padding(.top, SHSpacing.xs)
        .padding(.bottom, SHSpacing.sm)
    }

    // MARK: Drag a chat into the pinned chats

    /// The pinned rows on screen, top to bottom.
    private var orderedPinnedFrames: [CGRect] {
        store.pinnedToTopSessions.compactMap { pinnedRowFrameBox.frames[$0.id] }
    }

    /// Where the dragged chat would land, or nil when the finger is not over the pinned area.
    private var pinDropIndex: Int? {
        guard let pinDrag else { return nil }
        return PinDragState.dropIndex(y: pinDrag.location.y, pinnedFrames: orderedPinnedFrames)
    }

    private func finishPinDrag(commit: Bool) {
        let drag = pinDrag
        let index = pinDropIndex
        withAnimation(.easeOut(duration: 0.15)) { pinDrag = nil }
        guard commit, let drag, let index else { return }
        #if canImport(UIKit)
        UIImpactFeedbackGenerator(style: .medium).impactOccurred()
        #endif
        Task { await store.pinSession(drag.sessionId, atVisibleIndex: index) }
    }

    /// The floating label that follows the finger, and the line that marks the drop position.
    @ViewBuilder
    private var pinDragOverlay: some View {
        if let pinDrag {
            let frames = orderedPinnedFrames
            let index = pinDropIndex
            // Positions are in screen coordinates; `origin` converts them to this overlay's.
            GeometryReader { geometry in
                let origin = geometry.frame(in: .global).origin
                ZStack(alignment: .topLeading) {
                    if let index, let lineY = PinDragState.lineY(index: index, pinnedFrames: frames) {
                        Capsule()
                            .fill(SHColor.inkPrimary)
                            .frame(height: 3)
                            .padding(.horizontal, 20)
                            .offset(y: lineY - origin.y - 1.5)
                            .accessibilityIdentifier("pindrag.line")
                    }
                    HStack(spacing: 7) {
                        Image(systemName: index == nil ? "hand.draw" : "pin.fill")
                            .font(.system(size: 12, weight: .semibold))
                        Text(pinDrag.title)
                            .font(SHTypography.label.weight(.medium))
                            .lineLimit(1)
                    }
                    .foregroundStyle(SHColor.inkPrimary)
                    .padding(.horizontal, 14)
                    .frame(height: 40)
                    .frame(maxWidth: 260)
                    .fixedSize(horizontal: true, vertical: false)
                    .shGlassSurface(in: Capsule())
                    .offset(
                        x: max(12, pinDrag.location.x - origin.x - 60),
                        y: pinDrag.location.y - origin.y - 58
                    )
                    .accessibilityIdentifier("pindrag.ghost")
                }
                .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
            }
            .allowsHitTesting(false)
        }
    }

    private var sessionListContent: some View {
        List {
            // Subtle error banner if live host had an issue
            if let error = store.lastError {
                Section {
                    let presented = SHErrorPresentation.present(error, technicalDetail: store.lastErrorDetail)
                    VStack(alignment: .leading, spacing: SHSpacing.sm) {
                        HStack(spacing: SHSpacing.sm) {
                            Image(systemName: "exclamationmark.triangle.fill")
                                .foregroundStyle(SHColor.statusWarning)
                                .font(.system(size: 13))
                            Text(presented.message)
                                .font(SHTypography.micro)
                                .foregroundStyle(SHColor.inkSecondary)
                                .lineLimit(2)
                            Image(systemName: "chevron.right")
                                .font(.system(size: 9, weight: .semibold))
                                .foregroundStyle(SHColor.inkFaint)
                                .rotationEffect(.degrees(isErrorDetailExpanded ? 90 : 0))
                            Spacer()
                            Button {
                                store.lastError = nil
                                isErrorDetailExpanded = false
                            } label: {
                                Image(systemName: "xmark")
                                    .font(.system(size: 11, weight: .semibold))
                                    .foregroundStyle(SHColor.inkMuted)
                                    .frame(width: 24, height: 24)
                                    .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityLabel("Dismiss")
                        }
                        if isErrorDetailExpanded {
                            Text(presented.detail)
                                .font(.system(size: 11, design: .monospaced))
                                .foregroundStyle(SHColor.inkMuted)
                                .textSelection(.enabled)
                                .frame(maxWidth: .infinity, alignment: .leading)
                        }
                    }
                    .contentShape(Rectangle())
                    .onTapGesture {
                        withAnimation(.easeInOut(duration: 0.15)) { isErrorDetailExpanded.toggle() }
                    }
                    .accessibilityIdentifier("list.errorBanner")
                    .padding(.horizontal, 14)
                    .padding(.vertical, 10)
                    .background(SHColor.surfacePopover, in: RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
                    .listRowInsets(EdgeInsets(top: 4, leading: 16, bottom: 4, trailing: 16))
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }
            }



            // Globally Pinned-to-Top section (headless — no header)
            let topPinned = store.pinnedToTopSessions
            if !topPinned.isEmpty {
                let topPinnedRows = buildTopPinnedRows(from: topPinned)
                Section {
                    ForEach(topPinnedRows) { item in
                        switch item {
                        case .parent(let session, _):
                            sessionRowButton(session, isPinned: true)
                        case .child(let child):
                            sessionRowButton(child, isChild: true)
                                .moveDisabled(true)
                        }
                    }
                    // Hold a pinned chat and drag it to reorder the pins; children stay disabled
                    // from individual moves and automatically follow their parent.
                    .onMove { offsets, destination in
                        let mapped = TopPinnedRowMapping.parentMove(
                            isParentFlags: topPinnedRows.map(\.isParent),
                            fromOffsets: offsets,
                            toOffset: destination
                        )
                        if !mapped.fromOffsets.isEmpty {
                            store.movePinned(fromOffsets: mapped.fromOffsets, toOffset: mapped.toOffset)
                        }
                    }
                }
            }

            // Grouped session sections
            let sections = store.groupedSections
            if sections.isEmpty && topPinned.isEmpty && !store.isBootstrapping && store.hasCompletedBootstrap {
                Section {
                    VStack(spacing: SHSpacing.sm) {
                        Image(systemName: "tray")
                            .font(.system(size: 24))
                            .foregroundStyle(SHColor.inkFaint)
                        Text("No matching sessions")
                            .font(SHTypography.label)
                            .foregroundStyle(SHColor.inkSecondary)
                        Text("Adjust your filter or start a new session.")
                            .font(SHTypography.micro)
                            .foregroundStyle(SHColor.inkMuted)
                    }
                    .frame(maxWidth: .infinity)
                    .padding(.vertical, SHSpacing.xxl)
                    .listRowBackground(Color.clear)
                    .listRowSeparator(.hidden)
                }
            } else {
                ForEach(sections) { section in
                    if section.isHeadless {
                        Section {
                            ForEach(section.sessions) { session in
                                sessionRowTree(session)
                            }
                        }
                    } else {
                        let isCollapsed = collapsedSectionIds.contains(section.id)
                        Section {
                            Button {
                                withAnimation(.easeInOut(duration: 0.18)) {
                                    toggleCollapsed(section.id)
                                }
                            } label: {
                                HStack(spacing: 7) {
                                    // Section titles never carry a harness logo; folders keep
                                    // their colour dot and project groups their folder glyph.
                                    if let hex = section.accentHex {
                                        Circle()
                                            .fill(Color(cssHex: hex))
                                            .frame(width: 7, height: 7)
                                    } else if section.isProjectOrSectionGroup {
                                        Image(systemName: "folder")
                                            .font(.system(size: 11, weight: .semibold))
                                            .foregroundStyle(SHColor.inkMuted)
                                    }
                                    let preserveCase = section.isProjectOrSectionGroup || section.folderId != nil
                                    // A section with a working thread shimmers its title,
                                    // the same sign a working row gives.
                                    SHShimmerText(
                                        text: preserveCase ? section.title : section.title.uppercased(),
                                        font: .system(size: 12.5 * store.listTextSize.scale, weight: .semibold),
                                        isActive: store.isAnyWorking(in: section),
                                        idleColor: SHColor.inkMuted
                                    )
                                    if section.folderId != nil {
                                        Text("\(section.sessions.count)")
                                            .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                                            .foregroundStyle(SHColor.inkFaint)
                                    }
                                    // The chevron sits right after the title.
                                    Image(systemName: "chevron.right")
                                        .font(.system(size: 9.5, weight: .semibold))
                                        .foregroundStyle(SHColor.inkFaint)
                                        .rotationEffect(.degrees(isCollapsed ? 0 : 90))
                                    Spacer(minLength: 0)
                                }
                                // The padding is inside the button so the whole band is tappable.
                                .padding(.top, 18)
                                .padding(.bottom, 5)
                                .contentShape(Rectangle())
                            }
                            .buttonStyle(.plain)
                            .accessibilityIdentifier("section.header.\(section.id)")
                            .accessibilityValue(isCollapsed ? "collapsed" : "expanded")
                            .contextMenu {
                                if section.isProjectOrSectionGroup,
                                   let projectPath = section.projectPath,
                                   !projectPath.isEmpty {
                                    Button {
                                        store.openDraftChat(for: section.harnessGroup, projectPath: projectPath)
                                    } label: {
                                        Label("New Thread in \(section.title)", systemImage: "square.and.pencil")
                                    }
                                }
                                if let fid = section.folderId,
                                   let folder = store.folders.first(where: { $0.id == fid }) {
                                    Button {
                                        renameFolderDraft = folder.name
                                        renamingFolder = folder
                                    } label: {
                                        Label("Rename Folder", systemImage: "pencil")
                                    }
                                    Button(role: .destructive) {
                                        Task { await store.deleteFolder(id: folder.id) }
                                    } label: {
                                        Label("Delete Folder", systemImage: "trash")
                                    }
                                }
                            }
                            .listRowInsets(EdgeInsets(top: 3, leading: 20, bottom: 0, trailing: 20))
                            .listRowBackground(Color.clear)
                            .listRowSeparator(.hidden)

                            if !isCollapsed {
                                if section.sessions.isEmpty && section.olderSessions.isEmpty && section.folderId != nil {
                                    Text("No threads yet · Long-press any thread to move here")
                                        .font(SHTypography.micro)
                                        .foregroundStyle(SHColor.inkFaint)
                                        .padding(.horizontal, 14)
                                        .padding(.vertical, 10)
                                        .frame(maxWidth: .infinity, alignment: .leading)
                                        .background(
                                            RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                                                .strokeBorder(SHColor.lineHairline, style: StrokeStyle(lineWidth: 1, dash: [4, 4]))
                                        )
                                        .listRowInsets(EdgeInsets(top: 3, leading: 16, bottom: 3, trailing: 16))
                                        .listRowBackground(Color.clear)
                                        .listRowSeparator(.hidden)
                                } else {
                                    ForEach(section.sessions) { session in
                                        sessionRowTree(session)
                                    }
                                    if !section.olderSessions.isEmpty {
                                        let isShowingOlder = expandedOlderSectionIds.contains(section.id)
                                        if isShowingOlder {
                                            ForEach(section.olderSessions) { session in
                                                sessionRowTree(session)
                                                    .opacity(0.82)
                                            }
                                        }
                                        Button {
                                            withAnimation(.easeInOut(duration: 0.18)) {
                                                if isShowingOlder {
                                                    expandedOlderSectionIds.remove(section.id)
                                                } else {
                                                    expandedOlderSectionIds.insert(section.id)
                                                }
                                            }
                                        } label: {
                                            HStack(spacing: 6) {
                                                Image(systemName: "chevron.down")
                                                    .font(.system(size: 9.5, weight: .semibold))
                                                    .foregroundStyle(SHColor.inkFaint)
                                                    .rotationEffect(.degrees(isShowingOlder ? 180 : 0))
                                                Text(isShowingOlder ? "Hide older" : "Show \(section.olderSessions.count) older")
                                                    .font(.system(size: 12 * store.listTextSize.scale, weight: .medium))
                                                    .monospacedDigit()
                                                    .foregroundStyle(SHColor.inkFaint)
                                            }
                                            .frame(maxWidth: .infinity)
                                            .padding(.vertical, 7)
                                            .contentShape(Rectangle())
                                        }
                                        .buttonStyle(.plain)
                                        .accessibilityIdentifier("section.older.\(section.id)")
                                        .accessibilityValue(isShowingOlder ? "expanded" : "collapsed")
                                        .listRowInsets(EdgeInsets(top: 1, leading: 20, bottom: 4, trailing: 20))
                                        .listRowBackground(Color.clear)
                                        .listRowSeparator(.hidden)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
        .listStyle(.plain)
        .overlay(alignment: .topLeading) { pinDragOverlay }
        // Rows size to their content. The default 44 pt minimum made every section header a
        // tall, mostly empty row, which is where the loose spacing between sections came from.
        .environment(\.defaultMinListRowHeight, 0)
        .safeAreaInset(edge: .top, spacing: 0) {
            if isSearchActive {
                inlineSearchField
                    .transition(.move(edge: .top).combined(with: .opacity))
            }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) {
            VStack(spacing: 6) {
                // The machine's name appears for a moment after switching machines.
                if let notice = store.machineSwitchNotice {
                    HStack(spacing: 6) {
                        Image(systemName: "desktopcomputer")
                            .font(.system(size: 11, weight: .semibold))
                        Text(notice)
                            .font(SHTypography.micro.weight(.semibold))
                            .lineLimit(1)
                    }
                    .foregroundStyle(SHColor.inkPrimary)
                    .padding(.horizontal, 12)
                    .frame(height: 28)
                    .shGlassSurface(in: Capsule())
                    .transition(.opacity.combined(with: .move(edge: .bottom)))
                    .accessibilityElement(children: .ignore)
                    .accessibilityLabel("Now showing \(notice)")
                    .accessibilityIdentifier("machine.notice")
                }
                #if canImport(UIKit)
                if #available(iOS 26.0, *), store.dockHarnesses.count <= HarnessDockLayout.nativeTabBarMaxItems {
                    SHNativeHarnessTabBarHost(store: store)
                } else {
                    HarnessSwitcherStrip(store: store)
                }
                #else
                HarnessSwitcherStrip(store: store)
                #endif
            }
            .padding(.horizontal, 12)
            .padding(.top, 6)
            .padding(.bottom, 0)
            .animation(.easeOut(duration: 0.2), value: store.machineSwitchNotice)
        }
        .contentMargins(.top, 4, for: .scrollContent)
        .scrollContentBackground(.hidden)
        .background(SHColor.surfaceRail)
        .refreshable {
            await store.refresh()
        }
    }

    private func shouldExpandChildren(for parentId: String, children: [UnifiedSession]) -> Bool {
        guard !children.isEmpty else { return false }
        if !store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            return true
        }
        if let selected = store.selectedSessionId, children.contains(where: { $0.id == selected }) {
            return true
        }
        if let override = childExpandedOverrides[parentId] {
            return override
        }
        if children.contains(where: { store.isSessionBusy($0.id) || $0.isUnread }) {
            return true
        }
        return children.count <= 3
    }

    @ViewBuilder
    private func sessionRowLabelButton(
        _ session: UnifiedSession,
        isPinned: Bool = false,
        isChild: Bool = false
    ) -> some View {
        // Persistent selection highlight only belongs in iPad split view; on iPhone's
        // NavigationStack the list is full-screen, so rows only highlight while pressed.
        let isSelected = keepsSelectionHighlight && store.selectedSessionId == session.id
        let isBusy = store.isSessionBusy(session.id)
        let children = isChild ? [] : store.childSessions(for: session.id)
        let childrenExpanded = !isChild && shouldExpandChildren(for: session.id, children: children)
        let hasBusyChild = !isChild && children.contains(where: { store.isSessionBusy($0.id) })

        Button {
            onSelectSession(session.id)
        } label: {
            SessionListRow(
                session: session,
                isBusy: isBusy,
                isPinned: !isChild && (isPinned || session.pinned || session.pinnedToTop),
                // With one harness selected every row is that harness, so the logo adds nothing.
                showsHarnessLogo: !isChild && store.selectedHarnessFilter == nil,
                showSummaryPreviews: store.showSummaryPreviews,
                searchHit: store.searchQuery.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
                    ? nil
                    : store.searchHitsBySessionId[session.id],
                isChild: isChild,
                childCount: children.count,
                childrenExpanded: childrenExpanded,
                hasBusyChild: hasBusyChild,
                onToggleChildren: children.isEmpty ? nil : {
                    withAnimation(.easeInOut(duration: 0.18)) {
                        childExpandedOverrides[session.id] = !childrenExpanded
                    }
                }
            )
            .equatable()
            .environment(\.shListTextScale, store.listTextSize.scale)
            .padding(.horizontal, 8)
            .padding(.vertical, 9)
            .contentShape(RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
            .contentShape(.contextMenuPreview, RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous))
            // Hold an unpinned chat briefly, then drag it up into the pinned chats to pin it.
            // The recognizer sits inside the button's content: attached around the button it
            // never sees the touch.
            .modifier(PinDragSource(
                session: (isPinned || isChild) ? nil : session,
                onChange: { location in
                    pinDrag = PinDragState(sessionId: session.id, title: session.displayTitle, location: location)
                },
                onEnd: { finishPinDrag(commit: $0) }
            ))
        }
        .buttonStyle(SHRowTapButtonStyle(isSelected: isSelected))
        .accessibilityIdentifier(isChild ? "row.child.\(session.id)" : "row.session.\(session.id)")
    }

    @ViewBuilder
    private func sessionRowButton(
        _ session: UnifiedSession,
        isPinned: Bool = false,
        isChild: Bool = false
    ) -> some View {
        sessionRowLabelButton(session, isPinned: isPinned, isChild: isChild)
            // Pinned rows report where they are, so a drag knows where it would land. This sits
            // before the list-row modifiers: applied after them it cancels the row's clear
            // background and hidden separator.
            .modifier(PinnedRowFrameReporter(sessionId: (isPinned && !isChild) ? session.id : nil) { frame in
                pinnedRowFrameBox.frames[session.id] = frame
            })
            .opacity(pinDrag?.sessionId == session.id ? 0.35 : 1)
            // Keep row insets identical across parent and child rows so List never re-measures on
            // expand/collapse and iOS renders identical swipe-action buttons on every row.
            .listRowInsets(EdgeInsets(top: 4, leading: 12, bottom: 4, trailing: 12))
            .listRowBackground(Color.clear)
            .listRowSeparator(.hidden)
            .swipeActions(edge: .leading, allowsFullSwipe: true) {
                leadingSwipeActions(for: session, isChild: isChild)
            }
            .swipeActions(edge: .trailing, allowsFullSwipe: false) {
                trailingSwipeActions(for: session)
            }
            .contextMenu {
                sessionContextMenuItems(for: session, isChild: isChild)
            }
    }

    @ViewBuilder
    private func leadingSwipeActions(for session: UnifiedSession, isChild: Bool) -> some View {
        if isChild {
            Button {
                Task { await store.setUnread(sessionId: session.id, unread: !session.isUnread) }
            } label: {
                Label(
                    session.isUnread ? "Read" : "Unread",
                    systemImage: session.isUnread ? "envelope.open" : "envelope.badge"
                )
            }
            .tint(SHColor.accentInfo)
        } else {
            Button {
                Task { await store.togglePin(session) }
            } label: {
                Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
            }
            .tint(SHColor.surfaceRaised)

            Button {
                Task { await store.togglePinToTop(session) }
            } label: {
                Label(session.pinnedToTop ? "Unpin Top" : "Pin Top", systemImage: "arrow.up.to.line")
            }
            .tint(SHColor.accentInfo)
        }
    }

    @ViewBuilder
    private func trailingSwipeActions(for session: UnifiedSession) -> some View {
        Button(role: .destructive) {
            Task { await store.archiveSession(session) }
        } label: {
            Label("Archive", systemImage: "archivebox")
        }
        .tint(SHColor.statusDanger)

        Button {
            Task { await store.toggleHideSession(session) }
        } label: {
            Label(session.hidden ? "Unhide" : "Hide", systemImage: session.hidden ? "eye" : "eye.slash")
        }
        .tint(SHColor.inkFaint)
    }

    @ViewBuilder
    private func sessionContextMenuItems(for session: UnifiedSession, isChild: Bool) -> some View {
        if isChild, let parentId = session.parentSessionId {
            Button {
                onSelectSession(parentId)
            } label: {
                Label("Open Parent Thread", systemImage: "arrow.uturn.left")
            }
        }
        Button {
            Task { await store.setUnread(sessionId: session.id, unread: !session.isUnread) }
        } label: {
            if session.isUnread {
                Label("Mark as Read", systemImage: "envelope.open")
            } else {
                Label("Mark as Unread", systemImage: "envelope.badge")
            }
        }
        Button {
            renameDraft = session.displayTitle
            renamingSession = session
        } label: {
            Label("Rename", systemImage: "pencil")
        }
        if !isChild {
            if session.canFork == true {
                Button {
                    Task { await store.forkSession(session) }
                } label: {
                    Label("Fork", systemImage: "arrow.triangle.branch")
                }
            }
            if session.harnessGroup != .master {
                Menu {
                    let current = session.nativeSection ?? "Ungrouped"
                    ForEach(store.availableSections(for: session.harnessGroup), id: \.label) { section in
                        Button {
                            Task {
                                await store.moveToSection(
                                    session,
                                    section: section.label == "Ungrouped" ? nil : section.label,
                                    order: section.order
                                )
                            }
                        } label: {
                            if current == section.label {
                                Label(section.label, systemImage: "checkmark")
                            } else if section.label == "Ungrouped" {
                                Label(section.label, systemImage: "tray")
                            } else {
                                Label(section.label, systemImage: "folder")
                            }
                        }
                    }
                } label: {
                    Label("Move to Section", image: session.harnessGroup.glyphImageName)
                }
            }
            Menu {
                ForEach(store.folders.sorted(by: { $0.order < $1.order })) { folder in
                    Button {
                        Task { await store.assignFolder(sessionId: session.id, folderId: folder.id) }
                    } label: {
                        if session.folderId == folder.id {
                            Label(folder.name, systemImage: "checkmark")
                        } else {
                            Label(folder.name, systemImage: "folder")
                        }
                    }
                }
                if !store.folders.isEmpty {
                    Divider()
                }
                Button {
                    newFolderAssignSessionId = session.id
                    newFolderDraft = ""
                    isNewFolderAlertPresented = true
                } label: {
                    Label("New Folder…", systemImage: "folder.badge.plus")
                }
                if session.folderId != nil {
                    Button(role: .destructive) {
                        Task { await store.assignFolder(sessionId: session.id, folderId: nil) }
                    } label: {
                        Label("Remove from Folder", systemImage: "folder.badge.minus")
                    }
                }
            } label: {
                Label("Move to Folder", image: superharnessGlyphImageName)
            }
            Button {
                Task { await store.togglePin(session) }
            } label: {
                Label(session.pinned ? "Unpin" : "Pin", systemImage: session.pinned ? "pin.slash" : "pin")
            }
            Button {
                Task { await store.togglePinToTop(session) }
            } label: {
                Label(session.pinnedToTop ? "Remove from Top" : "Pin to Top", systemImage: "arrow.up.to.line")
            }
        }
        Divider()
        Button {
            Task { await store.toggleHideSession(session) }
        } label: {
            Label(session.hidden ? "Unhide Session" : "Hide Session", systemImage: session.hidden ? "eye" : "eye.slash")
        }
        Button(role: .destructive) {
            Task { await store.archiveSession(session) }
        } label: {
            Label("Archive Session", systemImage: "archivebox")
        }
    }

    /// Flattens top-pinned parents and their expanded children into individual list rows so
    /// every child row supports native swipe actions while drag-reordering operates on parents.
    private enum TopPinnedRowItem: Identifiable {
        case parent(UnifiedSession, parentIndex: Int)
        case child(UnifiedSession)

        var id: String {
            switch self {
            case .parent(let s, _): return s.id
            case .child(let s): return s.id
            }
        }

        var isParent: Bool {
            if case .parent = self { return true }
            return false
        }
    }

    private func buildTopPinnedRows(from parents: [UnifiedSession]) -> [TopPinnedRowItem] {
        var rows: [TopPinnedRowItem] = []
        rows.reserveCapacity(parents.count)
        for (idx, session) in parents.enumerated() {
            rows.append(.parent(session, parentIndex: idx))
            let children = store.childSessions(for: session.id)
            if shouldExpandChildren(for: session.id, children: children) {
                for child in children {
                    rows.append(.child(child))
                }
            }
        }
        return rows
    }

    /// Renders a parent thread row followed immediately by its expanded child subagent threads.
    @ViewBuilder
    private func sessionRowTree(_ session: UnifiedSession, isPinned: Bool = false) -> some View {
        let children = store.childSessions(for: session.id)
        let expanded = shouldExpandChildren(for: session.id, children: children)
        sessionRowButton(session, isPinned: isPinned)
        if expanded && !children.isEmpty {
            ForEach(children) { child in
                sessionRowButton(child, isChild: true)
            }
        }
    }
}

// MARK: - Master Row

private struct MasterSessionRow: View {
    let session: UnifiedSession
    let isSelected: Bool
    let isBusy: Bool

    var body: some View {
        HStack(spacing: 13) {
            ZStack {
                RoundedRectangle(cornerRadius: SHRadius.md, style: .continuous)
                    .fill(SHColor.brandMaster.opacity(0.11))
                    .frame(width: 36, height: 36)
                HarnessLogoView(harness: .master, size: 19)
            }

            VStack(alignment: .leading, spacing: 4) {
                HStack(spacing: 6) {
                    SHShimmerText(text: session.displayTitle, font: SHTypography.heading, isActive: isBusy)
                    Spacer()
                    if isBusy {
                        EmptyView()
                    } else {
                        Text(UsageMetrics.formatUpdatedAgo(session.updatedAt))
                            .font(SHTypography.micro)
                            .foregroundStyle(SHColor.inkFaint)
                    }
                }
                if let preview = SessionRowFormatting.cleanPreview(for: session) {
                    Text(preview)
                        .font(SHTypography.caption)
                        .foregroundStyle(SHColor.inkMuted)
                        .lineLimit(1)
                } else {
                    Text("Cross-harness orchestrator")
                        .font(SHTypography.caption)
                        .foregroundStyle(SHColor.inkMuted)
                        .lineLimit(1)
                }
            }
        }
        .contentShape(Rectangle())
    }
}

// MARK: - Session Row Tap Feedback

private struct SHRowTapButtonStyle: ButtonStyle {
    let isSelected: Bool

    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .background(
                RoundedRectangle(cornerRadius: SHRadius.lg, style: .continuous)
                    .fill(
                        configuration.isPressed
                            ? Color.white.opacity(0.08)
                            : (isSelected ? SHColor.surfaceRaised : Color.clear)
                    )
            )
            .animation(.easeOut(duration: 0.12), value: configuration.isPressed)
    }
}

/// Decides what a sideways swipe on the dock means.
enum MachineSwipe {
    /// 1 for the next machine (swipe left), -1 for the previous (swipe right), 0 for neither.
    /// The swipe must be mostly horizontal and either travel far enough or be flicked.
    nonisolated static func direction(translation: CGSize, predicted: CGSize) -> Int {
        let dx = translation.width
        guard abs(dx) > abs(translation.height) * 1.5 else { return 0 }
        let far = abs(dx) >= 56
        let flicked = abs(dx) >= 24 && abs(predicted.width) >= 140
        guard far || flicked else { return 0 }
        return dx < 0 ? 1 : -1
    }

    /// The dock follows the finger at a third of its travel, up to 36 points.
    nonisolated static func followOffset(for dx: CGFloat) -> CGFloat {
        max(-36, min(36, dx * 0.33))
    }
}

// MARK: - Native iOS 26 Liquid Glass Tab Bar Harness Switcher

#if canImport(UIKit)
/// SwiftUI host around `SHNativeHarnessTabBar` that adds per-slot anchored long-press
/// shortcut sheets (`New Session` / `Usage`), a lifted drag-reorder ghost, live 120Hz
/// working progress shimmer overlays, and smooth filter animations on top of iOS 26's
/// native floating Liquid Glass `UITabBar`.
@available(iOS 26.0, *)
private struct SHNativeHarnessTabBarHost: View {
    @Bindable var store: AppStore

    private struct DragState: Equatable {
        var harness: HarnessGroup
        var x: CGFloat
    }

    @State private var shortcutsHarness: HarnessGroup? = nil
    @State private var drag: DragState? = nil
    @State private var slotFrames: [CGRect] = []
    @State private var barSize: CGSize = .zero

    private func slotRect(at index: Int, count: Int) -> CGRect {
        if index < slotFrames.count, slotFrames[index].width > 1 {
            return slotFrames[index]
        }
        let w = max(barSize.width, 1) / CGFloat(max(count, 1))
        let h = max(barSize.height, 58)
        return CGRect(x: CGFloat(index) * w, y: 0, width: w, height: h)
    }

    var body: some View {
        let docked = store.dockHarnesses
        // IMPORTANT: Overlays MUST be attached via `.overlay` (never inside a `ZStack` with
        // `.position(...)`), because `.position(...)` inside a `ZStack` expands the container
        // to `.infinity` height and pushes the bottom safe-area inset up to the top of the screen!
        SHNativeHarnessTabBar(
            store: store,
            draggedHarness: drag?.harness,
            onLongPressShortcuts: { group in
                shortcutsHarness = group
            },
            onDragChange: { harness, x in
                if let harness, let x {
                    drag = DragState(harness: harness, x: x)
                } else {
                    withAnimation(.spring(response: 0.24, dampingFraction: 0.8)) {
                        drag = nil
                    }
                }
            },
            onSlotFramesChange: { frames in
                if frames != slotFrames {
                    slotFrames = frames
                }
            }
        )
        .onGeometryChange(for: CGSize.self) { geo in
            geo.size
        } action: { newSize in
            if newSize != barSize { barSize = newSize }
        }
        .overlay(alignment: .topLeading) {
            ZStack(alignment: .topLeading) {
                // Per-slot invisible anchors for .confirmationDialog (so the popover chevron points
                // directly at the held gauge) + live animated SHRadialGauge for working harnesses.
                ForEach(Array(docked.enumerated()), id: \.element) { index, group in
                    let rect = slotRect(at: index, count: docked.count)
                    let isDragged = drag?.harness == group
                    let working = store.isAnyWorking(for: group)
                    let isSelected = store.selectedHarnessFilter == group
                    let summary = store.usage?[group]
                    let barPct = summary?.barPercent ?? UsageMetrics.pickHeroWindow(summary?.windows ?? []).hero?.usedPercent
                    let needsUpdate = store.needsUpdateAttention(group)

                    ZStack {
                        Color.clear
                        if working && !isDragged {
                            SHNativeHarnessTabBar.gaugeView(
                                group: group,
                                barPct: barPct,
                                estimated: summary?.barIsEstimated ?? false,
                                isWorking: true,
                                isSelected: isSelected,
                                needsUpdate: needsUpdate
                            )
                        }
                    }
                    .frame(width: rect.width, height: rect.height)
                    // Attach confirmationDialog BEFORE .position() so UIKit's popover sourceRect
                    // is the 40x40 gauge itself rather than the full-width .position() container.
                    .confirmationDialog(
                        group.title,
                        isPresented: Binding(
                            get: { shortcutsHarness == group },
                            set: { if !$0, shortcutsHarness == group { shortcutsHarness = nil } }
                        ),
                        titleVisibility: .visible
                    ) {
                        if store.isHarnessAvailableToStart(group) {
                            Button("New \(group.title) Session") { store.openDraftChat(for: group) }
                        }
                        Button("\(group.title) Usage") { store.openUsageSheet(for: group) }
                    } message: {
                        if store.signInRequiredDetection(for: group) != nil {
                            let host = store.pairedHostName.isEmpty ? "your desktop" : store.pairedHostName
                            Text("Sign in to \(group.title) on \(host) to start new sessions.")
                        } else {
                            Text("Hold and drag a gauge to reorder the harnesses.")
                        }
                    }
                    .position(x: rect.midX, y: rect.midY)
                    .allowsHitTesting(false)
                }

                // Lifted drag ghost that follows the finger cleanly while reordering.
                if let drag, let idx = docked.firstIndex(of: drag.harness) {
                    let rect = slotRect(at: idx, count: docked.count)
                    let group = drag.harness
                    let summary = store.usage?[group]
                    let barPct = summary?.barPercent ?? UsageMetrics.pickHeroWindow(summary?.windows ?? []).hero?.usedPercent
                    let minX = (slotFrames.first?.minX ?? 26)
                    let maxX = (slotFrames.last?.maxX ?? max(barSize.width - 26, 26))
                    let clampedX = min(max(drag.x, minX), max(maxX, minX))

                    SHNativeHarnessTabBar.gaugeView(
                        group: group,
                        barPct: barPct,
                        estimated: summary?.barIsEstimated ?? false,
                        isWorking: store.isAnyWorking(for: group),
                        isSelected: true,
                        needsUpdate: store.needsUpdateAttention(group)
                    )
                    .scaleEffect(1.18)
                    .shadow(color: .black.opacity(0.45), radius: 10, y: 4)
                    .position(x: clampedX, y: rect.midY - 6)
                    .allowsHitTesting(false)
                    .zIndex(10)
                }
            }
            .allowsHitTesting(false)
        }
        .accessibilityAction(named: "Next Machine") { Task { await store.switchMachine(offset: 1) } }
    }
}

@available(iOS 26.0, *)
private struct SHNativeHarnessTabBar: UIViewRepresentable {
    @Bindable var store: AppStore
    let draggedHarness: HarnessGroup?
    let onLongPressShortcuts: (HarnessGroup) -> Void
    let onDragChange: (HarnessGroup?, CGFloat?) -> Void
    let onSlotFramesChange: ([CGRect]) -> Void

    @MainActor
    private static let iconCache: NSCache<NSString, UIImage> = {
        let c = NSCache<NSString, UIImage>()
        c.countLimit = 128
        return c
    }()

    @MainActor
    private static let transparentPlaceholder: UIImage = {
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: 40, height: 40))
        return renderer.image { _ in }.withRenderingMode(.alwaysOriginal)
    }()

    @MainActor
    static func gaugeView(
        group: HarnessGroup,
        barPct: Double?,
        estimated: Bool,
        isWorking: Bool,
        isSelected: Bool,
        needsUpdate: Bool
    ) -> some View {
        ZStack(alignment: .topTrailing) {
            SHRadialGauge(
                value: barPct,
                tint: SHColor.harness(group),
                estimated: estimated,
                isWorking: isWorking,
                isActive: isSelected,
                size: 36
            ) {
                HarnessLogoView(group: group, size: 16)
                    .opacity(isSelected ? 1.0 : 0.85)
            }
            if needsUpdate {
                Circle()
                    .fill(SHColor.statusWarning)
                    .frame(width: 8, height: 8)
                    .overlay(Circle().stroke(SHColor.surfaceRail, lineWidth: 1.5))
                    .offset(x: 1, y: -1)
            }
        }
        .frame(width: 40, height: 40)
    }

    @MainActor
    private static func renderedGaugeImage(
        group: HarnessGroup,
        barPct: Double?,
        estimated: Bool,
        isWorking: Bool,
        isSelected: Bool,
        needsUpdate: Bool,
        isHiddenForDrag: Bool
    ) -> UIImage {
        // Working harnesses render as live animated SwiftUI overlays; dragged harnesses render
        // as a lifted floating ghost above the dock.
        if isWorking || isHiddenForDrag { return transparentPlaceholder }
        let pctBucket = barPct.map { Int(($0 * 2).rounded()) } ?? -1
        let key = "\(group.rawValue)|\(pctBucket)|\(estimated ? 1 : 0)|\(isSelected ? 1 : 0)|\(needsUpdate ? 1 : 0)" as NSString
        if let hit = iconCache.object(forKey: key) { return hit }

        let gauge = gaugeView(
            group: group,
            barPct: barPct,
            estimated: estimated,
            isWorking: false,
            isSelected: isSelected,
            needsUpdate: needsUpdate
        )
        let renderer = ImageRenderer(content: gauge)
        renderer.scale = 3.0
        let img = (renderer.uiImage ?? UIImage()).withRenderingMode(.alwaysOriginal)
        iconCache.setObject(img, forKey: key)
        return img
    }

    func makeCoordinator() -> Coordinator {
        Coordinator(
            store: store,
            onLongPressShortcuts: onLongPressShortcuts,
            onDragChange: onDragChange,
            onSlotFramesChange: onSlotFramesChange
        )
    }

    func makeUIView(context: Context) -> SHTrackedTabBar {
        let tabBar = SHTrackedTabBar()
        tabBar.delegate = context.coordinator
        tabBar.isTranslucent = true
        tabBar.tintColor = UIColor(SHColor.inkPrimary)
        tabBar.unselectedItemTintColor = UIColor(SHColor.inkMuted)
        tabBar.onSlotFramesDidLayout = { [weak coord = context.coordinator] frames in
            coord?.reportSlotFrames(frames)
        }

        let longPress = UILongPressGestureRecognizer(
            target: context.coordinator,
            action: #selector(Coordinator.handleLongPress(_:))
        )
        longPress.minimumPressDuration = 0.42
        longPress.allowableMovement = 12
        longPress.cancelsTouchesInView = true
        longPress.delegate = context.coordinator
        tabBar.addGestureRecognizer(longPress)
        context.coordinator.tabBar = tabBar
        context.coordinator.longPress = longPress

        syncItems(on: tabBar, coordinator: context.coordinator)
        return tabBar
    }

    func updateUIView(_ uiView: SHTrackedTabBar, context: Context) {
        context.coordinator.store = store
        context.coordinator.onLongPressShortcuts = onLongPressShortcuts
        context.coordinator.onDragChange = onDragChange
        context.coordinator.onSlotFramesChange = onSlotFramesChange
        syncItems(on: uiView, coordinator: context.coordinator)
    }

    func sizeThatFits(_ proposal: ProposedViewSize, uiView: SHTrackedTabBar, context: Context) -> CGSize? {
        let w = proposal.width ?? uiView.bounds.width
        guard w > 1 else { return nil }
        let fitting = uiView.sizeThatFits(CGSize(width: w, height: .greatestFiniteMagnitude))
        return CGSize(width: w, height: max(58, fitting.height))
    }

    private func syncItems(on tabBar: SHTrackedTabBar, coordinator: Coordinator) {
        let docked = store.dockHarnesses
        let selected = store.selectedHarnessFilter

        // Clear filter if the active harness was disabled in Settings.
        if let selected, !docked.contains(selected) {
            DispatchQueue.main.async {
                withAnimation(.easeInOut(duration: 0.18)) {
                    store.selectedHarnessFilter = nil
                }
            }
        }

        let prevHarnesses = coordinator.harnesses
        let orderChanged = prevHarnesses != docked || (tabBar.items?.count ?? 0) != docked.count
        var items: [UITabBarItem] = []
        var selectedItem: UITabBarItem? = nil

        for (index, group) in docked.enumerated() {
            let summary = store.usage?[group]
            let barPct = summary?.barPercent ?? UsageMetrics.pickHeroWindow(summary?.windows ?? []).hero?.usedPercent
            let estimated = summary?.barIsEstimated ?? false
            let working = store.isAnyWorking(for: group)
            let needsUpdate = store.needsUpdateAttention(group)
            let isHiddenForDrag = (draggedHarness == group)

            let normalImg = Self.renderedGaugeImage(
                group: group,
                barPct: barPct,
                estimated: estimated,
                isWorking: working,
                isSelected: false,
                needsUpdate: needsUpdate,
                isHiddenForDrag: isHiddenForDrag
            )
            let selectedImg = Self.renderedGaugeImage(
                group: group,
                barPct: barPct,
                estimated: estimated,
                isWorking: working,
                isSelected: true,
                needsUpdate: needsUpdate,
                isHiddenForDrag: isHiddenForDrag
            )

            // When the order changes, build fresh UITabBarItems instead of mutating tags on
            // reused instances so iOS 26's internal Liquid Glass layout never corrupts.
            let item: UITabBarItem
            if !orderChanged, let existing = tabBar.items, index < existing.count {
                item = existing[index]
                if item.image !== normalImg { item.image = normalImg }
                if item.selectedImage !== selectedImg { item.selectedImage = selectedImg }
            } else {
                item = UITabBarItem(title: nil, image: normalImg, selectedImage: selectedImg)
                item.tag = index
                item.accessibilityLabel = needsUpdate ? "\(group.title), update available" : group.title
            }
            items.append(item)
            if group == selected {
                selectedItem = item
            }
        }

        coordinator.harnesses = docked
        if orderChanged {
            tabBar.setItems(items, animated: false)
            tabBar.setNeedsLayout()
            tabBar.layoutIfNeeded()
        }
        if tabBar.selectedItem !== selectedItem {
            tabBar.selectedItem = selectedItem
        }
    }

    /// Subclass of `UITabBar` that reports the exact laid-out frames of its tab slots so
    /// working-gauge overlays, long-press popover chevrons, and drag ghosts align to the pixel.
    final class SHTrackedTabBar: UITabBar {
        var onSlotFramesDidLayout: (([CGRect]) -> Void)?
        private var lastReportedFrames: [CGRect] = []

        override func layoutSubviews() {
            super.layoutSubviews()
            let count = items?.count ?? 0
            guard count > 0, bounds.width > 1, bounds.height > 1 else { return }

            // Find the exact laid-out 40x40 UIImageViews for our tab items inside UITabBar
            // (works across all iOS 26 Liquid Glass internal subview hierarchies regardless of
            // private class names, and matches both normal icons and 40x40 transparent placeholders).
            var rawImgFrames: [CGRect] = []
            func collectImageFrames(in view: UIView) {
                for sub in view.subviews {
                    if let iv = sub as? UIImageView,
                       iv.bounds.width >= 36 && iv.bounds.width <= 44,
                       iv.bounds.height >= 36 && iv.bounds.height <= 44 {
                        let f = iv.convert(iv.bounds, to: self)
                        if f.midX > 0 && f.midX < bounds.width && f.midY > 0 && f.midY < bounds.height {
                            rawImgFrames.append(f)
                        }
                    }
                    collectImageFrames(in: sub)
                }
            }
            collectImageFrames(in: self)
            rawImgFrames.sort { $0.midX < $1.midX }

            // Deduplicate overlapping image views (iOS 26 lensing/selected layer can have 2 views per slot).
            var uniqueImgFrames: [CGRect] = []
            for f in rawImgFrames {
                if let last = uniqueImgFrames.last, abs(last.midX - f.midX) < 12 {
                    continue
                }
                uniqueImgFrames.append(f)
            }

            let resolved: [CGRect]
            if uniqueImgFrames.count == count {
                resolved = uniqueImgFrames
            } else {
                let midY = uniqueImgFrames.isEmpty
                    ? (bounds.height * 0.5)
                    : (uniqueImgFrames.reduce(0) { $0 + $1.midY } / CGFloat(uniqueImgFrames.count))
                let slotW = bounds.width / CGFloat(count)
                let slotH: CGFloat = 44
                resolved = (0..<count).map { i in
                    CGRect(x: CGFloat(i) * slotW, y: midY - slotH * 0.5, width: slotW, height: slotH)
                }
            }

            let changed = resolved.count != lastReportedFrames.count || zip(resolved, lastReportedFrames).contains {
                abs($0.origin.x - $1.origin.x) > 0.5 ||
                abs($0.origin.y - $1.origin.y) > 0.5 ||
                abs($0.width - $1.width) > 0.5 ||
                abs($0.height - $1.height) > 0.5
            }
            if changed {
                lastReportedFrames = resolved
                DispatchQueue.main.async { [weak self] in
                    self?.onSlotFramesDidLayout?(resolved)
                }
            }
        }
    }

    @MainActor
    final class Coordinator: NSObject, UITabBarDelegate, UIGestureRecognizerDelegate {
        var store: AppStore
        var onLongPressShortcuts: (HarnessGroup) -> Void
        var onDragChange: (HarnessGroup?, CGFloat?) -> Void
        var onSlotFramesChange: ([CGRect]) -> Void
        var harnesses: [HarnessGroup] = []
        weak var tabBar: SHTrackedTabBar?
        weak var longPress: UILongPressGestureRecognizer?

        private var slotFrames: [CGRect] = []
        private var heldHarness: HarnessGroup? = nil
        private var startX: CGFloat = 0
        private var maxMoveX: CGFloat = 0
        private var ignoreSelectUntil: Date = .distantPast

        init(
            store: AppStore,
            onLongPressShortcuts: @escaping (HarnessGroup) -> Void,
            onDragChange: @escaping (HarnessGroup?, CGFloat?) -> Void,
            onSlotFramesChange: @escaping ([CGRect]) -> Void
        ) {
            self.store = store
            self.onLongPressShortcuts = onLongPressShortcuts
            self.onDragChange = onDragChange
            self.onSlotFramesChange = onSlotFramesChange
        }

        func reportSlotFrames(_ frames: [CGRect]) {
            slotFrames = frames
            onSlotFramesChange(frames)
        }

        func tabBar(_ tabBar: UITabBar, didSelect item: UITabBarItem) {
            guard Date() >= ignoreSelectUntil, heldHarness == nil else {
                restoreSelection(on: tabBar)
                return
            }
            guard harnesses.indices.contains(item.tag) else { return }
            let tapped = harnesses[item.tag]
            withAnimation(.easeInOut(duration: 0.18)) {
                if store.selectedHarnessFilter == tapped {
                    // Tapping the active harness toggles back to All.
                    store.selectedHarnessFilter = nil
                    tabBar.selectedItem = nil
                } else {
                    store.selectedHarnessFilter = tapped
                }
            }
        }

        private func restoreSelection(on tabBar: UITabBar) {
            if let current = store.selectedHarnessFilter,
               let idx = harnesses.firstIndex(of: current),
               let items = tabBar.items, idx < items.count {
                tabBar.selectedItem = items[idx]
            } else {
                tabBar.selectedItem = nil
            }
        }

        func gestureRecognizer(
            _ gestureRecognizer: UIGestureRecognizer,
            shouldRecognizeSimultaneouslyWith otherGestureRecognizer: UIGestureRecognizer
        ) -> Bool {
            // Allow UITabBar's native tap & quick drag-scrubbing while the long press is still
            // waiting; once the 0.42s hold triggers, take exclusive ownership of the gesture.
            gestureRecognizer.state == .possible
        }

        private func slotIndex(for x: CGFloat, in width: CGFloat) -> Int? {
            guard !harnesses.isEmpty, width > 1 else { return nil }
            if slotFrames.count == harnesses.count {
                if let exact = slotFrames.firstIndex(where: { x >= $0.minX && x <= $0.maxX }) {
                    return exact
                }
                return slotFrames.enumerated().min(by: { abs($0.element.midX - x) < abs($1.element.midX - x) })?.offset
            }
            let slotW = width / CGFloat(harnesses.count)
            let raw = Int((x / slotW).rounded(.down))
            return min(max(raw, 0), harnesses.count - 1)
        }

        @objc func handleLongPress(_ gesture: UILongPressGestureRecognizer) {
            guard let tb = tabBar else { return }
            let pt = gesture.location(in: tb)

            switch gesture.state {
            case .began:
                guard let idx = slotIndex(for: pt.x, in: tb.bounds.width) else { return }
                let group = harnesses[idx]
                heldHarness = group
                startX = pt.x
                maxMoveX = 0
                UIImpactFeedbackGenerator(style: .medium).impactOccurred()
                onDragChange(group, pt.x)

            case .changed:
                guard let held = heldHarness,
                      let idx = slotIndex(for: pt.x, in: tb.bounds.width) else { return }
                maxMoveX = max(maxMoveX, abs(pt.x - startX))
                onDragChange(held, pt.x)
                let target = harnesses[idx]
                if target != held {
                    store.moveHarness(held, onto: target)
                    UISelectionFeedbackGenerator().selectionChanged()
                }

            case .ended, .cancelled, .failed:
                let finishedHarness = heldHarness
                let moved = maxMoveX
                heldHarness = nil
                ignoreSelectUntil = Date().addingTimeInterval(0.35)
                onDragChange(nil, nil)
                restoreSelection(on: tb)
                if gesture.state == .ended, let finishedHarness, moved < 12 {
                    onLongPressShortcuts(finishedHarness)
                }

            default:
                break
            }
        }
    }
}
#endif

// MARK: - Harness Switcher (fixed bottom Liquid Glass dock, matches desktop sidebar)

/// Row layout for the bottom harness dock. Six harnesses stay on one line; from seven on the
/// dock wraps into the fewest balanced rows (7 = 4 + 3, 8 = 4 + 4, 9 = 5 + 4, …), so a short
/// last row is centred instead of leaving a lone gauge behind.
enum HarnessDockLayout {
    /// The native iOS 26 tab bar is only used up to five. Six stays on the custom pill dock so
    /// the native Liquid Glass selection transitions don't come back with it.
    static let nativeTabBarMaxItems = 5
    static let maxPerRow = 6

    static func columns(for count: Int) -> Int {
        let count = max(1, count)
        let rows = Int((Double(count) / Double(maxPerRow)).rounded(.up))
        return Int((Double(count) / Double(max(rows, 1))).rounded(.up))
    }

    /// Number of gauges in each row, e.g. 7 → [4, 3], 8 → [4, 4], 12 → [6, 6].
    static func rowCounts(for count: Int) -> [Int] {
        guard count > 0 else { return [] }
        let columns = columns(for: count)
        return stride(from: 0, to: count, by: columns).map { min(columns, count - $0) }
    }
}

private struct HarnessSwitcherStrip: View {
    @Bindable var store: AppStore

    /// A gauge being dragged: which harness, and where the finger is inside the strip.
    private struct DragState: Equatable {
        var harness: HarnessGroup
        var point: CGPoint
    }

    @State private var drag: DragState?
    /// Lifting the finger at the end of a drag also ends a touch on the gauge's button; taps
    /// are ignored until this time so a reorder does not change the selected harness.
    @State private var ignoreTapsUntil: Date = .distantPast
    /// Set when a gauge was held and released without being dragged: shows its shortcuts.
    @State private var shortcutsHarness: HarnessGroup?
    /// How far the dock follows a sideways swipe that switches machines.
    @State private var machineSwipeOffset: CGFloat = 0

    private static let cellSpacing: CGFloat = 4
    private static let stripPadding: CGFloat = 6
    private static let cellDiameter: CGFloat = 52
    /// Up to six gauges stay on one line. With more harnesses the dock wraps onto rows of
    /// even length, a short last row centred, like the desktop dock (7 = 4 + 3). There is no
    /// "All" gauge: with no harness selected every harness is shown, and tapping the selected
    /// gauge deselects it.
    private static let maxPerRow = HarnessDockLayout.maxPerRow
    private static let stripSpace = "harnessStrip"

    private var totalSlots: Int {
        max(1, store.dockHarnesses.count)
    }

    /// Gauges per row: all on one row up to six, otherwise spread evenly over the fewest rows.
    private var columns: Int {
        HarnessDockLayout.columns(for: totalSlots)
    }

    /// The docked harnesses split into rows.
    private var rows: [[HarnessGroup]] {
        let docked = store.dockHarnesses
        return stride(from: 0, to: docked.count, by: columns).map { Array(docked[$0..<min($0 + columns, docked.count)]) }
    }

    private var isMultiRow: Bool { totalSlots > Self.maxPerRow }

    private var canSwipeMachines: Bool {
        store.machines.count > 1
    }

    private var step: CGFloat { Self.cellDiameter + Self.cellSpacing }

    /// Centre of the cell at `slot` (the harness's index in the order), in strip coordinates.
    private func cellCenter(slot: Int) -> CGPoint {
        let row = slot / columns
        let col = slot % columns
        let inRow = rows.indices.contains(row) ? rows[row].count : columns
        let rowStart = Self.stripPadding + CGFloat(columns - inRow) * step / 2
        return CGPoint(
            x: rowStart + Self.cellDiameter / 2 + CGFloat(col) * step,
            y: 6 + Self.cellDiameter / 2 + CGFloat(row) * step
        )
    }

    /// The slot under a point in strip coordinates.
    private func slot(at p: CGPoint) -> Int {
        let rowList = rows
        guard !rowList.isEmpty else { return 0 }
        let row = min(max(Int(((p.y - 6) / step).rounded(.down)), 0), rowList.count - 1)
        let inRow = rowList[row].count
        let rowStart = Self.stripPadding + CGFloat(columns - inRow) * step / 2
        let col = min(max(Int(((p.x - rowStart) / step).rounded(.down)), 0), inRow - 1)
        return row * columns + col
    }

    @ViewBuilder
    private func chip(_ group: HarnessGroup, index: Int) -> some View {
        let isDragged = drag?.harness == group
        let center = cellCenter(slot: index)
        harnessChip(group)
            // The shortcuts are attached to the gauge itself, so their arrow points at
            // the gauge that was held and not at the middle of the dock.
            .confirmationDialog(
                group.title,
                isPresented: Binding(
                    get: { shortcutsHarness == group },
                    set: { if !$0, shortcutsHarness == group { shortcutsHarness = nil } }
                ),
                titleVisibility: .visible
            ) {
                if store.isHarnessAvailableToStart(group) {
                    Button("New \(group.title) Session") { store.openDraftChat(for: group) }
                }
                Button("\(group.title) Usage") { store.openUsageSheet(for: group) }
            } message: {
                if store.signInRequiredDetection(for: group) != nil {
                    let host = store.pairedHostName.isEmpty ? "your desktop" : store.pairedHostName
                    Text("Sign in to \(group.title) on \(host) to start new sessions.")
                } else {
                    Text("Hold and drag a gauge to reorder the harnesses.")
                }
            }
            .scaleEffect(isDragged ? 1.14 : 1)
            .shadow(color: .black.opacity(isDragged ? 0.45 : 0), radius: 8, y: 3)
            .offset(
                x: isDragged ? (drag?.point.x ?? 0) - center.x : 0,
                y: isDragged ? (drag?.point.y ?? 0) - center.y : 0
            )
            .zIndex(isDragged ? 1 : 0)
            .gesture(
                HarnessHoldDragGesture(
                    spaceName: Self.stripSpace,
                    onChange: { p in drag = DragState(harness: group, point: p) },
                    onEnd: { moved in
                        drag = nil
                        // Held and let go in place: offer the gauge's shortcuts.
                        if moved < 10 { shortcutsHarness = group }
                    }
                )
            )
    }

    private var chipsGrid: some View {
        let docked = store.dockHarnesses
        return VStack(spacing: Self.cellSpacing) {
            ForEach(Array(rows.enumerated()), id: \.offset) { _, row in
                HStack(spacing: Self.cellSpacing) {
                    ForEach(row, id: \.self) { group in
                        chip(group, index: docked.firstIndex(of: group) ?? 0)
                    }
                }
            }
        }
        .animation(.easeInOut(duration: 0.18), value: store.dockHarnesses)
        .animation(.easeOut(duration: 0.15), value: drag?.harness)
    }

    var body: some View {
        // The pill dock for six or more harnesses (the native tab bar handles five or fewer):
        // six stays on one line, then balanced centred rows (7 = 4 + 3). The drag coordinate space is the padded grid
        // itself, so a dragged gauge's position maps straight to a slot.
        chipsGrid
            .padding(.horizontal, Self.stripPadding)
            .padding(.vertical, 6)
            .coordinateSpace(name: Self.stripSpace)
            // The same plain Liquid Glass pill as the top bar's, hugging the gauges; with
            // several rows its ends round off like a pill's.
            .shGlassSurface(in: RoundedRectangle(cornerRadius: isMultiRow ? 30 : Self.cellDiameter / 2 + 6, style: .continuous))
        .offset(x: machineSwipeOffset)
        // With two or more machines, a sideways swipe on the dock shows the next or previous
        // machine. The dock follows the finger a little and springs back.
        .simultaneousGesture(
            DragGesture(minimumDistance: 18)
                .onChanged { value in
                    guard canSwipeMachines, drag == nil else { return }
                    guard abs(value.translation.width) > abs(value.translation.height) else { return }
                    machineSwipeOffset = MachineSwipe.followOffset(for: value.translation.width)
                }
                .onEnded { value in
                    let direction = canSwipeMachines && drag == nil
                        ? MachineSwipe.direction(translation: value.translation, predicted: value.predictedEndTranslation)
                        : 0
                    withAnimation(.spring(response: 0.3, dampingFraction: 0.75)) { machineSwipeOffset = 0 }
                    guard direction != 0 else { return }
                    ignoreTapsUntil = Date().addingTimeInterval(0.4)
                    triggerSelectionHaptic()
                    Task { await store.switchMachine(offset: direction) }
                }
        )
        .accessibilityAction(named: "Next Machine") { Task { await store.switchMachine(offset: 1) } }
        .onChange(of: drag) { _, state in
            ignoreTapsUntil = Date().addingTimeInterval(0.5)
            guard let state else { return }
            // The harness slot under the finger takes the dragged gauge.
            let docked = store.dockHarnesses
            guard !docked.isEmpty else { return }
            let targetIndex = min(max(slot(at: state.point), 0), docked.count - 1)
            let target = docked[targetIndex]
            if target != state.harness {
                store.moveHarness(state.harness, onto: target)
                triggerSelectionHaptic()
            }
        }
        // A harness disabled elsewhere (the desktop, or Settings on this phone) leaves the dock;
        // clear the list filter if it pointed at that harness.
        .onChange(of: store.dockHarnesses) { _, docked in
            if let filter = store.selectedHarnessFilter, !docked.contains(filter) {
                store.selectedHarnessFilter = nil
            }
        }
        .onChange(of: drag?.harness) { old, new in
            if old == nil, new != nil { triggerSelectionHaptic() }
        }
    }

    private func triggerSelectionHaptic() {
        #if canImport(UIKit)
        UISelectionFeedbackGenerator().selectionChanged()
        #endif
    }

    private func harnessChip(_ group: HarnessGroup) -> some View {
        let isSelected = store.selectedHarnessFilter == group
        let summary = store.usage?[group]
        let barPct = summary?.barPercent ?? UsageMetrics.pickHeroWindow(summary?.windows ?? []).hero?.usedPercent
        let working = store.isAnyWorking(for: group)

        // A plain tappable view, not a Button: a Button keeps the whole touch to itself, so the
        // hold-to-drag recognizer attached around it would never see the press.
        let tint = SHColor.harness(group)
        return Group {
            chipCell(isSelected: isSelected) {
                SHRadialGauge(
                    value: barPct,
                    tint: tint,
                    estimated: summary?.barIsEstimated ?? false,
                    isWorking: working,
                    isActive: isSelected,
                    size: 38
                ) {
                    HarnessLogoView(group: group, size: 17)
                        .opacity(isSelected ? 1 : 0.82)
                }
            }
        }
        .contentShape(Rectangle())
        // A small dot marks a harness with an update waiting or running.
        .overlay(alignment: .topTrailing) {
            if store.needsUpdateAttention(group) {
                Circle()
                    .fill(SHColor.statusWarning)
                    .frame(width: 8, height: 8)
                    .overlay(Circle().stroke(SHColor.surfaceRail, lineWidth: 1.5))
                    .offset(x: -7, y: 7)
            }
        }
        .onTapGesture {
            guard Date() >= ignoreTapsUntil else { return }
            withAnimation(.easeInOut(duration: 0.16)) {
                store.selectedHarnessFilter = isSelected ? nil : group
            }
        }
        .accessibilityElement(children: .ignore)
        .accessibilityAddTraits(.isButton)
        .accessibilityLabel(store.needsUpdateAttention(group) ? "\(group.title), update available" : group.title)
        .accessibilityValue(gaugeAccessibilityValue(percent: barPct, working: working))
        .accessibilityAddTraits(isSelected ? .isSelected : [])
    }

    private func chipCell<Content: View>(isSelected: Bool, @ViewBuilder content: () -> Content) -> some View {
        content()
            .frame(width: Self.cellDiameter, height: Self.cellDiameter)
            // Selected: a flat neutral circular fill hugging the gauge, matching top-bar controls.
            .background(isSelected ? Color.white.opacity(0.14) : Color.clear)
            .clipShape(Circle())
            .contentShape(Circle())
    }

    private func gaugeAccessibilityValue(percent: Double?, working: Bool) -> String {
        var parts: [String] = []
        if let percent { parts.append("\(Int(percent.rounded())) percent of quota used") }
        if working { parts.append("working") }
        return parts.joined(separator: ", ")
    }
}

// MARK: - Session Row

struct SessionListRow: View, Equatable {
    let session: UnifiedSession
    let isBusy: Bool
    var isPinned: Bool = false
    var showsHarnessLogo: Bool = true
    var showSummaryPreviews: Bool = true
    var searchHit: SessionSearchHit? = nil
    var isChild: Bool = false
    var childCount: Int = 0
    var childrenExpanded: Bool = false
    var hasBusyChild: Bool = false
    var onToggleChildren: (() -> Void)? = nil
    @Environment(\.shListTextScale) private var scale

    nonisolated static func == (lhs: SessionListRow, rhs: SessionListRow) -> Bool {
        lhs.session == rhs.session
            && lhs.isBusy == rhs.isBusy
            && lhs.isPinned == rhs.isPinned
            && lhs.showsHarnessLogo == rhs.showsHarnessLogo
            && lhs.showSummaryPreviews == rhs.showSummaryPreviews
            && lhs.searchHit == rhs.searchHit
            && lhs.isChild == rhs.isChild
            && lhs.childCount == rhs.childCount
            && lhs.childrenExpanded == rhs.childrenExpanded
            && lhs.hasBusyChild == rhs.hasBusyChild
    }
    /// Height of the right slot in every state (time, question mark).
    private var trailingSlotHeight: CGFloat { 18 * scale }

    var body: some View {
        let hostBadge = isChild ? nil : SessionRowFormatting.hostBadgeLabel(session.hostAddress)
        let searchSnippet = searchHit?.snippet?.isEmpty == false ? searchHit?.snippet : nil
        let subtitle = searchSnippet == nil
            ? SessionRowFormatting.formattedSubtitle(for: session, showSummary: showSummaryPreviews)
            : nil

        VStack(alignment: .leading, spacing: 5) {
            HStack(alignment: .center, spacing: 7) {
                if isChild {
                    Image(systemName: "arrow.turn.down.right")
                        .font(.system(size: 11.5 * scale, weight: .semibold))
                        .foregroundStyle(SHColor.inkFaint)
                        .frame(width: 16 * scale, height: 16 * scale)
                } else {
                    if showsHarnessLogo {
                        HarnessLogoView(harness: session.harness, size: 15 * scale)
                            .frame(width: 16 * scale, height: 16 * scale)
                    }

                    if isPinned {
                        Image(systemName: "pin.fill")
                            .font(.system(size: 10 * scale, weight: .medium))
                            .foregroundStyle(SHColor.inkSecondary)
                    }
                }

                SHShimmerText(
                    text: session.displayTitle,
                    font: .system(size: 14.5 * scale, weight: .medium),
                    isActive: isBusy,
                    idleColor: isChild ? SHColor.inkSecondary : SHColor.inkPrimary
                )

                if !isChild && childCount > 0 {
                    Button {
                        onToggleChildren?()
                    } label: {
                        HStack(spacing: 3) {
                            Image(systemName: "arrow.triangle.branch")
                                .font(.system(size: 9.5 * scale, weight: .semibold))
                            SHShimmerText(
                                text: "\(childCount)",
                                font: .system(size: 11 * scale, weight: .semibold).monospacedDigit(),
                                isActive: !childrenExpanded && hasBusyChild,
                                idleColor: childrenExpanded ? SHColor.inkSecondary : SHColor.inkMuted
                            )
                        }
                        .foregroundStyle(childrenExpanded ? SHColor.inkSecondary : SHColor.inkMuted)
                        .padding(.horizontal, 6)
                        .padding(.vertical, 2.5)
                        .background(
                            Capsule()
                                .fill(childrenExpanded ? SHColor.surfaceHover : SHColor.surfaceRaised)
                        )
                    }
                    .buttonStyle(.plain)
                    .fixedSize()
                    .accessibilityLabel(
                        childrenExpanded
                            ? "Hide \(childCount) child thread\(childCount == 1 ? "" : "s")"
                            : "Show \(childCount) child thread\(childCount == 1 ? "" : "s")"
                    )
                    .accessibilityIdentifier("row.children.toggle.\(session.id)")
                }

                Spacer(minLength: 8)

                // The right slot. A working thread keeps its time here; its shimmering title is
                // the only sign that it is working. The fixed height keeps rows the same height.
                if session.status == .waitingInput && !isBusy {
                    Image(systemName: "questionmark.circle.fill")
                        .font(.system(size: 16 * scale, weight: .semibold))
                        .foregroundStyle(SHColor.statusWarning)
                        .frame(height: trailingSlotHeight)
                        .accessibilityLabel("Question pending")
                        .accessibilityIdentifier("row.waitingInput.\(session.id)")
                } else if !isChild, !isBusy, let tasks = session.backgroundTasks, tasks > 0 {
                    // The turn ended but a background command or agent still runs: a clock,
                    // not the working shimmer.
                    Image(systemName: "clock")
                        .font(.system(size: 13.5 * scale, weight: .medium))
                        .foregroundStyle(SHColor.inkMuted)
                        .frame(height: trailingSlotHeight)
                        .accessibilityLabel(tasks == 1 ? "1 background task running" : "\(tasks) background tasks running")
                } else {
                    HStack(spacing: 6) {
                        Text(UsageMetrics.formatUpdatedAgo(session.updatedAt))
                            .font(.system(size: 12.5 * scale).monospacedDigit())
                            .foregroundStyle(session.isUnread ? SHColor.inkSecondary : SHColor.inkFaint)
                            .fixedSize()
                        if session.isUnread {
                            Circle()
                                .fill(SHColor.inkPrimary)
                                .frame(width: 7, height: 7)
                                .accessibilityLabel("Unread")
                                .accessibilityIdentifier(isChild ? "row.child.unread" : "row.unread")
                        }
                    }
                    .frame(height: trailingSlotHeight)
                }
            }

            if hostBadge != nil || subtitle != nil || searchSnippet != nil {
                HStack(alignment: .center, spacing: 6) {
                    if let hostBadge, let address = session.hostAddress {
                        Text(hostBadge)
                            .font(.system(size: 10 * scale, weight: .semibold, design: .monospaced))
                            .foregroundStyle(SHColor.inkSecondary)
                            .padding(.horizontal, 4)
                            .padding(.vertical, 1)
                            .background(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .fill(SHColor.surfaceRaised)
                            )
                            .overlay(
                                RoundedRectangle(cornerRadius: 4, style: .continuous)
                                    .stroke(SHColor.lineHairline, lineWidth: 1)
                            )
                            .fixedSize()
                            .accessibilityLabel(SessionRowFormatting.hostAccessibilityLabel(address: address, label: session.hostLabel))
                    }
                    if let searchSnippet {
                        Text(Self.attributedSearchSnippet(searchSnippet, role: searchHit?.snippetRole, scale: scale, isChild: isChild))
                            .lineLimit(1)
                            .truncationMode(.tail)
                    } else if let subtitle {
                        HStack(alignment: .center, spacing: 4) {
                            if subtitle.isDone {
                                Image(systemName: "checkmark")
                                    .font(.system(size: 9.5 * scale, weight: .semibold))
                                    .foregroundStyle(SHColor.inkFaint)
                                    .accessibilityLabel("Done")
                            }
                            Text(subtitle.text)
                                .font(.system(size: 12.5 * scale))
                                .foregroundStyle(isChild ? SHColor.inkFaint : SHColor.inkMuted)
                                .lineLimit(1)
                                .truncationMode(.tail)
                        }
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
            }
        }
        .contentShape(Rectangle())
    }

    private static func attributedSearchSnippet(
        _ raw: String,
        role: String?,
        scale: CGFloat,
        isChild: Bool
    ) -> AttributedString {
        var result = AttributedString()
        let baseFont = Font.system(size: 12.5 * scale)
        let matchFont = Font.system(size: 12.5 * scale, weight: .semibold)
        let baseColor = isChild ? SHColor.inkFaint : SHColor.inkMuted

        if role == "user" {
            var prefix = AttributedString("You: ")
            prefix.font = baseFont
            prefix.foregroundColor = SHColor.inkSecondary
            result.append(prefix)
        }

        var cursor = raw.startIndex
        while cursor < raw.endIndex {
            guard let start = raw[cursor...].firstIndex(of: "\u{0001}") else {
                var tail = AttributedString(String(raw[cursor...]))
                tail.font = baseFont
                tail.foregroundColor = baseColor
                result.append(tail)
                break
            }
            if start > cursor {
                var plain = AttributedString(String(raw[cursor..<start]))
                plain.font = baseFont
                plain.foregroundColor = baseColor
                result.append(plain)
            }
            let afterStart = raw.index(after: start)
            guard let end = raw[afterStart...].firstIndex(of: "\u{0002}") else {
                var tail = AttributedString(String(raw[afterStart...]))
                tail.font = baseFont
                tail.foregroundColor = baseColor
                result.append(tail)
                break
            }
            var hit = AttributedString(String(raw[afterStart..<end]))
            hit.font = matchFont
            hit.foregroundColor = SHColor.inkPrimary
            result.append(hit)
            cursor = raw.index(after: end)
        }
        return result
    }
}


// MARK: - Manage Folders Sheet

private struct ManageFoldersSheet: View {
    @Bindable var store: AppStore
    @Environment(\.dismiss) private var dismiss

    @State private var newName: String = ""
    @State private var selectedColor: String = AppStore.defaultFolderColors[0]
    @State private var renamingFolder: SessionFolder? = nil
    @State private var renameDraft: String = ""

    var body: some View {
        NavigationStack {
            List {
                Section("Create Folder") {
                    HStack(spacing: 10) {
                        Circle()
                            .fill(Color(cssHex: selectedColor))
                            .frame(width: 12, height: 12)
                        TextField("Folder name (e.g. Superharness)", text: $newName)
                            .foregroundStyle(SHColor.inkPrimary)
                            .submitLabel(.done)
                            .onSubmit { createCurrent() }
                        Button("Add") {
                            createCurrent()
                        }
                        .font(SHTypography.caption.weight(.semibold))
                        .foregroundStyle(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? SHColor.inkFaint : SHColor.accentInfo)
                        .disabled(newName.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
                    }
                    .listRowBackground(SHColor.surfaceSubtle)

                    HStack(spacing: 12) {
                        ForEach(AppStore.defaultFolderColors, id: \.self) { hex in
                            Button {
                                selectedColor = hex
                            } label: {
                                Circle()
                                    .fill(Color(cssHex: hex))
                                    .frame(width: 24, height: 24)
                                    .overlay {
                                        if selectedColor == hex {
                                            Circle()
                                                .strokeBorder(Color.white, lineWidth: 2)
                                                .padding(-3)
                                        }
                                    }
                            }
                            .buttonStyle(.plain)
                        }
                        Spacer()
                    }
                    .padding(.vertical, 4)
                    .listRowBackground(SHColor.surfaceSubtle)
                }

                Section("Folders") {
                    let ordered = store.folders.sorted { $0.order < $1.order }
                    if ordered.isEmpty {
                        Text("No folders yet. Create one above or ask Master Orchestrator to organize your threads.")
                            .font(SHTypography.caption)
                            .foregroundStyle(SHColor.inkMuted)
                            .listRowBackground(SHColor.surfaceSubtle)
                    } else {
                        ForEach(ordered) { folder in
                            let count = store.sessions.filter { !$0.isMaster && !$0.hidden && $0.status != .archived && $0.folderId == folder.id }.count
                            HStack(spacing: SHCardMetrics.iconGap) {
                                Circle()
                                    .fill(Color(cssHex: folder.color))
                                    .frame(width: 10, height: 10)
                                Text(folder.name)
                                    .font(.system(size: 16, weight: .medium))
                                    .foregroundStyle(SHColor.inkPrimary)
                                Spacer()
                                Text("\(count)")
                                    .font(SHTypography.monoSmall)
                                    .foregroundStyle(SHColor.inkMuted)
                            }
                            .padding(.vertical, 6)
                            .listRowBackground(SHColor.surfaceSubtle)
                            .swipeActions(edge: .trailing) {
                                Button(role: .destructive) {
                                    Task { await store.deleteFolder(id: folder.id) }
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                                Button {
                                    renameDraft = folder.name
                                    renamingFolder = folder
                                } label: {
                                    Label("Rename", systemImage: "pencil")
                                }
                                .tint(SHColor.accentInfo)
                            }
                            .contextMenu {
                                Button {
                                    renameDraft = folder.name
                                    renamingFolder = folder
                                } label: {
                                    Label("Rename", systemImage: "pencil")
                                }
                                Button(role: .destructive) {
                                    Task { await store.deleteFolder(id: folder.id) }
                                } label: {
                                    Label("Delete", systemImage: "trash")
                                }
                            }
                        }
                    }
                }
            }
            .scrollContentBackground(.hidden)
            .background(SHColor.surfaceCanvas)
            .navigationTitle("Folders")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .topBarLeading) {
                    if store.groupBy != .folders {
                        Button("Group by Folders") {
                            Task {
                                await store.setGroupBy(.folders)
                                dismiss()
                            }
                        }
                        .font(SHTypography.caption.weight(.semibold))
                    }
                }
                ToolbarItem(placement: .topBarTrailing) {
                    Button("Done") { dismiss() }
                        .fontWeight(.semibold)
                }
            }
            .alert(
                "Rename Folder",
                isPresented: Binding(
                    get: { renamingFolder != nil },
                    set: { if !$0 { renamingFolder = nil } }
                )
            ) {
                TextField("Folder name", text: $renameDraft)
                Button("Save") {
                    if let target = renamingFolder {
                        let next = renameDraft
                        renamingFolder = nil
                        Task { await store.renameFolder(id: target.id, name: next) }
                    }
                }
                Button("Cancel", role: .cancel) {
                    renamingFolder = nil
                }
            }
        }
    }

    private func createCurrent() {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let color = selectedColor
        newName = ""
        Task { _ = await store.createFolder(name: trimmed, color: color) }
    }
}

// MARK: - Friendly Error Presentation

/// Turns a raw error string into a sentence a person can act on, and keeps the raw text
/// (plus any technical detail the store recorded) for the expanded developer view.
public enum SHErrorPresentation {
    public static func present(_ raw: String, technicalDetail: String? = nil) -> (message: String, detail: String) {
        let detail = [raw, technicalDetail ?? ""]
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
            .reduce(into: [String]()) { acc, part in if !acc.contains(part) { acc.append(part) } }
            .joined(separator: "\n")
        return (friendlyMessage(for: raw + " " + (technicalDetail ?? "")), detail)
    }

    public static func friendlyMessage(for raw: String) -> String {
        let text = raw.lowercased()
        func has(_ needles: String...) -> Bool { needles.contains { text.contains($0) } }

        if has("timed out", "timeout", "-1001") {
            return "Your host took too long to answer. It may be asleep or on a slow connection."
        }
        if has("offline", "internet connection", "-1009") {
            return "This phone is offline. Check Wi-Fi, cellular or Tailscale."
        }
        if has("could not connect", "connection refused", "cannot connect", "-1004", "network connection was lost", "-1005") {
            return "Can't reach your host. Check that Superharness is running there."
        }
        if has("hostname could not be found", "cannot find host", "-1003") {
            return "Can't find your host. Check the address in Host Connection."
        }
        if has("401", "403", "unauthorized", "forbidden", "invalid token") {
            return "Your host refused this phone. Pair again in Host Connection."
        }
        if has("ssl", "certificate", "secure connection", "-1200") {
            return "Couldn't make a secure connection to your host."
        }
        if has("not delivered", "failed to send") {
            return "Your message wasn't delivered. Tap it to retry."
        }
        if has("failed to start") {
            return "The new session didn't start."
        }
        // What the host or the harness said, when it said something readable, beats any
        // general wording of ours.
        if let said = hostMessage(in: raw) {
            return said
        }
        if has("http 5", "status 5", "500", "502", "503", "internal server error") {
            return "Your host hit a problem handling that. Try again."
        }
        if has("decod", "json", "keynotfound", "typemismatch", "data couldn’t be read", "data couldn't be read") {
            return "Your host sent something this app version doesn't understand."
        }
        return "Something went wrong talking to your host."
    }

    /// The readable message inside an error from the host: the `error` field of a JSON reply
    /// ("HTTP 500: {"ok":false,"error":"…"}"), or a plain sentence the host or harness sent.
    /// Nil for system errors and anything that is not a sentence a person can use.
    public static func hostMessage(in raw: String) -> String? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if let range = text.range(of: #"^HTTP \d{3}:\s*"#, options: .regularExpression) {
            text.removeSubrange(range)
        }
        if let start = text.firstIndex(of: "{"), let end = text.lastIndex(of: "}"), start < end,
           let object = try? JSONSerialization.jsonObject(with: Data(text[start...end].utf8)) as? [String: Any] {
            guard let said = (object["error"] ?? object["message"]) as? String else { return nil }
            text = said.trimmingCharacters(in: .whitespacesAndNewlines)
        }
        // A sentence, not a code or a stack: has a space, is not huge, and is not one of the
        // system's own network descriptions, which have clearer wording above.
        guard text.count >= 8, text.count <= 400, text.contains(" "),
              !text.hasPrefix("<"), !text.lowercased().contains("nsurlerrordomain"),
              !text.lowercased().hasPrefix("the operation couldn"),
              !text.lowercased().hasPrefix("response decoding error") else { return nil }
        return text
    }
}

/// A chat being dragged toward the pinned area.
struct PinDragState: Equatable {
    var sessionId: String
    var title: String
    var location: CGPoint

    /// The position among the pinned rows for a finger at `y`, or nil when the finger is not
    /// over the pinned area. With no pinned rows yet, the top band of the list is the target.
    nonisolated static func dropIndex(y: CGFloat, pinnedFrames: [CGRect], slack: CGFloat = 28, emptyTop: CGFloat = 100, emptyBand: CGFloat = 150) -> Int? {
        guard let first = pinnedFrames.first, let last = pinnedFrames.last else {
            return y < emptyTop + emptyBand ? 0 : nil
        }
        guard y >= first.minY - slack, y <= last.maxY + slack else { return nil }
        return pinnedFrames.filter { $0.midY < y }.count
    }

    /// Where to draw the insertion line for `index`.
    nonisolated static func lineY(index: Int, pinnedFrames: [CGRect]) -> CGFloat? {
        guard !pinnedFrames.isEmpty else { return 118 }
        if index <= 0 { return pinnedFrames[0].minY - 2 }
        if index >= pinnedFrames.count { return pinnedFrames[pinnedFrames.count - 1].maxY + 2 }
        return (pinnedFrames[index - 1].maxY + pinnedFrames[index].minY) / 2
    }
}

/// Reports a pinned row's frame in screen coordinates.
@MainActor
private final class PinnedRowFrameBox {
    var frames: [String: CGRect] = [:]
}

private struct PinnedRowFrameReporter: ViewModifier {
    let sessionId: String?
    let onFrame: (CGRect) -> Void

    func body(content: Content) -> some View {
        if sessionId != nil {
            content.onGeometryChange(for: CGRect.self, of: { $0.frame(in: .global) }) { onFrame($0) }
        } else {
            content
        }
    }
}

/// Attaches the hold-then-move recognizer to an unpinned row.
private struct PinDragSource: ViewModifier {
    let session: UnifiedSession?
    let onChange: (CGPoint) -> Void
    let onEnd: (_ commit: Bool) -> Void

    func body(content: Content) -> some View {
        if session != nil {
            content.gesture(HoldThenMoveGesture(onChange: onChange, onEnd: onEnd))
        } else {
            content
        }
    }
}

/// Recognizes "hold briefly, then move". It leaves the other gestures on a row alone: a quick
/// swipe fails it at once so the list scrolls, and holding still fails it just before the
/// context menu would open, so the menu still appears.
final class HoldThenMoveRecognizer: UIGestureRecognizer {
    static let holdBeforeMove: TimeInterval = 0.2
    static let giveUpStill: TimeInterval = 0.42
    static let quickSwipeDistance: CGFloat = 9
    static let dragDistance: CGFloat = 4

    private var startTime: TimeInterval = 0
    private var startPoint: CGPoint = .zero
    private var stillTimer: Timer?

    /// What a touch that has moved `distance` after `elapsed` seconds means.
    enum Verdict { case wait, scroll, drag }
    nonisolated static func verdict(elapsed: TimeInterval, distance: CGFloat) -> Verdict {
        if elapsed < holdBeforeMove { return distance > quickSwipeDistance ? .scroll : .wait }
        return distance > dragDistance ? .drag : .wait
    }

    override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
        guard touches.count == 1, let touch = touches.first, state == .possible else {
            state = .failed
            return
        }
        startTime = touch.timestamp
        startPoint = touch.location(in: view?.window)
        stillTimer?.invalidate()
        stillTimer = Timer.scheduledTimer(withTimeInterval: Self.giveUpStill, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self, self.state == .possible else { return }
                self.state = .failed
            }
        }
    }

    override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
        guard let touch = touches.first else { return }
        if state == .began || state == .changed {
            state = .changed
            return
        }
        guard state == .possible else { return }
        let point = touch.location(in: view?.window)
        let distance = hypot(point.x - startPoint.x, point.y - startPoint.y)
        switch Self.verdict(elapsed: touch.timestamp - startTime, distance: distance) {
        case .wait: break
        case .scroll: finish(.failed)
        case .drag:
            stillTimer?.invalidate()
            state = .began
        }
    }

    override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
        finish(state == .began || state == .changed ? .ended : .failed)
    }

    override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) {
        finish(state == .began || state == .changed ? .cancelled : .failed)
    }

    private func finish(_ next: UIGestureRecognizer.State) {
        stillTimer?.invalidate()
        stillTimer = nil
        state = next
    }

    override func reset() {
        stillTimer?.invalidate()
        stillTimer = nil
    }
}

private struct HoldThenMoveGesture: UIGestureRecognizerRepresentable {
    let onChange: (CGPoint) -> Void
    let onEnd: (_ commit: Bool) -> Void

    func makeUIGestureRecognizer(context: Context) -> HoldThenMoveRecognizer {
        HoldThenMoveRecognizer()
    }

    func handleUIGestureRecognizerAction(_ recognizer: HoldThenMoveRecognizer, context: Context) {
        switch recognizer.state {
        case .began, .changed:
            // Screen coordinates: a named coordinate space set on the List is not visible
            // from inside its rows.
            onChange(context.converter.location(in: .global))
        case .ended:
            onEnd(true)
        case .cancelled, .failed:
            onEnd(false)
        default:
            break
        }
    }
}

/// What a dragged chat row carries: its session id as text, with a prefix so text dragged in
/// from elsewhere is not mistaken for a chat.
enum SessionDragItem {
    static let type = UTType.plainText
    static let prefix = "superharness-session:"

    static func provider(for sessionId: String) -> NSItemProvider {
        NSItemProvider(object: (prefix + sessionId) as NSString)
    }

    nonisolated static func sessionId(from text: String) -> String? {
        guard text.hasPrefix(prefix) else { return nil }
        let id = String(text.dropFirst(prefix.count))
        return id.isEmpty ? nil : id
    }

    static func loadSessionId(from providers: [NSItemProvider], completion: @escaping @MainActor (String) -> Void) {
        guard let provider = providers.first(where: { $0.canLoadObject(ofClass: NSString.self) }) else { return }
        _ = provider.loadObject(ofClass: NSString.self) { object, _ in
            guard let text = object as? String, let id = sessionId(from: text) else { return }
            Task { @MainActor in completion(id) }
        }
    }
}

/// Makes a row draggable when it has a session id to carry.
private struct SessionDragSource: ViewModifier {
    let sessionId: String?

    func body(content: Content) -> some View {
        if let sessionId {
            content.onDrag { SessionDragItem.provider(for: sessionId) }
        } else {
            content
        }
    }
}

/// Hold a gauge for a moment, then drag it. This is a UIKit long press rather than a SwiftUI
/// long-press-then-drag sequence because the SwiftUI sequence, attached to a view inside a
/// horizontal ScrollView, stops the ScrollView from scrolling at all. A UIKit long press lets
/// a quick swipe scroll the dock and only claims the touch once the hold has lasted.
private struct HarnessHoldDragGesture: UIGestureRecognizerRepresentable {
    let spaceName: String
    /// Finger position in the dock while the gauge is held.
    let onChange: (CGPoint) -> Void
    /// Called when the finger lifts, with the farthest distance it travelled.
    let onEnd: (CGFloat) -> Void

    final class Coordinator {
        var start: CGPoint = .zero
        var farthest: CGFloat = 0
    }

    func makeCoordinator(converter: CoordinateSpaceConverter) -> Coordinator { Coordinator() }

    func makeUIGestureRecognizer(context: Context) -> UILongPressGestureRecognizer {
        let recognizer = UILongPressGestureRecognizer()
        recognizer.minimumPressDuration = 0.28
        recognizer.allowableMovement = 12
        return recognizer
    }

    func handleUIGestureRecognizerAction(_ recognizer: UILongPressGestureRecognizer, context: Context) {
        let p = context.converter.location(in: .named(spaceName))
        switch recognizer.state {
        case .began:
            context.coordinator.start = p
            context.coordinator.farthest = 0
            onChange(p)
        case .changed:
            let moved = hypot(p.x - context.coordinator.start.x, p.y - context.coordinator.start.y)
            context.coordinator.farthest = max(context.coordinator.farthest, moved)
            onChange(p)
        case .ended:
            onEnd(context.coordinator.farthest)
        case .cancelled, .failed:
            onEnd(.infinity)
        default:
            break
        }
    }
}

/// Maps `.onMove` offsets over a flattened list of pinned parents + expanded child rows
/// back into parent-only indices so dragging a pinned parent reorders parents cleanly while
/// every child remains an individually swipeable list row.
enum TopPinnedRowMapping {
    nonisolated static func parentMove(
        isParentFlags: [Bool],
        fromOffsets: IndexSet,
        toOffset: Int
    ) -> (fromOffsets: IndexSet, toOffset: Int) {
        var parentOffsets = IndexSet()
        var parentIdx = 0
        for (flatIdx, isParent) in isParentFlags.enumerated() {
            if isParent {
                if fromOffsets.contains(flatIdx) {
                    parentOffsets.insert(parentIdx)
                }
                parentIdx += 1
            }
        }
        let clampedDest = max(0, min(toOffset, isParentFlags.count))
        let parentDest = isParentFlags.prefix(clampedDest).reduce(0) { $0 + ($1 ? 1 : 0) }
        return (parentOffsets, parentDest)
    }
}
